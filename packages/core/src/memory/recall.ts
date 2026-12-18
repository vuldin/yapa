import { createHash } from 'node:crypto';
import { metadataDelta, patchDocuments, queryDocuments, queryAllCollections } from '../store/index.js';
import { isReadOnlyDoc } from '../sync/syncable.js';
import { getConfig } from '../config.js';
import { isSyncableCollection } from '../sync/syncable.js';
import { isRemoteLinked } from '../sync/backend.js';
import { domainOf } from '../sync/remotes.js';
import { touchDocument, type LifecycleMetadata } from '../lifecycle.js';
import { assertSessionMayRead, sessionMayRead } from './session-fence.js';
import {
  isSessionSummary,
  rankScore,
} from './filters.js';
import { withoutSessionSummaries } from './summaries.js';
import { isOutdated } from './outdated.js';
import { CHARS_PER_TOKEN, recordImpact } from '../impact/ledger.js';

/** Recall ranks this many candidates per requested result by distance and salience, then slices. */
export const RECALL_POOL_FACTOR = 4;

export interface RecallOptions {
  collection?: string;
  nResults?: number;
  tags?: string[];
  /** Typed memories only: kind and/or status (memory/kinds.ts). */
  kind?: string;
  status?: string;
  include_archived?: boolean;
  /** Include compaction summaries of past sessions (default false). */
  include_sessions?: boolean;
  /**
   * Count relevant hits as a "use" and boost their salience (default true).
   * Only hits closer than SALIENCE_BOOST_MAX_DISTANCE are boosted either way.
   */
  boost?: boolean;
  /**
   * With `collection` set, also return up to this many strongly relevant hits
   * from OTHER collections (closer than CROSS_COLLECTION_MAX_DISTANCE): the
   * fix for one customer's issue is often already known from another.
   * Results carry their `collection`. Default 0. Never drawn from
   * `private-*`/`local-*` collections, nor from any local-only collection
   * (`global` too) when `collection` is linked to the remote (the recall
   * fence, below).
   */
  crossCollection?: number;
  /**
   * Automatic (per-prompt) recall: memories marked outdated, and memories
   * below RECALL_MIN_SALIENCE, are never returned, so a demoted memory is not
   * presented as current knowledge (YAPA-MEMORY-1). Explicit recall (the
   * default) still returns them, ranked after current ones.
   */
  automatic?: boolean;
  /**
   * The asking session's scope. A scope linked to the remote never reads
   * `global`, `private-*` or `local-*` (session-fence.ts): naming one throws
   * SessionFenceError, and a search with no collection skips them.
   */
  within?: string;
}

/**
 * Recall fence: which collections may surface as cross-collection extras in
 * `scope`'s recall. `private-*` and `local-*` never do. A scope that is
 * linked to the remote (a shared collection with sync configured) draws
 * extras only from collections synced to that same remote: `global` is the
 * user's personal collection and stays out too, so personal notes never reach
 * a session whose captures go to a shared database (YAPA-DATA-1). Other
 * scopes still draw on `global`. A fenced collection is still searched when
 * it is the active `collection` (the caller named it), and a search with no
 * collection still covers everything.
 */
export function isFenced(collection: string | undefined, scope?: string): boolean {
  if (!collection) return false;
  // A scope on a remote draws only on collections on that same remote.
  if (scope && isRemoteLinked(scope)) return domainOf(collection) !== domainOf(scope);
  if (isSyncableCollection(collection)) return false;
  return collection !== 'global';
}

export interface RecallResult {
  id: string;
  content: string;
  metadata: Record<string, any>;
  distance: number;
  collection?: string;
}

/**
 * Semantic search for memories. Boosts salience on access.
 * If no collection specified, searches all collections.
 *
 * Ranking combines vector distance with salience (higher salience ranks better)
 * via a configurable weight. Archived memories are excluded unless requested.
 */
export async function recallMemory(
  query: string,
  options: RecallOptions = {},
): Promise<RecallResult[]> {
  const nResults = options.nResults ?? 5;
  assertSessionMayRead(options.within, options.collection);
  const filter: Record<string, any> = { type: 'memory' };
  if (options.kind) filter.kind = options.kind;
  if (options.status) filter.status = options.status;

  const sessions = options.include_sessions === true;
  const includeArchived = options.include_archived ?? false;
  const tagged = (docs: { metadata: Record<string, any> }[]) => !options.tags?.length ? docs : docs.filter(r => {
    // Tags are stored as a comma-separated string.
    const docTags: string[] = Array.isArray(r.metadata.tags)
      ? r.metadata.tags
      : (r.metadata.tags ?? '').split(',').filter(Boolean);
    return options.tags!.some(t => docTags.includes(t));
  });
  // What may be returned at all: archived memories (unless asked for),
  // session summaries (unless asked for) and tag misses are dropped BEFORE
  // the result count is taken, so they never use up a slot (vuldin-760).
  const minSalience = getConfig().RECALL_MIN_SALIENCE;
  const current = (d: { metadata: Record<string, any>; content?: string }) => !isOutdated(d.metadata, d.content)
    && !(Number(d.metadata.salience ?? 1) < minSalience);
  const kept = <T extends { metadata: Record<string, any>; content?: string }>(docs: T[]) => tagged(docs.filter(d =>
    (includeArchived || d.metadata.archived !== true)
    && (sessions || !isSessionSummary(d.metadata, d.content))
    && (!options.automatic || current(d)))) as T[];
  // Fetch more until enough are left or the store runs out.
  const enough = async <T extends { metadata: Record<string, any>; content?: string }>(want: number, get: (n: number) => Promise<T[]>): Promise<T[]> => {
    for (let n = want * 2; ; n *= 2) {
      const got = await get(n);
      const left = kept(got);
      if (left.length >= want || got.length < n || n >= want * 12) return left;
    }
  };
  // Salience ranks a candidate pool larger than the answer, then the answer
  // is sliced from it: ranking only the n closest by distance could never
  // bring a salient memory in or push a demoted one out (vuldin-759).
  const pool = nResults * RECALL_POOL_FACTOR;
  // An outdated memory never outranks current knowledge (YAPA-MEMORY-1):
  // explicit recall still returns it, after every current hit.
  const ranked = <T extends { distance: number; metadata: Record<string, any>; content?: string }>(docs: T[]) =>
    [...docs].sort((a, b) => Number(isOutdated(a.metadata, a.content)) - Number(isOutdated(b.metadata, b.content))
      || rankScore(a.distance, a.metadata.salience) - rankScore(b.distance, b.metadata.salience));

  let results: RecallResult[];

  if (options.collection) {
    let docs: RecallResult[] = (await enough(pool, n => queryDocuments(options.collection!, query, n, filter)))
      .map(d => ({ ...d, collection: options.collection }));
    // A legacy summary's later chunks, before the background normalization stamped them.
    if (!sessions) docs = await withoutSessionSummaries(docs, options.collection);
    results = ranked(docs).slice(0, nResults);
    const extra = options.crossCollection ?? 0;
    if (extra > 0) {
      const maxDistance = getConfig().CROSS_COLLECTION_MAX_DISTANCE;
      // Over-fetch: the scope's own hits and weak matches are dropped below.
      let others: RecallResult[] = (await enough(nResults + extra * RECALL_POOL_FACTOR, n => queryAllCollections(query, n, filter).catch(() => [])))
        .filter(r => r.collection !== options.collection && r.distance < maxDistance
          && !isFenced(r.collection, options.collection));
      if (!sessions) others = await withoutSessionSummaries(others);
      results = [...results, ...ranked(others).slice(0, extra)];
    }
  } else {
    // No collection: the caller asked to search everything, so private and
    // local collections are included. The fence only keeps them out of
    // another scope's cross-collection extras.
    const readable = <T extends { collection?: string }>(docs: T[]) => docs.filter(d => !d.collection || sessionMayRead(options.within, d.collection));
    let docs: RecallResult[] = await enough(pool, async n => readable(await queryAllCollections(query, n, filter)));
    if (!sessions) docs = await withoutSessionSummaries(docs);
    results = ranked(docs).slice(0, nResults);
  }

  // Boost salience for hits that were actually relevant. Surfacing a weak
  // match (e.g. the per-prompt hook's top 3 on an unrelated prompt) is not a
  // use, and boosting it fed a rich-get-richer loop: higher salience → ranked
  // higher → surfaced more → boosted more.
  const boostMaxDistance = getConfig().SALIENCE_BOOST_MAX_DISTANCE;
  const boosts = new Map<string, Array<{ id: string; patch: Record<string, any> }>>();
  for (const r of results) {
    // An outdated memory is never promoted again by use (YAPA-MEMORY-1).
    if (options.boost === false || r.distance >= boostMaxDistance || isReadOnlyDoc(r.metadata) || isOutdated(r.metadata, r.content)) continue;
    if (r.collection) {
      const lifecycleMeta: LifecycleMetadata = {
        salience: r.metadata.salience ?? 1.0,
        accessed_at: r.metadata.accessed_at ?? Math.floor(Date.now() / 1000),
        created_at: r.metadata.created_at ?? Math.floor(Date.now() / 1000),
        sector: r.metadata.sector ?? 'episodic',
      };
      const boosted = touchDocument(lifecycleMeta);
      // Only the boosted fields, merged into the doc as it is now: writing
      // back this query-time copy would revert another session's edit.
      const patch = metadataDelta(r.metadata, { ...r.metadata, ...boosted });
      if (Object.keys(patch).length) boosts.set(r.collection, [...(boosts.get(r.collection) ?? []), { id: r.id, patch }]);
    }
  }
  // Not awaited (recall stays fast); one patch per collection.
  for (const [collection, entries] of boosts) track(patchDocuments(collection, entries).catch(() => {}));

  const chars = results.reduce((n, r) => n + (r.content?.length ?? 0), 0);
  recordImpact({
    kind: 'memory.recalled',
    ...(options.collection ? { collection: options.collection } : {}),
    hits: results.length,
    chars,
    tokens_est: Math.round(chars / CHARS_PER_TOKEN),
    distances: results.slice(0, 20).map(r => Math.round((Number.isFinite(r.distance) ? r.distance : 0) * 1000) / 1000),
  });

  return results;
}

const pendingBoosts = new Set<Promise<void>>();
function track(p: Promise<void>): void {
  pendingBoosts.add(p);
  p.finally(() => pendingBoosts.delete(p));
}

/** Wait for salience boosts still being written (before exiting, or removing a test store). */
export async function settleRecallBoosts(): Promise<void> {
  while (pendingBoosts.size) await Promise.all([...pendingBoosts]);
}

/**
 * What a host remembers about a recall hit it already showed: the id and a
 * hash of the content, so an edited memory (same id, new text) counts as new.
 */
export function shownKey(r: Pick<RecallResult, 'id' | 'content'>): string {
  return `${r.id}:${createHash('sha1').update(r.content).digest('hex').slice(0, 12)}`;
}

/**
 * Split recall hits by what a session was already shown (keys from
 * shownKey): `fresh` were never shown, `edited` were shown before with other
 * content (show their end, where an edit lands), `repeats` are unchanged.
 */
export function splitShown(results: RecallResult[], shown: Set<string>): { fresh: RecallResult[]; edited: RecallResult[]; repeats: RecallResult[] } {
  const shownIds = new Set([...shown].map(k => k.slice(0, k.lastIndexOf(':'))));
  const out = { fresh: [] as RecallResult[], edited: [] as RecallResult[], repeats: [] as RecallResult[] };
  for (const r of results) {
    if (shown.has(shownKey(r))) out.repeats.push(r);
    else if (shownIds.has(r.id)) out.edited.push(r);
    else out.fresh.push(r);
  }
  return out;
}

/** A hit's snippet: its start, or for an edited one its end (edits and notes are appended). */
export function recallSnippet(r: Pick<RecallResult, 'content'>, edited = false, max = 240): string {
  if (r.content.length <= max) return r.content;
  return edited ? `(edited) …${r.content.slice(-max)}` : `${r.content.slice(0, max)}…`;
}

/**
 * The line that names hits already shown earlier in the session: each id
 * with a short preview, and its collection when it isn't the active one, so
 * the topic stays clear even when the earlier block has scrolled far back.
 */
export function shownEarlierLine(repeats: RecallResult[], activeCollection: string): string {
  const items = repeats.map(r => {
    const preview = r.content.replace(/\s+/g, ' ').trim();
    const short = preview.length > 60 ? `${preview.slice(0, 59)}…` : preview;
    const where = r.collection && r.collection !== activeCollection ? `from \`${r.collection}\`: ` : '';
    return `${r.id} (${where}"${short}")`;
  });
  return `Also matched, shown earlier in this session: ${items.join('; ')}.`;
}
