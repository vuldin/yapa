/**
 * Change a memory in place: its typed fields (status, owner, links, ...) and
 * optionally a dated note appended to its text, e.g. recording the choice on
 * a decision that was needed. Unlike `supersedes`, the id stays the same, so
 * tasks waiting on it see the new status on their next check. The remote
 * keeps the earlier state as history (a metadata change is a new revision).
 *
 * @module @yapa/core/memory/update
 */
import { withCollectionRemote, withRecordRemote } from '../sync/remotes.js';
import { addDocument, getDocumentsByFilter, getDocumentsByIds, listCollections, metadataDelta, patchDocument } from '../store/index.js';
import { getConfig, SALIENCE_FLOOR, SALIENCE_MAX } from '../config.js';
import { ARCHIVE_REASON_KEYS } from './archive.js';
import { withDocLock } from '../doc-lock.js';
import { assertWritable } from '../sync/syncable.js';
import { resolveWriteCollection } from '../sync/sentinel.js';
import { normalizeTyped, type TypedFields } from './kinds.js';
import { linkMemoryToTasks } from './links.js';
import { pushMark } from './summaries.js';
import { assertMayType } from './records-elsewhere.js';
import { statusEndsIt } from '../lifecycle.js';
import { clearOutdatedPatch, isOutdated, OUTDATED_KEYS, outdatedPatch, type OutdatedMark } from './outdated.js';

export interface MemoryUpdate extends TypedFields {
  /** Appended to the memory's text as "<date> <user>: <note>". */
  note?: string;
  /** Replace the tags. */
  tags?: string[];
  /** Replace the text (single-chunk memories only; a long rewrite is a new memory that supersedes this one). */
  content?: string;
  /** Set the salience (clamped to the floor..max range); decay counts from now. */
  salience?: number;
  /** Pin (never decays; compaction, the janitor and expiry leave it alone) or unpin. */
  pinned?: boolean;
  /** Un-archive: the memory shows in recall and lists again. Also clears the outdated state. */
  restore?: boolean;
  /**
   * Mark the memory outdated (YAPA-MEMORY-1): salience to the floor, with the
   * reason, its replacement and who demoted it recorded; recall never boosts
   * it again. `false` clears the state and gives back its earlier salience.
   */
  outdated?: OutdatedMark | false;
}

export interface MemoryUpdateResult {
  id: string;
  collection: string;
  metadata: Record<string, any>;
}

export class MemoryNotFoundError extends Error {
  constructor(id: string) {
    super(`memory ${id} not found`);
    this.name = 'MemoryNotFoundError';
  }
}

async function locate(id: string, collection?: string): Promise<{ collection: string; doc: { id: string; content: string; metadata: Record<string, any> } } | null> {
  // A collection merged away here is followed: the memory moved with it.
  const names = collection ? [(await resolveWriteCollection(collection)).collection] : (await listCollections().catch(() => [])).map(c => c.name);
  for (const name of names) {
    const [doc] = await getDocumentsByIds(name, [id]).catch(() => []);
    if (doc) return { collection: name, doc };
    // A multi-chunk memory is addressed by its base id.
    const chunks = await getDocumentsByFilter(name, { parent_id: id }, 1).catch(() => []);
    if (chunks.length) return { collection: name, doc: chunks[0] };
  }
  return null;
}

export async function updateMemory(id: string, patch: MemoryUpdate, collection?: string): Promise<MemoryUpdateResult> {
  // Several remotes: under the remote its collection syncs to (its username, claims and counters).
  return collection
    ? withCollectionRemote(collection, () => updateMemoryHere(id, patch, collection))
    : withRecordRemote(id, () => updateMemoryHere(id, patch, collection));
}

async function updateMemoryHere(id: string, patch: MemoryUpdate, collection?: string): Promise<MemoryUpdateResult> {
  const found = await locate(id, collection);
  if (!found || found.doc.metadata.type !== 'memory') throw new MemoryNotFoundError(id);
  assertWritable(id, found.doc.metadata);
  const { note, tags, content, salience, pinned, restore, outdated, ...typedPatch } = patch;
  if (salience !== undefined && !Number.isFinite(salience)) throw new Error(`salience must be a number between ${SALIENCE_FLOOR} and ${SALIENCE_MAX}`);
  if (outdated && !outdated.reason?.trim()) throw new Error('marking a memory outdated needs a reason');
  if (outdated && outdated.replaced_by) {
    if (outdated.replaced_by === id) throw new Error('a memory cannot be replaced by itself');
    if (!(await locate(outdated.replaced_by))) throw new MemoryNotFoundError(outdated.replaced_by);
  }
  if (restore && found.doc.metadata.deleted_upstream) {
    throw new Error(`${id} was deleted by its owner: keep a copy with trash (action keep) instead`);
  }
  if (content !== undefined && found.doc.metadata.parent_id) {
    throw new Error(`${id} is stored in several chunks: store the new text as a new memory with supersedes: "${id}"`);
  }
  const typed = normalizeTyped(typedPatch, found.doc.metadata);
  await assertMayType(found.collection, found.doc.metadata, typed);
  const now = Math.floor(Date.now() / 1000);

  const baseId = found.doc.metadata.parent_id ?? found.doc.id;
  // Under the memory's lock, over its chunks as they are now: two notes added
  // at once by two sessions both land.
  const metadata = await withDocLock(found.collection, baseId, async () => {
    const docs = found.doc.metadata.parent_id
      ? (await getDocumentsByFilter(found.collection, { parent_id: baseId }, 1000)).sort((a, b) => (a.metadata.chunk_index ?? 0) - (b.metadata.chunk_index ?? 0))
      : await getDocumentsByIds(found.collection, [found.doc.id]);
    if (!docs.length) throw new MemoryNotFoundError(id);
    const lastDoc = docs[docs.length - 1];
    const wasOutdated = isOutdated(lastDoc.metadata, lastDoc.content);
    // Restoring an archived memory brings back an outdated one too.
    const clearing = outdated === false || (restore === true && wasOutdated);
    // An outdated memory is not raised by hand while it stays outdated: clear
    // the state (outdated: false) to give it salience again.
    if (salience !== undefined && salience > SALIENCE_FLOOR && (outdated || (wasOutdated && !clearing))) {
      throw new Error(`${id} is outdated: clear it (outdated: false) before raising its salience`);
    }
    const by = getConfig().USERNAME;

    let metadata: Record<string, any> = docs[docs.length - 1].metadata;
    for (const [i, d] of docs.entries()) {
      metadata = { ...d.metadata, ...typed, ...(tags ? { tags } : {}), updated_at: now };
      if (pushMark(d.metadata).is_synced === false) metadata.is_synced = false;
      if (salience !== undefined) Object.assign(metadata, { salience: Math.min(Math.max(salience, SALIENCE_FLOOR), SALIENCE_MAX), decayed_at: now });
      // Ending what a typed memory was about (a finding resolved, a decision
      // superseded, ...) halves its salience now; an explicit salience wins.
      else if (typed.status !== undefined && typed.status !== d.metadata.status && statusEndsIt(metadata.kind, typed.status)) {
        metadata.salience = Math.max(Number(d.metadata.salience ?? 1) * 0.5, SALIENCE_FLOOR);
        metadata.decayed_at = now;
      }
      if (pinned === true) metadata.pinned = true;
      if (pinned === false) delete metadata.pinned;
      // Decay skips a pinned memory, so its time pinned never counts later.
      if (pinned !== undefined) metadata.decayed_at = now;
      if (restore) for (const k of ARCHIVE_REASON_KEYS) delete metadata[k];
      if (outdated) Object.assign(metadata, outdatedPatch(d.metadata, outdated, by, now));
      if (clearing && wasOutdated) {
        Object.assign(metadata, clearOutdatedPatch(lastDoc.metadata, now));
        for (const k of OUTDATED_KEYS) delete metadata[k];
      }
      const last = i === docs.length - 1;
      if ((note?.trim() || content !== undefined) && last) {
        const day = new Date(now * 1000).toISOString().slice(0, 10);
        const text = content ?? d.content;
        // addDocument upserts and re-embeds: the note is part of what recall finds.
        await addDocument(found.collection, d.id, note?.trim() ? `${text}\n\n${day} ${getConfig().USERNAME}: ${note.trim()}` : text, metadata);
      } else {
        // As a patch: a field written meanwhile without this lock (a recall
        // boost) is kept too.
        await patchDocument(found.collection, d.id, metadataDelta(d.metadata, metadata));
      }
    }
    return metadata;
  });
  if (typed.task_ids?.length) await linkMemoryToTasks(baseId, typed.task_ids);
  return { id: baseId, collection: found.collection, metadata };
}
