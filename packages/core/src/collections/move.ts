/**
 * Move selected documents between collections, keeping their ids, content,
 * metadata and chunk groups intact. Unlike mergeCollections this leaves the
 * source collection (and its sync state) in place.
 *
 * @module @yapa/core/collections/move
 */
import { withDocLock } from '../doc-lock.js';
import { pushMark } from '../memory/summaries.js';
import { moveOwnLeases, type LeaseMoveResult } from '../sync/coordination.js';
import {
  addDocument,
  addDocumentsBatch,
  deleteDocument,
  getDocumentsByFilter,
  getDocumentsByIds,
  listCollections,
} from '../store/index.js';

export interface MoveDocumentsOptions {
  /** Report what would move without changing anything. */
  dryRun?: boolean;
}

export interface MoveDocumentsResult {
  from: string;
  into: string;
  dryRun: boolean;
  /** Every id that would move/moved, including chunks pulled in with their memory. */
  ids: string[];
  moved: number;
  byType: Record<string, number>;
  /** Claims keyed by the moved documents, as far as coordination allowed them to move (previewed on dry runs). */
  leases?: LeaseMoveResult;
}

/** A copy's metadata in the target: it must be pushed again (its collection changed). */
function metadataForTarget(metadata: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { ...metadata, ...pushMark(metadata) };
  // Landing somewhere new may change how the remote copy is checked.
  delete out.remote_checked_at;
  return out;
}

/**
 * Move the documents `ids` from `from` into `into`. Both collections must
 * exist. A memory's chunks move with it (and a selected chunk pulls in its
 * siblings), so a long memory never ends up split across collections.
 *
 * Internal sentinel documents (`__...`) cannot be moved. If the target already
 * holds any of the ids, nothing is changed. Moved docs in a shared collection
 * are marked for the next push, which rewrites their row in the new collection.
 */
export async function moveDocuments(
  from: string,
  into: string,
  ids: string[],
  opts: MoveDocumentsOptions = {},
): Promise<MoveDocumentsResult> {
  if (from === into) throw new Error('Source and target are the same collection');
  const wanted = [...new Set(ids.filter(Boolean))];
  if (!wanted.length) throw new Error('No document ids to move');
  const names = new Set((await listCollections()).map(c => c.name));
  if (!names.has(from)) throw new Error(`Collection "${from}" not found`);
  if (!names.has(into)) throw new Error(`Target collection "${into}" does not exist. Create it first, then move.`);

  const selected = await getDocumentsByIds(from, wanted);
  const missing = wanted.filter(id => !selected.some(d => d.id === id));
  if (missing.length) {
    throw new Error(`Not found in "${from}": ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ', ...' : ''}`);
  }

  // Collapse a chunked memory into one group: selecting any chunk pulls in its
  // siblings, and selecting the parent pulls in its chunks.
  const byId = new Map(selected.map(d => [d.id, d]));
  const groups = new Set<string>();
  for (const d of selected) groups.add(typeof d.metadata.parent_id === 'string' && d.metadata.parent_id ? d.metadata.parent_id : d.id);
  for (const group of groups) {
    const CHUNK_LIMIT = 100_000;
    const chunks = await getDocumentsByFilter(from, { parent_id: group }, CHUNK_LIMIT);
    if (chunks.length >= CHUNK_LIMIT) throw new Error(`Too many chunks for "${group}" to move safely`);
    for (const chunk of chunks) byId.set(chunk.id, chunk);
    if (!byId.has(group)) {
      const [parent] = await getDocumentsByIds(from, [group]);
      if (parent) byId.set(parent.id, parent);
    }
  }
  const docs = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  const internal = docs.filter(d => d.id.startsWith('__'));
  if (internal.length) throw new Error(`Cannot move internal YAPA state document(s): ${internal.map(d => d.id).join(', ')}`);

  const docIds = docs.map(d => d.id);
  const clash = (await getDocumentsByIds(into, docIds)).map(d => d.id);
  if (clash.length) {
    throw new Error(`"${into}" already holds ${clash.length} of these id(s) (${clash.slice(0, 5).join(', ')}${clash.length > 5 ? ', ...' : ''}); nothing was moved`);
  }

  const byType: Record<string, number> = {};
  for (const d of docs) {
    const t = String(d.metadata.type ?? 'unknown');
    byType[t] = (byType[t] ?? 0) + 1;
  }
  const result: MoveDocumentsResult = { from, into, dryRun: !!opts.dryRun, ids: docIds, moved: docs.length, byType };
  if (opts.dryRun) {
    result.leases = await moveOwnLeases(from, into, docIds, Math.floor(Date.now() / 1000), { dryRun: true });
    return result;
  }

  const payload = docs.map(d => ({ id: d.id, content: d.content, metadata: metadataForTarget(d.metadata) }));
  await addDocumentsBatch(into, payload);
  const landed = await getDocumentsByIds(into, docIds);
  if (landed.length !== docIds.length) {
    throw new Error(`Move verification failed: "${into}" holds ${landed.length} of ${docIds.length} moved docs; "${from}" was left intact`);
  }

  // Source docs leave under their own locks. One edited after the batch copy is
  // copied again first, so its latest version is the one that moves.
  const copied = new Map(docs.map(d => [d.id, JSON.stringify([d.content, d.metadata])]));
  for (const id of docIds) {
    await withDocLock(from, id, async () => {
      const [cur] = await getDocumentsByIds(from, [id]);
      if (!cur) return;
      if (JSON.stringify([cur.content, cur.metadata]) !== copied.get(id)) {
        await addDocument(into, cur.id, cur.content, metadataForTarget(cur.metadata));
      }
      await deleteDocument(from, id);
    });
  }

  // A lease can be keyed by any moved document id (normally a task); use all of
  // them so a legacy task without `metadata.type: 'task'` still moves its claim.
  result.leases = await moveOwnLeases(from, into, docIds);
  return result;
}
