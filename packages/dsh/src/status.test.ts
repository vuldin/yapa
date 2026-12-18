import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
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
  __testing,
  buildStatusSnapshot,
  capTasksKeepingParents,
  classifyTasks,
  groupOpenByState,
  PORTFOLIO_LIMIT,
  parentIdsByChild,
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
      content: '',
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
      task('gated', {
        status: 'proposed',
        spec_check: baseCheck,
        spec_gate: { kind: 'spec-change', reason: 'Revise SCOPE-2 first', next_actor: 'agent', target: 'request-1' },
      }),
      task('conflict', { status: 'proposed', spec_check: { ...baseCheck, outcome: 'conflict' } }),
      task('request', {
        status: 'pending',
        spec_change_request: { revisionId: 'spec-rev-2', clauses: ['SCOPE-2'] },
      }),
    ];
    const { open } = classifyTasks(tasks, new Map(), { activeSpec });
    const byId = new Map(open.map(item => [item.id, item]));
    expect(byId.get('ready')).toMatchObject({
      specCheck: {
        revision: 'spec-rev-2', outcome: 'conforms', clauses: ['SCOPE-2'],
        rationale: 'Needs a new rule.', assessor: 'agent:test', assessedAt: 1_800_000_000,
      },
      specAdmission: { applicable: true, ready: true, revision: 'spec-rev-2' },
    });
    expect(byId.get('gated')?.specGate).toEqual({
      kind: 'spec-change', reason: 'Revise SCOPE-2 first', nextActor: 'agent', target: 'request-1',
    });
    expect(byId.get('gated')?.specAdmission).toMatchObject({ applicable: true, ready: false });
    expect(byId.get('conflict')?.specGate).toMatchObject({
      kind: 'human-decision', nextActor: 'human',
    });
    expect(byId.get('conflict')?.specAdmission).toMatchObject({ applicable: true, ready: false });
    expect(byId.get('request')?.specChangeRequest).toEqual({
      revisionId: 'spec-rev-2', clauses: ['SCOPE-2'],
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
      { id: 'vuldin-1', title: 'Prerequisite', status: 'pending', relation: 'dependsOn' },
      { id: 'vuldin-2', title: 'Dependent', status: 'pending', relation: 'blocks' },
      { id: 'vuldin-3', title: 'Waited-on task', relation: 'waitsOn' },
    ]);
  });

  it('groups unclaimed tasks into lifecycle sections while keeping the opener split', () => {
    const view = (id: string, status: string) => ({ id, title: id, status });
    const groups = groupOpenByState(
      [view('a', 'proposed'), view('b', 'pending')],
      [
        view('c', 'pending'),
        view('d', 'in_progress'),
        view('e', 'blocked'),
        view('f', 'verifying'),
      ],
    );
    expect(groups.map(group => group.state)).toEqual([
      'proposed', 'pending', 'in_progress', 'blocked', 'verifying',
    ]);
    expect(groups[0]).toMatchObject({
      total: 1,
      openedBySession: { total: 1 },
      other: { total: 0 },
    });
    expect(groups[1]).toMatchObject({
      total: 2,
      openedBySession: { total: 1 },
      other: { total: 1 },
    });
    expect(groups[2]).toMatchObject({
      total: 1,
      openedBySession: { total: 0 },
      other: { total: 1 },
    });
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

  it('groups open tasks by the session that created them', () => {
    const tasks = [
      task('mine-1', { status: 'pending', created_by_session: 'ds-sess' }),
      task('mine-2', { status: 'in_progress', created_by_session: 'ds-sess' }),
      task('other-1', { status: 'pending', created_by_session: 'other-sess' }),
      task('other-2', { status: 'pending' }),
      task('claimed-mine', { status: 'in_progress', claim_unshared: 'ds-sess', created_by_session: 'ds-sess' }),
      task('hidden-other', { status: 'in_progress', claim_unshared: 'other-sess', created_by_session: 'ds-sess' }),
    ];
    const { claimed, open, openedBySession, otherOpen } = classifyTasks(tasks, new Map(), { sessionId: 'ds-sess' });
    expect(claimed.map(t => t.id)).toEqual(['claimed-mine']);
    expect(openedBySession.map(t => t.id)).toEqual(['mine-1', 'mine-2']);
    expect(otherOpen.map(t => t.id)).toEqual(['other-1', 'other-2']);
    expect(open.map(t => t.id)).toEqual(['mine-1', 'mine-2', 'other-1', 'other-2']);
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
    expect(snapshot.open).toEqual({
      total: 0,
      tasks: [],
      openedBySession: { total: 0, tasks: [] },
      other: { total: 0, tasks: [] },
      byState: [],
    });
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
    expect(snapshot.open.tasks[0]).toMatchObject({ id: 'task-open', title: 'Open work' });
    expect(snapshot.open.openedBySession.total).toBe(0);
    expect(snapshot.open.other.total).toBe(1);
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

  it('surfaces the current collection flow and a read-only cross-project portfolio', async () => {
    const now = 1_000_000_000;
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    mkdirSync(join(dir, 'projects', 'alpha'), { recursive: true });
    const at = Math.floor(now / 1000);
    await getStore().addDocument('project-alpha', 'alpha-wip', 'Alpha WIP', {
      type: 'task', status: 'in_progress', priority: 'high', started_at: at,
    });
    await getStore().addDocument('project-beta', 'beta-blocked', 'Beta blocked', {
      type: 'task', status: 'blocked', priority: 'medium', blocked_at: at,
    });
    await getStore().addDocument('project-notes', 'notes-1', 'Only a memory', {
      type: 'memory', kind: 'finding', status: 'open',
    });
    await getStore().addDocument('project-idle', 'idle-done', 'Finished long ago', {
      type: 'task', status: 'complete', resolution: 'done',
      created_at: at - 30 * 86_400, completed_at: at - 30 * 86_400,
    });

    const snapshot = await buildStatusSnapshot(
      { sessions: { get: () => undefined } },
      () => resolveConfig({}),
      { sessionId: 'ds-flow', cwd: join(dir, 'projects', 'alpha'), localUser: 'tester', now },
    );

    expect(snapshot.flow).toMatchObject({
      windowDays: 7,
      wip: { total: 1, inProgress: 1, verifying: 0 },
      blocked: { total: 0 },
    });
    expect(snapshot.portfolio?.total).toBe(1);
    const portfolio = snapshot.portfolio?.collections ?? [];
    expect(portfolio.map(row => row.collection)).toEqual(['project-beta']);
    expect(portfolio.map(row => row.collection)).not.toContain('project-alpha');
    expect(portfolio.map(row => row.collection)).not.toContain('project-notes');
    expect(portfolio.map(row => row.collection)).not.toContain('project-idle');
    expect(portfolio.find(row => row.collection === 'project-beta')).toMatchObject({
      wip: { total: 0 },
      blocked: { total: 1 },
    });
  });

  it('caps the portfolio at PORTFOLIO_LIMIT after sorting active collections', async () => {
    const now = 1_000_000_000;
    const at = Math.floor(now / 1000);
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    mkdirSync(join(dir, 'projects', 'alpha'), { recursive: true });
    for (let i = 1; i <= 13; i++) {
      const name = `project-cap-${String(i).padStart(2, '0')}`;
      await getStore().addDocument(name, `cap-${i}`, `Cap ${i}`, {
        type: 'task', status: 'blocked', priority: 'medium', blocked_at: at,
      });
    }
    await getStore().addDocument('project-z-heavy', 'heavy-1', 'Heavy one', {
      type: 'task', status: 'in_progress', priority: 'high', started_at: at,
    });
    await getStore().addDocument('project-z-heavy', 'heavy-2', 'Heavy two', {
      type: 'task', status: 'in_progress', priority: 'high', started_at: at,
    });

    const snapshot = await buildStatusSnapshot(
      { sessions: { get: () => undefined } },
      () => resolveConfig({}),
      { sessionId: 'ds-flow', cwd: join(dir, 'projects', 'alpha'), localUser: 'tester', now },
    );

    expect(snapshot.portfolio?.total).toBe(14);
    const collections = snapshot.portfolio?.collections ?? [];
    expect(collections).toHaveLength(PORTFOLIO_LIMIT);
    expect(collections[0]).toMatchObject({ collection: 'project-z-heavy', wip: { total: 2 } });
    expect(collections.slice(1).map(row => row.collection)).toEqual(
      Array.from({ length: 11 }, (_, i) => `project-cap-${String(i + 1).padStart(2, '0')}`),
    );
  });

  it('stamps each portfolio row and the portfolio with the actual read time', async () => {
    const snapshotNow = 1_000_000_000;
    const readAt = snapshotNow + 12_345;
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    mkdirSync(join(dir, 'projects', 'alpha'), { recursive: true });
    await getStore().addDocument('project-beta', 'beta-blocked', 'Beta blocked', {
      type: 'task', status: 'blocked', priority: 'medium', blocked_at: Math.floor(snapshotNow / 1000),
    });
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(readAt);
    try {
      const snapshot = await buildStatusSnapshot(
        { sessions: { get: () => undefined } },
        () => resolveConfig({}),
        { sessionId: 'ds-flow', cwd: join(dir, 'projects', 'alpha'), localUser: 'tester', now: snapshotNow },
      );
      expect(snapshot.refreshedAt).toBe(snapshotNow);
      expect(snapshot.portfolio?.generatedAt).toBe(readAt);
      expect(snapshot.portfolio?.collections[0].generatedAt).toBe(readAt);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('surfaces a failed collection while keeping the other portfolio rows', async () => {
    const now = 1_000_000_000;
    const at = Math.floor(now / 1000);
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    mkdirSync(join(dir, 'projects', 'alpha'), { recursive: true });
    await getStore().addDocument('project-good', 'good-blocked', 'Good blocked', {
      type: 'task', status: 'blocked', priority: 'medium', blocked_at: at,
    });
    await getStore().addDocument('project-broken', 'broken-blocked', 'Broken blocked', {
      type: 'task', status: 'blocked', priority: 'medium', blocked_at: at,
    });
    const store = getStore();
    const original = store.getDocumentsByFilter.bind(store);
    const readSpy = vi.spyOn(store, 'getDocumentsByFilter').mockImplementation(async (collection, filter, limit) => {
      if (collection === 'project-broken') throw new Error('collection read failed');
      return original(collection, filter, limit);
    });
    try {
      const snapshot = await buildStatusSnapshot(
        { sessions: { get: () => undefined } },
        () => resolveConfig({}),
        { sessionId: 'ds-flow', cwd: join(dir, 'projects', 'alpha'), localUser: 'tester', now },
      );
      expect(snapshot.portfolio?.collections.map(row => row.collection)).toEqual(['project-good']);
      expect(snapshot.portfolio?.failedCollections).toEqual(['project-broken']);
      expect(snapshot.portfolio?.total).toBe(1);
    } finally {
      readSpy.mockRestore();
    }
  });

  it('marks the portfolio unavailable when the collection list cannot be read', async () => {
    const now = 1_000_000_000;
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    mkdirSync(join(dir, 'projects', 'alpha'), { recursive: true });
    await getStore().addDocument('project-good', 'good-blocked', 'Good blocked', {
      type: 'task', status: 'blocked', priority: 'medium', blocked_at: Math.floor(now / 1000),
    });
    const store = getStore();
    const listSpy = vi.spyOn(store, 'listCollections').mockRejectedValue(new Error('store unavailable'));
    try {
      const snapshot = await buildStatusSnapshot(
        { sessions: { get: () => undefined } },
        () => resolveConfig({}),
        { sessionId: 'ds-flow', cwd: join(dir, 'projects', 'alpha'), localUser: 'tester', now },
      );
      expect(snapshot.portfolio).toMatchObject({ total: 0, collections: [], unavailable: true });
    } finally {
      listSpy.mockRestore();
    }
  });

  it('skips task and flow reads when tasks are disabled, keeping the scope', async () => {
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
    expect(snapshot.flow).toBeUndefined();
    expect(snapshot.portfolio).toBeUndefined();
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
    const task = snapshot.open.tasks.find(item => item.id === 'task-linked');
    expect(task?.linkedMemories).toEqual([{
      id: 'mem-1', kind: 'finding', status: 'open', content: 'The backlog had duplicate and stale tasks.',
    }]);
    expect(task?.linkedTasks).toEqual([{
      id: 'task-other', title: 'Dependent work', status: 'pending', relation: 'blocks',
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
    const task = snapshot.open.tasks.find(item => item.id === 'task-capped');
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
    const task = snapshot.open.tasks.find(item => item.id === 'task-many-links');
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
    expect(snapshot.open.tasks.find(item => item.id === 'child-task')?.parentId).toBe('parent-task');
  });

  it('reports open tasks by lifecycle state with opener counts', async () => {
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
    await add('state-blocked', 'blocked');
    await add('state-verifying', 'verifying');

    const snapshot = await buildStatusSnapshot(
      { sessions: { get: () => undefined } },
      () => resolveConfig({}),
      { sessionId: 'ds-states', cwd: join(dir, 'projects', 'states'), localUser: 'tester', now },
    );
    expect(snapshot.open.total).toBe(6);
    expect(snapshot.open.byState?.map(group => group.state)).toEqual([
      'proposed', 'pending', 'in_progress', 'blocked', 'verifying',
    ]);
    expect(snapshot.open.byState).toMatchObject([
      { state: 'proposed', total: 1, openedBySession: { total: 1 }, other: { total: 0 } },
      { state: 'pending', total: 2, openedBySession: { total: 1 }, other: { total: 1 } },
      { state: 'in_progress', total: 1, openedBySession: { total: 0 }, other: { total: 1 } },
      { state: 'blocked', total: 1, openedBySession: { total: 0 }, other: { total: 1 } },
      { state: 'verifying', total: 1, openedBySession: { total: 0 }, other: { total: 1 } },
    ]);
  });

  it('attributes open and closed tasks through parent/subagent session lineage', async () => {
    const now = 1_000_000_000;
    writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    const cwd = join(dir, 'projects', 'lineage');
    mkdirSync(cwd, { recursive: true });
    const sessions = [
      { id: 'ds-lineage', header: { cwd } },
      { id: 'child-review', header: { cwd, origin: 'subagent', parentSession: 'ds-lineage' } },
      { id: 'grandchild-review', header: { cwd, origin: 'subagent', parentSession: 'child-review' } },
      { id: 'unrelated', header: { cwd } },
    ];
    const add = (id: string, title: string, extra: Record<string, unknown>) =>
      getStore().addDocument('project-lineage', id, title, { type: 'task', ...extra });
    await add('open-child', 'Open child task', { status: 'pending', created_by_session: 'child-review' });
    await add('closed-child', 'Closed child task', {
      status: 'complete', created_by_session: 'child-review', closed_by_session: 'grandchild-review',
      closed_at: Math.floor(now / 1000) - 100, resolution: 'done',
    });
    await add('closed-by-child', 'Closed by child', {
      status: 'complete', created_by_session: 'unrelated', closed_by_session: 'child-review',
      closed_at: Math.floor(now / 1000) - 50, resolution: 'done',
    });
    await add('other-task', 'Other task', { status: 'pending', created_by_session: 'unrelated' });

    const snapshot = await buildStatusSnapshot({
      sessions: {
        get: (id: string) => sessions.find(session => session.id === id),
        list: () => sessions,
      },
    }, () => resolveConfig({}), {
      sessionId: 'ds-lineage', cwd, localUser: 'tester', now,
    });

    expect(snapshot.open.openedBySession.tasks.map(t => t.id)).toContain('open-child');
    expect(snapshot.open.other.tasks.map(t => t.id)).toContain('other-task');
    expect(snapshot.lineage?.sessions).toEqual(expect.arrayContaining(['ds-lineage', 'child-review', 'grandchild-review']));
    expect(snapshot.lineage?.sessions).not.toContain('unrelated');
    expect(snapshot.lineage?.total).toBe(3);
    expect(snapshot.lineage?.tasks.map(t => t.id)).toEqual(expect.arrayContaining(['open-child', 'closed-child', 'closed-by-child']));
    expect(snapshot.lineage?.tasks.find(t => t.id === 'closed-child')).toMatchObject({
      status: 'complete', closedBySession: 'grandchild-review', resolution: 'done',
    });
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
    expect(snapshot.open.openedBySession).toEqual({ total: 0, tasks: [] });
    expect(snapshot.open.other.total).toBe(13);
    expect(snapshot.open.other.tasks).toHaveLength(12);
  });

  it('caps the opened-by-this-session and other open groups separately', async () => {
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
    }, () => resolveConfig({}), { sessionId: 'ds-sess', localUser: 'tester', now });

    expect(snapshot.open.total).toBe(28);
    expect(snapshot.open.tasks).toHaveLength(12);
    expect(snapshot.open.openedBySession.total).toBe(13);
    expect(snapshot.open.openedBySession.tasks).toHaveLength(12);
    expect(snapshot.open.openedBySession.tasks.every(t => t.id.startsWith('mine-'))).toBe(true);
    expect(snapshot.open.other.total).toBe(15);
    expect(snapshot.open.other.tasks).toHaveLength(12);
    expect(snapshot.open.other.tasks.every(t => t.id.startsWith('other-'))).toBe(true);
    expect([...snapshot.open.tasks, ...snapshot.open.openedBySession.tasks, ...snapshot.open.other.tasks]
      .map(t => t.id)).not.toContain('elsewhere');
  });

  it('keeps a visible parent with children that fall past the row cap', async () => {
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
    expect(snapshot.open.tasks.some(task => task.id === 'child-late')).toBe(true);
    expect(snapshot.open.byState
      ?.find(group => group.state === 'pending')
      ?.other.tasks.some(task => task.id === 'child-late')).toBe(true);
  });

  it('keeps parent rows with visible children and leaves unparented rows capped', () => {
    const tasks = [
      { id: 'child' }, { id: 'filler' }, { id: 'parent' },
    ];
    const parents = new Map([['child', 'parent']]);
    expect(capTasksKeepingParents(tasks, 2, parents).map(task => task.id))
      .toEqual(['child', 'filler', 'parent']);
    expect(capTasksKeepingParents([{ id: 'a' }, { id: 'b' }, { id: 'c' }], 2, new Map())
      .map(task => task.id)).toEqual(['a', 'b']);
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
