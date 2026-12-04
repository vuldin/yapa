/**
 * The summary harvest as an hourly background job, shared by every session
 * on the machine (a record and a lock, like the janitor): it retries the
 * session summaries still awaiting their harvest, oldest first, at most
 * SUMMARY_HARVEST_MAX_PER_RUN a run. Summaries from before harvesting
 * (`backlog`) wait for the user's review unless SUMMARY_HARVEST_BACKLOG is
 * `auto`. A summary that failed waits longer after
 * each attempt (1 h, 2 h, 4 h, ... up to a day); one the post-compact hook
 * just stored is left to the hook for HOOK_GRACE_SECONDS.
 *
 * @module @yapa/core/curation/harvest-schedule
 */
import { getConfig } from '../config.js';
import { jobDue, jobFiles, readJobRecord, recordJob, refreshJobLock, tryAcquireJob, type JobRecord } from '../jobs.js';
import { harvestableHere, harvestsAutomatically, summariesAwaitingHarvest, type SummaryGroup } from '../memory/summary-state.js';
import { harvestSummary } from './harvest.js';
import { HOOK_CHILD_ENV, useSubscriptionModelIfNoKey, type HostLLMCaller } from './provider.js';

export const SUMMARY_HARVEST_JOB = 'summary-harvest';
export const SUMMARY_HARVEST_INTERVAL_MS = 3600_000;
export const HOOK_GRACE_SECONDS = 15 * 60;
/** How long a host harvests the summary it just stored before leaving it to the job (well inside the grace). */
export const SUMMARY_HARVEST_BUDGET_MS = 240_000;
const STALE_LOCK_MS = 2 * 3600_000;
const MAX_BACKOFF_SECONDS = 86400;

export interface SummaryHarvestRunResult {
  attempted: number;
  harvested: number;
  failed: number;
  /** Memories written across the run. */
  stored: number;
  /** Summaries the job harvests still awaiting their harvest after the run (backlog waiting for review not counted). */
  remaining: number;
  errors: Array<{ collection: string; id: string; error: string }>;
}

export interface SummaryHarvestRunOptions {
  /** Epoch ms. */
  now?: number;
  version?: string;
  /** Run even when not due, and ignore the backoff (still under the lock). */
  force?: boolean;
  /** Override SUMMARY_HARVEST_ENABLED. */
  enabled?: boolean;
  maxPerRun?: number;
  call?: HostLLMCaller;
  /** Called with what a run wrote, for a push. */
  onChange?: (written: Array<{ collection: string; id: string }>) => void;
}

/** Whether a summary awaiting its harvest is due for another try at `now` (Unix seconds). */
export function harvestRetryDue(g: SummaryGroup, now: number): boolean {
  if (!g.attempts && g.attempted_at === undefined) return now - g.created_at >= HOOK_GRACE_SECONDS;
  const wait = Math.min(3600 * 2 ** Math.max(0, g.attempts - 1), MAX_BACKOFF_SECONDS);
  return now - (g.attempted_at ?? 0) >= wait;
}

let lastRunInProcess: number | undefined;

export function readSummaryHarvestRecord(): JobRecord<SummaryHarvestRunResult> | undefined {
  return readJobRecord<SummaryHarvestRunResult>(SUMMARY_HARVEST_JOB);
}

/** Run the harvest job if it's due. Returns what it did, or undefined when it didn't run. */
export async function runSummaryHarvestIfDue(opts: SummaryHarvestRunOptions = {}): Promise<SummaryHarvestRunResult | undefined> {
  // An aux `claude -p` started by a hook must never start more of them.
  if (process.env[HOOK_CHILD_ENV] === '1') return undefined;
  const config = getConfig();
  if (!(opts.enabled ?? config.SUMMARY_HARVEST_ENABLED)) return undefined;
  const now = opts.now ?? Date.now();
  if (!opts.force) {
    if (!jobDue(SUMMARY_HARVEST_JOB, SUMMARY_HARVEST_INTERVAL_MS, now)) return undefined;
    if (!jobFiles(SUMMARY_HARVEST_JOB) && lastRunInProcess !== undefined && now - lastRunInProcess < SUMMARY_HARVEST_INTERVAL_MS) return undefined;
  }
  const release = tryAcquireJob(SUMMARY_HARVEST_JOB, STALE_LOCK_MS, { now, version: opts.version });
  if (!release) return undefined;
  try {
    if (!opts.force && !jobDue(SUMMARY_HARVEST_JOB, SUMMARY_HARVEST_INTERVAL_MS, now)) return undefined;
    const nowS = Math.floor(now / 1000);
    const awaiting = (await summariesAwaitingHarvest()).filter(g => harvestableHere(g) && harvestsAutomatically(g.state, config));
    const due = awaiting.filter(g => opts.force || harvestRetryDue(g, nowS)).slice(0, opts.maxPerRun ?? config.SUMMARY_HARVEST_MAX_PER_RUN);
    const result: SummaryHarvestRunResult = { attempted: due.length, harvested: 0, failed: 0, stored: 0, remaining: awaiting.length, errors: [] };
    const written: Array<{ collection: string; id: string }> = [];
    if (due.length && !opts.call) useSubscriptionModelIfNoKey();
    for (const g of due) {
      refreshJobLock(SUMMARY_HARVEST_JOB);
      try {
        const r = await harvestSummary(g.collection, g.id, { now: nowS, ...(opts.call ? { call: opts.call } : {}) });
        result.stored += r.stored;
        written.push(...r.written);
        if (r.state === 'done') {
          result.harvested++;
          result.remaining--;
        } else {
          result.failed++;
          result.errors.push({ collection: g.collection, id: g.id, error: r.error ?? 'not harvested' });
        }
      } catch (e) {
        result.failed++;
        result.errors.push({ collection: g.collection, id: g.id, error: e instanceof Error ? e.message : String(e) });
      }
    }
    recordJob(SUMMARY_HARVEST_JOB, { startedAt: now, ...(opts.now !== undefined ? { finishedAt: now } : {}), version: opts.version, result });
    lastRunInProcess = now;
    if (written.length) opts.onChange?.(written);
    return result;
  } finally {
    release();
  }
}
