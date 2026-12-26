/**
 * Task-level integration: run a task's session worktree through the project's
 * git integration lifecycle and record the outcome on the task.
 *
 * A merged result records verified merge evidence on the task. A human-required,
 * conflicted or failed merge leaves the task incomplete: it becomes blocked,
 * tagged needs-human and records the lifecycle reason, so the task cannot be
 * completed until it is merged (TaskMergeRequiredError in updateTask).
 */
import { getTask, updateTask } from './update.js';
import { metadataList } from '../metadata-adapter.js';
import { getActiveProjectSpec } from '../specs/store.js';
import { evaluateTaskSpecAdmission } from '../specs/admission.js';
import { readSessionWorktreeRecord, writeSessionWorktreeRecord } from '../worktrees/registry.js';
import {
  integrateWorktree,
  type IntegrationBlockedStage,
  type IntegrationCommandRunner,
  type IntegrationOutcome,
  type PullRequestService,
} from '../worktrees/integration.js';
import type { LifecycleCategory, LifecyclePolicy } from '../specs/lifecycle.js';
import type { TaskIntegrationState } from './integration-state.js';
import { ensureRestartVerificationTask, type RestartVerification } from './restart.js';

export class TaskIntegrationError extends Error {
  readonly code = 'task_integration';
  constructor(message: string) {
    super(message);
    this.name = 'TaskIntegrationError';
  }
}

export interface RunTaskIntegrationInput {
  taskId: string;
  sessionId: string;
  gates: {
    testsPassed: boolean;
    reviewPassed: boolean;
    hasConflicts?: boolean;
    categories?: LifecycleCategory[];
  };
  baseBranch?: string;
  remote?: string;
  /** Pull-request body; when omitted YAPA uses "Task <id>: <title>". */
  body?: string;
  /** When omitted, the active project spec's lifecycle policy is resolved. */
  policy?: LifecyclePolicy;
  pullRequests?: PullRequestService;
  run?: IntegrationCommandRunner;
  /** Used by tests or callers that already resolved the session worktree. */
  worktree?: { path: string; branch: string; repositoryRoot: string };
}

export interface TaskIntegrationRun {
  taskId: string;
  taskTitle: string;
  outcome: IntegrationOutcome;
  integration?: TaskIntegrationState;
  /** The needs-human restart/verification child created after a verified merge. */
  restart?: RestartVerification;
}

/** Run the integration lifecycle for a task's session worktree and record the result. */
export async function runTaskIntegration(input: RunTaskIntegrationInput): Promise<TaskIntegrationRun> {
  const task = await getTask(input.taskId);
  if (!task) throw new TaskIntegrationError(`Task ${input.taskId} not found`);
  const worktree = input.worktree ?? readSessionWorktreeRecord(input.sessionId);
  if (!worktree) {
    throw new TaskIntegrationError(`session ${input.sessionId} has no recorded worktree for task ${task.id}`);
  }
  const activeSpec = await getActiveProjectSpec(task.collection);
  const admission = evaluateTaskSpecAdmission(task.metadata.spec_check, activeSpec);
  const outcome = await integrateWorktree({
    collection: task.collection,
    taskId: task.id,
    taskTitle: task.title,
    worktreePath: worktree.path,
    branch: worktree.branch,
    repositoryRoot: worktree.repositoryRoot,
    taskTags: metadataList(task.metadata.tags),
    gates: {
      specCheckConforms: admission.ready,
      testsPassed: input.gates.testsPassed,
      reviewPassed: input.gates.reviewPassed,
      ...(input.gates.hasConflicts !== undefined ? { hasConflicts: input.gates.hasConflicts } : {}),
      ...(input.gates.categories ? { categories: input.gates.categories } : {}),
    },
    ...(input.baseBranch ? { baseBranch: input.baseBranch } : {}),
    ...(input.remote ? { remote: input.remote } : {}),
    ...(input.body ? { body: input.body } : {}),
    ...(input.policy ? { policy: input.policy } : {}),
    ...(input.pullRequests ? { pullRequests: input.pullRequests } : {}),
    ...(input.run ? { run: input.run } : {}),
  });
  const now = Math.floor(Date.now() / 1000);
  const ctx = { session: input.sessionId, actor: 'agent' as const };
  if (outcome.status === 'merged') {
    const integration: TaskIntegrationState = {
      status: 'merged',
      branch: outcome.branch,
      worktree: worktree.path,
      commit: outcome.commit,
      mergeCommit: outcome.mergeCommit,
      pullRequest: outcome.pullRequest.url,
      ...(outcome.ruleResults?.length ? { ruleResults: outcome.ruleResults } : {}),
      updatedAt: now,
    };
    await updateTask(task.id, { integration }, ctx);
    const record = readSessionWorktreeRecord(input.sessionId);
    if (record) {
      writeSessionWorktreeRecord({ ...record, baseCommit: outcome.commit, createdAt: record.createdAt });
    }
    const restart = await ensureRestartVerificationTask({
      taskId: task.id,
      mergeCommit: outcome.mergeCommit,
      pullRequest: outcome.pullRequest.url,
    });
    return { taskId: task.id, taskTitle: task.title, outcome, integration, restart };
  }
  if (outcome.status === 'needs-human' || outcome.status === 'blocked') {
    const integration: TaskIntegrationState = {
      status: outcome.status === 'needs-human' ? 'needs-human' : 'blocked',
      branch: outcome.branch,
      worktree: worktree.path,
      ...(outcome.commit ? { commit: outcome.commit } : {}),
      ...(outcome.pullRequest ? { pullRequest: outcome.pullRequest.url } : {}),
      reason: outcome.reason,
      ...(outcome.ruleResults?.length ? { ruleResults: outcome.ruleResults } : {}),
      updatedAt: now,
    };
    const tags = [...new Set([...metadataList(task.metadata.tags), 'needs-human'])];
    await updateTask(task.id, {
      paused: true,
      blockedNextActor: 'human',
      tags,
      blockedReason: outcome.reason,
      integration,
    }, ctx);
    return { taskId: task.id, taskTitle: task.title, outcome, integration };
  }
  // A retry can find the branch already merged and produce no-changes. If the
  // earlier run recorded the merge but failed before creating its restart
  // child, this path repairs that missing handoff instead of leaving the
  // parent free to close without verification.
  const current = await getTask(task.id);
  const stored = current?.metadata.integration as TaskIntegrationState | undefined;
  if (stored?.status === 'merged' && typeof stored.mergeCommit === 'string' && stored.mergeCommit) {
    const restart = await ensureRestartVerificationTask({
      taskId: task.id,
      mergeCommit: stored.mergeCommit,
      ...(typeof stored.pullRequest === 'string' ? { pullRequest: stored.pullRequest } : {}),
    });
    return { taskId: task.id, taskTitle: task.title, outcome, integration: stored, restart };
  }
  return { taskId: task.id, taskTitle: task.title, outcome };
}

export type { IntegrationBlockedStage };
