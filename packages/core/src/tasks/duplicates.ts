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
import { getDocumentsByFilter, queryDocuments } from '../store/index.js';
import { isTaskClosed } from './status.js';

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
  const maxDistance = opts.maxDistance ?? 0.45;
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
      && typeof n.distance === 'number' && n.metadata?.status !== 'blocked')
    .sort((a, b) => Number(a.distance) - Number(b.distance));
  const best = open[0];
  if (!best || Number(best.distance) >= maxDistance) return undefined;
  const second = open[1];
  if (second && Number(second.distance) - Number(best.distance) < margin) return undefined;
  return { id: best.id, title: best.content, metadata: best.metadata, distance: Number(best.distance) };
}
