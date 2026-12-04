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
 * Whose harvest a summary is: `harvest_device`, a local-only marker (never
 * pushed, kept across pulls) naming the machine that wrote it. Summaries
 * from before it existed fall back to the author and `origin_device`.
 *
 * @module @yapa/core/memory/summaries
 */
import { getConfig } from '../config.js';
import { metadataList } from '../metadata-adapter.js';
import { getDocumentsByFilter, getDocumentsByIds, listCollections, patchDocuments, type DocumentResult } from '../store/index.js';
import { isOwnAuthor } from '../sync/backend.js';
import { getDeviceId } from '../sync/device.js';
import { isReadOnlyDoc } from '../sync/syncable.js';

export const SUMMARY_HEADER = '# Conversation compaction summary';

/** Local-only: the machine whose harvest a summary is. Stripped from every push. */
export const HARVEST_DEVICE_KEY = 'harvest_device';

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

/** Whether this machine harvests the summary: it wrote it, as you. */
export function harvestIsMine(metadata: Record<string, any>): boolean {
  if (isReadOnlyDoc(metadata)) return false;
  if (metadata[HARVEST_DEVICE_KEY]) return metadata[HARVEST_DEVICE_KEY] === getDeviceId();
  return isOwnAuthor(metadata) && (!metadata.origin_device || metadata.origin_device === getDeviceId());
}

/**
 * The flag a write sets to mark a doc for push: none on a raw session summary
 * while summaries don't sync, so it never sits dirty (pull would then refuse
 * the remote's updates and deletes of it as "will be pushed again").
 */
export function pushMark(metadata: Record<string, any> | undefined | null): { is_synced?: false } {
  return isSessionSummary(metadata) && !getConfig().SYNC_SESSION_SUMMARIES ? {} : { is_synced: false };
}

/** Harvest state a pull must not overwrite on a local summary (never pushed, or only this machine changes it). */
export function localHarvestState(metadata: Record<string, any> | undefined | null): Record<string, unknown> {
  if (!isSessionSummary(metadata)) return {};
  return Object.fromEntries(Object.entries(metadata!).filter(([k]) => k === HARVEST_DEVICE_KEY || k.startsWith('harvest_') || k === 'harvest' || k.startsWith('harvested_')));
}

/** A doc that may be a legacy summary's chunk: tagged `compaction`, no source. */
const maybeLegacy = (d: DocumentResult) => d.metadata.source !== 'compaction' && metadataList(d.metadata.tags).includes('compaction');

/**
 * Stamp `source: 'compaction'` on the legacy summaries among `docs` (one
 * collection's), looking up a chunked summary's first chunk when `docs`
 * lacks it; `harvest: 'backlog'` on summaries with no harvest state; and
 * `harvest_device` on ones this machine harvests. Returns `docs` with the
 * stamps applied. Local bookkeeping: the docs' sync state is left as it is.
 * Best effort: a failed write still returns the stamped copies.
 */
export async function normalizeSummaries<T extends DocumentResult>(collection: string, docs: T[]): Promise<T[]> {
  const sourced = await stampLegacySource(collection, docs);
  const patches = new Map<string, Record<string, unknown>>();
  for (const d of sourced) {
    if (d.metadata.source !== 'compaction') continue;
    const patch: Record<string, unknown> = {};
    if (d.metadata.harvest == null) patch.harvest = 'backlog';
    if (!d.metadata[HARVEST_DEVICE_KEY] && d.metadata.harvest !== 'done' && harvestIsMine(d.metadata)) patch[HARVEST_DEVICE_KEY] = getDeviceId();
    if (Object.keys(patch).length) patches.set(d.id, patch);
  }
  if (!patches.size) return sourced;
  await patchDocuments(collection, [...patches].map(([id, patch]) => ({ id, patch }))).catch(() => undefined);
  return sourced.map(d => (patches.has(d.id) ? { ...d, metadata: { ...d.metadata, ...patches.get(d.id) } } : d));
}

async function stampLegacySource<T extends DocumentResult>(collection: string, docs: T[]): Promise<T[]> {
  const candidates = docs.filter(maybeLegacy);
  if (!candidates.length) return docs;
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
      const first = docs.find(x => x.metadata.parent_id === base && Number(x.metadata.chunk_index ?? 0) === 0)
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

/**
 * `docs` (any collections: each carries `collection`, or `fallback` names it)
 * without session summaries, legacy chunks recognized through their first
 * chunk. For recall and dedupe neighbours, before the background
 * normalization has stamped every legacy summary.
 */
export async function withoutSessionSummaries<T extends DocumentResult & { collection?: string }>(docs: T[], fallback?: string): Promise<T[]> {
  const byCollection = new Map<string, T[]>();
  for (const d of docs) {
    const c = d.collection ?? fallback;
    if (c && maybeLegacy(d) && d.metadata.parent_id != null) byCollection.set(c, [...(byCollection.get(c) ?? []), d]);
  }
  const stamped = new Map<T, T>();
  for (const [c, group] of byCollection) {
    const out = await stampLegacySource(c, group);
    group.forEach((d, i) => stamped.set(d, out[i]));
  }
  return docs.filter(d => !isSessionSummary((stamped.get(d) ?? d).metadata, d.content));
}

/** Normalize every summary in the store (MCP server start, in the background). Returns the summaries seen. */
export async function normalizeAllSummaries(): Promise<number> {
  let n = 0;
  for (const c of (await listCollections().catch(() => [])).map(x => x.name)) {
    const docs = await getDocumentsByFilter(c, { type: 'memory' }, 100_000).catch((): DocumentResult[] => []);
    n += (await normalizeSummaries(c, docs)).filter(d => d.metadata.source === 'compaction').length;
  }
  return n;
}
