import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createConfig, createLocalStore, createTask, ensureWorkstreamFlow, getStore, getTask, resetConfig, resetStore, setConfig, setStore, updateTask,
} from '@yapa/core';
import { registerFlowGoalGate } from './flow-goal-gate.js';
import { resolveConfig } from './config.js';

let dir: string;
let preExecute: (exec: any, next: () => Promise<any>) => Promise<any>;
const goals = new Map<string, { objective?: string }>();
const goalsService = {
  get: vi.fn((agent: any) => {
    if (agent?.id === 'throw-goals') throw new Error('goals service unavailable');
    return goals.get(agent?.id);
  }),
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-flow-goal-'));
  const scopeFile = join(dir, 'scope.json');
  writeFileSync(scopeFile, JSON.stringify({ project_roots: [join(dir, 'projects')] }));
  setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_SCOPE_FILE: scopeFile, YAPA_TASK_VERIFICATION_STRICT: 'false' }));
  setStore(createLocalStore(join(dir, 'store')));
  const ctx = {
    on: (name: string, fn: any) => { if (name === 'tools/pre-execute') preExecute = fn; },
    get: (name: string) => name === 'goals' ? goalsService : undefined,
  };
  registerFlowGoalGate(ctx as any, () => resolveConfig({ tasksEnabled: true }));
});

beforeEach(() => {
  goals.clear();
  goalsService.get.mockClear();
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

const DOR = { status: 'pending' as const, value: 'v', acceptance: 'a', size_hint: '<= 1 day' };
const BRIEF = { outcome: 'v', acceptance: 'a', non_goals: 'none', constraints: 'follow project rules', access: 'local repo', human_actions: 'none' };

describe('flow goal completion gate', () => {
  it('denies goal completion while a linked flow parent or child is open, and allows it after the flow closes', async () => {
    const C = 'private-goal-gate';
    const flow = await ensureWorkstreamFlow({ brief: BRIEF, collection: C, title: 'Goal-gated flow', key: 'goal-gate' });
    goals.set('s1', { objective: `Complete YAPA flow ${flow.parentId} according to its children.` });
    const next = vi.fn(async () => ({ kind: 'allow' }));

    const denied = await preExecute({ name: 'update_goal', arguments: { action: 'complete' }, agent: { id: 's1' } }, next);
    expect(denied).toMatchObject({ kind: 'deny' });
    expect(denied.reason).toContain(flow.parentId);
    expect(next).not.toHaveBeenCalled();

    // Mentioning a child also maps to its flow parent.
    goals.set('s1', { objective: `Finish ${flow.final.documentation}` });
    const childDenied = await preExecute({ name: 'update_goal', arguments: { action: 'complete' }, agent: { id: 's1' } }, next);
    expect(childDenied).toMatchObject({ kind: 'deny' });

    // Close final children in dependency order, then the parent.
    await updateTask(flow.final.documentation!, { status: 'complete' });
    await updateTask(flow.final.tests!, { status: 'complete' });
    await updateTask(flow.final.verification!, { status: 'complete' });
    // Children are done but the flow parent itself is still open.
    goals.set('s1', { objective: `Complete YAPA flow ${flow.parentId}` });
    const parentStillOpen = await preExecute({ name: 'update_goal', arguments: { action: 'complete' }, agent: { id: 's1' } }, next);
    expect(parentStillOpen).toMatchObject({ kind: 'deny' });
    expect(parentStillOpen.reason).toMatch(/flow parent is still open/);
    await updateTask(flow.parentId, { status: 'complete' });
    expect((await getTask(flow.parentId))?.metadata.status).toBe('complete');
    goals.set('s1', { objective: `Complete YAPA flow ${flow.parentId}` });
    expect(await preExecute({ name: 'update_goal', arguments: { action: 'complete' }, agent: { id: 's1' } }, next))
      .toEqual({ kind: 'allow' });
    expect(next).toHaveBeenCalled();
  });

  it('allows unrelated goals and non-complete goal actions', async () => {
    goals.set('s1', { objective: 'Ship the next release' });
    const next = vi.fn(async () => ({ kind: 'allow' }));
    expect(await preExecute({ name: 'update_goal', arguments: { action: 'complete' }, agent: { id: 's1' } }, next)).toEqual({ kind: 'allow' });

    const flow = await ensureWorkstreamFlow({ brief: BRIEF, collection: 'private-goal-other', title: 'Other flow', key: 'goal-other' });
    goals.set('s1', { objective: `Complete YAPA flow ${flow.parentId}` });
    expect(await preExecute({ name: 'update_goal', arguments: { action: 'blocked', blocked_reason: 'waiting' }, agent: { id: 's1' } }, next))
      .toEqual({ kind: 'allow' });
  });

  it('allows goal completion when only human-gated flow children remain', async () => {
    const C = 'private-goal-human-only';
    const flow = await ensureWorkstreamFlow({ brief: BRIEF, collection: C, title: 'Human-only flow', key: 'goal-human-only' });
    for (const id of Object.values(flow.final)) {
      if (id) await updateTask(id, { tags: ['needs-human'] });
    }
    goals.set('s-human-only', { objective: `Complete YAPA flow ${flow.parentId}` });
    const next = vi.fn(async () => ({ kind: 'allow' }));
    expect(await preExecute({
      name: 'update_goal', arguments: { action: 'complete' }, agent: { id: 's-human-only' },
    }, next)).toEqual({ kind: 'allow' });
    expect(next).toHaveBeenCalled();
  });

  it('ignores a flow parent in a different collection from the session workspace', async () => {
    const flow = await ensureWorkstreamFlow({ brief: BRIEF, collection: 'project-other', title: 'Other project flow', key: 'goal-other-coll' });
    goals.set('s-cross', { objective: `Review notes from ${flow.parentId} while working here` });
    const next = vi.fn(async () => ({ kind: 'allow' }));
    const agent = { id: 's-cross', session: { id: 's-cross', header: { cwd: join(dir, 'projects', 'acme') } } };
    expect(await preExecute({ name: 'update_goal', arguments: { action: 'complete' }, agent }, next))
      .toEqual({ kind: 'allow' });
  });

  it('still recognizes a tag-only legacy program parent', async () => {
    const flow = await ensureWorkstreamFlow({
      brief: BRIEF, collection: 'private-goal-legacy-tag', title: 'Legacy tagged flow', key: 'goal-legacy-tag',
    });
    await updateTask(flow.parentId, { program: false, flow_kind: undefined });
    goals.set('s1', { objective: `Complete YAPA flow ${flow.parentId}` });
    const next = vi.fn(async () => ({ kind: 'allow' }));
    const denied = await preExecute({ name: 'update_goal', arguments: { action: 'complete' }, agent: { id: 's1' } }, next);
    expect(denied).toMatchObject({ kind: 'deny' });
    expect(denied.reason).toContain(flow.parentId);
  });

  it('denies goal completion while an ordinary task named in the goal is open or has pending completion steps', async () => {
    const id = await createTask('Finish the ordinary goal task', DOR, 'private-goal-task');
    goals.set('s-task', { objective: `Complete ${id}` });
    const next = vi.fn(async () => ({ kind: 'allow' }));
    const denied = await preExecute({
      name: 'update_goal', arguments: { action: 'complete' }, agent: { id: 's-task' },
    }, next);
    expect(denied).toMatchObject({ kind: 'deny' });
    expect(denied.reason).toContain(id);
    expect(denied.reason).toMatch(/required completion steps|Complete the task/);
    expect(next).not.toHaveBeenCalled();

    await updateTask(id, { status: 'verifying', evidence: 'acceptance verified' });
    await updateTask(id, { status: 'complete' });
    expect(await preExecute({
      name: 'update_goal', arguments: { action: 'complete' }, agent: { id: 's-task' },
    }, next)).toEqual({ kind: 'allow' });
  });

  it('denies a stable flow pointer whose parent cannot be resolved', async () => {
    goals.set('s1', { objective: 'Complete YAPA flow vuldin-999999 according to its gates.' });
    const next = vi.fn(async () => ({ kind: 'allow' }));
    const denied = await preExecute({ name: 'update_goal', arguments: { action: 'complete' }, agent: { id: 's1' } }, next);
    expect(denied).toMatchObject({ kind: 'deny' });
    expect(denied.reason).toMatch(/could not be resolved/);
  });

  it('checks multiple named flow parents in objective order and reports the first open one', async () => {
    const C = 'private-goal-multi';
    const first = await ensureWorkstreamFlow({ brief: BRIEF, collection: C, title: 'First flow', key: 'goal-multi-first' });
    const second = await ensureWorkstreamFlow({ brief: BRIEF, collection: C, title: 'Second flow', key: 'goal-multi-second' });
    goals.set('multi', { objective: `Complete YAPA flow ${first.parentId} and ${second.parentId}` });
    const next = vi.fn(async () => ({ kind: 'allow' }));

    const firstDenied = await preExecute({
      name: 'update_goal', arguments: { action: 'complete' }, agent: { id: 'multi' },
    }, next);
    expect(firstDenied).toMatchObject({ kind: 'deny' });
    expect(firstDenied.reason).toContain(first.parentId);
    expect(firstDenied.reason).not.toContain(second.parentId);
    expect(goalsService.get).toHaveBeenCalledWith(expect.objectContaining({ id: 'multi' }));

    for (const id of [first.final.documentation!, first.final.tests!, first.final.verification!]) {
      await updateTask(id, { status: 'complete' });
    }
    await updateTask(first.parentId, { status: 'complete' });
    const secondDenied = await preExecute({
      name: 'update_goal', arguments: { action: 'complete' }, agent: { id: 'multi' },
    }, next);
    expect(secondDenied).toMatchObject({ kind: 'deny' });
    expect(secondDenied.reason).toContain(second.parentId);
    expect(secondDenied.reason).not.toContain(first.parentId);
  });

  it('fails open when the goals lookup is missing/throwing or the task store rejects', async () => {
    const flow = await ensureWorkstreamFlow({
      brief: BRIEF, collection: 'private-goal-fail-open', title: 'Fail-open flow', key: 'goal-fail-open',
    });
    goals.set('missing', { objective: undefined });
    goals.set('throw-goals', { objective: `Complete YAPA flow ${flow.parentId}` });
    goals.set('store-down', { objective: `Finish ${flow.parentId}` });
    const next = vi.fn(async () => ({ kind: 'allow' }));

    expect(await preExecute({
      name: 'update_goal', arguments: { action: 'complete' }, agent: { id: 'missing' },
    }, next)).toEqual({ kind: 'allow' });
    expect(await preExecute({
      name: 'update_goal', arguments: { action: 'complete' }, agent: { id: 'throw-goals' },
    }, next)).toEqual({ kind: 'allow' });

    const store = getStore();
    const listSpy = vi.spyOn(store, 'listCollections').mockRejectedValue(new Error('store unavailable'));
    try {
      expect(await preExecute({
        name: 'update_goal', arguments: { action: 'complete' }, agent: { id: 'store-down' },
      }, next)).toEqual({ kind: 'allow' });
    } finally {
      listSpy.mockRestore();
    }
    expect(next).toHaveBeenCalled();
  });
});
