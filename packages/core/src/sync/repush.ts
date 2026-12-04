/**
 * Repush: send everything of yours in shared collections to the remote
 * again, as after switching to a new one. The local store remembers which
 * docs are synced, their links to similar remote docs and the last pull
 * point, and all of that belongs to the remote it synced with before: a
 * repush marks your docs unsynced, drops that state, resets the pull point
 * (the next pull rebuilds from the new remote's start, subscribing to every
 * collection you wrote to there), then pushes until nothing is left.
 *
 * Left out: local-only collections (private-*, local-*, global), journal
 * drafts, sentinels, read-only docs, copies deleted upstream, teammates' docs
 * (theirs to push), and raw session summaries unless SYNC_SESSION_SUMMARIES.
 * A session summary not harvested yet never reaches the new remote, so a
 * repush is refused while one awaits its harvest, unless allowed (or raw
 * summaries sync). Teammates' docs you edited are held back until their
 * owners' copies exist on the new remote (repush-hold.ts).
 *
 * @module @yapa/core/sync/repush
 */
import { getConfig } from '../config.js';
import { getDocumentsByFilter, listCollections, patchDocuments, type DocumentResult } from '../store/index.js';
import { isSessionSummary, normalizeSummaries } from '../memory/summaries.js';
import { groupAwaiting, harvestableHere } from '../memory/summary-state.js';
import { getSyncBackend } from './backend.js';
import { isDeletedUpstream, isReadOnlyDoc, isSyncableCollection } from './syncable.js';
import { addPendingBackfill, updateSyncPullTimestamp } from './sentinel.js';
import { countUnpushed, emptyPushStats, isPushable, type PushStats } from './push.js';
import { heldIds, isOwnDoc, SEEN_ON_REMOTE_KEY } from './repush-hold.js';
import { pushNow } from './index.js';

export interface RepushCollection {
  collection: string;
  /** Docs of yours marked (or, on a dry run, to be marked) for the push. */
  docs: number;
  /** Teammates' docs left alone. */
  others: number;
  /** Raw session summaries left alone (SYNC_SESSION_SUMMARIES off). */
  summaries: number;
  /** Session summaries of yours not harvested yet. */
  unharvested: number;
}

export interface RepushResult {
  dry_run: boolean;
  collections: RepushCollection[];
  marked: number;
  unharvested: number;
  /** The pull point was reset: the next pull reads the remote from the start (with --collection, that collection only). */
  pull_reset: boolean;
  push?: PushStats;
  /** Still unpushed after the push rounds (refused docs, errors), held docs not counted. */
  remaining?: number;
  /** Teammates' docs you edited, held back until their copy exists on the remote (repush-hold.ts). */
  held?: Array<{ collection: string; id: string; owner: string }>;
}

export class RepushRefusedError extends Error {
  readonly code = 'summaries_not_harvested';
  constructor(readonly unharvested: number) {
    super(`${unharvested} session ${unharvested === 1 ? 'summary' : 'summaries'} in shared collections ${unharvested === 1 ? 'is' : 'are'} not harvested yet: ${unharvested === 1 ? 'its' : 'their'} facts would not reach the new remote. Harvest them first with \`yapa memory harvest-summaries\` (--save FILE to review, then --apply --from FILE; or --apply), or pass --allow-unharvested.`);
    this.name = 'RepushRefusedError';
  }
}

const LOCAL_SYNC_STATE = ['related_ids', 'sync_rejected', 'sync_rejected_fp', 'sync_rejected_message'];
const MAX_PUSH_ROUNDS = 50;

function eligible(d: DocumentResult): boolean {
  return !d.id.startsWith('__') && d.metadata.type !== 'journal_draft' && !isReadOnlyDoc(d.metadata) && !isDeletedUpstream(d.metadata);
}

const mine = isOwnDoc;

export async function repush(opts: { collection?: string; dryRun?: boolean; allowUnharvested?: boolean } = {}): Promise<RepushResult> {
  if (opts.collection && !isSyncableCollection(opts.collection)) throw new Error(`${opts.collection} never syncs (private-*, local-* and global stay on this machine)`);
  const syncSummaries = getConfig().SYNC_SESSION_SUMMARIES;
  const names = opts.collection ? [opts.collection] : (await listCollections()).map(c => c.name).filter(isSyncableCollection);
  const plans: Array<RepushCollection & { ids: string[] }> = [];
  for (const collection of names) {
    const docs = (await normalizeSummaries(collection, await getDocumentsByFilter(collection, {}, 100_000).catch((): DocumentResult[] => []))).filter(eligible);
    const p = { collection, docs: 0, others: 0, summaries: 0, unharvested: groupAwaiting(collection, docs).filter(harvestableHere).length, ids: [] as string[] };
    for (const d of docs) {
      if (isSessionSummary(d.metadata, d.content) && !syncSummaries) p.summaries++;
      else if (!mine(d.metadata)) p.others++;
      else p.ids.push(d.id);
    }
    p.docs = p.ids.length;
    if (p.docs || p.others || p.summaries) plans.push(p);
  }
  const unharvested = plans.reduce((n, p) => n + p.unharvested, 0);
  const result: RepushResult = {
    dry_run: !!opts.dryRun,
    collections: plans.map(({ ids: _ids, ...p }) => p),
    marked: 0,
    unharvested,
    pull_reset: false,
  };
  if (opts.dryRun) return result;
  // With raw summaries syncing, an unharvested one reaches the new remote as it is.
  if (unharvested && !opts.allowUnharvested && !syncSummaries) throw new RepushRefusedError(unharvested);
  const backend = await getSyncBackend();
  if (!backend) throw new Error('sync is not configured: set a sync remote first');

  const patch = { is_synced: false, ...Object.fromEntries(LOCAL_SYNC_STATE.map(k => [k, null])) };
  for (const p of plans) {
    for (let i = 0; i < p.ids.length; i += 500) {
      const ids = p.ids.slice(i, i + 500);
      await patchDocuments(p.collection, ids.map(id => ({ id, patch })));
      result.marked += ids.length;
    }
  }
  // One collection: only it backfills from the start; everything: the whole pull point resets.
  if (opts.collection) await addPendingBackfill(opts.collection);
  else await updateSyncPullTimestamp(0);
  result.pull_reset = true;
  // Nothing is known to be on the new remote yet: teammates' edited docs
  // wait until it delivers or confirms their rows (repush-hold.ts).
  for (const p of plans) {
    const known = (await getDocumentsByFilter(p.collection, {}, 100_000).catch((): DocumentResult[] => [])).filter(d => d.metadata[SEEN_ON_REMOTE_KEY] != null);
    for (let i = 0; i < known.length; i += 500) {
      await patchDocuments(p.collection, known.slice(i, i + 500).map(d => ({ id: d.id, patch: { [SEEN_ON_REMOTE_KEY]: null } })));
    }
  }

  const total = emptyPushStats();
  for (let round = 0; round < MAX_PUSH_ROUNDS; round++) {
    const s = await pushNow();
    for (const k of Object.keys(total) as Array<keyof PushStats>) total[k] += s[k] ?? 0;
    if (s.pushed + s.linked + s.renamed === 0) break;
  }
  result.push = total;
  const held: NonNullable<RepushResult['held']> = [];
  for (const p of plans) {
    const dirty = (await getDocumentsByFilter(p.collection, { is_synced: false }, 100_000).catch((): DocumentResult[] => [])).filter(isPushable);
    const ids = await heldIds(backend, dirty.map(d => ({ ...d, collection: p.collection })));
    for (const d of dirty) if (ids.has(d.id)) held.push({ collection: p.collection, id: d.id, owner: String(d.metadata.origin_user ?? d.metadata.username ?? '') });
  }
  if (held.length) result.held = held;
  const unpushed = await countUnpushed().catch(() => undefined);
  result.remaining = unpushed === undefined ? undefined : Math.max(0, unpushed - held.length);
  return result;
}
