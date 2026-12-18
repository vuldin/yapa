import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createConfig, createLocalStore, createTask, ensureWorkstreamFlow, getTask, resetConfig, resetStore,
  setConfig, setStore,
} from '@yapa/core';
import { completeFlowGoal, ensureFlowGoal, flowGoalObjective, selectFlowParent } from './flow-goal.js';

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-flow-goal-arm-'));
  setConfig(createConfig({ YAPA_USERNAME: 'tester' }));
  setStore(createLocalStore(join(dir, 'store')));
});
afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

const BRIEF = { outcome: 'v', acceptance: 'a', non_goals: 'none', constraints: 'c', access: 'local', human_actions: 'none' };

function fakeGoals(initial?: any) {
  const state = { current: initial ?? undefined, created: [] as any[], resumed: [] as any[], agent: undefined as any };
  const goals = {
    get: vi.fn((agent: any) => { state.agent = agent; return state.current; }),
    create: vi.fn((_agent: any, req: any) => {
      state.current = { id: 'goal-new', revision: 1, objective: req.objective, phase: 'active', activation: 'armed' };
      state.created.push(state.current);
      return state.current;
    }),
    resume: vi.fn((_agent: any, ref: any) => {
      if (!state.current) throw new Error('no goal');
      state.resumed.push(ref);
      state.current = { ...state.current, phase: 'active', activation: 'armed', revision: state.current.revision + 1 };
      return state.current;
    }),
  };
  const ctx = { get: (name: string) => name === 'goals' ? goals : undefined };
  return { ctx, state, goals };
}

describe('flow goal arming', () => {
  it('creates a stable pointer goal, reuses armed same-flow goals, resumes disarmed/paused ones, and refuses unrelated active goals', async () => {
    const noService = { get: () => undefined } as any;
    expect(await ensureFlowGoal(noService, {} as any, 'vuldin-1', 'Flow')).toBe('unavailable');

    const { ctx, state, goals } = fakeGoals();
    expect(await ensureFlowGoal(ctx as any, {} as any, 'vuldin-1', 'Flow')).toBe('created');
    expect(goals.create).toHaveBeenCalledTimes(1);
    expect(state.current.objective).toContain('vuldin-1');
    expect(state.current.objective).toBe(flowGoalObjective('vuldin-1', 'Flow'));

    expect(await ensureFlowGoal(ctx as any, {} as any, 'vuldin-1', 'Flow')).toBe('reused');
    expect(goals.create).toHaveBeenCalledTimes(1);

    state.current = { ...state.current, activation: 'disarmed' };
    expect(await ensureFlowGoal(ctx as any, {} as any, 'vuldin-1', 'Flow')).toBe('resumed');
    expect(state.resumed.length).toBe(1);

    state.current = { ...state.current, phase: 'paused', activation: 'disarmed' };
    expect(await ensureFlowGoal(ctx as any, {} as any, 'vuldin-1', 'Flow')).toBe('inactive');
    expect(await ensureFlowGoal(ctx as any, {} as any, 'vuldin-1', 'Flow', { resumePaused: true })).toBe('resumed');

    state.current = { id: 'goal-other', revision: 1, objective: 'Ship something else', phase: 'active', activation: 'armed' };
    expect(await ensureFlowGoal(ctx as any, {} as any, 'vuldin-2', 'Other flow')).toBe('conflict');
    expect(goals.create).toHaveBeenCalledTimes(1);

    state.current = { ...state.current, phase: 'complete' };
    expect(await ensureFlowGoal(ctx as any, {} as any, 'vuldin-2', 'Other flow')).toBe('created');
    expect(goals.create).toHaveBeenCalledTimes(2);
  });

  it('selects a flow parent without claiming it or its children, for any number of sessions', async () => {
    const flow = await ensureWorkstreamFlow({ brief: BRIEF, collection: 'private-goal-arm-claim', title: 'Claim flow', key: 'goal-claim' });
    expect(await selectFlowParent(flow.parentId)).toBe(true);
    // Selecting is not exclusive: a second session selects the same parent.
    expect(await selectFlowParent(flow.parentId)).toBe(true);
    const parent = await getTask(flow.parentId);
    expect(parent?.metadata.status).toBe('pending');
    expect(parent?.metadata.claim).toBeUndefined();
    expect((await getTask(flow.final.documentation!))?.metadata.status).toBe('pending');
  });

  it('completes only this flow\'s own pointer goal once its parent is done', () => {
    const { ctx, state, goals } = fakeGoals({
      id: 'goal-same', revision: 3, objective: flowGoalObjective('vuldin-1', 'One'), phase: 'active', activation: 'armed',
    });
    (goals as any).complete = vi.fn((_agent: any, ref: any) => { state.current = { ...state.current, phase: 'complete', revision: ref.revision + 1 }; });
    expect(completeFlowGoal(ctx as any, {} as any, 'vuldin-12')).toBe(false);
    expect(completeFlowGoal(ctx as any, {} as any, 'vuldin-1')).toBe(true);
    expect((goals as any).complete).toHaveBeenCalledWith({}, { id: 'goal-same', revision: 3 });
    expect(completeFlowGoal(ctx as any, {} as any, 'vuldin-1')).toBe(false);
    state.current = { id: 'goal-other', revision: 1, objective: 'Ship something else', phase: 'active', activation: 'armed' };
    expect(completeFlowGoal(ctx as any, {} as any, 'vuldin-1')).toBe(false);
  });

  it('does not prefix-match a different flow id, fails visibly on resume/create errors, and refuses a proposed parent', async () => {
    const { ctx, state, goals } = fakeGoals({
      id: 'goal-other', revision: 1, objective: 'Complete YAPA flow vuldin-12 according to its gates.',
      phase: 'active', activation: 'armed',
    });
    expect(await ensureFlowGoal(ctx as any, {} as any, 'vuldin-1', 'One')).toBe('conflict');

    state.current = {
      id: 'goal-same', revision: 1, objective: flowGoalObjective('vuldin-1', 'One'),
      phase: 'active', activation: 'disarmed',
    };
    goals.resume.mockImplementationOnce(() => { throw new Error('stale revision'); });
    expect(await ensureFlowGoal(ctx as any, {} as any, 'vuldin-1', 'One')).toBe('failed');

    state.current = undefined;
    goals.create.mockImplementationOnce(() => { throw new Error('cannot create'); });
    expect(await ensureFlowGoal(ctx as any, {} as any, 'vuldin-1', 'One')).toBe('failed');

    const proposed = await createTask('Proposed flow', {
      status: 'proposed', program: true, flow_kind: 'workstream', tags: ['program'],
    }, 'private-goal-arm-proposed');
    expect(await selectFlowParent(proposed)).toBe(false);
  });
});
