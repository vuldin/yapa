/**
 * A teammate's doc you edited is pushed only to a remote known to have its
 * row: pushing it to one without (a new remote after a repush, say) would
 * insert it there under your name, for good. A doc is known to be on the
 * current remote when a pull from it delivered the doc, or the remote
 * confirmed the row (`ownersByIds`); either records `seen_on_remote` (local
 * only, keyed by the remote's target) on the doc. Without it, the doc is held:
 * your edit stays here, unsynced, and goes out on the first push after the
 * owner's copy reaches the remote.
 *
 * Each held doc records when it was first held (`push_held_since`, local
 * only). After HOLD_LIMIT_DAYS the remote is no longer asked about it every
 * cycle: `sync status` and `yapa sync repush` report it as needing a
 * decision.
 *
 * @module @yapa/core/sync/repush-hold
 */
import { getDocumentsByFilter, listCollections, patchDocuments, type DocumentResult } from '../store/index.js';
import { isOwnAuthor, type SyncBackend } from './backend.js';
import { isSyncableCollection } from './syncable.js';

/** Local only: the remote target that is known to hold this doc's row. */
export const SEEN_ON_REMOTE_KEY = 'seen_on_remote';
/** Local only: when a push first held this doc back. */
export const HELD_SINCE_KEY = 'push_held_since';
/** Local only: why the remote couldn't confirm the row (its lookup failed). */
export const HELD_REASON_KEY = 'push_held_reason';
export const HOLD_LIMIT_DAYS = 14;

export const isOwnDoc = (m: Record<string, any>) => !(m.origin_user ?? m.username) || isOwnAuthor(m);

/** The marker a pull from `backend` writes on what it delivers. */
export const seenOn = (backend: Pick<SyncBackend, 'target'>) => ({ [SEEN_ON_REMOTE_KEY]: backend.target });

const expired = (d: DocumentResult, now: number) =>
  Number(d.metadata[HELD_SINCE_KEY]) > 0 && now - Number(d.metadata[HELD_SINCE_KEY]) > HOLD_LIMIT_DAYS * 86400;

type Located = DocumentResult & { collection?: string };

async function patchEach(docs: Located[], patch: Record<string, unknown>): Promise<void> {
  for (const c of new Set(docs.map(d => d.collection).filter((x): x is string => !!x))) {
    await patchDocuments(c, docs.filter(d => d.collection === c).map(d => ({ id: d.id, patch }))).catch(() => undefined);
  }
}

/**
 * Ids among teammates' `docs` to hold back from `backend`: not known to be
 * on it, and it doesn't confirm the row (or they have waited past the limit,
 * and it isn't asked any more). Records what it learns on the docs.
 */
export async function heldIds(backend: Pick<SyncBackend, 'ownersByIds' | 'target'>, docs: Located[], now: number = Math.floor(Date.now() / 1000)): Promise<Set<string>> {
  const unknown = docs.filter(d => !isOwnDoc(d.metadata) && d.metadata[SEEN_ON_REMOTE_KEY] !== backend.target);
  if (!unknown.length) return new Set();
  const stale = unknown.filter(d => expired(d, now));
  const ask = unknown.filter(d => !expired(d, now));
  let lookupError: string | undefined;
  const remote = ask.length
    ? await backend.ownersByIds(ask.map(d => d.id)).catch(e => { lookupError = (e instanceof Error ? e.message : String(e)).slice(0, 200); return undefined; })
    : new Map();
  // The remote can't say: hold them all, never risk the insert.
  const confirmed = remote ? ask.filter(d => remote.has(d.id)) : [];
  await patchEach(confirmed, { ...seenOn(backend), [HELD_SINCE_KEY]: null, [HELD_REASON_KEY]: null });
  const held = [...stale, ...ask.filter(d => !confirmed.includes(d))];
  await patchEach(held.filter(d => d.metadata[HELD_SINCE_KEY] == null), { [HELD_SINCE_KEY]: now });
  if (ask.length) await patchEach(ask.filter(d => !confirmed.includes(d)), { [HELD_REASON_KEY]: lookupError ? `the remote's row lookup failed: ${lookupError}` : null });
  return new Set(held.map(d => d.id));
}

/** `docs` without the ones held back. */
export async function heldForRepush<T extends DocumentResult>(backend: Pick<SyncBackend, 'ownersByIds' | 'target'>, docs: T[], collection?: string): Promise<T[]> {
  const held = await heldIds(backend, docs.map(d => ({ ...d, collection: (d as any).collection ?? collection })));
  return held.size ? docs.filter(d => !held.has(d.id)) : docs;
}

export interface HeldDoc { collection: string; id: string; owner: string; held_since: number; overdue: boolean; reason?: string }

/** Teammates' docs you edited that pushes hold back (for `sync status`). */
export async function listHeldDocs(now: number = Math.floor(Date.now() / 1000)): Promise<HeldDoc[]> {
  const out: HeldDoc[] = [];
  for (const c of (await listCollections().catch(() => [])).map(x => x.name).filter(isSyncableCollection)) {
    for (const d of await getDocumentsByFilter(c, { is_synced: false }, 100_000).catch((): DocumentResult[] => [])) {
      if (d.metadata[HELD_SINCE_KEY] == null || isOwnDoc(d.metadata)) continue;
      out.push({
        collection: c, id: d.id, owner: String(d.metadata.origin_user ?? d.metadata.username ?? ''), held_since: Number(d.metadata[HELD_SINCE_KEY]), overdue: expired(d, now),
        ...(d.metadata[HELD_REASON_KEY] ? { reason: String(d.metadata[HELD_REASON_KEY]) } : {}),
      });
    }
  }
  return out;
}

/** One status line for held docs, or undefined with none. */
export function heldDocsLine(held: HeldDoc[]): string | undefined {
  if (!held.length) return undefined;
  const overdue = held.filter(h => h.overdue).length;
  const reason = held.find(h => h.reason)?.reason;
  return `${held.length} teammate doc(s) you edited held back until their owners' copies reach this remote${reason ? ` (${reason})` : ''}${overdue ? `; ${overdue} waiting over ${HOLD_LIMIT_DAYS} days need a decision (ask the owner to repush, or copy your edit into a doc of your own)` : ''}: ${held.slice(0, 5).map(h => `${h.collection}/${h.id} (${h.owner})`).join(', ')}${held.length > 5 ? ', ...' : ''}`;
}
