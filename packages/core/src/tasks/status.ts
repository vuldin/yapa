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

export const TASK_RESOLUTIONS: readonly TaskResolution[] = ['done', 'cancelled', 'duplicate', 'superseded'];
export const CLOSE_RESOLUTIONS: readonly CloseResolution[] = ['cancelled', 'duplicate', 'superseded'];

/** A closure or creation was asked for with an inconsistent resolution or link. */
export class TaskResolutionError extends Error {
  readonly code = 'task_resolution';
  constructor(message: string) {
    super(message);
    this.name = 'TaskResolutionError';
  }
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

/** Human-readable status: `closed (duplicate)` for a non-done closure, otherwise the stored status. */
export function taskStatusText(status: unknown, resolution?: unknown): string {
  const s = typeof status === 'string' && status ? status : 'pending';
  if (s !== 'complete') return s;
  return typeof resolution === 'string' && resolution && resolution !== 'done' ? `closed (${resolution})` : 'complete';
}

export function taskStatusLabel(metadata: Record<string, any> | undefined | null): string {
  return taskStatusText(metadata?.status, metadata?.resolution);
}
