import { createHash } from 'node:crypto';
import { getConfig } from '../config.js';
import { withDocLock } from '../doc-lock.js';
import { listCollections, getDocumentsByFilter, getDocumentsByIds, updateDocument, addDocument, deleteDocument, patchDocument, type DocumentResult } from '../store/index.js';
import { generateEmbedding } from '../embeddings.js';

import { getSyncBackend, isCycleFatal, noteSyncError, UnsupportedByRemoteError, type SyncBackend, type UpsertDoc, type UpsertOutcome } from './backend.js';
import { redactSyncError } from './health.js';
import { getPendingDeletes, clearPendingDeletes, getPendingPurges, clearPendingPurges } from './deletes.js';
import { addSyncSubscriptions, getSyncSubscriptions, updateSyncSubscriptions, getUnfollowedCollections } from './sentinel.js';
import { getDeviceId } from './device.js';

import { isSyncableCollection as isSyncable, isDeletedUpstream, isReadOnlyDoc } from './syncable.js';
import { foreignHome, syncsHere, withCollectionRemote } from './remotes.js';
import { HARVEST_DEVICE_KEY, isSessionSummary, normalizeSummaries } from '../memory/summaries.js';
import { heldForRepush, HELD_REASON_KEY, HELD_SINCE_KEY, SEEN_ON_REMOTE_KEY } from './repush-hold.js';

export interface PushStats {
  pushed: number;
  linked: number;
  deleted: number;
  /** Ids purged for good on the remote (memory/trash.ts purgeDocuments). */
  purged: number;
  /** Shared rows removed because this user's doc now lives in a private-/local- collection. */
  retracted: number;
  /** Docs the remote refused (secret, bad embedding, ...): kept local and unsynced until they change. */
  rejected: number;
  /** Tasks renamed because their id belongs to a different task remotely. */
  renamed: number;
  errors: number;
}

export function emptyPushStats(): PushStats {
  return { pushed: 0, linked: 0, deleted: 0, purged: 0, retracted: 0, rejected: 0, renamed: 0, errors: 0 };
}

/** Local-only keys that stay on the local copy after a push (stripped from the payload only). */
const KEPT_ON_WRITE_BACK = [HARVEST_DEVICE_KEY, SEEN_ON_REMOTE_KEY];
const keptLocal = (m: Record<string, any>) => Object.fromEntries(KEPT_ON_WRITE_BACK.filter(k => m[k] != null).map(k => [k, m[k]]));

/** Docs one collection pushes per cycle at most. */
const PUSH_BATCH = 500;

/** Local bookkeeping that never leaves this machine. */
const LOCAL_ONLY_KEYS = ['sync_rejected', 'sync_rejected_fp', 'sync_rejected_message', 'claim_unshared', HARVEST_DEVICE_KEY, SEEN_ON_REMOTE_KEY, HELD_SINCE_KEY, HELD_REASON_KEY];

/**
 * Fingerprint of a doc's syncable state. A rejected doc is retried only when
 * this changes (an edit), so a refused doc is not resent every cycle.
 */
export function syncFingerprint(doc: { content: string; metadata: Record<string, any> }): string {
  const skip = new Set([...LOCAL_ONLY_KEYS, 'is_synced', 'origin_device', 'remote_checked_at']);
  const meta = Object.fromEntries(Object.entries(doc.metadata).filter(([k]) => !skip.has(k)).sort(([a], [b]) => a.localeCompare(b)));
  return createHash('sha256').update(doc.content).update('\n').update(JSON.stringify(meta)).digest('hex').slice(0, 32);
}

/**
 * Write what a push learned about `doc` (synced, linked, refused, checked),
 * under the doc's lock and only if it is still the version that was pushed.
 * A doc edited while the push ran keeps the edit and stays unsynced, so the
 * next push sends it; writing the pushed copy back would revert the edit and
 * mark it synced, losing it locally and remotely. Returns whether it wrote.
 */
async function writeIfUnchanged(collection: string, doc: DocumentResult, metadata: (cur: Record<string, any>) => Record<string, any>): Promise<boolean> {
  return withDocLock(collection, doc.id, async () => {
    const [cur] = await getDocumentsByIds(collection, [doc.id]);
    if (!cur || syncFingerprint(cur) !== syncFingerprint(doc)) return false;
    await updateDocument(collection, doc.id, metadata(cur.metadata));
    return true;
  });
}

/** Refused by the remote before and unchanged since: stays local until it is edited. */
export function isRejectedUnchanged(doc: DocumentResult): boolean {
  return !!doc.metadata.sync_rejected && doc.metadata.sync_rejected_fp === syncFingerprint(doc);
}

/**
 * Would a push send this doc? Unsynced, and not skipped for good: sentinels,
 * journal drafts (per-session scratch), raw session summaries (unless
 * SYNC_SESSION_SUMMARIES: their facts sync as harvested memories), docs the
 * remote owns (read_only), copies kept after their owner deleted them
 * upstream, and docs it refused that are unchanged since. One rule for every
 * push path and for anything that asks "is this only on this machine?".
 */
export function isPushable(doc: DocumentResult): boolean {
  return doc.metadata.is_synced === false && !doc.id.startsWith('__') && doc.metadata.type !== 'journal_draft'
    && (!isSessionSummary(doc.metadata, doc.content) || getConfig().SYNC_SESSION_SUMMARIES)
    && !isReadOnlyDoc(doc.metadata) && !isDeletedUpstream(doc.metadata) && !isRejectedUnchanged(doc);
}

function stripLocalOnly(metadata: Record<string, any>): Record<string, any> {
  const out = { ...metadata };
  for (const k of LOCAL_ONLY_KEYS) delete out[k];
  return out;
}

/**
 * Push unsynced local documents to the remote.
 * - Processes pending deletes first, then retracts shared copies of docs now in local-only collections
 * - Then pushes new/updated docs in batches; similar remote docs are linked via related_ids
 */
export function pushToRemote(): Promise<PushStats> {
  return serialized(pushAll);
}

// Pushes run one at a time (the interval cycle, a write-triggered cycle, a
// claim's immediate push): two concurrent pushes of a task that gets
// re-keyed (id_taken) would each mint a new id and leave two copies.
let pushChain: Promise<unknown> = Promise.resolve();
function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = pushChain.then(fn, fn);
  pushChain = run.catch(() => undefined);
  return run;
}

/**
 * Push just these docs now, without waiting for the debounce or the interval
 * (a task claim makes its new status visible at once). Returns the ids that
 * reached the remote, and old -> new for tasks re-keyed on the way.
 */
export function pushDocsNow(collection: string, ids: string[]): Promise<{ pushed: string[]; renamed: Record<string, string>; errors: number }> {
  // With several remotes: to the remote this collection is assigned to, only.
  return withCollectionRemote(collection, () => serialized(async () => {
    const out = { pushed: [] as string[], renamed: {} as Record<string, string>, errors: 0 };
    if (!ids.length || !syncsHere(collection) || await foreignHome(collection)) return out;
    const backend = await getSyncBackend();
    if (!backend) return out;
    const docs = await heldForRepush(backend, (await normalizeSummaries(collection, await getDocumentsByIds(collection, ids))).filter(isPushable), collection);
    const stats = emptyPushStats();
    const batch: Array<{ doc: DocumentResult; upsert: UpsertDoc }> = [];
    for (const unsynced of docs) {
      const doc: DocumentResult = { ...unsynced, metadata: { ...unsynced.metadata, origin_device: getDeviceId() } };
      batch.push({ doc, upsert: await toUpsert(collection, doc) });
    }
    try {
      await pushBatch(backend, collection, batch, stats, true);
    } catch (e) {
      noteSyncError(e);
      out.errors++;
      return out;
    }
    out.errors += stats.errors;
    for (const id of ids) {
      const [now] = await getDocumentsByIds(collection, [id]).catch(() => []);
      if (now) {
        if (now.metadata.is_synced !== false) out.pushed.push(id);
        continue;
      }
      const [moved] = await getDocumentsByFilter(collection, { rekeyed_from: id }, 1).catch(() => []);
      if (moved) {
        out.renamed[id] = moved.id;
        if (moved.metadata.is_synced !== false) out.pushed.push(moved.id);
      }
    }
    return out;
  }));
}

async function pushAll(): Promise<PushStats> {
  const stats = emptyPushStats();
  const backend = await getSyncBackend();
  if (!backend) return stats;

  // Step 0: purges first (a purged id must not be pushed again by step 3).
  try {
    const purges = await getPendingPurges();
    if (purges.length > 0) {
      // A temporary failure stays queued and is retried on the next push.
      let done = purges;
      if (backend.purge) {
        try {
          const results = await backend.purge(purges);
          const retry = new Set(results.filter(r => r.status === 'error' && !r.permanent).map(r => r.id));
          done = purges.filter(id => !retry.has(id));
          if (retry.size) {
            stats.errors += retry.size;
            process.stderr.write(`[yapa-sync] Purge of ${[...retry].join(', ')} failed for now; kept queued for the next push\n`);
          }
          for (const r of results) {
            if (r.status === 'error' && r.permanent) process.stderr.write(`[yapa-sync] Purge of ${r.id} refused: ${r.code}: ${redactSyncError(r.message)}\n`);
            // The id is now someone else's live document: only our deleted copies went.
            if (r.status === 'purged_copies') process.stderr.write(`[yapa-sync] Purged your deleted copies of ${r.id}; the id now belongs to another user's document, which stays\n`);
          }
          stats.purged = results.filter(r => r.status === 'purged' || r.status === 'purged_copies').length;
        } catch (e) {
          if (!(e instanceof UnsupportedByRemoteError)) throw e;
          // An older service: delete instead (its copy may stay restorable there).
          process.stderr.write(`[yapa-sync] The remote database can't purge yet: deleting ${purges.length} doc(s) instead\n`);
          stats.deleted += await backend.delete(purges, 'delete');
        }
      } else {
        stats.deleted += await backend.delete(purges, 'delete');
      }
      await clearPendingPurges(done);
    }
  } catch (e) {
    process.stderr.write(`[yapa-sync] Purge error: ${redactSyncError(`${e}`)}\n`);
    noteSyncError(e);
    stats.errors++;
    if (isCycleFatal(e)) return stats;
  }

  // Step 1: Process pending deletes
  try {
    const pendingDeletes = await getPendingDeletes();
    if (pendingDeletes.length > 0) {
      const docIds = pendingDeletes.map(entry => entry.split(':')[1]).filter(Boolean);
      stats.deleted += await backend.delete(docIds, 'delete');
      // Only the entries handled here: a delete queued during the await stays.
      await clearPendingDeletes(pendingDeletes);
    }
  } catch (e) {
    process.stderr.write(`[yapa-sync] Delete propagation error: ${redactSyncError(`${e}`)}\n`);
    noteSyncError(e);
    stats.errors++;
    if (isCycleFatal(e)) return stats;
  }

  const collections = await listCollections();

  // Step 2: A doc of ours that now lives in a local-only collection
  // (private-/local-/global: moved there, restored, or synced by an older
  // version) must not keep a shared copy. Teammates' rows are theirs, so a private copy of one is just
  // a personal copy and their row stays.
  for (const collection of collections) {
    if (isSyncable(collection.name)) continue;
    try {
      stats.retracted += await retractSharedCopies(backend, collection.name);
    } catch (e) {
      process.stderr.write(`[yapa-sync] Private-copy check failed for ${collection.name}: ${redactSyncError(`${e}`)}\n`);
      noteSyncError(e);
      stats.errors++;
      if (isCycleFatal(e)) return stats;
    }
  }

  // Step 3: Push unsynced documents and auto-subscribe pushed collections
  const pushedCollections: string[] = [];

  for (const collection of collections) {
    // With several remotes, only the collections assigned to this one.
    if (!syncsHere(collection.name)) continue;
    // Another remote this machine knows claims it: never push it here.
    const owner = await foreignHome(collection.name);
    if (owner) {
      process.stderr.write(`[yapa-sync] ${collection.name} belongs to the remote ${owner}, not ${getConfig().SYNC_REMOTE}: not pushed; check its assignment (scope collection_remotes)\n`);
      stats.rejected++;
      continue;
    }

    try {
      // Filter before capping: docs that never push (summaries, refused ones)
      // must not fill the batch and starve the rest.
      const pushable = (await normalizeSummaries(collection.name, await getDocumentsByFilter(collection.name, { is_synced: false }, 100_000)))
        .filter(isPushable);
      // A teammate's doc goes only to a remote known to have its row (repush-hold.ts).
      const sendable = await heldForRepush(backend, pushable, collection.name);
      const unsyncedDocs = sendable.slice(0, PUSH_BATCH);
      const before = stats.pushed + stats.linked;
      const batch: Array<{ doc: DocumentResult; upsert: UpsertDoc }> = [];

      for (const unsynced of unsyncedDocs) {
        // Stamp the last writer's device: pull on this device skips its own
        // echoes, while the same user's other devices still receive the row.
        const doc: DocumentResult = { ...unsynced, metadata: { ...unsynced.metadata, origin_device: getDeviceId() } };
        try {
          batch.push({ doc, upsert: await toUpsert(collection.name, doc) });
        } catch (e) {
          process.stderr.write(`[yapa-sync] Push error for ${doc.id}: ${redactSyncError(`${e}`)}\n`);
          stats.errors++;
        }
      }

      await pushBatch(backend, collection.name, batch, stats, true);

      if (stats.pushed + stats.linked > before) pushedCollections.push(collection.name);
    } catch (e) {
      process.stderr.write(`[yapa-sync] Push error for collection ${collection.name}: ${redactSyncError(`${e}`)}\n`);
      noteSyncError(e);
      stats.errors++;
      if (isCycleFatal(e)) break;
    }
  }

  // Auto-subscribe collections that were successfully pushed
  if (pushedCollections.length > 0) {
    try {
      // A name merged away or left on this machine is never re-followed implicitly.
      const unfollowed = await getUnfollowedCollections();
      await addSyncSubscriptions(pushedCollections.filter(c => !unfollowed.has(c)));
    } catch (e) {
      process.stderr.write(`[yapa-sync] Auto-subscribe error: ${redactSyncError(`${e}`)}\n`);
    }
  }

  return stats;
}

async function toUpsert(collection: string, doc: DocumentResult): Promise<UpsertDoc> {
  const now = Math.floor(Date.now() / 1000);
  // Embedding for similarity search and the server's vector column. An
  // empty vector is refused remotely (embedding_dimension) and the doc kept local.
  const embedding = (await generateEmbedding(doc.content)) ?? [];
  return {
    id: doc.id,
    collection,
    content: doc.content,
    embedding,
    metadata: stripLocalOnly(doc.metadata),
    origin_user: getConfig().USERNAME,
    created_at: doc.metadata.created_at ?? now,
    updated_at: doc.metadata.updated_at ?? doc.metadata.created_at ?? now,
  };
}

/**
 * Upsert one collection's batch and apply each outcome locally. `allowRekey`:
 * an `id_taken` task is renamed and pushed again once in the same cycle.
 */
async function pushBatch(
  backend: SyncBackend,
  collection: string,
  batch: Array<{ doc: DocumentResult; upsert: UpsertDoc }>,
  stats: PushStats,
  allowRekey: boolean,
): Promise<void> {
  if (batch.length === 0) return;
  let outcomes: UpsertOutcome[];
  try {
    outcomes = await backend.upsertMany(batch.map(b => b.upsert));
  } catch (e) {
    stats.errors += batch.length - 1; // the caller counts one more
    throw e;
  }

  const retry: Array<{ doc: DocumentResult; upsert: UpsertDoc }> = [];
  for (let i = 0; i < batch.length; i++) {
    const { doc, upsert } = batch[i];
    const outcome = outcomes[i];
    try {
      if (outcome.ok) {
        await applyPushed(backend, collection, doc, outcome.similar, stats);
      } else if (outcome.code === 'id_taken' && allowRekey && doc.metadata.type === 'task') {
        const renamed = await rekeyTask(collection, doc, outcome.suggestedId);
        stats.renamed++;
        retry.push({ doc: renamed, upsert: { ...upsert, id: renamed.id, metadata: stripLocalOnly(renamed.metadata) } });
      } else if (outcome.permanent) {
        await markRejected(collection, doc, outcome.code, outcome.message);
        stats.rejected++;
      } else {
        process.stderr.write(`[yapa-sync] Push error for ${doc.id}: ${outcome.code}: ${redactSyncError(outcome.message)}\n`);
        noteSyncError(`${doc.id}: ${outcome.code}: ${outcome.message}`);
        stats.errors++;
      }
    } catch (e) {
      process.stderr.write(`[yapa-sync] Push error for ${doc.id}: ${redactSyncError(`${e}`)}\n`);
      stats.errors++;
    }
  }
  await pushBatch(backend, collection, retry, stats, false);
}

async function applyPushed(
  backend: SyncBackend,
  collection: string,
  doc: DocumentResult,
  similar: Array<{ id: string; similarity: number }>,
  stats: PushStats,
): Promise<void> {
  // A re-push of an edited doc matches its own remote row; never self-link.
  const match = similar.find(s => s.id !== doc.id);
  if (!match) {
    // Edited meanwhile: not counted, it goes out on the next push.
    if (await writeIfUnchanged(collection, doc, cur => ({ ...stripLocalOnly(cur), ...keptLocal(cur), is_synced: true }))) stats.pushed++;
    return;
  }
  // Found a similar doc: link both ways (both are kept; the link records the relationship).
  try {
    await backend.addRelatedIds(match.id, [doc.id]);
    await backend.addRelatedIds(doc.id, [match.id]);
  } catch (e) {
    process.stderr.write(`[yapa-sync] Link error for ${doc.id} -> ${match.id}: ${redactSyncError(`${e}`)}\n`);
  }
  await writeIfUnchanged(collection, doc, cur => {
    const related = Array.isArray(cur.related_ids) ? [...cur.related_ids] : [];
    if (!related.includes(match.id)) related.push(match.id);
    return { ...stripLocalOnly(cur), ...keptLocal(cur), related_ids: related, is_synced: true };
  });
  stats.linked++;
}

/** Keep a refused doc local and unsynced, flagged so it is not resent until it changes. */
async function markRejected(collection: string, doc: DocumentResult, code: string, message: string): Promise<void> {
  await writeIfUnchanged(collection, doc, cur => ({
    ...cur,
    is_synced: false,
    sync_rejected: code,
    sync_rejected_message: redactSyncError(message).slice(0, 300),
    sync_rejected_fp: syncFingerprint(doc),
  }));
  process.stderr.write(`[yapa-sync] Not syncing ${doc.id} (${collection}): ${code}: ${redactSyncError(message)}. It stays local and is retried after it changes.\n`);
}

/**
 * Local docs a push would send: unsynced, in a shared collection, and not
 * skipped for good (sentinels, journal drafts, read-only, refused unchanged).
 */
export async function countUnpushed(): Promise<number> {
  let n = 0;
  for (const col of await listCollections()) {
    if (!syncsHere(col.name)) continue;
    const docs = await normalizeSummaries(col.name, await getDocumentsByFilter(col.name, { is_synced: false }, 100_000).catch(() => []));
    for (const d of docs) if (isPushable(d)) n++;
  }
  return n;
}

/** Docs currently refused by the remote (kept local), for `sync status`. */
export async function listRejectedDocs(): Promise<Array<{ collection: string; id: string; code: string }>> {
  const out: Array<{ collection: string; id: string; code: string }> = [];
  for (const col of await listCollections()) {
    if (!isSyncable(col.name)) continue;
    const docs = await getDocumentsByFilter(col.name, { is_synced: false }, 100_000).catch(() => []);
    for (const d of docs) {
      if (isRejectedUnchanged(d)) {
        out.push({ collection: col.name, id: d.id, code: String(d.metadata.sync_rejected) });
      }
    }
  }
  return out;
}

/**
 * Task ids are sequential per user (`user-302`), so a wiped store or a second
 * machine can mint an id that already belongs to a DIFFERENT task remotely.
 * The remote refuses to overwrite it (`id_taken`, with a suggested id); give
 * this task a fresh id: the higher of the local next id and the suggestion.
 */
export async function rekeyTask(collection: string, doc: DocumentResult, suggestedId?: string): Promise<DocumentResult> {
  const { getNextTaskId } = await import('../tasks/create.js');
  const me = getConfig().USERNAME;
  const localNext = Number((await getNextTaskId()).split('-').pop());
  const suggested = Number(suggestedId?.split('-').pop());
  const n = Math.max(localNext, Number.isFinite(suggested) ? suggested : 0);
  const newId = `${me}-${n}`;
  // Under the old id's lock, from the task as it is now: an edit made while
  // the upsert was out is carried over, not dropped with the old id.
  const metadata = await withDocLock(collection, doc.id, async () => {
    const [cur] = await getDocumentsByIds(collection, [doc.id]);
    const src = cur ?? doc;
    const m = { ...src.metadata, id: newId, rekeyed_from: doc.id };
    await addDocument(collection, newId, src.content, m);
    await deleteDocument(collection, doc.id);
    return m;
  });
  await relinkOccurrences(collection, doc.id, newId);
  // As relinked (its own recurrence_series may have named the old id): the retry pushes this.
  const [after] = await getDocumentsByIds(collection, [newId]);
  process.stderr.write(`[yapa-sync] Task id ${doc.id} already belongs to a different task on the shared remote; renamed this task to ${newId}\n`);
  return { ...doc, id: newId, metadata: after?.metadata ?? metadata };
}

/**
 * A re-keyed recurring task's neighbours point at its new id:
 * previous_occurrence, next_occurrence and recurrence_series. Only this
 * device's own tasks in the collection: a pulled task naming the old id
 * points at the remote task that really has it. The rename stands whatever
 * happens here; a neighbour that can't be rewritten is logged and keeps a
 * stale link.
 */
async function relinkOccurrences(collection: string, oldId: string, newId: string): Promise<void> {
  const me = getConfig().USERNAME;
  const ours = (m: Record<string, any>) => !isReadOnlyDoc(m) && (!m.origin_device || m.origin_device === getDeviceId()) && (!m.origin_user || m.origin_user === me);
  for (const key of ['previous_occurrence', 'next_occurrence', 'recurrence_series'] as const) {
    try {
      for (const d of (await getDocumentsByFilter(collection, { type: 'task', [key]: oldId }, 100_000)).filter(x => ours(x.metadata))) {
        await withDocLock(collection, d.id, () => patchDocument(collection, d.id, { [key]: newId, is_synced: false, updated_at: Math.floor(Date.now() / 1000) }))
          .catch(e => process.stderr.write(`[yapa-sync] Could not point ${d.id}'s ${key} at ${newId} (was ${oldId}): ${redactSyncError(`${e}`)}\n`));
      }
    } catch (e) {
      process.stderr.write(`[yapa-sync] Could not find tasks whose ${key} is ${oldId} after renaming it to ${newId}: ${redactSyncError(`${e}`)}\n`);
    }
  }
}

/**
 * Delete this user's shared rows for docs in private collection `collection`.
 * Each doc is checked once per version: `remote_checked_at` records the
 * updated_at that was checked (private docs never sync, so the marker stays
 * local), keeping steady-state cycles free of remote lookups.
 */
async function retractSharedCopies(backend: SyncBackend, collection: string): Promise<number> {
  const versionOf = (d: DocumentResult) => Number(d.metadata.updated_at ?? d.metadata.created_at ?? 0);
  const unchecked = (await getDocumentsByFilter(collection, {}, 100_000)).filter(d =>
    !d.id.startsWith('__') && d.metadata.type !== 'journal_draft' && !isReadOnlyDoc(d.metadata) && d.metadata.remote_checked_at !== versionOf(d));
  if (unchecked.length === 0) return 0;

  const me = getConfig().USERNAME;
  const remote = await backend.ownersByIds(unchecked.map(d => d.id));
  // Same id is not proof of the same doc: task ids are `user-N`, and a task
  // minted in a private collection is invisible to the remote max, so
  // another device can reuse its number for a different shared task. Only
  // retract a row created at the same moment as this doc.
  const mine = unchecked.filter(d => {
    const row = remote.get(d.id);
    const localCreated = Number(d.metadata.created_at);
    return row?.owner === me
      && (!d.metadata.origin_user || d.metadata.origin_user === me)
      && Number.isFinite(localCreated) && localCreated > 0
      && Math.abs(row.createdAt - localCreated) <= 1;
  });
  const removed = mine.length > 0 ? await backend.delete(mine.map(d => d.id), 'retract') : 0;
  if (removed > 0) process.stderr.write(`[yapa-sync] Removed ${removed} shared cop${removed === 1 ? 'y' : 'ies'} of docs now in ${collection}\n`);
  for (const d of unchecked) await writeIfUnchanged(collection, d, cur => ({ ...cur, remote_checked_at: versionOf(d) }));
  return removed;
}
