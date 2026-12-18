/**
 * The session read fence (YAPA-DATA-1): a session whose scope is linked to
 * the remote (a shared collection, with sync configured) reads only shared
 * collections. `global` (the user's personal collection), `private-*` and
 * `local-*` never reach it: a search with no collection skips them, and
 * naming one is refused. There is no override; a person who wants those
 * records opens a session in a personal scope. Sessions that are not linked
 * read everything, as before.
 */
import { isRemoteLinked } from '../sync/backend.js';
import { isSyncableCollection } from '../sync/syncable.js';

export class SessionFenceError extends Error {
  readonly code = 'session_fence';
  constructor(readonly collection: string, readonly scope: string) {
    super(
      `\`${collection}\` is personal or local-only, and this session's scope \`${scope}\` syncs to a shared database, `
      + 'so YAPA does not read it here (YAPA-DATA-1). Open a session in a personal scope (global or a private-* folder) to read it.',
    );
    this.name = 'SessionFenceError';
  }
}

/** Is the session in `scope` fenced: linked to the remote? */
export function sessionFenced(scope: string | undefined): scope is string {
  return !!scope && isRemoteLinked(scope);
}

/** May a session in `scope` read `collection`? */
export function sessionMayRead(scope: string | undefined, collection: string): boolean {
  return !sessionFenced(scope) || isSyncableCollection(collection);
}

/** Throw SessionFenceError when a session in `scope` names a collection it may not read. */
export function assertSessionMayRead(scope: string | undefined, collection: string | undefined): void {
  if (collection && sessionFenced(scope) && !isSyncableCollection(collection)) throw new SessionFenceError(collection, scope);
}

/** The collection names a session in `scope` may read, out of `names`. */
export function sessionReadable<T extends string | { name: string }>(scope: string | undefined, names: T[]): T[] {
  if (!sessionFenced(scope)) return names;
  return names.filter(n => isSyncableCollection(typeof n === 'string' ? n : n.name));
}
