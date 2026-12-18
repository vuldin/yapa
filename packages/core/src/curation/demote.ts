/**
 * Automatic demotion (YAPA-MEMORY-1/2, vuldin-770): find memories that newer
 * memories have made outdated, and mark them outdated (memory/outdated.ts),
 * so recall stops presenting them as current. Typed memories (findings,
 * decisions, limitations, questions) are covered too: on 2026-12-17, 66 of
 * the 76 outdated project-yapa memories found by hand were typed, and the
 * janitor's duplicate pairing never looks at them.
 *
 * For memories created or changed since the last run, the sweep retrieves
 * their OLDER neighbours at a wider distance than duplicate pairing (default
 * 0.45: "X was fixed" and "X is broken" are further apart than restatements)
 * and asks, once per older memory with all its newer neighbours, whether one
 * of them makes it outdated. Only "outdated" demotes; "partly" or "current"
 * keeps it, as does any error (conservative: a lingering stale memory is
 * cheaper than demoting a true one, and demotion is reversible anyway).
 *
 * Only your own memories are demoted (a demotion syncs), and never pinned,
 * read-only, project-published or session-summary memories.
 *
 * @module @yapa/core/curation/demote
 */
import { isOwnAuthor } from '../sync/backend.js';
import { isPinned } from '../memory/curatable.js';
import { isSessionSummary } from '../memory/summaries.js';
import { isReadOnlyDoc } from '../sync/syncable.js';
import { isOutdated } from '../memory/outdated.js';
import { updateMemory } from '../memory/update.js';
import { getDocumentsByFilter, listCollections, queryDocuments } from '../store/index.js';
import { listTasks } from '../tasks/list.js';
import { taskIdsInText } from '../tasks/duplicates.js';
import { callCurationLLM, type HostLLMCaller } from './provider.js';

export const DEMOTION_PROMPT_VERSION = 'v1';
/** Who demotion records as having demoted a memory. */
export const DEMOTED_BY = 'yapa:demotion-sweep';

export const DEMOTION_SYSTEM_PROMPT = `You review a long-term project memory store. You are given one OLDER memory and NEWER memories that are semantically close to it. Decide whether the newer memories make the older one OUTDATED.

VERDICTS (choose exactly one):
- "outdated": the older memory's main claim is no longer true because a newer memory says so: the problem it reports was fixed or disproved, the feature or behaviour it describes was removed, renamed or replaced, the decision it records was reversed or superseded, or the value it states changed.
- "partly": a newer memory changes part of it, but its core still holds.
- "current": nothing newer contradicts it (newer memories that add detail, restate it, or are about something else do not).

RULES
- BE CONSERVATIVE. Choose "outdated" only when a newer memory clearly states the change. When unsure, choose "partly" or "current".
- A newer memory that is itself only a plan, a proposal or a question does not make an older fact outdated.
- An older finding that reported a problem is outdated when a newer memory says that problem was fixed or never existed.
- A newer item may be a TASK. A task completed as done means the work it describes was carried out (its evidence says how); an older memory that reported the problem that task fixed, or described the state it changed, is outdated by it. A cancelled, duplicate or superseded task changes nothing by itself.
- Judge the older memory only; never the newer ones.

OUTPUT FORMAT
Return valid JSON only, no commentary, no markdown fences:
{
  "verdict": "outdated" | "partly" | "current",
  "newer_id": "<id of the newer memory that makes it outdated; required for outdated>",
  "reason": "<one short sentence: what changed, as it should be shown next to the outdated memory>"
}`;

export interface DemotionDoc {
  id: string;
  content: string;
  metadata: Record<string, any>;
  distance?: number;
}

export interface DemotionCandidate {
  collection: string;
  older: DemotionDoc;
  newer: DemotionDoc[];
}

export interface DemotionVerdict {
  verdict: 'outdated' | 'partly' | 'current';
  newerId?: string;
  reason: string;
}

export interface DemotionStats {
  collectionsScanned: number;
  considered: number;
  demoted: number;
  kept: number;
  errors: number;
  /** Ids demoted this run. */
  demotedIds: string[];
  /** Keys (older|newer...) judged current or partly this run, so they are not judged again. */
  keptKeys: string[];
}

export interface DemotionOptions {
  /** Hard cap on model calls this run (default 20). */
  maxJudgements?: number;
  /** Neighbour distance ceiling (default 0.45). */
  distance?: number;
  /** Restrict to one collection. */
  collection?: string;
  /** Unix seconds: only memories created or changed after this look for older neighbours. */
  since?: number;
  /** Newer memories per collection that look for neighbours, newest first (default 300). */
  maxScan?: number;
  /** Keys judged before (candidateKey). */
  skipKeys?: ReadonlySet<string>;
  /** Only these older memories are judged (an evaluation over a known set). */
  onlyOlder?: ReadonlySet<string>;
  call?: HostLLMCaller;
}

const changedAt = (m: Record<string, any>) => Math.max(Number(m.created_at) || 0, Number(m.updated_at) || 0);
const createdAt = (m: Record<string, any>) => Number(m.created_at) || 0;

/** A memory the sweep may compare against: current, whole, not a summary. */
function comparable(d: { metadata: Record<string, any>; content: string }): boolean {
  const m = d.metadata;
  return m?.type === 'memory' && m.archived !== true && m.parent_id == null
    && !isSessionSummary(m, d.content) && !isOutdated(m, d.content);
}

/** A memory the sweep may demote: comparable, yours, and not kept by a person or a project. */
export function demotable(d: { metadata: Record<string, any>; content: string }): boolean {
  const m = d.metadata;
  return comparable(d) && isOwnAuthor(m) && !isPinned(m) && !isReadOnlyDoc(m) && !m.external_ref;
}

/** The key under which a judgement of `older` against these newer memories is remembered. */
export function candidateKey(c: Pick<DemotionCandidate, 'older' | 'newer'>): string {
  return [c.older.id, ...c.newer.map(n => n.id).sort()].join('|');
}

/** A completed task as a newer item: what it did and its evidence. */
function taskItem(t: { id: string; title: string; metadata: Record<string, any> }): DemotionDoc {
  const m = t.metadata;
  const resolution = String(m.resolution ?? 'done');
  const body = [
    `Task ${t.id} (${resolution}): ${t.title}`,
    m.evidence ? `Evidence: ${String(m.evidence).slice(0, 800)}` : '',
    m.close_reason ? `Close reason: ${String(m.close_reason).slice(0, 300)}` : '',
  ].filter(Boolean).join('\n');
  return { id: t.id, content: body, metadata: { kind: 'task', status: resolution, created_at: Number(m.closed_at ?? m.completed_at ?? m.updated_at) || 0 } };
}

/**
 * Older memories that newer knowledge may have made outdated, each with the
 * newer items that bear on it, in one collection. Two signals:
 * - semantic: memories created or changed since `since` look for older
 *   neighbours, and each older memory found then gathers its own closest
 *   newer neighbours (nearest-neighbour search is not symmetric);
 * - task completion: a memory that names a task (e.g. vuldin-745) completed
 *   as done after the memory was recorded, and since `since`, gets that task
 *   and its evidence as a newer item. Most outdated findings point at the
 *   task that fixed them, while the memory recording the fix is often far
 *   away in embedding space.
 */
export async function findDemotionCandidates(collection: string, options: Pick<DemotionOptions, 'since' | 'maxScan' | 'distance' | 'skipKeys' | 'onlyOlder'> = {}): Promise<DemotionCandidate[]> {
  const distance = options.distance ?? 0.45;
  const docs = (await getDocumentsByFilter(collection, { type: 'memory' }, 10000)).filter(comparable);
  const byId = new Map(docs.map(d => [d.id, d]));
  const recent = docs
    .filter(d => options.since === undefined || changedAt(d.metadata) > options.since)
    .sort((a, b) => changedAt(b.metadata) - changedAt(a.metadata))
    .slice(0, options.maxScan ?? 300);
  const byOlder = new Map<string, DemotionCandidate>();
  const add = (older: DemotionDoc, newer: DemotionDoc) => {
    if (older.id === newer.id || createdAt(older.metadata) >= createdAt(newer.metadata)) return;
    if (!demotable(older) || (options.onlyOlder && !options.onlyOlder.has(older.id))) return;
    const c: DemotionCandidate = byOlder.get(older.id) ?? { collection, older, newer: [] };
    if (!c.newer.some(x => x.id === newer.id)) c.newer.push(newer);
    byOlder.set(older.id, c);
  };
  for (const newer of recent) {
    const near = await queryDocuments(collection, newer.content, 8, { type: 'memory' }).catch(() => []);
    for (const n of near) {
      if (n.distance >= distance) continue;
      add({ id: n.id, content: n.content, metadata: n.metadata ?? {} }, { id: newer.id, content: newer.content, metadata: newer.metadata, distance: n.distance });
    }
  }
  // From each older memory's side: its own closest newer neighbours.
  for (const c of [...byOlder.values()]) {
    const near = await queryDocuments(collection, c.older.content, 12, { type: 'memory' }).catch(() => []);
    for (const n of near) {
      const doc = byId.get(n.id);
      if (doc && n.distance < distance) add(c.older, { id: n.id, content: n.content, metadata: n.metadata ?? {}, distance: n.distance });
    }
  }
  // Tasks completed as done since the last run, named by older memories.
  const done = (await listTasks({ collection, includeComplete: true, includeUpcoming: true }).catch(() => []))
    .filter(t => t.metadata.status === 'complete' && String(t.metadata.resolution ?? 'done') === 'done')
    .filter(t => options.since === undefined || Number(t.metadata.closed_at ?? t.metadata.completed_at ?? 0) > options.since);
  if (done.length) {
    const doneById = new Map(done.map(t => [t.id, t]));
    for (const d of docs) {
      for (const id of taskIdsInText(d.content)) {
        const t = doneById.get(id);
        if (t) add({ id: d.id, content: d.content, metadata: d.metadata }, { ...taskItem(t), distance: 0.3 });
      }
    }
  }
  return [...byOlder.values()]
    .map(c => ({ ...c, newer: c.newer.sort((a, b) => (a.distance ?? 1) - (b.distance ?? 1)).slice(0, 6) }))
    .filter(c => !options.skipKeys?.has(candidateKey(c)))
    .sort((a, b) => (a.newer[0].distance ?? 1) - (b.newer[0].distance ?? 1));
}

const day = (s: number) => (s > 0 ? new Date(s * 1000).toISOString().slice(0, 10) : 'unknown date');

export function buildDemotionUserPrompt(c: Pick<DemotionCandidate, 'older' | 'newer'>): string {
  const lines = ['[OLDER MEMORY]', `ID: ${c.older.id}`, `recorded: ${day(createdAt(c.older.metadata))}`];
  if (c.older.metadata.kind) lines.push(`kind: ${c.older.metadata.kind}${c.older.metadata.status ? ` (${c.older.metadata.status})` : ''}`);
  lines.push('CONTENT:', c.older.content, '', `[NEWER MEMORIES — ${c.newer.length}]`);
  for (const n of c.newer) {
    lines.push('', `ID: ${n.id}`, `recorded: ${day(createdAt(n.metadata))}`);
    if (n.metadata.kind) lines.push(`kind: ${n.metadata.kind}${n.metadata.status ? ` (${n.metadata.status})` : ''}`);
    lines.push('CONTENT:', n.content);
  }
  return lines.join('\n');
}

/** Parse a verdict; an unknown newer id or an unparseable answer keeps the memory (conservative). */
export function parseDemotionVerdict(raw: string, c: Pick<DemotionCandidate, 'newer'>): DemotionVerdict {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error(`demotion verdict was not JSON: ${raw.slice(0, 200)}`);
  const parsed = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>;
  const reason = typeof parsed.reason === 'string' ? parsed.reason.trim() : '';
  if (parsed.verdict === 'outdated') {
    const newerId = typeof parsed.newer_id === 'string' ? parsed.newer_id : '';
    if (!c.newer.some(n => n.id === newerId)) return { verdict: 'current', reason: `unknown newer memory "${newerId}": kept` };
    if (!reason) return { verdict: 'current', reason: 'no reason given: kept' };
    return { verdict: 'outdated', newerId, reason };
  }
  return { verdict: parsed.verdict === 'partly' ? 'partly' : 'current', reason };
}

export async function judgeDemotion(c: Pick<DemotionCandidate, 'older' | 'newer'>, call: HostLLMCaller = callCurationLLM): Promise<DemotionVerdict> {
  const raw = await call({
    messages: [
      { role: 'system', content: DEMOTION_SYSTEM_PROMPT },
      { role: 'user', content: buildDemotionUserPrompt(c) },
    ],
    temperature: 0,
    max_tokens: 1024,
    json_mode: true,
    purpose: 'demotion',
  });
  return parseDemotionVerdict(raw, c);
}

/** One demotion sweep. Never throws per candidate (counted in errors). */
export async function demotionSweep(options: DemotionOptions = {}): Promise<DemotionStats> {
  const stats: DemotionStats = { collectionsScanned: 0, considered: 0, demoted: 0, kept: 0, errors: 0, demotedIds: [], keptKeys: [] };
  const max = options.maxJudgements ?? 20;
  const collections = options.collection ? [options.collection] : (await listCollections().catch(() => [])).map(c => c.name);
  const all: DemotionCandidate[] = [];
  for (const collection of collections) {
    try {
      all.push(...await findDemotionCandidates(collection, options));
      stats.collectionsScanned++;
    } catch (e) {
      process.stderr.write(`[yapa-demotion] scan failed for ${collection}: ${e}\n`);
      stats.errors++;
    }
  }
  all.sort((a, b) => (a.newer[0].distance ?? 1) - (b.newer[0].distance ?? 1));
  for (const c of all) {
    if (stats.considered >= max) break;
    stats.considered++;
    try {
      const v = await judgeDemotion(c, options.call);
      if (v.verdict !== 'outdated') {
        stats.kept++;
        stats.keptKeys.push(candidateKey(c));
        continue;
      }
      // A task is not a memory: it is named in the reason instead.
      const byTask = !!v.newerId && !v.newerId.startsWith('mem-');
      await updateMemory(c.older.id, {
        outdated: {
          reason: byTask && !v.reason.includes(v.newerId!) ? `${v.reason} (${v.newerId})` : v.reason,
          ...(v.newerId && !byTask ? { replaced_by: v.newerId } : {}),
          by: DEMOTED_BY,
        },
      }, c.collection);
      stats.demoted++;
      stats.demotedIds.push(c.older.id);
    } catch (e) {
      process.stderr.write(`[yapa-demotion] judging ${c.older.id} failed (kept): ${e}\n`);
      stats.errors++;
    }
  }
  if (stats.considered) {
    process.stderr.write(`[yapa-demotion] sweep: ${stats.considered} judged — ${stats.demoted} demoted, ${stats.kept} kept, ${stats.errors} error(s)\n`);
  }
  return stats;
}

/** One line for status and tool replies: what the demotion sweep did. */
export function demotionLine(s: Omit<DemotionStats, 'keptKeys'>): string {
  return `${s.considered} memor${s.considered === 1 ? 'y' : 'ies'} checked for outdated: ${s.demoted} marked outdated${s.demotedIds.length ? ` (${s.demotedIds.join(', ')})` : ''}, ${s.kept} kept, ${s.errors} error(s)`;
}
