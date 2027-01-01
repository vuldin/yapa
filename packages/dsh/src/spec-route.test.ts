import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createConfig,
  createLocalStore,
  createTaskWithMetadata,
  getActiveProjectSpec,
  getProjectSpecApproval,
  getTask,
  installBaselineProjectSpec,
  publishHumanSpecEdit,
  resetConfig,
  resetStore,
  setConfig,
  setHostLLMCaller,
  setStore,
  type TaskSpecCheck,
} from '@yapa/core';
import {
  SPEC_APPROVAL_CHANNEL,
  SPEC_APPROVAL_PATH,
  SPEC_EDIT_PATH,
  SPEC_PATH,
  registerSpecRoute,
} from './spec-route.js';

const ENV_KEYS = [
  'YAPA_SYNC_HEALTH_FILE',
  'YAPA_SCOPE_FILE',
  'YAPA_LEASE_STATE_DIR',
  'YAPA_LOCAL_COORD_DIR',
  'YAPA_LOCAL_STORE_PATH',
  'YAPA_USERNAME',
  'YAPA_SYNC_ENABLED',
  'YAPA_UPDATE_CHECK',
  'YAPA_DEVICE_ID',
] as const;

let dir: string;
let previousEnv: Record<string, string | undefined>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-dsh-spec-route-'));
  previousEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  process.env.YAPA_SYNC_HEALTH_FILE = join(dir, 'sync-health.json');
  process.env.YAPA_SCOPE_FILE = join(dir, 'scope.json');
  process.env.YAPA_LEASE_STATE_DIR = join(dir, 'leases');
  process.env.YAPA_LOCAL_COORD_DIR = join(dir, 'coord');
  process.env.YAPA_LOCAL_STORE_PATH = join(dir, 'store');
  process.env.YAPA_USERNAME = 'tester';
  process.env.YAPA_SYNC_ENABLED = 'false';
  process.env.YAPA_UPDATE_CHECK = 'false';
  process.env.YAPA_DEVICE_ID = 'test-device';
  setConfig(createConfig({
    YAPA_SYNC_HEALTH_FILE: join(dir, 'sync-health.json'),
    YAPA_SCOPE_FILE: join(dir, 'scope.json'),
    YAPA_LEASE_STATE_DIR: join(dir, 'leases'),
    YAPA_LOCAL_COORD_DIR: join(dir, 'coord'),
    YAPA_LOCAL_STORE_PATH: join(dir, 'store'),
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

function route(path: string) {
  const routes: any[] = [];
  const ctx = {
    inject: (_deps: string[], callback: (child: any) => void) => {
      callback({ connection: { fetch: { register: (value: any) => { routes.push(value); return () => {}; } } } });
    },
  };
  registerSpecRoute(ctx as any);
  const found = routes.find(value => value.path === path);
  if (!found) throw new Error(`route ${path} was not registered`);
  return found;
}

const DOR = {
  value: 'Why this matters',
  acceptance: 'A check that proves it is done',
  size_hint: '<= 1 day',
};

function check(revision: string, outcome: TaskSpecCheck['outcome'], revise: string[] = ['SCOPE-2']): TaskSpecCheck {
  return {
    revision,
    outcome,
    clauses: ['SCOPE-2'],
    ...(outcome === 'needs-spec-change' || outcome === 'auto-amendable' ? { revise } : {}),
    rationale: 'The check requires a project-specific rule first.',
    assessor: 'agent:test',
    assessed_at: 1_800_000_000,
  };
}

async function openProjectRequest(project: string, waitingTitle: string) {
  const installed = await installBaselineProjectSpec(project);
  const seeded = await publishHumanSpecEdit({
    project,
    expectedRevision: installed.revision.id,
    content: `${installed.revision.content}\n### DEMO-RELEASE-1 — Release wording {authority=human-only}\nRelease notes use the project's own terms.\n`,
    approvedBy: 'owner',
    channel: 'test-human',
  });
  const base = seeded.revision;
  const waiting = await createTaskWithMetadata(waitingTitle, {
    status: 'pending', ...DOR,
    spec_check: { ...check(base.id, 'needs-spec-change'), revise: ['DEMO-RELEASE-1'] },
  }, project);
  return { base, waiting, requestId: waiting.metadata.spec_gate?.target as string };
}

describe('authenticated project spec routes', () => {
  it('saves a person\'s direct edit as a new human-approved revision and refuses a stale save', async () => {
    const project = 'project-demo';
    const installed = await installBaselineProjectSpec(project);
    const content = `${installed.revision.content}\n### DEMO-EDIT-1 — Edited in DSH {authority=human-only}\nAdded in the spec editor.\n`;
    const post = (payload: unknown) => route(SPEC_EDIT_PATH).fetch(new Request(`http://localhost${SPEC_EDIT_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }));

    const response = await post({
      collection: project, expectedRevision: installed.revision.id, content, approvedBy: 'agent', channel: 'spoofed',
    });
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body).toMatchObject({
      revision: expect.stringMatching(/^spec-rev-/),
      changes: { addedClauseIds: ['DEMO-EDIT-1'] },
      spec: { revision: body.revision, content },
    });
    const active = await getActiveProjectSpec(project);
    expect(active).toMatchObject({ id: body.revision, content, origin: 'human-approved', parentRevisionId: installed.revision.id });
    expect(await getProjectSpecApproval(project, active!.approvalId!)).toMatchObject({
      approvedBy: 'tester', channel: SPEC_APPROVAL_CHANNEL,
    });

    const stale = await post({ collection: project, expectedRevision: installed.revision.id, content: `${content}\nMore.\n` });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'spec_revision_stale', activeRevision: body.revision });
    expect((await getActiveProjectSpec(project))?.id).toBe(body.revision);

    const missing = await post({ collection: project, content });
    expect(missing.status).toBe(400);
  });

  it('reads the active revision with clause metadata', async () => {
    const project = 'project-demo';
    const installed = await installBaselineProjectSpec(project);
    const response = await route(SPEC_PATH).fetch(new Request(
      `http://localhost${SPEC_PATH}?collection=${project}`,
    ));
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body.spec).toMatchObject({
      project,
      revision: installed.revision.id,
      clauses: expect.arrayContaining([
        expect.objectContaining({ id: 'SCOPE-2', authority: 'human-only', body: expect.any(String) }),
      ]),
      content: installed.revision.content,
    });
  });

  it('publishes a human-approved revision with the runner and channel set by the route', async () => {
    const project = 'project-demo';
    const { base, waiting, requestId } = await openProjectRequest(project, 'Add a project-specific behavior');
    expect(requestId).toBeTruthy();

    setHostLLMCaller(async () => JSON.stringify({
      outcome: 'conforms', clauses: ['SCOPE-2'], rationale: 'The waiting task now fits the project spec.',
    }));
    const content = `${base.content}\n### DEMO-PROJECT-1 — Release wording {authority=human-only}\nRelease notes use the project's own terms.\n`;
    const response = await route(SPEC_APPROVAL_PATH).fetch(new Request(
      `http://localhost${SPEC_APPROVAL_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          taskId: requestId,
          collection: project,
          expectedRevision: base.id,
          content,
          evidence: 'Owner reviewed the new clause in DSH.',
          approvedBy: 'agent',
          channel: 'spoofed',
        }),
      },
    ));
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body).toMatchObject({ requestCompleted: true, revision: expect.stringMatching(/^spec-rev-/) });

    const active = await getActiveProjectSpec(project);
    expect(active?.content).toBe(content);
    expect(active?.origin).toBe('human-approved');
    expect(active?.approvalId).toBeTruthy();
    const approval = await getProjectSpecApproval(project, active!.approvalId!);
    expect(approval).toMatchObject({
      approvedBy: 'tester',
      channel: SPEC_APPROVAL_CHANNEL,
      parentRevisionId: base.id,
      requestId,
    });
    const request = await getTask(requestId);
    expect(request?.metadata).toMatchObject({
      status: 'complete',
      spec_change_request: { publishedRevisionId: active?.id },
    });
    const after = await getTask(waiting.id);
    expect(after?.metadata).toMatchObject({
      status: 'proposed',
      spec_check: { revision: active?.id, outcome: 'conforms' },
    });
  });

  it('refuses an approval based on a stale active spec revision', async () => {
    const project = 'project-demo';
    const { base, requestId } = await openProjectRequest(project, 'Stale approval task');
    const response = await route(SPEC_APPROVAL_PATH).fetch(new Request(
      `http://localhost${SPEC_APPROVAL_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          taskId: requestId, collection: project,
          expectedRevision: 'spec-rev-old',
          content: `${base.content}\n### DEMO-EXTRA-1 — Extra {authority=human-only}\nExtra rule.\n`,
          evidence: 'Owner reviewed it.',
        }),
      },
    ));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'spec_revision_stale' });
    expect((await getActiveProjectSpec(project))?.id).toBe(base.id);
    expect((await getTask(requestId))?.metadata.status).toBe('pending');
  });

  it('refuses over-length approval evidence instead of truncating it', async () => {
    const project = 'project-demo';
    const { base, requestId } = await openProjectRequest(project, 'Evidence length task');
    const response = await route(SPEC_APPROVAL_PATH).fetch(new Request(
      `http://localhost${SPEC_APPROVAL_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          taskId: requestId, collection: project,
          expectedRevision: base.id,
          content: `${base.content}\n### DEMO-EXTRA-1 — Extra {authority=human-only}\nExtra rule.\n`,
          evidence: 'x'.repeat(2001),
        }),
      },
    ));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('evidence') });
    expect((await getTask(requestId))?.metadata.status).toBe('pending');
  });

  it('refuses approval of a task that is not an open spec-change request', async () => {
    const project = 'project-demo';
    const installed = await installBaselineProjectSpec(project);
    const ordinary = await createTaskWithMetadata('Ordinary task', {
      status: 'pending', ...DOR,
    }, project);
    const response = await route(SPEC_APPROVAL_PATH).fetch(new Request(
      `http://localhost${SPEC_APPROVAL_PATH}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          taskId: ordinary.id, collection: project,
          expectedRevision: installed.revision.id,
          content: 'Not a revision', evidence: 'none',
        }),
      },
    ));
    expect(response.status).toBe(409);
    expect((await getTask(ordinary.id))?.metadata.status).toBe('proposed');
  });
});
