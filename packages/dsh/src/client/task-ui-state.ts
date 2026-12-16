/**
 * Client-side task feature flag shared by the Session panel and task card dock.
 *
 * The Host status snapshot is the source of truth; the panel updates this
 * store whenever a snapshot arrives so the separately mounted dock can hide
 * the task card when tasks are disabled.
 */
import { clearAllTaskCards } from './task-card-store.js';

let tasksEnabled = true;
const listeners = new Set<() => void>();

export function getTasksEnabled(): boolean {
  return tasksEnabled;
}

export function setTasksEnabled(value: boolean): void {
  if (tasksEnabled === value) return;
  tasksEnabled = value;
  if (!value) clearAllTaskCards();
  for (const listener of listeners) listener();
}

export function subscribeTasksEnabled(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
