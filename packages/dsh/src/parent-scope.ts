/**
 * The parent task each session has selected as its scope (YAPA-FLOW-1).
 *
 * Selecting a parent is not exclusive: several sessions may hold the same
 * parent here, and each claims its children one at a time. The flow router
 * sets the scope when it activates a parent and clears it when the parent
 * closes; yapa_task_next reads it so the session's queue offers only that
 * parent's children.
 *
 * @module yapa/parent-scope
 */

interface Scope { parentId: string; collection?: string }

const scopes = new Map<string, Scope>();

export function setSessionParent(sessionId: string, parentId: string, collection?: string): void {
  scopes.set(sessionId, { parentId, ...(collection ? { collection } : {}) });
}

export function clearSessionParent(sessionId: string, parentId?: string): void {
  const cur = scopes.get(sessionId);
  if (cur && (!parentId || cur.parentId === parentId)) scopes.delete(sessionId);
}

/** The session's selected parent, optionally only when it is in `collection`. */
export function sessionParent(sessionId: string | undefined, collection?: string): string | undefined {
  if (!sessionId) return undefined;
  const cur = scopes.get(sessionId);
  if (!cur) return undefined;
  if (collection && cur.collection && cur.collection !== collection) return undefined;
  return cur.parentId;
}
