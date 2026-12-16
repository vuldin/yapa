import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The panel must never ask a remote/MCP coordination surface for claims.
const mocks = vi.hoisted(() => ({
  claimsFor: vi.fn(async () => { throw new Error('remote claimsFor must not be used by the Session panel'); }),
}));

vi.mock('@yapa/core', async importOriginal => {
  const actual = await importOriginal<typeof import('@yapa/core')>();
  return { ...actual, claimsFor: mocks.claimsFor };
});

import {
  createConfig,
  createLocalStore,
  getStore,
  noteLeaseHeld,
  resetConfig,
  resetStore,
  setConfig,
  setStore,
} from '@yapa/core';
import { resolveConfig } from './config.js';
import { buildStatusSnapshot, OPEN_TASK_LIMIT } from './status.js';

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

const NOW = 1_000_000_000;
const NOW_SECONDS = Math.floor(NOW / 1000);

let dir: string;
let previousEnv: Record<string, string | undefined>;

function claim(session: string, overrides: Record<string, any> = {}) {
  return {
    user: 'tester',
    session,
    device: null,
    acquired_at: NOW_SECONDS - 60,
    heartbeat_at: NOW_SECONDS - 60,
    expires_at: NOW_SECONDS + 3600,
    ttl_seconds: 7200,
    shared: true,
    ...overrides,
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-dsh-status-claims-'));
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
  mocks.claimsFor.mockClear();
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

describe('local-first claim display', () => {
  it('reads this session\'s live claim from local task metadata and never calls remote claimsFor', async () => {
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    mkdirSync(join(dir, 'projects', 'demo'), { recursive: true });
    await getStore().addDocument('project-demo', 'task-mine', 'Claimed work', {
      type: 'task', status: 'in_progress', priority: 'high', claim: claim('ds-sess'),
    });
    await getStore().addDocument('project-demo', 'task-other', 'Someone else\'s work', {
      type: 'task', status: 'in_progress', priority: 'high', claim: claim('other-sess'),
    });
    await getStore().addDocument('project-demo', 'task-unshared', 'Offline work', {
      type: 'task', status: 'in_progress', claim_unshared: 'ds-sess', updated_at: NOW_SECONDS - 5,
    });

    const snapshot = await buildStatusSnapshot({
      sessions: { get: () => ({ header: { cwd: join(dir, 'projects', 'demo') } }) },
    }, () => resolveConfig({}), { sessionId: 'ds-sess', localUser: 'tester', now: NOW });

    expect(snapshot.tasksKnown).toBe(true);
    expect(snapshot.claimed.tasks.map(task => task.id).sort()).toEqual(['task-mine', 'task-unshared']);
    expect(snapshot.claimed.tasks.find(task => task.id === 'task-mine')?.claim).toMatchObject({
      kind: 'mine', mine: true, shared: true, session: 'ds-sess', since: (NOW_SECONDS - 60) * 1000,
    });
    expect(snapshot.claimed.tasks.map(task => task.id)).not.toContain('task-other');
    expect(mocks.claimsFor).not.toHaveBeenCalled();
  });

  it('falls back to this session\'s local held marker when the task has no claim metadata', async () => {
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    mkdirSync(join(dir, 'projects', 'demo'), { recursive: true });
    await getStore().addDocument('project-demo', 'task-held', 'Held work', {
      type: 'task', status: 'in_progress', priority: 'high', updated_at: NOW_SECONDS - 30,
    });
    noteLeaseHeld('ds-sess', 7200, NOW_SECONDS, { collection: 'project-demo', key: 'task-held' });

    const snapshot = await buildStatusSnapshot({
      sessions: { get: () => ({ header: { cwd: join(dir, 'projects', 'demo') } }) },
    }, () => resolveConfig({}), { sessionId: 'ds-sess', localUser: 'tester', now: NOW });

    expect(snapshot.claimed.tasks[0]).toMatchObject({
      id: 'task-held', claim: { kind: 'mine', mine: true, session: 'ds-sess' },
    });
    expect(mocks.claimsFor).not.toHaveBeenCalled();
  });

  it('does not revive expired claim metadata from the local marker', async () => {
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    mkdirSync(join(dir, 'projects', 'demo'), { recursive: true });
    await getStore().addDocument('project-demo', 'task-expired', 'Lapsed work', {
      type: 'task', status: 'in_progress', priority: 'high', claim: claim('ds-sess', { expires_at: NOW_SECONDS - 1 }),
    });
    noteLeaseHeld('ds-sess', 7200, NOW_SECONDS, { collection: 'project-demo', key: 'task-expired' });

    const snapshot = await buildStatusSnapshot({
      sessions: { get: () => ({ header: { cwd: join(dir, 'projects', 'demo') } }) },
    }, () => resolveConfig({}), { sessionId: 'ds-sess', localUser: 'tester', now: NOW });

    expect(snapshot.claimed.tasks.map(task => task.id)).not.toContain('task-expired');
    expect(snapshot.open.tasks.map(task => task.id)).toContain('task-expired');
    expect(mocks.claimsFor).not.toHaveBeenCalled();
  });

  it('returns every claimed task and caps only the open list', async () => {
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    mkdirSync(join(dir, 'projects', 'demo'), { recursive: true });
    for (let i = 0; i < 14; i++) {
      await getStore().addDocument('project-demo', `claimed-${i}`, `Claimed ${i}`, {
        type: 'task', status: 'in_progress', priority: 'high', claim: claim('ds-sess'),
      });
    }
    for (let i = 0; i < 15; i++) {
      await getStore().addDocument('project-demo', `open-${i}`, `Open ${i}`, {
        type: 'task', status: 'pending', priority: 'medium',
      });
    }

    const snapshot = await buildStatusSnapshot({
      sessions: { get: () => ({ header: { cwd: join(dir, 'projects', 'demo') } }) },
    }, () => resolveConfig({}), { sessionId: 'ds-sess', localUser: 'tester', now: NOW });

    expect(snapshot.claimed.total).toBe(14);
    expect(snapshot.claimed.tasks).toHaveLength(14);
    expect(snapshot.open.total).toBe(15);
    expect(snapshot.open.tasks).toHaveLength(OPEN_TASK_LIMIT);
    expect(snapshot.open.openedBySession).toEqual({ total: 0, tasks: [] });
    expect(snapshot.open.other.total).toBe(15);
    expect(snapshot.open.other.tasks).toHaveLength(OPEN_TASK_LIMIT);
    expect(mocks.claimsFor).not.toHaveBeenCalled();
  });
});
