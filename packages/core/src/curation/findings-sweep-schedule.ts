/**
 * The findings sweep as a daily background job, shared by every session on the
 * machine: one run per FINDINGS_SWEEP_INTERVAL_MS, under a lock, with a record
 * of what it did. It is deliberately conservative — `sweepFindings` only
 * closes findings the curation model calls progress notes or superseded, and
 * `keep` is left alone. The manual tools remain for review.
 *
 * @module @yapa/core/curation/findings-sweep-schedule
 */
import { getConfig } from '../config.js';
import { jobDue, jobFiles, readJobRecord, recordJob, refreshJobLock, tryAcquireJob, type JobRecord } from '../jobs.js';
import { listCollections } from '../store/index.js';
import { staleFindings, sweepFindings } from '../memory/sweep.js';
import { useSubscriptionModelIfNoKey, type HostLLMCaller } from './provider.js';

export const FINDINGS_SWEEP_JOB = 'findings-sweep';
const STALE_LOCK_MS = 2 * 3600_000;

export interface FindingsSweepRunResult {
  /** Collections that had findings old enough to judge. */
  collections: number;
  /** Findings judged. */
  considered: number;
  /** Findings closed (resolved as no-action). */
  closed: number;
  /** Findings the model kept open. */
  kept: number;
  errors: Array<{ collection: string; error: string }>;
}

export interface FindingsSweepRunOptions {
  /** Epoch ms. */
  now?: number;
  version?: string;
  /** Run even when not due (still under the lock). */
  force?: boolean;
  /** Override FINDINGS_SWEEP_ENABLED (DSH passes its own setting). */
  enabled?: boolean;
  maxFindings?: number;
  minAgeDays?: number;
  call?: HostLLMCaller;
  /** Called after a run that closed something. */
  onChange?: (result: FindingsSweepRunResult) => void;
}

/** Without a record file (tests, no health file), remember the last run in-process. */
let lastRunInProcess: number | undefined;

export function readFindingsSweepRecord(): JobRecord<FindingsSweepRunResult> | undefined {
  return readJobRecord<FindingsSweepRunResult>(FINDINGS_SWEEP_JOB);
}

/** Run the findings sweep if it's due. Returns what it did, or undefined when it didn't run. */
export async function runFindingsSweepIfDue(opts: FindingsSweepRunOptions = {}): Promise<FindingsSweepRunResult | undefined> {
  const config = getConfig();
  if (!(opts.enabled ?? config.FINDINGS_SWEEP_ENABLED)) return undefined;
  const now = opts.now ?? Date.now();
  if (!opts.force) {
    if (!jobDue(FINDINGS_SWEEP_JOB, config.FINDINGS_SWEEP_INTERVAL_MS, now)) return undefined;
    if (!jobFiles(FINDINGS_SWEEP_JOB) && lastRunInProcess !== undefined && now - lastRunInProcess < config.FINDINGS_SWEEP_INTERVAL_MS) return undefined;
  }
  const release = tryAcquireJob(FINDINGS_SWEEP_JOB, STALE_LOCK_MS, { now, version: opts.version });
  if (!release) return undefined;
  try {
    // Another session may have finished a run between the check and the lock.
    if (!opts.force && !jobDue(FINDINGS_SWEEP_JOB, config.FINDINGS_SWEEP_INTERVAL_MS, now)) return undefined;

    const minAgeDays = opts.minAgeDays ?? config.FINDINGS_SWEEP_MIN_AGE_DAYS;
    const maxFindings = opts.maxFindings ?? config.FINDINGS_SWEEP_MAX_FINDINGS;
    const result: FindingsSweepRunResult = { collections: 0, considered: 0, closed: 0, kept: 0, errors: [] };

    if (!opts.call) useSubscriptionModelIfNoKey();
    const collections = await listCollections().catch(() => []);
    for (const c of collections) {
      refreshJobLock(FINDINGS_SWEEP_JOB);
      try {
        const stale = await staleFindings(c.name, { minAgeDays, allOwners: false });
        if (!stale.length) continue;
        result.collections++;
        const r = await sweepFindings(
          { collection: c.name, apply: true, limit: maxFindings, minAgeDays, allOwners: false },
          opts.call ? { call: opts.call } : {},
        );
        result.considered += r.considered;
        for (const item of r.items) {
          if (item.applied) result.closed++;
          else if (item.verdict === 'keep') result.kept++;
          if (item.error) result.errors.push({ collection: c.name, error: `${item.id}: ${item.error}` });
        }
      } catch (e) {
        result.errors.push({ collection: c.name, error: String(e) });
      }
    }

    recordJob(FINDINGS_SWEEP_JOB, {
      startedAt: now,
      ...(opts.now !== undefined ? { finishedAt: opts.now } : {}),
      version: opts.version,
      result,
    });
    lastRunInProcess = now;
    if (result.closed > 0) opts.onChange?.(result);
    return result;
  } finally {
    release();
  }
}
