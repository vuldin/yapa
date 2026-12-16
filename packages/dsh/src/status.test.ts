import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createConfig,
  createLocalStore,
  getStore,
  resetConfig,
  resetStore,
  setConfig,
  setStore,
  type Lease,
  type TaskListResult,
} from '@yapa/core';
import { resolveConfig } from './config.js';
import { VERSION } from './version.js';
import {
  buildStatusSnapshot,
  classifyTasks,
  registerStatusRoute,
  STATUS_PATH,
  updateForDisplay,
} from './status.js';

const ENV_KEYS = [
  'YAPA_SYNC_HEALTH_FILE',
  'YAPA_SCOPE_FILE',
  'YAPA_LEASE_STATE_DIR',
  'YAPA_LOCAL_COORD_DIR',
  'YAPA_USERNAME',
  'YAPA_SYNC_ENABLED',
  'YAPA_UPDATE_CHECK',
  'YAPA_DEVICE_ID',
] as const;

let dir: string;
let previousEnv: Record<string, string | undefined>;

function task(id: string, metadata: Record<string, any>, title = `Task ${id}`): TaskListResult {
  return { id, title, collection: 'project-demo', metadata };
}

function lease(key: string, over: Partial<Lease> = {}): Lease {
  return {
    collection: 'project-demo',
    key,
    holder: { user: 'tester', session: 'ds-sess', device: null },
    title: null,
    scope: [],
    ttl_seconds: 7200,
    acquired_at: 100,
    heartbeat_at: 100,
    expires_at: 7300,
    expired: false,
    took_over_from: null,
    ...over,
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-dsh-status-'));
  previousEnv = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  process.env.YAPA_SYNC_HEALTH_FILE = join(dir, 'sync-health.json');
  process.env.YAPA_SCOPE_FILE = join(dir, 'scope.json');
  process.env.YAPA_LEASE_STATE_DIR = join(dir, 'leases');
  process.env.YAPA_LOCAL_COORD_DIR = join(dir, 'coord');
  process.env.YAPA_USERNAME = 'tester';
  process.env.YAPA_SYNC_ENABLED = 'false';
  process.env.YAPA_UPDATE_CHECK = 'false';
  process.env.YAPA_DEVICE_ID = 'test-device';
  setConfig(createConfig({
    YAPA_SYNC_HEALTH_FILE: join(dir, 'sync-health.json'),
    YAPA_SCOPE_FILE: join(dir, 'scope.json'),
    YAPA_LEASE_STATE_DIR: join(dir, 'leases'),
    YAPA_LOCAL_COORD_DIR: join(dir, 'coord'),
    YAPA_USERNAME: 'tester',
    YAPA_SYNC_ENABLED: 'false',
    YAPA_UPDATE_CHECK: 'false',
    YAPA_DEVICE_ID: 'test-device',
  }));
  setStore(createLocalStore(join(dir, 'store')));
});

afterEach(() => {
  resetStore();
  resetConfig();
  for (const key of ENV_KEYS) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
  rmSync(dir, { recursive: true, force: true });
});

describe('task classification', () => {
  it('shows only this session\'s claims and hides claims held elsewhere', () => {
    const tasks = [
      task('a', { status: 'pending', priority: 'low', due_date: 200 }),
      task('b', { status: 'in_progress', priority: 'high' }),
      task('c', { status: 'in_progress', priority: 'medium' }),
      task('d', { status: 'in_progress', claim_unshared: 'ds-sess', updated_at: 300 }),
      task('e', { status: 'in_progress', claim_unshared: 'other-sess', updated_at: 200 }),
      task('f', { status: 'in_progress', priority: 'high' }),
      task('g', { status: 'in_progress', priority: 'low' }),
    ];
    const claims = new Map<string, Lease>([
      ['b', lease('b', { acquired_at: 150 })],
      ['c', lease('c', { holder: { user: 'tester', session: 'other-sess', device: null } })],
      ['f', lease('f', { holder: { user: 'alex', session: 'alex-sess', device: null } })],
    ]);

    const { claimed, open } = classifyTasks(tasks, claims, { sessionId: 'ds-sess', localUser: 'tester' });

    expect(claimed.map(t => t.id)).toEqual(['b', 'd']);
    expect(open.map(t => t.id)).toEqual(['a', 'g']);
    expect(claimed[0].claim).toMatchObject({ kind: 'mine', mine: true, shared: true, since: 150_000 });
    expect(claimed[1].claim).toMatchObject({ kind: 'unshared', mine: true, shared: false, since: 300_000 });
    expect(open[0].dueDate).toBe(200_000);
    expect(open[1].claim).toMatchObject({ kind: 'none', shared: true });
    expect([...claimed, ...open].map(t => t.id)).not.toContain('c');
    expect([...claimed, ...open].map(t => t.id)).not.toContain('e');
    expect([...claimed, ...open].map(t => t.id)).not.toContain('f');
  });

  it('hides in-progress work when claims are unreadable, except this session\'s local held marker', () => {
    const tasks = [
      task('a', { status: 'pending' }),
      task('b', { status: 'in_progress' }),
      task('c', { status: 'in_progress', claim_unshared: 'other-sess', updated_at: 100 }),
      task('d', { status: 'in_progress', claim_unshared: 'ds-sess', updated_at: 100 }),
      task('e', { status: 'in_progress', priority: 'high' }),
    ];
    const { claimed, open } = classifyTasks(tasks, undefined, {
      sessionId: 'ds-sess',
      localUser: 'tester',
      held: new Set(['e']),
    });
    expect(open.map(t => t.id)).toEqual(['a']);
    expect(claimed.map(t => t.id)).toEqual(['d', 'e']);
    expect(claimed[0].claim).toMatchObject({ kind: 'unshared', mine: true });
    expect(claimed[1].claim).toMatchObject({ kind: 'mine', mine: true });
    expect([...claimed, ...open].map(t => t.id)).not.toContain('b');
    expect([...claimed, ...open].map(t => t.id)).not.toContain('c');
  });
});

describe('status snapshot', () => {
  it('reports local-only sync with no health record, and capture off when configured off', async () => {
    const snapshot = await buildStatusSnapshot(
      { sessions: { get: () => undefined } },
      () => resolveConfig({ captureResponses: false }),
      { now: 1_000_000 },
    );
    expect(snapshot.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(snapshot.sync).toMatchObject({ state: 'disabled', configured: false });
    expect(snapshot.capture).toEqual({ enabled: false, failing: false, known: true });
    expect(snapshot.scopeKnown).toBe(false);
    expect(snapshot.tasksKnown).toBe(false);
    expect(snapshot.scope).toBeUndefined();
    expect(snapshot.claimed).toEqual({ total: 0, tasks: [] });
    expect(snapshot.open).toEqual({ total: 0, tasks: [] });
  });

  it('shows healthy sync, capture failure, update state, scope, and its session\'s claimed task', async () => {
    const now = 1_000_000_000;
    writeFileSync(join(dir, 'sync-health.json'), JSON.stringify({
      status: 'ok', at: now - 60_000, last_ok_at: now - 60_000, interval_ms: 300_000,
      unpushed: 2, remote: 'acme',
    }));
    writeFileSync(join(dir, 'capture-health.json'), JSON.stringify({
      at: now, days: {}, last_ok_at: now - 10_000,
      last_error: { at: now - 1_000, stage: 'extractor', error: 'boom' },
    }));
    writeFileSync(join(dir, 'update-check.json'), JSON.stringify({
      current: '1.0.0', latest: '9.9.9', checked_at: now,
    }));
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    mkdirSync(join(dir, 'projects', 'demo'), { recursive: true });
    await getStore().addDocument('project-demo', 'task-open', 'Open work', {
      type: 'task', status: 'pending', priority: 'high',
    });
    await getStore().addDocument('project-demo', 'task-mine', 'Claimed work', {
      type: 'task', status: 'in_progress', priority: 'medium',
      claim_unshared: 'ds-sess', updated_at: Math.floor(now / 1000),
    });
    const ctx = {
      sessions: {
        get: (id: string) => id === 'ds-sess'
          ? { header: { cwd: join(dir, 'projects', 'demo') } }
          : undefined,
      },
    };

    const snapshot = await buildStatusSnapshot(ctx, () => resolveConfig({
      syncEnabled: true,
      syncDatabaseUrl: 'postgres://x',
    }), {
      sessionId: 'ds-sess', localUser: 'tester', now,
    });

    expect(snapshot).toMatchObject({
      latest: '9.9.9',
      sync: { state: 'ok', configured: true, remote: 'acme', unpushed: 2 },
      capture: { enabled: true, failing: true, known: true },
      scopeKnown: true,
      tasksKnown: true,
      scope: { collection: 'project-demo', localOnly: false, ambiguous: false },
    });
    expect(snapshot.claimed.total).toBe(1);
    expect(snapshot.claimed.tasks[0]).toMatchObject({
      id: 'task-mine', title: 'Claimed work', status: 'in_progress',
      claim: { kind: 'unshared', mine: true },
    });
    expect(snapshot.open.total).toBe(1);
    expect(snapshot.open.tasks[0]).toMatchObject({ id: 'task-open', title: 'Open work' });
  });

  it('applies the stale-ok rule and preserves the last check time', async () => {
    const now = 1_000_000_000;
    writeFileSync(join(dir, 'sync-health.json'), JSON.stringify({
      status: 'ok', at: now - 20 * 60_000, interval_ms: 300_000,
    }));
    const snapshot = await buildStatusSnapshot(
      { sessions: { get: () => undefined } },
      () => resolveConfig({ syncEnabled: true, syncDatabaseUrl: 'postgres://x' }),
      { now },
    );
    expect(snapshot.sync.state).toBe('unknown');
    expect(snapshot.sync.at).toBe(now - 20 * 60_000);
  });

  it('surfaces a signed-out state', async () => {
    const now = 1_000_000_000;
    writeFileSync(join(dir, 'sync-health.json'), JSON.stringify({
      status: 'signed_out', at: now, since: now - 3_600_000,
    }));
    const snapshot = await buildStatusSnapshot(
      { sessions: { get: () => undefined } },
      () => resolveConfig({ syncEnabled: true, syncDatabaseUrl: 'postgres://x' }),
      { now },
    );
    expect(snapshot.sync).toMatchObject({ state: 'signed_out' });
    expect(snapshot.sync).not.toHaveProperty('signIn');
  });

  it('does not advertise an update that is not newer than this release', async () => {
    const now = 1_000_000_000;
    writeFileSync(join(dir, 'update-check.json'), JSON.stringify({
      current: VERSION, latest: VERSION, checked_at: now,
    }));
    const snapshot = await buildStatusSnapshot({ sessions: { get: () => undefined } }, () => resolveConfig({}), { now });
    expect(snapshot.latest).toBeUndefined();
  });

  it('advertises a release only when the current version is known and older', () => {
    expect(updateForDisplay({ latest: '9.9.9' }, '0.0.0')).toBeUndefined();
    expect(updateForDisplay({ latest: '9.9.9' }, '1.0.0')).toBe('9.9.9');
    expect(updateForDisplay({ latest: '1.0.0' }, '1.0.0')).toBeUndefined();
    expect(updateForDisplay({ latest: '1.0.0' }, '2.0.0')).toBeUndefined();
  });

  it('hides a stale remote and health record when sync is disabled', async () => {
    const now = 1_000_000_000;
    writeFileSync(join(dir, 'sync-health.json'), JSON.stringify({
      status: 'ok', at: now, interval_ms: 300_000, unpushed: 2, remote: 'acme',
    }));
    const snapshot = await buildStatusSnapshot(
      { sessions: { get: () => undefined } },
      () => resolveConfig({ remoteName: 'configured-remote' }),
      { now },
    );
    expect(snapshot.sync).toMatchObject({ state: 'disabled', configured: false });
    expect(snapshot.sync.remote).toBeUndefined();
    expect(snapshot.sync.unpushed).toBeUndefined();
  });

  it('caps task rows per group while reporting the complete counts', async () => {
    const now = 1_000_000_000;
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    mkdirSync(join(dir, 'projects', 'demo'), { recursive: true });
    for (let i = 0; i < 13; i++) {
      await getStore().addDocument('project-demo', `task-${i}`, `Open work ${i}`, {
        type: 'task', status: 'pending', priority: 'medium',
      });
    }
    const snapshot = await buildStatusSnapshot({
      sessions: { get: () => ({ header: { cwd: join(dir, 'projects', 'demo') } }) },
    }, () => resolveConfig({}), { sessionId: 'ds-sess', now });
    expect(snapshot.open.total).toBe(13);
    expect(snapshot.open.tasks).toHaveLength(12);
    expect(snapshot.open.tasks.map(t => t.id)).toEqual(
      Array.from({ length: 12 }, (_, i) => `task-${i}`),
    );
  });

  it('reports all claimed tasks instead of capping them', async () => {
    const now = 1_000_000_000;
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    mkdirSync(join(dir, 'projects', 'demo'), { recursive: true });
    for (let i = 0; i < 13; i++) {
      await getStore().addDocument('project-demo', `claimed-${i}`, `Claimed work ${i}`, {
        type: 'task', status: 'in_progress', priority: 'medium',
        claim_unshared: 'ds-sess', updated_at: Math.floor(now / 1000),
      });
    }
    const snapshot = await buildStatusSnapshot({
      sessions: { get: () => ({ header: { cwd: join(dir, 'projects', 'demo') } }) },
    }, () => resolveConfig({}), { sessionId: 'ds-sess', localUser: 'tester', now });
    expect(snapshot.claimed.total).toBe(13);
    expect(snapshot.claimed.tasks).toHaveLength(13);
  });

  it('marks capture as unknown when capture is on but its record is unreadable', async () => {
    const snapshot = await buildStatusSnapshot({ sessions: { get: () => undefined } }, () => resolveConfig({}), { now: 1_000_000 });
    expect(snapshot.capture).toEqual({ enabled: true, failing: false, known: false });
  });
});

describe('status route', () => {
  it('registers an authenticated GET route under /api and returns a snapshot', async () => {
    const routes: any[] = [];
    const ctx = {
      sessions: { get: () => undefined },
      inject: (deps: string[], callback: (child: any) => void) => {
        expect(deps).toEqual(['connection']);
        callback({
          connection: {
            fetch: {
              register: (route: any) => {
                routes.push(route);
                return () => {};
              },
            },
          },
        });
      },
    };
    registerStatusRoute(ctx as any, () => resolveConfig({}));
    expect(routes).toHaveLength(1);
    expect(routes[0]).toMatchObject({ path: STATUS_PATH, methods: ['GET'], requestBody: 'buffered' });

    const response = await routes[0].fetch(new Request('http://localhost/api/yapa.status'));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = await response.json() as any;
    expect(typeof body.version).toBe('string');
    expect(body.sync.state).toBe('disabled');
  });

  it('returns a small error response when the snapshot cannot be built', async () => {
    const routes: any[] = [];
    const ctx = {
      sessions: { get: () => undefined },
      inject: (_deps: string[], callback: (child: any) => void) => {
        callback({ connection: { fetch: { register: (route: any) => { routes.push(route); return () => {}; } } } });
      },
    };
    registerStatusRoute(ctx as any, () => { throw new Error('config unavailable'); });
    const response = await routes[0].fetch(new Request('http://localhost/api/yapa.status'));
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'YAPA status unavailable' });
  });

  it('trims the ?session= id and uses it to select this session\'s local claim', async () => {
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    mkdirSync(join(dir, 'projects', 'demo'), { recursive: true });
    const nowSeconds = Math.floor(Date.now() / 1000);
    await getStore().addDocument('project-demo', 'route-claimed', 'Route claimed', {
      type: 'task',
      status: 'in_progress',
      priority: 'high',
      claim: {
        user: 'tester',
        session: 'ds-sess',
        device: null,
        acquired_at: nowSeconds - 60,
        heartbeat_at: nowSeconds - 60,
        expires_at: nowSeconds + 3600,
        ttl_seconds: 7200,
        shared: true,
      },
    });
    const routes: any[] = [];
    const ctx = {
      sessions: { get: () => ({ header: { cwd: join(dir, 'projects', 'demo') } }) },
      inject: (_deps: string[], callback: (child: any) => void) => {
        callback({ connection: { fetch: { register: (route: any) => { routes.push(route); return () => {}; } } } });
      },
    };
    registerStatusRoute(ctx as any, () => resolveConfig({}));

    const selected = await (await routes[0].fetch(
      new Request('http://localhost/api/yapa.status?session=%20ds-sess%20'),
    )).json() as any;
    expect(selected.claimed.total).toBe(1);
    expect(selected.claimed.tasks[0].id).toBe('route-claimed');

    const none = await (await routes[0].fetch(
      new Request('http://localhost/api/yapa.status'),
    )).json() as any;
    expect(none.claimed.total).toBe(0);
  });
});
