/**
 * What a session summary (a stored context-compaction summary) is: one rule
 * for every caller (push, harvest, retention, expiry, the janitor, the trash,
 * repush, recall, counts).
 *
 * Current ones carry `source: 'compaction'`. Older ones may have only the
 * tags (`compaction` + `journal`) and content starting with
 * SUMMARY_HEADER. The tag alone proves nothing: notes about log or storage
 * compaction carry it too, so without the source the first chunk's content
 * decides. `normalizeSummaries` stamps `source` on every chunk of such a
 * legacy summary, so later checks need only the metadata, and stamps
 * `harvest: 'backlog'` on a summary with no harvest state: one written before
 * harvesting existed, which waits for the user's review
 * (memory/summary-state.ts).
 *
 * @module @yapa/core/memory/summaries
 */
import { metadataList } from '../metadata-adapter.js';
import { getDocumentsByIds, patchDocuments, type DocumentResult } from '../store/index.js';

export const SUMMARY_HEADER = '# Conversation compaction summary';

/**
 * Whether a document is (part of) a session summary. `content` is the
 * document's own content; it decides for a legacy summary's first chunk or
 * unchunked doc. A legacy summary's later chunks need `normalizeSummaries`.
 */
export function isSessionSummary(metadata: Record<string, any> | undefined | null, content?: string): boolean {
  if (!metadata) return false;
  if (metadata.source === 'compaction') return true;
  if (content === undefined || Number(metadata.chunk_index ?? 0) !== 0) return false;
  return metadataList(metadata.tags).includes('compaction') && content.startsWith(SUMMARY_HEADER);
}

/** A doc that may be a legacy summary's chunk: tagged `compaction`, no source. */
const maybeLegacy = (d: DocumentResult) => d.metadata.source !== 'compaction' && metadataList(d.metadata.tags).includes('compaction');

/**
 * Stamp `source: 'compaction'` on the legacy summaries among `docs` (one
 * collection's), looking up a chunked summary's first chunk when `docs`
 * lacks it, and `harvest: 'backlog'` on summaries with no harvest state;
 * return `docs` with the stamps applied. Local bookkeeping:
 * the docs' sync state is left as it is. Best effort: a failed write still
 * returns the stamped copies.
 */
export async function normalizeSummaries(collection: string, docs: DocumentResult[]): Promise<DocumentResult[]> {
  const sourced = await stampLegacySource(collection, docs);
  const unmarked = new Set(sourced.filter(d => d.metadata.source === 'compaction' && d.metadata.harvest == null).map(d => d.id));
  if (!unmarked.size) return sourced;
  await patchDocuments(collection, [...unmarked].map(id => ({ id, patch: { harvest: 'backlog' } }))).catch(() => undefined);
  return sourced.map(d => (unmarked.has(d.id) ? { ...d, metadata: { ...d.metadata, harvest: 'backlog' } } : d));
}

async function stampLegacySource(collection: string, docs: DocumentResult[]): Promise<DocumentResult[]> {
  const candidates = docs.filter(maybeLegacy);
  if (!candidates.length) return docs;
  const byId = new Map(docs.map(d => [d.id, d]));
  const firstOf = new Map<string, DocumentResult | undefined>();
  const legacy = new Set<string>();
  for (const d of candidates) {
    const base = d.metadata.parent_id;
    if (base == null) {
      if (isSessionSummary(d.metadata, d.content)) legacy.add(d.id);
      continue;
    }
    const key = String(base);
    if (!firstOf.has(key)) {
      const first = [...byId.values()].find(x => x.metadata.parent_id === base && Number(x.metadata.chunk_index ?? 0) === 0)
        ?? (await getDocumentsByIds(collection, [`${key}-0`]).catch(() => []))[0];
      firstOf.set(key, first);
    }
    const first = firstOf.get(key);
    if (first && isSessionSummary(first.metadata, first.content)) legacy.add(d.id);
  }
  if (!legacy.size) return docs;
  await patchDocuments(collection, [...legacy].map(id => ({ id, patch: { source: 'compaction' } }))).catch(() => undefined);
  return docs.map(d => (legacy.has(d.id) ? { ...d, metadata: { ...d.metadata, source: 'compaction' } } : d));
}
