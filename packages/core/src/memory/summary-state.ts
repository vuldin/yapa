/**
 * Where each session summary stands with its harvest (curation/harvest.ts).
 * A summary is decided as a whole: every chunk carries the same `harvest`
 * ('backlog' | 'pending' | 'done' | 'failed'), `harvest_attempts`,
 * `harvest_attempted_at`, `harvested_at`, `harvest_prompt_version` and
 * `harvested_ids`.
 *
 * `pending` and `failed` summaries were written since harvesting existed,
 * and the hook and the hourly job harvest them. A summary with no state (or
 * `backlog`) was written before: it waits for the user to review it with
 * `yapa memory harvest-summaries`, unless SUMMARY_HARVEST_BACKLOG is `auto`.
 *
 * Raw summaries never sync by default, so until a summary is harvested its
 * facts exist only here: retention, expiry, compaction, the janitor, the
 * trash sweep, purge and collection delete leave it alone, and
 * `memory_forget` needs `force`.
 *
 * @module @yapa/core/memory/summary-state
 */
import { getDocumentsByFilter, listCollections, patchDocuments, type DocumentResult } from '../store/index.js';
import { harvestIsMine, isSessionSummary, normalizeSummaries, pushMark } from './summaries.js';
import { isOwnAuthor } from '../sync/backend.js';
import { isReadOnlyDoc } from '../sync/syncable.js';
import { getConfig, type YapaConfig } from '../config.js';

export type HarvestState = 'backlog' | 'pending' | 'done' | 'failed';

const DAY = 86400;

export function harvestState(metadata: Record<string, any> | undefined | null): HarvestState {
  const h = metadata?.harvest;
  return h === 'done' || h === 'failed' || h === 'pending' ? h : 'backlog';
}

/** Whether the hook and the background job may harvest a summary in this state on their own. */
export function harvestsAutomatically(state: HarvestState, config: Pick<YapaConfig, 'SUMMARY_HARVEST_BACKLOG'> = getConfig()): boolean {
  return state === 'pending' || state === 'failed' || (state === 'backlog' && config.SUMMARY_HARVEST_BACKLOG === 'auto');
}

/**
 * A session summary of yours whose facts are not harvested yet: protected
 * from everything that would drop it. Whether this machine harvests it is
 * `harvestIsMine` (summaries.ts); one held for its own machine is still
 * protected here. A teammate's is theirs; a read-only one belongs to the
 * remote.
 */
export function awaitsHarvest(metadata: Record<string, any> | undefined | null, content?: string): boolean {
  if (!metadata || !isSessionSummary(metadata, content) || metadata.harvest === 'done') return false;
  return !isReadOnlyDoc(metadata) && isOwnAuthor(metadata);
}

/** Purged upstream (usually a leaked secret): kept here, but harvested only on explicit request. */
export const isPurgedUpstream = (metadata: Record<string, any>) => metadata.deleted_upstream_reason === 'purge';

export interface SummaryGroup {
  collection: string;
  /** The base id (parent_id for a chunked summary). */
  id: string;
  /** Every chunk, in order. */
  docs: DocumentResult[];
  /** Unix seconds. */
  created_at: number;
  state: HarvestState;
  attempts: number;
  /** Unix seconds of the last attempt. */
  attempted_at?: number;
  /** This machine harvests it (harvestIsMine); otherwise it is held for its own machine. */
  mine: boolean;
  /** Purged upstream: never harvested automatically. */
  purged: boolean;
}

/** Harvested by the hook, the job and a plain `harvest-summaries` here: this machine's, and not purged upstream. */
export const harvestableHere = (g: SummaryGroup) => g.mine && !g.purged;

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0);

/** Group `docs` (one collection's, through normalizeSummaries) into the summaries that await their harvest. */
export function groupAwaiting(collection: string, docs: DocumentResult[]): SummaryGroup[] {
  const groups = new Map<string, DocumentResult[]>();
  for (const d of docs) {
    if (!isSessionSummary(d.metadata, d.content)) continue;
    const key = String(d.metadata.parent_id ?? d.id);
    groups.set(key, [...(groups.get(key) ?? []), d]);
  }
  const out: SummaryGroup[] = [];
  for (const [id, chunks] of groups) {
    if (!chunks.some(c => awaitsHarvest(c.metadata, c.content))) continue;
    chunks.sort((a, b) => num(a.metadata.chunk_index) - num(b.metadata.chunk_index));
    const m = chunks[0].metadata;
    out.push({
      collection, id, docs: chunks,
      created_at: num(m.created_at),
      state: harvestState(m),
      attempts: num(m.harvest_attempts),
      ...(m.harvest_attempted_at != null ? { attempted_at: num(m.harvest_attempted_at) } : {}),
      mine: harvestIsMine(m),
      purged: chunks.some(c => isPurgedUpstream(c.metadata)),
    });
  }
  return out;
}

/** Summaries awaiting their harvest, oldest first. */
export async function summariesAwaitingHarvest(opts: { collection?: string; collections?: string[] } = {}): Promise<SummaryGroup[]> {
  const names = opts.collection ? [opts.collection] : opts.collections ?? (await listCollections().catch(() => [])).map(c => c.name);
  const out: SummaryGroup[] = [];
  for (const c of names) {
    const docs = await normalizeSummaries(c, await getDocumentsByFilter(c, { type: 'memory' }, 100_000).catch((): DocumentResult[] => []));
    out.push(...groupAwaiting(c, docs));
  }
  return out.sort((a, b) => a.created_at - b.created_at);
}

/** The ids in `docs` (through normalizeSummaries) that belong to a summary awaiting its harvest (all its chunks). */
export function awaitingIds(docs: DocumentResult[]): Set<string> {
  const bases = new Set(docs.filter(d => awaitsHarvest(d.metadata, d.content)).map(d => String(d.metadata.parent_id ?? d.id)));
  return new Set(docs.filter(d => bases.has(String(d.metadata.parent_id ?? d.id))).map(d => d.id));
}

export interface HarvestBacklog {
  /** Summaries the hook and the job harvest on their own, not harvested yet. */
  count: number;
  /** Unix seconds the oldest of those was written. */
  oldest?: number;
  /** Summaries from before harvesting, waiting for the user's review. */
  review?: number;
  /** Yours, but held for the machine that wrote them (kept here, not harvested here). */
  elsewhere?: number;
  /** Purged upstream, kept here, not harvested. */
  purged?: number;
}

export async function harvestBacklog(opts: { collection?: string } = {}): Promise<HarvestBacklog> {
  const groups = await summariesAwaitingHarvest(opts);
  const here = groups.filter(harvestableHere);
  const auto = here.filter(g => harvestsAutomatically(g.state));
  const review = here.length - auto.length;
  const purged = groups.filter(g => g.purged).length;
  // Archived (retention) copies held for their own machine no longer need a mention.
  const elsewhere = groups.filter(g => !g.mine && !g.purged && !g.docs.every(x => x.metadata.archived === true)).length;
  return {
    count: auto.length, ...(auto.length ? { oldest: auto[0].created_at } : {}),
    ...(review ? { review } : {}), ...(elsewhere ? { elsewhere } : {}), ...(purged ? { purged } : {}),
  };
}

/** The lines for summaries this machine keeps but doesn't harvest on its own (held for another machine, purged upstream). */
export function harvestKeptLines(b: HarvestBacklog): string[] {
  const out: string[] = [];
  if (b.elsewhere) out.push(`${b.elsewhere} session ${b.elsewhere === 1 ? 'summary' : 'summaries'} of yours held for the machine that wrote ${b.elsewhere === 1 ? 'it' : 'them'} (kept here; harvest here only with \`yapa memory harvest-summaries --ids ...\`)`);
  if (b.purged) out.push(`${b.purged} session ${b.purged === 1 ? 'summary' : 'summaries'} purged upstream, kept locally, not harvested (\`yapa memory harvest-summaries --ids ...\` harvests one on purpose)`);
  return out;
}

/** "N session summaries not yet harvested (oldest D days)", or undefined with none. */
export function harvestBacklogLine(b: HarvestBacklog, now: number = Math.floor(Date.now() / 1000)): string | undefined {
  if (!b.count) return undefined;
  const days = b.oldest ? Math.max(0, Math.floor((now - b.oldest) / DAY)) : 0;
  return `${b.count} session ${b.count === 1 ? 'summary' : 'summaries'} not yet harvested (oldest ${days} day${days === 1 ? '' : 's'})`;
}

/** "N session summaries from before 1.21 are waiting for review: ...", or undefined with none. */
export function harvestReviewLine(b: HarvestBacklog): string | undefined {
  if (!b.review) return undefined;
  return `${b.review} session ${b.review === 1 ? 'summary' : 'summaries'} from before 1.21 ${b.review === 1 ? 'is' : 'are'} waiting for review: run \`yapa memory harvest-summaries --save FILE\`, check the file, then \`--apply --from FILE\` (or \`--apply\` to keep everything it finds)`;
}

/** Set harvest fields on every chunk of a summary (undefined removes a field). */
export async function markHarvest(collection: string, docs: DocumentResult[], fields: Record<string, unknown>): Promise<void> {
  const patch = Object.fromEntries(Object.entries({ ...fields, ...pushMark(docs[0]?.metadata) }).map(([k, v]) => [k, v ?? null]));
  await patchDocuments(collection, docs.map(d => ({ id: d.id, patch })));
}
