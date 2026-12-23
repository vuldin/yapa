/**
 * Capture at the moment work closes. Completing a task, or setting it aside,
 * is when what was learned is freshest, so the same call records it:
 *
 *   learned          typed memories (findings, decisions, limitations,
 *                    questions, ideas), each linked to the task
 *   follow_ups       new tasks, noting the task they came from
 *   decision_needed  a choice only a person can make: recorded as a decision
 *                    that is needed, and the task waits on it at its stage
 *                    (`waits_on`), so the agent can take other work and a
 *                    ready task comes back to the queue once the decision is
 *                    recorded
 *
 * @module @yapa/core/tasks/close
 */
import { getDocumentsByIds, listCollections, patchDocument } from '../store/index.js';
import { withDocLock } from '../doc-lock.js';
import { isOpenTyped, normalizeTyped, type TypedFields } from '../memory/kinds.js';
import { storeMemory } from '../memory/store.js';
import { resolveWriteCollection } from '../sync/sentinel.js';
import { KEPT_AS_NOTE_REASON, keepsRecordsElsewhere, RecordsElsewhereError } from '../memory/records-elsewhere.js';
import { createTask, type TaskOptions } from './create.js';
import { checkSeriesUpdate, getTask, updateTask, type TaskUpdateContext, type TaskUpdateResult } from './update.js';
import { isRecurring, recurrenceChanges, recurrenceSentence, seriesZone } from './recurrence.js';
import { forgetMemory } from '../memory/forget.js';
import { metadataList } from '../metadata-adapter.js';
import { formatDuration, formatTaskDate, formatTaskDay } from './dates.js';
import type { CompleteResult } from './update.js';
import type { ReleaseResult } from './claim.js';
import { isTaskClosed, TaskStageError, type TaskResolution } from './status.js';

export interface LearnedItem extends TypedFields {
  content: string;
  tags?: string[];
}

export interface FollowUp {
  title: string;
  priority?: TaskOptions['priority'];
  tags?: string[];
  notes?: string;
  /** Default: the task's collection. */
  collection?: string;
}

export interface DecisionNeeded {
  /** The question, in a line the person can answer. */
  question: string;
  options: string[];
  recommendation?: string;
  /** Who decides (default: anyone). */
  owner?: string;
  /** Background the person needs, below the question. */
  context?: string;
}

export interface Recorded {
  memories: string[];
  follow_ups: string[];
  /** Learned items stored as notes: the collection keeps its records elsewhere. */
  kept_as_notes?: string[];
}

/** The reply sentence for learned items stored as notes (empty if none). */
export function keptAsNotesLine(r: Recorded | undefined): string {
  const ids = r?.kept_as_notes ?? [];
  return ids.length ? `Kept ${ids.join(', ')} as ${ids.length === 1 ? 'a note' : 'notes'}, without a kind: ${KEPT_AS_NOTE_REASON}.` : '';
}


/**
 * Validate everything first, then store: a bad item refuses the whole call
 * (TypedMemoryError) before the task or anything else changes.
 */
export function validateLearned(items: LearnedItem[] = []): void {
  for (const it of items) {
    if (!it.content?.trim()) throw new Error('each learned item needs content');
    const { content: _c, tags: _t, ...typed } = it;
    normalizeTyped(typed);
  }
}

/**
 * For a host tool acting for a session in `folder`: refuse follow-ups that
 * would create a new shared collection the folder may not create, before
 * anything is written (see resolveWriteCollection).
 */
export async function checkFollowUpCollections(followUps: FollowUp[] | undefined, folder: string): Promise<void> {
  for (const f of followUps ?? []) if (f.collection) await resolveWriteCollection(f.collection, { folder });
}

export async function recordForTask(
  task: { id: string; collection: string },
  input: { learned?: LearnedItem[]; follow_ups?: FollowUp[] },
): Promise<Recorded> {
  const out: Recorded = { memories: [], follow_ups: [] };
  for (const it of input.learned ?? []) {
    const { content, tags, ...typed } = it;
    const r = await storeMemory(content, {
      collection: task.collection,
      tags,
      typed: { ...typed, task_ids: [...new Set([task.id, ...(typed.task_ids ?? [])])] },
    });
    const id = r.ids.length > 1 ? String(r.ids[0]).replace(/-0$/, '') : r.ids[0];
    out.memories.push(id);
    if (r.kept_as_note) (out.kept_as_notes ??= []).push(id);
  }
  for (const f of input.follow_ups ?? []) {
    if (!f.title?.trim()) continue;
    const notes = [f.notes?.trim(), `From ${task.id}.`].filter(Boolean).join('\n');
    out.follow_ups.push(await createTask(f.title.trim(), { status: 'proposed', priority: f.priority, tags: f.tags, notes }, f.collection ?? task.collection));
  }
  return out;
}

/**
 * Record a decision only a person can make as a human-decision task, and make
 * the open task depend on that task; the stage and any held claim are kept.
 * The decision memory stays as the audit record. A second request for the
 * same question reuses the existing decision task, so one decision can gate
 * several tasks.
 */
export async function requestDecision(
  taskId: string,
  d: DecisionNeeded,
  ctx: TaskUpdateContext = {},
  extra: Record<string, any> = {},
): Promise<TaskUpdateResult & { decision: string; decision_memory: string }> {
  const task = await getTask(taskId);
  if (!task) throw new Error(`Task ${taskId} not found`);
  if (isTaskClosed(task.metadata)) {
    throw new TaskStageError('A closed task cannot wait on a decision; reopen it to intake or ready first');
  }
  if (!d.question?.trim()) throw new Error('decision_needed needs a question');
  const forbidden = ['status', 'paused', 'blockedReason', 'blockedNextActor']
    .filter(key => (extra as Record<string, unknown>)[key] !== undefined);
  if (forbidden.length) {
    throw new TaskStageError(`A decision request keeps the task's stage and claim; leave out ${forbidden.join(', ')} and update them separately`);
  }
  if (await keepsRecordsElsewhere(task.collection)) throw new RecordsElsewhereError(task.collection, 'decision_needed (a YAPA decision the task waits on)', 'pause the task (paused: true) with a blocked_reason that names the record');
  // An update that would be refused is refused before the decision is stored.
  recurrenceChanges(task.id, task.metadata, extra);
  await checkSeriesUpdate(task, extra);
  const { findOpenDecisionTask, ensureDecisionTaskForMemory } = await import('./decisions.js');
  const existing = await findOpenDecisionTask(task.collection, {
    question: d.question.trim(), options: d.options, ...(d.owner ? { owner: d.owner } : {}),
  });
  const existingTaskId = existing?.id;
  let memoryId = existing?.metadata.decision_needed?.memory_id
    ? String(existing.metadata.decision_needed.memory_id)
    : undefined;
  let storedMemory = false;
  let gateDecisionTask: string | undefined;
  let hadDecisionDependency = false;
  const content = [d.question.trim(), d.context?.trim()].filter(Boolean).join('\n\n');
  const typed = normalizeTyped({
    kind: 'decision', status: 'needed', options: d.options, task_ids: [task.id],
    ...(d.recommendation ? { recommendation: d.recommendation } : {}),
    ...(d.owner ? { owner: d.owner } : {}),
  });
  try {
    if (!memoryId) {
      const r = await storeMemory(content, { collection: task.collection, typed });
      memoryId = r.ids.length > 1 ? String(r.ids[0]).replace(/-0$/, '') : r.ids[0];
      storedMemory = true;
    }
    const gate = await ensureDecisionTaskForMemory(memoryId, {
      collection: task.collection,
      taskIds: [task.id],
      waitIds: [memoryId],
    });
    gateDecisionTask = gate.decisionTaskId ?? existingTaskId;
    if (!gateDecisionTask) throw new Error('Could not create a human-decision task for this decision');
    if (existingTaskId && gateDecisionTask === existingTaskId) {
      hadDecisionDependency = metadataList(task.metadata.depends_on).includes(gateDecisionTask);
    }
    if (!gate.linked.includes(task.id)) {
      const fresh = await getTask(task.id);
      if (!fresh || !metadataList(fresh.metadata.depends_on).includes(gateDecisionTask)) {
        const { addDependency } = await import('./dependencies.js');
        await addDependency(task.id, gateDecisionTask);
      }
    }
    let u: TaskUpdateResult;
    if (Object.keys(extra).length) {
      // The decision is now linked; extra edits must not replace it with a memory wait.
      u = await updateTask(task.id, { ...extra }, ctx);
    } else {
      const fresh = await getTask(task.id);
      if (!fresh) throw new Error(`Task ${taskId} not found`);
      u = { id: fresh.id, collection: fresh.collection, metadata: fresh.metadata, previousStatus: task.metadata.status };
    }
    return { ...u, decision: gateDecisionTask, decision_memory: memoryId };
  } catch (e) {
    // Refused after all (the task changed since the check above): keep no
    // decision memory or new decision task that no work waits on.
    if (storedMemory) await forgetMemory(memoryId!).catch(() => undefined);
    if (storedMemory && gateDecisionTask) {
      await withDocLock(task.collection, task.id, async () => {
        const [cur] = await getDocumentsByIds(task.collection, [task.id]);
        const ids = metadataList(cur?.metadata.memory_ids);
        if (ids.includes(memoryId!)) await patchDocument(task.collection, task.id, { memory_ids: ids.filter(x => x !== memoryId) });
      }).catch(() => undefined);
    }
    if (gateDecisionTask && !hadDecisionDependency) {
      const { removeDependency } = await import('./dependencies.js');
      await removeDependency(task.id, gateDecisionTask).catch(() => undefined);
    }
    if (!existingTaskId && gateDecisionTask) {
      const { closeTask } = await import('./update.js');
      const made = await getTask(gateDecisionTask).catch(() => null);
      if (made && !isTaskClosed(made.metadata)) {
        await closeTask(gateDecisionTask, {
          resolution: 'cancelled',
          reason: 'The decision request failed before the task could wait on it.',
        }, { actor: 'agent' }).catch(() => undefined);
      }
    }
    throw e;
  }
}

// ------------------------------------------------- what a task waits on

async function findMemory(id: string, prefer?: string): Promise<{ collection: string; metadata: Record<string, any> } | null> {
  const names = (await listCollections().catch(() => [])).map(c => c.name);
  const order = prefer ? [prefer, ...names.filter(n => n !== prefer)] : names;
  for (const name of order) {
    const [d] = await getDocumentsByIds(name, [id]).catch(() => []);
    if (d) return { collection: name, metadata: d.metadata };
    const [chunk] = await getDocumentsByIds(name, [`${id}-0`]).catch(() => []);
    if (chunk) return { collection: name, metadata: chunk.metadata };
  }
  return null;
}

export interface OpenWait {
  id: string;
  kind: string;
  status: string;
  owner?: string;
}

/**
 * The memories in `waits_on` that are still open (a superseded one is
 * followed to its replacement). A memory that can't be found doesn't hold the
 * task back: it may not have been pulled yet, or was deleted.
 */
export async function openWaits(metadata: Record<string, any>, collection?: string): Promise<OpenWait[]> {
  const out: OpenWait[] = [];
  for (const start of metadataList(metadata.waits_on)) {
    let id = start;
    let found = await findMemory(id, collection);
    for (let hops = 0; found?.metadata.archived === true && found.metadata.superseded_by && hops < 5; hops++) {
      id = String(found.metadata.superseded_by);
      found = await findMemory(id, found.collection);
    }
    if (found && isOpenTyped(found.metadata)) {
      out.push({ id, kind: found.metadata.kind, status: found.metadata.status, ...(found.metadata.owner ? { owner: String(found.metadata.owner) } : {}) });
    }
  }
  return out;
}

/**
 * Whether a person has settled the typed memory `id` (a decision accepted or
 * rejected, a question answered…), following supersedes like openWaits. Unlike
 * openWaits, a memory that can't be found counts as NOT settled: a missing
 * record (not pulled yet, or deleted) must never stand in for a person's answer.
 */
export async function isMemorySettled(id: string, collection?: string): Promise<boolean> {
  let current = id;
  let found = await findMemory(current, collection);
  for (let hops = 0; found?.metadata.archived === true && found.metadata.superseded_by && hops < 5; hops++) {
    current = String(found.metadata.superseded_by);
    found = await findMemory(current, found.collection);
  }
  return !!found && !!found.metadata.kind && !isOpenTyped(found.metadata);
}

export const describeWaits = (w: OpenWait[]) =>
  `waiting on ${w.map(x => `${x.kind} ${x.id} (${x.status}${x.owner ? `, for ${x.owner}` : ''})`).join(', ')}`;

/** The reply line when a task closes with nothing recorded for it. */
export function captureNudge(taskId: string, metadata: Record<string, any>, recorded?: Recorded): string | undefined {
  if (recorded?.memories.length || recorded?.follow_ups.length || metadataList(metadata.memory_ids).length) return undefined;
  return `Nothing was recorded for ${taskId}: if it produced a finding, a decision or a follow-up, record it (memory_store with task_ids: ["${taskId}"], or task_create).`;
}

// ------------------------------------------------- reply text
// Shared by the MCP tools, the DSH tools and the CLI.

/** What happened to a claim when its task left in_progress (`fullSession`: the holder's whole session id, for scripts). */
export function releaseText(r: ReleaseResult | undefined, opts: { fullSession?: boolean } = {}): string {
  if (!r) return '';
  if (r.kind === 'released') return 'Claim released.';
  if (r.kind === 'released_other') return `Claim released (it was held by your other session ${r.lease.holder.session}).`;
  if (r.kind === 'held_by_other') {
    // The whole session id: an abbreviated one gets copied back as a session name.
    void opts;
    return `Note: ${r.lease.holder.user} (session ${r.lease.holder.session}) still holds a claim on it.`;
  }
  if (r.kind === 'unshared') return `Release not shared (${r.reason}); the claim lapses on its own.`;
  return '';
}

/** What closing a task recorded, and the nudge when it recorded nothing. */
export function closeText(r: { recorded?: Recorded; nudge?: string }): string {
  return [
    r.recorded?.memories.length ? `Recorded ${r.recorded.memories.join(', ')}.` : '',
    r.recorded?.follow_ups.length ? `Follow-ups: ${r.recorded.follow_ups.join(', ')}.` : '',
    keptAsNotesLine(r.recorded),
    r.nudge ?? '',
  ].filter(Boolean).join('\n');
}

/**
 * "regenerated as X (recurring), due …, opens …" for a next occurrence the
 * completion created, "next occurrence X (already created)" for an open one
 * it found, or ''.
 */
export function nextOccurrenceText(result: CompleteResult): string {
  if (result.regeneratedId) {
    const tz = seriesZone(result.metadata ?? {});
    return `regenerated as ${result.regeneratedId} (recurring)${result.next ? `, due ${formatTaskDate(result.next.due_date, tz)}, opens ${formatTaskDay(result.next.opens_at, tz)}` : ''}`;
  }
  return result.existingNext ? `next occurrence ${result.existingNext} (already created)` : '';
}

/**
 * The reply to a completion: the next occurrence of a recurring task, the
 * claim release, what was recorded. With `seriesChanged` (recurrence fields
 * changed in the same call), what the series does now.
 */
export function completedText(id: string, result: CompleteResult, opts: { durationMinutes?: number; seriesChanged?: boolean } = {}): string {
  let text = `Completed task ${id}`;
  if (opts.durationMinutes != null) text += ` (effort: ${formatDuration(opts.durationMinutes)})`;
  const next = nextOccurrenceText(result);
  if (next) text += ` → ${next}`;
  const lines = [text];
  if (opts.seriesChanged && result.metadata) {
    lines.push(isRecurring(result.metadata) ? `${recurrenceSentence(result.metadata)}.` : 'Series stopped: no next occurrence.');
  }
  if (result.claimNote) lines.push(result.claimNote);
  if (result.resolvedFindings?.length) lines.push(`Resolved finding(s) that led to it: ${result.resolvedFindings.join(', ')}.`);
  if (result.verificationWarning) lines.push(result.verificationWarning);
  if (result.dependencyWarning) lines.push(result.dependencyWarning);
  lines.push(releaseText(result.release), closeText(result));
  return lines.filter(Boolean).join('\n');
}

/**
 * The reply to a non-done closure, shared by the MCP, DSH and CLI tool
 * surfaces. The duplicate/superseded link is the primary fact; an optional
 * reason follows it.
 */
export function closedTaskText(
  id: string,
  result: { resolution: TaskResolution; metadata?: Record<string, any>; release?: ReleaseResult; recorded?: Recorded },
): string {
  const r = result.resolution;
  const m = result.metadata ?? {};
  const link = r === 'duplicate' ? m.duplicate_of : r === 'superseded' ? m.superseded_by : undefined;
  let head = r === 'duplicate'
    ? `Closed task ${id} as a duplicate of ${link}`
    : r === 'superseded'
      ? `Closed task ${id} as superseded by ${link}`
      : `Closed task ${id} as cancelled`;
  if (m.close_reason) head += `: ${m.close_reason}`;
  return [head, releaseText(result.release), closeText({ recorded: result.recorded })].filter(Boolean).join('\n');
}
