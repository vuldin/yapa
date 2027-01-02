/**
 * Apply the turn extractor's work items to the task ledger.
 *
 * The supervisor only acts on tasks this session owns (their
 * `created_by_session` is the session id): it claims in-progress work, closes
 * work only when the extractor called it certain, and records completed work
 * that had no task as a closed ledger entry. Doubtful work stays open. It
 * never deletes, and an unowned task that already covers the same work is
 * left alone rather than mutated.
 */
import type { ExtractedPrimary, ExtractedWork } from '../curation/extractor.js';
import { createTaskWithMetadata } from './create.js';
import { TaskClaimedError } from './claim.js';
import { closeTask, getTask, updateTask, type CloseResult, type TaskResult, type TaskUpdateContext } from './update.js';
import { isTaskClosed } from './status.js';
import { fillReadyFieldsDeterministic } from './ready-fields.js';
import { attachImplementationChild } from '../flows/workstream.js';

const log = (msg: string) => process.stderr.write(`[yapa] ${msg}\n`);

export interface WorkApplyOptions {
  /** Turn number for the provenance note. */
  turn?: number;
  /** Existing tasks the host presented to the extractor (the matched/primary task included). */
  allowTaskIds?: string[];
  /** The session's umbrella task, and the extractor's verdict on whether this turn finished it. */
  primaryTaskId?: string;
  primary?: ExtractedPrimary;
  /** Tasks created during this turn; creation is not completion, so they are not auto-closed from this turn. */
  createdThisTurn?: string[];
  /** Active workstream parent; flow_required work items are attached as blocking children. */
  flowParentId?: string;
}

export interface WorkApplyResult {
  created: string[];
  closed: string[];
  claimed: string[];
  skipped: number;
  /** Documents written, for the caller's immediate sync push. */
  written: Array<{ collection: string; id: string }>;
}

const ownedBy = (task: TaskResult, sessionId: string) => task.metadata.created_by_session === sessionId;

/**
 * Complete a task from the supervisor with evidence. The completion is marked
 * as verified through the lane in the same write (ordinary tasks get
 * `verifying_at`; a program parent has no lane of its own), so no half-moved
 * verifying task can be left behind when a later gate refuses the close.
 */
export async function completeSupervisedTask(
  id: string,
  options: { reason: string; evidence: string },
  ctx: TaskUpdateContext = {},
): Promise<CloseResult> {
  return closeTask(id, { resolution: 'done', reason: options.reason, evidence: options.evidence }, { ...ctx, verifiedBySupervisor: true });
}

function workNotes(item: ExtractedWork, sessionId: string, turn?: number): string {
  return [
    item.notes?.trim(),
    item.evidence?.trim() ? `Evidence: ${item.evidence.trim()}` : undefined,
    `Tracked by the task supervisor from session ${sessionId}${turn ? `, turn ${turn}` : ''}.`,
    item.state === 'done' && !item.certain ? 'Completion was not certain; left open for verification.' : undefined,
  ].filter(Boolean).join('\n\n');
}

function workTags(item: ExtractedWork): string[] {
  // These are internal markers; an item cannot claim them by tagging itself.
  const reserved = new Set(['supervisor', 'auto', 'ledger']);
  return [...new Set([
    'supervisor',
    'auto',
    ...(item.state === 'done' && item.certain ? ['ledger'] : []),
    ...item.tags.filter(tag => !reserved.has(tag)),
  ])];
}

/**
 * Apply `work` for a session. Every mutation is gated by ownership or by
 * creation from this call; a task that belongs to someone else is counted as
 * skipped and never modified.
 */
export async function applyWorkItems(
  collection: string,
  sessionId: string,
  work: readonly ExtractedWork[],
  opts: WorkApplyOptions = {},
): Promise<WorkApplyResult> {
  const out: WorkApplyResult = { created: [], closed: [], claimed: [], skipped: 0, written: [] };
  const ctx = { session: sessionId, actor: 'supervisor' as const };
  const allowed = new Set(opts.allowTaskIds ?? []);
  const fresh = new Set(opts.createdThisTurn ?? []);
  const mayMutate = (task: TaskResult) => ownedBy(task, sessionId) || allowed.has(task.id);

  /**
   * Accept a proposed task through the normal intake path (definition of ready
   * and spec admission) before starting or completing it. Returns the task as
   * it is now, or null when admission refused (it stays proposed with its gate).
   */
  const acceptIfProposed = async (task: TaskResult): Promise<TaskResult | null> => {
    if (task.metadata.status !== 'proposed') return task;
    try {
      await updateTask(task.id, { status: 'pending' }, ctx);
      return (await getTask(task.id)) ?? task;
    } catch (e) {
      out.skipped++;
      log(`Task supervisor left ${task.id} proposed: ${e instanceof Error ? e.message : e}`);
      return null;
    }
  };

  const applyToTask = async (task: TaskResult, item: ExtractedWork): Promise<void> => {
    if (isTaskClosed(task.metadata)) return;
    const unfinishedWork = item.state === 'in_progress' || (item.state === 'done' && !item.certain);
    const finishedWork = item.state === 'done' && item.certain;
    // A proposed task is accepted through the normal intake path (definition
    // of ready and spec admission) before the supervisor starts or completes
    // it; when admission refuses, the task stays proposed with its gate.
    if (task.metadata.status === 'proposed' && (unfinishedWork || finishedWork) && !(finishedWork && fresh.has(task.id))) {
      const accepted = await acceptIfProposed(task);
      if (!accepted) return;
      task = accepted;
    }
    if (finishedWork) {
      if (fresh.has(task.id)) {
        out.skipped++;
        log(`Task supervisor: not auto-closing ${task.id} from a same-turn work item (created this turn).`);
        return;
      }
      const reason = item.evidence?.trim() || item.notes?.trim() || 'Completed work confirmed by the session supervisor.';
      const closed = await completeSupervisedTask(task.id, { reason, evidence: reason }, ctx);
      if (closed.verificationWarning) log(`Task supervisor: ${closed.verificationWarning}`);
      out.closed.push(task.id);
      out.written.push({ collection, id: task.id });
      return;
    }
    // In-progress and doubtful-done work is already part of this session:
    // claim it once it is admitted (accepted above when it was proposed).
    // Certain completion was closed above; planned work stays in intake until
    // it actually starts.
    if (unfinishedWork && task.metadata.status === 'pending') {
      try {
        await updateTask(task.id, { status: 'in_progress' }, ctx);
        out.claimed.push(task.id);
        out.written.push({ collection, id: task.id });
      } catch (e) {
        // A refused claim (held elsewhere, or a claim-time spec check that
        // cannot admit it) leaves the task as it is, never silently.
        out.skipped++;
        log(`Task supervisor could not claim ${task.id}: ${e instanceof Error ? e.message : e}`);
      }
    }
  };

  const attachFlowChild = async (task: TaskResult, item: ExtractedWork): Promise<void> => {
    if (!item.flow_required || !opts.flowParentId || isTaskClosed(task.metadata)) return;
    const parent = await getTask(opts.flowParentId).catch(() => null);
    if (!parent || isTaskClosed(parent.metadata)) {
      log(`Task supervisor skipped attaching ${task.id} to closed or missing flow ${opts.flowParentId}.`);
      return;
    }
    try {
      await attachImplementationChild(opts.flowParentId, task.id);
    } catch (e) {
      log(`Task supervisor could not attach ${task.id} to flow ${opts.flowParentId}: ${e}`);
    }
  };

  for (const item of work) {
    const title = item.title.trim();
    if (!title) {
      out.skipped++;
      continue;
    }
    try {
      if (item.task_id) {
        const task = await getTask(item.task_id);
        if (!task || task.collection !== collection || !mayMutate(task)) {
          out.skipped++;
          continue;
        }
        await attachFlowChild(task, item);
        await applyToTask(task, item);
        continue;
      }
      const ledger = item.state === 'done' && item.certain;
      const plannedReady = ledger
        ? undefined
        : fillReadyFieldsDeterministic({
            title,
            notes: item.notes ?? item.evidence,
            value: item.value,
            acceptance: item.acceptance,
            size_hint: item.size_hint,
            non_goals: item.non_goals,
          });
      const made = await createTaskWithMetadata(title, {
        // Completed-and-certain work with no task is a ledger entry, not a
        // proposal; it still carries a minimal definition of ready and is
        // closed below. Planned or in-progress work starts in intake.
        ...(ledger
          ? {
              status: 'pending' as const,
              value: item.notes?.trim() || title,
              acceptance: item.evidence?.trim() || 'The session supervisor recorded this work as complete.',
              non_goals: 'No further work; this is a completed ledger entry.',
              size_hint: 'completed in this session',
            }
          : {
              status: 'proposed' as const,
              value: plannedReady!.value,
              acceptance: plannedReady!.acceptance,
              size_hint: plannedReady!.size_hint,
              ...(plannedReady!.non_goals ? { non_goals: plannedReady!.non_goals } : {}),
            }),
        ...(item.priority ? { priority: item.priority } : {}),
        tags: workTags(item),
        notes: workNotes(item, sessionId, opts.turn),
        created_by_session: sessionId,
        created_by_actor: 'supervisor',
      }, collection);
      if (made.created) {
        out.created.push(made.id);
        out.written.push({ collection, id: made.id });
      }
      const task = await getTask(made.id);
      if (!task) {
        out.skipped++;
        continue;
      }
      // Dedupe can return an existing open task. Never mutate one this
      // session does not own; the call only created/skipped, it did not
      // preserve someone else's work.
      if (!made.created && !mayMutate(task)) {
        out.skipped++;
        continue;
      }
      await attachFlowChild(task, item);
      await applyToTask(task, item);
    } catch (e) {
      out.skipped++;
      log(`Task supervisor work item "${title}" failed: ${e}`);
    }
  }
  if (opts.primary?.done && opts.primary.certain && opts.primaryTaskId && !fresh.has(opts.primaryTaskId)) {
    try {
      const found = await getTask(opts.primaryTaskId);
      const task = found && found.collection === collection && mayMutate(found) && !isTaskClosed(found.metadata) && !out.closed.includes(found.id)
        ? await acceptIfProposed(found)
        : null;
      if (task) {
        const reason = opts.primary.evidence?.trim() || 'The session supervisor marked the primary task complete.';
        await completeSupervisedTask(task.id, { reason, evidence: reason }, ctx);
        out.closed.push(task.id);
        out.written.push({ collection, id: task.id });
      }
    } catch (e) {
      out.skipped++;
      log(`Task supervisor could not close the primary task ${opts.primaryTaskId}: ${e}`);
    }
  }
  return out;
}
