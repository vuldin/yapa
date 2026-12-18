import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createConfig,
  createLocalStore,
  getStore,
  getTask,
  installBaselineProjectSpec,
  resetConfig,
  resetStore,
  setConfig,
  setStore,
} from '@yapa/core';
import {
  TASK_REJECTION_REASON,
  TASK_REVIEW_PATH,
  registerTaskReviewRoute,
} from './task-review-route.js';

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
  dir = mkdtempSync(join(tmpdir(), 'yapa-dsh-task-review-'));
  previousEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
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

function route() {
  const routes: any[] = [];
  const ctx = {
    inject: (_deps: string[], callback: (child: any) => void) => {
      callback({ connection: { fetch: { register: (value: any) => { routes.push(value); return () => {}; } } } });
    },
  };
  registerTaskReviewRoute(ctx as any);
  return routes[0];
}

function post(body: unknown): Request {
  return new Request(`http://localhost${TASK_REVIEW_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const DOR = {
  value: 'Why this matters',
  acceptance: 'A check that proves it is done',
  size_hint: '<= 1 day',
};

describe('task review route', () => {
  it('accepts a ready proposed task into pending', async () => {
    await getStore().addDocument('project-demo', 'task-ready', 'Ready proposal', {
      type: 'task', status: 'proposed', priority: 'medium', tags: [], notes: '', ...DOR,
    });
    const response = await route().fetch(post({
      taskId: 'task-ready', collection: 'project-demo', decision: 'accept', sessionId: 'ds-sess',
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: 'task-ready', collection: 'project-demo', status: 'pending' });
    const task = await getTask('task-ready');
    expect(task?.metadata).toMatchObject({ status: 'pending', ...DOR });
  });

  it('refuses to accept a proposed task missing its definition of ready', async () => {
    await getStore().addDocument('project-demo', 'task-missing', 'Missing DoR', {
      type: 'task', status: 'proposed', priority: 'medium', tags: [], notes: '',
    });
    const response = await route().fetch(post({
      taskId: 'task-missing', collection: 'project-demo', decision: 'accept',
    }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: 'task_definition_of_ready',
      error: 'Task is missing its definition of ready',
      missing: ['value', 'acceptance', 'size_hint'],
    });
    expect((await getTask('task-missing'))?.metadata.status).toBe('proposed');
  });

  it('refuses to move a spec-gated proposal to ready', async () => {
    const installed = await installBaselineProjectSpec('project-demo');
    await getStore().addDocument('project-demo', 'task-spec-gated', 'Spec-gated proposal', {
      type: 'task', status: 'proposed', priority: 'medium', tags: [], notes: '',
      ...DOR,
      spec_check: {
        revision: installed.revision.id,
        outcome: 'needs-spec-change',
        clauses: ['SCOPE-2'],
        rationale: 'The task needs a project-specific rule.',
        assessor: 'agent:test',
        assessed_at: 1_800_000_000,
      },
    });
    const response = await route().fetch(post({
      taskId: 'task-spec-gated', collection: 'project-demo', decision: 'accept',
    }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: 'task_spec_admission',
      error: 'Spec admission is not satisfied',
      gate: 'spec-change',
      reason: expect.stringContaining('spec change is required'),
    });
    expect((await getTask('task-spec-gated'))?.metadata.status).toBe('proposed');
  });

  it('refuses an experiment proposal missing hypothesis or discard criteria', async () => {
    await getStore().addDocument('project-demo', 'task-experiment', 'Experiment proposal', {
      type: 'task', status: 'proposed', priority: 'medium', tags: [], notes: '',
      ...DOR, task_type: 'experiment', hypothesis: 'It may work',
    });
    const response = await route().fetch(post({
      taskId: 'task-experiment', collection: 'project-demo', decision: 'accept',
    }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: 'task_experiment',
      error: 'Task is missing experiment details',
    });
    expect((await getTask('task-experiment'))?.metadata.status).toBe('proposed');
  });

  it('rejects a proposed task as cancelled with the standard review reason', async () => {
    await getStore().addDocument('project-demo', 'task-reject', 'Rejected proposal', {
      type: 'task', status: 'proposed', priority: 'medium', tags: [], notes: '',
    });
    const response = await route().fetch(post({
      taskId: 'task-reject', collection: 'project-demo', decision: 'reject', sessionId: 'ds-sess',
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      id: 'task-reject', collection: 'project-demo', status: 'complete', resolution: 'cancelled',
    });
    expect((await getTask('task-reject'))?.metadata).toMatchObject({
      status: 'complete',
      resolution: 'cancelled',
      close_reason: TASK_REJECTION_REASON,
    });
  });

  it('refuses a task that is no longer proposed', async () => {
    await getStore().addDocument('project-demo', 'task-pending', 'Already ready', {
      type: 'task', status: 'pending', priority: 'medium', tags: [], notes: '', ...DOR,
    });
    const handler = route();
    for (const decision of ['accept', 'reject']) {
      const response = await handler.fetch(post({
        taskId: 'task-pending', collection: 'project-demo', decision,
      }));
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        code: 'task_not_proposed',
        error: 'Task is no longer proposed',
      });
    }
    expect((await getTask('task-pending'))?.metadata.status).toBe('pending');
  });

  it('rejects malformed requests without changing anything', async () => {
    const handler = route();
    expect((await handler.fetch(post(Object.create(null)))).status).toBe(400);
    expect((await handler.fetch(post({
      taskId: 'task-1', collection: 'project-demo', decision: 'maybe',
    }))).status).toBe(400);
  });
});
