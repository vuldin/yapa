import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  attachImplementationChild, createConfig, createLocalStore, createTask, createTaskWithMetadata, ensureWorkstreamFlow,
  getTask, resetConfig, resetStore, setConfig, setStore, updateTask,
} from '@yapa/core';

const getTaskMocks = vi.hoisted(() => ({
  get: vi.fn(),
  real: undefined as undefined | ((id: string) => Promise<any>),
}));
vi.mock('@yapa/core', async importOriginal => {
  const actual = await importOriginal<any>();
  getTaskMocks.real = actual.getTask;
  getTaskMocks.get.mockImplementation(actual.getTask);
  return { ...actual, getTask: getTaskMocks.get };
});

import { FlowEnforcer, MAX_FLOW_STEERS_PER_TURN } from './flow-enforcement.js';
import { resolveConfig } from './config.js';

let dir: string;
let preExecute: (exec: any, next: () => Promise<any>) => Promise<any>;
let turnStopping: (event: any) => Promise<void>;
const flows = new Map<string, any>();

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-flow-enforce-'));
  setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_TASK_VERIFICATION_STRICT: 'false' }));
  setStore(createLocalStore(join(dir, 'store')));
  const ctx = {
    on: (name: string, fn: any) => {
      if (name === 'tools/pre-execute') preExecute = fn;
      else if (name === 'agent/turn-stopping') turnStopping = fn;
    },
  };
  const enforcer = new FlowEnforcer(
    ctx as any,
    () => resolveConfig({ tasksEnabled: true }),
    { flowForSession: id => flows.get(id) } as any,
  );
  enforcer.register();
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  getTaskMocks.get.mockReset();
  getTaskMocks.get.mockImplementation(getTaskMocks.real!);
});

const DOR = { status: 'pending' as const, value: 'v', acceptance: 'a', size_hint: '<= 1 day' };
const BRIEF = { outcome: 'v', acceptance: 'a', non_goals: 'none', constraints: 'follow project rules', access: 'local repo', human_actions: 'none' };

describe('DSH flow enforcement', () => {
  it('denies mutations and shell while a workstream is in plan, and allows them after an implementation child is attached', async () => {
    const C = 'private-enforce-plan';
    const flow = await ensureWorkstreamFlow({ brief: BRIEF, collection: C, title: 'Enforce plan', key: 'enforce-1' });
    flows.set('sess-a', { kind: 'workstream', id: flow.parentId, title: flow.title });
    const next = vi.fn(async () => ({ kind: 'allow' }));

    const denied = await preExecute({ name: 'apply_patch', agent: { id: 'sess-a' } }, next);
    expect(denied).toMatchObject({ kind: 'deny' });
    expect(denied.reason).toMatch(/still in plan/);
    expect(next).not.toHaveBeenCalled();

    expect(await preExecute({ name: 'read', agent: { id: 'sess-a' } }, next)).toEqual({ kind: 'allow' });
    expect(await preExecute({ name: 'bash', agent: { id: 'sess-a' } }, next)).toMatchObject({ kind: 'deny' });
    expect(await preExecute({ name: 'str_replace_editor', agent: { id: 'sess-a' } }, next)).toMatchObject({ kind: 'deny' });
    expect(await preExecute({ name: 'write_to_file', agent: { id: 'sess-a' } }, next)).toMatchObject({ kind: 'deny' });
    expect(await preExecute({ name: 'some_read_only_probe', agent: { id: 'sess-a' } }, next)).toEqual({ kind: 'allow' });

    const impl = await createTask('Implementation work', DOR, C);
    await attachImplementationChild(flow.parentId, impl);
    expect(await preExecute({ name: 'apply_patch', agent: { id: 'sess-a' } }, next)).toEqual({ kind: 'allow' });
  });

  it('steers each session only to its own active child or to children no other session holds', async () => {
    const C = 'private-enforce-shared';
    const flow = await ensureWorkstreamFlow({ brief: BRIEF, collection: C, title: 'Shared flow', key: 'enforce-shared' });
    const impl = await createTask('Implementation work', DOR, C);
    await attachImplementationChild(flow.parentId, impl);
    flows.set('sess-x', { kind: 'workstream', id: flow.parentId, title: flow.title });
    flows.set('sess-y', { kind: 'workstream', id: flow.parentId, title: flow.title });
    // sess-x holds the only ready child (the final children wait on it).
    await updateTask(impl, { status: 'in_progress' }, { session: 'sess-x' });

    const steerX = vi.fn();
    await turnStopping({ agent: { id: 'sess-x', steer: steerX }, turn: 1, signal: new AbortController().signal });
    expect(steerX.mock.calls[0][0].content[0].text).toMatch(new RegExp(`has active child ${impl}`));

    // sess-y is not steered to sess-x's child, and nothing else is ready for it.
    const steerY = vi.fn();
    await turnStopping({ agent: { id: 'sess-y', steer: steerY }, turn: 1, signal: new AbortController().signal });
    expect(steerY).not.toHaveBeenCalled();
  });

  it('steers at most twice per turn back to a flow in plan, and resets on the next turn', async () => {
    const C = 'private-enforce-steer';
    const flow = await ensureWorkstreamFlow({ brief: BRIEF, collection: C, title: 'Steer flow', key: 'enforce-2' });
    flows.set('sess-b', { kind: 'workstream', id: flow.parentId, title: flow.title });
    const steer = vi.fn();
    const agent = { id: 'sess-b', steer };
    const signal = new AbortController().signal;

    await turnStopping({ agent, turn: 1, signal });
    await turnStopping({ agent, turn: 1, signal });
    await turnStopping({ agent, turn: 1, signal });
    expect(steer).toHaveBeenCalledTimes(2);
    expect(steer.mock.calls[0][0].content[0].text).toMatch(/still in plan/);

    await turnStopping({ agent, turn: 2, signal });
    expect(steer).toHaveBeenCalledTimes(3);
  });

  it('keeps the per-turn steer bound when the same enforcer registers its serial listener twice', async () => {
    const C = 'private-enforce-dup-listener';
    const flow = await ensureWorkstreamFlow({ brief: BRIEF, collection: C, title: 'Duplicate listener flow', key: 'enforce-dupe' });
    flows.set('sess-dupe', { kind: 'workstream', id: flow.parentId, title: flow.title });
    const listeners: Array<(event: any) => Promise<void>> = [];
    const ctx = {
      on: (name: string, fn: any) => {
        if (name === 'agent/turn-stopping') listeners.push(fn);
        return () => {};
      },
    };
    const enforcer = new FlowEnforcer(
      ctx as any,
      () => resolveConfig({ tasksEnabled: true }),
      { flowForSession: id => flows.get(id) } as any,
    );
    enforcer.register();
    enforcer.register();
    expect(listeners).toHaveLength(2);

    const steer = vi.fn();
    const event = { agent: { id: 'sess-dupe', steer }, turn: 1, signal: new AbortController().signal };
    for (let round = 0; round < 3; round++) {
      for (const listener of listeners) await listener(event);
    }
    expect(steer).toHaveBeenCalledTimes(MAX_FLOW_STEERS_PER_TURN);
  });

  it('does not steer when there is no active workstream flow', async () => {
    const steer = vi.fn();
    await turnStopping({ agent: { id: 'sess-none', steer }, turn: 1, signal: new AbortController().signal });
    expect(steer).not.toHaveBeenCalled();
  });

  it('steers a session whose active change-flow task still has required completion steps', async () => {
    const C = 'private-enforce-change-steps';
    const taskId = await createTask('Finish the active change', DOR, C);
    flows.set('sess-change-steps', { kind: 'change', id: taskId, title: 'Finish the active change' });
    const steer = vi.fn();
    await turnStopping({ agent: { id: 'sess-change-steps', steer }, turn: 1, signal: new AbortController().signal });
    expect(steer).toHaveBeenCalledTimes(1);
    const text = steer.mock.calls[0][0].content[0].text;
    expect(text).toContain(taskId);
    expect(text).toMatch(/required completion steps pending/);
    expect(text).toContain('verification');
  });

  it('steers a session with a primary claimed task and no flow-router flow', async () => {
    const C = 'private-enforce-primary-steps';
    const taskId = await createTask('Finish the primary task', DOR, C);
    let listener: (event: any) => Promise<void>;
    const ctx = {
      on: (name: string, fn: any) => {
        if (name === 'agent/turn-stopping') listener = fn;
      },
    };
    const enforcer = new FlowEnforcer(
      ctx as any,
      () => resolveConfig({ tasksEnabled: true }),
      { flowForSession: () => undefined } as any,
      id => id === 'sess-primary-task' ? taskId : undefined,
    );
    enforcer.register();
    const steer = vi.fn();
    await listener!({ agent: { id: 'sess-primary-task', steer }, turn: 1, signal: new AbortController().signal });
    expect(steer).toHaveBeenCalledTimes(1);
    expect(steer.mock.calls[0][0].content[0].text).toContain(taskId);
  });

  it('does not steer once the workstream parent is complete', async () => {
    const C = 'private-enforce-complete';
    const flow = await ensureWorkstreamFlow({ brief: BRIEF, collection: C, title: 'Completed flow', key: 'enforce-4' });
    flows.set('sess-complete', { kind: 'workstream', id: flow.parentId, title: flow.title });
    for (const id of Object.values(flow.final)) await updateTask(id!, { status: 'complete' });
    await updateTask(flow.parentId, { status: 'complete' });
    expect((await getTask(flow.parentId))?.metadata.status).toBe('complete');

    const steer = vi.fn();
    await turnStopping({ agent: { id: 'sess-complete', steer }, turn: 1, signal: new AbortController().signal });
    expect(steer).not.toHaveBeenCalled();
  });

  it('blocks the active goal and suppresses the completion nudge when only a human-gated paused task remains', async () => {
    const C = 'private-enforce-human-goal';
    const task = await createTaskWithMetadata('Wait for the human spec gate', {
      ...DOR,
      paused: true,
      blockedReason: 'waiting for the human spec approval',
      blockedNextActor: 'human',
      spec_gate: { kind: 'spec-change', next_actor: 'human', reason: 'awaiting the human spec approval' },
    }, C);
    let currentGoal: any = {
      id: 'goal-human-gated', revision: 1, objective: `Finish ${task.id} after the human gate`,
      phase: 'active', activation: 'armed',
    };
    const block = vi.fn((_agent: any, revision: { revision: number }, reason: any) => {
      currentGoal = { ...currentGoal, phase: 'blocked', revision: revision.revision + 1, blockedReason: reason };
      return currentGoal;
    });
    const goals = { get: vi.fn(() => currentGoal), block };
    const listeners: Array<(event: any) => void | Promise<void>> = [];
    const ctx = {
      on: (name: string, fn: any) => {
        if (name === 'agent/turn-stopping') listeners.push(fn);
      },
      get: (name: string) => name === 'goals' ? goals : undefined,
    };
    const enforcer = new FlowEnforcer(
      ctx as any,
      () => resolveConfig({ tasksEnabled: true }),
      { flowForSession: () => undefined } as any,
      id => id === 'sess-human-goal' ? task.id : undefined,
    );
    enforcer.register();
    const steer = vi.fn();
    const event = { agent: { id: 'sess-human-goal', steer }, turn: 1, signal: new AbortController().signal };
    await listeners[0](event);
    expect(steer).not.toHaveBeenCalled();
    expect(block).toHaveBeenCalledTimes(1);
    expect(currentGoal.phase).toBe('blocked');
    expect(block.mock.calls[0][2]).toMatchObject({
      code: 'yapa-human-gated',
      message: expect.stringContaining(task.id),
    });
    // A blocked goal no longer repeats automatic rounds or completion nudges.
    await listeners[0]({ ...event, turn: 2 });
    expect(block).toHaveBeenCalledTimes(1);
    expect(steer).not.toHaveBeenCalled();
  });

  it('leaves an active goal running while an ungated primary task remains', async () => {
    const C = 'private-enforce-goal-work';
    const taskId = await createTask('Finish the normal task', DOR, C);
    const goal = { id: 'goal-normal', revision: 1, objective: `Finish ${taskId}`, phase: 'active', activation: 'armed' };
    const block = vi.fn();
    const goals = { get: vi.fn(() => goal), block };
    const listeners: Array<(event: any) => void | Promise<void>> = [];
    const ctx = {
      on: (name: string, fn: any) => {
        if (name === 'agent/turn-stopping') listeners.push(fn);
      },
      get: (name: string) => name === 'goals' ? goals : undefined,
    };
    const enforcer = new FlowEnforcer(
      ctx as any,
      () => resolveConfig({ tasksEnabled: true }),
      { flowForSession: () => undefined } as any,
      id => id === 'sess-goal-work' ? taskId : undefined,
    );
    enforcer.register();
    const steer = vi.fn();
    await listeners[0]({ agent: { id: 'sess-goal-work', steer }, turn: 1, signal: new AbortController().signal });
    expect(block).not.toHaveBeenCalled();
    expect(steer).toHaveBeenCalledTimes(1);
    expect(steer.mock.calls[0][0].content[0].text).toContain(taskId);
  });

  it('does not block an active goal that has no YAPA work', async () => {
    const goal = { id: 'goal-no-work', revision: 1, objective: 'Think about the release', phase: 'active', activation: 'armed' };
    const block = vi.fn();
    const goals = { get: vi.fn(() => goal), block };
    const listeners: Array<(event: any) => void | Promise<void>> = [];
    const ctx = {
      on: (name: string, fn: any) => {
        if (name === 'agent/turn-stopping') listeners.push(fn);
      },
      get: (name: string) => name === 'goals' ? goals : undefined,
    };
    const enforcer = new FlowEnforcer(
      ctx as any,
      () => resolveConfig({ tasksEnabled: true }),
      { flowForSession: () => undefined } as any,
    );
    enforcer.register();
    const steer = vi.fn();
    await listeners[0]({ agent: { id: 'sess-goal-no-work', steer }, turn: 1, signal: new AbortController().signal });
    expect(block).not.toHaveBeenCalled();
    expect(steer).not.toHaveBeenCalled();
  });

  it('does not block or suppress a task explicitly paused for the agent', async () => {
    const C = 'private-enforce-agent-paused';
    const task = await createTaskWithMetadata('Resume when CI is green', {
      ...DOR,
      paused: true,
      blockedReason: 'waiting for CI',
      blockedNextActor: 'agent',
    }, C);
    const goal = { id: 'goal-agent-paused', revision: 1, objective: `Finish ${task.id}`, phase: 'active', activation: 'armed' };
    const block = vi.fn();
    const goals = { get: vi.fn(() => goal), block };
    const listeners: Array<(event: any) => void | Promise<void>> = [];
    const ctx = {
      on: (name: string, fn: any) => {
        if (name === 'agent/turn-stopping') listeners.push(fn);
      },
      get: (name: string) => name === 'goals' ? goals : undefined,
    };
    const enforcer = new FlowEnforcer(
      ctx as any,
      () => resolveConfig({ tasksEnabled: true }),
      { flowForSession: () => undefined } as any,
      id => id === 'sess-agent-paused' ? task.id : undefined,
    );
    enforcer.register();
    const steer = vi.fn();
    await listeners[0]({ agent: { id: 'sess-agent-paused', steer }, turn: 1, signal: new AbortController().signal });
    expect(block).not.toHaveBeenCalled();
    expect(steer).toHaveBeenCalledTimes(1);
  });

  it('does not block the goal when a remaining task read fails', async () => {
    const C = 'private-enforce-goal-read-error';
    const human = await createTaskWithMetadata('Wait for a person', {
      ...DOR, paused: true, blockedReason: 'waiting for a person', blockedNextActor: 'human',
    }, C);
    const unknownId = await createTask('Read may fail', DOR, C);
    const goal = {
      id: 'goal-read-error', revision: 1, objective: `Finish ${human.id} and ${unknownId}`,
      phase: 'active', activation: 'armed',
    };
    const block = vi.fn();
    const goals = { get: vi.fn(() => goal), block };
    const listeners: Array<(event: any) => void | Promise<void>> = [];
    const ctx = {
      on: (name: string, fn: any) => {
        if (name === 'agent/turn-stopping') listeners.push(fn);
      },
      get: (name: string) => name === 'goals' ? goals : undefined,
    };
    const enforcer = new FlowEnforcer(
      ctx as any,
      () => resolveConfig({ tasksEnabled: true }),
      { flowForSession: () => undefined } as any,
      id => id === 'sess-goal-read-error' ? human.id : undefined,
    );
    enforcer.register();
    getTaskMocks.get.mockImplementation(async (id: string) => {
      if (id === unknownId) throw new Error('store down');
      return getTaskMocks.real!(id);
    });
    const steer = vi.fn();
    await listeners[0]({ agent: { id: 'sess-goal-read-error', steer }, turn: 1, signal: new AbortController().signal });
    expect(block).not.toHaveBeenCalled();
    expect(steer).not.toHaveBeenCalled();
  });

  it('ends the flow goal and clears host todos when only human-gated children remain', async () => {
    const C = 'private-enforce-flow-human-child';
    const flow = await ensureWorkstreamFlow({
      brief: BRIEF, collection: C, title: 'Human-gated active child', key: 'enforce-human-active-child',
    });
    const impl = await createTask('Implementation work', DOR, C);
    await attachImplementationChild(flow.parentId, impl);
    await updateTask(impl, { status: 'in_progress' }, { session: 'sess-flow-human-child' });
    await updateTask(impl, { paused: true, blockedReason: 'waiting for a person', blockedNextActor: 'human' });
    const claimed = await getTask(impl);
    expect(claimed?.metadata.claim || claimed?.metadata.claim_unshared).toBeTruthy();

    let goal: any = {
      id: 'goal-flow-human', revision: 1, objective: `Complete YAPA flow ${flow.parentId}`,
      phase: 'active', activation: 'armed',
    };
    const block = vi.fn((_agent: any, revision: { revision: number }, reason: any) => {
      goal = { ...goal, phase: 'blocked', revision: revision.revision + 1, blockedReason: reason };
      return goal;
    });
    const complete = vi.fn((_agent: any, ref: { revision: number }) => {
      goal = { ...goal, phase: 'complete', revision: ref.revision + 1 };
      return goal;
    });
    const goals = { get: vi.fn(() => goal), block, complete };
    const listeners: Array<(event: any) => void | Promise<void>> = [];
    const ctx = {
      on: (name: string, fn: any) => {
        if (name === 'agent/turn-stopping') listeners.push(fn);
      },
      get: (name: string) => name === 'goals' ? goals : undefined,
    };
    const enforcer = new FlowEnforcer(
      ctx as any,
      () => resolveConfig({ tasksEnabled: true }),
      { flowForSession: id => id === 'sess-flow-human-child'
        ? { kind: 'workstream', id: flow.parentId, title: flow.title }
        : undefined } as any,
    );
    enforcer.register();
    const steer = vi.fn();
    const append = vi.fn();
    await listeners[0]({ agent: { id: 'sess-flow-human-child', steer, session: { append } }, turn: 1, signal: new AbortController().signal });
    expect(steer).not.toHaveBeenCalled();
    expect(block).not.toHaveBeenCalled();
    expect(complete).toHaveBeenCalledTimes(1);
    expect(goal.phase).toBe('complete');
    expect(append).toHaveBeenCalledWith('todo/write', { todos: [] });
  });

  it('arms a new goal for the next non-human batch after the human step resolves', async () => {
    const C = 'private-enforce-flow-rearm';
    const flow = await ensureWorkstreamFlow({
      brief: BRIEF, collection: C, title: 'Human then next batch', key: 'enforce-rearm',
    });
    const human = await createTaskWithMetadata('Restart the host for a person', {
      ...DOR, tags: ['needs-human'],
    }, C);
    const impl = await createTask('Follow-up work for the agent', {
      ...DOR, depends_on: [human.id],
    }, C);
    await attachImplementationChild(flow.parentId, impl);
    let goal: any = {
      id: 'goal-flow-rearm', revision: 1, objective: `Complete YAPA flow ${flow.parentId}`,
      phase: 'complete', activation: 'armed',
    };
    const created: any[] = [];
    const goals = {
      get: vi.fn(() => goal),
      create: vi.fn((_agent: any, request: any) => {
        goal = { id: 'goal-flow-rearm', revision: 2, objective: request.objective, phase: 'active', activation: 'armed' };
        created.push(goal);
        return goal;
      }),
      resume: vi.fn(),
    };
    const listeners: Array<(event: any) => void | Promise<void>> = [];
    const ctx = {
      on: (name: string, fn: any) => {
        if (name === 'agent/turn-stopping') listeners.push(fn);
      },
      get: (name: string) => name === 'goals' ? goals : undefined,
    };
    const enforcer = new FlowEnforcer(
      ctx as any,
      () => resolveConfig({ tasksEnabled: true }),
      { flowForSession: id => id === 'sess-flow-rearm'
        ? { kind: 'workstream', id: flow.parentId, title: flow.title }
        : undefined } as any,
    );
    enforcer.register();
    const agent = { id: 'sess-flow-rearm', steer: vi.fn() };
    // The human step is open: no new goal is armed and the completed goal stays off.
    await listeners[0]({ agent, turn: 1, signal: new AbortController().signal });
    expect(goals.create).not.toHaveBeenCalled();
    // The person resolves the restart; the dependent implementation child now
    // becomes the next non-human batch, so a fresh goal is armed.
    await updateTask(human.id, { status: 'complete' });
    await listeners[0]({ agent, turn: 2, signal: new AbortController().signal });
    expect(goals.create).toHaveBeenCalledTimes(1);
    expect(goal.phase).toBe('active');
    expect(goal.objective).toContain(flow.parentId);
  });

  it('leaves an unrelated active goal and its host todos alone when only human flow work remains', async () => {
    const C = 'private-enforce-unrelated-goal';
    const flow = await ensureWorkstreamFlow({
      brief: BRIEF, collection: C, title: 'Selected flow with human work', key: 'enforce-unrelated-goal',
    });
    for (const id of Object.values(flow.final)) {
      if (id) await updateTask(id, { tags: ['needs-human'] });
    }
    const goal = { id: 'goal-unrelated', revision: 1, objective: 'Think about the release', phase: 'active', activation: 'armed' };
    const block = vi.fn();
    const complete = vi.fn();
    const goals = { get: vi.fn(() => goal), block, complete };
    const listeners: Array<(event: any) => void | Promise<void>> = [];
    const ctx = {
      on: (name: string, fn: any) => {
        if (name === 'agent/turn-stopping') listeners.push(fn);
      },
      get: (name: string) => name === 'goals' ? goals : undefined,
    };
    const enforcer = new FlowEnforcer(
      ctx as any,
      () => resolveConfig({ tasksEnabled: true }),
      { flowForSession: id => id === 'sess-unrelated-goal'
        ? { kind: 'workstream', id: flow.parentId, title: flow.title }
        : undefined } as any,
    );
    enforcer.register();
    const append = vi.fn();
    await listeners[0]({
      agent: { id: 'sess-unrelated-goal', steer: vi.fn(), session: { append } },
      turn: 1, signal: new AbortController().signal,
    });
    expect(block).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
  });

  it('ends a goal that names a flow child but does not clear an unrelated primary task todos', async () => {
    const C = 'private-enforce-child-goal';
    const flow = await ensureWorkstreamFlow({
      brief: BRIEF, collection: C, title: 'Child-named human-only flow', key: 'enforce-child-goal',
    });
    for (const id of Object.values(flow.final)) {
      if (id) await updateTask(id, { tags: ['needs-human'] });
    }
    const unrelated = await createTask('Unrelated primary work', DOR, C);
    let goal: any = {
      id: 'goal-child-named', revision: 1, objective: `Finish ${flow.final.tests}`,
      phase: 'active', activation: 'armed',
    };
    const complete = vi.fn((_agent: any, ref: { revision: number }) => {
      goal = { ...goal, phase: 'complete', revision: ref.revision + 1 };
      return goal;
    });
    const goals = { get: vi.fn(() => goal), complete };
    const listeners: Array<(event: any) => void | Promise<void>> = [];
    const ctx = {
      on: (name: string, fn: any) => {
        if (name === 'agent/turn-stopping') listeners.push(fn);
      },
      get: (name: string) => name === 'goals' ? goals : undefined,
    };
    const enforcer = new FlowEnforcer(
      ctx as any,
      () => resolveConfig({ tasksEnabled: true }),
      { flowForSession: id => id === 'sess-child-goal'
        ? { kind: 'workstream', id: flow.parentId, title: flow.title }
        : undefined } as any,
      id => id === 'sess-child-goal' ? unrelated : undefined,
    );
    enforcer.register();
    const append = vi.fn();
    await listeners[0]({
      agent: { id: 'sess-child-goal', steer: vi.fn(), session: { append } },
      turn: 1, signal: new AbortController().signal,
    });
    expect(complete).toHaveBeenCalledTimes(1);
    expect(goal.phase).toBe('complete');
    expect(append).not.toHaveBeenCalled();
  });

  it('keeps steering when the parent read throws a transient store error', async () => {
    const C = 'private-enforce-parent-throw';
    const flow = await ensureWorkstreamFlow({ brief: BRIEF, collection: C, title: 'Throw flow', key: 'enforce-throw' });
    flows.set('sess-throw', { kind: 'workstream', id: flow.parentId, title: flow.title });
    const steer = vi.fn();
    getTaskMocks.get.mockRejectedValueOnce(new Error('store down'));
    await turnStopping({ agent: { id: 'sess-throw', steer }, turn: 1, signal: new AbortController().signal });
    expect(steer).toHaveBeenCalledTimes(1);
    expect(steer.mock.calls[0][0].content[0].text).toMatch(/still in plan/);
  });

  it('does not steer when the parent is missing', async () => {
    const C = 'private-enforce-parent-missing';
    const flow = await ensureWorkstreamFlow({ brief: BRIEF, collection: C, title: 'Missing flow', key: 'enforce-missing' });
    flows.set('sess-missing', { kind: 'workstream', id: flow.parentId, title: flow.title });
    const steer = vi.fn();
    const missingParent = flow.parentId;
    getTaskMocks.get.mockImplementation(async (id: string) => (
      id === missingParent ? undefined : getTaskMocks.real!(id)
    ));
    await turnStopping({ agent: { id: 'sess-missing', steer }, turn: 1, signal: new AbortController().signal });
    expect(steer).not.toHaveBeenCalled();
  });

  it('does not steer when the routed workstream parent id has no task', async () => {
    expect(await getTask('missing-flow-parent-id')).toBeNull();
    flows.set('sess-missing-id', { kind: 'workstream', id: 'missing-flow-parent-id', title: 'Missing flow id' });
    const steer = vi.fn();
    await turnStopping({ agent: { id: 'sess-missing-id', steer }, turn: 1, signal: new AbortController().signal });
    expect(steer).not.toHaveBeenCalled();
  });

  it('denies mutations and does not steer while a workstream brief is awaiting clarification', async () => {
    const C = 'private-enforce-clarify';
    const flow = await ensureWorkstreamFlow({
      collection: C, title: 'Clarify enforcement', key: 'enforce-3',
      brief: { outcome: 'v', acceptance: 'a', non_goals: 'none' },
    });
    flows.set('sess-clarify', { kind: 'workstream', id: flow.parentId, title: flow.title });
    const denied = await preExecute({ name: 'apply_patch', agent: { id: 'sess-clarify' } }, vi.fn(async () => ({ kind: 'allow' })));
    expect(denied).toMatchObject({ kind: 'deny' });
    expect(denied.reason).toMatch(/needs clarification/);
    const steer = vi.fn();
    await turnStopping({ agent: { id: 'sess-clarify', steer }, turn: 1, signal: new AbortController().signal });
    expect(steer).not.toHaveBeenCalled();
  });
});
