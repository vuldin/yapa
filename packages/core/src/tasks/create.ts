import { getConfig } from '../config.js';
import { addDocument, getOrCreateCollection, getDocumentsByFilter, getDocumentsByIds, listCollections } from '../store/index.js';
import { getSyncBackend, isSyncConfigured, resolveSyncUsername } from '../sync/backend.js';
import { resolveWriteCollection } from '../sync/sentinel.js';
import { coordinatedLocally, localCoordination } from '../sync/coordination.js';
import { withDocLock } from '../doc-lock.js';
import { checkInterval, checkLeadDays, DEFAULT_LEAD_DAYS, isRecurrencePattern, localZone, opensAt, RecurrenceError, RECURRENCE_PATTERNS, todayDue, type RecurrencePattern } from './recurrence.js';
import {
  EXPERIMENT_OUTCOMES, TASK_RESOLUTIONS, TASK_TYPES, TaskDefinitionOfReadyError, TaskExperimentError, TaskResolutionError,
  missingDefinitionOfReady, missingExperimentDefinition, isProgramTask, type ExperimentOutcome, type TaskResolution, type TaskType,
  TASK_FLOW_KINDS, TASK_FLOW_PHASES, TASK_FLOW_ROLES, TaskFlowError,
  type TaskFlowKind, type TaskFlowPhase, type TaskFlowRole,
} from './status.js';
import { findDuplicateTask } from './duplicates.js';
import { completeProposedReadyFields } from './ready-fields.js';
import { recordImpact } from '../impact/ledger.js';
import type { FlowBrief } from '../flows/brief.js';

/** Who is creating the task, for the impact ledger (never used for behavior). */
function taskSource(options: TaskOptions, opts: CreateTaskOptions): string {
  if (options.created_by_actor) return options.created_by_actor;
  if (opts.exactCollection || options.previous_occurrence) return 'recurrence';
  const tags = Array.isArray(options.tags) ? options.tags : [];
  if (tags.includes('capture')) return 'capture';
  if (tags.includes('supervisor')) return 'supervisor';
  return 'agent';
}


export type TaskStatus = 'proposed' | 'pending' | 'in_progress' | 'verifying' | 'blocked' | 'complete';
export type TaskPriority = 'critical' | 'high' | 'medium' | 'low';

export interface TaskOptions {
  status?: TaskStatus;
  priority?: TaskPriority;
  /** Ordinary delivery work (default) or a timeboxed experiment/spike. */
  task_type?: TaskType;
  /** A program/flow parent tracker (not work; never offered by the ready queue). */
  program?: boolean;
  /** The flow this task belongs to (a workstream parent, or a role child). */
  flow_kind?: TaskFlowKind;
  /** Idempotency key for a flow parent (one open flow per key). */
  flow_key?: string;
  /** This task's role in its flow: implementation, documentation, tests or verification. */
  flow_role?: TaskFlowRole;
  /** A flow parent's phase; final children wait while it is plan. */
  flow_phase?: TaskFlowPhase;
  /** The parent flow's collected brief (outcome, acceptance, scope, constraints, access, human-only actions). */
  flow_brief?: FlowBrief;
  /** Experiment: what the spike is testing. */
  hypothesis?: string;
  /** Experiment: the condition that ends the spike without adopting it. */
  discard_criteria?: string;
  /** Experiment: how it ended, recorded when it is completed. */
  outcome?: ExperimentOutcome;
  due_date?: number;
  /** Epoch seconds when a session last verified this task still reflects reality (backlog reconciliation). */
  reviewed_at?: number;
  /** Optional commit/tree checked when the task was last reviewed. */
  verified_commit?: string;
  tags?: string[];
  notes?: string;
  /** Definition of ready: the problem/why this is worth doing. */
  value?: string;
  /** Definition of ready: the check that proves the work is done. */
  acceptance?: string;
  /** Explicit exclusions; recommended, and important when scope is being refused. */
  non_goals?: string;
  /** Definition of ready: a size hint, e.g. "<= 1 day". */
  size_hint?: string;
  /** Definition of done: the evidence that proves the acceptance check. */
  evidence?: string;
  /** When the task entered the verification lane. */
  verifying_at?: number;
  /** When the acceptance evidence was verified. */
  verified_at?: number;
  verified_by_actor?: string;
  verified_by_session?: string;
  customer?: string;
  project?: string;
  depends_on?: string[];
  blocks?: string[];
  /** Implied by recurrence_pattern. */
  is_recurring?: boolean;
  recurrence_pattern?: RecurrencePattern;
  /** Every N periods (default 1). */
  recurrence_interval?: number;
  /** Due date of the series' first occurrence (default: this task's due date). */
  recurrence_anchor?: number;
  /** Days before the due day the occurrence opens (default by pattern). */
  lead_days?: number;
  /** The notes each new occurrence starts with (default: notes). */
  recurrence_notes?: string;
  /** Id of the series' first task (default: this task). */
  recurrence_series?: string;
  /** Id of the occurrence this one follows. */
  previous_occurrence?: string;
  /** IANA zone the series' slots are counted in (default: this machine's). */
  recurrence_tz?: string;
  salience?: number;
  duration_minutes?: number;
  completed_at?: number;
  /** Soft scope: what the task touches. The ready queue ranks tasks near live claims last. */
  claim_scope?: string[];
  /** Memories that informed this task, kept linked for later context. */
  memory_ids?: string[];
  /** Decisions or tasks this task waits on. */
  waits_on?: string[];
  /** Who created it, for the audit trail (the DSH agent session, supervisor, capture, ...). */
  created_by_session?: string;
  created_by_actor?: string;
  /** A task created already closed (a ledger entry); requires status `complete`. */
  resolution?: TaskResolution;
  closed_at?: number;
  closed_by_session?: string;
  closed_by_actor?: string;
  close_reason?: string;
  duplicate_of?: string;
  superseded_by?: string;
}

/** A similar open task already exists in the collection: creation returned it instead of making a copy. */
export interface ExistingTaskMatch {
  id: string;
  title: string;
  match: 'title' | 'similar';
  distance?: number;
}

export interface CreatedTaskResult {
  id: string;
  collection: string;
  metadata: Record<string, any>;
  /** False when an open task already covered this work and was returned instead. */
  created: boolean;
  existing?: ExistingTaskMatch;
}

export interface CreateTaskOptions {
  /** Start at this id (a recurrence successor); also disables dedupe. */
  id?: string;
  /** Write to the named collection exactly, without following a merge redirect. */
  exactCollection?: boolean;
  /** Create a separate task even when an open one looks like the same work. */
  allowDuplicate?: boolean;
  /** Cosine distance override; default CAPTURE_TASK_DEDUPE_DISTANCE. */
  dedupeDistance?: number;
}

/** The per-collection lock that makes dedupe + write one step across sessions/processes. */
const TASK_CREATE_LOCK = '__task_create__';

const PRIORITY_SALIENCE: Record<string, number> = {
  critical: 3.0,
  high: 2.5,
  medium: 2.0,
  low: 1.5,
};

/**
 * Get next sequential task ID for user. Format: {username}-{n}. `localOnly`
 * skips the remote database lookups (a retry after a taken id: the remote database, if it
 * answered, would have skipped it already, and if it didn't, asking again
 * only costs another timeout).
 */
export async function getNextTaskId(floor = 0, localOnly = false): Promise<string> {
  // With the remote database, ids must carry the server-assigned username
  // (from the Google account); learn it first, bounded like the remote max.
  if (isSyncConfigured() && !localOnly) {
    await Promise.race([
      resolveSyncUsername(),
      new Promise<void>(resolve => setTimeout(resolve, 3000).unref()),
    ]).catch(() => undefined);
  }
  const collections = await listCollections();
  let maxId = floor;

  for (const collection of collections) {
    try {
      const tasks = await getDocumentsByFilter(collection.name, { type: 'task' }, 1000);
      for (const task of tasks) {
        const match = task.id.match(new RegExp(`^${getConfig().USERNAME}-(\\d+)$`));
        if (match) {
          maxId = Math.max(maxId, parseInt(match[1]));
        }
      }
    } catch {
      continue;
    }
  }

  // The remote database hands out task numbers from one atomic per-user counter,
  // floored by this store's max and its own, so two sessions (or machines)
  // of one user never mint the same id. Bounded like the lookups above.
  if (isSyncConfigured() && !localOnly) {
    try {
      const backend = await getSyncBackend();
      if (backend?.coordination) {
        const id = await Promise.race([
          backend.coordination.nextTaskId(maxId),
          new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), 3000).unref()),
        ]);
        if (id && id.startsWith(`${getConfig().USERNAME}-`)) return id;
      }
    } catch {
      // older service or offline: fall back to max + 1 below
    }
  }

  // Fallback: a wiped store, or this user's other machine, may already have
  // used higher numbers on the shared database; reusing one would overwrite
  // that task remotely. Best-effort: an unreachable remote falls back to local
  // numbering (push still refuses to overwrite a different task, see sync/push.ts).
  if (isSyncConfigured() && !localOnly) {
    try {
      const backend = await getSyncBackend();
      const remote = !backend ? 0 : await Promise.race([
        backend.maxTaskNumber(),
        new Promise<number>(resolve => setTimeout(() => resolve(0), 3000).unref()),
      ]);
      maxId = Math.max(maxId, remote);
    } catch {
      // fall back to local numbering
    }
  }

  // This machine's counter (sync/local-coordination.ts), floored by every
  // number seen: two sessions here never get the same id, online or not.
  try {
    const id = await localCoordination().nextTaskId(maxId);
    if (id.startsWith(`${getConfig().USERNAME}-`)) return id;
  } catch {
    // coordination state busy or unreadable: plain max + 1
  }
  return `${getConfig().USERNAME}-${maxId + 1}`;
}

/** Is `id` already a document in any collection? (an older YAPA process, or another machine offline, may have used it) */
async function idTaken(id: string): Promise<boolean> {
  for (const c of await listCollections().catch(() => [])) {
    try {
      if ((await getDocumentsByIds(c.name, [id])).length) return true;
    } catch {
      // unreadable collection: not evidence either way
    }
  }
  return false;
}

const ID_ATTEMPTS = 5;

/** A task id no document uses yet: getNextTaskId, skipping any number found taken. */
export async function freshTaskId(localOnly = false): Promise<string> {
  let floor = 0;
  let id = await getNextTaskId(0, localOnly);
  for (let i = 1; i < ID_ATTEMPTS && (await idTaken(id)); i++) {
    floor = Math.max(floor, Number(id.slice(id.lastIndexOf('-') + 1)) || 0);
    id = await getNextTaskId(floor, true);
  }
  return id;
}

/** Create a new task. Returns the task ID. */
export async function createTask(
  title: string,
  options: TaskOptions = {},
  requested: string = 'global',
  opts: CreateTaskOptions = {},
): Promise<string> {
  return (await createTaskWithMetadata(title, options, requested, opts)).id;
}

/**
 * createTask, returning the collection it was written to and the metadata it
 * wrote. It never writes over a document: an id found taken (checked and
 * written under the id's lock) moves on to the next free one, so `opts.id`
 * is where it starts.
 */
export async function createTaskWithMetadata(
  title: string,
  options: TaskOptions = {},
  requested: string = 'global',
  opts: CreateTaskOptions = {},
): Promise<CreatedTaskResult> {
  if (options.is_recurring === false && options.recurrence_pattern !== undefined) {
    throw new RecurrenceError('is_recurring false contradicts recurrence_pattern: leave one of them out');
  }
  const recurring = options.is_recurring ?? options.recurrence_pattern !== undefined;
  if (!recurring && (options.recurrence_interval !== undefined || options.lead_days !== undefined)) {
    throw new RecurrenceError('recurrence_interval and lead_days need a recurrence_pattern');
  }
  if (recurring && !isRecurrencePattern(options.recurrence_pattern)) {
    throw new RecurrenceError(`A recurring task needs recurrence_pattern: one of ${RECURRENCE_PATTERNS.join(', ')}`);
  }
  if (recurring && options.recurrence_interval !== undefined) checkInterval(options.recurrence_interval);
  if (recurring && options.lead_days !== undefined) checkLeadDays(options.lead_days);
  if (options.resolution !== undefined) {
    if (options.status !== 'complete') throw new TaskResolutionError('a task resolution requires status complete');
    if (!TASK_RESOLUTIONS.includes(options.resolution)) throw new TaskResolutionError(`unknown task resolution: ${options.resolution}`);
    if (options.resolution === 'duplicate' && !options.duplicate_of?.trim()) throw new TaskResolutionError('resolution duplicate needs duplicate_of: the task that stays');
    if (options.resolution === 'superseded' && !options.superseded_by?.trim()) throw new TaskResolutionError('resolution superseded needs superseded_by: the task that replaces it');
    if ((options.duplicate_of || options.superseded_by) && !options.resolution) throw new TaskResolutionError('duplicate_of/superseded_by need a resolution');
    if (options.resolution !== 'duplicate' && options.duplicate_of) throw new TaskResolutionError('duplicate_of goes with resolution duplicate');
    if (options.resolution !== 'superseded' && options.superseded_by) throw new TaskResolutionError('superseded_by goes with resolution superseded');
    if (options.resolution === 'cancelled' && !options.close_reason?.trim()) throw new TaskResolutionError('resolution cancelled needs close_reason');
  }
  if (options.task_type !== undefined && !TASK_TYPES.includes(options.task_type)) {
    throw new TaskExperimentError(`task_type must be one of ${TASK_TYPES.join(', ')}`);
  }
  if (options.flow_kind !== undefined && !TASK_FLOW_KINDS.includes(options.flow_kind)) {
    throw new TaskFlowError(`flow_kind must be one of ${TASK_FLOW_KINDS.join(', ')}`);
  }
  if (options.flow_role !== undefined && !TASK_FLOW_ROLES.includes(options.flow_role)) {
    throw new TaskFlowError(`flow_role must be one of ${TASK_FLOW_ROLES.join(', ')}`);
  }
  if (options.flow_phase !== undefined && !TASK_FLOW_PHASES.includes(options.flow_phase)) {
    throw new TaskFlowError(`flow_phase must be one of ${TASK_FLOW_PHASES.join(', ')}`);
  }
  if (options.outcome !== undefined && !EXPERIMENT_OUTCOMES.includes(options.outcome)) {
    throw new TaskExperimentError(`outcome must be one of ${EXPERIMENT_OUTCOMES.join(', ')}`);
  }
  // Creating a task ready is accepting it into the ready queue; that is only
  // allowed with the definition-of-ready fields. The ordinary no-status
  // create remains the legacy explicit-ready path for callers that predate
  // the intake gate.
  if (options.status === 'pending' || options.status === 'in_progress' || options.status === 'verifying') {
    const missing = missingDefinitionOfReady(options as Record<string, any>);
    if (missing.length) throw new TaskDefinitionOfReadyError(missing);
  }
  // Experiments carry their own specification once they leave intake.
  const nonDoneClose = options.status === 'complete' && options.resolution !== undefined && options.resolution !== 'done';
  if (options.task_type === 'experiment' && options.status !== 'proposed' && !nonDoneClose) {
    const missing = missingExperimentDefinition(options as Record<string, any>);
    if (missing.length) throw new TaskExperimentError(`An experiment needs ${missing.join(' and ')} before it can be ready or worked.`);
  }
  if ((options.duplicate_of || options.superseded_by) && options.status !== 'complete') throw new TaskResolutionError('duplicate_of/superseded_by require a closed task');
  if ((options.duplicate_of || options.superseded_by) && !options.resolution) throw new TaskResolutionError('duplicate_of/superseded_by need a resolution');
  // Proposed intake must carry a complete, reviewable definition of ready so
  // the card can accept it in one step. Existing fields win; missing ones are
  // suggested by the auxiliary LLM where available, then filled
  // deterministically so creation never blocks on the model.
  if (options.status === 'proposed') {
    const fields = await completeProposedReadyFields({
      title,
      notes: options.notes,
      priority: options.priority,
      tags: options.tags,
      task_type: options.task_type,
      value: options.value,
      acceptance: options.acceptance,
      size_hint: options.size_hint,
      non_goals: options.non_goals,
      hypothesis: options.hypothesis,
      discard_criteria: options.discard_criteria,
    });
    options = {
      ...options,
      value: fields.value,
      acceptance: fields.acceptance,
      size_hint: fields.size_hint,
      ...(fields.non_goals ? { non_goals: fields.non_goals } : {}),
      ...(fields.hypothesis ? { hypothesis: fields.hypothesis } : {}),
      ...(fields.discard_criteria ? { discard_criteria: fields.discard_criteria } : {}),
    };
  }
  // A collection merged away here is followed, never recreated (exactCollection: written where asked, as a successor is).
  const { collection } = opts.exactCollection ? { collection: requested } : await resolveWriteCollection(requested);
  await getOrCreateCollection(collection);
  const dedupe = !opts.id && !opts.exactCollection && opts.allowDuplicate !== true
    && options.status !== 'complete' && options.resolution === undefined;

  const create = async (): Promise<CreatedTaskResult> => {
    if (dedupe) {
      const duplicate = await findDuplicateTask(collection, title, { distance: opts.dedupeDistance });
      if (duplicate) {
        return {
          id: duplicate.id,
          collection,
          metadata: duplicate.metadata,
          created: false,
          existing: {
            id: duplicate.id,
            title: duplicate.title,
            match: duplicate.match,
            ...(duplicate.distance !== undefined ? { distance: duplicate.distance } : {}),
          },
        };
      }
    }
    // A task in a local-only collection never leaves this machine, so its id
    // stays local too; a retry for a taken id stays local in every collection.
    let id = opts.id ?? await freshTaskId(coordinatedLocally(collection));
    for (let attempt = 1; ; attempt++) {
      const at = id;
      const made = await withDocLock(collection, at, async () =>
        (await getDocumentsByIds(collection, [at])).length ? undefined : writeTask(collection, at, title, options, recurring));
      if (made) return { ...made, created: true };
      if (attempt >= ID_ATTEMPTS) throw new TaskIdTakenError(at);
      id = await localFreeTaskId(Number(at.slice(at.lastIndexOf('-') + 1)) || 0);
    }
  };

  // Duplicate check and creation are one step: two sessions creating the same
  // work cannot both pass the check. (Forced/successor creates skip this lock.)
  const result = dedupe ? await withDocLock(collection, TASK_CREATE_LOCK, create) : await create();
  if (!result.created) {
    recordImpact({ kind: 'task.deduped', collection, source: taskSource(options, opts) });
  } else {
    recordImpact({
      kind: 'task.created', collection, source: taskSource(options, opts),
      priority: result.metadata.priority,
      ...(result.metadata.task_type ? { task_type: String(result.metadata.task_type) } : {}),
      ...(isProgramTask(result.metadata) ? { program: true } : {}),
    });
    if (options.status === 'in_progress') {
      recordImpact({
        kind: 'task.started', collection, source: taskSource(options, opts), wait_seconds: 0,
        ...(isProgramTask(result.metadata) ? { program: true } : {}),
      });
    } else if (options.status === 'blocked') {
      recordImpact({
        kind: 'task.blocked', collection, source: taskSource(options, opts), from: 'new',
        ...(isProgramTask(result.metadata) ? { program: true } : {}),
      });
    }
    // A ledger entry created already closed (status complete) counts as a close too.
    if (options.status === 'complete') {
      recordImpact({
        kind: 'task.closed', collection,
        resolution: options.resolution ?? 'done',
        source: options.closed_by_actor ?? options.created_by_actor ?? 'agent',
        age_seconds: 0,
        ...(result.metadata.task_type ? { task_type: String(result.metadata.task_type) } : {}),
        ...(isProgramTask(result.metadata) ? { program: true } : {}),
      });
    }
  }
  return result;
}

/**
 * The next task id above `floor` that no local collection uses, without
 * asking the remote database (for use under a lock). The id is checked under
 * its own lock again when written.
 */
export async function localFreeTaskId(floor = 0): Promise<string> {
  let id = await getNextTaskId(floor, true);
  for (let i = 1; i < ID_ATTEMPTS && (await idTaken(id)); i++) id = await getNextTaskId(Number(id.slice(id.lastIndexOf('-') + 1)) || 0, true);
  return id;
}

/** No free id was found after ID_ATTEMPTS tries. */
export class TaskIdTakenError extends Error {
  constructor(readonly id: string) {
    super(`task id ${id} is already taken`);
  }
}

async function writeTask(collection: string, id: string, title: string, options: TaskOptions, recurring: boolean) {
  const now = Math.floor(Date.now() / 1000);

  const metadata: Record<string, any> = {
    type: 'task',
    id,
    username: getConfig().USERNAME,
    title,
    notes: options.notes ?? '',
    tags: options.tags ?? [],
    status: options.status ?? 'pending',
    priority: options.priority ?? 'medium',
    ...(options.task_type !== undefined ? { task_type: options.task_type } : {}),
    ...(options.program ? { program: true } : {}),
    ...(options.flow_kind !== undefined ? { flow_kind: options.flow_kind } : {}),
    ...(options.flow_key !== undefined ? { flow_key: options.flow_key } : {}),
    ...(options.flow_role !== undefined ? { flow_role: options.flow_role } : {}),
    ...(options.flow_phase !== undefined ? { flow_phase: options.flow_phase } : {}),
    ...(options.flow_brief !== undefined ? { flow_brief: options.flow_brief } : {}),
    ...(options.hypothesis !== undefined ? { hypothesis: options.hypothesis } : {}),
    ...(options.discard_criteria !== undefined ? { discard_criteria: options.discard_criteria } : {}),
    ...(options.outcome !== undefined ? { outcome: options.outcome } : {}),
    ...(options.value !== undefined ? { value: options.value } : {}),
    ...(options.acceptance !== undefined ? { acceptance: options.acceptance } : {}),
    ...(options.non_goals !== undefined ? { non_goals: options.non_goals } : {}),
    ...(options.size_hint !== undefined ? { size_hint: options.size_hint } : {}),
    ...(options.evidence !== undefined ? { evidence: options.evidence } : {}),
    ...(options.verifying_at !== undefined ? { verifying_at: options.verifying_at } : {}),
    ...(options.status === 'verifying' && options.verifying_at === undefined ? { verifying_at: now } : {}),
    ...(options.verified_at !== undefined ? { verified_at: options.verified_at } : {}),
    ...(options.verified_by_actor ? { verified_by_actor: options.verified_by_actor } : {}),
    ...(options.verified_by_session ? { verified_by_session: options.verified_by_session } : {}),
    due_date: options.due_date,
    ...(options.reviewed_at !== undefined ? { reviewed_at: options.reviewed_at } : {}),
    ...(options.verified_commit ? { verified_commit: options.verified_commit } : {}),
    customer: options.customer,
    project: options.project,
    depends_on: options.depends_on ?? [],
    blocks: options.blocks ?? [],
    ...(options.memory_ids?.length ? { memory_ids: options.memory_ids } : {}),
    ...(options.waits_on?.length ? { waits_on: options.waits_on } : {}),
    ...(options.claim_scope?.length ? { claim_scope: options.claim_scope } : {}),
    is_recurring: recurring,
    created_at: now,
    updated_at: now,
    accessed_at: now,
    ...(options.status === 'in_progress' ? { started_at: now } : {}),
    ...(options.status === 'blocked' ? { blocked_at: now } : {}),
    // A non-done closure is not a completion.
    completed_at: options.resolution && options.resolution !== 'done' ? null : options.completed_at ?? null,
    duration_minutes: options.duration_minutes ?? null,
    salience: options.salience ?? PRIORITY_SALIENCE[options.priority ?? 'medium'],
    sector: 'semantic',
    ...(options.created_by_session ? { created_by_session: options.created_by_session } : {}),
    ...(options.created_by_actor ? { created_by_actor: options.created_by_actor } : {}),
    ...(options.resolution ? { resolution: options.resolution } : {}),
    ...(options.closed_at !== undefined ? { closed_at: options.closed_at } : {}),
    ...(options.closed_by_session ? { closed_by_session: options.closed_by_session } : {}),
    ...(options.closed_by_actor ? { closed_by_actor: options.closed_by_actor } : {}),
    ...(options.close_reason ? { close_reason: options.close_reason } : {}),
    ...(options.duplicate_of ? { duplicate_of: options.duplicate_of } : {}),
    ...(options.superseded_by ? { superseded_by: options.superseded_by } : {}),
  };
  if (recurring) {
    const pattern = options.recurrence_pattern!;
    const due = options.due_date && options.due_date > 0 ? options.due_date : todayDue(options.recurrence_tz);
    const lead = options.lead_days ?? DEFAULT_LEAD_DAYS[pattern];
    const tz = options.recurrence_tz ?? localZone();
    Object.assign(metadata, {
      due_date: due,
      recurrence_pattern: pattern,
      recurrence_interval: options.recurrence_interval ?? 1,
      recurrence_anchor: options.recurrence_anchor ?? due,
      recurrence_slot: due,
      recurrence_tz: tz,
      lead_days: lead,
      opens_at: opensAt(due, lead, tz),
      recurrence_notes: options.recurrence_notes ?? options.notes ?? '',
      recurrence_series: options.recurrence_series ?? id,
      previous_occurrence: options.previous_occurrence,
    });
  }
  metadata.is_synced = false;

  await addDocument(collection, id, title, metadata);
  return { id, collection, metadata };
}
