/**
 * After a repush (sync/repush.ts), a teammate's doc you edited is held back
 * from push until that teammate's copy exists on the new remote: pushing it
 * first would insert it there under your name. Your edit stays here, unsynced,
 * and goes out on the first push after their copy arrives.
 *
 * Each held doc records when it was first held (`repush_held_since`, local
 * only). After REPUSH_HOLD_LIMIT_DAYS the remote is no longer asked about it
 * every cycle: it is reported (`sync status`, `yapa sync repush`) as needing
 * a decision. The hold itself (a sentinel in `global`, never synced) is
 * cleared by the first full push that holds nothing.
 *
 * @module @yapa/core/sync/repush-hold
 */
import { addDocument, deleteDocument, getDocumentsByFilter, getDocumentsByIds, getOrCreateCollection, listCollections, patchDocuments, type DocumentResult } from '../store/index.js';
import { isOwnAuthor, type SyncBackend } from './backend.js';
import { isSyncableCollection } from './syncable.js';

const HOLD_ID = '__repush_hold__';
export const REPUSH_HELD_SINCE_KEY = 'repush_held_since';
export const REPUSH_HOLD_LIMIT_DAYS = 14;

export const isOwnDoc = (m: Record<string, any>) => !(m.origin_user ?? m.username) || isOwnAuthor(m);

export async function setRepushHold(at: number = Math.floor(Date.now() / 1000)): Promise<void> {
  await getOrCreateCollection('global');
  await addDocument('global', HOLD_ID, 'repush hold', { type: 'repush_hold', at });
}

export async function repushHoldActive(): Promise<boolean> {
  return (await getDocumentsByIds('global', [HOLD_ID]).catch(() => [])).length > 0;
}

const expired = (d: DocumentResult, now: number) =>
  Number(d.metadata[REPUSH_HELD_SINCE_KEY]) > 0 && now - Number(d.metadata[REPUSH_HELD_SINCE_KEY]) > REPUSH_HOLD_LIMIT_DAYS * 86400;

/**
 * Ids among teammates' `docs` held back: a repush happened and the remote has
 * no row for them yet (or they have waited past the limit). Records when each
 * was first held.
 */
export async function heldIds(backend: Pick<SyncBackend, 'ownersByIds'>, docs: Array<DocumentResult & { collection?: string }>, now: number = Math.floor(Date.now() / 1000)): Promise<Set<string>> {
  const others = docs.filter(d => !isOwnDoc(d.metadata));
  if (!others.length || !(await repushHoldActive())) return new Set();
  const stale = others.filter(d => expired(d, now));
  const ask = others.filter(d => !expired(d, now));
  const remote = ask.length ? await backend.ownersByIds(ask.map(d => d.id)).catch(() => undefined) : new Map();
  // The remote can't say: hold them all, never risk the insert.
  const held = [...stale, ...ask.filter(d => !remote || !remote.has(d.id))];
  const first = held.filter(d => d.metadata[REPUSH_HELD_SINCE_KEY] == null);
  for (const c of new Set(first.map(d => d.collection).filter((x): x is string => !!x))) {
    await patchDocuments(c, first.filter(d => d.collection === c).map(d => ({ id: d.id, patch: { [REPUSH_HELD_SINCE_KEY]: now } }))).catch(() => undefined);
  }
  return new Set(held.map(d => d.id));
}

/** `docs` without the ones held back after a repush. */
export async function heldForRepush<T extends DocumentResult>(backend: Pick<SyncBackend, 'ownersByIds'>, docs: T[], collection?: string): Promise<T[]> {
  const held = await heldIds(backend, docs.map(d => ({ ...d, collection: (d as any).collection ?? collection })));
  return held.size ? docs.filter(d => !held.has(d.id)) : docs;
}

/** After a full push: end the hold once no doc is held any more. */
export async function clearRepushHoldIfDone(heldThisPush: number): Promise<void> {
  if (heldThisPush === 0 && await repushHoldActive()) await deleteDocument('global', HOLD_ID).catch(() => undefined);
}

export interface HeldDoc { collection: string; id: string; owner: string; held_since: number; overdue: boolean }

/** Teammates' docs held back since a repush (for `sync status`). */
export async function listHeldDocs(now: number = Math.floor(Date.now() / 1000)): Promise<HeldDoc[]> {
  if (!(await repushHoldActive())) return [];
  const out: HeldDoc[] = [];
  for (const c of (await listCollections().catch(() => [])).map(x => x.name).filter(isSyncableCollection)) {
    for (const d of await getDocumentsByFilter(c, { is_synced: false }, 100_000).catch((): DocumentResult[] => [])) {
      if (d.metadata[REPUSH_HELD_SINCE_KEY] == null || isOwnDoc(d.metadata)) continue;
      out.push({ collection: c, id: d.id, owner: String(d.metadata.origin_user ?? d.metadata.username ?? ''), held_since: Number(d.metadata[REPUSH_HELD_SINCE_KEY]), overdue: expired(d, now) });
    }
  }
  return out;
}

/** One status line for held docs, or undefined with none. */
export function heldDocsLine(held: HeldDoc[]): string | undefined {
  if (!held.length) return undefined;
  const overdue = held.filter(h => h.overdue).length;
  return `${held.length} teammate doc(s) you edited held back since a repush until their owners' copies reach this remote${overdue ? `; ${overdue} waiting over ${REPUSH_HOLD_LIMIT_DAYS} days need a decision (ask the owner to repush, or copy your edit into a doc of your own)` : ''}: ${held.slice(0, 5).map(h => `${h.collection}/${h.id} (${h.owner})`).join(', ')}${held.length > 5 ? ', ...' : ''}`;
}
