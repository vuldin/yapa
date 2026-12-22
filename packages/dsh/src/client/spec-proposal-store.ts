/** Which pending spec proposals the composer proposal dock is currently showing. */
const shown = new Map<string, Set<string>>();
const listeners = new Map<string, Set<() => void>>();
/** Which pending spec proposals a session's task card is currently showing itself. */
const taskCardShown = new Map<string, Set<string>>();
const taskCardListeners = new Map<string, Set<() => void>>();
const removedListeners = new Map<string, Set<(id: string) => void>>();
const EMPTY: ReadonlySet<string> = new Set();

function notify(sessionId: string): void {
  for (const listener of listeners.get(sessionId) ?? []) listener();
}

export function getDockProposalIds(sessionId: string | undefined): ReadonlySet<string> {
  return sessionId ? shown.get(sessionId) ?? EMPTY : EMPTY;
}

/** Record the proposal ids the composer dock currently renders for a session. */
export function setDockProposalIds(sessionId: string, ids: readonly string[]): void {
  const next = new Set(ids);
  const previous = shown.get(sessionId);
  if (previous && previous.size === next.size && [...next].every(id => previous.has(id))) return;
  if (next.size) shown.set(sessionId, next);
  else shown.delete(sessionId);
  notify(sessionId);
}

export function subscribeDockProposals(sessionId: string, listener: () => void): () => void {
  const bucket = listeners.get(sessionId) ?? new Set<() => void>();
  bucket.add(listener);
  listeners.set(sessionId, bucket);
  return () => {
    bucket.delete(listener);
    if (bucket.size === 0) listeners.delete(sessionId);
  };
}

export function getTaskCardProposalIds(sessionId: string | undefined): ReadonlySet<string> {
  return sessionId ? taskCardShown.get(sessionId) ?? EMPTY : EMPTY;
}

/**
 * Record the proposal ids a session's task card is showing itself. The
 * composer dock hides those proposals while the task card owns the view, so
 * opening a diff never shows the same window in two places.
 */
export function setTaskCardProposalIds(sessionId: string, ids: readonly string[]): void {
  const next = new Set(ids);
  const previous = taskCardShown.get(sessionId);
  if (previous && previous.size === next.size && [...next].every(id => previous.has(id))) return;
  if (next.size) taskCardShown.set(sessionId, next);
  else taskCardShown.delete(sessionId);
  for (const listener of taskCardListeners.get(sessionId) ?? []) listener();
}

export function subscribeTaskCardProposals(sessionId: string, listener: () => void): () => void {
  const bucket = taskCardListeners.get(sessionId) ?? new Set<() => void>();
  bucket.add(listener);
  taskCardListeners.set(sessionId, bucket);
  return () => {
    bucket.delete(listener);
    if (bucket.size === 0) taskCardListeners.delete(sessionId);
  };
}

/** Tell other proposal surfaces in this session that one proposal was just decided or dismissed. */
export function notifyProposalRemoved(sessionId: string, id: string): void {
  for (const listener of removedListeners.get(sessionId) ?? []) listener(id);
}

export function subscribeProposalRemoved(sessionId: string, listener: (id: string) => void): () => void {
  const bucket = removedListeners.get(sessionId) ?? new Set<(id: string) => void>();
  bucket.add(listener);
  removedListeners.set(sessionId, bucket);
  return () => {
    bucket.delete(listener);
    if (bucket.size === 0) removedListeners.delete(sessionId);
  };
}
