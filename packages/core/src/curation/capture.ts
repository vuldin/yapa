/**
 * Turn capture: judge one completed conversation turn for durable knowledge
 * and store it — the host-neutral half of "response capture". Hosts own the
 * event plumbing (DSH: session/event buffers; Claude Code: the Stop hook) and
 * hand the finished turn here.
 *
 * Pipeline: one aux-LLM extraction call, then retrieve-then-decide per
 * candidate (candidates.ts): a CHANGED fact replaces the stale memory instead
 * of being lost to dedup, and a fact the agent already stored mid-turn
 * dedupes to a skip.
 *
 * Auto-captured memories are deliberately weaker than agent-curated ones:
 * salience clamped to `maxSalience`, tagged `auto-capture`, carrying
 * provenance metadata (session id, turn, prompt versions).
 *
 * @module @yapa/core/curation/capture
 */
import { queryDocuments } from '../store/index.js';
import { storeMemory } from '../memory/store.js';
import { followThrough } from './follow-through.js';
import { recordCapture, type CaptureEvent } from './health.js';
import { CollectionLeftError, resolveWriteCollection } from '../sync/sentinel.js';
import {
  extractMemories, extractTurn, EXTRACTOR_PROMPT_VERSION,
  type ExtractedMemory, type ExtractedTask, type ExtractedWork, type ExtractedPrimary, type ExtractorWorkContext,
} from './extractor.js';
import { resolveConflict } from './resolver.js';
import { candidateStoreOptions, decideCandidate } from './candidates.js';
import { createTask } from '../tasks/create.js';
import { duplicateTaskInNeighbors, findReferencedTask, normalizeTaskTitle } from '../tasks/duplicates.js';
import { applyWorkItems, type WorkApplyResult } from '../tasks/supervise.js';
import { attachImplementationChild } from '../flows/workstream.js';

/** Bound the extractor input so a monster turn can't blow up aux cost. */
export const MAX_EXTRACT_CHARS = 12_000;

export interface CaptureTurnInput {
  collection: string;
  sessionId: string;
  turn: number;
  userText: string;
  assistantText: string;
  /** Session context the host collected for work-item extraction. */
  workContext?: ExtractorWorkContext;
}

export interface CaptureTurnOptions {
  maxMemories: number;
  maxSalience: number;
  /** Cosine distance under which an existing memory counts as a neighbor. */
  dedupeDistance: number;
  /** Tasks this session holds a claim on: typed captures are linked to them. */
  taskIds?: string[];
  /** Create tasks for concrete follow-up work the turn mentions. */
  tasksEnabled?: boolean;
  /** Max tasks to create from this turn (overflow is kept as a note). */
  maxTasks?: number;
  /** Cosine distance under which an existing open task counts as the same work. */
  taskDedupeDistance?: number;
  /** Apply extracted work items to the task ledger (claim/close/record). Off: results are returned but not applied. */
  trackWork?: boolean;
  /** Max work items to keep (default 6). */
  maxWork?: number;
}

/** Collaborators, injectable so hosts can test their plumbing in isolation. */
export interface CaptureDeps {
  /** Settles open decisions, questions and findings the turn answers (follow-through.ts). */
  followThrough: typeof followThrough;
  extractMemories: typeof extractMemories;
  /** v4 extraction: memories and tasks in one aux call. Optional for older hosts/tests. */
  extractTurn?: typeof extractTurn;
  createTask?: typeof createTask;
  /** Finds an open task already referenced by the candidate text (e.g. "Tracked as vuldin-318"). */
  findTaskReference?: (collection: string, task: { title: string; notes?: string }) => Promise<{ id: string; title: string } | undefined>;
  /** Applies extracted work items to tasks (tasks/supervise.ts). */
  applyWork?: typeof applyWorkItems;
  queryDocuments: typeof queryDocuments;
  resolveConflict: typeof resolveConflict;
  storeMemory: typeof storeMemory;
  log: (msg: string) => void;
  /** Capture health (curation/health.ts). */
  record: (e: CaptureEvent) => void;
  /** Refuses a collection removed from this machine (CollectionLeftError). */
  writable: (collection: string) => Promise<unknown>;
}

export interface CaptureTurnResult {
  stored: number;
  skipped: number;
  superseded: number;
  /** Open items the turn settled (a decision recorded, a question answered, ...). */
  settled?: Array<{ id: string; kind: string; status: string; note: string }>;
  /** One-line visibility notice for the next injection, or undefined if nothing happened. */
  notice?: string;
  /** Documents this turn wrote (stored chunks, archived ones, settled items), for an immediate push. */
  written?: Array<{ collection: string; id: string }>;
  /** Tasks created from the turn's actionable items. */
  tasks?: Array<{ id: string; title: string }>;
  /** Task-ledger effects of the turn's work items. */
  work?: WorkApplyResult;
}

const defaultDeps: CaptureDeps = {
  followThrough,
  extractMemories,
  extractTurn,
  createTask,
  findTaskReference: findReferencedTask,
  applyWork: applyWorkItems,
  queryDocuments,
  resolveConflict,
  storeMemory,
  log: msg => process.stderr.write(`[yapa] ${msg}\n`),
  record: e => recordCapture(e),
  writable: resolveWriteCollection,
};

const PRIORITY_RANK: Record<NonNullable<ExtractedTask['priority']>, number> = {
  critical: 4, high: 3, medium: 2, low: 1,
};

function highestPriority(tasks: ExtractedTask[]): ExtractedTask['priority'] | undefined {
  let best: ExtractedTask['priority'];
  for (const task of tasks) {
    if (task.priority && (!best || PRIORITY_RANK[task.priority] > PRIORITY_RANK[best])) best = task.priority;
  }
  return best;
}

/**
 * Create tasks from the extractor's concrete follow-ups. Dedupe is the real
 * guard: an open task within `dedupeDistance` (or the same normalized title)
 * is skipped. Explicitly requested follow-ups stay individual tasks, and so do
 * flow-required findings (the active workstream flow keeps each required
 * child). All other unrequested findings from the turn become ONE proposed
 * review task tagged `review-batch`, so a review cannot refill intake with one
 * task per finding.
 * The per-turn cap is only a circuit breaker; overflow becomes one backlog
 * note so nothing is silently lost.
 */
async function createCapturedTasks(
  collection: string,
  tasks: ExtractedTask[],
  opts: { sessionId: string; turn: number; maxTasks: number; dedupeDistance: number; sourceMemoryIds: string[]; flowParentId?: string },
  d: CaptureDeps,
): Promise<{ created: Array<{ id: string; title: string }>; overflow: number; written: Array<{ collection: string; id: string }> }> {
  const created: Array<{ id: string; title: string }> = [];
  const written: Array<{ collection: string; id: string }> = [];
  if (!tasks.length || !d.createTask) return { created, overflow: 0, written };

  const max = Math.max(0, opts.maxTasks);
  const seen = new Set<string>();
  let overflow = 0;
  const eligible: ExtractedTask[] = [];
  for (const task of tasks) {
    const norm = normalizeTaskTitle(task.title);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    const reference = await (d.findTaskReference ?? findReferencedTask)(collection, { title: task.title, notes: task.notes });
    if (reference) continue;
    const near = await d.queryDocuments(collection, task.title, 6, { type: 'task' }).catch(() => []);
    if (duplicateTaskInNeighbors(near, task.title, { distance: opts.dedupeDistance })) continue;
    eligible.push(task);
  }

  type Group = { requested: boolean; tasks: ExtractedTask[] };
  const groups: Group[] = [];
  let observed: Group | undefined;
  for (const task of eligible) {
    if (task.requested || task.flow_required) {
      groups.push({ requested: task.requested, tasks: [task] });
    } else {
      if (!observed) {
        observed = { requested: false, tasks: [] };
        groups.push(observed);
      }
      observed.tasks.push(task);
    }
  }

  const provenance = [
    `Discovered by capture from session ${opts.sessionId}, turn ${opts.turn}.`,
    opts.sourceMemoryIds.length ? `Source memory: ${opts.sourceMemoryIds[0]}.` : undefined,
  ].filter(Boolean).join('\n\n');

  for (const group of groups) {
    if (created.length >= max) {
      overflow += group.tasks.length;
      continue;
    }
    const batch = group.tasks.length > 1;
    const first = group.tasks[0];
    const tags = batch
      ? [...new Set(['capture', 'needs-human', 'review-batch', ...group.tasks.flatMap(t => t.tags ?? [])])]
      : [...new Set(['capture', group.requested ? 'auto' : 'needs-human', ...(first.tags ?? [])])];
    const notes = batch
      ? [
        `Captured review findings (${group.tasks.length}):`,
        group.tasks.map((task, i) => `${i + 1}. ${task.title}${task.notes?.trim() ? `\n   ${task.notes.trim().replace(/\n/g, '\n   ')}` : ''}`).join('\n\n'),
        provenance,
      ].filter(Boolean).join('\n\n')
      : [first.notes?.trim(), provenance].filter(Boolean).join('\n\n');
    const priority = batch ? highestPriority(group.tasks) : first.priority;
    const flowRequired = group.tasks.some(t => t.flow_required);
    try {
      const id = await d.createTask(first.title, {
        status: 'proposed',
        ...(priority ? { priority } : {}),
        tags,
        notes,
        ...(opts.sourceMemoryIds.length ? { memory_ids: opts.sourceMemoryIds } : {}),
        created_by_session: opts.sessionId,
        created_by_actor: 'capture',
      }, collection);
      created.push({ id, title: first.title });
      written.push({ collection, id });
      if (flowRequired && opts.flowParentId) {
        try {
          await attachImplementationChild(opts.flowParentId, id);
        } catch (e) {
          d.log(`Could not attach captured task ${id} to flow ${opts.flowParentId}: ${e}`);
        }
      }
    } catch (e) {
      d.log(`Creating a captured task failed in ${collection}: ${e}`);
    }
  }

  if (overflow > 0) {
    try {
      const r = await d.storeMemory(
        `Capture backlog: ${overflow} additional task(s) from session ${opts.sessionId}, turn ${opts.turn} were not created because the per-turn task cap (${max}) was reached.`,
        {
          collection,
          tags: ['auto-capture', 'capture-backlog'],
          salience: 1,
          sector: 'episodic',
          metadata: { source: 'auto-capture', session_id: opts.sessionId, turn: opts.turn },
        },
      );
      for (const id of r?.ids ?? []) written.push({ collection, id });
    } catch (e) {
      d.log(`Storing the capture task backlog failed in ${collection}: ${e}`);
    }
  }
  return { created, overflow, written };
}

export async function captureTurn(
  input: CaptureTurnInput,
  options: CaptureTurnOptions,
  deps: Partial<CaptureDeps> = {},
): Promise<CaptureTurnResult> {
  const d = { ...defaultDeps, ...deps };
  try {
    await d.writable(input.collection);
  } catch (e) {
    // A collection removed from this machine takes no writes: nothing to capture, nothing failed.
    if (e instanceof CollectionLeftError) return { stored: 0, skipped: 0, superseded: 0 };
    d.record({ kind: 'turn_failed', error: e });
    throw e;
  }
  const state: { followThroughError?: unknown; storeError?: unknown; judged?: number } = {};
  try {
    const r = await runCapture(input, options, d, state);
    d.record({
      kind: 'turn', stored: r.stored, skipped: r.skipped, settled: r.settled?.length ?? 0, judged: state.judged ?? 0,
      ...(state.followThroughError !== undefined ? { followThroughError: state.followThroughError } : {}),
      ...(state.storeError !== undefined ? { storeError: state.storeError } : {}),
    });
    return r;
  } catch (e) {
    d.record({ kind: 'turn_failed', error: e });
    throw e;
  }
}

async function runCapture(
  input: CaptureTurnInput,
  options: CaptureTurnOptions,
  d: CaptureDeps,
  state: { followThroughError?: unknown; storeError?: unknown; judged?: number },
): Promise<CaptureTurnResult> {
  const { collection, sessionId, turn } = input;

  // First: does this turn settle something already open? (a person's choice,
  // an answer). Failure never blocks capture.
  let settled: NonNullable<CaptureTurnResult['settled']> = [];
  let settledWritten: Array<{ collection: string; id: string }> = [];
  try {
    const f = await d.followThrough({ collection, userText: input.userText, assistantText: input.assistantText, taskIds: options.taskIds });
    settled = f.changes.map(c => ({ id: c.id, kind: c.kind, status: c.status, note: c.note }));
    settledWritten = f.changes.map(c => ({ collection: c.collection, id: c.id }));
    state.judged = f.judged;
  } catch (e) {
    state.followThroughError = e;
    d.log(`Follow-through failed in ${collection}: ${e}`);
  }
  const settledNotice = settled.length
    ? `Recorded from last turn: ${settled.map(c => `${c.kind} ${c.id} ${c.status}${c.note ? ` (${c.note})` : ''}`).join('; ')}`
    : undefined;

  const extractInput = {
    collection,
    userText: input.userText.slice(0, MAX_EXTRACT_CHARS),
    assistantText: input.assistantText.slice(0, MAX_EXTRACT_CHARS),
    ...(input.workContext ? { workContext: input.workContext } : {}),
  };
  let candidates: ExtractedMemory[] = [];
  let taskCandidates: ExtractedTask[] = [];
  let workCandidates: ExtractedWork[] = [];
  let primaryVerdict: ExtractedPrimary | undefined;
  if ((options.tasksEnabled || options.trackWork) && d.extractTurn) {
    const extracted = await d.extractTurn(extractInput, { maxMemories: options.maxMemories, maxTasks: 10, maxWork: options.maxWork ?? 6 });
    candidates = extracted.memories;
    taskCandidates = options.tasksEnabled ? extracted.tasks : [];
    workCandidates = options.trackWork ? extracted.work ?? [] : [];
    primaryVerdict = options.trackWork ? extracted.primary : undefined;
  } else {
    candidates = await d.extractMemories(extractInput, { maxMemories: options.maxMemories });
  }
  if (!candidates.length && !taskCandidates.length && !workCandidates.length && !(primaryVerdict?.done && primaryVerdict.certain)) {
    if (settledNotice) d.log(`${settledNotice} [session ${sessionId}, turn ${turn}]`);
    return { stored: 0, skipped: 0, superseded: 0, ...(settled.length ? { settled, notice: settledNotice, written: settledWritten } : {}) };
  }

  let stored = 0;
  let skipped = 0;
  let superseded = 0;
  const storedMemoryIds: string[] = [];
  const written: Array<{ collection: string; id: string }> = [...settledWritten];
  for (const candidate of candidates) {
    const decision = await decideCandidate(collection, candidate, options.dedupeDistance, d);
    if (decision.action === 'skip') {
      skipped++;
      continue;
    }
    const opts = candidateStoreOptions(candidate, decision, {
      collection,
      maxSalience: options.maxSalience,
      taskIds: options.taskIds,
      extractorPromptVersion: EXTRACTOR_PROMPT_VERSION,
      provenance: { source: 'auto-capture', session_id: sessionId, turn },
    });
    try {
      const r = await d.storeMemory(decision.content, opts);
      for (const id of r?.ids ?? []) storedMemoryIds.push(id);
      for (const id of [...(r?.ids ?? []), ...(opts.supersedes ? [opts.supersedes] : [])]) written.push({ collection, id });
    } catch (e) {
      state.storeError = e;
      d.log(`Storing a captured memory failed in ${collection}: ${e}`);
      continue;
    }
    stored++;
    if (opts.supersedes) superseded++;
  }

  const createdThisTurn = (input.workContext?.tasks ?? []).filter(t => t.createdThisTurn).map(t => t.id);
  const workResult = (workCandidates.length || (primaryVerdict?.done && primaryVerdict.certain)) && d.applyWork
    ? await d.applyWork(collection, sessionId, workCandidates, {
      turn,
      allowTaskIds: input.workContext?.tasks?.map(t => t.id),
      primaryTaskId: input.workContext?.tasks?.find(t => t.primary)?.id,
      primary: primaryVerdict,
      ...(createdThisTurn.length ? { createdThisTurn } : {}),
      ...(input.workContext?.flow?.id ? { flowParentId: input.workContext.flow.id } : {}),
    })
    : undefined;
  if (workResult) written.push(...workResult.written);

  const taskResult = taskCandidates.length
    ? await createCapturedTasks(collection, taskCandidates, {
      sessionId,
      turn,
      maxTasks: options.maxTasks ?? 5,
      dedupeDistance: options.taskDedupeDistance ?? 0.20,
      sourceMemoryIds: storedMemoryIds,
      ...(input.workContext?.flow?.id ? { flowParentId: input.workContext.flow.id } : {}),
    }, d)
    : { created: [] as Array<{ id: string; title: string }>, overflow: 0, written: [] as Array<{ collection: string; id: string }> };
  written.push(...taskResult.written);

  let notice: string | undefined;
  const memoryNotice = stored > 0 || skipped > 0
    ? `Auto-captured ${stored} ${stored === 1 ? 'memory' : 'memories'} from last turn`
      + (superseded ? `, ${superseded} superseding stale ${superseded === 1 ? 'memory' : 'memories'}` : '')
      + (skipped ? ` (${skipped} skipped as already known)` : '')
      + ` → \`${collection}\``
    : undefined;
  const taskNotice = taskResult.created.length
    ? `Created ${taskResult.created.length} ${taskResult.created.length === 1 ? 'task' : 'tasks'} from last turn`
      + (taskResult.overflow ? ` (${taskResult.overflow} more in the capture backlog)` : '')
    : undefined;
  const workBits = workResult
    ? [
      workResult.created.length ? `${workResult.created.length} created` : '',
      workResult.closed.length ? `${workResult.closed.length} closed` : '',
      workResult.claimed.length ? `${workResult.claimed.length} claimed` : '',
    ].filter(Boolean)
    : [];
  const workNotice = workBits.length ? `Supervisor tracked work: ${workBits.join(', ')} task(s)` : undefined;
  notice = [memoryNotice, taskNotice, workNotice].filter(Boolean).join('. ') || undefined;
  if (notice) d.log(`${notice} [session ${sessionId}, turn ${turn}]`);
  if (settledNotice) notice = notice ? `${settledNotice}. ${notice}` : settledNotice;
  return {
    stored, skipped, superseded,
    ...(settled.length ? { settled } : {}),
    ...(taskResult.created.length ? { tasks: taskResult.created } : {}),
    ...(workResult ? { work: workResult } : {}),
    notice,
    ...(written.length ? { written } : {}),
  };
}
