import { withCollectionRemote } from '../sync/remotes.js';
import { addDocument, addDocumentsBatch, getDocumentsByIds, getOrCreateCollection, metadataDelta, patchDocument, queryDocuments } from '../store/index.js';
import { archivedMetadata } from './archive.js';
import { detectSector } from '../lifecycle.js';
import { chunkText } from '../chunking.js';
import { getConfig, SALIENCE_START } from '../config.js';
import { recordImpact } from '../impact/ledger.js';
import { assertWritable } from '../sync/syncable.js';
import { normalizeTyped, type TypedFields } from './kinds.js';
import { linkMemoryToTasks } from './links.js';
import { resolveWriteCollection } from '../sync/sentinel.js';
import { keepsRecordsElsewhere, typedForCollection } from './records-elsewhere.js';
import { pushMark } from './summaries.js';

export interface StoreOptions {
  tags?: string[];
  salience?: number;
  sector?: 'semantic' | 'episodic';
  collection?: string;
  /** Pinned: never decays, and compaction, the janitor and expiry leave it alone. */
  pinned?: boolean;
  /**
   * Extra metadata merged into the stored document(s) — provenance for
   * host-driven capture (e.g. `{ source: 'auto-capture', session_id, turn }`).
   * Core-owned keys (type, username, salience, sector, timestamps) win on
   * conflict.
   */
  metadata?: Record<string, any>;
  /**
   * ID of an existing memory this one supersedes (corrects/updates). The old
   * memory is ARCHIVED — `archived: true` + `superseded_by` back-reference,
   * filtered from recall/list by default, recoverable via include_archived —
   * never hard-deleted. The new memory gets a `supersedes` forward reference.
   */
  supersedes?: string;
  /**
   * What kind of knowledge this is and where it stands (memory/kinds.ts):
   * kind, status, owner, task_ids, options, ... Validated; throws
   * TypedMemoryError before anything is stored.
   */
  typed?: TypedFields;
}

export interface ConflictRecord {
  id: string;
  content: string;
  distance: number;
  salience: number;
}

export interface StoreMemoryResult {
  ids: string[];
  potential_conflicts: ConflictRecord[];
  /**
   * The kind was dropped: the collection keeps its records elsewhere and
   * this memory has no external_ref, so it was stored as a note.
   */
  kept_as_note?: boolean;
}

/** Who is storing the memory, for the impact ledger (never used for behavior). */
export function memorySource(options: Pick<StoreOptions, 'tags' | 'metadata'>): string {
  const tags = Array.isArray(options.tags) ? options.tags : [];
  const declared = typeof options.metadata?.source === 'string' ? options.metadata.source : '';
  if (declared === 'auto-capture') return 'capture';
  if (declared === 'summary-harvest') return 'harvest';
  if (declared === 'compaction') return 'compaction';
  if (declared) return declared;
  if (tags.includes('janitor-merged')) return 'janitor';
  if (tags.includes('compacted')) return 'compaction';
  if (tags.includes('auto-capture')) return 'capture';
  return 'agent';
}

interface ConflictCandidate {
  id: string;
  content: string;
  distance: number;
  metadata: Record<string, any>;
}

/**
 * Pure helper — takes raw query results and returns the entries that look
 * like near-duplicates of the content being stored.
 */
export function findConflicts(
  candidates: ConflictCandidate[],
  threshold: number = getConfig().CONTRADICTION_DISTANCE_THRESHOLD,
  maxResults: number = getConfig().CONTRADICTION_MAX_RESULTS,
): ConflictRecord[] {
  return candidates
    .filter(c => c.distance < threshold)
    .sort((a, b) => a.distance - b.distance)
    .slice(0, maxResults)
    .map(c => ({
      id: c.id,
      content: c.content.length > 200 ? c.content.slice(0, 200) + '…' : c.content,
      distance: c.distance,
      salience: c.metadata.salience ?? 1.0,
    }));
}

async function detectConflicts(collection: string, content: string): Promise<ConflictRecord[]> {
  try {
    const candidates = await queryDocuments(
      collection,
      content,
      getConfig().CONTRADICTION_MAX_RESULTS * 2,
      { type: 'memory' },
    );
    return findConflicts(candidates);
  } catch {
    // Collection may not exist yet — no conflicts to surface.
    return [];
  }
}

/**
 * Archive `oldId` as superseded by `newId` in `collection`. Metadata-only
 * update (embeddings don't change); failures are logged, not thrown —
 * supersession must never lose the NEW memory that was just stored.
 */
async function archiveSuperseded(collection: string, oldId: string, newId: string): Promise<void> {
  try {
    const existing = await getDocumentsByIds(collection, [oldId]);
    if (!existing.length) {
      process.stderr.write(`[yapa] store: supersedes target "${oldId}" not found in ${collection} — skipped\n`);
      return;
    }
    await patchDocument(collection, oldId, metadataDelta(existing[0].metadata, archivedMetadata(existing[0].metadata, { superseded_by: newId })));
  } catch (e) {
    process.stderr.write(`[yapa] store: failed to archive superseded ${oldId}: ${e}\n`);
  }
}

/**
 * Store a memory. Long content is automatically chunked.
 * Returns the ID(s) of stored documents plus any potential conflicts found
 * in the same collection (near-duplicates that the caller should consider
 * superseding via the `supersedes` option or `memory_forget`).
 */
export async function storeMemory(
  content: string,
  options: StoreOptions = {},
): Promise<StoreMemoryResult> {
  // Several remotes: written under the remote its collection syncs to (its username, YAPA-DATA-1).
  return withCollectionRemote(options.collection ?? 'global', () => storeMemoryHere(content, options));
}

async function storeMemoryHere(
  content: string,
  options: StoreOptions,
): Promise<StoreMemoryResult> {
  // A collection merged away here is followed, never recreated.
  const { collection } = await resolveWriteCollection(options.collection ?? 'global');
  const normalized = options.typed ? normalizeTyped(options.typed) : {};
  const gated = typedForCollection(!!normalized.kind && await keepsRecordsElsewhere(collection), normalized);
  const typed = gated.typed;
  const note = gated.keptAsNote ? { kept_as_note: true } : {};
  await getOrCreateCollection(collection);
  // Superseding archives the old doc: refuse before storing anything when
  // the remote owns it. `read_only` itself is set only by the remote.
  if (options.supersedes) {
    const [old] = await getDocumentsByIds(collection, [options.supersedes]).catch(() => []);
    assertWritable(options.supersedes, old?.metadata);
  }
  if (options.metadata && 'read_only' in options.metadata) {
    const { read_only: _ignored, ...rest } = options.metadata;
    options = { ...options, metadata: rest };
  }

  const potential_conflicts = await detectConflicts(collection, content);

  const now = Math.floor(Date.now() / 1000);
  const sector = options.sector ?? detectSector(content);
  const salience = options.salience ?? SALIENCE_START;
  const pin = options.pinned ? { pinned: true } : {};

  const chunks = chunkText(content);

  if (chunks.length === 1) {
    const id = `mem-${getConfig().USERNAME}-${now}-${Math.random().toString(36).slice(2, 8)}`;
    const metadata: Record<string, any> = {
      ...(options.metadata ?? {}),
      ...typed,
      type: 'memory',
      username: getConfig().USERNAME,
      tags: options.tags ?? [],
      salience,
      sector,
      ...pin,
      created_at: now,
      accessed_at: now,
    };
    if (options.supersedes) metadata.supersedes = options.supersedes;
    // A raw session summary is marked for push only while summaries sync.
    Object.assign(metadata, pushMark(metadata));
    await addDocument(collection, id, content, metadata);
    if (options.supersedes) await archiveSuperseded(collection, options.supersedes, id);
    if (typed.task_ids?.length) await linkMemoryToTasks(id, typed.task_ids);
    recordImpact({
      kind: 'memory.created', collection, source: memorySource(options),
      chunks: 1, chars: content.length, salience, sector,
    });
    return { ids: [id], potential_conflicts, ...note };
  }

  // Multi-chunk: batch insert
  const baseId = `mem-${getConfig().USERNAME}-${now}-${Math.random().toString(36).slice(2, 8)}`;
  const docs = chunks.map((chunk) => {
    const chunkMeta: Record<string, any> = {
      ...(options.metadata ?? {}),
      ...typed,
      type: 'memory',
      username: getConfig().USERNAME,
      tags: options.tags ?? [],
      salience,
      sector,
      ...pin,
      created_at: now,
      accessed_at: now,
      chunk_index: chunk.index,
      chunk_total: chunk.total,
      parent_id: baseId,
    };
    if (options.supersedes) chunkMeta.supersedes = options.supersedes;
    Object.assign(chunkMeta, pushMark(chunkMeta));
    return {
      id: `${baseId}-${chunk.index}`,
      content: chunk.content,
      metadata: chunkMeta,
    };
  });

  await addDocumentsBatch(collection, docs);
  if (options.supersedes) await archiveSuperseded(collection, options.supersedes, baseId);
  if (typed.task_ids?.length) await linkMemoryToTasks(baseId, typed.task_ids);
  recordImpact({
    kind: 'memory.created', collection, source: memorySource(options),
    chunks: docs.length, chars: content.length, salience, sector,
  });
  return { ids: docs.map(d => d.id), potential_conflicts, ...note };
}
