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
  extractMemories, extractTurn, EXTRACTOR_PROMPT_VERSION, isBookkeepingOnlyTurn,
  type ExtractedMemory, type ExtractedTask, type ExtractedWork, type ExtractedPrimary, type ExtractorWorkContext,
} from './extractor.js';
import { resolveConflict } from './resolver.js';
import { candidateStoreOptions, decideCandidate, demoteForCandidate } from './candidates.js';
import { createTask } from '../tasks/create.js';
import { fillReadyFieldsDeterministic } from '../tasks/ready-fields.js';
import { listTasks } from '../tasks/list.js';
import { getTask } from '../tasks/update.js';
import { duplicateTaskInNeighbors, findReferencedTask, normalizeTaskTitle } from '../tasks/duplicates.js';
import { applyWorkItems, type WorkApplyResult } from '../tasks/supervise.js';
import { attachImplementationChild } from '../flows/workstream.js';
import { routeTaskWorkspace, sessionMayAccessTaskWorkspace, type TaskWorkspaceRoute } from '../workspace-access.js';

/** Bound the extractor input so a monster turn can't blow up aux cost. */
export const MAX_EXTRACT_CHARS = 12_000;

export interface CaptureTurnInput {
  collection: string;
  /** The session's workspace folder, for resolving relative paths while routing captured tasks. */
  sessionFolder?: string;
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
  /** Return task candidates as deferredTasks instead of creating them (for a parent to create). */
  deferTaskCreation?: boolean;
  /** Max task candidates emitted this turn (overflow is kept as a note). */
  maxTasks?: number;
  /** Cosine distance under which an existing open task counts as the same work. */
  taskDedupeDistance?: number;
  /** Apply extracted work items to the task ledger (claim/close/record). Off: results are returned but not applied. */
  trackWork?: boolean;
  /** Max work items to keep (default 6). */
  maxWork?: number;
}

export interface DeferredCaptureTask {
  title: string;
  notes: string;
  tags: string[];
  /** Owning workspace when it differs from the session's collection; the parent must pass it as collection. */
  collection?: string;
  priority?: ExtractedTask['priority'];
  value?: string;
  acceptance?: string;
  size_hint?: string;
  non_goals?: string;
  task_type?: ExtractedTask['task_type'];
  hypothesis?: string;
  discard_criteria?: string;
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
  /** Routes one captured candidate to the workspace that owns its work. */
  routeTask?: typeof routeTaskWorkspace;
  /** Whether this session may read tasks in the target workspace (grants included). */
  mayAccessWorkspace?: typeof sessionMayAccessTaskWorkspace;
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
  tasks?: Array<{ id: string; title: string; collection?: string }>;
  /** Task candidates left for the parent when deferTaskCreation is set. */
  deferredTasks?: DeferredCaptureTask[];
  /** Captured task candidates whose owning workspace could not be determined; details are in the capture backlog. */
  unrouted?: Array<{ title: string; reason: string }>;
  /** Task-ledger effects of the turn's work items. */
  work?: WorkApplyResult;
}

const defaultDeps: CaptureDeps = {
  followThrough,
  extractMemories,
  extractTurn,
  createTask,
  findTaskReference: findReferencedTask,
  routeTask: routeTaskWorkspace,
  mayAccessWorkspace: sessionMayAccessTaskWorkspace,
  applyWork: applyWorkItems,
  queryDocuments,
  resolveConflict,
  storeMemory,
  log: msg => process.stderr.write(`[yapa] ${msg}\n`),
  record: e => recordCapture(e),
  writable: resolveWriteCollection,
};

/**
 * Create tasks from the extractor's concrete follow-ups, or return the
 * deduplicated candidates when `create` is false. Dedupe is the real guard:
 * an open task within `dedupeDistance` (or the same normalized title) is
 * skipped. The per-turn cap is only a circuit breaker; overflow becomes one
 * backlog note so nothing is silently lost.
 */
async function createCapturedTasks(
  collection: string,
  tasks: ExtractedTask[],
  opts: {
    sessionId: string; turn: number; maxTasks: number; dedupeDistance: number; sourceMemoryIds: string[];
    flowParentId?: string; create?: boolean; sessionFolder?: string; requestText?: string;
  },
  d: CaptureDeps,
): Promise<{
  created: Array<{ id: string; title: string; collection?: string }>;
  deferred: DeferredCaptureTask[];
  unrouted: Array<{ title: string; reason: string }>;
  overflow: number;
  written: Array<{ collection: string; id: string }>;
}> {
  const created: Array<{ id: string; title: string; collection?: string }> = [];
  const deferred: DeferredCaptureTask[] = [];
  const unrouted: Array<{ title: string; reason: string }> = [];
  const written: Array<{ collection: string; id: string }> = [];
  const createTask = opts.create === false ? undefined : d.createTask;
  if (!tasks.length || (opts.create !== false && !createTask)) return { created, deferred, unrouted, overflow: 0, written };

  const max = Math.max(0, opts.maxTasks);
  const seen = new Set<string>();
  let overflow = 0;
  for (const task of tasks) {
    const norm = normalizeTaskTitle(task.title);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);

    // Route each follow-up to the workspace that owns its work. A candidate
    // whose workspace is ambiguous or unknown is kept for the person instead
    // of being silently filed in the session's collection.
    const routeText = [task.title, task.notes, task.value, task.acceptance, task.non_goals]
      .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
      .join('\n');
    let route: TaskWorkspaceRoute | undefined;
    let routeFailure: string | undefined;
    try {
      route = await (d.routeTask ?? routeTaskWorkspace)({
        text: routeText,
        sessionFolder: opts.sessionFolder,
        sessionCollection: collection,
      });
      // If the candidate itself names no workspace, the person's request for
      // this turn is the next-best source for an explicitly named project or
      // path. Never let it override a workspace named by the captured work.
      if (route && !route.routed && !route.ambiguous?.length && !route.unresolved?.length && opts.requestText?.trim()) {
        try {
          const requestRoute = await (d.routeTask ?? routeTaskWorkspace)({
            text: opts.requestText,
            sessionFolder: opts.sessionFolder,
            sessionCollection: collection,
          });
          if (requestRoute.routed || requestRoute.ambiguous?.length || requestRoute.unresolved?.length) route = requestRoute;
        } catch {
          // Keep the candidate's own route when the request text cannot be routed.
        }
      }
    } catch (e) {
      routeFailure = e instanceof Error ? e.message : String(e);
    }
    const blockedReason = routeFailure
      ? `routing failed: ${routeFailure}`
      : route?.ambiguous?.length
        ? `more than one workspace (${route.ambiguous.join(', ')})`
        : route?.unresolved?.length
          ? `no known workspace for ${route.unresolved.join(', ')}`
          : undefined;
    const target = blockedReason ? collection : (route?.collection ?? collection);
    const crossWorkspace = !blockedReason && target !== collection;

    const buildCandidate = (extraNotes: string[] = []) => {
      // A deferred candidate belongs to a parent session that will decide its
      // state and triage tags. Do not mark every subagent finding needs-human.
      const roleTags = opts.create === false
        ? (task.requested ? ['auto'] : [])
        : (task.requested ? ['auto'] : ['needs-human']);
      const tags = [...new Set(['capture', ...roleTags, ...(task.tags ?? [])])];
      const notes = [
        task.notes?.trim(),
        `Discovered by capture from session ${opts.sessionId}, turn ${opts.turn}.`,
        ...(crossWorkspace ? [`Session workspace: ${collection}.`, `Owning workspace: ${target}.`] : []),
        opts.sourceMemoryIds.length ? `Source memory: ${opts.sourceMemoryIds[0]}.` : undefined,
        ...extraNotes,
      ].filter(Boolean).join('\n\n');
      const ready = fillReadyFieldsDeterministic({
        title: task.title,
        notes,
        value: task.value,
        acceptance: task.acceptance,
        size_hint: task.size_hint,
        non_goals: task.non_goals,
        task_type: task.task_type,
        hypothesis: task.hypothesis,
        discard_criteria: task.discard_criteria,
      });
      const readyFields = {
        value: ready.value,
        acceptance: ready.acceptance,
        size_hint: ready.size_hint,
        ...(ready.non_goals ? { non_goals: ready.non_goals } : {}),
        ...(task.task_type ? { task_type: task.task_type } : {}),
        ...(ready.hypothesis ? { hypothesis: ready.hypothesis } : {}),
        ...(ready.discard_criteria ? { discard_criteria: ready.discard_criteria } : {}),
      };
      return { tags, notes, readyFields };
    };

    if (blockedReason) {
      const message = `Owning workspace not determined: ${blockedReason}. Ask the user which workspace owns this work before creating it.`;
      const { tags, notes, readyFields } = buildCandidate([message]);
      if (opts.create === false) {
        deferred.push({
          title: task.title,
          notes,
          tags,
          ...(task.priority ? { priority: task.priority } : {}),
          ...readyFields,
        });
        continue;
      }
      unrouted.push({ title: task.title, reason: blockedReason });
      try {
        const r = await d.storeMemory(
          `Capture backlog — owning workspace not determined for task "${task.title}" from session ${opts.sessionId}, turn ${opts.turn}: ${blockedReason}. Ask the user which workspace owns it, then create the task there.\n\n${notes}`,
          {
            collection,
            tags: ['auto-capture', 'capture-backlog', 'unresolved-owner'],
            salience: 1,
            sector: 'episodic',
            metadata: { source: 'auto-capture', session_id: opts.sessionId, turn: opts.turn, reason: blockedReason },
          },
        );
        for (const id of r?.ids ?? []) written.push({ collection, id });
      } catch (e) {
        d.log(`Storing the unresolved capture task failed in ${collection}: ${e}`);
      }
      continue;
    }

    const readable = (d.mayAccessWorkspace ?? sessionMayAccessTaskWorkspace)(collection, target);
    const unreadable = crossWorkspace && !readable;
    const reference = await (d.findTaskReference ?? findReferencedTask)(target, { title: task.title, notes: task.notes });
    const near = await d.queryDocuments(target, task.title, 6, { type: 'task' }).catch(() => []);
    const nearMatch = duplicateTaskInNeighbors(near, task.title, { distance: opts.dedupeDistance });
    if (!unreadable && (reference || nearMatch)) continue;
    const overlap = new Map<string, string>();
    if (unreadable) {
      if (reference) overlap.set(reference.id, reference.title);
      if (nearMatch) overlap.set(nearMatch.id, nearMatch.title);
    }
    if ((opts.create === false ? deferred.length : created.length) >= max) {
      overflow++;
      continue;
    }
    const overlapNote = overlap.size
      ? `Likely overlap with existing task(s) in ${target} (not readable/reused from this session; duplicate risk accepted for now): `
        + [...overlap].map(([id, title]) => `${id} "${title}"`).join('; ') + '.'
      : undefined;
    const { tags, notes, readyFields } = buildCandidate(overlapNote ? [overlapNote] : []);
    if (opts.create === false) {
      deferred.push({
        title: task.title,
        notes,
        tags,
        ...(crossWorkspace ? { collection: target } : {}),
        ...(task.priority ? { priority: task.priority } : {}),
        ...readyFields,
      });
      continue;
    }
    if (!createTask) continue;
    try {
      const id = await createTask(task.title, {
        status: 'proposed',
        ...(task.priority ? { priority: task.priority } : {}),
        tags,
        notes,
        ...readyFields,
        ...(opts.sourceMemoryIds.length ? { memory_ids: opts.sourceMemoryIds } : {}),
        created_by_session: opts.sessionId,
        created_by_actor: 'capture',
      }, target, unreadable ? { allowDuplicate: true } : undefined);
      created.push({ id, title: task.title, ...(crossWorkspace ? { collection: target } : {}) });
      written.push({ collection: target, id });
      if (task.flow_required && opts.flowParentId) {
        try {
          const parent = await getTask(opts.flowParentId).catch(() => null);
          if (parent && parent.collection !== target) {
            d.log(`Captured task ${id} is in ${target}, not the flow parent's collection ${parent.collection}; not attaching it to ${opts.flowParentId}`);
          } else {
            await attachImplementationChild(opts.flowParentId, id);
          }
        } catch (e) {
          d.log(`Could not attach captured task ${id} to flow ${opts.flowParentId}: ${e}`);
        }
      }
    } catch (e) {
      d.log(`Creating a captured task failed in ${target}: ${e}`);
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
  return { created, deferred, unrouted, overflow, written };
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
  const state: { followThroughError?: unknown; storeError?: unknown; openTasksError?: unknown; judged?: number } = {};
  try {
    const r = await runCapture(input, options, d, state);
    d.record({
      kind: 'turn', stored: r.stored, skipped: r.skipped, settled: r.settled?.length ?? 0, judged: state.judged ?? 0,
      ...(state.followThroughError !== undefined ? { followThroughError: state.followThroughError } : {}),
      ...(state.storeError !== undefined ? { storeError: state.storeError } : {}),
      ...(state.openTasksError !== undefined ? { openTasksError: state.openTasksError } : {}),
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
  state: { followThroughError?: unknown; storeError?: unknown; openTasksError?: unknown; judged?: number },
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

  let openTasks: ExtractorWorkContext['openTasks'];
  if (options.tasksEnabled || options.trackWork) {
    const tasks = await listTasks({ collection, includeComplete: false, includeUpcoming: true }).catch(e => {
      state.openTasksError = e;
      d.log(`Could not read open tasks for extraction in ${collection}: ${e}`);
      return [];
    });
    openTasks = tasks.map(t => ({ id: t.id, title: t.title, status: String(t.metadata.status ?? 'pending') }));
  }
  const workContext = openTasks?.length
    ? { ...(input.workContext ?? {}), openTasks }
    : input.workContext;

  const extractInput = {
    collection,
    userText: input.userText.slice(0, MAX_EXTRACT_CHARS),
    assistantText: input.assistantText.slice(0, MAX_EXTRACT_CHARS),
    ...(workContext ? { workContext } : {}),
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
  // A turn whose only tools are task bookkeeping or journaling has no
  // deliverable work to record. Ignore any supervisor judgement that treats
  // those actions as work, so it cannot close the primary or create a ledger
  // task. Follow-up tasks the extractor found in the turn's prose still go
  // through the normal task-candidate path.
  const bookkeepingOnly = workContext?.bookkeepingOnly ?? isBookkeepingOnlyTurn(workContext?.tools);
  if (bookkeepingOnly) {
    workCandidates = [];
    primaryVerdict = undefined;
  }
  if (!candidates.length && !taskCandidates.length && !workCandidates.length && !(primaryVerdict?.done && primaryVerdict.certain)) {
    if (settledNotice) d.log(`${settledNotice} [session ${sessionId}, turn ${turn}]`);
    return { stored: 0, skipped: 0, superseded: 0, ...(settled.length ? { settled, notice: settledNotice, written: settledWritten } : {}) };
  }

  let stored = 0;
  let skipped = 0;
  let superseded = 0;
  let demoted = 0;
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
      if (decision.demotes && await demoteForCandidate(collection, decision, r?.ids ?? [], d.log)) {
        demoted++;
        written.push({ collection, id: decision.demotes });
      }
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

  // Turn work already recorded by the supervisor must not also become a
  // second proposed task for the same title.
  const recordedIds = workResult
    ? [...new Set([...workResult.created, ...workResult.closed, ...workResult.claimed])]
    : [];
  let remainingTaskCandidates = taskCandidates;
  if (taskCandidates.length && recordedIds.length) {
    const recordedTitles = new Set<string>();
    for (const id of recordedIds) {
      const task = await getTask(id).catch(() => null);
      if (task) recordedTitles.add(normalizeTaskTitle(task.title));
    }
    remainingTaskCandidates = taskCandidates.filter(task => !recordedTitles.has(normalizeTaskTitle(task.title)));
  }

  const taskResult = remainingTaskCandidates.length
    ? await createCapturedTasks(collection, remainingTaskCandidates, {
      sessionId,
      turn,
      maxTasks: options.maxTasks ?? 5,
      dedupeDistance: options.taskDedupeDistance ?? 0.20,
      sourceMemoryIds: storedMemoryIds,
      create: options.deferTaskCreation !== true,
      ...(input.sessionFolder ? { sessionFolder: input.sessionFolder } : {}),
      requestText: input.userText,
      ...(input.workContext?.flow?.id ? { flowParentId: input.workContext.flow.id } : {}),
    }, d)
    : {
      created: [] as Array<{ id: string; title: string; collection?: string }>,
      deferred: [] as DeferredCaptureTask[],
      unrouted: [] as Array<{ title: string; reason: string }>,
      overflow: 0,
      written: [] as Array<{ collection: string; id: string }>,
    };
  written.push(...taskResult.written);

  let notice: string | undefined;
  const memoryNotice = stored > 0 || skipped > 0
    ? `Auto-captured ${stored} ${stored === 1 ? 'memory' : 'memories'} from last turn`
      + (superseded ? `, ${superseded} superseding stale ${superseded === 1 ? 'memory' : 'memories'}` : '')
      + (demoted ? `, ${demoted} marking an older ${demoted === 1 ? 'memory' : 'memories'} outdated` : '')
      + (skipped ? ` (${skipped} skipped as already known)` : '')
      + ` → \`${collection}\``
    : undefined;
  const createdWorkspaces = [...new Set(taskResult.created
    .map(task => task.collection)
    .filter((name): name is string => !!name && name !== collection))].sort();
  const createdNotice = taskResult.created.length
    ? `Created ${taskResult.created.length} ${taskResult.created.length === 1 ? 'task' : 'tasks'} from last turn`
      + (createdWorkspaces.length ? ` in workspace ${createdWorkspaces.map(name => `\`${name}\``).join(', ')}` : '')
      + (taskResult.overflow ? ` (${taskResult.overflow} more in the capture backlog)` : '')
    : undefined;
  const deferredNotice = taskResult.deferred.length
    ? `Deferred ${taskResult.deferred.length} ${taskResult.deferred.length === 1 ? 'task candidate' : 'task candidates'} to the parent`
    : undefined;
  const unroutedNotice = taskResult.unrouted.length
    ? `Could not route captured task(s) to an owning workspace: ${taskResult.unrouted.map(task => `"${task.title}" (${task.reason})`).join('; ')}. `
      + `Ask the user which workspace owns them; the details are saved in the capture backlog in \`${collection}\`.`
    : undefined;
  const taskNotice = [createdNotice, deferredNotice, unroutedNotice].filter(Boolean).join('. ') || undefined;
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
    ...(taskResult.deferred.length ? { deferredTasks: taskResult.deferred } : {}),
    ...(taskResult.unrouted.length ? { unrouted: taskResult.unrouted } : {}),
    ...(workResult ? { work: workResult } : {}),
    notice,
    ...(written.length ? { written } : {}),
  };
}
