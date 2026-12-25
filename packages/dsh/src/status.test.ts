import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createConfig,
  createLocalStore,
  getStore,
  installBaselineProjectSpec,
  nextTasks,
  resetConfig,
  resetStore,
  setConfig,
  setStore,
  type Lease,
  type TaskListResult,
} from '@yapa/core';
import { resolveConfig } from './config.js';
import { VERSION } from './version.js';
import type { YapaStatusSnapshot, YapaTaskView } from './status-types.js';
import {
  __testing,
  buildStatusSnapshot,
  classifyTasks,
  openSpecChangeBatchTask,
  parentIdsByChild,
  registerStatusRoute,
  STATUS_PATH,
  updateForDisplay,
} from './status.js';

/** Every task row the snapshot's action lists carry on their current pages. */
function listTasks(snapshot: { lists?: YapaStatusSnapshot['lists'] }): YapaTaskView[] {
  return Object.values(snapshot.lists ?? {})
    .flatMap(page => page.entries)
    .flatMap(entry => [entry.task, ...(entry.children ?? [])]);
}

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
  __testing.reset();
  resetStore();
  resetConfig();
  for (const key of ENV_KEYS) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
  rmSync(dir, { recursive: true, force: true });
});

describe('task classification', () => {
  it('maps direct children of program parents as parent links', () => {
    const tasks = [
      task('parent', { status: 'pending', program: true, depends_on: ['child-a', 'child-b'] }, 'Parent'),
      task('child-a', { status: 'pending', blocks: ['parent'] }, 'Child A'),
      task('child-b', { status: 'pending' }, 'Child B'),
      task('ordinary', { status: 'pending', depends_on: ['child-b'] }, 'Ordinary task'),
    ];
    const parents = parentIdsByChild(tasks);
    expect([...parents.entries()]).toEqual([['child-a', 'parent'], ['child-b', 'parent']]);
    const { open } = classifyTasks(tasks, new Map(), { parents });
    expect(open.find(item => item.id === 'child-a')?.parentId).toBe('parent');
    expect(open.find(item => item.id === 'child-b')?.parentId).toBe('parent');
    expect(open.find(item => item.id === 'ordinary')?.parentId).toBeUndefined();
  });

  it('maps spec checks, admission gates and next actors into task cards', () => {
    const activeSpec = {
      id: 'spec-rev-2',
      project: 'project-demo',
      sequence: 2,
      content: '### DEMO-SCOPE-1 — Local scope {authority=human-only} {overrides=SCOPE-2}\nLocal scope.\n',
      contentHash: '',
      clauses: [{ id: 'SCOPE-2', title: 'Spec silence is not permission', authority: 'human-only' }],
      origin: 'human-approved',
      authorityBasis: 'human approval',
      createdAt: 100,
    } as any;
    const baseCheck = {
      revision: 'spec-rev-2',
      outcome: 'needs-spec-change',
      clauses: ['SCOPE-2'],
      rationale: 'Needs a new rule.',
      assessor: 'agent:test',
      assessed_at: 1_800_000_000,
    };
    const tasks = [
      task('ready', { status: 'pending', spec_check: { ...baseCheck, outcome: 'conforms' } }),
      task('fix', { status: 'pending', spec_check: { ...baseCheck, outcome: 'defect-fix' } }),
      task('gated', {
        status: 'proposed',
        spec_check: { ...baseCheck, revise: ['SCOPE-2'] },
        spec_gate: { kind: 'spec-change', reason: 'Revise SCOPE-2 first', next_actor: 'agent', target: 'request-1' },
      }),
      task('conflict', { status: 'proposed', spec_check: { ...baseCheck, outcome: 'conflict' } }),
      task('request', {
        status: 'pending',
        spec_change_request: {
          revisionId: 'spec-rev-2', clauses: ['SCOPE-2'], target: 'project:project-demo',
          proposedChange: 'Change goal: revise SCOPE-2.',
        },
      }),
    ];
    const { open } = classifyTasks(tasks, new Map(), { activeSpec });
    const byId = new Map(open.map(item => [item.id, item]));
    expect(byId.get('ready')).toMatchObject({
      specCheck: {
        revision: 'spec-rev-2', outcome: 'conforms', clauses: ['SCOPE-2'],
        overrides: [{ clause: 'SCOPE-2', by: ['DEMO-SCOPE-1'] }],
        rationale: 'Needs a new rule.', assessor: 'agent:test', assessedAt: 1_800_000_000,
      },
      specAdmission: { applicable: true, ready: true, revision: 'spec-rev-2' },
    });
    expect(byId.get('fix')).toMatchObject({
      specCheck: { outcome: 'defect-fix' },
      specAdmission: { applicable: true, ready: true, revision: 'spec-rev-2' },
    });
    expect(byId.get('gated')?.specGate).toEqual({
      kind: 'spec-change', reason: 'Revise SCOPE-2 first', nextActor: 'agent', target: 'request-1',
    });
    expect(byId.get('gated')?.specCheck).toMatchObject({ outcome: 'needs-spec-change', revise: ['SCOPE-2'] });
    expect(byId.get('gated')?.specAdmission).toMatchObject({ applicable: true, ready: false });
    expect(byId.get('conflict')?.specGate).toMatchObject({
      kind: 'human-decision', nextActor: 'human',
    });
    expect(byId.get('conflict')?.specAdmission).toMatchObject({ applicable: true, ready: false });
    expect(byId.get('request')?.specChangeRequest).toEqual({
      revisionId: 'spec-rev-2', clauses: ['SCOPE-2'], target: 'project:project-demo',
      proposedChange: 'Change goal: revise SCOPE-2.',
      targetText: "project-demo's own spec",
    });
  });

  it('shows a spec read failure distinctly and keeps a pre-spec legacy marker', () => {
    const activeSpec = {
      id: 'spec-rev-2', project: 'project-demo', sequence: 2, content: '', contentHash: '',
      clauses: [{ id: 'SCOPE-2', title: 'Spec silence is not permission', authority: 'human-only' }],
      origin: 'human-approved', authorityBasis: 'human approval', createdAt: 100,
    } as any;
    const legacy = classifyTasks([task('legacy', { status: 'pending', created_at: 50 })], new Map(), {
      activeSpec, specHeadCreatedAt: 100,
    });
    expect(legacy.open[0]).toMatchObject({ specAdmission: { legacy: true, applicable: true, ready: false } });
    expect(legacy.open[0].specUnavailable).toBeUndefined();

    const unavailable = classifyTasks([task('unavailable', { status: 'pending' })], new Map(), {
      specUnavailable: { source: 'active-spec', reason: 'store unavailable' },
    });
    expect(unavailable.open[0]).toMatchObject({
      specUnavailable: { source: 'active-spec', reason: 'store unavailable' },
      specAdmission: { applicable: true, ready: false, reason: expect.stringContaining('store unavailable') },
    });
  });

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

  it('carries the task details used by the start approval prompt', () => {
    const { open } = classifyTasks([task('a', {
      status: 'pending',
      priority: 'high',
      notes: 'line one\nline two',
      tags: ['ui', 'beta'],
      depends_on: ['user-0'],
      blocks: ['user-2'],
      created_by_session: 'ds-sess',
      created_by_actor: 'capture',
      recurrence_pattern: 'weekly',
      recurrence_interval: 2,
      recurrence_tz: 'America/Chicago',
      reviewed_at: 100,
      verified_commit: 'abc123',
      claim_scope: ['repo:web'],
      duration_minutes: 30,
      created_at: 90,
      updated_at: 100,
    })], new Map(), { sessionId: 'ds-sess', localUser: 'tester' });
    expect(open[0]).toMatchObject({
      id: 'a',
      notes: 'line one\nline two',
      tags: ['ui', 'beta'],
      dependsOn: ['user-0'],
      blocks: ['user-2'],
      createdBySession: 'ds-sess',
      createdByActor: 'capture',
      recurrence: { pattern: 'weekly', interval: 2, timezone: 'America/Chicago' },
      reviewedAt: 100_000,
      verifiedCommit: 'abc123',
      claimScope: ['repo:web'],
      durationMinutes: 30,
      createdAt: 90_000,
      updatedAt: 100_000,
    });
  });

  it('attaches readable context for memories the task links to or waits on', () => {
    const { open } = classifyTasks([task('a', {
      status: 'pending',
      memory_ids: ['mem-1', 'mem-2'],
      waits_on: ['mem-2', 'task-x'],
    })], new Map(), {
      sessionId: 'ds-sess',
      localUser: 'tester',
      memories: new Map([
        ['mem-1', { id: 'mem-1', kind: 'finding', status: 'open', content: 'First context' }],
        ['mem-2', { id: 'mem-2', content: 'Second context' }],
      ]),
    });
    expect(open[0].linkedMemories).toEqual([
      { id: 'mem-1', kind: 'finding', status: 'open', content: 'First context' },
      { id: 'mem-2', content: 'Second context' },
    ]);
  });

  it('attaches readable titles for linked tasks and blockers', () => {
    const { open } = classifyTasks([task('a', {
      status: 'pending',
      depends_on: ['vuldin-1'],
      blocks: ['vuldin-2'],
      waits_on: ['vuldin-3'],
    })], new Map(), {
      sessionId: 'ds-sess',
      localUser: 'tester',
      taskLinks: new Map([
        ['vuldin-1', { title: 'Prerequisite', status: 'pending' }],
        ['vuldin-2', { title: 'Dependent', status: 'pending' }],
        ['vuldin-3', { title: 'Waited-on task' }],
      ]),
    });
    expect(open[0].linkedTasks).toEqual([
      { id: 'vuldin-1', title: 'Prerequisite', status: 'ready', relation: 'dependsOn' },
      { id: 'vuldin-2', title: 'Dependent', status: 'ready', relation: 'blocks' },
      { id: 'vuldin-3', title: 'Waited-on task', relation: 'waitsOn' },
    ]);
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

  it('exposes definition-of-ready and experiment details and proposed missing fields', () => {
    const { open } = classifyTasks([
      task('proposed-ready', {
        status: 'proposed', value: 'why', acceptance: 'check', size_hint: '<= 1 day', non_goals: 'none',
      }),
      task('proposed-missing', {
        status: 'proposed', task_type: 'experiment', hypothesis: 'h',
      }),
      task('pending-experiment', {
        status: 'pending', value: 'v', task_type: 'experiment', hypothesis: 'h', discard_criteria: 'd',
      }),
    ], new Map(), { sessionId: 'ds-sess', localUser: 'tester' });
    expect(open.find(t => t.id === 'proposed-ready')).toMatchObject({
      value: 'why', acceptance: 'check', sizeHint: '<= 1 day', nonGoals: 'none',
    });
    expect(open.find(t => t.id === 'proposed-ready')?.missingDefinitionOfReady).toBeUndefined();
    expect(open.find(t => t.id === 'proposed-missing')).toMatchObject({
      taskType: 'experiment',
      hypothesis: 'h',
      missingDefinitionOfReady: ['value', 'acceptance', 'size_hint', 'discard_criteria'],
    });
    expect(open.find(t => t.id === 'pending-experiment')).toMatchObject({
      value: 'v', taskType: 'experiment', hypothesis: 'h', discardCriteria: 'd',
    });
    expect(open.find(t => t.id === 'pending-experiment')?.missingDefinitionOfReady).toBeUndefined();
  });
});

describe('status snapshot', () => {
  it('reports local-only sync with no health record', async () => {
    const snapshot = await buildStatusSnapshot(
      { sessions: { get: () => undefined } },
      () => resolveConfig({}),
      { now: 1_000_000 },
    );
    expect(snapshot.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(snapshot.sync).toMatchObject({ state: 'disabled', configured: false });
    expect(snapshot.scopeKnown).toBe(false);
    expect(snapshot.tasksKnown).toBe(false);
    expect(snapshot.scope).toBeUndefined();
    expect(snapshot.claimed).toEqual({ total: 0, tasks: [] });
    expect(snapshot.open).toEqual({ total: 0, tasks: [] });
    expect(snapshot.lists).toBeUndefined();
  });

  it('shows healthy sync, update state, scope, and its session\'s claimed task', async () => {
    const now = 1_000_000_000;
    writeFileSync(join(dir, 'sync-health.json'), JSON.stringify({
      status: 'ok', at: now - 60_000, last_ok_at: now - 60_000, interval_ms: 300_000,
      unpushed: 2, remote: 'acme',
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
      sync: { state: 'ok', configured: true, unpushed: 2 },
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
    expect(snapshot.open.tasks).toEqual([]);
    expect(listTasks(snapshot).find(task => task.id === 'task-open')).toMatchObject({ title: 'Open work' });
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

  it('classifies waits on decisions by the ready queue rule: other collections and superseded decisions', async () => {
    const now = 1_000_000_000;
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    mkdirSync(join(dir, 'projects', 'alpha'), { recursive: true });
    const store = getStore();
    await store.addDocument('project-other', 'mem-open', 'Pick a port', { type: 'memory', kind: 'decision', status: 'needed' });
    await store.addDocument('project-alpha', 'mem-old', 'Old question', {
      type: 'memory', kind: 'decision', status: 'needed', archived: true, superseded_by: 'mem-new',
    });
    await store.addDocument('project-alpha', 'mem-new', 'Settled', { type: 'memory', kind: 'decision', status: 'accepted' });
    await store.addDocument('project-alpha', 'w-1', 'Waits elsewhere', { type: 'task', status: 'pending', priority: 'medium', waits_on: ['mem-open'] });
    await store.addDocument('project-alpha', 'w-2', 'Waits on superseded', { type: 'task', status: 'pending', priority: 'medium', waits_on: ['mem-old'] });
    const snapshot = await buildStatusSnapshot(
      { sessions: { get: () => undefined } }, () => resolveConfig({}),
      { sessionId: 'ds-w', cwd: join(dir, 'projects', 'alpha'), localUser: 'tester', now },
    );
    expect(snapshot.lists!.needsHuman.entries.map(e => e.task.id)).toEqual(['w-1']);
    expect(snapshot.lists!.ready.entries.map(e => e.task.id)).toEqual(['w-2']);
  });

  it('returns the same uncapped, paged action lists to every session, with a parent entry', async () => {
    const now = 1_000_000_000;
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    mkdirSync(join(dir, 'projects', 'alpha'), { recursive: true });
    const store = getStore();
    const COUNT = 300;
    for (let i = 0; i < COUNT; i++) {
      await store.addDocument('project-alpha', `t-${i}`, `Task ${i}`, {
        type: 'task', status: 'pending', ...(i % 10 === 0 ? { paused: true, blockedReason: 'waiting' } : {}), priority: i % 3 === 0 ? 'high' : 'low',
        created_at: 100 + i, created_by_session: i % 2 ? 'ds-a' : 'ds-other',
        ...(i % 25 === 1 ? { tags: ['needs-human'] } : {}),
      });
    }
    await store.addDocument('project-alpha', 'p-1', 'Parent', {
      type: 'task', status: 'pending', priority: 'critical', program: true, depends_on: ['t-3', 't-5'], created_at: 50,
    });
    const snap = (sessionId: string, readyPage?: number) => buildStatusSnapshot(
      { sessions: { get: () => undefined } }, () => resolveConfig({}),
      { sessionId, cwd: join(dir, 'projects', 'alpha'), localUser: 'tester', now, readyPage, pageSize: 20 },
    );
    const started = performance.now();
    const a = await snap('ds-a');
    const elapsed = performance.now() - started;
    const b = await snap('ds-b');
    expect(a.lists).toEqual(b.lists);
    const lists = a.lists!;
    expect(lists.needsHuman.taskCount + lists.ready.taskCount).toBe(COUNT);
    expect(lists.needsHuman.entries.every(e => e.task.paused === true || e.task.tags?.includes('needs-human'))).toBe(true);
    expect(lists.ready.entries[0]).toMatchObject({ task: { id: 'p-1' } });
    expect(lists.ready.entries[0].children!.map(c => c.id)).toEqual(['t-3', 't-5']);
    expect(lists.ready.pages).toBe(Math.ceil(lists.ready.total / 20));
    const last = await snap('ds-a', lists.ready.pages);
    expect(last.lists!.ready.entries.length).toBe(lists.ready.total - 20 * (lists.ready.pages - 1));
    // Measurement (vuldin-912): the paged lists add less to the response than the
    // capped per-state groups they replaced. Those groups are gone now; for this
    // same 301-task fixture they measured 9,425 B, so that is the fixed baseline.
    const listsBytes = JSON.stringify(a.lists).length;
    expect(elapsed).toBeLessThan(5000);
    expect(listsBytes).toBeLessThan(9425);
  });

  it('skips task reads when tasks are disabled, keeping the scope', async () => {
    const now = 1_000_000_000;
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    mkdirSync(join(dir, 'projects', 'alpha'), { recursive: true });
    const at = Math.floor(now / 1000);
    await getStore().addDocument('project-alpha', 'alpha-task', 'Alpha task', {
      type: 'task', status: 'in_progress', priority: 'high', started_at: at,
    });

    const snapshot = await buildStatusSnapshot(
      { sessions: { get: () => undefined } },
      () => resolveConfig({ tasksEnabled: false }),
      { sessionId: 'ds-tasks-off', cwd: join(dir, 'projects', 'alpha'), localUser: 'tester', now },
    );

    expect(snapshot.tasksEnabled).toBe(false);
    expect(snapshot.scope).toMatchObject({ collection: 'project-alpha' });
    expect(snapshot.tasksKnown).toBe(false);
    expect(snapshot.claimed).toEqual({ total: 0, tasks: [] });
    expect(snapshot.open.total).toBe(0);
    expect(snapshot.open.tasks).toEqual([]);
    expect(snapshot.lists).toBeUndefined();
  });

  it('resolves the workspace from the client cwd when the session is not live', async () => {
    const now = 1_000_000_000;
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    mkdirSync(join(dir, 'projects', 'cold'), { recursive: true });
    await getStore().addDocument('project-cold', 'cold-task', 'Cold task', {
      type: 'task', status: 'pending', priority: 'medium',
    });

    const snapshot = await buildStatusSnapshot(
      { sessions: { get: () => undefined } },
      () => resolveConfig({}),
      { sessionId: 'ds-cold', cwd: join(dir, 'projects', 'cold'), localUser: 'tester', now },
    );

    expect(snapshot.scopeKnown).toBe(true);
    expect(snapshot.scope).toMatchObject({ collection: 'project-cold' });
    expect(snapshot.tasksKnown).toBe(true);
    expect(snapshot.open.total).toBe(1);
  });

  it('resolves readable linked memory and task context for the task card', async () => {
    const now = 1_000_000_000;
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    mkdirSync(join(dir, 'projects', 'linked'), { recursive: true });
    await getStore().addDocument('project-linked', 'mem-1', 'The backlog had duplicate and stale tasks.', {
      type: 'memory', kind: 'finding', status: 'open',
    });
    await getStore().addDocument('project-linked', 'task-other', 'Dependent work', {
      type: 'task', status: 'pending', priority: 'medium',
    });
    await getStore().addDocument('project-linked', 'task-linked', 'Reconcile the backlog', {
      type: 'task', status: 'pending', priority: 'high',
      memory_ids: ['mem-1'], blocks: ['task-other'],
    });

    const snapshot = await buildStatusSnapshot(
      { sessions: { get: () => undefined } },
      () => resolveConfig({}),
      { sessionId: 'ds-linked', cwd: join(dir, 'projects', 'linked'), localUser: 'tester', now },
    );
    const task = listTasks(snapshot).find(item => item.id === 'task-linked');
    expect(task?.linkedMemories).toEqual([{
      id: 'mem-1', kind: 'finding', status: 'open', content: 'The backlog had duplicate and stale tasks.',
    }]);
    expect(task?.linkedTasks).toEqual([{
      id: 'task-other', title: 'Dependent work', status: 'ready', relation: 'blocks',
    }]);
  });

  it('sanitizes and caps task notes fields and linked memory content', async () => {
    const now = 1_000_000_000;
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    mkdirSync(join(dir, 'projects', 'capped'), { recursive: true });
    const raw = `line1\r\nline2\u0000\u0007${'x'.repeat(2500)}`;
    await getStore().addDocument('project-capped', 'mem-capped', raw, {
      type: 'memory', kind: 'finding', status: 'open',
    });
    await getStore().addDocument('project-capped', 'task-capped', 'Cap task', {
      type: 'task', status: 'pending', priority: 'high',
      notes: raw, value: raw, acceptance: raw, non_goals: raw, hypothesis: raw, discard_criteria: raw,
      memory_ids: ['mem-capped'],
    });

    const snapshot = await buildStatusSnapshot(
      { sessions: { get: () => undefined } },
      () => resolveConfig({}),
      { sessionId: 'ds-cap', cwd: join(dir, 'projects', 'capped'), localUser: 'tester', now },
    );
    const task = listTasks(snapshot).find(item => item.id === 'task-capped');
    for (const field of ['notes', 'value', 'acceptance', 'nonGoals', 'hypothesis', 'discardCriteria']) {
      const value = (task as any)?.[field] as string | undefined;
      expect(value?.startsWith('line1\nline2')).toBe(true);
      expect(value).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/);
      expect(value?.length).toBe(2000);
    }
    const memory = task?.linkedMemories?.[0];
    expect(memory?.content.startsWith('line1\nline2')).toBe(true);
    expect(memory?.content).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/);
    expect(memory?.content.length).toBe(1200);
  });

  it('looks up at most 60 linked ids for the task card', async () => {
    const now = 1_000_000_000;
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    mkdirSync(join(dir, 'projects', 'linked-cap'), { recursive: true });
    const ids = Array.from({ length: 61 }, (_, i) => `link-${String(i).padStart(2, '0')}`);
    for (const id of ids) {
      await getStore().addDocument('project-linked-cap', id, `Linked content ${id}`, {
        type: 'memory', kind: 'finding', status: 'open',
      });
    }
    await getStore().addDocument('project-linked-cap', 'task-many-links', 'Many links', {
      type: 'task', status: 'pending', priority: 'high', memory_ids: ids,
    });

    const snapshot = await buildStatusSnapshot(
      { sessions: { get: () => undefined } },
      () => resolveConfig({}),
      { sessionId: 'ds-links', cwd: join(dir, 'projects', 'linked-cap'), localUser: 'tester', now },
    );
    const task = listTasks(snapshot).find(item => item.id === 'task-many-links');
    expect(task?.linkedMemories).toHaveLength(60);
    expect(task?.linkedMemories?.map(m => m.id)).toEqual(ids.slice(0, 60));
    expect(task?.linkedMemories?.map(m => m.id)).not.toContain(ids[60]);
  });

  it('snapshots parent links for children of program parents', async () => {
    const now = 1_000_000_000;
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    mkdirSync(join(dir, 'projects', 'parented'), { recursive: true });
    await getStore().addDocument('project-parented', 'parent-task', 'Parent task', {
      type: 'task', status: 'pending', program: true, depends_on: ['child-task'],
    });
    await getStore().addDocument('project-parented', 'child-task', 'Child task', {
      type: 'task', status: 'pending', blocks: ['parent-task'],
    });

    const snapshot = await buildStatusSnapshot(
      { sessions: { get: () => undefined } },
      () => resolveConfig({}),
      { sessionId: 'ds-parented', cwd: join(dir, 'projects', 'parented'), localUser: 'tester', now },
    );
    expect(listTasks(snapshot).find(item => item.id === 'child-task')?.parentId).toBe('parent-task');
  });

  it('lists every open task in the two lists, paused-on-person under Needs a person, and names agent-side waits', async () => {
    const now = 1_000_000_000;
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    mkdirSync(join(dir, 'projects', 'states'), { recursive: true });
    const add = (id: string, status: string, extra: Record<string, unknown> = {}) =>
      getStore().addDocument('project-states', id, id, {
        type: 'task', status, priority: 'medium', ...extra,
      });
    await add('state-proposed', 'proposed', { created_by_session: 'ds-states' });
    await add('state-ready-mine', 'pending', { created_by_session: 'ds-states' });
    await add('state-ready-other', 'pending');
    await add('state-progress', 'in_progress');
    await add('state-paused', 'pending', { paused: true, blockedReason: 'waiting' });
    await add('state-paused-agent', 'pending', {
      paused: true, blockedNextActor: 'agent', blockedReason: 'waiting on an agent',
    });
    await add('state-verifying', 'verifying');

    const snapshot = await buildStatusSnapshot(
      { sessions: { get: () => undefined } },
      () => resolveConfig({}),
      { sessionId: 'ds-states', cwd: join(dir, 'projects', 'states'), localUser: 'tester', now },
    );
    expect(snapshot.open.total).toBe(7);
    expect(snapshot.lists?.needsHuman.entries.map(entry => entry.task.id)).toEqual(['state-paused']);
    expect(snapshot.lists?.ready.entries.map(entry => entry.task.id).sort()).toEqual([
      'state-paused-agent', 'state-progress', 'state-proposed',
      'state-ready-mine', 'state-ready-other', 'state-verifying',
    ]);
    const queue = await nextTasks({ collection: 'project-states', session: 'ds-states' });
    const panelReady = snapshot.lists?.ready.entries.map(entry => entry.task.id) ?? [];
    for (const task of queue.ready) expect(panelReady).toContain(task.id);
    expect(snapshot.lists?.ready.entries.find(entry => entry.task.id === 'state-proposed')?.task.waitReason)
      .toMatch(/^definition of ready is incomplete/);
    expect(snapshot.lists?.ready.entries.find(entry => entry.task.id === 'state-paused-agent')?.task.waitReason)
      .toMatch(/^blocked/);
  });

  it('puts a lapsed in-progress reclaim offered by the real ready queue under Ready for agent', async () => {
    const now = 1_000_000_000;
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    mkdirSync(join(dir, 'projects', 'lapsed-panel'), { recursive: true });
    await getStore().addDocument('project-lapsed-panel', 'lapsed-task', 'Lapsed task', {
      type: 'task', status: 'in_progress', priority: 'medium', created_at: 1, updated_at: 1,
    });

    const snapshot = await buildStatusSnapshot(
      { sessions: { get: () => undefined } },
      () => resolveConfig({}),
      { sessionId: 'ds-lapsed', cwd: join(dir, 'projects', 'lapsed-panel'), localUser: 'tester', now },
    );
    const queue = await nextTasks({ collection: 'project-lapsed-panel', session: 'ds-lapsed' });

    expect(queue.ready.map(task => task.id)).toContain('lapsed-task');
    expect(snapshot.lists?.ready.entries.map(entry => entry.task.id)).toContain('lapsed-task');
    expect(snapshot.lists?.needsHuman.entries).toEqual([]);
  });

  it('puts a visible task behind a hidden human-blocked dependency under Needs a person', async () => {
    const now = 1_000_000_000;
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    mkdirSync(join(dir, 'projects', 'hidden-blockers'), { recursive: true });
    const add = (id: string, extra: Record<string, unknown> = {}) =>
      getStore().addDocument('project-hidden-blockers', id, id, {
        type: 'task', status: 'pending', priority: 'medium', ...extra,
      });
    await add('hidden-human', {
      status: 'in_progress',
      tags: ['needs-human'],
      claim: {
        user: 'teammate', session: 'other-session', device: null,
        acquired_at: now, heartbeat_at: now, expires_at: now + 3600, ttl_seconds: 7200, shared: true,
      },
    });
    await add('visible-dependent', { depends_on: ['hidden-human'] });

    const snapshot = await buildStatusSnapshot(
      { sessions: { get: () => undefined } },
      () => resolveConfig({}),
      { sessionId: 'ds-hidden-blockers', cwd: join(dir, 'projects', 'hidden-blockers'), localUser: 'tester', now },
    );
    expect(snapshot.open.total).toBe(1);
    expect(snapshot.lists?.needsHuman.entries.map(entry => entry.task.id)).toEqual(['visible-dependent']);
    expect(snapshot.lists?.ready.entries).toEqual([]);
  });

  it('puts open spec-change requests under Needs a person and lists a childless program tracker in Ready for agent', async () => {
    const now = 1_000_000_000;
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    mkdirSync(join(dir, 'projects', 'spec-lists'), { recursive: true });
    const add = (id: string, extra: Record<string, unknown> = {}) =>
      getStore().addDocument('project-spec-lists', id, id, {
        type: 'task', status: 'pending', priority: 'medium', ...extra,
      });
    await add('request', {
      tags: ['spec-change', 'spec'],
      spec_change_request: { revisionId: 'spec-rev-1', clauses: ['SCOPE-2'] },
    });
    await add('childless-parent', { program: true, depends_on: ['done-child'] });
    await add('done-child', { status: 'complete' });

    const snapshot = await buildStatusSnapshot(
      { sessions: { get: () => undefined } },
      () => resolveConfig({}),
      { sessionId: 'ds-spec-lists', cwd: join(dir, 'projects', 'spec-lists'), localUser: 'tester', now },
    );
    expect(snapshot.lists?.needsHuman.entries.map(entry => entry.task.id)).toEqual(['request']);
    expect(snapshot.lists?.ready.entries.map(entry => entry.task.id)).toEqual(['childless-parent']);
    const queue = await nextTasks({ collection: 'project-spec-lists', session: 'ds-spec-lists' });
    expect(queue.ready.map(task => task.id)).not.toContain('request');
  });

  it('exposes the shared person classification on the views used by the task card', async () => {
    const now = 1_000_000_000;
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    mkdirSync(join(dir, 'projects', 'person-flags'), { recursive: true });
    const add = (id: string, extra: Record<string, unknown> = {}) =>
      getStore().addDocument('project-person-flags', id, id, {
        type: 'task', status: 'pending', priority: 'medium', ...extra,
      });
    await add('verifying-person', { status: 'verifying', tags: ['needs-human'] });
    await add('ready-agent', { status: 'verifying' });
    await add('spec-gated', {
      spec_gate: { kind: 'spec-change', reason: 'needs a spec change', next_actor: 'agent', target: 'vuldin-999' },
    });

    const snapshot = await buildStatusSnapshot(
      { sessions: { get: () => undefined } },
      () => resolveConfig({}),
      { sessionId: 'ds-person-flags', cwd: join(dir, 'projects', 'person-flags'), localUser: 'tester', now },
    );
    const byId = new Map(listTasks(snapshot).map(view => [view.id, view]));
    expect(byId.get('verifying-person')?.needsPerson).toBe(true);
    expect(byId.get('spec-gated')?.needsPerson).toBe(true);
    expect(byId.get('ready-agent')?.needsPerson).toBe(false);
  });

  it('puts a stale spec-gated task waiting on an open human-gated spec-change batch under Needs a person', async () => {
    const now = 1_000_000_000;
    const project = 'project-spec-gate';
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    mkdirSync(join(dir, 'projects', 'spec-gate'), { recursive: true });
    await installBaselineProjectSpec(project);
    const add = (id: string, extra: Record<string, unknown> = {}) =>
      getStore().addDocument(project, id, id, {
        type: 'task', status: 'pending', priority: 'medium', ...extra,
      });
    const staleCheck = {
      revision: 'spec-rev-old',
      outcome: 'needs-spec-change',
      clauses: ['SCOPE-2'],
      rationale: 'Needs a new rule.',
      assessor: 'agent:test',
      assessed_at: 1_800_000_000,
    };
    await add('batch', {
      spec_change_request: {
        revisionId: 'spec-rev-1', clauses: ['SCOPE-2'], target: 'project:' + project,
        proposedChange: 'Change goal: add the rule.',
      },
    });
    await add('waiting', {
      status: 'proposed',
      spec_check: staleCheck,
      spec_gate: {
        kind: 'spec-change', reason: 'spec change is required before this task can be admitted',
        next_actor: 'agent', target: 'batch',
      },
      depends_on: ['batch'],
      tags: ['claim-gate', 'spec'],
    });
    await add('stale-only', {
      status: 'proposed',
      spec_check: staleCheck,
      tags: ['spec'],
    });

    const snapshot = await buildStatusSnapshot(
      { sessions: { get: () => undefined } },
      () => resolveConfig({}),
      { sessionId: 'ds-spec-gate', cwd: join(dir, 'projects', 'spec-gate'), localUser: 'tester', now },
    );
    expect(snapshot.lists?.needsHuman.entries.map(entry => entry.task.id)).toEqual(['batch', 'waiting']);
    expect(snapshot.lists?.ready.entries.map(entry => entry.task.id)).toEqual(['stale-only']);
    expect(snapshot.lists?.ready.entries[0].task.waitReason).toBeTruthy();
    expect(snapshot.lists?.needsHuman.entries.find(entry => entry.task.id === 'waiting')?.task.specGate)
      .toMatchObject({ kind: 'spec-change', target: 'batch' });
  });

  it('finds only the open project spec-change batch with live change items', () => {
    const batch = (
      id: string,
      dispositions: string[],
      options: { target?: string; status?: string; updatedAt?: number } = {},
    ): TaskListResult => ({
      id,
      title: `Batch ${id}`,
      collection: 'project-batch-helpers',
      metadata: {
        type: 'task',
        status: options.status ?? 'pending',
        updated_at: options.updatedAt ?? 10,
        spec_change_request: { revisionId: 'spec-rev-1', clauses: ['YAPA-DEMO-1'], target: options.target ?? 'project:project-batch-helpers' },
        spec_change_batch: {
          target: options.target ?? 'project:project-batch-helpers',
          state: 'collecting',
          brief: { text: 'Brief', version: 1 },
          items: dispositions.map((disposition, index) => ({
            id: `item-${index + 1}`, source: `source-${index}`, sourceTaskIds: [], clauses: ['YAPA-DEMO-1'],
            goal: 'Change it', waitingTaskIds: [], originalRevisionId: 'spec-rev-1', disposition, addedAt: 1,
          })),
        },
      },
    });
    const collection = 'project-batch-helpers';
    expect(openSpecChangeBatchTask([
      batch('closed', ['open'], { status: 'complete' }),
      batch('no-live', ['published', 'withdrawn']),
      batch('baseline', ['open'], { target: 'baseline' }),
      batch('foreign', ['open'], { target: 'project:another-collection' }),
      { id: 'legacy', title: 'Legacy request', collection, metadata: { status: 'pending', spec_change_request: { revisionId: 'spec-rev-1', clauses: ['SCOPE-2'] } } },
      batch('live', ['published', 'pending', 'open']),
    ], collection)?.id).toBe('live');
    expect(openSpecChangeBatchTask([
      batch('older', ['open'], { updatedAt: 10 }),
      batch('newer', ['open'], { updatedAt: 20 }),
    ], collection)?.id).toBe('newer');
    expect(openSpecChangeBatchTask([
      batch('batch-b', ['open'], { updatedAt: 30 }),
      batch('batch-a', ['open'], { updatedAt: 30 }),
    ], collection)?.id).toBe('batch-a');
    expect(openSpecChangeBatchTask([batch('no-live', ['published'])], collection)).toBeUndefined();
    expect(openSpecChangeBatchTask(
      [batch('baseline', ['open'], { target: 'baseline' })],
      'baseline-internal',
    )).toBeUndefined();
  });

  it('snapshots the live project spec-change batch task even while another session holds its claim', async () => {
    const now = 1_000_000_000;
    const project = 'project-batch-link';
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    mkdirSync(join(dir, 'projects', 'batch-link'), { recursive: true });
    const fields = (dispositions: string[], target = `project:${project}`) => ({
      spec_change_request: {
        revisionId: 'spec-rev-1', clauses: ['YAPA-DEMO-1'], target,
        proposedChange: 'Change the panel.',
      },
      spec_change_batch: {
        target,
        state: 'collecting',
        brief: { text: 'Change the panel.', version: 1 },
        items: dispositions.map((disposition, index) => ({
          id: `item-${index + 1}`, source: `source-${index}`, sourceTaskIds: [], clauses: ['YAPA-DEMO-1'],
          goal: 'Change the panel', waitingTaskIds: [], originalRevisionId: 'spec-rev-1', disposition, addedAt: 1,
        })),
      },
    });
    const add = (id: string, extra: Record<string, any>) =>
      getStore().addDocument(project, id, id, { type: 'task', status: 'pending', priority: 'high', ...extra });
    await add('live-batch', {
      ...fields(['published', 'open']),
      status: 'in_progress',
      claim: {
        user: 'teammate', session: 'other-session', device: null,
        acquired_at: now, heartbeat_at: now, expires_at: now + 3600, ttl_seconds: 7200, shared: true,
      },
    });
    await add('closed-batch', { ...fields(['open']), status: 'complete' });
    await add('empty-batch', fields(['published']));
    await add('baseline-batch', fields(['open'], 'baseline'));

    const read = () => buildStatusSnapshot(
      { sessions: { get: () => undefined } },
      () => resolveConfig({}),
      { sessionId: 'ds-batch-link', cwd: join(dir, 'projects', 'batch-link'), localUser: 'tester', now },
    );
    const first = await read();
    expect(first.specChangeBatch).toMatchObject({
      id: 'live-batch',
      status: 'in_progress',
      specChangeBatch: { target: `project:${project}`, items: [{ disposition: 'published' }, { disposition: 'open' }] },
    });
    expect(first.specChangeBatch?.claim).toBeUndefined();
    // The other session's claim keeps it out of the task lists, but not out of the link.
    expect(listTasks(first).map(item => item.id)).not.toContain('live-batch');

    await getStore().updateDocument(project, 'live-batch', { status: 'complete' });
    await add('replacement-batch', { ...fields(['pending']), updated_at: 20 });
    const second = await read();
    expect(second.specChangeBatch?.id).toBe('replacement-batch');
  });

  it('surfaces a signed-out state with the sign-in hint', async () => {
    const now = 1_000_000_000;
    writeFileSync(join(dir, 'sync-health.json'), JSON.stringify({
      status: 'signed_out', at: now, since: now - 3_600_000, message: 'token expired',
    }));
    const snapshot = await buildStatusSnapshot(
      { sessions: { get: () => undefined } },
      () => resolveConfig({ syncEnabled: true, syncDatabaseUrl: 'postgres://x' }),
      { now },
    );
    expect(snapshot.sync).toEqual({
      state: 'signed_out', configured: true, at: now, since: now - 3_600_000,
    });
    expect(snapshot.sync).not.toHaveProperty('message');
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

  it('hides a stale health record when sync is disabled', async () => {
    const now = 1_000_000_000;
    writeFileSync(join(dir, 'sync-health.json'), JSON.stringify({
      status: 'ok', at: now, interval_ms: 300_000, unpushed: 2, remote: 'acme',
    }));
    const snapshot = await buildStatusSnapshot(
      { sessions: { get: () => undefined } },
      () => resolveConfig({}),
      { now },
    );
    expect(snapshot.sync).toMatchObject({ state: 'disabled', configured: false });
    expect(snapshot.sync.unpushed).toBeUndefined();
  });

  it('sends every open task through the lists instead of a capped open group', async () => {
    const now = 1_000_000_000;
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    mkdirSync(join(dir, 'projects', 'demo'), { recursive: true });
    for (let i = 0; i < 13; i++) {
      await getStore().addDocument('project-demo', `mine-${i}`, `Mine ${i}`, {
        type: 'task', status: 'pending', priority: 'medium', created_by_session: 'ds-sess',
      });
    }
    for (let i = 0; i < 15; i++) {
      await getStore().addDocument('project-demo', `other-${i}`, `Other ${i}`, {
        type: 'task', status: 'pending', priority: 'medium',
      });
    }
    await getStore().addDocument('project-other', 'elsewhere', 'Another collection', {
      type: 'task', status: 'pending', created_by_session: 'ds-sess',
    });
    const snapshot = await buildStatusSnapshot({
      sessions: { get: () => ({ header: { cwd: join(dir, 'projects', 'demo') } }) },
    }, () => resolveConfig({}), { sessionId: 'ds-sess', localUser: 'tester', now, pageSize: 100 });

    expect(snapshot.open).toEqual({ total: 28, tasks: [] });
    expect(snapshot.lists?.ready.total).toBe(28);
    expect(snapshot.lists?.ready.entries).toHaveLength(28);
    expect(listTasks(snapshot).map(t => t.id)).not.toContain('elsewhere');
  });

  it('keeps a parent with a child that sorts last in the list', async () => {
    const now = 1_000_000_000;
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    mkdirSync(join(dir, 'projects', 'demo'), { recursive: true });
    await getStore().addDocument('project-demo', 'parent', 'Parent', {
      type: 'task', status: 'pending', program: true, depends_on: ['child-late'],
    });
    for (let i = 0; i < 12; i++) {
      await getStore().addDocument('project-demo', `filler-${i}`, `Filler ${i}`, {
        type: 'task', status: 'pending',
      });
    }
    await getStore().addDocument('project-demo', 'child-late', 'Late child', {
      type: 'task', status: 'pending', blocks: ['parent'],
    });

    const snapshot = await buildStatusSnapshot({
      sessions: { get: () => ({ header: { cwd: join(dir, 'projects', 'demo') } }) },
    }, () => resolveConfig({}), { sessionId: 'ds-sess', now });
    expect(snapshot.open.total).toBe(14);
    const parent = snapshot.lists?.ready.entries.find(entry => entry.task.id === 'parent');
    expect(parent?.children?.map(child => child.id)).toEqual(['child-late']);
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

  it('uses the ?cwd= workspace when the session is not live yet', async () => {
    const cwd = join(dir, 'projects', 'cold-route');
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    mkdirSync(cwd, { recursive: true });
    await getStore().addDocument('project-cold-route', 'cold-route-task', 'Cold route task', {
      type: 'task', status: 'pending', priority: 'medium',
    });
    const routes: any[] = [];
    const ctx = {
      sessions: { get: () => undefined },
      inject: (_deps: string[], callback: (child: any) => void) => {
        callback({ connection: { fetch: { register: (route: any) => { routes.push(route); return () => {}; } } } });
      },
    };
    registerStatusRoute(ctx as any, () => resolveConfig({}));
    const response = await routes[0].fetch(new Request(
      `http://localhost/api/yapa.status?session=ds-cold&cwd=${encodeURIComponent(cwd)}`,
    ));
    const body = await response.json() as any;
    expect(body.scopeKnown).toBe(true);
    expect(body.scope.collection).toBe('project-cold-route');
    expect(body.tasksKnown).toBe(true);
    expect(body.open.total).toBe(1);
  });
});

describe('sync row with several remotes (vuldin-1048)', () => {
  const urlEnv = ['YAPA_REMOTE_NAS_DATABASE_URL', 'YAPA_REMOTE_WORK_DATABASE_URL'] as const;
  let saved: Record<string, string | undefined>;
  beforeEach(() => {
    saved = Object.fromEntries(urlEnv.map(k => [k, process.env[k]]));
    process.env.YAPA_REMOTE_NAS_DATABASE_URL = 'postgres://u:pw@nas/yapa';
    process.env.YAPA_REMOTE_WORK_DATABASE_URL = 'postgres://u:pw@work/yapa';
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({
      project_roots: [join(dir, 'loose')],
      remotes: [
        { name: 'nas', username: 'tester', project_roots: [join(dir, 'projects')] },
        { name: 'work', username: 'testerw', project_roots: [join(dir, 'work')] },
      ],
    }));
    for (const d of ['projects/yapa', 'work/healthedge', 'loose/scratch']) mkdirSync(join(dir, d), { recursive: true });
  });
  afterEach(() => {
    for (const k of urlEnv) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
  const snapshotFor = (cwd: string | undefined) => buildStatusSnapshot(
    { sessions: { get: () => (cwd ? { header: { cwd } } : undefined) } },
    () => resolveConfig({ syncEnabled: true }),
    { sessionId: 'ds-sess', now: 1_000_000_000 },
  );

  it('names only the remote the session\'s collection syncs to', async () => {
    const work = await snapshotFor(join(dir, 'work', 'healthedge'));
    expect(work.scope?.collection).toBe('project-healthedge');
    expect(work.sync.remotes?.map(r => r.name)).toEqual(['work']);
    const nas = await snapshotFor(join(dir, 'projects', 'yapa'));
    expect(nas.sync.remotes?.map(r => r.name)).toEqual(['nas']);
  });

  it('names no remote for a collection that syncs nowhere', async () => {
    const loose = await snapshotFor(join(dir, 'loose', 'scratch'));
    expect(loose.scope?.collection).toBe('project-scratch');
    expect(loose.sync.remotes).toBeUndefined();
    expect(loose.sync).toMatchObject({ state: 'disabled', configured: false });
  });

  it('shows an error naming the setting when the collection\'s remote has no URL', async () => {
    delete process.env.YAPA_REMOTE_WORK_DATABASE_URL;
    const work = await snapshotFor(join(dir, 'work', 'healthedge'));
    expect(work.sync).toMatchObject({
      state: 'error', configured: true,
      message: expect.stringContaining('YAPA_REMOTE_WORK_DATABASE_URL'),
      remotes: [{ name: 'work', state: 'error' }],
    });
  });

  it('lists every remote while no session collection is known', async () => {
    const none = await snapshotFor(undefined);
    expect(none.sync.remotes?.map(r => r.name)).toEqual(['nas', 'work']);
  });
});
