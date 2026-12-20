import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createConfig, createLocalStore, getStore, getTask, resetConfig, resetStore, setConfig, setStore,
} from '@yapa/core';
import { TASK_SPEC_CHANGE_PATH, registerTaskSpecChangeRoute } from './task-spec-change-route.js';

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
  dir = mkdtempSync(join(tmpdir(), 'yapa-dsh-task-spec-change-'));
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
  registerTaskSpecChangeRoute(ctx as any);
  return routes[0];
}

function post(body: unknown): Request {
  return new Request(`http://localhost${TASK_SPEC_CHANGE_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function addSpecRequest(id = 'spec-request-1', request: Record<string, unknown> = {}) {
  await getStore().addDocument('project-demo', id, 'Revise project spec: SCOPE-2', {
    type: 'task', status: 'pending', priority: 'high', tags: ['spec-change', 'spec'], notes: '',
    spec_change_request: { revisionId: 'spec-rev-1', clauses: ['SCOPE-2'], target: 'baseline', ...request },
  });
}

describe('task spec-change text route', () => {
  async function addBatch(id: string, overrides: Record<string, unknown> = {}) {
    const brief = { text: 'Old brief', version: 1 };
    await getStore().addDocument('project-demo', id, 'Spec-change batch: project-demo\'s own spec', {
      type: 'task', status: 'pending', priority: 'high', tags: ['spec-change', 'spec', 'spec-change-batch'], notes: '',
      spec_change_request: {
        revisionId: 'spec-rev-1', clauses: ['SCOPE-2'], target: 'project:project-demo', proposedChange: brief.text,
      },
      spec_change_batch: {
        target: 'project:project-demo', revisionId: 'spec-rev-1',
        items: [{
          id: 'item-1', source: 'task:t-1', sourceTaskIds: [], clauses: ['SCOPE-2'], goal: 'Widen scope',
          waitingTaskIds: [], originalRevisionId: 'spec-rev-1', disposition: 'open', addedAt: 1,
        }],
        brief, state: 'collecting', nextItemNumber: 2,
      },
      ...overrides,
    });
  }

  it('writes a batch review brief with the expected version and refuses stale or versionless writes', async () => {
    await addBatch('batch-1');
    const handler = route();
    const saved = await handler.fetch(post({
      taskId: 'batch-1', collection: 'project-demo',
      proposedChange: 'New brief for the batch.', expectedVersion: 1,
    }));
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({
      id: 'batch-1', collection: 'project-demo', proposedChange: 'New brief for the batch.', briefVersion: 2, changed: true,
    });
    const task = await getTask('batch-1');
    expect(task?.metadata.spec_change_batch.brief).toMatchObject({
      text: 'New brief for the batch.', version: 2, edited: true, updatedBy: 'tester',
    });
    expect(task?.metadata.spec_change_request.proposedChange).toBe('New brief for the batch.');

    const stale = await handler.fetch(post({
      taskId: 'batch-1', collection: 'project-demo',
      proposedChange: 'Stale edit.', expectedVersion: 1,
    }));
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({
      code: 'spec_brief_stale', currentVersion: 2, currentText: 'New brief for the batch.',
    });
    // The stale edit was not written.
    expect((await getTask('batch-1'))?.metadata.spec_change_batch.brief.text).toBe('New brief for the batch.');

    const versionless = await handler.fetch(post({
      taskId: 'batch-1', collection: 'project-demo', proposedChange: 'No version.',
    }));
    expect(versionless.status).toBe(409);
    expect(await versionless.json()).toMatchObject({ code: 'spec_brief_version_required' });
  });

  it('refuses a brief write from another drafting owner and names the holder', async () => {
    const now = Math.floor(Date.now() / 1000);
    await addBatch('batch-owned', {
      status: 'in_progress',
      claim: {
        user: 'tester', session: 'agent-session-7', device: 'test-device',
        acquired_at: now, heartbeat_at: now, expires_at: now + 3600, ttl_seconds: 3600, shared: true,
      },
    });
    const response = await route().fetch(post({
      taskId: 'batch-owned', collection: 'project-demo',
      proposedChange: 'Person edit while agent drafts.', expectedVersion: 1,
    }));
    expect(response.status).toBe(409);
    const body = await response.json() as any;
    expect(body).toMatchObject({ code: 'spec_batch_owner', holder: { user: 'tester', session: 'agent-session-7' } });
    expect(String(body.message)).toContain('agent-session-7');
    expect((await getTask('batch-owned'))?.metadata.spec_change_batch.brief.text).toBe('Old brief');
  });

  it('saves the edited proposed-change text while keeping the rest of the request', async () => {
    await addSpecRequest();
    const response = await route().fetch(post({
      taskId: 'spec-request-1',
      collection: 'project-demo',
      proposedChange: 'Change goal: allow agents to raise spec changes.\n\nDetails: add the missing scope.',
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      id: 'spec-request-1',
      collection: 'project-demo',
      proposedChange: 'Change goal: allow agents to raise spec changes.\n\nDetails: add the missing scope.',
    });
    const saved = await getTask('spec-request-1');
    expect(saved?.metadata.spec_change_request).toMatchObject({
      revisionId: 'spec-rev-1',
      clauses: ['SCOPE-2'],
      target: 'baseline',
      proposedChange: 'Change goal: allow agents to raise spec changes.\n\nDetails: add the missing scope.',
    });
  });

  it('refuses empty text and tasks that are not open spec-change requests', async () => {
    await addSpecRequest();
    const handler = route();
    const empty = await handler.fetch(post({ taskId: 'spec-request-1', collection: 'project-demo', proposedChange: '  ' }));
    expect(empty.status).toBe(400);

    await getStore().addDocument('project-demo', 'ordinary-1', 'Ordinary task', {
      type: 'task', status: 'pending', priority: 'medium', tags: [], notes: '',
    });
    const ordinary = await handler.fetch(post({ taskId: 'ordinary-1', collection: 'project-demo', proposedChange: 'Nope' }));
    expect(ordinary.status).toBe(409);

    await getStore().addDocument('project-demo', 'closed-1', 'Closed request', {
      type: 'task', status: 'complete', resolution: 'cancelled', priority: 'high', tags: ['spec-change'], notes: '',
      spec_change_request: { revisionId: 'spec-rev-1', clauses: ['SCOPE-2'], proposedChange: 'old' },
    });
    const closed = await handler.fetch(post({ taskId: 'closed-1', collection: 'project-demo', proposedChange: 'New' }));
    expect(closed.status).toBe(409);

    await getStore().addDocument('project-demo', 'published-1', 'Published request', {
      type: 'task', status: 'pending', priority: 'high', tags: ['spec-change'], notes: '',
      spec_change_request: {
        revisionId: 'spec-rev-1', clauses: ['SCOPE-2'], proposedChange: 'old',
        publishedRevisionId: 'spec-rev-2',
      },
    });
    const published = await handler.fetch(post({ taskId: 'published-1', collection: 'project-demo', proposedChange: 'New' }));
    expect(published.status).toBe(409);
  });
});
