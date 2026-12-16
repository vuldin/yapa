/**
 * Automatic memory compaction as a daily background job, shared by every
 * session on the machine: when a collection is over COMPACTION_THRESHOLD and
 * `suggestCompaction` finds a group, the aux model writes a rolling summary
 * and the members are archived behind it (recoverable with restore). Typed,
 * pinned and unharvested memories are excluded by the existing compaction
 * rules; only ordinary notes are folded.
 *
 * @module @yapa/core/curation/compaction-schedule
 */
import { getConfig } from '../config.js';
import { jobDue, jobFiles, readJobRecord, recordJob, refreshJobLock, tryAcquireJob, type JobRecord } from '../jobs.js';
import { listCollections } from '../store/index.js';
import { applyCompaction, collectionSize, suggestCompaction, type CompactionGroup } from '../memory/compact.js';
import { callCurationLLM, useSubscriptionModelIfNoKey, type HostLLMCaller } from './provider.js';

export const COMPACTION_JOB = 'compaction';
const STALE_LOCK_MS = 2 * 3600_000;

export const COMPACTION_SUMMARY_PROMPT = `You consolidate a group of similar long-term memories into one rolling summary. Preserve every durable fact, name, value, path, decision and caveat that appears in any member. Merge duplicates and drop only repetition. Do not invent, infer, or add advice. Return only the summary text, with no preamble, headings, or fences. Keep it under 400 words.`;

export interface CompactionRunResult {
  /** Collections over the size threshold that were examined. */
  collections: number;
  /** Groups suggested across those collections. */
  groups: number;
  /** Groups compacted this run. */
  compacted: number;
  /** Member memories archived behind the summaries. */
  archived: number;
  errors: Array<{ collection: string; error: string }>;
}

export interface CompactionRunOptions {
  /** Epoch ms. */
  now?: number;
  version?: string;
  /** Run even when not due (still under the lock). */
  force?: boolean;
  /** Override COMPACTION_AUTO_ENABLED (DSH passes its own setting). */
  enabled?: boolean;
  maxGroups?: number;
  call?: HostLLMCaller;
  /** Called with the summaries written, for a push. */
  onChange?: (result: CompactionRunResult, written: Array<{ collection: string; id: string }>) => void;
}

/** Without a record file (tests, no health file), remember the last run in-process. */
let lastRunInProcess: number | undefined;

export function readCompactionRecord(): JobRecord<CompactionRunResult> | undefined {
  return readJobRecord<CompactionRunResult>(COMPACTION_JOB);
}

/** Ask the aux model for one rolling summary of a suggested group. */
export async function summarizeCompactionGroup(group: CompactionGroup, call: HostLLMCaller = callCurationLLM): Promise<string> {
  const memberTexts = [group.seed_content, ...group.similar_content]
    .map((t, i) => `[${i + 1}] ${t}`)
    .join('\n\n');
  const raw = await call({
    messages: [
      { role: 'system', content: COMPACTION_SUMMARY_PROMPT },
      {
        role: 'user',
        content: `Shared tags: ${group.shared_tags.join(', ') || '(none)'}\n\n${memberTexts}`,
      },
    ],
    temperature: 0,
    max_tokens: 800,
    purpose: 'compaction',
  });
  const summary = raw.replace(/```(?:text|markdown)?/gi, '').replace(/```/g, '').trim();
  if (summary.length < 20) throw new Error('compaction summary was empty');
  return summary.length > 4000 ? `${summary.slice(0, 3997)}…` : summary;
}

/** Run automatic compaction if it's due. Returns what it did, or undefined when it didn't run. */
export async function runCompactionIfDue(opts: CompactionRunOptions = {}): Promise<CompactionRunResult | undefined> {
  const config = getConfig();
  if (!(opts.enabled ?? config.COMPACTION_AUTO_ENABLED)) return undefined;
  const now = opts.now ?? Date.now();
  if (!opts.force) {
    if (!jobDue(COMPACTION_JOB, config.COMPACTION_AUTO_INTERVAL_MS, now)) return undefined;
    if (!jobFiles(COMPACTION_JOB) && lastRunInProcess !== undefined && now - lastRunInProcess < config.COMPACTION_AUTO_INTERVAL_MS) return undefined;
  }
  const release = tryAcquireJob(COMPACTION_JOB, STALE_LOCK_MS, { now, version: opts.version });
  if (!release) return undefined;
  try {
    // Another session may have finished a run between the check and the lock.
    if (!opts.force && !jobDue(COMPACTION_JOB, config.COMPACTION_AUTO_INTERVAL_MS, now)) return undefined;

    const maxGroups = opts.maxGroups ?? config.COMPACTION_AUTO_MAX_GROUPS;
    const result: CompactionRunResult = { collections: 0, groups: 0, compacted: 0, archived: 0, errors: [] };
    const written: Array<{ collection: string; id: string }> = [];
    if (!opts.call) useSubscriptionModelIfNoKey();
    const call = opts.call ?? callCurationLLM;

    const collections = await listCollections().catch(() => []);
    for (const c of collections) {
      refreshJobLock(COMPACTION_JOB);
      try {
        if (await collectionSize(c.name) < config.COMPACTION_THRESHOLD) continue;
        result.collections++;
        let groups = await suggestCompaction(c.name);
        if (!groups.length) continue;
        result.groups += groups.length;
        groups = groups.slice(0, maxGroups);
        for (const group of groups) {
          refreshJobLock(COMPACTION_JOB);
          try {
            const summary = await summarizeCompactionGroup(group, call);
            const applied = await applyCompaction({
              collection: c.name,
              member_ids: group.member_ids,
              summary,
              tags: group.shared_tags,
            });
            result.compacted++;
            result.archived += applied.archived_ids.length;
            written.push({ collection: c.name, id: applied.summary_id });
          } catch (e) {
            result.errors.push({ collection: c.name, error: String(e) });
          }
        }
      } catch (e) {
        result.errors.push({ collection: c.name, error: String(e) });
      }
    }

    recordJob(COMPACTION_JOB, {
      startedAt: now,
      ...(opts.now !== undefined ? { finishedAt: opts.now } : {}),
      version: opts.version,
      result,
    });
    lastRunInProcess = now;
    if (result.compacted > 0) opts.onChange?.(result, written);
    return result;
  } finally {
    release();
  }
}
