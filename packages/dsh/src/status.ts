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
  buildFlowReport,
  claimMetadataOf,
  compareVersions,
  detectCollection,
  heldKeys,
  isSyncableCollection,
  isSyncConfigured,
  getDocumentsByIds,
  getDocumentsByFilter,
  getActiveProjectSpec,
  getProjectSpecHead,
  isProgramTask,
  isTaskClosed,
  listCollectionsWithCounts,
  listTasks,
  localClaimsFor,
  metadataList,
  missingDefinitionOfReady,
  missingExperimentDefinition,
  readSyncHealth,
  readUpdateState,
  updateStatePath,
  type Lease,
  type FlowReport,
  type SyncHealth,
  type TaskListResult,
  type ProjectSpecRevision,
  taskSpecSurfaceView,
  remoteStatuses,
  isAnySyncConfigured,
} from '@yapa/core';
import type { ResolvedConfig } from './config.js';
import { VERSION } from './version.js';
import { ensureSessionScope } from './scope.js';
import type {
  YapaStatusSnapshot,
  YapaSyncState,
  YapaLinkedMemory,
  YapaLinkedTask,
  YapaTaskClaim,
  YapaTaskGroup,
  YapaTaskStateGroup,
  YapaTaskView,
  YapaSessionLineage,
  YapaFlowPortfolio,
  YapaFlowPortfolioEntry,
  YapaFlowSummary,
} from './status-types.js';

/** Where the browser reaches the Host snapshot. */
export const STATUS_PATH = '/api/yapa.status';

/** Desired open-task rows per group; parent/child trees may add rows to stay whole. */
export const OPEN_TASK_LIMIT = 12;
/** State sections shown under the Open tasks toggle, in lifecycle order. */
export const OPEN_TASK_STATE_ORDER = ['proposed', 'pending', 'in_progress', 'blocked', 'verifying'] as const;

const DEFAULT_INTERVAL_MS = 300_000;
/** The panel's rolling flow window. */
export const FLOW_WINDOW_DAYS = 7;
/** Cross-project rows returned; the count still reports the complete set. */
export const PORTFOLIO_LIMIT = 12;
/** An ok record older than this no longer says anything. */
const STALE_INTERVALS = 3;

export interface StatusHostContext {
  sessions?: {
    get(id: any): { id?: string; header?: { cwd?: string; origin?: string; parentSession?: string } } | undefined;
    list?(): Array<{ id?: string; header?: { cwd?: string; origin?: string; parentSession?: string } }>;
  };
}

export interface StatusOptions {
  sessionId?: string;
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
    taskLinks?: ReadonlyMap<string, { title: string; status?: string }>;
    /** Direct child id -> parent id for program/workstream parents. */
    parents?: ReadonlyMap<string, string>;
    /** Related session ids (this session, its ancestors and subagent descendants). */
    lineageSessionIds?: ReadonlySet<string>;
    /** The active project spec for the task's collection, when known. */
    activeSpec?: ProjectSpecRevision | null;
    /** When the project's spec head was created. */
    specHeadCreatedAt?: number;
  } = {},
): { claimed: YapaTaskView[]; open: YapaTaskView[]; openedBySession: YapaTaskView[]; otherOpen: YapaTaskView[] } {
  const claimed: YapaTaskView[] = [];
  const open: YapaTaskView[] = [];
  const openedBySession: YapaTaskView[] = [];
  const otherOpen: YapaTaskView[] = [];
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

    if (disposition === 'hidden') continue;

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
    const specView = taskSpecSurfaceView(meta, opts.activeSpec, { headCreatedAt: opts.specHeadCreatedAt });
    const specRequestRaw = meta.spec_change_request;
    const specChangeRequest = specRequestRaw && typeof specRequestRaw === 'object' && !Array.isArray(specRequestRaw)
      && typeof specRequestRaw.revisionId === 'string' && Array.isArray(specRequestRaw.clauses)
      ? {
        revisionId: specRequestRaw.revisionId,
        clauses: specRequestRaw.clauses.filter((id: unknown): id is string => typeof id === 'string'),
        ...(typeof specRequestRaw.publishedRevisionId === 'string' ? { publishedRevisionId: specRequestRaw.publishedRevisionId } : {}),
        ...(typeof specRequestRaw.publishedAt === 'number' ? { publishedAt: specRequestRaw.publishedAt } : {}),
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
          return link ? { id, title: link.title, ...(link.status ? { status: link.status } : {}), relation } : undefined;
        })
        .filter((link): link is YapaLinkedTask => !!link)
      : [];
    const view: YapaTaskView = {
      id: cleanText(task.id, 128) ?? task.id,
      title: cleanText(task.title, 300) ?? cleanText(meta.title, 300) ?? task.id,
      status: typeof meta.status === 'string' ? meta.status : 'pending',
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
          ...(specView.revision ? { revision: specView.revision } : {}),
          ...(specView.reason ? { reason: specView.reason } : {}),
        } }
        : {}),
      ...(specChangeRequest ? { specChangeRequest } : {}),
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
    else {
      open.push(view);
      if (sessionId && (meta.created_by_session === sessionId || opts.lineageSessionIds?.has(meta.created_by_session))) openedBySession.push(view);
      else otherOpen.push(view);
    }
  }

  return { claimed, open, openedBySession, otherOpen };
}

/** Collect the current session, its known ancestors, and its live subagent descendants. */
export function sessionLineageIds(ctx: StatusHostContext, sessionId: string | undefined): Set<string> {
  const ids = new Set<string>();
  if (!sessionId) return ids;
  const known = new Map<string, { id?: string; header?: { parentSession?: string } }>();
  for (const session of ctx.sessions?.list?.() ?? []) {
    if (session?.id) known.set(String(session.id), session);
  }
  const get = (id: string): { id?: string; header?: { parentSession?: string } } | undefined => {
    if (known.has(id)) return known.get(id);
    const session = ctx.sessions?.get?.(id);
    if (session) known.set(id, session);
    return session;
  };

  let current: string | undefined = sessionId;
  while (current && !ids.has(current)) {
    ids.add(current);
    const session = get(current);
    const parent: string | undefined = session?.header?.parentSession;
    current = typeof parent === 'string' && parent ? parent : undefined;
  }
  for (const id of known.keys()) {
    if (ids.has(id)) continue;
    let cursor: string | undefined = id;
    const chain = new Set<string>();
    while (cursor && !chain.has(cursor)) {
      chain.add(cursor);
      const parent: string | undefined = get(cursor)?.header?.parentSession;
      if (parent === sessionId) {
        for (const member of chain) ids.add(member);
        break;
      }
      cursor = typeof parent === 'string' && parent ? parent : undefined;
    }
  }
  return ids;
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

/**
 * Keep the first `limit` rows, but never split a parent/child group that is
 * otherwise visible. A selected parent brings its children in and a selected
 * child brings its parent in, repeatedly, so the panel can show the same tree
 * in every session even when the group is capped.
 */
export function capTasksKeepingParents<T extends { id: string }>(
  tasks: readonly T[],
  limit: number,
  parentIds: ReadonlyMap<string, string>,
): T[] {
  if (tasks.length <= limit) return [...tasks];
  const byId = new Map(tasks.map(task => [task.id, task]));
  const selected = new Set(tasks.slice(0, limit).map(task => task.id));
  let changed = true;
  while (changed) {
    changed = false;
    for (const task of tasks) {
      if (selected.has(task.id)) continue;
      const parentId = parentIds.get(task.id);
      if (parentId && selected.has(parentId)) {
        selected.add(task.id);
        changed = true;
      }
    }
    for (const task of tasks) {
      if (!selected.has(task.id)) continue;
      const parentId = parentIds.get(task.id);
      if (parentId && byId.has(parentId) && !selected.has(parentId)) {
        selected.add(parentId);
        changed = true;
      }
    }
  }
  return tasks.filter(task => selected.has(task.id));
}

/**
 * Split unclaimed tasks into lifecycle sections, keeping the existing
 * opened-by-this-session / other distinction inside each section. Each leaf
 * group is capped; section totals always count every task in the state.
 */
export function groupOpenByState(
  openedBySession: readonly YapaTaskView[],
  other: readonly YapaTaskView[],
  parentIds: ReadonlyMap<string, string> = new Map(),
): YapaTaskStateGroup[] {
  const buckets = new Map<string, { opened: YapaTaskView[]; other: YapaTaskView[] }>();
  const bucket = (state: string) => {
    let entry = buckets.get(state);
    if (!entry) {
      entry = { opened: [], other: [] };
      buckets.set(state, entry);
    }
    return entry;
  };
  for (const task of openedBySession) bucket(task.status).opened.push(task);
  for (const task of other) bucket(task.status).other.push(task);
  const ordered = [
    ...OPEN_TASK_STATE_ORDER.filter(state => buckets.has(state)),
    ...[...buckets.keys()].filter(state => !(OPEN_TASK_STATE_ORDER as readonly string[]).includes(state)),
  ];
  return ordered.map(state => {
    const entry = buckets.get(state)!;
    return {
      state,
      total: entry.opened.length + entry.other.length,
      openedBySession: {
        total: entry.opened.length,
        tasks: capTasksKeepingParents(entry.opened, OPEN_TASK_LIMIT, parentIds),
      },
      other: {
        total: entry.other.length,
        tasks: capTasksKeepingParents(entry.other, OPEN_TASK_LIMIT, parentIds),
      },
    };
  });
}

function syncStateOf(health: SyncHealth | undefined, configured: boolean, now: number): YapaSyncState {
  if (!health) return configured ? 'unknown' : 'disabled';
  const interval = health.interval_ms && health.interval_ms > 0 ? health.interval_ms : DEFAULT_INTERVAL_MS;
  if (health.status === 'ok' && now - health.at > STALE_INTERVALS * interval) return 'unknown';
  return health.status;
}

function flowSummaryOf(report: FlowReport, now: number): YapaFlowSummary {
  return {
    windowDays: Math.max(0, Math.round(report.window.days)),
    generatedAt: now,
    wip: {
      total: report.wip.total,
      inProgress: report.wip.by_stage.in_progress.total,
      verifying: report.wip.by_stage.verifying.total,
      age: report.wip.age_seconds,
    },
    blocked: { total: report.blocked.total, age: report.blocked.age_seconds },
    throughput: { total: report.throughput.total },
    lead: report.lead_time_seconds,
    cycle: report.cycle_time_seconds,
    rework: report.rework,
  };
}

function flowHasActivity(flow: YapaFlowSummary): boolean {
  return flow.wip.total > 0
    || flow.blocked.total > 0
    || flow.throughput.total > 0
    || flow.lead.count > 0
    || flow.cycle.count > 0
    || flow.rework.done > 0
    || flow.rework.reopened > 0
    || flow.rework.duplicate > 0
    || flow.rework.superseded > 0;
}

async function readFlowPortfolio(
  nowSec: number,
  excludeCollection?: string,
): Promise<YapaFlowPortfolio | undefined> {
  let collections: Awaited<ReturnType<typeof listCollectionsWithCounts>>;
  try {
    collections = (await listCollectionsWithCounts())
      .filter(c => c.documentCount > 0 && c.name !== excludeCollection);
  } catch {
    return {
      windowDays: FLOW_WINDOW_DAYS,
      generatedAt: Date.now(),
      total: 0,
      collections: [],
      unavailable: true,
    };
  }
  const failed: string[] = [];
  const rows = await Promise.all(collections.map(async (c) => {
    try {
      // A collection with no task documents cannot contribute flow. Checking
      // that first keeps memory-only collections from paying for a full report.
      const taskDocs = await getDocumentsByFilter(c.name, { type: 'task' }, 1);
      if (!taskDocs.length) return undefined;
      const report = await buildFlowReport({
        collection: c.name,
        since: nowSec - FLOW_WINDOW_DAYS * 86_400,
        until: nowSec,
        now: nowSec,
      });
      // Stamp when this row was actually read, not when the snapshot began.
      return { collection: c.name, ...flowSummaryOf(report, Date.now()) };
    } catch {
      failed.push(c.name);
      return undefined;
    }
  }));
  const active = rows
    .filter((row): row is YapaFlowPortfolioEntry => !!row && flowHasActivity(row))
    .sort((a, b) => b.wip.total - a.wip.total
      || b.blocked.total - a.blocked.total
      || b.throughput.total - a.throughput.total
      || a.collection.localeCompare(b.collection));
  return {
    windowDays: FLOW_WINDOW_DAYS,
    generatedAt: Date.now(),
    total: active.length,
    collections: active.slice(0, PORTFOLIO_LIMIT),
    ...(failed.length ? { failedCollections: failed.sort() } : {}),
  };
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
  const named = remoteView.remotes.filter(r => !r.implicit);
  // A remote setup that keeps sync off is shown as an error, not as "sync off".
  const remoteProblem = remoteView.problems.length ? `Sync is off: ${remoteView.problems.join('; ')}.` : undefined;
  const configured = safe(() => isAnySyncConfigured(core), false) || !!remoteProblem;
  // With several remotes, the process has no record of its own: the first
  // remote that is not healthy speaks for all, else the first one.
  const routedHealth = core.SYNC_ROUTED
    ? (named.find(r => r.health && r.health.status !== 'ok') ?? named[0])?.health
    : undefined;
  const health = core.SYNC_ROUTED ? routedHealth : safe(() => readSyncHealth(core.SYNC_HEALTH_FILE), undefined as SyncHealth | undefined);
  const state = remoteProblem ? 'error' : configured ? syncStateOf(health, configured, now) : 'disabled';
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
  const update = safe(() => readUpdateState(updateStatePath()), undefined);
  const latest = updateForDisplay(update);

  let scope: YapaStatusSnapshot['scope'];
  let claimed: YapaStatusSnapshot['claimed'] = { total: 0, tasks: [] };
  let open: YapaTaskGroup = { total: 0, tasks: [] };
  let openedBySession: YapaTaskGroup = { total: 0, tasks: [] };
  let otherOpen: YapaTaskGroup = { total: 0, tasks: [] };
  let openByState: YapaTaskStateGroup[] = [];
  let lineage: YapaSessionLineage | undefined;
  let scopeKnown = false;
  let tasksKnown = false;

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
      if (tasksEnabled) {
        let tasks: TaskListResult[] = [];
        try {
          tasks = await listTasks({ collection: detection.collection, includeComplete: true, includeUpcoming: false });
          tasksKnown = true;
        } catch {
          tasksKnown = false;
        }
        let activeSpec: ProjectSpecRevision | null = null;
        let specHead: Awaited<ReturnType<typeof getProjectSpecHead>> = null;
        try {
          activeSpec = await getActiveProjectSpec(detection.collection);
          if (activeSpec) specHead = await getProjectSpecHead(detection.collection);
        } catch {
          activeSpec = null;
          specHead = null;
        }
        const openTasks = tasks.filter(t => !isTaskClosed(t.metadata));
        const lineageSessionIds = sessionLineageIds(ctx, sessionId);
        const parentIds = parentIdsByChild(openTasks);
        // Resolve linked memories and related tasks so the task card can show
        // readable context instead of raw ids.
        let linkedMemories: Map<string, YapaLinkedMemory> | undefined;
        let linkedTasks: Map<string, { title: string; status?: string }> | undefined;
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
            const foundTasks = new Map<string, { title: string; status?: string }>();
            for (const doc of docs) {
              if (doc.metadata?.type === 'task') {
                const status = cleanText(doc.metadata?.status, 24);
                foundTasks.set(doc.id, {
                  title: cleanText(doc.content, 300) ?? doc.id,
                  ...(status ? { status } : {}),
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
        const grouped = classifyTasks(openTasks, claims, {
          sessionId,
          localUser,
          lineageSessionIds,
          activeSpec,
          specHeadCreatedAt: specHead?.createdAt,
          ...(linkedMemories ? { memories: linkedMemories } : {}),
          ...(linkedTasks ? { taskLinks: linkedTasks } : {}),
          ...(parentIds.size > 0 ? { parents: parentIds } : {}),
        });
        // Only this Session's claims are "claimed"; the unclaimed backlog is
        // the part that can be long.
        claimed = { total: grouped.claimed.length, tasks: grouped.claimed };
        open = {
          total: grouped.open.length,
          tasks: capTasksKeepingParents(grouped.open, OPEN_TASK_LIMIT, parentIds),
        };
        openedBySession = {
          total: grouped.openedBySession.length,
          tasks: capTasksKeepingParents(grouped.openedBySession, OPEN_TASK_LIMIT, parentIds),
        };
        otherOpen = {
          total: grouped.otherOpen.length,
          tasks: capTasksKeepingParents(grouped.otherOpen, OPEN_TASK_LIMIT, parentIds),
        };
        openByState = groupOpenByState(grouped.openedBySession, grouped.otherOpen, parentIds);
        const lineageTasks = tasks
          .filter(task => {
            const created = cleanText(task.metadata?.created_by_session, 128);
            const closed = cleanText(task.metadata?.closed_by_session, 128);
            return (!!created && lineageSessionIds.has(created)) || (!!closed && lineageSessionIds.has(closed));
          })
          .sort((a, b) => {
            const stamp = (task: TaskListResult) => Number(
              task.metadata?.closed_at ?? task.metadata?.completed_at ?? task.metadata?.updated_at ?? task.metadata?.created_at ?? 0,
            );
            return stamp(b) - stamp(a);
          });
        if (lineageTasks.length > 0) {
          const views: YapaTaskView[] = [];
          for (const task of lineageTasks.slice(0, 20)) {
            const metadata = { ...task.metadata };
            delete metadata.claim;
            delete metadata.claim_unshared;
            const groupedTask = classifyTasks([{ ...task, metadata }], new Map(), {
              sessionId,
              localUser,
              lineageSessionIds,
              activeSpec,
              specHeadCreatedAt: specHead?.createdAt,
              ...(parentIds.size > 0 ? { parents: parentIds } : {}),
            });
            const view = groupedTask.claimed[0] ?? groupedTask.open[0];
            if (view) views.push(view);
          }
          lineage = {
            sessions: [...lineageSessionIds],
            total: lineageTasks.length,
            tasks: views,
          };
        }
      }
    }
  }

  const nowSec = Math.floor(now / 1000);
  let flow: YapaFlowSummary | undefined;
  if (tasksEnabled && scope) {
    try {
      const report = await buildFlowReport({
        collection: scope.collection,
        since: nowSec - FLOW_WINDOW_DAYS * 86_400,
        until: nowSec,
        now: nowSec,
      });
      flow = flowSummaryOf(report, now);
    } catch {
      flow = undefined;
    }
  }
  const portfolio = tasksEnabled && sessionId ? await readFlowPortfolio(nowSec, scope?.collection) : undefined;

  return {
    version: VERSION,
    ...(latest ? { latest } : {}),
    sync: {
      state,
      configured,
      ...(visibleHealth?.at !== undefined ? { at: visibleHealth.at } : {}),
      ...(visibleHealth?.since !== undefined ? { since: visibleHealth.since } : {}),
      ...(visibleHealth?.last_ok_at !== undefined ? { lastOkAt: visibleHealth.last_ok_at } : {}),
      ...(visibleHealth?.interval_ms !== undefined ? { intervalMs: visibleHealth.interval_ms } : {}),
      ...(visibleHealth?.unpushed !== undefined ? { unpushed: visibleHealth.unpushed } : {}),
      ...(message ? { message } : {}),
      ...(remotes ? { remotes } : {}),
    },
    scopeKnown,
    tasksEnabled,
    tasksKnown,
    ...(scope ? { scope } : {}),
    claimed,
    open: { ...open, openedBySession, other: otherOpen, byState: openByState },
    ...(lineage ? { lineage } : {}),
    ...(flow ? { flow } : {}),
    ...(portfolio ? { portfolio } : {}),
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
          await refreshUpdateForPanel();
          const snapshot = await buildStatusSnapshot(ctx as unknown as StatusHostContext, getResolved, {
            sessionId,
            cwd,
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
