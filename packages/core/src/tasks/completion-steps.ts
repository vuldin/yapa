/**
 * Per-task completion checklist (YAPA-FLOW-1, YAPA-LIFECYCLE-1).
 *
 * Required steps turn "done" from prose the agent has to remember into a
 * machine-checkable list. Steps are derived from the active project spec
 * (lifecycle policy and block-mode yapa-rules), the task kind and its flow
 * role. The completion gate in tasks/update.ts refuses to complete a task
 * while any required step is still pending; turn-end steering, goal gating
 * and the injector read the same list.
 *
 * Status is reconciled from the task's recorded facts: verification evidence,
 * a merged integration state and its rule results. Nothing here trusts a
 * step to be done merely because the agent says it is.
 */
import { metadataList } from '../metadata-adapter.js';
import { parseLifecyclePolicy, type LifecycleCategory, type LifecycleStep } from '../specs/lifecycle.js';
import { parseProjectRules, projectRuleApplies } from '../specs/rules.js';
import { getActiveProjectSpec } from '../specs/store.js';
import { isDecisionTask } from '../specs/admission.js';
import type { TaskIntegrationState } from './integration-state.js';

export type CompletionStepStatus = 'pending' | 'done' | 'waived';

export interface CompletionStep {
  id: string;
  label: string;
  required: boolean;
  status: CompletionStepStatus;
  source?: string;
  evidence?: string;
  completed_at?: number;
  completed_by?: string;
}

export class TaskCompletionStepsError extends Error {
  readonly code = 'task_completion_steps';
  constructor(readonly taskId: string, readonly missing: readonly CompletionStep[]) {
    super(
      `Task ${taskId} still has required completion step(s) pending: ${missing.map(step => `${step.label} (${step.id})`).join('; ')}. `
      + 'Satisfy them with recorded evidence before completing the task.',
    );
    this.name = 'TaskCompletionStepsError';
  }
}

const LIFECYCLE_LABELS: Record<LifecycleStep, string> = {
  worktree: 'Work in the session worktree and branch',
  commit: 'Commit the change',
  push: 'Push the branch',
  pull_request: 'Open the pull request',
  gates: 'Project tests and gates pass',
  merge: 'Merge the change',
  verify_merged: 'Verify the merged commit on the base branch',
  cleanup: 'Clean up the session worktree',
};

function step(id: string, label: string, source: string, required = true): CompletionStep {
  return { id, label, required, status: 'pending', source };
}

function categoriesFor(tags: readonly string[]): LifecycleCategory[] {
  const categories = new Set<LifecycleCategory>(['code']);
  if (tags.some(tag => tag === 'release' || tag === 'release-flow' || tag.startsWith('release-step:'))) categories.add('release');
  if (tags.some(tag => tag === 'spec' || tag === 'spec-approval')) categories.add('spec');
  return [...categories];
}

/** Update each step's status from the task's recorded facts, preserving explicit waivers/done steps. */
export function reconcileCompletionSteps(
  steps: readonly CompletionStep[],
  metadata: Record<string, any>,
): CompletionStep[] {
  const integration = metadata.integration as TaskIntegrationState | undefined;
  const merged = integration?.status === 'merged' && !!integration.mergeCommit;
  const ruleResults = Array.isArray(integration?.ruleResults) ? integration.ruleResults : [];
  const evidence = typeof metadata.evidence === 'string' ? metadata.evidence.trim() : '';
  const verified = !!evidence && (
    metadata.status === 'verifying'
    || metadata.status === 'complete'
    || metadata.verifying_at != null
    || metadata.verified_at != null
  );
  return steps.map(original => {
    if (original.status === 'waived') return { ...original };
    let done = original.status === 'done';
    let stepEvidence = original.evidence;
    const setDone = (value: boolean, valueEvidence?: string): void => {
      if (!value) return;
      done = true;
      if (!stepEvidence && valueEvidence) stepEvidence = valueEvidence;
    };
    if (original.id === 'verification') {
      setDone(verified, evidence || undefined);
    } else if (original.id === 'outcome') {
      setDone(!!metadata.outcome, metadata.outcome ? String(metadata.outcome) : undefined);
    } else if (original.id === 'review') {
      setDone(merged, integration?.pullRequest || integration?.mergeCommit);
    } else if (original.id.startsWith('lifecycle:')) {
      const lifecycle = original.id.slice('lifecycle:'.length) as LifecycleStep;
      if (lifecycle === 'worktree') setDone(!!(integration?.branch || integration?.worktree || integration?.commit || merged), integration?.branch);
      else if (lifecycle === 'commit') setDone(!!(integration?.commit || merged), integration?.commit);
      else if (lifecycle === 'push' || lifecycle === 'pull_request') setDone(!!(integration?.pullRequest || merged), integration?.pullRequest);
      else if (lifecycle === 'gates') setDone(merged, merged ? 'merged after gates passed' : undefined);
      else if (lifecycle === 'merge' || lifecycle === 'verify_merged') setDone(merged, integration?.mergeCommit);
    } else if (original.id.startsWith('rule:')) {
      const ruleId = original.id.slice('rule:'.length);
      const result = ruleResults.find(entry => entry.id === ruleId);
      setDone(result?.passed === true, result ? `${ruleId}: ${result.passed ? 'passed' : 'failed'}` : undefined);
    }
    return {
      ...original,
      status: done ? 'done' as const : 'pending' as const,
      ...(stepEvidence ? { evidence: stepEvidence } : {}),
      ...(done && !original.completed_at ? { completed_at: Math.floor(Date.now() / 1000) } : {}),
    };
  });
}

/**
 * The checklist required for a task. Tasks that are not ordinary delivery
 * work (program parents, completed ledgers, spec-change requests) keep their
 * existing dedicated gates and get an empty list. Without an active project
 * spec the universal verification (and experiment outcome) steps still apply.
 */
export async function deriveRequiredSteps(
  collection: string,
  metadata: Record<string, any>,
): Promise<CompletionStep[]> {
  // A decision task is a person's choice, not delivery work: verification is
  // the only step; code lifecycle, review and project-rule gates do not apply.
  if (isDecisionTask(metadata)) return universalCompletionSteps(metadata);
  // A review task verifies another task; it is not itself a code change.
  if (metadata.review_of) return universalCompletionSteps(metadata);
  if (
    metadata.status === 'complete'
    || metadata.program === true
    || metadata.spec_change_request
    || metadata.spec_change_batch
  ) return [];
  const tags = metadataList(metadata.tags);
  const steps = universalCompletionSteps(metadata);
  const spec = await getActiveProjectSpec(collection).catch(() => null);
  if (!spec) return reconcileCompletionSteps(steps, metadata);
  let policy;
  let rules;
  try {
    policy = parseLifecyclePolicy(spec.content);
    rules = parseProjectRules(spec.content);
  } catch {
    return reconcileCompletionSteps(steps, metadata);
  }
  for (const lifecycle of policy.steps) {
    if (lifecycle === 'cleanup') continue;
    steps.push(step(`lifecycle:${lifecycle}`, LIFECYCLE_LABELS[lifecycle], 'active project lifecycle policy'));
  }
  steps.push(step('review', 'Independent review passed', 'YAPA-LIFECYCLE-1'));
  for (const rule of rules.rules) {
    if (rule.mode !== 'block') continue;
    if (!projectRuleApplies(rule, { tags, categories: categoriesFor(tags) })) continue;
    steps.push(step(`rule:${rule.id}`, `Project rule ${rule.id} passed`, 'project yapa-rules'));
  }
  return reconcileCompletionSteps(steps, metadata);
}

/** The steps that apply even without an active project spec. */
export function universalCompletionSteps(metadata: Record<string, any>): CompletionStep[] {
  const steps = [step('verification', 'Task verified with recorded acceptance evidence', 'YAPA-FLOW-1')];
  if (metadata.task_type === 'experiment') {
    steps.push(step('outcome', 'Experiment outcome recorded', 'YAPA-FLOW-1'));
  }
  return steps;
}

/** Reconcile a stored checklist, or derive one for a legacy task with none yet. */
export async function ensureRequiredSteps(
  collection: string,
  metadata: Record<string, any>,
): Promise<CompletionStep[]> {
  if (Array.isArray(metadata.required_steps)) {
    return reconcileCompletionSteps(metadata.required_steps as CompletionStep[], metadata);
  }
  try {
    return await deriveRequiredSteps(collection, metadata);
  } catch {
    return reconcileCompletionSteps(universalCompletionSteps(metadata), metadata);
  }
}

export function incompleteRequiredSteps(steps: readonly CompletionStep[]): CompletionStep[] {
  return steps.filter(step => step.required && step.status !== 'done' && step.status !== 'waived');
}

export const NO_TRACKED_CHANGE_EVIDENCE =
  'No tracked repository files changed by this task; code lifecycle, review and project-rule steps do not apply.';

/**
 * Tasks already in the verifying lane before the completion-checklist
 * feature (commit c152c9f, Task vuldin-1301, 2026-12-20) have no
 * creation-time checklist. When such a task is verified with recorded
 * evidence, that evidence satisfies its code steps instead of replaying the
 * lifecycle. A task that first reached verifying after the feature keeps the
 * normal integration requirements.
 */
export const COMPLETION_CHECKLIST_INTRODUCED_AT = 1797785609;

export const LEGACY_COMPLETION_EVIDENCE =
  'Task predates the completion checklist; its recorded merge or acceptance evidence satisfies the code lifecycle, review and project-rule steps.';

/** Whether a task was created and already verifying before the checklist existed. */
export function isLegacyChecklistTask(metadata: Record<string, any>): boolean {
  const createdAt = Number(metadata.created_at);
  const verifyingAt = Number(metadata.verifying_at);
  return Number.isFinite(createdAt) && createdAt > 0 && createdAt < COMPLETION_CHECKLIST_INTRODUCED_AT
    && Number.isFinite(verifyingAt) && verifyingAt > 0 && verifyingAt < COMPLETION_CHECKLIST_INTRODUCED_AT;
}

/** Steps that exist only for a tracked repository change. */
function isCodeChangeStep(id: string): boolean {
  return id === 'review' || id.startsWith('lifecycle:') || id.startsWith('rule:');
}

/**
 * Mark code lifecycle, review and project-rule steps not applicable for a task
 * that changed no tracked repository files, or whose legacy recorded evidence
 * satisfies them. Verification (and the experiment outcome) still apply, and
 * steps already done or waived keep their state.
 */
export function waiveCodeCompletionSteps(
  steps: readonly CompletionStep[],
  evidence: string = NO_TRACKED_CHANGE_EVIDENCE,
): CompletionStep[] {
  return steps.map(original => {
    if (original.status === 'done' || original.status === 'waived' || !isCodeChangeStep(original.id)) {
      return { ...original };
    }
    return { ...original, status: 'waived' as const, evidence: original.evidence ?? evidence };
  });
}

/** Record observed evidence for one step (used by the host supervisor, not by prose in the task). */
export function recordCompletionStep(
  steps: readonly CompletionStep[],
  stepId: string,
  evidence: string,
  completedBy = 'supervisor',
): CompletionStep[] {
  const at = Math.floor(Date.now() / 1000);
  let matched = false;
  const next = steps.map(original => {
    if (original.id !== stepId) return original;
    matched = true;
    if (original.status === 'done' || original.status === 'waived') return original;
    return {
      ...original,
      status: 'done' as const,
      evidence: original.evidence ?? evidence,
      completed_at: original.completed_at ?? at,
      completed_by: completedBy,
    };
  });
  return matched ? next : [...steps];
}

/** A compact one-line rendering for injected context and task tool output. */
export function describeCompletionSteps(steps: readonly CompletionStep[] | undefined): string | undefined {
  if (!steps?.length) return undefined;
  const pending = incompleteRequiredSteps(steps);
  if (!pending.length) return 'Completion steps: all required steps done';
  return `Completion steps still required: ${pending.map(step => `${step.id} (${step.label})`).join('; ')}`;
}
