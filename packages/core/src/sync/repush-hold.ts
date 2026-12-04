/**
 * After a repush (sync/repush.ts), a teammate's doc you edited is held back
 * from push until that teammate's copy exists on the new remote: pushing it
 * first would insert it there under your name. Your edit stays here, unsynced,
 * and goes out on the first push after their copy arrives. `yapa sync repush`
 * lists what is held. The hold is a sentinel in `global` (never synced).
 *
 * @module @yapa/core/sync/repush-hold
 */
import { addDocument, getDocumentsByIds, getOrCreateCollection, type DocumentResult } from '../store/index.js';
import { isOwnAuthor, type SyncBackend } from './backend.js';

const HOLD_ID = '__repush_hold__';

export const isOwnDoc = (m: Record<string, any>) => !(m.origin_user ?? m.username) || isOwnAuthor(m);

export async function setRepushHold(at: number = Math.floor(Date.now() / 1000)): Promise<void> {
  await getOrCreateCollection('global');
  await addDocument('global', HOLD_ID, 'repush hold', { type: 'repush_hold', at });
}

export async function repushHoldActive(): Promise<boolean> {
  return (await getDocumentsByIds('global', [HOLD_ID]).catch(() => [])).length > 0;
}

/** Ids among teammates' `docs` held back: a repush happened and the remote has no row for them yet. */
export async function heldIds(backend: Pick<SyncBackend, 'ownersByIds'>, docs: DocumentResult[]): Promise<Set<string>> {
  const others = docs.filter(d => !isOwnDoc(d.metadata));
  if (!others.length || !(await repushHoldActive())) return new Set();
  const remote = await backend.ownersByIds(others.map(d => d.id)).catch(() => undefined);
  // The remote can't say: hold them all, never risk the insert.
  return new Set(others.filter(d => !remote || !remote.has(d.id)).map(d => d.id));
}

/** `docs` without the ones held back after a repush. */
export async function heldForRepush<T extends DocumentResult>(backend: Pick<SyncBackend, 'ownersByIds'>, docs: T[]): Promise<T[]> {
  const held = await heldIds(backend, docs);
  return held.size ? docs.filter(d => !held.has(d.id)) : docs;
}
