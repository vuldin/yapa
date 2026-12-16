/** Per-session task card selected from the Session panel and rendered above the composer. */
import type { YapaTaskView } from '../status-types.js';

export interface TaskCardState {
  readonly task: YapaTaskView;
  readonly collection: string;
  readonly workspaceId?: string;
}

const cards = new Map<string, TaskCardState>();
const listeners = new Map<string, Set<() => void>>();
let statusRevision = 0;
const statusListeners = new Set<() => void>();

function notify(sessionId: string): void {
  for (const listener of listeners.get(sessionId) ?? []) listener();
}

export function getTaskCard(sessionId: string | undefined): TaskCardState | undefined {
  return sessionId ? cards.get(sessionId) : undefined;
}

export function setTaskCard(sessionId: string, card: TaskCardState): void {
  cards.set(sessionId, card);
  notify(sessionId);
}

export function clearTaskCard(sessionId: string): void {
  if (cards.delete(sessionId)) notify(sessionId);
}

/** Clear every Session's card, for example when tasks become disabled. */
export function clearAllTaskCards(): void {
  for (const sessionId of [...cards.keys()]) {
    cards.delete(sessionId);
    notify(sessionId);
  }
}

export function subscribeTaskCard(sessionId: string, listener: () => void): () => void {
  const bucket = listeners.get(sessionId) ?? new Set<() => void>();
  bucket.add(listener);
  listeners.set(sessionId, bucket);
  return () => {
    bucket.delete(listener);
    if (bucket.size === 0) listeners.delete(sessionId);
  };
}

/** Signal that a task's status changed (for example, after an approved start). */
export function notifyTaskStatusChanged(): void {
  statusRevision += 1;
  for (const listener of statusListeners) listener();
}

export function getTaskStatusRevision(): number {
  return statusRevision;
}

export function subscribeTaskStatus(listener: () => void): () => void {
  statusListeners.add(listener);
  return () => { statusListeners.delete(listener); };
}
