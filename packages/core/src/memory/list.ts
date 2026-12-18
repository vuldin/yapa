import { getDocumentsByFilter, listCollections, type DocumentResult } from '../store/index.js';
import { assertSessionMayRead, sessionReadable } from './session-fence.js';

export interface ListOptions {
  collection?: string;
  tags?: string[];
  sector?: 'semantic' | 'episodic';
  /** Typed memories only: kind, status, owner (memory/kinds.ts). */
  kind?: string;
  status?: string;
  owner?: string;
  limit?: number;
  include_archived?: boolean;
  /** The asking session's scope: a remote-linked one never reads local-only collections (session-fence.ts). */
  within?: string;
}

export interface ListResult extends DocumentResult {
  collection: string;
}

/**
 * List memories with optional metadata filters.
 * If no collection specified, lists from all collections.
 *
 * Archived memories are excluded unless `include_archived` is set.
 */
export async function listMemories(options: ListOptions = {}): Promise<ListResult[]> {
  const limit = options.limit ?? 50;
  const filter: Record<string, any> = { type: 'memory' };
  if (options.sector) filter.sector = options.sector;
  if (options.kind) filter.kind = options.kind;
  if (options.status) filter.status = options.status;
  if (options.owner) filter.owner = options.owner;
  // Tags are matched here, after the fetch: read enough to find matches past the first `limit` docs.
  const fetchLimit = options.tags?.length ? Math.max(limit, 5000) : limit;

  assertSessionMayRead(options.within, options.collection);
  const collectionNames = options.collection
    ? [options.collection]
    : sessionReadable(options.within, (await listCollections()).map(c => c.name));

  const allResults: ListResult[] = [];

  for (const name of collectionNames) {
    try {
      const docs = await getDocumentsByFilter(name, filter, fetchLimit);
      for (const doc of docs) {
        allResults.push({ ...doc, collection: name });
      }
    } catch {
      continue;
    }
  }

  // Client-side tag filter
  let filtered = allResults;
  if (options.tags?.length) {
    filtered = filtered.filter(r => {
      const docTags: string[] = Array.isArray(r.metadata.tags)
        ? r.metadata.tags
        : (r.metadata.tags ?? '').split(',').filter(Boolean);
      return options.tags!.some(t => docTags.includes(t));
    });
  }

  const includeArchived = options.include_archived ?? false;
  filtered = filtered.filter(r => includeArchived || r.metadata.archived !== true);

  // Sort by salience descending (same as before)
  return filtered
    .sort((a, b) => (b.metadata.salience ?? 0) - (a.metadata.salience ?? 0))
    .slice(0, limit);
}
