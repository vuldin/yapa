/**
 * The state-dependent agent action surface (YAPA-SCOPE-1).
 *
 * An action is a built-in procedure YAPA runs itself: the agent picks an
 * action valid for the task's current state and supplies only its domain
 * inputs. The action validates preconditions, performs the work, records its
 * evidence, and returns a structured result. This module currently ships the
 * built-in planning and finishing actions.
 */
import type { TaskPriority } from './create.js';
import { createTaskWithMetadata } from './create.js';
import { addDependency } from './dependencies.js';
import {
  ensureRequiredSteps, incompleteRequiredSteps, recordCompletionStep, universalCompletionSteps, type CompletionStep,
} from './completion-steps.js';
import { runTaskIntegration } from './integration.js';
import { completeTask, getTask, updateTask, type TaskResult } from './update.js';
import { isDecisionTask } from '../specs/admission.js';
import { readSessionWorktreeRecord } from '../worktrees/registry.js';
import { worktreeHasChangesSinceBase } from '../worktrees/git.js';
import { attachImplementationChild, ensureWorkstreamFlow, getWorkstreamFlow } from '../flows/workstream.js';
import { isProgramTask, isTaskClosed, taskStageOf } from './status.js';
import { validateLearned, type LearnedItem, type FollowUp } from './close.js';
import { metadataList } from '../metadata-adapter.js';
import type { TaskIntegrationState } from './integration-state.js';
import { listTasks } from './list.js';

export type TaskActionName = 'plan.workstream' | 'finish';

export interface TaskActionDescriptor {
  name: TaskActionName;
  description: string;
  requires_task: boolean;
  input_schema: Record<string, unknown>;
  /** The state/precondition the action expects, for the model-facing list. */
  valid_when: string;
}

export interface TaskActionList {
  collection: string;
  task?: { id: string; title: string; stage: string };
  actions: TaskActionDescriptor[];
}

export interface TaskActionRunInput {
  collection: string;
  action: string;
  taskId?: string;
  inputs?: Record<string, unknown>;
  /** Session that will carry the action's work (required for finish). */
  sessionId?: string;
  actor?: 'agent' | 'user';
}

export interface TaskActionRunResult {
  action: string;
  status: 'done' | 'needs-evidence' | 'needs-human' | 'blocked' | 'no-change';
  summary: string;
  collection: string;
  task_id?: string;
  parent_id?: string;
  review_task_id?: string;
  required_action?: string;
  integration?: TaskIntegrationState;
  result?: Record<string, unknown>;
}

export class TaskActionError extends Error {
  readonly code = 'task_action';
  constructor(
    message: string,
    readonly action?: string,
    readonly taskId?: string,
    readonly available: readonly string[] = [],
  ) {
    super(message);
    this.name = 'TaskActionError';
  }
}

const ACTION_SCHEMAS: Record<TaskActionName, Record<string, unknown>> = {
  'plan.workstream': {
    type: 'object',
    additionalProperties: false,
    properties: {
      title: { type: 'string', description: 'The plan/workstream title.' },
      outcome: { type: 'string', description: 'The outcome to achieve; defaults to the title.' },
      acceptance: { type: 'string', description: 'The check that proves the whole plan is done.' },
      non_goals: { type: 'string' },
      constraints: { type: 'string' },
      access: { type: 'string' },
      human_actions: { type: 'string' },
      size_hint: { type: 'string' },
      priority: { enum: ['critical', 'high', 'medium', 'low'] },
      key: { type: 'string', description: 'Idempotency key for the workstream parent.' },
      items: {
        type: 'array',
        description: 'The plan steps to create as implementation children, in order.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            title: { type: 'string' },
            value: { type: 'string' },
            acceptance: { type: 'string' },
            non_goals: { type: 'string' },
            size_hint: { type: 'string' },
            priority: { enum: ['critical', 'high', 'medium', 'low'] },
            blocked_by: {
              type: 'array',
              description: 'Zero-based indexes of earlier items this step waits for.',
              items: { type: 'number' },
            },
          },
          required: ['title'],
        },
      },
    },
    required: ['title', 'items'],
  },
  finish: {
    type: 'object',
    additionalProperties: false,
    properties: {
      body: { type: 'string', description: 'Pull-request body; include required sections.' },
      base_branch: { type: 'string' },
      remote: { type: 'string' },
      outcome: { enum: ['adopt', 'reject', 'learned'], description: 'Experiment outcome; required when finishing an experiment task.' },
      evidence: { type: 'string', description: 'Optional acceptance context recorded with the generated merge/gate evidence.' },
      learned: { type: 'array', description: 'What the task produced, recorded with its completion.' },
      follow_ups: { type: 'array', description: 'Follow-up work created with its completion.' },
    },
  },
};

function descriptor(name: TaskActionName, description: string): TaskActionDescriptor {
  return {
    name,
    description,
    requires_task: name === 'finish',
    input_schema: ACTION_SCHEMAS[name],
    valid_when: name === 'plan.workstream'
      ? 'session planning with no task selected'
      : 'an open, non-parent code task in progress or verification',
  };
}

const PLAN_WORKSTREAM = descriptor(
  'plan.workstream',
  'Create a workstream parent with its final children and implementation items from a plan.',
);
const FINISH = descriptor(
  'finish',
  'Run the required code checks, create and require the YAPA review task for independent review, enforce the active project\'s pre-push local-branch requirement, integrate the session worktree, create any restart/verification step, and complete the code task. When a previous finish left the task needs-human with a stored pull request that a person has since merged, finish instead reads that pull request, verifies the recorded head and merge commit on the remote base branch, records the merge evidence, and continues the same post-merge path.',
);

function actionError(action: string, message: string, taskId?: string, available: readonly string[] = []): TaskActionError {
  return new TaskActionError(message, action, taskId, available);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function priority(value: unknown): TaskPriority | undefined {
  return value === 'critical' || value === 'high' || value === 'medium' || value === 'low' ? value : undefined;
}

/** Whether a task is one for which the finish action is state-valid. */
export function finishEligible(task: TaskResult): boolean {
  const stage = taskStageOf(task.metadata);
  return !isTaskClosed(task.metadata)
    && !isProgramTask(task.metadata)
    && !isDecisionTask(task.metadata)
    && !task.metadata.review_of
    && !task.metadata.spec_change_request
    && !task.metadata.spec_change_batch
    && (stage === 'in_progress' || stage === 'verifying');
}

function taskSummary(task: TaskResult): TaskActionList['task'] {
  return { id: task.id, title: task.title, stage: taskStageOf(task.metadata) };
}

async function soleClaimedTask(collection: string, sessionId: string): Promise<TaskResult | undefined> {
  const tasks = await listTasks({ collection, includeComplete: false, includeUpcoming: true }).catch(() => []);
  const mine = tasks.filter(task => finishEligible(task) && claimHeldBy(task, sessionId));
  return mine.length === 1 ? mine[0] : undefined;
}

/** The actions valid for the current state, with their input schemas. */
export async function listTaskActions(collection: string, taskId?: string, sessionId?: string): Promise<TaskActionList> {
  if (!taskId && sessionId) {
    const mine = await soleClaimedTask(collection, sessionId);
    if (mine) return { collection, task: taskSummary(mine), actions: [PLAN_WORKSTREAM, FINISH] };
  }
  if (!taskId) return { collection, actions: [PLAN_WORKSTREAM] };
  const task = await getTask(taskId);
  if (!task || task.collection !== collection) {
    throw actionError('list', `Task ${taskId} was not found in collection ${collection}.`, taskId);
  }
  if (sessionId && !claimHeldBy(task, sessionId)) {
    return { collection, task: taskSummary(task), actions: [] };
  }
  return {
    collection,
    task: taskSummary(task),
    actions: finishEligible(task) ? [FINISH] : [],
  };
}

function claimHeldBy(task: TaskResult, sessionId: string | undefined): boolean {
  if (!sessionId) return false;
  if (task.metadata.claim_unshared === sessionId) return true;
  let claim = task.metadata.claim as { session?: string } | string | undefined;
  if (typeof claim === 'string') {
    try { claim = JSON.parse(claim) as { session?: string }; } catch { claim = undefined; }
  }
  return (claim as { session?: string } | undefined)?.session === sessionId;
}

function defaultPlanBrief(title: string) {
  return {
    outcome: title,
    acceptance: `All required children of "${title}" are complete with recorded evidence and the outcome is verified.`,
    non_goals: 'Keep to the requested outcome; no unrelated scope.',
    constraints: 'Follow project conventions and rules.',
    access: 'Use the existing local workspace and tools.',
    human_actions: 'Stop for actions reserved to a person.',
  };
}

// Validate item index dependencies before creating anything, so a malformed
// plan cannot leave a half-built tree behind.
function validateItemDependencies(items: unknown[]): number[][] {
  const edges: number[][] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const raw = item && typeof item === 'object' ? (item as Record<string, unknown>).blocked_by : undefined;
    if (raw === undefined) {
      edges.push([]);
      continue;
    }
    if (!Array.isArray(raw)) throw actionError('plan.workstream', `items[${i}].blocked_by must be an array of item indexes.`);
    const deps: number[] = [];
    for (const value of raw) {
      if (!Number.isInteger(value) || (value as number) < 0 || (value as number) >= items.length || value === i) {
        throw actionError('plan.workstream', `items[${i}].blocked_by must reference another item in this plan.`);
      }
      if (!deps.includes(value as number)) deps.push(value as number);
    }
    edges.push(deps);
  }
  const state = new Array<number>(items.length).fill(0);
  const visit = (index: number): void => {
    if (state[index] === 1) throw actionError('plan.workstream', 'The item dependencies contain a cycle.');
    if (state[index] === 2) return;
    state[index] = 1;
    for (const dep of edges[index]) visit(dep);
    state[index] = 2;
  };
  for (let i = 0; i < edges.length; i++) visit(i);
  return edges;
}

async function runPlanWorkstream(input: TaskActionRunInput): Promise<TaskActionRunResult> {
  if (input.taskId) {
    throw actionError('plan.workstream', 'plan.workstream creates a new session-scoped plan and does not take a task.', input.taskId);
  }
  const raw = input.inputs ?? {};
  const title = nonEmptyString(raw.title);
  if (!title) throw actionError('plan.workstream', 'plan.workstream requires inputs.title.');
  if (!Array.isArray(raw.items) || raw.items.length === 0) {
    throw actionError('plan.workstream', 'plan.workstream requires a non-empty inputs.items array.');
  }
  const items = raw.items as unknown[];
  const parsedItems = items.map((rawItem, index) => {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      throw actionError('plan.workstream', `items[${index}] must be an object with a title.`);
    }
    const item = rawItem as Record<string, unknown>;
    const itemTitle = nonEmptyString(item.title);
    if (!itemTitle) throw actionError('plan.workstream', `items[${index}].title is required.`);
    return {
      title: itemTitle,
      value: nonEmptyString(item.value),
      acceptance: nonEmptyString(item.acceptance),
      non_goals: nonEmptyString(item.non_goals),
      size_hint: nonEmptyString(item.size_hint),
      priority: priority(item.priority),
    };
  });
  const titles = parsedItems.map(item => item.title);
  if (new Set(titles).size !== titles.length) {
    throw actionError('plan.workstream', 'plan.workstream item titles must be unique within one plan.');
  }
  const dependencies = validateItemDependencies(items);
  const defaults = defaultPlanBrief(title);
  const outcome = nonEmptyString(raw.outcome) ?? defaults.outcome;
  const acceptance = nonEmptyString(raw.acceptance) ?? defaults.acceptance;
  const nonGoals = nonEmptyString(raw.non_goals) ?? defaults.non_goals;
  const constraints = nonEmptyString(raw.constraints) ?? defaults.constraints;
  const access = nonEmptyString(raw.access) ?? defaults.access;
  const humanActions = nonEmptyString(raw.human_actions) ?? defaults.human_actions;
  const sizeHint = nonEmptyString(raw.size_hint) ?? 'program tracker (children <= 1 day)';
  const planPriority = priority(raw.priority) ?? 'medium';
  const normalizedTitle = title.toLowerCase().replace(/\s+/g, ' ').trim();
  const key = nonEmptyString(raw.key)
    ?? (input.sessionId ? `action.plan.workstream:${input.sessionId}:${normalizedTitle}` : undefined);
  const flow = await ensureWorkstreamFlow({
    collection: input.collection,
    title,
    ...(key ? { key } : {}),
    priority: planPriority,
    value: outcome,
    acceptance,
    non_goals: nonGoals,
    size_hint: sizeHint,
    tags: ['action-plan'],
    brief: { outcome, acceptance, non_goals: nonGoals, constraints, access, human_actions: humanActions },
    ...(input.sessionId ? { createdBySession: input.sessionId } : {}),
    createdByActor: input.actor ?? 'agent',
  });
  // A keyed retry reconciles the requested items instead of duplicating the
  // parent or claiming success while some items are still missing.
  const existing = new Map<string, string>();
  for (const id of flow.implementation) {
    const child = await getTask(id);
    if (child) existing.set(child.title, child.id);
  }
  const childIds: string[] = [];
  let added = 0;
  for (const item of parsedItems) {
    const already = existing.get(item.title);
    if (already) {
      childIds.push(already);
      continue;
    }
    const created = await createTaskWithMetadata(item.title, {
      status: 'pending',
      priority: item.priority ?? planPriority,
      value: item.value ?? outcome,
      acceptance: item.acceptance ?? acceptance,
      non_goals: item.non_goals,
      size_hint: item.size_hint ?? '<= 1 day',
      tags: ['action-plan'],
      ...(input.sessionId ? { created_by_session: input.sessionId } : {}),
      created_by_actor: 'action',
    }, input.collection, { allowDuplicate: true });
    await attachImplementationChild(flow.parentId, created.id);
    existing.set(item.title, created.id);
    childIds.push(created.id);
    added++;
  }
  for (let i = 0; i < childIds.length; i++) {
    for (const dep of dependencies[i] ?? []) await addDependency(childIds[i], childIds[dep]);
  }
  const finalView = await getWorkstreamFlow(flow.parentId).catch(() => flow);
  return {
    action: 'plan.workstream',
    status: 'done',
    summary: flow.created
      ? `Created workstream ${flow.parentId} with ${added} implementation child task(s) and ${Object.keys(finalView.final).length} final child task(s).`
      : `Workstream ${flow.parentId} already existed; reconciled ${added} missing implementation child task(s) (requested ${childIds.length}).`,
    collection: input.collection,
    task_id: flow.parentId,
    parent_id: flow.parentId,
    result: {
      created: flow.created,
      parent_id: flow.parentId,
      phase: finalView.phase,
      final_children: finalView.final,
      implementation_children: childIds,
      children: finalView.children,
    },
  };
}

interface ReviewTaskState {
  id: string;
  created: boolean;
  status: string;
  done: boolean;
  evidence?: string;
}

/**
 * The YAPA-created review task for a code task. A reviewer records what it
 * checked as evidence; only a done review task with evidence satisfies the
 * independent-review gate. Retrying a cancelled or failed review creates a
 * new task instead of trusting the old closure.
 */
async function ensureReviewTask(task: TaskResult, sessionId: string): Promise<ReviewTaskState> {
  const collection = task.collection;
  const existingId = typeof task.metadata.review_task_id === 'string' ? task.metadata.review_task_id : undefined;
  if (existingId) {
    const existing = await getTask(existingId);
    if (existing && existing.collection === collection) {
      const status = String(existing.metadata.status ?? '');
      const resolution = String(existing.metadata.resolution ?? 'done');
      const evidence = typeof existing.metadata.evidence === 'string' && existing.metadata.evidence.trim()
        ? existing.metadata.evidence.trim() : undefined;
      const done = status === 'complete' && resolution === 'done' && !!evidence;
      if (status !== 'complete' || done) {
        await addDependency(task.id, existing.id);
        return { id: existing.id, created: false, status, done, ...(evidence ? { evidence } : {}) };
      }
    }
  }
  const made = await createTaskWithMetadata(`Independent review of ${task.id}: ${task.title}`, {
    status: 'pending',
    priority: 'high',
    value: `Independent review is required before ${task.id} can integrate and complete.`,
    acceptance: `The review checks ${task.id}'s change against its acceptance, records its findings as evidence, and closes done only when no blocking finding remains.`,
    size_hint: '<= 1 hour',
    notes: `YAPA created this review task for ${task.id} (${task.title}) because finish requires independent-review evidence. `
      + `Review the change against the task's acceptance and record what you checked. Close this task done only when no blocking finding remains; `
      + `otherwise file follow-ups and leave it open or cancel it for a new review.`,
    tags: ['review', 'auto'],
    review_of: task.id,
    required_steps: universalCompletionSteps({}),
    ...(sessionId ? { created_by_session: sessionId } : {}),
    created_by_actor: 'action',
  }, collection, { allowDuplicate: true });
  await addDependency(task.id, made.id);
  await updateTask(task.id, { review_task_id: made.id }, { session: sessionId, actor: 'agent' });
  return { id: made.id, created: true, status: 'pending', done: false };
}

function markReviewDone(steps: readonly CompletionStep[], review: ReviewTaskState): CompletionStep[] {
  return recordCompletionStep(
    steps,
    'review',
    `review task ${review.id} closed done${review.evidence ? `: ${review.evidence}` : ''}`,
    'review-task',
  );
}

function generatedEvidence(
  input: TaskActionRunInput,
  mergeCommit: string,
  pullRequest: string | undefined,
  ruleResults: readonly { id: string; passed: boolean; trigger?: string }[] = [],
  resumed = false,
  personMerged = false,
): string {
  const rules = ruleResults
    .filter(rule => rule.trigger !== 'post_merge')
    .map(rule => `${rule.id}:${rule.passed ? 'passed' : 'failed'}`);
  const extra = nonEmptyString(input.inputs?.evidence);
  const verb = personMerged
    ? 'recorded the person-performed merge of'
    : resumed ? 'confirmed the prior merge of' : 'merged';
  return [
    `Finish action ${verb} ${mergeCommit}${pullRequest ? ` (${pullRequest})` : ''}.`,
    rules.length ? `Recorded gates: ${rules.join('; ')}.` : '',
    extra ?? '',
  ].filter(Boolean).join(' ');
}

async function runFinish(input: TaskActionRunInput): Promise<TaskActionRunResult> {
  if (!input.taskId) throw actionError('finish', 'finish requires a task id.');
  const task = await getTask(input.taskId);
  if (!task || task.collection !== input.collection) {
    throw actionError('finish', `Task ${input.taskId} was not found in collection ${input.collection}.`, input.taskId);
  }
  if (!finishEligible(task)) {
    throw actionError(
      'finish',
      `finish is not valid for ${task.id} in stage ${taskStageOf(task.metadata)}; it applies to an open, non-parent code task in progress or verification.`,
      task.id,
    );
  }
  if (!input.sessionId) throw actionError('finish', 'finish needs the calling session to locate its worktree and claim.', task.id);
  if (!claimHeldBy(task, input.sessionId)) {
    throw actionError('finish', `Task ${task.id} is not claimed by this session; claim it before finishing.`, task.id);
  }
  const ctx = { session: input.sessionId, actor: 'agent' as const };
  const steps = await ensureRequiredSteps(task.collection, task.metadata);
  const raw = input.inputs ?? {};
  const experiment = task.metadata.task_type === 'experiment';
  const outcome = raw.outcome;
  if (experiment && outcome !== 'adopt' && outcome !== 'reject' && outcome !== 'learned') {
    throw actionError('finish', `finish requires inputs.outcome (adopt, reject or learned) for experiment task ${task.id}.`, task.id);
  }
  if (raw.learned !== undefined && !Array.isArray(raw.learned)) throw actionError('finish', 'finish inputs.learned must be an array.', task.id);
  validateLearned(Array.isArray(raw.learned) ? raw.learned as LearnedItem[] : []);
  if (raw.follow_ups !== undefined) {
    if (!Array.isArray(raw.follow_ups)) throw actionError('finish', 'finish inputs.follow_ups must be an array.', task.id);
    for (const followUp of raw.follow_ups) {
      if (!followUp || typeof followUp !== 'object' || !nonEmptyString((followUp as Record<string, unknown>).title)) {
        throw actionError('finish', 'Every finish follow-up needs a title.', task.id);
      }
    }
  }
  const stored = task.metadata.integration as TaskIntegrationState | undefined;
  const storedMerged = stored?.status === 'merged' && typeof stored.mergeCommit === 'string' && !!stored.mergeCommit;
  let effectiveSteps = steps;
  const reviewStep = steps.find(step => step.id === 'review' && step.required);
  if (reviewStep) {
    const review = await ensureReviewTask(task, input.sessionId);
    if (!review.done) {
      return {
        action: 'finish',
        status: 'needs-evidence',
        summary: review.created
          ? `YAPA created review task ${review.id} for ${task.id}; it must be completed with review evidence before finish can integrate.`
          : `Review task ${review.id} for ${task.id} is still open; close it with evidence before finishing.`,
        collection: task.collection,
        task_id: task.id,
        review_task_id: review.id,
        required_action: 'review',
        result: { review_task_id: review.id, review_task_created: review.created },
      };
    }
    effectiveSteps = markReviewDone(steps, review);
    if (JSON.stringify(effectiveSteps) !== JSON.stringify(steps)) {
      await updateTask(task.id, { required_steps: effectiveSteps }, ctx);
    }
  }
  const openDeps: string[] = [];
  for (const depId of metadataList(task.metadata.depends_on)) {
    if (!depId || depId === task.id) continue;
    const dep = await getTask(depId).catch(() => null);
    if (dep && !isTaskClosed(dep.metadata)) openDeps.push(depId);
  }
  if (openDeps.length) {
    return {
      action: 'finish',
      status: 'blocked',
      summary: `finish is waiting for open dependencies of ${task.id}: ${openDeps.join(', ')}.`,
      collection: task.collection,
      task_id: task.id,
      result: { open_dependencies: openDeps },
    };
  }
  const laterSteps = incompleteRequiredSteps(effectiveSteps).filter(step =>
    step.id !== 'review' && step.id !== 'verification' && step.id !== 'outcome'
    && !step.id.startsWith('lifecycle:') && !step.id.startsWith('rule:'));
  if (laterSteps.length) {
    return {
      action: 'finish',
      status: 'blocked',
      summary: `finish cannot complete ${task.id}: required step(s) other than the code lifecycle are pending (${laterSteps.map(step => step.id).join(', ')}).`,
      collection: task.collection,
      task_id: task.id,
      required_action: laterSteps[0].id,
      result: { pending_steps: laterSteps.map(step => step.id) },
    };
  }
  if (!storedMerged && !readSessionWorktreeRecord(input.sessionId)) {
    throw actionError('finish', `This session has no recorded worktree for ${task.id}.`, task.id);
  }
  let mergeCommit: string | undefined;
  let pullRequest: string | undefined;
  let ruleResults: TaskIntegrationState['ruleResults'] = [];
  let integration: TaskIntegrationState | undefined;
  let resumed = false;
  let personMerged = false;
  if (storedMerged) {
    // Integration already merged but completion was refused or interrupted:
    // finish resumes from the recorded merge instead of wedging the task.
    mergeCommit = stored.mergeCommit;
    pullRequest = stored.pullRequest;
    ruleResults = stored.ruleResults ?? [];
    integration = stored;
    resumed = true;
  } else {
    const run = await runTaskIntegration({
      taskId: task.id,
      sessionId: input.sessionId,
      ...(nonEmptyString(raw.base_branch) ? { baseBranch: nonEmptyString(raw.base_branch) } : {}),
      ...(nonEmptyString(raw.remote) ? { remote: nonEmptyString(raw.remote) } : {}),
      ...(nonEmptyString(raw.body) ? { body: nonEmptyString(raw.body) } : {}),
    });
    const outcome = run.outcome;
    integration = run.integration ?? (await getTask(task.id))?.metadata.integration as TaskIntegrationState | undefined;
    if (outcome.status === 'merged') {
      mergeCommit = outcome.mergeCommit;
      pullRequest = outcome.pullRequest.url;
      ruleResults = outcome.ruleResults ?? [];
      personMerged = run.personMerged === true;
    } else if (integration?.status === 'merged' && typeof integration.mergeCommit === 'string' && integration.mergeCommit) {
      // A retry can find the branch already merged; the stored merge is the
      // verified result and finish still completes the task.
      mergeCommit = integration.mergeCommit;
      pullRequest = integration.pullRequest;
      ruleResults = integration.ruleResults ?? [];
      resumed = true;
    } else {
      const status = outcome.status === 'needs-human' ? 'needs-human' as const
        : outcome.status === 'blocked' ? 'blocked' as const
          : 'no-change' as const;
      const reason = 'reason' in outcome ? outcome.reason : 'No tracked changes were found for this code task.';
      return {
        action: 'finish',
        status,
        summary: `finish could not complete ${task.id}: ${reason}`,
        collection: task.collection,
        task_id: task.id,
        ...(integration ? { integration } : {}),
        result: { outcome: outcome.status, ...(reason ? { reason } : {}) },
      };
    }
  }
  if (!mergeCommit) throw actionError('finish', `Task ${task.id} has no verified merge commit to finish.`, task.id);
  const evidence = generatedEvidence(input, mergeCommit, pullRequest, ruleResults, resumed, personMerged);
  await updateTask(task.id, {
    status: 'verifying',
    evidence,
    ...(experiment ? { outcome: outcome as 'adopt' | 'reject' | 'learned' } : {}),
  }, ctx);
  await completeTask(
    task.id,
    undefined,
    ctx,
    {
      ...(Array.isArray(raw.learned) ? { learned: raw.learned as LearnedItem[] } : {}),
      ...(Array.isArray(raw.follow_ups) ? { follow_ups: raw.follow_ups as FollowUp[] } : {}),
    },
    { evidence },
  );
  return {
    action: 'finish',
    status: 'done',
    summary: `Finished ${task.id}: ${personMerged
      ? 'recorded the person-performed merge of'
      : resumed ? 'confirmed the prior merge of' : 'merged'} ${mergeCommit} and recorded completion evidence.`,
    collection: task.collection,
    task_id: task.id,
    integration: (await getTask(task.id))?.metadata.integration as TaskIntegrationState | undefined ?? integration,
    result: {
      merge_commit: mergeCommit,
      pull_request: pullRequest,
      completed: true,
    },
  };
}

/**
 * Invoke one valid action for the session's or task's current state.
 * Invalid actions are refused with the available action names.
 */
export async function runTaskAction(input: TaskActionRunInput): Promise<TaskActionRunResult> {
  const listed = await listTaskActions(input.collection, input.taskId, input.sessionId);
  const validNames = listed.actions.map(action => action.name);
  const taskId = input.taskId ?? (input.action === 'finish' ? listed.task?.id : undefined);
  if (!validNames.includes(input.action as TaskActionName)) {
    throw actionError(
      input.action,
      `Action "${input.action}" is not valid for ${taskId ? `task ${taskId}'s current state` : 'session planning'}; available actions: ${validNames.join(', ') || 'none'}.`,
      taskId,
      validNames,
    );
  }
  const actionInput = taskId === input.taskId ? input : { ...input, taskId };
  if (input.action === 'plan.workstream') return runPlanWorkstream(actionInput);
  if (input.action === 'finish') return runFinish(actionInput);
  throw actionError(input.action, `Unknown action "${input.action}".`, taskId, validNames);
}

/**
 * Whether a direct completion path would bypass finish for code work. A
 * task is code work when it has integration state or the calling session's
 * worktree has changes since its base. Tasks without code work keep their
 * ordinary completion path.
 */
export async function taskRequiresFinishBeforeCompletion(taskId: string, sessionId?: string): Promise<boolean> {
  const task = await getTask(taskId).catch(() => null);
  if (!task || isTaskClosed(task.metadata) || task.metadata.review_of) return false;
  if (task.metadata.spec_change_request || task.metadata.spec_change_batch) return false;
  if (task.metadata.integration && typeof task.metadata.integration === 'object') return true;
  // A program/decision marker is not an exemption for code work that already
  // has integration state, but ordinary non-delivery tasks keep their path.
  if (isProgramTask(task.metadata) || isDecisionTask(task.metadata)) return false;
  if (!sessionId) return false;
  const record = readSessionWorktreeRecord(sessionId);
  if (!record) return false;
  const components = record.repositories?.length
    ? record.repositories
    : [{ path: record.path, baseCommit: record.baseCommit }];
  for (const component of components) {
    if (await worktreeHasChangesSinceBase(component.path, component.baseCommit).catch(() => true)) return true;
  }
  return false;
}

/** Direct integration is always a code-work bypass; finish owns that procedure. */
export async function taskRequiresFinishForIntegration(taskId: string): Promise<boolean> {
  const task = await getTask(taskId).catch(() => null);
  if (!task || isTaskClosed(task.metadata) || task.metadata.review_of) return false;
  return !task.metadata.spec_change_request && !task.metadata.spec_change_batch;
}
