/**
 * The Host half of the Session panel's YAPA section.
 *
 * It reads the same local records as the Claude Code status line
 * (sync-health.json, update-check.json) plus the Session's
 * scope and tasks, and offers them over one authenticated exact Fetch route.
 * The route is local display data for the authenticated panel: it never
 * returns a sync URL or credential, and a failure degrades to a small
 * `{ error }` response.
 *
 * @module yapa/status
 */
import type { Context } from '@deepseek-ai/cordis';
import {
  checkForUpdate,
  claimMetadataOf,
  compareVersions,
  detectCollection,
  heldKeys,
  isSyncableCollection,
  isSyncConfigured,
  getDocumentsByIds,
  readProjectSpecForDisplay,
  openWaits,
  isProgramTask,
  isTaskClosed,
  isTaskPaused,
  taskStageOf,
  listTasks,
  nextTasks,
  sessionMayAccessTaskWorkspace,
  localClaimsFor,
  metadataList,
  missingDefinitionOfReady,
  missingExperimentDefinition,
  isLiveSpecChangeItem,
  isSpecChangeBatchTask,
  projectSpecChangeTarget,
  recordedSpecChangeTarget,
  readSyncHealth,
  readUpdateState,
  specChangeTargetPlainText,
  updateStatePath,
  type Lease,
  type SyncHealth,
  type TaskListResult,
  type ProjectSpecRevision,
  type TaskSpecUnavailable,
  type SpecChangeItemDisposition,
  taskSpecSurfaceView,
  remoteStatuses,
  isAnySyncConfigured,
  collectionRemote,
} from '@yapa/core';
import type { ResolvedConfig } from './config.js';
import { VERSION } from './version.js';
import { ensureSessionScope } from './scope.js';
import { buildTaskLists, needsHuman } from './task-lists.js';
import type {
  YapaStatusSnapshot,
  YapaSyncState,
  YapaLinkedMemory,
  YapaLinkedTask,
  YapaTaskClaim,
  YapaTaskView,
} from './status-types.js';

/** Where the browser reaches the Host snapshot. */
export const STATUS_PATH = '/api/yapa.status';

const DEFAULT_INTERVAL_MS = 300_000;
/** An ok record older than this no longer says anything. */
const STALE_INTERVALS = 3;

export interface StatusHostContext {
  sessions?: {
    get(id: any): { header?: { cwd?: string } } | undefined;
  };
}

export interface StatusOptions {
  sessionId?: string;
  /** Pages of the two open-task lists (1-based), their size. */
  needsHumanPage?: number;
  readyPage?: number;
  pageSize?: number;
  /** The client's current workspace path; used before the Host session is live. */
  cwd?: string;
  localUser?: string;
  now?: number;
}

/** Drop control characters and bound a display string. */
function cleanText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const v = value.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  return v || undefined;
}

function milliseconds(seconds: unknown): number | undefined {
  return typeof seconds === 'number' && Number.isFinite(seconds) ? seconds * 1000 : undefined;
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const values = value
    .filter((item): item is string => typeof item === 'string')
    .map(item => item.trim())
    .filter(Boolean);
  return values.length > 0 ? values : undefined;
}

function taskNotes(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').trim().slice(0, 2000);
  return text || undefined;
}

function linkedMemoryContent(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').trim().slice(0, 1200);
  return text || undefined;
}

/**
 * Split a collection's non-complete tasks into this Session's claims and the
 * unclaimed open list. `claims` is the local claim view reconstructed from
 * task metadata. A task claimed by another Session or teammate is neither:
 * only the Session holding a claim shows it as claimed. When no claim map is
 * available, an in_progress task is hidden unless this Session's local held
 * marker or offline `claim_unshared` identifies it.
 */
export function classifyTasks(
  tasks: readonly TaskListResult[],
  claims: ReadonlyMap<string, Lease> | undefined,
  opts: {
    sessionId?: string;
    localUser?: string;
    held?: ReadonlySet<string>;
    memories?: ReadonlyMap<string, YapaLinkedMemory>;
    taskLinks?: ReadonlyMap<string, { title: string; status?: string; paused?: boolean }>;
    /** Direct child id -> parent id for program/workstream parents. */
    parents?: ReadonlyMap<string, string>;
    /** The active project spec for the task's collection, when known. */
    activeSpec?: ProjectSpecRevision | null;
    /** When the project's spec head was created. */
    specHeadCreatedAt?: number;
    /** A failed spec read for the task's collection. */
    specUnavailable?: TaskSpecUnavailable;
    /** Task ids to include even when a claim would otherwise hide them (for display-only links). */
    include?: ReadonlySet<string>;
  } = {},
): { claimed: YapaTaskView[]; open: YapaTaskView[] } {
  const claimed: YapaTaskView[] = [];
  const open: YapaTaskView[] = [];
  const sessionId = opts.sessionId;
  const localUser = opts.localUser;
  const held = opts.held;

  for (const task of tasks) {
    const meta = task.metadata ?? {};
    const lease = claims?.get(task.id);
    const unshared = typeof meta.claim_unshared === 'string' && meta.claim_unshared ? meta.claim_unshared : undefined;
    let claim: YapaTaskClaim | undefined;
    let disposition: 'claimed' | 'open' | 'hidden' = 'open';

    if (lease) {
      if (!!sessionId && lease.holder.session === sessionId) {
        claim = {
          kind: 'mine',
          shared: true,
          mine: true,
          sameUser: !!localUser && lease.holder.user === localUser,
          user: cleanText(lease.holder.user, 64),
          session: cleanText(lease.holder.session, 128),
          since: milliseconds(lease.acquired_at),
        };
        disposition = 'claimed';
      } else {
        disposition = 'hidden';
      }
    } else if (unshared) {
      if (!!sessionId && unshared === sessionId) {
        claim = {
          kind: 'unshared',
          shared: false,
          mine: true,
          sameUser: true,
          user: cleanText(localUser, 64),
          session: cleanText(unshared, 128),
          since: milliseconds(meta.updated_at),
        };
        disposition = 'claimed';
      } else {
        disposition = 'hidden';
      }
    } else if (claims === undefined && held?.has(task.id)) {
      claim = {
        kind: 'mine',
        shared: true,
        mine: true,
        sameUser: true,
        user: cleanText(localUser, 64),
        session: cleanText(sessionId, 128),
      };
      disposition = 'claimed';
    } else if (meta.status === 'in_progress') {
      if (claims === undefined) {
        disposition = 'hidden';
      } else {
        claim = { kind: 'none', shared: true };
        disposition = 'open';
      }
    }

    if (disposition === 'hidden') {
      if (!opts.include?.has(task.id)) continue;
      disposition = 'open';
    }

    const reviewedAt = milliseconds(meta.reviewed_at);
    const createdAt = milliseconds(meta.created_at);
    const updatedAt = milliseconds(meta.updated_at);
    const recurrencePattern = cleanText(meta.recurrence_pattern, 32);
    const recurrenceInterval = typeof meta.recurrence_interval === 'number' && Number.isFinite(meta.recurrence_interval)
      ? meta.recurrence_interval
      : undefined;
    const recurrenceTimezone = cleanText(meta.recurrence_tz, 64);
    const recurrence = recurrencePattern
      ? {
        pattern: recurrencePattern,
        ...(recurrenceInterval !== undefined ? { interval: recurrenceInterval } : {}),
        ...(recurrenceTimezone ? { timezone: recurrenceTimezone } : {}),
      }
      : undefined;
    const value = taskNotes(meta.value);
    const acceptance = taskNotes(meta.acceptance);
    const sizeHint = cleanText(meta.size_hint, 120);
    const nonGoals = taskNotes(meta.non_goals);
    const taskType = cleanText(meta.task_type, 32);
    const hypothesis = taskNotes(meta.hypothesis);
    const discardCriteria = taskNotes(meta.discard_criteria);
    const missingReady = String(meta.status ?? 'pending') === 'proposed'
      ? [...new Set([...missingDefinitionOfReady(meta), ...missingExperimentDefinition(meta)])]
      : [];
    const linkedMemoryIds = [...new Set([
      ...(stringList(meta.memory_ids) ?? []),
      ...(stringList(meta.waits_on) ?? []),
    ])];
    const linkedMemories = opts.memories
      ? linkedMemoryIds
        .map(id => opts.memories!.get(id))
        .filter((memory): memory is YapaLinkedMemory => !!memory)
      : [];
    const specView = taskSpecSurfaceView(meta, opts.activeSpec, {
      headCreatedAt: opts.specHeadCreatedAt,
      ...(opts.specUnavailable ? { unavailable: opts.specUnavailable } : {}),
    });
    const specRequestRaw = meta.spec_change_request;
    const specChangeRequest = specRequestRaw && typeof specRequestRaw === 'object' && !Array.isArray(specRequestRaw)
      && typeof specRequestRaw.revisionId === 'string' && Array.isArray(specRequestRaw.clauses)
      ? {
        revisionId: specRequestRaw.revisionId,
        clauses: specRequestRaw.clauses.filter((id: unknown): id is string => typeof id === 'string'),
        ...(typeof specRequestRaw.proposedChange === 'string' ? { proposedChange: specRequestRaw.proposedChange } : {}),
        ...(typeof specRequestRaw.target === 'string' ? { target: specRequestRaw.target } : {}),
        targetText: specChangeTargetPlainText(task.collection, recordedSpecChangeTarget(specRequestRaw, task.collection)),
        ...(typeof specRequestRaw.publishedRevisionId === 'string' ? { publishedRevisionId: specRequestRaw.publishedRevisionId } : {}),
        ...(typeof specRequestRaw.publishedAt === 'number' ? { publishedAt: specRequestRaw.publishedAt } : {}),
      }
      : undefined;
    const batchRaw = meta.spec_change_batch;
    const specChangeBatch = batchRaw && typeof batchRaw === 'object' && !Array.isArray(batchRaw) && Array.isArray(batchRaw.items)
      ? {
        target: typeof batchRaw.target === 'string' ? batchRaw.target : '',
        state: typeof batchRaw.state === 'string' ? batchRaw.state : 'collecting',
        briefVersion: typeof batchRaw.brief?.version === 'number' ? batchRaw.brief.version : 1,
        briefText: typeof batchRaw.brief?.text === 'string'
          ? batchRaw.brief.text
          : specChangeRequest?.proposedChange ?? '',
        items: (batchRaw.items as unknown[]).map(item => {
          const value = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
          return {
            id: typeof value.id === 'string' ? value.id : '',
            clauses: Array.isArray(value.clauses) ? value.clauses.filter((id): id is string => typeof id === 'string') : [],
            goal: typeof value.goal === 'string' ? value.goal : '',
            ...(typeof value.details === 'string' ? { details: value.details } : {}),
            ...(typeof value.sourceRequestId === 'string' ? { sourceRequestId: value.sourceRequestId } : {}),
            waitingTaskIds: Array.isArray(value.waitingTaskIds) ? value.waitingTaskIds.filter((id): id is string => typeof id === 'string') : [],
            disposition: typeof value.disposition === 'string' ? value.disposition : 'open',
          };
        }),
        ...(typeof batchRaw.proposal?.id === 'string' ? { proposalId: batchRaw.proposal.id } : {}),
        ...(Array.isArray(batchRaw.invalidatedProposalIds)
          ? { invalidatedProposalIds: (batchRaw.invalidatedProposalIds as unknown[]).filter((id: unknown): id is string => typeof id === 'string') }
          : {}),
      }
      : undefined;
    const linkedTasks = opts.taskLinks
      ? [
        ...(stringList(meta.depends_on) ?? []).map(id => ({ id, relation: 'dependsOn' as const })),
        ...(stringList(meta.blocks) ?? []).map(id => ({ id, relation: 'blocks' as const })),
        ...(stringList(meta.waits_on) ?? []).map(id => ({ id, relation: 'waitsOn' as const })),
      ]
        .map(({ id, relation }) => {
          const link = opts.taskLinks!.get(id);
          return link ? {
            id, title: link.title,
            ...(link.status ? { status: taskStageOf({ status: link.status }) as string } : {}),
            ...(link.paused ? { paused: true } : {}),
            relation,
          } : undefined;
        })
        .filter((link): link is YapaLinkedTask => !!link)
      : [];
    const view: YapaTaskView = {
      id: cleanText(task.id, 128) ?? task.id,
      title: cleanText(task.title, 300) ?? cleanText(meta.title, 300) ?? task.id,
      status: taskStageOf(meta),
      ...(isTaskPaused(meta) ? { paused: true } : {}),
      ...(typeof meta.priority === 'string' ? { priority: meta.priority } : {}),
      ...(typeof meta.due_date === 'number' ? { dueDate: milliseconds(meta.due_date) } : {}),
      ...(claim ? { claim } : {}),
      ...(value ? { value } : {}),
      ...(acceptance ? { acceptance } : {}),
      ...(sizeHint ? { sizeHint } : {}),
      ...(nonGoals ? { nonGoals } : {}),
      ...(taskType ? { taskType } : {}),
      ...(hypothesis ? { hypothesis } : {}),
      ...(discardCriteria ? { discardCriteria } : {}),
      ...(missingReady.length > 0 ? { missingDefinitionOfReady: missingReady } : {}),
      ...(specView.check
        ? { specCheck: {
          revision: specView.check.revision,
          outcome: specView.check.outcome,
          clauses: specView.check.clauses,
          ...(specView.check.revise?.length ? { revise: specView.check.revise } : {}),
          ...(specView.overrides ? { overrides: specView.overrides } : {}),
          rationale: specView.check.rationale,
          assessor: specView.check.assessor,
          assessedAt: specView.check.assessed_at,
        } }
        : {}),
      ...(specView.gate
        ? { specGate: {
          kind: specView.gate.kind,
          reason: specView.gate.reason,
          nextActor: specView.gate.next_actor,
          ...(specView.gate.target ? { target: specView.gate.target } : {}),
        } }
        : {}),
      ...(specView.revision || specView.check || specView.gate || specView.applicable
        ? { specAdmission: {
          applicable: specView.applicable,
          ready: specView.ready,
          ...(specView.legacy ? { legacy: true } : {}),
          ...(specView.revision ? { revision: specView.revision } : {}),
          ...(specView.reason ? { reason: specView.reason } : {}),
        } }
        : {}),
      ...(specView.unavailable ? { specUnavailable: specView.unavailable } : {}),
      ...(specChangeRequest ? { specChangeRequest } : {}),
      ...(specChangeBatch ? { specChangeBatch } : {}),
      ...(taskNotes(meta.notes) ? { notes: taskNotes(meta.notes) } : {}),
      ...(stringList(meta.tags) ? { tags: stringList(meta.tags) } : {}),
      ...(stringList(meta.depends_on) ? { dependsOn: stringList(meta.depends_on) } : {}),
      ...(stringList(meta.blocks) ? { blocks: stringList(meta.blocks) } : {}),
      ...(stringList(meta.waits_on) ? { waitsOn: stringList(meta.waits_on) } : {}),
      ...(cleanText(meta.created_by_session, 128) ? { createdBySession: cleanText(meta.created_by_session, 128) } : {}),
      ...(cleanText(meta.created_by_actor, 64) ? { createdByActor: cleanText(meta.created_by_actor, 64) } : {}),
      ...(cleanText(meta.closed_by_session, 128) ? { closedBySession: cleanText(meta.closed_by_session, 128) } : {}),
      ...(milliseconds(meta.closed_at ?? meta.completed_at) !== undefined ? { closedAt: milliseconds(meta.closed_at ?? meta.completed_at) } : {}),
      ...(cleanText(meta.resolution, 32) ? { resolution: cleanText(meta.resolution, 32) } : {}),
      ...(cleanText(meta.blockedReason, 300) ? { blockedReason: cleanText(meta.blockedReason, 300) } : {}),
      ...(meta.blockedNextActor === 'agent' || meta.blockedNextActor === 'human' ? { blockedNextActor: meta.blockedNextActor } : {}),
      ...(recurrence ? { recurrence } : {}),
      ...(reviewedAt !== undefined && reviewedAt > 0 ? { reviewedAt } : {}),
      ...(cleanText(meta.verified_commit, 80) ? { verifiedCommit: cleanText(meta.verified_commit, 80) } : {}),
      ...(stringList(meta.claim_scope) ? { claimScope: stringList(meta.claim_scope) } : {}),
      ...(opts.parents?.get(task.id) ? { parentId: opts.parents.get(task.id) } : {}),
      ...(isProgramTask(meta) ? { program: true } : {}),
      ...(typeof meta.duration_minutes === 'number' && Number.isFinite(meta.duration_minutes)
        ? { durationMinutes: meta.duration_minutes }
        : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      ...(linkedMemories.length > 0 ? { linkedMemories } : {}),
      ...(linkedTasks.length > 0 ? { linkedTasks } : {}),
    };

    if (disposition === 'claimed') claimed.push(view);
    else open.push(view);
  }

  return { claimed, open };
}

/**
 * The one open project spec-change batch task with live change items, if any.
 * Baseline-target batches are omitted: the Spec row's Open action is for the
 * collection's own spec, and project-yapa may also have a baseline batch.
 * More than one open batch for the target breaks the single-batch invariant;
 * the most recently updated is followed so the link still names a real task.
 */
export function openSpecChangeBatchTask(
  tasks: readonly TaskListResult[],
  collection: string,
): TaskListResult | undefined {
  const target = projectSpecChangeTarget(collection);
  const live = tasks.filter(task => {
    if (isTaskClosed(task.metadata) || !isSpecChangeBatchTask(task.metadata)) return false;
    const batch = task.metadata.spec_change_batch as { target?: unknown; items?: unknown };
    if (batch.target !== target || !Array.isArray(batch.items)) return false;
    return batch.items.some(item => {
      const disposition = item && typeof item === 'object'
        ? (item as { disposition?: SpecChangeItemDisposition }).disposition
        : undefined;
      return disposition !== undefined && isLiveSpecChangeItem({ disposition });
    });
  });
  if (live.length <= 1) return live[0];
  return live
    .sort((a, b) => Number(b.metadata.updated_at ?? 0) - Number(a.metadata.updated_at ?? 0) || a.id.localeCompare(b.id))[0];
}

/**
 * Ids in the open tasks' `waits_on` that are still open decisions or
 * questions, by the ready queue's own rule (core `openWaits`: any collection,
 * chunked ids, superseded memories followed to their replacement). Only tasks
 * that wait on something are read.
 */
async function openWaitIdsFor(collection: string, tasks: readonly TaskListResult[]): Promise<Set<string>> {
  const open = new Set<string>();
  for (const task of tasks) {
    if (!(stringList(task.metadata?.waits_on) ?? []).length) continue;
    const waits = await openWaits(task.metadata ?? {}, collection).catch(() => null);
    // The panel matches on the task's own waits_on ids, so mark the id it lists.
    const listed = stringList(task.metadata?.waits_on) ?? [];
    if (!waits) {
      // A wait that cannot be read is treated as open: never show a task as
      // free of a person merely because the wait lookup failed.
      for (const id of listed) open.add(id);
      continue;
    }
    for (const wait of waits) {
      open.add(wait.id);
      if (!listed.includes(wait.id)) for (const id of listed) open.add(id);
    }
  }
  return open;
}

/** Direct children of program/workstream parents, mapped to their parent id. */
export function parentIdsByChild(tasks: readonly TaskListResult[]): Map<string, string> {
  const parents = new Map<string, string>();
  for (const task of tasks) {
    if (!isProgramTask(task.metadata)) continue;
    for (const childId of metadataList(task.metadata?.depends_on)) {
      if (childId && childId !== task.id && !parents.has(childId)) parents.set(childId, task.id);
    }
  }
  return parents;
}

function syncStateOf(health: SyncHealth | undefined, configured: boolean, now: number): YapaSyncState {
  if (!health) return configured ? 'unknown' : 'disabled';
  const interval = health.interval_ms && health.interval_ms > 0 ? health.interval_ms : DEFAULT_INTERVAL_MS;
  if (health.status === 'ok' && now - health.at > STALE_INTERVALS * interval) return 'unknown';
  return health.status;
}

/** The release to advertise, if the current version is known and older. */
export function updateForDisplay(
  update: { latest?: string } | undefined,
  version = VERSION,
): string | undefined {
  if (!update?.latest || version === '0.0.0') return undefined;
  return compareVersions(update.latest, version) > 0 ? update.latest : undefined;
}

/** How long a visible Session panel trusts update-check.json before checking again. */
export const PANEL_UPDATE_REFRESH_MS = 5 * 60 * 1000;

const panelUpdateAttempts = new Map<string, number>();
const panelUpdateRefreshes = new Map<string, Promise<void>>();

/** Test-only reset for the panel refresh throttle state. */
export const __testing = {
  reset(): void {
    panelUpdateAttempts.clear();
    panelUpdateRefreshes.clear();
  },
};

/**
 * A visible Session panel is a good moment to learn about a newer release.
 * The background update check runs once a day, so a release published since
 * its last run could otherwise stay invisible until the next day. Refresh the
 * check (at most once per PANEL_UPDATE_REFRESH_MS per update-state file) so
 * the version row can show `(vX available)` on the next poll; a failed check
 * stays silent and is retried after the same interval.
 */
export function refreshUpdateForPanel(now = Date.now()): Promise<void> {
  let path: string | undefined;
  try {
    path = updateStatePath();
  } catch {
    path = undefined;
  }
  if (!path) return Promise.resolve();
  const pending = panelUpdateRefreshes.get(path);
  if (pending) return pending;
  let state: ReturnType<typeof readUpdateState>;
  try {
    state = readUpdateState(path);
  } catch {
    state = undefined;
  }
  if (state && now - state.checked_at < PANEL_UPDATE_REFRESH_MS) return Promise.resolve();
  if (now - (panelUpdateAttempts.get(path) ?? 0) < PANEL_UPDATE_REFRESH_MS) return Promise.resolve();
  panelUpdateAttempts.set(path, now);
  const refresh = checkForUpdate(VERSION, { force: true })
    .then(() => undefined, () => undefined)
    .finally(() => {
      panelUpdateRefreshes.delete(path);
    });
  panelUpdateRefreshes.set(path, refresh);
  return refresh;
}

function safe<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

async function safeAsync<T>(fn: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await fn();
  } catch {
    return fallback;
  }
}

/**
 * Build the panel snapshot. Every external read fails open: a missing record
 * or a store error leaves the relevant part empty and never fails the route.
 */
export async function buildStatusSnapshot(
  ctx: StatusHostContext,
  getResolved: () => ResolvedConfig,
  opts: StatusOptions = {},
): Promise<YapaStatusSnapshot> {
  const now = opts.now ?? Date.now();
  const core = getResolved().core;
  const tasksEnabled = getResolved().tasksEnabled;
  const remoteView = safe(() => remoteStatuses(core), { remotes: [], problems: [] } as ReturnType<typeof remoteStatuses>);
  const allNamed = remoteView.remotes.filter(r => !r.implicit);
  // A remote setup that keeps sync off is shown as an error, not as "sync off".
  const remoteProblem = remoteView.problems.length ? `Sync is off: ${remoteView.problems.join('; ')}.` : undefined;
  const anyConfigured = safe(() => isAnySyncConfigured(core), false) || !!remoteProblem;
  // The Sync row describes the remotes in `named`: every named remote until
  // the Session's collection is known, then only the one it syncs to
  // (vuldin-1048: a collection syncs to at most one remote).
  const syncFor = (named: typeof allNamed, configured: boolean) => {
    // With several remotes, the process has no record of its own: the first
    // remote that is not healthy speaks for all, else the first one.
    const health = core.SYNC_ROUTED
      ? (named.find(r => r.health && r.health.status !== 'ok') ?? named[0])?.health
      : safe(() => readSyncHealth(core.SYNC_HEALTH_FILE), undefined as SyncHealth | undefined);
    const state: YapaSyncState = remoteProblem ? 'error' : configured ? syncStateOf(health, configured, now) : 'disabled';
    // A health record left over from before sync was disabled must not keep
    // rendering as the current sync state.
    const visibleHealth = state === 'disabled' ? undefined : health;
    const message = state === 'error' ? cleanText(remoteProblem ?? visibleHealth?.message, 160) : undefined;
    const remotes = named.length
      ? named.map(r => {
        const s: YapaSyncState = remoteProblem ? 'error' : r.configured ? syncStateOf(r.health, true, now) : 'disabled';
        const m = s === 'error' ? cleanText(remoteProblem ?? r.health?.message, 160) : undefined;
        return { name: r.name, state: s, ...(m ? { message: m } : {}) };
      })
      : undefined;
    return { state, configured, visibleHealth, message, remotes };
  };
  let sync = syncFor(allNamed, anyConfigured);
  const update = safe(() => readUpdateState(updateStatePath()), undefined);
  const latest = updateForDisplay(update);

  let scope: YapaStatusSnapshot['scope'];
  let claimed: YapaStatusSnapshot['claimed'] = { total: 0, tasks: [] };
  let openTotal = 0;
  let lists: YapaStatusSnapshot['lists'];
  let specChangeBatch: YapaTaskView | undefined;
  let scopeKnown = false;
  let tasksKnown = false;
  let taskListsKnown = false;

  const sessionId = opts.sessionId;
  const session = sessionId ? ctx.sessions?.get(sessionId) : undefined;
  const suppliedCwd = typeof opts.cwd === 'string' ? opts.cwd.trim().slice(0, 4096) : undefined;
  const cwd = suppliedCwd || session?.header?.cwd;
  if (sessionId && cwd) {
    await safeAsync(() => ensureSessionScope(cwd), undefined);
    let detection: Awaited<ReturnType<typeof detectCollection>> | undefined;
    try {
      detection = await detectCollection(cwd);
    } catch {
      detection = undefined;
    }
    if (detection) {
      scopeKnown = true;
      scope = {
        collection: cleanText(detection.collection, 64) ?? 'global',
        localOnly: !isSyncableCollection(detection.collection),
        ambiguous: !!detection.ambiguous?.length,
      };
      if (allNamed.length && !remoteProblem) {
        const own = safe(() => collectionRemote(detection!.collection, core), undefined);
        const mine = own ? allNamed.filter(r => r.name.toLowerCase() === own.name.toLowerCase()) : [];
        // A local-only or unassigned collection syncs nowhere: the row says so.
        sync = syncFor(mine, mine.some(r => r.configured));
        // Its remote has no URL: it is not syncing, and the row says why
        // instead of disappearing (vuldin-1048).
        const unset = mine.find(r => !r.configured);
        if (unset && !sync.configured) {
          const message = `Remote ${unset.name} has no database URL: set ${unset.urlEnv} in YAPA settings.`;
          sync = {
            state: 'error',
            configured: true,
            visibleHealth: undefined,
            message,
            remotes: [{ name: unset.name, state: 'error', message }],
          };
        }
      }
      if (tasksEnabled) {
        let tasks: TaskListResult[] = [];
        try {
          tasks = (await listTasks({ collection: detection.collection, includeComplete: false, includeUpcoming: false }))
            .filter(task => sessionMayAccessTaskWorkspace(detection.collection, task.collection));
          tasksKnown = true;
        } catch {
          tasksKnown = false;
        }
        const specRead = await readProjectSpecForDisplay(detection.collection);
        const activeSpec = specRead.activeSpec;
        const specHead = specRead.head;
        const openTasks = tasks.filter(t => !isTaskClosed(t.metadata));
        const parentIds = parentIdsByChild(openTasks);
        // Resolve linked memories and related tasks so the task card can show
        // readable context instead of raw ids.
        let linkedMemories: Map<string, YapaLinkedMemory> | undefined;
        let linkedTasks: Map<string, { title: string; status?: string; paused?: boolean }> | undefined;
        try {
          const ids = new Set<string>();
          for (const task of openTasks) {
            for (const id of [
              ...(stringList(task.metadata?.memory_ids) ?? []),
              ...(stringList(task.metadata?.waits_on) ?? []),
              ...(stringList(task.metadata?.depends_on) ?? []),
              ...(stringList(task.metadata?.blocks) ?? []),
              ...parentIds.values(),
            ]) ids.add(id);
          }
          if (ids.size > 0) {
            const docs = await getDocumentsByIds(detection.collection, [...ids].slice(0, 60));
            const foundMemories = new Map<string, YapaLinkedMemory>();
            const foundTasks = new Map<string, { title: string; status?: string; paused?: boolean }>();
            for (const doc of docs) {
              if (doc.metadata?.type === 'task') {
                const status = cleanText(doc.metadata?.status, 24);
                foundTasks.set(doc.id, {
                  title: cleanText(doc.content, 300) ?? doc.id,
                  ...(status ? { status } : {}),
                  ...(isTaskPaused(doc.metadata) ? { paused: true } : {}),
                });
                continue;
              }
              const content = linkedMemoryContent(doc.content);
              if (!content) continue;
              const kind = cleanText(doc.metadata?.kind, 32);
              const status = cleanText(doc.metadata?.status, 24);
              foundMemories.set(doc.id, {
                id: doc.id,
                content,
                ...(kind ? { kind } : {}),
                ...(status ? { status } : {}),
              });
            }
            if (foundMemories.size > 0) linkedMemories = foundMemories;
            if (foundTasks.size > 0) linkedTasks = foundTasks;
          }
        } catch {
          // Linked context is optional; a read failure leaves the card usable.
        }
        // Claims are read from the local task documents (their `claim` metadata
        // is synced with the task). The older local held marker covers a claim
        // made before that metadata existed; no remote/MCP round-trip is needed.
        const localUser = opts.localUser ?? core.USERNAME;
        const claims = localClaimsFor(openTasks, Math.floor(now / 1000));
        if (sessionId) {
          // classifyTasks' own held fallback only runs without a claim map;
          // the panel always has one, so synthesize legacy held claims here.
          const held = new Set(safe(() => heldKeys(sessionId, detection.collection), [] as string[]));
          for (const task of openTasks) {
            if (claims.has(task.id) || !held.has(task.id) || task.metadata?.status !== 'in_progress') continue;
            if (claimMetadataOf(task.metadata)) continue; // known but expired: do not revive it
            const at = Number(task.metadata?.updated_at) || Math.floor(now / 1000);
            claims.set(task.id, {
              collection: detection.collection,
              key: task.id,
              holder: { user: localUser, session: sessionId, device: null },
              title: null,
              scope: [`key:${task.id}`],
              ttl_seconds: 0,
              acquired_at: at,
              heartbeat_at: at,
              expires_at: Number.MAX_SAFE_INTEGER,
              expired: false,
              took_over_from: null,
            });
          }
        }
        const classifyOptions = {
          sessionId,
          localUser,
          activeSpec,
          specHeadCreatedAt: specHead?.createdAt,
          ...(specRead.unavailable ? { specUnavailable: specRead.unavailable } : {}),
          ...(linkedMemories ? { memories: linkedMemories } : {}),
          ...(linkedTasks ? { taskLinks: linkedTasks } : {}),
          ...(parentIds.size > 0 ? { parents: parentIds } : {}),
        };
        const grouped = classifyTasks(openTasks, claims, classifyOptions);
        // A visible task may depend on an open task another session holds; use
        // every open task's view when deciding whether a person blocks it.
        const allOpenViews = classifyTasks(openTasks, claims, {
          ...classifyOptions,
          include: new Set(openTasks.map(task => task.id)),
        });
        const allOpenTasks = [...allOpenViews.claimed, ...allOpenViews.open];
        const batchTask = openSpecChangeBatchTask(openTasks, detection.collection);
        if (batchTask) {
          // The batch task is the Spec row's link target even while another
          // Session holds its claim (which normally hides it from the lists).
          const views = classifyTasks([batchTask], claims, {
            ...classifyOptions,
            include: new Set([batchTask.id]),
          });
          specChangeBatch = views.claimed[0] ?? views.open[0];
        }
        // Only this Session's claims are "claimed"; the unclaimed backlog is
        // the part that can be long, so it goes out paged through `lists`.
        claimed = { total: grouped.claimed.length, tasks: grouped.claimed };
        openTotal = grouped.open.length;
        // The lists hold every visible open task (no cap); only the requested
        // page of each is returned. The queue still classifies which Ready
        // for agent tasks are offered now and why the others wait.
        let listsKnown = true;
        const listedWaitIds = new Set(openTasks.flatMap(task => stringList(task.metadata?.waits_on) ?? []));
        let openWaitIds = listedWaitIds;
        try {
          openWaitIds = await openWaitIdsFor(detection.collection, openTasks);
        } catch {
          listsKnown = false;
        }
        // One shared human-gate classification: the lists, the task card's
        // Start action, and the start route all read the same answer.
        const personById = new Map(allOpenTasks.map(task => [task.id, task]));
        const classifiedViews = [...grouped.claimed, ...grouped.open];
        if (specChangeBatch) classifiedViews.push(specChangeBatch);
        for (const view of classifiedViews) personById.set(view.id, view);
        for (const view of classifiedViews) view.needsPerson = needsHuman(view, openWaitIds, personById);
        const waitReasons = new Map<string, string>();
        try {
          const readyResult = await nextTasks({
            collection: detection.collection,
            claims,
            ...(sessionId ? { session: sessionId } : {}),
          });
          for (const skipped of readyResult.skipped ?? []) {
            if (!waitReasons.has(skipped.id)) waitReasons.set(skipped.id, skipped.reason);
          }
        } catch {
          listsKnown = false;
        }
        taskListsKnown = listsKnown;
        if (listsKnown) {
          lists = buildTaskLists({
            tasks: grouped.open,
            openWaitIds,
            waitReasons,
            allOpenTasks,
          }, {
            needsHumanPage: opts.needsHumanPage,
            readyPage: opts.readyPage,
            pageSize: opts.pageSize,
          });
        }
      }
    }
  }

  return {
    version: VERSION,
    ...(latest ? { latest } : {}),
    sync: {
      state: sync.state,
      configured: sync.configured,
      ...(sync.visibleHealth?.at !== undefined ? { at: sync.visibleHealth.at } : {}),
      ...(sync.visibleHealth?.since !== undefined ? { since: sync.visibleHealth.since } : {}),
      ...(sync.visibleHealth?.last_ok_at !== undefined ? { lastOkAt: sync.visibleHealth.last_ok_at } : {}),
      ...(sync.visibleHealth?.interval_ms !== undefined ? { intervalMs: sync.visibleHealth.interval_ms } : {}),
      ...(sync.visibleHealth?.unpushed !== undefined ? { unpushed: sync.visibleHealth.unpushed } : {}),
      ...(sync.message ? { message: sync.message } : {}),
      ...(sync.remotes ? { remotes: sync.remotes } : {}),
    },
    scopeKnown,
    tasksEnabled,
    tasksKnown,
    taskListsKnown,
    ...(scope ? { scope } : {}),
    ...(specChangeBatch ? { specChangeBatch } : {}),
    claimed,
    ...(lists ? { lists } : {}),
    // The open backlog is sent through `lists`; `open` keeps only the count.
    open: { total: openTotal, tasks: [] },
    refreshedAt: now,
  };
}

/**
 * Register the authenticated status route when the connection service is
 * present. Headless compositions simply load no route; the client half only
 * runs where the Web composition has the connection service.
 */
export function registerStatusRoute(ctx: Context, getResolved: () => ResolvedConfig): void {
  ctx.inject(['connection'], (connectionCtx) => {
    const connection = (connectionCtx as unknown as {
      connection: {
        fetch: {
          register(route: {
            path: string;
            methods: string[];
            requestBody: 'buffered' | 'stream';
            fetch(request: Request): Promise<Response>;
          }): unknown;
        };
      };
    }).connection;
    connection.fetch.register({
      path: STATUS_PATH,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request: Request) => {
        try {
          const url = new URL(request.url, 'http://localhost');
          const sessionId = url.searchParams.get('session')?.trim().slice(0, 256) || undefined;
          const cwd = url.searchParams.get('cwd')?.trim().slice(0, 4096) || undefined;
          const num = (name: string) => {
            const n = Number(url.searchParams.get(name));
            return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
          };
          await refreshUpdateForPanel();
          const snapshot = await buildStatusSnapshot(ctx as unknown as StatusHostContext, getResolved, {
            sessionId,
            cwd,
            needsHumanPage: num('needsPage'),
            readyPage: num('readyPage'),
            pageSize: num('pageSize'),
          });
          return Response.json(snapshot, { headers: { 'cache-control': 'no-store' } });
        } catch {
          return Response.json(
            { error: 'YAPA status unavailable' },
            { status: 503, headers: { 'cache-control': 'no-store' } },
          );
        }
      },
    });
  });
}
