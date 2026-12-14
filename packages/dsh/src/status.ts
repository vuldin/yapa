/**
 * The Host half of the Session panel's YAPA section.
 *
 * It reads the same local records as the Claude Code status line
 * (sync-health.json, capture-health.json, update-check.json) plus the Session's
 * scope and tasks, and offers them over one authenticated exact Fetch route.
 * The route is local display data: it never returns a sync URL, credential or
 * task note, and a failure degrades to a small `{ error }` response.
 *
 * @module yapa/status
 */
import type { Context } from '@deepseek-ai/cordis';
import {
  captureFailing,
  captureHealthFile,
  claimMetadataOf,
  compareVersions,
  detectCollection,
  heldKeys,
  isSyncableCollection,
  isSyncConfigured,
  listTasks,
  localClaimsFor,
  readCaptureHealth,
  readSyncHealth,
  readUpdateState,
  updateStatePath,
  type CaptureHealth,
  type Lease,
  type SyncHealth,
  type TaskListResult,
} from '@yapa/core';
import type { ResolvedConfig } from './config.js';
import { VERSION } from './version.js';
import { ensureSessionScope } from './scope.js';
import type {
  YapaStatusSnapshot,
  YapaSyncState,
  YapaTaskClaim,
  YapaTaskView,
} from './status-types.js';

/** Where the browser reaches the Host snapshot. */
export const STATUS_PATH = '/api/yapa.status';

/** Open-task rows returned; `total` still reports the complete count. */
export const OPEN_TASK_LIMIT = 12;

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
  opts: { sessionId?: string; localUser?: string; held?: ReadonlySet<string> } = {},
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

    if (disposition === 'hidden') continue;

    const view: YapaTaskView = {
      id: cleanText(task.id, 128) ?? task.id,
      title: cleanText(task.title, 300) ?? cleanText(meta.title, 300) ?? task.id,
      status: typeof meta.status === 'string' ? meta.status : 'pending',
      ...(typeof meta.priority === 'string' ? { priority: meta.priority } : {}),
      ...(typeof meta.due_date === 'number' ? { dueDate: milliseconds(meta.due_date) } : {}),
      ...(claim ? { claim } : {}),
    };

    if (disposition === 'claimed') claimed.push(view);
    else open.push(view);
  }

  return { claimed, open };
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
  const resolved = getResolved();
  const core = resolved.core;
  const configured = safe(() => isSyncConfigured(core), false);
  const health = safe(() => readSyncHealth(core.SYNC_HEALTH_FILE), undefined as SyncHealth | undefined);
  const state = configured ? syncStateOf(health, configured, now) : 'disabled';
  // A health record (or a configured remote name) left over from before sync
  // was disabled must not keep rendering as the current remote.
  const visibleHealth = state === 'disabled' ? undefined : health;
  const remote = state === 'disabled'
    ? undefined
    : cleanText(visibleHealth?.remote, 32) ?? cleanText(core.REMOTE_NAME, 32);
  const signIn = state === 'signed_out'
    ? cleanText(visibleHealth?.sign_in, 80) ?? 'run: gcloud auth login'
    : undefined;
  const message = state === 'error' ? cleanText(visibleHealth?.message, 120) : undefined;
  const captureEnabled = resolved.captureResponses !== false;
  // Both records live beside SYNC_HEALTH_FILE; core derives the paths from
  // the active config, which the plugin set from its resolved row config.
  const captureHealth = safe(
    () => readCaptureHealth(captureHealthFile()),
    undefined as CaptureHealth | undefined,
  );
  const failing = captureEnabled
    ? safe(() => captureFailing(captureHealth, now), false)
    : false;
  const captureKnown = captureEnabled ? captureHealth !== undefined : true;

  const update = safe(() => readUpdateState(updateStatePath()), undefined);
  const latest = updateForDisplay(update);

  let scope: YapaStatusSnapshot['scope'];
  let claimed: YapaStatusSnapshot['claimed'] = { total: 0, tasks: [] };
  let open: YapaStatusSnapshot['open'] = { total: 0, tasks: [] };
  let scopeKnown = false;
  let tasksKnown = false;

  const sessionId = opts.sessionId;
  const session = sessionId ? ctx.sessions?.get(sessionId) : undefined;
  if (session) {
    const cwd = session.header?.cwd;
    if (cwd) await safeAsync(() => ensureSessionScope(cwd), undefined);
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
      let tasks: TaskListResult[] = [];
      try {
        tasks = await listTasks({ collection: detection.collection, includeComplete: false, includeUpcoming: false });
        tasksKnown = true;
      } catch {
        tasksKnown = false;
      }
      // Claims are read from the local task documents (their `claim` metadata
      // is synced with the task). The older local held marker covers a claim
      // made before that metadata existed; no remote/MCP round-trip is needed.
      const localUser = opts.localUser ?? core.USERNAME;
      const claims = localClaimsFor(tasks, Math.floor(now / 1000));
      if (sessionId) {
        // classifyTasks' own held fallback only runs without a claim map;
        // the panel always has one, so synthesize legacy held claims here.
        const held = new Set(safe(() => heldKeys(sessionId, detection.collection), [] as string[]));
        for (const task of tasks) {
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
      const grouped = classifyTasks(tasks, claims, {
        sessionId,
        localUser,
      });
      // Only this Session's claims are "claimed"; the unclaimed backlog is
      // the part that can be long.
      claimed = { total: grouped.claimed.length, tasks: grouped.claimed };
      open = { total: grouped.open.length, tasks: grouped.open.slice(0, OPEN_TASK_LIMIT) };
    }
  }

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
      ...(remote ? { remote } : {}),
      ...(signIn ? { signIn } : {}),
      ...(message ? { message } : {}),
    },
    capture: { enabled: captureEnabled, failing, known: captureKnown },
    scopeKnown,
    tasksKnown,
    ...(scope ? { scope } : {}),
    claimed,
    open,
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
          const snapshot = await buildStatusSnapshot(ctx as unknown as StatusHostContext, getResolved, {
            sessionId,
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
