import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  setHostLLMCaller,
  setStore,
} from '@yapa/core';
import { TASK_START_PATH, registerTaskStartRoute } from './task-start-route.js';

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
  dir = mkdtempSync(join(tmpdir(), 'yapa-dsh-task-start-'));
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
  setHostLLMCaller(undefined);
  resetStore();
  resetConfig();
  for (const key of ENV_KEYS) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
  rmSync(dir, { recursive: true, force: true });
});

function route(sessions?: Map<string, any>) {
  const routes: any[] = [];
  const ctx = {
    inject: (_deps: string[], callback: (child: any) => void) => {
      callback({ connection: { fetch: { register: (value: any) => { routes.push(value); return () => {}; } } } });
    },
    ...(sessions ? { sessions: { get: (id: string) => sessions.get(id) } } : {}),
  };
  registerTaskStartRoute(ctx as any);
  return routes[0];
}

function post(body: unknown): Request {
  return new Request(`http://localhost${TASK_START_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('task start route', () => {
  it('claims an open task for the approved session', async () => {
    await getStore().addDocument('project-demo', 'task-1', 'Task one', {
      type: 'task', status: 'pending', priority: 'medium', tags: [], notes: '',
    });
    const response = await route().fetch(post({
      taskId: 'task-1', collection: 'project-demo', sessionId: 'ds-new',
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: 'task-1', collection: 'project-demo' });
    const task = await getTask('task-1');
    expect(task?.metadata.status).toBe('in_progress');
    expect(task?.metadata.claim).toMatchObject({ session: 'ds-new' });
  });

  it('selects a parent task as the session scope for any number of sessions, claiming nothing (vuldin-872)', async () => {
    const { sessionParent } = await import('./parent-scope.js');
    await getStore().addDocument('project-demo', 'parent-1', 'Parent one', {
      type: 'task', status: 'pending', priority: 'high', tags: ['program'], program: true, notes: '',
    });
    const handler = route();
    for (const sessionId of ['ds-a', 'ds-b']) {
      const response = await handler.fetch(post({ taskId: 'parent-1', collection: 'project-demo', sessionId }));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ id: 'parent-1', collection: 'project-demo', scope: 'parent' });
      expect(sessionParent(sessionId)).toBe('parent-1');
    }
    const task = await getTask('parent-1');
    expect(task?.metadata.status).toBe('pending');
    expect(task?.metadata.claim).toBeUndefined();
  });

  it('refuses a task another session already claimed', async () => {
    await getStore().addDocument('project-demo', 'task-2', 'Task two', {
      type: 'task', status: 'pending', priority: 'medium', tags: [], notes: '',
    });
    const handler = route();
    expect((await handler.fetch(post({
      taskId: 'task-2', collection: 'project-demo', sessionId: 'session-one',
    }))).status).toBe(200);
    const second = await handler.fetch(post({
      taskId: 'task-2', collection: 'project-demo', sessionId: 'session-two',
    }));
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({
      code: 'task_claimed',
      error: 'Task is already claimed',
      message: expect.stringContaining('task-2'),
    });
  });

  it('runs a fresh spec check when starting a pending task whose check is stale', async () => {
    const installed = await installBaselineProjectSpec('project-demo');
    await getStore().addDocument('project-demo', 'task-spec-stale', 'Stale spec check', {
      type: 'task', status: 'pending', priority: 'medium', tags: [], notes: '',
      value: 'Why this matters', acceptance: 'A check', size_hint: 'small',
      spec_check: {
        revision: 'spec-rev-old', outcome: 'conforms', clauses: ['SCOPE-1'],
        rationale: 'Old check.', assessor: 'agent:test', assessed_at: 1_800_000_000,
      },
    });
    setHostLLMCaller(async () => JSON.stringify({
      outcome: 'conforms',
      clauses: ['SCOPE-1'],
      rationale: 'The current task fits the active spec.',
    }));
    const response = await route().fetch(post({
      taskId: 'task-spec-stale', collection: 'project-demo', sessionId: 'ds-new',
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: 'task-spec-stale', collection: 'project-demo' });
    expect((await getTask('task-spec-stale'))?.metadata).toMatchObject({
      status: 'in_progress',
      spec_check: { revision: installed.revision.id, outcome: 'conforms' },
    });
  });

  it('refuses to start when the fresh spec check is unclear', async () => {
    await installBaselineProjectSpec('project-demo');
    await getStore().addDocument('project-demo', 'task-spec-unclear', 'Ambiguous task', {
      type: 'task', status: 'pending', priority: 'medium', tags: [], notes: '',
      value: 'Why this matters', acceptance: 'A check', size_hint: 'small',
    });
    setHostLLMCaller(async () => JSON.stringify({
      outcome: 'unclear',
      clauses: ['SCOPE-1'],
      rationale: 'The task needs clarification.',
    }));
    const response = await route().fetch(post({
      taskId: 'task-spec-unclear', collection: 'project-demo', sessionId: 'ds-new',
    }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: 'task_spec_admission',
      gate: 'spec-clarity',
    });
    expect((await getTask('task-spec-unclear'))?.metadata).toMatchObject({
      status: 'pending',
      spec_gate: { kind: 'spec-clarity', next_actor: 'agent' },
    });
  });

  it('returns a definition-of-ready refusal when the start claim lacks ready fields', async () => {
    await installBaselineProjectSpec('project-demo');
    await getStore().addDocument('project-demo', 'task-spec-dor', 'Task missing its definition of ready', {
      type: 'task', status: 'pending', priority: 'medium', tags: [], notes: '',
      acceptance: 'A check', size_hint: 'small',
    });
    setHostLLMCaller(async () => JSON.stringify({
      outcome: 'conforms',
      clauses: ['SCOPE-1'],
      rationale: 'The task fits the active spec.',
    }));
    const response = await route().fetch(post({
      taskId: 'task-spec-dor', collection: 'project-demo', sessionId: 'ds-new',
    }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: 'task_definition_of_ready',
      missing: expect.arrayContaining(['value']),
    });
    expect((await getTask('task-spec-dor'))?.metadata).toMatchObject({
      status: 'pending', spec_gate: { kind: 'definition-of-ready' },
    });
  });

  it('refuses a proposed task with the intake reason and leaves it untouched', async () => {
    await getStore().addDocument('project-demo', 'task-proposed', 'Proposed task', {
      type: 'task', status: 'proposed', priority: 'high', tags: [], notes: '',
    });
    const response = await route().fetch(post({
      taskId: 'task-proposed', collection: 'project-demo', sessionId: 'ds-new',
    }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: 'task_intake',
      error: 'Task is still proposed',
      message: expect.stringContaining('still proposed'),
    });
    expect((await getTask('task-proposed'))?.metadata.status).toBe('proposed');
  });

  it('claims a verifying task in place instead of moving it back to work', async () => {
    await getStore().addDocument('project-demo', 'task-verifying', 'Verifying task', {
      type: 'task', status: 'verifying', priority: 'medium', tags: [], notes: '',
    });
    const response = await route().fetch(post({
      taskId: 'task-verifying', collection: 'project-demo', sessionId: 'ds-new',
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: 'task-verifying', collection: 'project-demo' });
    const task = await getTask('task-verifying');
    expect(task?.metadata.status).toBe('verifying');
    expect(task?.metadata.claim).toMatchObject({ session: 'ds-new' });
  });

  it('refuses to start a verifying task that needs a person', async () => {
    await getStore().addDocument('project-demo', 'task-verifying-person', 'Verifying task needing a person', {
      type: 'task', status: 'verifying', priority: 'medium', tags: ['needs-human'], notes: '',
    });
    const response = await route().fetch(post({
      taskId: 'task-verifying-person', collection: 'project-demo', sessionId: 'ds-new',
    }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'task_needs_person' });
    const task = await getTask('task-verifying-person');
    expect(task?.metadata.status).toBe('verifying');
    expect(task?.metadata.claim).toBeUndefined();
  });

  it('refuses to start a task behind a spec-change gate', async () => {
    for (const [id, status] of [['task-ready-spec-change', 'pending'], ['task-verifying-spec-change', 'verifying']] as const) {
      await getStore().addDocument('project-demo', id, 'Task behind a spec change', {
        type: 'task', status, priority: 'medium', tags: [], notes: '',
        spec_gate: { kind: 'spec-change', reason: 'needs a spec change', next_actor: 'agent', target: 'vuldin-999' },
      });
      const response = await route().fetch(post({
        taskId: id, collection: 'project-demo', sessionId: 'ds-new',
      }));
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: 'task_needs_person' });
      const task = await getTask(id);
      expect(task?.metadata.status).toBe(status);
      expect(task?.metadata.claim).toBeUndefined();
    }
  });

  it('rejects malformed requests without claiming', async () => {
    const response = await route().fetch(post(Object.create(null)));
    expect(response.status).toBe(400);
  });

  it('refuses to claim a task in another workspace from the session panel', async () => {
    const projects = join(dir, 'projects');
    const dsh = join(projects, 'dsh');
    const yapa = join(projects, 'yapa');
    mkdirSync(dsh, { recursive: true });
    mkdirSync(yapa, { recursive: true });
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [projects] }));
    await getStore().addDocument('project-yapa', 'task-yapa', 'YAPA task', {
      type: 'task', status: 'pending', priority: 'medium', tags: [], notes: '',
    });
    const handler = route(new Map([['ds-dsh', { header: { cwd: dsh } }]]));
    const response = await handler.fetch(post({
      taskId: 'task-yapa', collection: 'project-yapa', sessionId: 'ds-dsh',
    }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'workspace_access' });
    expect((await getTask('task-yapa'))?.metadata.status).toBe('pending');
  });
});
