/**
 * A task's terminal outcome.
 *
 * Every closed task keeps the historical `complete` status: older YAPA
 * clients and the existing open-task filters treat it as terminal, so a task
 * closed as a duplicate or cancelled can never resurface as open work.
 * `resolution` says how it closed: done (the old completion path), or a
 * non-done closure (cancelled, duplicate, superseded).
 */

export type TaskResolution = 'done' | 'cancelled' | 'duplicate' | 'superseded';

/** Resolutions that close work without completing it. */
export type CloseResolution = Exclude<TaskResolution, 'done'>;

/** Flat specification fields the intake gate requires before a task can be ready. */
export const TASK_DOR_FIELDS = ['value', 'acceptance', 'size_hint'] as const;
export type TaskDoRField = (typeof TASK_DOR_FIELDS)[number];

export const TASK_RESOLUTIONS: readonly TaskResolution[] = ['done', 'cancelled', 'duplicate', 'superseded'];
export const CLOSE_RESOLUTIONS: readonly CloseResolution[] = ['cancelled', 'duplicate', 'superseded'];

/** A task's type: ordinary delivery work or a timeboxed experiment/spike. */
export const TASK_TYPES = ['task', 'experiment'] as const;
export type TaskType = (typeof TASK_TYPES)[number];

/** The five lifecycle stages a task can be in. Blocking or pausing is an attribute, never a stage. */
export const TASK_STAGES = ['intake', 'ready', 'in_progress', 'verifying', 'closed'] as const;
export type TaskStage = (typeof TASK_STAGES)[number];

export const TASK_STAGE_LABELS: Record<TaskStage, string> = {
  intake: 'intake',
  ready: 'ready',
  in_progress: 'in progress',
  verifying: 'verifying',
  closed: 'closed',
};

const STAGE_BY_STATUS: Record<string, TaskStage> = {
  proposed: 'intake',
  pending: 'ready',
  in_progress: 'in_progress',
  verifying: 'verifying',
  complete: 'closed',
};

const STATUS_BY_STAGE: Record<TaskStage, string> = {
  intake: 'proposed',
  ready: 'pending',
  in_progress: 'in_progress',
  verifying: 'verifying',
  closed: 'complete',
};

/** Read a stage from a stored (possibly legacy) task status plus its pause/gate metadata. */
export function taskStageOf(metadata: Record<string, any> | undefined | null): TaskStage {
  if (metadata?.status === 'blocked') {
    if (metadata?.verifying_at) return 'verifying';
    if (metadata?.started_at) return 'in_progress';
    // Blocked rows that never had a complete definition of ready were not
    // accepted ready work; migration and display keep them in intake.
    return missingDefinitionOfReady(metadata).length ? 'intake' : 'ready';
  }
  if ((TASK_STAGES as readonly string[]).includes(String(metadata?.status))) return metadata?.status as TaskStage;
  return STAGE_BY_STATUS[String(metadata?.status ?? 'pending')] ?? 'ready';
}

/** Parse a stage from user/API input, accepting the legacy status aliases. */
export function taskStageFromInput(value: unknown): TaskStage | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase().replace(/\s+/g, '_');
  if ((TASK_STAGES as readonly string[]).includes(normalized)) return normalized as TaskStage;
  if (normalized === 'proposed') return 'intake';
  if (normalized === 'pending') return 'ready';
  if (normalized === 'complete') return 'closed';
  return undefined;
}

/** The stored status used during the compatibility migration. */
export function storedStatusForStage(stage: TaskStage): string {
  return STATUS_BY_STAGE[stage];
}

/** Whether a task is explicitly paused (or carries the legacy blocked status). */
export function isTaskPaused(metadata: Record<string, any> | undefined | null): boolean {
  if (!metadata) return false;
  return metadata.paused === true || metadata.status === 'blocked';
}

/** A system-enforced workstream flow and the role a task plays in it. */
export const TASK_FLOW_KINDS = ['workstream', 'change'] as const;
export type TaskFlowKind = (typeof TASK_FLOW_KINDS)[number];
export const TASK_FLOW_ROLES = ['implementation', 'documentation', 'tests', 'verification'] as const;
export type TaskFlowRole = (typeof TASK_FLOW_ROLES)[number];
/**
 * The workstream program parent's planning phase: final children wait while it
 * is `plan`; the first implementation child moves it to `execute`. Later
 * stages are derived from child status, not stored as extra dead phases.
 */
export const TASK_FLOW_PHASES = ['clarify', 'plan', 'execute'] as const;
export type TaskFlowPhase = (typeof TASK_FLOW_PHASES)[number];
/** Roles the system creates for every workstream; implementation children are planned by the agent. */
export const FINAL_FLOW_ROLES = ['documentation', 'tests', 'verification'] as const;
export type FinalFlowRole = (typeof FINAL_FLOW_ROLES)[number];
export function isFinalFlowRole(role: unknown): role is FinalFlowRole {
  return typeof role === 'string' && (FINAL_FLOW_ROLES as readonly string[]).includes(role);
}

/** How an experiment ended; recorded when it is completed. */
export const EXPERIMENT_OUTCOMES = ['adopt', 'reject', 'learned'] as const;
export type ExperimentOutcome = (typeof EXPERIMENT_OUTCOMES)[number];

/** A closure or creation was asked for with an inconsistent resolution or link. */
export class TaskResolutionError extends Error {
  readonly code = 'task_resolution';
  constructor(message: string) {
    super(message);
    this.name = 'TaskResolutionError';
  }
}

/** A proposed task was asked to move to ready without its definition of ready. */
export class TaskDefinitionOfReadyError extends Error {
  readonly code = 'task_definition_of_ready';
  readonly missing: TaskDoRField[];
  constructor(missing: TaskDoRField[], message?: string) {
    super(message ?? `The definition of ready is missing: ${missing.join(', ')}. Set value, acceptance and size_hint before accepting the task into ready.`);
    this.name = 'TaskDefinitionOfReadyError';
    this.missing = missing;
  }
}

/** A proposed task was asked to start work before it was accepted into ready. */
export class TaskIntakeError extends Error {
  readonly code = 'task_intake';
  constructor(message = 'This task is still proposed. Accept it into ready (status pending) with value, acceptance and size_hint before working it; or refuse it by closing it as cancelled with a reason.') {
    super(message);
    this.name = 'TaskIntakeError';
  }
}

/** A status was not one of the five lifecycle stages (blocked is an attribute, not a stage). */
export class TaskStageError extends Error {
  readonly code = 'task_stage';
  constructor(message = 'status must be one of the lifecycle stages: intake, ready, in_progress, verifying, closed; pause a task with paused: true and a blocked reason instead of a blocked status') {
    super(message);
    this.name = 'TaskStageError';
  }
}

/** Work cannot start while the task is paused; clear the pause first. */
export class TaskPausedError extends Error {
  readonly code = 'task_paused';
  constructor(message = 'This task is paused. Clear paused (with paused: false) before moving it to another stage or starting it.') {
    super(message);
    this.name = 'TaskPausedError';
  }
}

/** A closed task was reopened into anything but intake or ready. */
export class TaskReopenError extends Error {
  readonly code = 'task_reopen';
  constructor(message = 'A closed task reopens to intake or ready; reopen it there first, then follow the normal stage rules.') {
    super(message);
    this.name = 'TaskReopenError';
  }
}

/** A completion was refused because the definition of done was not met. */
export class TaskDefinitionOfDoneError extends Error {
  readonly code = 'task_definition_of_done';
  constructor(message = 'The definition of done is not met: move the task through verifying (status verifying) and record acceptance evidence before completing it.') {
    super(message);
    this.name = 'TaskDefinitionOfDoneError';
  }
}

/** An experiment's extra readiness, outcome or type rules were violated. */
export class TaskExperimentError extends Error {
  readonly code = 'task_experiment';
  constructor(message: string) {
    super(message);
    this.name = 'TaskExperimentError';
  }
}

/** A flow field, role or operation was invalid. */
export class TaskFlowError extends Error {
  readonly code = 'task_flow';
  constructor(message: string) {
    super(message);
    this.name = 'TaskFlowError';
  }
}

/** A completion was refused because required dependency tasks are still open. */
export class TaskDependencyError extends Error {
  readonly code = 'task_dependencies';
  constructor(message: string) {
    super(message);
    this.name = 'TaskDependencyError';
  }
}

/**
 * A parent task (program or flow parent) was asked to be claimed. Parents are
 * trackers: a session selects one as its scope and claims its children.
 */
export class TaskParentClaimError extends Error {
  readonly code = 'task_parent_claim';
  constructor(readonly id: string) {
    super(`${id} is a parent task: it is not claimed as a work item. Select it as the session's scope instead (name it in the prompt, or pass parent: "${id}" to yapa_task_next) and claim its child tasks one at a time; several sessions may work its children at once. The parent completes when every child is closed.`);
    this.name = 'TaskParentClaimError';
  }
}

/** Completion is refused until the task's change is merged under the project lifecycle. */
export class TaskMergeRequiredError extends Error {
  readonly code = 'task_merge_required';
  constructor(taskId: string, state?: { status?: string; reason?: string }) {
    const why = state?.reason?.trim()
      ? `: ${state.reason.trim()}`
      : state?.status && state.status !== 'merged' ? `: integration is ${state.status}` : '';
    super(`Task ${taskId} is not merged yet${why}. Integrate and merge it under the project lifecycle before completing it.`);
    this.name = 'TaskMergeRequiredError';
  }
}

/** Required definition-of-ready fields that are absent or blank. */
export function missingDefinitionOfReady(metadata: Record<string, any> | undefined | null): TaskDoRField[] {
  return TASK_DOR_FIELDS.filter((key) => typeof metadata?.[key] !== 'string' || !metadata[key].trim());
}

export function isExperimentTask(metadata: Record<string, any> | undefined | null): boolean {
  return metadata?.task_type === 'experiment';
}

/** A program/flow parent task is a tracker for a workstream, never pullable work. */
export function isProgramTask(metadata: Record<string, any> | undefined | null): boolean {
  if (metadata?.program === true) return true;
  const tags = Array.isArray(metadata?.tags)
    ? metadata.tags
    : typeof metadata?.tags === 'string' ? metadata.tags.split(',') : [];
  return tags.some((tag: unknown) => String(tag).trim() === 'program');
}

/** Extra specification an experiment needs once it is beyond proposed intake. */
export function missingExperimentDefinition(metadata: Record<string, any> | undefined | null): Array<'hypothesis' | 'discard_criteria'> {
  if (!isExperimentTask(metadata)) return [];
  return ['hypothesis', 'discard_criteria'].filter((key) => typeof metadata?.[key] !== 'string' || !metadata[key].trim()) as Array<'hypothesis' | 'discard_criteria'>;
}

export function isTaskClosed(metadata: Record<string, any> | undefined | null): boolean {
  return metadata?.status === 'complete';
}

/** How a closed task ended. Legacy complete tasks have no field and mean done. */
export function taskResolution(metadata: Record<string, any> | undefined | null): TaskResolution | undefined {
  if (!isTaskClosed(metadata)) return undefined;
  const r = metadata?.resolution;
  return TASK_RESOLUTIONS.includes(r) ? r : 'done';
}

export function isTaskDone(metadata: Record<string, any> | undefined | null): boolean {
  return isTaskClosed(metadata) && taskResolution(metadata) === 'done';
}

/** Human-readable lifecycle stage: `closed (duplicate)` for a non-done closure. */
export function taskStatusText(status: unknown, resolution?: unknown): string {
  const s = typeof status === 'string' && status ? status : 'pending';
  if (s === 'blocked') return 'blocked';
  const stage = taskStageFromInput(s);
  if (!stage) return s;
  if (stage !== 'closed') return TASK_STAGE_LABELS[stage];
  return typeof resolution === 'string' && resolution && resolution !== 'done' ? `closed (${resolution})` : 'closed';
}

export function taskStatusLabel(metadata: Record<string, any> | undefined | null): string {
  const stage = taskStageOf(metadata);
  if (stage === 'closed') return taskStatusText('complete', metadata?.resolution);
  const next = metadata?.blockedNextActor === 'agent' || metadata?.blockedNextActor === 'human'
    ? `, next ${metadata.blockedNextActor}`
    : '';
  return `${TASK_STAGE_LABELS[stage]}${isTaskPaused(metadata) ? ` (blocked${next})` : ''}`;
}
