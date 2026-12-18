import { isMe } from '../sync/backend.js';
import { getConfig } from '../config.js';
import { deleteDocument } from '../store/index.js';
import { findDocGroup } from './chunks.js';
import { awaitsHarvest } from './summary-state.js';
import { normalizeSummaries } from './summaries.js';

import { addLocalTombstone, queueSyncDelete } from '../sync/deletes.js';
import { assertWritable } from '../sync/syncable.js';

function isSyncable(collection: string): boolean {
  return !collection.startsWith('private-') && !collection.startsWith('local-');
}

/**
 * Delete a document by ID from whichever collection holds it, and propagate
 * the decision to sync: your own docs are queued for remote deletion; a
 * teammate's doc is only removed here (tombstoned so pull won't re-insert it),
 * never from the shared database. A memory stored in chunks goes whole,
 * addressed by its base id or any chunk's id (each chunk is its own row).
 * A session summary not harvested yet needs `force` (every delete path,
 * `memory_forget` and `task_delete` alike, comes through here).
 * Returns the collection it was found in.
 */
export async function deleteDocumentEverywhere(id: string, opts: { force?: boolean } = {}): Promise<string> {
  const group = await findDocGroup(id);
  if (!group) throw new Error(`Document '${id}' not found in any collection`);
  for (const d of group.docs) assertWritable(d.id, d.metadata);
  if (!opts.force && (await normalizeSummaries(group.collection, group.docs)).some(d => awaitsHarvest(d.metadata, d.content))) {
    throw new UnharvestedSummaryError(id);
  }
  const { collection, docs } = group;
  for (const d of docs) await deleteDocument(collection, d.id);
  if (getConfig().SYNC_ENABLED && isSyncable(collection)) {
    for (const d of docs) {
      const owner = d.metadata.origin_user;
      if (!owner || isMe(owner)) await queueSyncDelete(d.id, collection);
      else await addLocalTombstone(d.id);
    }
  }
  return collection;
}

/** Refused: the memory is a session summary whose facts are not harvested yet (summary-state.ts). */
export class UnharvestedSummaryError extends Error {
  readonly code = 'summary_not_harvested';
  constructor(readonly id: string) {
    super(`${id} is a session summary whose facts have not been harvested yet, and raw summaries don't sync, so this machine may hold the only copy: deleting it loses them. Harvest it first with \`yapa memory harvest-summaries\` (--save FILE to review, or --apply), or pass force to delete it anyway.`);
    this.name = 'UnharvestedSummaryError';
  }
}

/**
 * Delete a memory by ID. Searches across all collections. A session summary
 * not yet harvested needs `force`.
 */
export async function forgetMemory(id: string, opts: { force?: boolean } = {}): Promise<string> {
  return deleteDocumentEverywhere(id, opts);
}
