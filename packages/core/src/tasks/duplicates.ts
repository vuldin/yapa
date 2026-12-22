/**
 * Duplicate task detection shared by every creation path.
 *
 * A candidate matches an existing **open** task in the same collection when
 * its normalized title is identical, or when its title embedding is closer
 * than the configured task-duplicate distance. Completed/closed tasks never
 * block a new task (the work is history, not an open commitment); archived
 * copies are ignored. A caller that genuinely wants a separate task passes
 * `allowDuplicate` at creation.
 */
import { getConfig } from '../config.js';
import { getDocumentsByFilter, getDocumentsByIds, queryDocuments } from '../store/index.js';
import { isTaskClosed, isTaskPaused } from './status.js';

export interface DuplicateTaskNeighbor {
  id: string;
  content: string;
  metadata: Record<string, any>;
  distance?: number;
}

export interface DuplicateTaskMatch {
  id: string;
  title: string;
  metadata: Record<string, any>;
  match: 'title' | 'similar';
  distance?: number;
}

export interface PromptTaskMatch {
  id: string;
  title: string;
  metadata: Record<string, any>;
  distance: number;
}

export interface TaskReferenceMatch {
  id: string;
  title: string;
  metadata: Record<string, any>;
  match: 'reference';
}

/** A possible existing task for a create-time "did you mean this?" check. */
export interface OpenTaskCandidate {
  id: string;
  title: string;
  metadata: Record<string, any>;
  distance?: number;
}

export interface OpenTaskCandidateOptions {
  /** Maximum candidates to return (default 5). */
  limit?: number;
  /** Looser cosine distance than strict duplicate detection (default 0.65). */
  maxDistance?: number;
  /** Extra text (for example the new task's notes) whose task-id references are considered too. */
  text?: string;
  excludeId?: string;
}

/** The default loose distance for surfacing possible matches before task creation. */
export const TASK_CANDIDATE_MAX_DISTANCE = 0.65;

/** Number of meaningful title words two titles share. */
function sharedTitleTokens(a: string, b: string): number {
  const other = new Set(titleTokens(b));
  return [...new Set(titleTokens(a))].filter(t => other.has(t)).length;
}

/**
 * Find open tasks that may already cover a proposed task title. This is the
 * create-time "possible match" check, deliberately looser than the strict
 * duplicate rule: it should surface reworded duplicates for reuse or explicit
 * confirmation without silently merging genuinely distinct work. Closed and
 * archived tasks are ignored, and task ids named in the title or extra text
 * are always considered.
 */
export async function findOpenTaskCandidates(
  collection: string,
  title: string,
  opts: OpenTaskCandidateOptions = {},
): Promise<OpenTaskCandidate[]> {
  const limit = opts.limit ?? 5;
  const maxDistance = opts.maxDistance ?? TASK_CANDIDATE_MAX_DISTANCE;
  if (limit <= 0 || !normalizeTaskTitle(title)) return [];
  const referenced = taskIdsInText([title, opts.text ?? ''].filter(Boolean).join('\n'));
  const referencedIds = new Set(referenced);

  const candidates = new Map<string, OpenTaskCandidate>();
  const isOpenTask = (metadata: Record<string, any> | undefined, id: unknown): boolean =>
    !!metadata && metadata.archived !== true && metadata.type === 'task'
    && !isTaskClosed(metadata) && typeof id === 'string' && id !== opts.excludeId;

  try {
    const near = await queryDocuments(collection, title, Math.max(12, limit * 2), { type: 'task' }) as DuplicateTaskNeighbor[];
    for (const n of near) {
      if (typeof n.distance !== 'number' || n.distance >= maxDistance) continue;
      if (!isOpenTask(n.metadata, n.id)) continue;
      // A lone shared generic word ("work", "approach") is not enough to
      // suggest a duplicate; require at least two meaningful shared words, or
      // an explicit task-id reference handled below.
      if (!referencedIds.has(n.id) && sharedTitleTokens(title, n.content) < 2) continue;
      candidates.set(n.id, { id: n.id, title: n.content, metadata: n.metadata, distance: n.distance });
    }
  } catch (e) {
    process.stderr.write(`[yapa] Task candidate check could not embed ${collection}: ${e}\n`);
  }

  if (referenced.length) {
    try {
      const docs = await getDocumentsByIds(collection, referenced);
      for (const d of docs) {
        if (!isOpenTask(d.metadata, d.id) || candidates.has(d.id)) continue;
        candidates.set(d.id, { id: d.id, title: d.content, metadata: d.metadata });
      }
    } catch (e) {
      process.stderr.write(`[yapa] Task candidate check could not read referenced tasks: ${e}\n`);
    }
  }

  return [...candidates.values()]
    .sort((a, b) => (a.distance ?? Number.POSITIVE_INFINITY) - (b.distance ?? Number.POSITIVE_INFINITY))
    .slice(0, limit);
}

export const normalizeTaskTitle = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

const STOPWORDS = new Set(['a', 'an', 'the', 'of', 'for', 'to', 'in', 'on', 'at', 'and', 'or', 'is', 'are', 'be', 'by', 'from', 'with', 'as', 'it', 'its', 'this', 'that', 'when', 'only', 'one']);
const titleTokens = (title: string) => normalizeTaskTitle(title).split(' ').filter(t => t && !STOPWORDS.has(t));
const numericTokens = (tokens: string[]) => tokens.filter(t => /^\d+$/.test(t)).join(',');

/** Jaccard overlap of the meaningful title tokens. */
function tokenOverlap(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const setB = new Set(b);
  const shared = a.filter(t => setB.has(t)).length;
  const union = new Set([...a, ...b]).size;
  return shared / union;
}

/** The open duplicate among already-retrieved neighbors, if any. */
export function duplicateTaskInNeighbors(
  neighbors: readonly DuplicateTaskNeighbor[],
  title: string,
  opts: { distance: number; excludeId?: string },
): DuplicateTaskMatch | undefined {
  const norm = normalizeTaskTitle(title);
  if (!norm) return undefined;
  const open = neighbors.filter(n =>
    n.id !== opts.excludeId
    && n.metadata?.archived !== true
    && !isTaskClosed(n.metadata));
  const exact = open.find(n => normalizeTaskTitle(n.content) === norm);
  if (exact) {
    return {
      id: exact.id, title: exact.content, metadata: exact.metadata, match: 'title',
      ...(typeof exact.distance === 'number' ? { distance: exact.distance } : {}),
    };
  }
  const candidateTokens = titleTokens(title);
  const similar = open.find(n => {
    if (typeof n.distance !== 'number' || n.distance >= opts.distance) return false;
    // Semantic neighbors only count when most of their wording is shared and
    // they do not differ by a number: "dep 0"/"dep 1", "waits on (1)"/"(2)"
    // and "repair the feed timeout"/"timeout the deploy pipeline" are separate
    // work even though their embeddings are close.
    const tokens = titleTokens(n.content);
    if (tokenOverlap(candidateTokens, tokens) < 0.6) return false;
    return numericTokens(candidateTokens) === numericTokens(tokens);
  });
  if (similar) {
    return {
      id: similar.id, title: similar.content, metadata: similar.metadata, match: 'similar', distance: similar.distance,
    };
  }
  return undefined;
}

/**
 * Find an open task in `collection` that already covers `title`. The exact
 * normalized-title check scans every task, so it does not depend on the
 * embedding top-k. A store or embedding failure means "no semantic duplicate
 * found": creation stays fail-open, but it is logged rather than silent.
 */
export async function findDuplicateTask(
  collection: string,
  title: string,
  opts: { distance?: number; excludeId?: string } = {},
): Promise<DuplicateTaskMatch | undefined> {
  if (!normalizeTaskTitle(title)) return undefined;
  const distance = opts.distance ?? getConfig().CAPTURE_TASK_DEDUPE_DISTANCE;
  let near: DuplicateTaskNeighbor[] = [];
  try {
    near = await queryDocuments(collection, title, 8, { type: 'task' }) as DuplicateTaskNeighbor[];
  } catch (e) {
    process.stderr.write(`[yapa] Task duplicate check could not embed ${collection}: ${e}\n`);
  }
  const similar = duplicateTaskInNeighbors(near, title, { distance, excludeId: opts.excludeId });
  if (similar) return similar;
  // Exact normalized titles are deterministic; don't let the embedding top-8
  // hide one in a busy collection.
  try {
    const tasks = await getDocumentsByFilter(collection, { type: 'task' }, 10_000) as DuplicateTaskNeighbor[];
    return duplicateTaskInNeighbors(tasks, title, { distance: 0, excludeId: opts.excludeId });
  } catch (e) {
    process.stderr.write(`[yapa] Task duplicate check could not scan ${collection}: ${e}\n`);
    return undefined;
  }
}

/** Task ids mentioned in text (e.g. `vuldin-318`); existing tasks are verified by the caller. */
export function taskIdsInText(text: string): string[] {
  const ids = new Set<string>();
  const re = /(?<![A-Za-z0-9_-])([A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*-\d+)(?![A-Za-z0-9_-]|\.[A-Za-z0-9_-])/g;
  for (const match of text.matchAll(re)) ids.add(match[1]);
  return [...ids];
}

/**
 * A follow-up candidate that says the work is already tracked by an open
 * task (e.g. "Tracked as vuldin-318") is the same work, not a new ticket.
 * It is also a reference when the candidate title is a near-copy of the
 * referenced task, so wording drift does not recreate it. A plain mention
 * of another task as context is not enough to suppress a distinct follow-up.
 */
export async function findReferencedTask(
  collection: string,
  task: { title?: string; notes?: string },
): Promise<TaskReferenceMatch | undefined> {
  const text = [task.title, task.notes].filter(Boolean).join('\n');
  const ids = taskIdsInText(text);
  if (!ids.length) return undefined;
  let docs;
  try {
    docs = await getDocumentsByIds(collection, ids);
  } catch (e) {
    process.stderr.write(`[yapa] Task reference check could not read ${collection}: ${e}\n`);
    return undefined;
  }
  const open = docs.filter(d => d.metadata?.archived !== true && !isTaskClosed(d.metadata));
  if (!open.length) return undefined;
  const tracksExisting = /\b(?:already\s+)?(?:tracked|tracking|recorded|filed|logged|covered|duplicated?|dupe)\s+(?:as|in|by|under|of)\b|\b(?:duplicate|same\s+(?:work|task))\s+(?:of|as)\b|\bsame\s+as\b|\bexisting\s+(?:task|ticket|issue)\b/i.test(text);
  const candidateTokens = titleTokens(task.title ?? '');
  const match = open.find(d => tracksExisting || tokenOverlap(candidateTokens, titleTokens(d.content)) >= 0.6);
  if (!match) return undefined;
  return { id: match.id, title: match.content, metadata: match.metadata, match: 'reference' };
}

/**
 * Match a human prompt to the one open task it is most likely continuing.
 * Stricter than duplicate detection: the best candidate must be close and
 * clearly ahead of the runner-up, so a prompt that could fit two tasks does
 * not claim either. The caller uses this only to adopt work, never to create.
 */
export async function matchOpenTask(
  collection: string,
  text: string,
  opts: { maxDistance?: number; margin?: number } = {},
): Promise<PromptTaskMatch | undefined> {
  const prompt = text.replace(/\s+/g, ' ').trim().slice(0, 2000);
  if (!normalizeTaskTitle(prompt)) return undefined;
  const maxDistance = opts.maxDistance ?? 0.50;
  const margin = opts.margin ?? 0.15;
  let near: DuplicateTaskNeighbor[] = [];
  try {
    near = await queryDocuments(collection, prompt, 10, { type: 'task' }) as DuplicateTaskNeighbor[];
  } catch (e) {
    process.stderr.write(`[yapa] Task prompt match could not query ${collection}: ${e}\n`);
    return undefined;
  }
  const open = near
    .filter(n => n.metadata?.archived !== true && !isTaskClosed(n.metadata)
      && typeof n.distance === 'number' && !isTaskPaused(n.metadata))
    .sort((a, b) => Number(a.distance) - Number(b.distance));
  const best = open[0];
  if (!best || Number(best.distance) >= maxDistance) return undefined;
  const second = open[1];
  if (second && Number(second.distance) - Number(best.distance) < margin) return undefined;
  return { id: best.id, title: best.content, metadata: best.metadata, distance: Number(best.distance) };
}
