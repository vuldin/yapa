import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mocks = vi.hoisted(() => ({
  nextTasks: vi.fn(async () => { throw new Error('queue unavailable'); }),
  openWaits: vi.fn(async () => []),
}));

vi.mock('@yapa/core', async importOriginal => {
  const actual = await importOriginal<typeof import('@yapa/core')>();
  return { ...actual, nextTasks: mocks.nextTasks, openWaits: mocks.openWaits };
});

import {
  createConfig,
  createLocalStore,
  getStore,
  resetConfig,
  resetStore,
  setConfig,
  setStore,
} from '@yapa/core';
import { resolveConfig } from './config.js';
import { buildStatusSnapshot } from './status.js';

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

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-dsh-lists-unavailable-'));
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
  mocks.nextTasks.mockClear();
  mocks.openWaits.mockClear();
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

describe('panel list classification failure', () => {
  it('marks the open-task lists unavailable instead of showing a wrong section', async () => {
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    mkdirSync(join(dir, 'projects', 'demo'), { recursive: true });
    await getStore().addDocument('project-demo', 'ready-task', 'Ready task', {
      type: 'task', status: 'pending', priority: 'medium',
    });

    const snapshot = await buildStatusSnapshot(
      { sessions: { get: () => undefined } },
      () => resolveConfig({}),
      { sessionId: 'ds-unavailable', cwd: join(dir, 'projects', 'demo'), localUser: 'tester', now: 1_000_000_000 },
    );

    expect(snapshot.tasksKnown).toBe(true);
    expect(snapshot.taskListsKnown).toBe(false);
    expect(snapshot.lists).toBeUndefined();
    expect(snapshot.claimed).toEqual({ total: 0, tasks: [] });
    expect(snapshot.open.total).toBe(1);
    expect(mocks.nextTasks).toHaveBeenCalled();
  });

  it('treats an unreadable wait as open instead of showing the task in a ready section', async () => {
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    mkdirSync(join(dir, 'projects', 'demo'), { recursive: true });
    await getStore().addDocument('project-demo', 'waiting-task', 'Waiting task', {
      type: 'task', status: 'pending', priority: 'medium', waits_on: ['decision-open'],
    });
    mocks.nextTasks.mockResolvedValueOnce({ ready: [{ id: 'waiting-task' }] });
    mocks.openWaits.mockRejectedValueOnce(new Error('wait lookup failed'));

    const snapshot = await buildStatusSnapshot(
      { sessions: { get: () => undefined } },
      () => resolveConfig({}),
      { sessionId: 'ds-wait-failure', cwd: join(dir, 'projects', 'demo'), localUser: 'tester', now: 1_000_000_000 },
    );

    expect(snapshot.tasksKnown).toBe(true);
    expect(snapshot.taskListsKnown).toBe(true);
    expect(snapshot.lists?.needsHuman.entries.map(entry => entry.task.id)).toEqual(['waiting-task']);
    expect(snapshot.lists?.ready.entries).toEqual([]);
  });
});
