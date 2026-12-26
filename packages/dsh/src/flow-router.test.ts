import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createUserMessage } from '@deepseek-ai/dsh-llm';

const classify = vi.hoisted(() => vi.fn());
const extractBrief = vi.hoisted(() => vi.fn());
const flowMocks = vi.hoisted(() => ({ get: vi.fn(), real: undefined as undefined | ((id: string) => Promise<any>) }));
const getTaskMocks = vi.hoisted(() => ({ get: vi.fn(), real: undefined as undefined | ((id: string) => Promise<any>) }));
const scopeMocks = vi.hoisted(() => ({
  detectCollection: vi.fn(),
  ensureSessionScope: vi.fn(),
  realDetect: undefined as undefined | ((...args: any[]) => Promise<any>),
  realEnsure: undefined as undefined | ((...args: any[]) => Promise<void>),
}));
vi.mock('@yapa/core', async importOriginal => {
  const actual = await importOriginal<any>();
  flowMocks.real = actual.getWorkstreamFlow;
  flowMocks.get.mockImplementation(actual.getWorkstreamFlow);
  getTaskMocks.real = actual.getTask;
  getTaskMocks.get.mockImplementation(actual.getTask);
  return {
    ...actual,
    classifyFlowRequest: classify,
    extractFlowBriefAnswers: extractBrief,
    getWorkstreamFlow: flowMocks.get,
    getTask: getTaskMocks.get,
  };
});
vi.mock('./scope.js', async importOriginal => {
  const actual = await importOriginal<any>();
  scopeMocks.realDetect = actual.detectCollection;
  scopeMocks.realEnsure = actual.ensureSessionScope;
  scopeMocks.detectCollection.mockImplementation(actual.detectCollection);
  scopeMocks.ensureSessionScope.mockImplementation(actual.ensureSessionScope);
  return {
    ...actual,
    detectCollection: scopeMocks.detectCollection,
    ensureSessionScope: scopeMocks.ensureSessionScope,
  };
});

import {
  addDependency, briefQuestionsFor, createConfig, createLocalStore, createTask, ensureWorkstreamFlow, getTask, listTasks, resetConfig, resetStore,
  completeTask, getStore, setConfig, setStore, updateTask,
} from '@yapa/core';
import { FlowRouter } from './flow-router.js';
import { sessionParent } from './parent-scope.js';
import { resolveConfig } from './config.js';

let dir: string;
let preStep: (event: any, next: () => Promise<any>) => Promise<any>;
let toolResult: (exec: any, result: any) => void;
let router: FlowRouter;
let tasksEnabled = true;
let scopeFile: string;
const goalState: { current?: any; created: any[]; completed: any[] } = { created: [], completed: [] };
const agentRegistry = new Map<string, any>();

function agent(id: string, cwd: string, session?: any) {
  return { id, session: session ?? { id, header: { cwd } } };
}

const TEST_CWD = () => join(dir, 'projects', 'acme');

async function routePrompt(id: string, text: string, message?: any, session?: any, cwd = TEST_CWD()) {
  const prompt = message ?? createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } as any });
  await preStep(
    { agent: agent(id, cwd, session), messages: [prompt] },
    async () => ({ kind: 'enter', messages: [prompt] }),
  );
  return prompt;
}

function fireQuestionCardResult(
  id: string,
  callId: string,
  questions: unknown[],
  answers: unknown[],
  opts: { custom?: any; isError?: boolean; error?: unknown; value?: unknown } = {},
) {
  const cwd = TEST_CWD();
  const result = opts.isError
    ? { isError: true, error: opts.error ?? { message: 'failed' } }
    : { isError: false, value: opts.value !== undefined ? opts.value : { answers } };
  toolResult({
    callId,
    name: 'ask_user_question',
    arguments: opts.custom !== undefined ? opts.custom : { questions },
    agent: agent(id, cwd),
  }, result);
}

function timedReplyMessage(
  callId: string,
  questions: unknown[],
  answers: unknown[],
  extra: { sourceOutcome?: string; callIdInPayload?: string | null } = {},
) {
  return createUserMessage({
    content: [{
      type: 'text',
      text: JSON.stringify({
        kind: 'answer_to_pending_question',
        tool: 'ask_user_question',
        callId: extra.callIdInPayload === null ? undefined : extra.callIdInPayload ?? callId,
        questions,
        answers,
      }),
    }],
    source: { kind: 'user-question-reply', callId, outcome: extra.sourceOutcome ?? 'answered' } as any,
  });
}

function historyCardEvents(
  callId: string,
  questions: unknown[],
  answers: unknown[],
  time: number,
  seqBase = 1,
) {
  return [
    {
      type: 'tool/call', seq: seqBase, time,
      data: {
        turn: 1, step: 1, callId, name: 'ask_user_question',
        arguments: JSON.stringify({ questions }),
      },
    },
    {
      type: 'tool/result', seq: seqBase + 1, time: time + 1,
      data: {
        turn: 1, step: 1,
        message: {
          id: `msg-${callId}`, role: 'tool', toolCallId: callId,
          source: { kind: 'tool', callId },
          content: [{ type: 'text', text: JSON.stringify({ answers }) }],
        },
      },
    },
  ];
}

const CLARIFY_QUESTIONS = [
  { id: 'constraints', question: 'What constraints must hold?' },
  { id: 'access', question: 'What access is available?' },
  { id: 'human_actions', question: 'What may only a person do?' },
];

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-flow-router-'));
  scopeFile = join(dir, 'scope.json');
  writeFileSync(scopeFile, JSON.stringify({ project_roots: [join(dir, 'projects')] }));
  setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_SCOPE_FILE: scopeFile, YAPA_LOCAL_STORE_PATH: join(dir, 'store'), YAPA_TASK_VERIFICATION_STRICT: 'false' }));
  setStore(createLocalStore(join(dir, 'store')));
  const ctx = {
    on: (name: string, fn: any) => {
      if (name === 'agent/pre-step') preStep = fn;
      if (name === 'tools/result') toolResult = fn;
    },
    get: (name: string) => name === 'goals' ? {
      get: () => goalState.current,
      create: (_agent: any, req: any) => {
        goalState.current = { id: 'goal-router', revision: 1, objective: req.objective, phase: 'active', activation: 'armed' };
        goalState.created.push(goalState.current);
        return goalState.current;
      },
      resume: vi.fn(() => goalState.current),
      complete: vi.fn((_agent: any, ref: any) => {
        goalState.current = { ...goalState.current, phase: 'complete', revision: ref.revision + 1 };
        goalState.completed.push(ref);
        return goalState.current;
      }),
    } : name === 'agents' ? {
      get: (id: string) => agentRegistry.get(id),
    } : undefined,
  };
  router = new FlowRouter(ctx as any, () => resolveConfig({ tasksEnabled }));
  router.register();
});

beforeEach(() => {
  classify.mockReset();
  extractBrief.mockReset();
  flowMocks.get.mockReset();
  flowMocks.get.mockImplementation(flowMocks.real!);
  getTaskMocks.get.mockReset();
  getTaskMocks.get.mockImplementation(getTaskMocks.real!);
  scopeMocks.detectCollection.mockReset();
  scopeMocks.detectCollection.mockImplementation(scopeMocks.realDetect!);
  scopeMocks.ensureSessionScope.mockReset();
  scopeMocks.ensureSessionScope.mockImplementation(scopeMocks.realEnsure!);
  tasksEnabled = true;
  goalState.current = undefined;
  goalState.created.length = 0;
  goalState.completed.length = 0;
  agentRegistry.clear();
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

describe('DSH flow router', () => {
  it('does nothing for an answer', async () => {
    classify.mockResolvedValue({ kind: 'answer' });
    await routePrompt('agent-answer', 'why does this happen?');
    expect(await listTasks({ collection: 'project-acme', includeComplete: true })).toHaveLength(0);
    expect(router.flowForSession('agent-answer')).toBeUndefined();
  });

  it('keeps a direct instructions/text request an answer instead of creating a workstream', async () => {
    classify.mockResolvedValue({ kind: 'workstream', title: 'Bogus workstream' });
    const incident = "let's put together text/instructions for a new yapa project session to follow to ensure tasks are updated appropriately. "
      + 'i want to make sure the behavior I\'ve described is not just followed for updating these specific tasks, but I want the default behavior of yapa to work this way for new tasks and session as well. '
      + 'we need to clearly define the paths and use cases for when tasks for one project are uncovered in sessions from other projects.';
    await routePrompt('agent-text-request', incident);
    expect(classify).not.toHaveBeenCalled();
    expect(router.flowForSession('agent-text-request')).toBeUndefined();
    expect(await listTasks({ collection: 'project-acme', includeComplete: true })).toHaveLength(0);
    expect(await listTasks({ collection: 'project-yapa', includeComplete: true })).toHaveLength(0);
  });

  it('does not create a task or replace the active flow for a workflow instruction', async () => {
    const cwd = join(dir, 'projects', 'rule-guard');
    mkdirSync(cwd, { recursive: true });
    classify.mockResolvedValueOnce({ kind: 'change', title: 'Fix widget', value: 'widget broken', acceptance: 'widget works', size_hint: '<= 1 day' });
    await routePrompt('agent-rule', 'please fix the widget', undefined, undefined, cwd);
    const before = await listTasks({ collection: 'project-rule-guard', includeComplete: true });
    const active = router.flowForSession('agent-rule');
    expect(active).toMatchObject({ kind: 'change', title: 'Fix widget' });
    goalState.current = { id: 'goal-rule', revision: 1, objective: 'work on yapa tasks in order of priority', phase: 'active', activation: 'armed' };
    classify.mockClear();
    classify.mockResolvedValueOnce({ kind: 'change', title: 'Flag under-specified tasks', value: 'v', acceptance: 'a', size_hint: '<= 1 day' });
    const instruction = 'if any task is not detailed enough to complete the task, then add an update saying so an mark it as needs-human then proceed to the next';
    await routePrompt('agent-rule', instruction, undefined, undefined, cwd);
    expect(classify).not.toHaveBeenCalled();
    expect(await listTasks({ collection: 'project-rule-guard', includeComplete: true })).toHaveLength(before.length);
    expect(router.flowForSession('agent-rule')).toMatchObject({ kind: 'change', id: active!.id, title: 'Fix widget' });

    await routePrompt('agent-rule-fresh', instruction, undefined, undefined, cwd);
    expect(classify).not.toHaveBeenCalled();
    expect(router.flowForSession('agent-rule-fresh')).toBeUndefined();
    expect(await listTasks({ collection: 'project-rule-guard', includeComplete: true })).toHaveLength(before.length);
  });

  it('passes an active goal to classification and still routes a real change request', async () => {
    const cwd = join(dir, 'projects', 'goal-change');
    mkdirSync(cwd, { recursive: true });
    goalState.current = { id: 'goal-stage', revision: 1, objective: 'work on yapa tasks in order of priority', phase: 'active', activation: 'armed' };
    classify.mockResolvedValueOnce({ kind: 'change', title: 'Fix widget', value: 'widget broken', acceptance: 'widget works', size_hint: '<= 1 day' });
    await routePrompt('agent-goal-change', 'please fix the widget', undefined, undefined, cwd);
    expect((classify.mock.calls.at(-1)?.[0] as any).activeGoal).toContain('work on yapa tasks in order of priority');
    expect(router.flowForSession('agent-goal-change')).toMatchObject({ kind: 'change', title: 'Fix widget' });
  });

  it('routes without an active goal when the goals context is missing or throws', async () => {
    const prompt = () => createUserMessage({
      content: [{ type: 'text', text: 'please fix the widget' }],
      source: { kind: 'user' } as any,
    });
    const routeWith = async (id: string, ctx: any) => {
      const cwd = join(dir, 'projects', id);
      mkdirSync(cwd, { recursive: true });
      classify.mockResolvedValueOnce({ kind: 'change', title: 'Fix widget', value: 'v', acceptance: 'a', size_hint: '<= 1 day' });
      const custom = new FlowRouter(ctx, () => resolveConfig({ tasksEnabled: true }));
      await (custom as any).route(agent(id, cwd), [prompt()]);
      expect((classify.mock.calls.at(-1)![0] as any).activeGoal).toBeUndefined();
      expect(custom.flowForSession(id)).toMatchObject({ kind: 'change', title: 'Fix widget' });
    };

    await routeWith('agent-goal-missing', {});
    await routeWith('agent-goal-ctx-throws', {
      get: (name: string) => {
        if (name === 'goals') throw new Error('goals context failed');
        return undefined;
      },
    });
    await routeWith('agent-goal-read-throws', {
      get: (name: string) => name === 'goals' ? { get: () => { throw new Error('goal read failed'); } } : undefined,
    });
  });

  it('reads the active goal from the reflect goals context fallback', async () => {
    const cwd = join(dir, 'projects', 'goal-reflect');
    mkdirSync(cwd, { recursive: true });
    classify.mockResolvedValueOnce({ kind: 'change', title: 'Fix reflected goal widget', value: 'v', acceptance: 'a', size_hint: '<= 1 day' });
    const custom = new FlowRouter({
      reflect: {
        get: (name: string) => name === 'goals'
          ? { get: () => ({ phase: 'active', objective: 'Reflected goal objective' }) }
          : undefined,
      },
    }, () => resolveConfig({ tasksEnabled: true }));
    const message = createUserMessage({
      content: [{ type: 'text', text: 'please fix the reflected widget' }],
      source: { kind: 'user' } as any,
    });

    await (custom as any).route(agent('agent-goal-reflect', cwd), [message]);

    expect((classify.mock.calls.at(-1)![0] as any).activeGoal).toBe('Reflected goal objective');
    expect(custom.flowForSession('agent-goal-reflect')).toMatchObject({ kind: 'change', title: 'Fix reflected goal widget' });
  });

  it('still lets a rule-shaped continuation select an existing workstream parent', async () => {
    const cwd = join(dir, 'projects', 'rule-select');
    mkdirSync(cwd, { recursive: true });
    classify.mockResolvedValueOnce({
      kind: 'workstream', title: 'Selectable flow', value: 'v', acceptance: 'a', size_hint: 'program tracker',
      non_goals: 'none', constraints: 'c', access: 'local', human_actions: 'none',
    });
    await routePrompt('agent-rule-select', 'please rework this', undefined, undefined, cwd);
    const flow = router.flowForSession('agent-rule-select');
    expect(flow).toMatchObject({ kind: 'workstream' });
    goalState.current = { id: 'goal-select', revision: 1, objective: 'work on yapa tasks in order of priority', phase: 'active', activation: 'armed' };
    classify.mockClear();
    await routePrompt('agent-rule-select', `work on tasks next task ${flow!.id}`, undefined, undefined, cwd);
    expect(classify).not.toHaveBeenCalled();
    expect(router.flowForSession('agent-rule-select')).toMatchObject({ id: flow!.id });
  });

  it('creates one change task and reuses it for the same prompt message', async () => {
    classify.mockResolvedValue({
      kind: 'change', title: 'Fix widget', value: 'widget broken', acceptance: 'widget works', size_hint: '<= 1 day',
    });
    const message = await routePrompt('agent-change', 'please fix the widget');
    await routePrompt('agent-change', 'please fix the widget', message);
    expect(classify).toHaveBeenCalledTimes(1);
    const tasks = await listTasks({ collection: 'project-acme', includeComplete: true });
    expect(tasks).toHaveLength(1);
    expect(tasks[0].metadata).toMatchObject({ flow_kind: 'change', title: 'Fix widget', status: 'pending' });
    expect(router.flowForSession('agent-change')).toMatchObject({ kind: 'change', id: tasks[0].id });
  });

  it('creates a workstream parent with required children and binds it to the session', async () => {
    classify.mockResolvedValue({
      kind: 'workstream', title: 'Simplify YAPA', value: 'too complex', acceptance: 'simpler', size_hint: 'program tracker',
      non_goals: 'none', constraints: 'follow project rules', access: 'local repo', human_actions: 'none',
    });
    await routePrompt('agent-workstream', 'please simplify YAPA');
    const tasks = await listTasks({ collection: 'project-acme', includeComplete: true });
    const parent = tasks.find(t => t.metadata.program === true);
    // The parent is the session's scope, never its claim (YAPA-FLOW-1).
    expect(parent?.metadata).toMatchObject({ flow_kind: 'workstream', status: 'pending' });
    expect(parent?.metadata.claim).toBeUndefined();
    expect(sessionParent('agent-workstream')).toBe(parent!.id);
    expect(tasks.filter(t => t.metadata.flow_kind === 'workstream' && t.metadata.flow_role)).toHaveLength(3);
    expect(router.flowForSession('agent-workstream')).toMatchObject({ kind: 'workstream', id: parent!.id });
  });

  it('routes a flow created from a prompt naming another workspace into that workspace', async () => {
    const dsh = join(dir, 'projects', 'dsh');
    mkdirSync(dsh, { recursive: true });
    await getStore().addDocument('project-yapa', 'seed-routed', 'seed', { type: 'note' });
    classify.mockResolvedValueOnce({
      kind: 'workstream', title: 'YAPA plan', value: 'v', acceptance: 'a', size_hint: 'program tracker',
      non_goals: 'none', constraints: 'follow project rules', access: 'local repo', human_actions: 'none',
    });
    await routePrompt('agent-routed-workspace', 'Work in the project-yapa workspace and port the changes', undefined, undefined, dsh);
    const flow = router.flowForSession('agent-routed-workspace');
    expect(flow).toMatchObject({ kind: 'workstream', collection: 'project-yapa' });
    const parent = await getTask(flow!.id);
    expect(parent?.collection).toBe('project-yapa');
  });

  it('routes a flow from a task reference in another workspace to that task\'s project', async () => {
    const dsh = join(dir, 'projects', 'dsh');
    mkdirSync(dsh, { recursive: true });
    const yapaTask = await createTask('Expand ownership instructions', {
      status: 'pending', value: 'v', acceptance: 'a', size_hint: 'small',
    }, 'project-yapa');
    classify.mockResolvedValueOnce({
      kind: 'change', title: 'Update ownership instructions', value: 'v', acceptance: 'a', size_hint: 'small',
    });
    await routePrompt('agent-task-ref-workspace', `Update ${yapaTask} with the ownership requirement`, undefined, undefined, dsh);
    const flow = router.flowForSession('agent-task-ref-workspace');
    expect(flow).toMatchObject({ kind: 'change', collection: 'project-yapa' });
    expect((await getTask(flow!.id))?.collection).toBe('project-yapa');
  });

  it('creates no flow and leaves a notice when the named project matches no known workspace', async () => {
    const dsh = join(dir, 'projects', 'dsh');
    mkdirSync(dsh, { recursive: true });
    classify.mockResolvedValueOnce({
      kind: 'change', title: 'Frobnicate upload', value: 'v', acceptance: 'a', size_hint: 'small',
    });
    await routePrompt('agent-unknown-workspace', 'Fix the frobnicate project uploader', undefined, undefined, dsh);
    expect(router.flowForSession('agent-unknown-workspace')).toBeUndefined();
    expect(router.takeNotice('agent-unknown-workspace')).toMatch(/matches no known workspace/i);
    expect(await listTasks({ collection: 'project-dsh', includeComplete: true })).toHaveLength(0);
  });

  it('creates the session task when the prompt declares its workspace and only background mentions another project', async () => {
    const dsh = join(dir, 'projects', 'dsh');
    mkdirSync(dsh, { recursive: true });
    classify.mockResolvedValueOnce({
      kind: 'change', title: 'Handle YAPA cross-project task ownership work', value: 'v', acceptance: 'a', size_hint: 'small',
    });
    await routePrompt(
      'agent-declared-workspace',
      'You are working in the YAPA project (workspace project-yapa) on a fresh session.\n\nBackground\nA session in another project (project-dsh) uncovered work that belongs to YAPA.',
      undefined,
      undefined,
      dsh,
    );
    const flow = router.flowForSession('agent-declared-workspace');
    expect(flow).toMatchObject({ kind: 'change', collection: 'project-yapa' });
    expect((await getTask(flow!.id))?.collection).toBe('project-yapa');
  });

  it('creates no flow and says so when the request spans two workspaces', async () => {
    const projects = join(dir, 'projects');
    const dsh = join(projects, 'dsh');
    const yapa = join(projects, 'yapa');
    mkdirSync(dsh, { recursive: true });
    mkdirSync(yapa, { recursive: true });
    await getStore().addDocument('project-dsh', 'seed-ambiguous-dsh', 'seed', { type: 'note' });
    await getStore().addDocument('project-yapa', 'seed-ambiguous-yapa', 'seed', { type: 'note' });
    classify.mockResolvedValueOnce({
      kind: 'change', title: 'Cross-workspace change', value: 'v', acceptance: 'a', size_hint: 'small',
    });
    await routePrompt(
      'agent-ambiguous-workspace',
      `Touch ${join(dsh, 'a.ts')} and ${join(yapa, 'b.ts')}`,
      undefined,
      undefined,
      dsh,
    );
    expect(router.flowForSession('agent-ambiguous-workspace')).toBeUndefined();
    expect(router.takeNotice('agent-ambiguous-workspace')).toMatch(/more than one workspace/i);
  });

  it('fails open when classification fails', async () => {
    classify.mockRejectedValue(new Error('no aux route'));
    const before = (await listTasks({ collection: 'project-acme', includeComplete: true })).length;
    const message = await routePrompt('agent-fail', 'please do something big');
    expect(message).toBeTruthy();
    expect((await listTasks({ collection: 'project-acme', includeComplete: true })).length).toBe(before);
    expect(router.flowForSession('agent-fail')).toBeUndefined();
    expect(router.takeNotice('agent-fail')).toMatch(/failed/);
    expect(router.takeNotice('agent-fail')).toBeUndefined();
  });

  it('does nothing when tasks are disabled', async () => {
    tasksEnabled = false;
    classify.mockResolvedValue({ kind: 'workstream', title: 'Should not run' });
    await routePrompt('agent-off', 'please simplify everything');
    expect(classify).not.toHaveBeenCalled();
    expect(router.flowForSession('agent-off')).toBeUndefined();
  });

  it('restores the durable active flow after a restart and gives it to classification', async () => {
    classify.mockResolvedValueOnce({
      kind: 'workstream', title: 'Restarted flow', value: 'v', acceptance: 'a', size_hint: 'program tracker',
      non_goals: 'none', constraints: 'follow project rules', access: 'local repo', human_actions: 'none',
    });
    await routePrompt('agent-restart', 'please rework this project');
    const first = router.flowForSession('agent-restart');
    expect(first).toMatchObject({ kind: 'workstream' });

    let listener: any;
    const ctx = { on: (name: string, fn: any) => { if (name === 'agent/pre-step') listener = fn; } };
    const fresh = new FlowRouter(ctx as any, () => resolveConfig({ tasksEnabled: true }));
    fresh.register();
    classify.mockResolvedValueOnce({ kind: 'answer' });
    const prompt = createUserMessage({ content: [{ type: 'text', text: 'continue please' }], source: { kind: 'user' } as any });
    await listener(
      { agent: agent('agent-restart', join(dir, 'projects', 'acme')), messages: [prompt] },
      async () => ({ kind: 'enter', messages: [prompt] }),
    );
    expect(fresh.flowForSession('agent-restart')).toMatchObject({ kind: 'workstream', id: first!.id });
    const call = classify.mock.calls.at(-1)?.[0] as any;
    expect(call.activeFlow).toContain(first!.id);
  });

  it('restores a tag-only program workstream after a restart', async () => {
    classify.mockResolvedValueOnce({
      kind: 'workstream', title: 'Legacy restart', value: 'v', acceptance: 'a', size_hint: 'program tracker',
      non_goals: 'none', constraints: 'follow project rules', access: 'local repo', human_actions: 'none',
    });
    await routePrompt('agent-legacy-restart', 'please rework this project');
    const first = router.flowForSession('agent-legacy-restart');
    expect(first).toMatchObject({ kind: 'workstream' });
    await updateTask(first!.id, { program: false, flow_kind: undefined });
    expect((await getTask(first!.id))?.metadata.program).toBe(false);
    expect((await getTask(first!.id))?.metadata.flow_kind).toBeUndefined();

    let listener: any;
    const ctx = { on: (name: string, fn: any) => { if (name === 'agent/pre-step') listener = fn; } };
    const fresh = new FlowRouter(ctx as any, () => resolveConfig({ tasksEnabled: true }));
    fresh.register();
    classify.mockResolvedValueOnce({ kind: 'answer' });
    const prompt = createUserMessage({ content: [{ type: 'text', text: 'continue please' }], source: { kind: 'user' } as any });
    await listener(
      { agent: agent('agent-legacy-restart', TEST_CWD()), messages: [prompt] },
      async () => ({ kind: 'enter', messages: [prompt] }),
    );
    expect(fresh.flowForSession('agent-legacy-restart')).toMatchObject({ kind: 'workstream', id: first!.id });
  });

  it('hydrates the active flow on a step with no direct human prompt (goal round/restart)', async () => {
    classify.mockResolvedValueOnce({
      kind: 'workstream', title: 'Goal flow', value: 'v', acceptance: 'a', size_hint: 'program tracker',
      non_goals: 'none', constraints: 'follow project rules', access: 'local repo', human_actions: 'none',
    });
    await routePrompt('agent-goal', 'please build a workstream');
    const first = router.flowForSession('agent-goal');
    expect(first).toMatchObject({ kind: 'workstream' });
    classify.mockClear();

    let listener: any;
    const ctx = { on: (name: string, fn: any) => { if (name === 'agent/pre-step') listener = fn; } };
    const fresh = new FlowRouter(ctx as any, () => resolveConfig({ tasksEnabled: true }));
    fresh.register();
    const goalMessage = createUserMessage({
      content: [{ type: 'text', text: 'goal round' }],
      source: { kind: 'goal' } as any,
    });
    await listener(
      { agent: agent('agent-goal', join(dir, 'projects', 'acme')), messages: [goalMessage] },
      async () => ({ kind: 'enter', messages: [goalMessage] }),
    );
    expect(fresh.flowForSession('agent-goal')).toMatchObject({ kind: 'workstream', id: first!.id });
    expect(classify).not.toHaveBeenCalled();
  });

  it('hydrates a seeded open workstream under the session flow_key after a restart', async () => {
    const seeded = await ensureWorkstreamFlow({
      collection: 'project-acme',
      title: 'Seeded restart flow',
      key: 'dsh:agent-seeded:message-x',
      brief: {
        outcome: 'v', acceptance: 'a', non_goals: 'none',
        constraints: 'none', access: 'local repo', human_actions: 'none',
      },
    });
    expect((await getTask(seeded.parentId))?.metadata).toMatchObject({
      program: true, flow_kind: 'workstream', flow_key: 'dsh:agent-seeded:message-x',
    });

    // Simulated restart: a fresh router starts with an empty active map and
    // restores the flow from the durable dsh:<session>: flow key.
    let listener: any;
    const ctx = { on: (name: string, fn: any) => { if (name === 'agent/pre-step') listener = fn; } };
    const fresh = new FlowRouter(ctx as any, () => resolveConfig({ tasksEnabled: true }));
    fresh.register();
    expect(fresh.flowForSession('agent-seeded')).toBeUndefined();

    const goalMessage = createUserMessage({
      content: [{ type: 'text', text: 'goal round' }],
      source: { kind: 'goal' } as any,
    });
    const next = vi.fn(async () => ({ kind: 'enter', messages: [goalMessage] }));
    const result = await listener(
      { agent: agent('agent-seeded', TEST_CWD()), messages: [goalMessage] },
      next,
    );
    expect(result).toEqual({ kind: 'enter', messages: [goalMessage] });
    expect(next).toHaveBeenCalledTimes(1);
    expect(classify).not.toHaveBeenCalled();
    expect(fresh.flowForSession('agent-seeded')).toMatchObject({
      kind: 'workstream', id: seeded.parentId, title: 'Seeded restart flow',
    });
  });

  it('proceeds with the step when scope detection throws during hydration', async () => {
    scopeMocks.detectCollection.mockRejectedValue(new Error('scope detection failed'));
    const prompt = createUserMessage({ content: [{ type: 'text', text: 'please fix the widget' }], source: { kind: 'user' } as any });
    const next = vi.fn(async () => ({ kind: 'enter', messages: [prompt] }));

    const result = await preStep(
      { agent: agent('agent-scope-throws', TEST_CWD()), messages: [prompt] },
      next,
    );

    expect(result).toEqual({ kind: 'enter', messages: [prompt] });
    expect(next).toHaveBeenCalledTimes(1);
    expect(classify).not.toHaveBeenCalled();
    expect(scopeMocks.detectCollection).toHaveBeenCalledTimes(2);
    expect(router.flowForSession('agent-scope-throws')).toBeUndefined();
    expect(router.takeNotice('agent-scope-throws')).toMatch(/failed/);
  });

  it('still classifies the prompt when scope detection throws once during hydration', async () => {
    scopeMocks.detectCollection
      .mockRejectedValueOnce(new Error('scope detection failed'))
      .mockImplementation(scopeMocks.realDetect!);
    classify.mockResolvedValueOnce({ kind: 'answer' });
    const prompt = createUserMessage({ content: [{ type: 'text', text: 'why does this happen?' }], source: { kind: 'user' } as any });
    const next = vi.fn(async () => ({ kind: 'enter', messages: [prompt] }));

    await preStep({ agent: agent('agent-scope-once', TEST_CWD()), messages: [prompt] }, next);

    expect(classify).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledTimes(1);
    expect(scopeMocks.detectCollection).toHaveBeenCalledTimes(2);
    expect(router.takeNotice('agent-scope-once')).toBeUndefined();

    // Hydration was not marked complete after the throw, so the next step retries it.
    await preStep({ agent: agent('agent-scope-once', TEST_CWD()), messages: [prompt] }, next);
    expect(scopeMocks.detectCollection).toHaveBeenCalledTimes(3);
    expect(next).toHaveBeenCalledTimes(2);
  });

  it('retries hydration after a transient detectCollection failure and resolves the seeded flow', async () => {
    const seeded = await ensureWorkstreamFlow({
      collection: 'project-acme',
      title: 'Retried hydration flow',
      key: 'dsh:agent-hydrate-retry:message-x',
      brief: {
        outcome: 'v', acceptance: 'a', non_goals: 'none',
        constraints: 'none', access: 'local repo', human_actions: 'none',
      },
    });
    goalState.current = {
      id: 'goal-hydrate', revision: 1, objective: 'work on yapa tasks in order of priority', phase: 'active', activation: 'armed',
    };
    const instruction = createUserMessage({
      content: [{ type: 'text', text: 'work on yapa tasks in order of priority' }],
      source: { kind: 'user' } as any,
    });
    const next = vi.fn(async () => ({ kind: 'enter', messages: [instruction] }));
    scopeMocks.detectCollection
      .mockRejectedValueOnce(new Error('scope detection failed'))
      .mockImplementation(scopeMocks.realDetect!);

    await preStep({ agent: agent('agent-hydrate-retry', TEST_CWD()), messages: [instruction] }, next);
    expect(router.flowForSession('agent-hydrate-retry')).toBeUndefined();
    expect(scopeMocks.detectCollection).toHaveBeenCalledTimes(1);

    await preStep({ agent: agent('agent-hydrate-retry', TEST_CWD()), messages: [instruction] }, next);
    expect(scopeMocks.detectCollection).toHaveBeenCalledTimes(2);
    expect(router.flowForSession('agent-hydrate-retry')).toMatchObject({
      kind: 'workstream', id: seeded.parentId, title: 'Retried hydration flow',
    });
    expect(next).toHaveBeenCalledTimes(2);
  });

  it('collectionFor returns the detected collection even when session scope setup throws', async () => {
    scopeMocks.ensureSessionScope.mockRejectedValue(new Error('scope setup failed'));
    await expect((router as any).collectionFor(agent('agent-collection', TEST_CWD()))).resolves.toBe('project-acme');
    expect(scopeMocks.ensureSessionScope).toHaveBeenCalledWith(TEST_CWD());
    expect(scopeMocks.detectCollection).toHaveBeenCalledWith(TEST_CWD());
  });

  it('clears a completed workstream from the active flow before the next context injection', async () => {
    classify.mockResolvedValueOnce({
      kind: 'workstream', title: 'Completed flow', value: 'v', acceptance: 'a', size_hint: 'program tracker',
      non_goals: 'none', constraints: 'follow project rules', access: 'local repo', human_actions: 'none',
    });
    await routePrompt('agent-completed', 'please rework this project');
    const flow = router.flowForSession('agent-completed');
    expect(flow).toMatchObject({ kind: 'workstream' });
    const view = await flowMocks.real!(flow!.id);
    for (const id of Object.values(view.final)) await updateTask(id!, { status: 'complete' });
    await updateTask(flow!.id, { status: 'complete' });

    await preStep(
      { agent: agent('agent-completed', TEST_CWD()), messages: [] },
      async () => ({ kind: 'enter', messages: [] }),
    );
    expect(router.flowForSession('agent-completed')).toBeUndefined();
  });

  it('does not pass a completed flow to classification as an active flow on the next prompt', async () => {
    classify.mockResolvedValueOnce({
      kind: 'workstream', title: 'Completed prompt flow', value: 'v', acceptance: 'a', size_hint: 'program tracker',
      non_goals: 'none', constraints: 'follow project rules', access: 'local repo', human_actions: 'none',
    });
    await routePrompt('agent-completed-prompt', 'please rework this project');
    const flow = router.flowForSession('agent-completed-prompt');
    const view = await flowMocks.real!(flow!.id);
    for (const id of Object.values(view.final)) await updateTask(id!, { status: 'complete' });
    await updateTask(flow!.id, { status: 'complete' });

    classify.mockClear();
    classify.mockResolvedValueOnce({ kind: 'answer' });
    await routePrompt('agent-completed-prompt', 'what should I do next?');
    expect(router.flowForSession('agent-completed-prompt')).toBeUndefined();
    const call = classify.mock.calls.at(-1)?.[0] as any;
    expect(call.activeFlow).toBeUndefined();
  });

  it('starts an incomplete workstream in clarify, then extracts brief answers instead of classifying a new flow', async () => {
    classify.mockResolvedValueOnce({
      kind: 'workstream', title: 'Clarify me', value: 'v', acceptance: 'a', size_hint: 'program tracker', non_goals: 'none',
    });
    await routePrompt('agent-clarify', 'please rework this project');
    const flow = router.flowForSession('agent-clarify');
    expect(flow).toMatchObject({ kind: 'workstream' });
    const parentBefore = (await listTasks({ collection: 'project-acme', includeComplete: true }))
      .find(t => t.id === flow!.id);
    expect(parentBefore?.metadata.flow_phase).toBe('clarify');
    expect(goalState.created).toHaveLength(0);

    classify.mockClear();
    extractBrief.mockResolvedValueOnce({ constraints: 'no new deps', access: 'local repo', human_actions: 'no deploys' });
    await routePrompt('agent-clarify', 'constraints: no new deps; access local repo; no deploys');
    expect(classify).not.toHaveBeenCalled();
    expect(extractBrief).toHaveBeenCalledTimes(1);
    const parentAfter = (await listTasks({ collection: 'project-acme', includeComplete: true }))
      .find(t => t.id === flow!.id);
    expect(parentAfter?.metadata.flow_phase).toBe('plan');
    expect(parentAfter?.metadata.flow_brief).toMatchObject({ constraints: 'no new deps', access: 'local repo' });
    expect(goalState.created).toHaveLength(1);
    expect(goalState.created[0].objective).toContain(flow!.id);
    expect((await getTask(flow!.id))?.metadata).toMatchObject({ status: 'pending' });
    expect(sessionParent('agent-clarify')).toBe(flow!.id);
  });

  it('selecting an existing flow parent with a continuation cue activates it and arms its goal without classification', async () => {
    classify.mockResolvedValueOnce({
      kind: 'workstream', title: 'Selected flow', value: 'v', acceptance: 'a', size_hint: 'program tracker',
      non_goals: 'none', constraints: 'follow project rules', access: 'local repo', human_actions: 'none',
    });
    await routePrompt('agent-select', 'please rework this');
    const flow = router.flowForSession('agent-select');
    expect(flow).toMatchObject({ kind: 'workstream' });
    expect(goalState.created).toHaveLength(1);

    goalState.current = undefined;
    goalState.created.length = 0;
    classify.mockClear();
    await routePrompt('agent-select', `work on ${flow!.id}`);
    expect(classify).not.toHaveBeenCalled();
    expect(router.flowForSession('agent-select')).toMatchObject({ id: flow!.id });
    expect(goalState.created).toHaveLength(1);
    expect(goalState.created[0].objective).toContain(flow!.id);
  });

  it('activates a parent created outside routing and arms its goal only while it has non-human work', async () => {
    const sid = 'agent-adopt-parent';
    agentRegistry.set(sid, agent(sid, TEST_CWD()));
    const parentId = await createTask('Hand-created plan parent', {
      status: 'pending', program: true, value: 'v', acceptance: 'a', size_hint: 'small',
    }, 'project-acme');
    const childId = await createTask('Plan child', {
      status: 'pending', value: 'v', acceptance: 'a', size_hint: 'small',
    }, 'project-acme');
    await addDependency(parentId, childId);
    expect(await router.activateParent(sid, parentId)).toBe(true);
    expect(router.flowForSession(sid)).toMatchObject({ kind: 'workstream', id: parentId });
    expect(sessionParent(sid)).toBe(parentId);
    expect(goalState.created).toHaveLength(1);
    expect(goalState.created[0].objective).toContain(parentId);

    goalState.current = undefined;
    goalState.created.length = 0;
    const humanSid = 'agent-adopt-human-parent';
    agentRegistry.set(humanSid, agent(humanSid, TEST_CWD()));
    const humanParent = await createTask('Human-only plan parent', {
      status: 'pending', program: true, value: 'v', acceptance: 'a', size_hint: 'small',
    }, 'project-acme');
    const humanChild = await createTask('Human restart', {
      status: 'pending', value: 'v', acceptance: 'a', size_hint: 'small', tags: ['needs-human'],
    }, 'project-acme');
    await addDependency(humanParent, humanChild);
    expect(await router.activateParent(humanSid, humanParent)).toBe(true);
    expect(sessionParent(humanSid)).toBe(humanParent);
    expect(goalState.created).toHaveLength(0);

    const proposed = await createTask('Proposed plan parent', {
      status: 'proposed', program: true, value: 'v', acceptance: 'a', size_hint: 'small',
    }, 'project-acme');
    agentRegistry.set('agent-proposed-parent', agent('agent-proposed-parent', TEST_CWD()));
    expect(await router.activateParent('agent-proposed-parent', proposed)).toBe(false);
  });

  it('lets several sessions select the same parent, and ends a linked goal once the last child closes', async () => {
    classify.mockResolvedValueOnce({
      kind: 'workstream', title: 'Shared flow', value: 'v', acceptance: 'a', size_hint: 'program tracker',
      non_goals: 'none', constraints: 'follow project rules', access: 'local repo', human_actions: 'none',
    });
    await routePrompt('agent-share-a', 'please rework the shared thing');
    const flow = router.flowForSession('agent-share-a')!;
    expect(sessionParent('agent-share-a')).toBe(flow.id);

    // A second session selects the same parent: not exclusive, nothing claimed.
    goalState.current = undefined;
    classify.mockClear();
    await routePrompt('agent-share-b', `work on ${flow.id}`);
    expect(classify).not.toHaveBeenCalled();
    expect(router.flowForSession('agent-share-b')).toMatchObject({ id: flow.id });
    expect(sessionParent('agent-share-b')).toBe(flow.id);
    expect(router.takeNotice('agent-share-b')).toMatch(new RegExp(`Selected parent ${flow.id} as this session's scope.*must cover all of its acceptance`));
    expect((await getTask(flow.id))?.metadata.status).toBe('pending');

    // Both sessions close children; the session closing the last one completes the parent.
    const flowKey = (await getTask(flow.id))!.metadata.flow_key;
    const children = (await listTasks({ collection: 'project-acme', includeComplete: true }))
      .filter(t => t.metadata.flow_key === flowKey && t.metadata.flow_role);
    const order = ['documentation', 'tests', 'verification'];
    children.sort((a, b) => order.indexOf(a.metadata.flow_role) - order.indexOf(b.metadata.flow_role));
    expect(children).toHaveLength(3);
    for (const [i, child] of children.entries()) {
      const session = i === 0 ? 'agent-share-a' : 'agent-share-b';
      await updateTask(child.id, { status: 'verifying', evidence: `checked ${child.id}` }, { session });
      await completeTask(child.id, undefined, { session }, {}, { evidence: `checked ${child.id}` });
    }
    expect((await getTask(flow.id))?.metadata).toMatchObject({ status: 'complete', resolution: 'done' });

    // On the next step the session's linked goal ends and its scope is released.
    classify.mockResolvedValue({ kind: 'answer' });
    await routePrompt('agent-share-b', 'how did that go?');
    expect(goalState.completed).toHaveLength(1);
    expect(goalState.current.phase).toBe('complete');
    expect(sessionParent('agent-share-b')).toBeUndefined();
    expect(router.flowForSession('agent-share-b')).toBeUndefined();
  });

  it('adopts a parent selected from the task card on the next step and arms its goal (vuldin-872)', async () => {
    const { setSessionParent } = await import('./parent-scope.js');
    const flow = await ensureWorkstreamFlow({
      brief: { outcome: 'v', acceptance: 'a', non_goals: 'none', constraints: 'c', access: 'local', human_actions: 'none' },
      collection: 'project-acme', title: 'Card-selected flow', key: 'card-selected',
    });
    setSessionParent('agent-card-select', flow.parentId, 'project-acme');
    classify.mockResolvedValue({ kind: 'answer' });
    await routePrompt('agent-card-select', 'The user approved starting YAPA task "Card-selected flow".');
    expect(router.flowForSession('agent-card-select')).toMatchObject({ kind: 'workstream', id: flow.parentId });
    expect(goalState.created.at(-1)?.objective).toContain(flow.parentId);
    expect((await getTask(flow.parentId))?.metadata.status).toBe('pending');
  });

  it('does not hijack an unrelated new request that merely mentions an active flow parent', async () => {
    classify.mockResolvedValueOnce({
      kind: 'workstream', title: 'Mentioned flow', value: 'v', acceptance: 'a', size_hint: 'program tracker',
      non_goals: 'none', constraints: 'follow project rules', access: 'local repo', human_actions: 'none',
    });
    await routePrompt('agent-mention', 'please rework this');
    const flow = router.flowForSession('agent-mention');
    classify.mockClear();
    classify.mockResolvedValueOnce({
      kind: 'change', title: 'Fix settings leak', value: 'v', acceptance: 'a', size_hint: '<= 1 day',
    });
    await routePrompt('agent-mention', `continue with ${flow!.id} but also fix the settings route leak`);
    expect(classify).toHaveBeenCalledTimes(1);
    expect(router.flowForSession('agent-mention')).toMatchObject({ kind: 'change' });
  });

  it('does not spawn a second workstream parent when a continuation is classified as a workstream', async () => {
    classify.mockResolvedValueOnce({
      kind: 'workstream', title: 'Canonical flow', value: 'v', acceptance: 'a', size_hint: 'program tracker',
      non_goals: 'none', constraints: 'follow project rules', access: 'local repo', human_actions: 'none',
    });
    await routePrompt('agent-canonical', 'please rework this');
    const flow = router.flowForSession('agent-canonical');
    const before = (await listTasks({ collection: 'project-acme', includeComplete: true }))
      .filter(t => t.metadata.program === true && t.metadata.flow_kind === 'workstream').length;
    classify.mockResolvedValueOnce({
      kind: 'workstream', title: 'Another parent', value: 'v', acceptance: 'a', size_hint: 'program tracker',
      non_goals: 'none', constraints: 'follow project rules', access: 'local repo', human_actions: 'none',
    });
    await routePrompt('agent-canonical', 'continue');
    const after = (await listTasks({ collection: 'project-acme', includeComplete: true }))
      .filter(t => t.metadata.program === true && t.metadata.flow_kind === 'workstream').length;
    expect(after).toBe(before);
    expect(router.flowForSession('agent-canonical')).toMatchObject({ id: flow!.id });
  });

  it('classifies an unrelated new request when a clarify turn yields no brief answers', async () => {
    classify.mockResolvedValueOnce({
      kind: 'workstream', title: 'Old clarify', value: 'v', acceptance: 'a', size_hint: 'program tracker', non_goals: 'none',
    });
    await routePrompt('agent-offtopic', 'please rework this project');
    classify.mockClear();
    extractBrief.mockResolvedValueOnce({});
    classify.mockResolvedValueOnce({
      kind: 'change', title: 'Fix flaky test', value: 'v', acceptance: 'a', size_hint: '<= 1 day',
    });
    await routePrompt('agent-offtopic', 'actually fix the flaky test instead');
    expect(extractBrief).toHaveBeenCalled();
    expect(classify).toHaveBeenCalledTimes(1);
    const tasks = await listTasks({ collection: 'project-acme', includeComplete: true });
    expect(tasks.some(t => t.title === 'Fix flaky test' && t.metadata.flow_kind === 'change')).toBe(true);
    expect(router.flowForSession('agent-offtopic')).toMatchObject({ kind: 'change' });
  });

  it('consumes a question-card answer for the active clarify flow without classifying it', async () => {
    classify.mockResolvedValueOnce({
      kind: 'workstream', title: 'Card clarify', value: 'v', acceptance: 'a', size_hint: 'program tracker', non_goals: 'none',
    });
    await routePrompt('agent-card', 'please rework this project');
    const flow = router.flowForSession('agent-card');
    expect(flow).toMatchObject({ kind: 'workstream' });
    const tasksBefore = await listTasks({ collection: 'project-acme', includeComplete: true });
    expect(goalState.created).toHaveLength(0);

    classify.mockClear();
    extractBrief.mockClear();
    extractBrief.mockResolvedValueOnce({ constraints: 'no new deps', access: 'local repo only', human_actions: 'Deploy' });
    fireQuestionCardResult('agent-card', 'card-1', [
      { id: 'constraints', header: 'Constraints', question: 'What constraints must hold?', options: [{ label: 'No new deps' }] },
      { id: 'access', question: 'What access is available?', options: [{ label: 'Local repo' }] },
      { id: 'human_actions', question: 'What may only a person do?', options: [{ label: 'Deploy' }] },
    ], [
      { id: 'constraints', selected: ['No new deps'] },
      { id: 'access', selected: [], custom: 'Local repo only' },
      { id: 'human_actions', selected: ['Deploy'] },
    ]);
    await router.whenIdle();

    expect(extractBrief).toHaveBeenCalledTimes(1);
    const prompt = (extractBrief.mock.calls[0][0] as any).prompt as string;
    expect(prompt).toContain('What constraints must hold?');
    expect(prompt).toContain('No new deps');
    expect(prompt).toContain('Local repo only');
    expect(classify).not.toHaveBeenCalled();
    expect(router.flowForSession('agent-card')).toMatchObject({ kind: 'workstream', id: flow!.id });
    const parent = (await getTask(flow!.id))!.metadata;
    expect(parent.flow_phase).toBe('plan');
    expect(parent.flow_brief).toMatchObject({ constraints: 'no new deps', access: 'local repo only', human_actions: 'Deploy' });
    expect(parent).toMatchObject({ status: 'pending' });
    expect(parent.claim).toBeUndefined();
    expect(sessionParent('agent-card')).toBe(flow!.id);
    expect(goalState.created).toHaveLength(1);
    expect(goalState.created[0].objective).toContain(flow!.id);
    const tasksAfter = await listTasks({ collection: 'project-acme', includeComplete: true });
    expect(tasksAfter.map(t => t.id).sort()).toEqual(tasksBefore.map(t => t.id).sort());
  });

  it('applies a partial question-card answer and the rest from a later card', async () => {
    classify.mockResolvedValueOnce({
      kind: 'workstream', title: 'Partial clarify', value: 'v', acceptance: 'a', size_hint: 'program tracker', non_goals: 'none',
    });
    await routePrompt('agent-partial', 'please rework this project');
    const flow = router.flowForSession('agent-partial');
    classify.mockClear();
    extractBrief.mockClear();

    extractBrief.mockResolvedValueOnce({ constraints: 'no new deps' });
    fireQuestionCardResult('agent-partial', 'card-a', [
      { id: 'constraints', question: 'What constraints must hold?' },
    ], [{ id: 'constraints', selected: ['No new deps'] }]);
    await router.whenIdle();
    expect((await getTask(flow!.id))!.metadata.flow_phase).toBe('clarify');
    expect(goalState.created).toHaveLength(0);

    extractBrief.mockResolvedValueOnce({ access: 'local repo', human_actions: 'No deploys' });
    const [accessQuestion, humanQuestion] = briefQuestionsFor(['access', 'human_actions'], {
      parentId: flow!.id,
      title: flow!.title,
      brief: { outcome: 'v', acceptance: 'a', non_goals: 'none', constraints: 'no new deps' },
    });
    expect(accessQuestion.question).toContain('Part of generating the parent task');
    fireQuestionCardResult('agent-partial', 'card-b', [
      { id: 'q-access', question: accessQuestion.question },
      { id: 'q-human', question: humanQuestion.question },
    ], [
      { id: 'q-access', selected: ['Local repo'] },
      { id: 'q-human', custom: 'No deploys' },
    ]);
    await router.whenIdle();

    expect(extractBrief).toHaveBeenCalledTimes(2);
    expect((extractBrief.mock.calls[1][0] as any).prompt).toContain('Part of generating the parent task');
    const parent = (await getTask(flow!.id))!.metadata;
    expect(parent.flow_phase).toBe('plan');
    expect(parent.flow_brief).toMatchObject({ constraints: 'no new deps', access: 'local repo', human_actions: 'No deploys' });
    expect(goalState.created).toHaveLength(1);
    // Re-delivery of an already-consumed card does not re-extract or duplicate anything.
    const tasksBefore = await listTasks({ collection: 'project-acme', includeComplete: true });
    fireQuestionCardResult('agent-partial', 'card-b', [
      { id: 'access', question: 'What access is available?' },
    ], [{ id: 'access', selected: ['Local repo'] }]);
    await router.whenIdle();
    expect(extractBrief).toHaveBeenCalledTimes(2);
    expect((await listTasks({ collection: 'project-acme', includeComplete: true })).map(t => t.id).sort())
      .toEqual(tasksBefore.map(t => t.id).sort());
  });

  it('recovers an already-given question-card answer from session history on the next pre-step', async () => {
    classify.mockResolvedValueOnce({
      kind: 'workstream', title: 'History clarify', value: 'v', acceptance: 'a', size_hint: 'program tracker', non_goals: 'none',
    });
    await routePrompt('agent-history', 'please rework this project');
    const flow = router.flowForSession('agent-history');
    classify.mockClear();
    extractBrief.mockClear();

    const time = Date.now();
    const events = [
      {
        type: 'tool/call', seq: 1, time,
        data: {
          turn: 1, step: 1, callId: 'hist-1', name: 'ask_user_question',
          arguments: JSON.stringify({
            questions: [
              { id: 'constraints', question: 'What constraints must hold?' },
              { id: 'access', question: 'What access is available?' },
              { id: 'human_actions', question: 'What may only a person do?' },
            ],
          }),
        },
      },
      {
        type: 'tool/result', seq: 2, time: time + 1,
        data: {
          turn: 1, step: 1,
          message: {
            id: 'm-1', role: 'tool', toolCallId: 'hist-1',
            source: { kind: 'tool', callId: 'hist-1' },
            content: [{
              type: 'text',
              text: JSON.stringify({
                answers: [
                  { id: 'constraints', selected: [], custom: 'No new deps' },
                  { id: 'access', selected: ['Local repo'] },
                  { id: 'human_actions', selected: ['No deploys'] },
                ],
              }),
            }],
          },
        },
      },
    ];
    const session = { id: 'agent-history', header: { cwd: TEST_CWD() }, readEvents: vi.fn(async () => events) };
    extractBrief.mockResolvedValueOnce({ constraints: 'No new deps', access: 'Local repo', human_actions: 'No deploys' });
    await preStep(
      { agent: agent('agent-history', TEST_CWD(), session), messages: [] },
      async () => ({ kind: 'enter', messages: [] }),
    );

    expect(extractBrief).toHaveBeenCalledTimes(1);
    const prompt = (extractBrief.mock.calls[0][0] as any).prompt as string;
    expect(prompt).toContain('What constraints must hold?');
    expect(prompt).toContain('No new deps');
    expect(classify).not.toHaveBeenCalled();
    const parent = (await getTask(flow!.id))!.metadata;
    expect(parent.flow_phase).toBe('plan');
    expect(parent.flow_brief).toMatchObject({ constraints: 'No new deps', access: 'Local repo', human_actions: 'No deploys' });
    expect(goalState.created).toHaveLength(1);

    // The recovered result is consumed once; another pre-step does not re-extract it.
    await preStep(
      { agent: agent('agent-history', TEST_CWD(), session), messages: [] },
      async () => ({ kind: 'enter', messages: [] }),
    );
    expect(extractBrief).toHaveBeenCalledTimes(1);
    expect(session.readEvents).toHaveBeenCalled();
  });

  it('ignores malformed, failed, unrelated, and non-active question-card results', async () => {
    classify.mockResolvedValueOnce({
      kind: 'workstream', title: 'Ignored cards', value: 'v', acceptance: 'a', size_hint: 'program tracker', non_goals: 'none',
    });
    await routePrompt('agent-ignored', 'please rework this project');
    const flow = router.flowForSession('agent-ignored');
    const tasksBefore = await listTasks({ collection: 'project-acme', includeComplete: true });
    classify.mockClear();
    extractBrief.mockClear();

    // A malformed payload and an empty answer batch are ignored. A skipped
    // answer fills only its own field with a safe default and leaves the
    // other missing fields open, so the flow stays in clarify.
    fireQuestionCardResult('agent-ignored', 'bad-json', [{ id: 'constraints', question: 'q' }], [], { value: 'not json' });
    fireQuestionCardResult('agent-ignored', 'empty', [{ id: 'constraints', question: 'q' }], []);
    fireQuestionCardResult('agent-ignored', 'skipped', [{ id: 'constraints', question: 'q' }], [{ id: 'constraints', selected: [] }]);
    fireQuestionCardResult('agent-ignored', 'failed', [{ id: 'constraints', question: 'q' }], [{ id: 'constraints', selected: ['x'] }], { isError: true });
    await router.whenIdle();
    expect(extractBrief).not.toHaveBeenCalled();

    // An unrelated card (not a brief-field card) is ignored without extraction,
    // does not advance the flow, and is never classified.
    fireQuestionCardResult('agent-ignored', 'unrelated', [
      { id: 'cleanup', header: 'Confirm', question: 'Proceed with the destructive cleanup?' },
    ], [{ id: 'cleanup', selected: ['Yes, delete them'] }]);
    await router.whenIdle();
    expect(extractBrief).not.toHaveBeenCalled();
    expect(classify).not.toHaveBeenCalled();
    expect((await getTask(flow!.id))!.metadata.flow_phase).toBe('clarify');
    expect(goalState.created).toHaveLength(0);

    // A result for a session with no active flow is ignored and never classified.
    extractBrief.mockClear();
    fireQuestionCardResult('agent-no-flow', 'stray', [{ id: 'constraints', question: 'q' }], [{ id: 'constraints', selected: ['x'] }]);
    await router.whenIdle();
    expect(extractBrief).not.toHaveBeenCalled();
    expect(classify).not.toHaveBeenCalled();

    expect((await listTasks({ collection: 'project-acme', includeComplete: true })).map(t => t.id).sort())
      .toEqual(tasksBefore.map(t => t.id).sort());
  });

  it('completes the brief with safe defaults when the user skips the clarification card', async () => {
    classify.mockResolvedValueOnce({
      kind: 'workstream', title: 'Skipped card', value: 'v', acceptance: 'a', size_hint: 'program tracker', non_goals: 'none',
    });
    await routePrompt('agent-skip-card', 'please rework this project');
    const flow = router.flowForSession('agent-skip-card');
    expect(flow).toMatchObject({ kind: 'workstream' });
    const classifyCalls = classify.mock.calls.length;
    extractBrief.mockClear();

    fireQuestionCardResult('agent-skip-card', 'skip-all', CLARIFY_QUESTIONS, [
      { id: 'constraints', selected: [] },
      { id: 'access', selected: [] },
      { id: 'human_actions', selected: [] },
    ]);
    await router.whenIdle();

    expect(extractBrief).not.toHaveBeenCalled();
    expect(classify).toHaveBeenCalledTimes(classifyCalls);
    const parent = (await getTask(flow!.id))!.metadata;
    expect(parent.flow_phase).toBe('plan');
    expect(parent.flow_brief).toMatchObject({
      constraints: expect.stringContaining('question skipped'),
      access: expect.stringContaining('question skipped'),
      human_actions: expect.stringContaining('question skipped'),
    });
    expect(goalState.created).toHaveLength(1);
    expect(goalState.created[0].objective).toContain(flow!.id);
    expect(sessionParent('agent-skip-card')).toBe(flow!.id);
  });

  it('skips a newer unrelated card in history and still consumes an older clarify card', async () => {
    classify.mockResolvedValueOnce({
      kind: 'workstream', title: 'Mixed history', value: 'v', acceptance: 'a', size_hint: 'program tracker', non_goals: 'none',
    });
    await routePrompt('agent-mixed-history', 'please rework this project');
    const flow = router.flowForSession('agent-mixed-history');
    classify.mockClear();
    extractBrief.mockClear();

    const time = Date.now();
    const events = [
      ...historyCardEvents('clarify-old', CLARIFY_QUESTIONS, [
        { id: 'constraints', selected: ['No new deps'] },
        { id: 'access', selected: ['Local repo'] },
        { id: 'human_actions', selected: ['No deploys'] },
      ], time, 1),
      ...historyCardEvents('cleanup-new', [
        { id: 'cleanup', header: 'Confirm', question: 'Proceed with the destructive cleanup?' },
      ], [{ id: 'cleanup', selected: ['Yes, delete them'] }], time + 1000, 3),
    ];
    const session = { id: 'agent-mixed-history', header: { cwd: TEST_CWD() }, readEvents: vi.fn(async () => events) };
    extractBrief.mockResolvedValueOnce({ constraints: 'No new deps', access: 'Local repo', human_actions: 'No deploys' });
    await preStep(
      { agent: agent('agent-mixed-history', TEST_CWD(), session), messages: [] },
      async () => ({ kind: 'enter', messages: [] }),
    );

    expect(extractBrief).toHaveBeenCalledTimes(1);
    const prompt = (extractBrief.mock.calls[0][0] as any).prompt as string;
    expect(prompt).toContain('No new deps');
    expect(prompt).not.toContain('destructive cleanup');
    expect(classify).not.toHaveBeenCalled();
    const parent = (await getTask(flow!.id))!.metadata;
    expect(parent.flow_phase).toBe('plan');
    expect(parent.flow_brief).toMatchObject({ constraints: 'No new deps', access: 'Local repo', human_actions: 'No deploys' });
    expect(goalState.created).toHaveLength(1);
  });

  it('does not lose a historical clarify card on a transient flow read error', async () => {
    classify.mockResolvedValueOnce({
      kind: 'workstream', title: 'Transient read', value: 'v', acceptance: 'a', size_hint: 'program tracker', non_goals: 'none',
    });
    await routePrompt('agent-transient', 'please rework this project');
    const flow = router.flowForSession('agent-transient');
    classify.mockClear();
    extractBrief.mockClear();

    const time = Date.now();
    const events = historyCardEvents('hist-transient', CLARIFY_QUESTIONS, [
      { id: 'constraints', selected: ['No new deps'] },
      { id: 'access', selected: ['Local repo'] },
      { id: 'human_actions', selected: ['No deploys'] },
    ], time);
    const session = { id: 'agent-transient', header: { cwd: TEST_CWD() }, readEvents: vi.fn(async () => events) };
    flowMocks.get
      .mockImplementationOnce(flowMocks.real!) // route's view
      .mockRejectedValueOnce(new Error('transient store read'))
      .mockImplementation(flowMocks.real!);
    extractBrief.mockResolvedValueOnce({ constraints: 'No new deps', access: 'Local repo', human_actions: 'No deploys' });
    await preStep(
      { agent: agent('agent-transient', TEST_CWD(), session), messages: [] },
      async () => ({ kind: 'enter', messages: [] }),
    );
    expect(extractBrief).not.toHaveBeenCalled();
    expect((await getTask(flow!.id))!.metadata.flow_phase).toBe('clarify');

    await preStep(
      { agent: agent('agent-transient', TEST_CWD(), session), messages: [] },
      async () => ({ kind: 'enter', messages: [] }),
    );
    expect(extractBrief).toHaveBeenCalledTimes(1);
    const parent = (await getTask(flow!.id))!.metadata;
    expect(parent.flow_phase).toBe('plan');
    expect(parent.flow_brief).toMatchObject({ constraints: 'No new deps', access: 'Local repo', human_actions: 'No deploys' });
    expect(goalState.created).toHaveLength(1);
  });

  it('supports timed-mode user-question-reply messages and never classifies them', async () => {
    classify.mockResolvedValueOnce({
      kind: 'workstream', title: 'Timed clarify', value: 'v', acceptance: 'a', size_hint: 'program tracker', non_goals: 'none',
    });
    await routePrompt('agent-timed-live', 'please rework this project');
    const flow = router.flowForSession('agent-timed-live');
    const tasksBefore = await listTasks({ collection: 'project-acme', includeComplete: true });
    classify.mockClear();
    extractBrief.mockClear();

    extractBrief.mockResolvedValueOnce({ constraints: 'No new deps', access: 'Local repo', human_actions: 'No deploys' });
    const reply = timedReplyMessage('timed-live-1', CLARIFY_QUESTIONS, [
      { id: 'constraints', selected: ['No new deps'] },
      { id: 'access', selected: ['Local repo'] },
      { id: 'human_actions', selected: ['No deploys'] },
    ]);
    await routePrompt('agent-timed-live', '', reply);

    expect(extractBrief).toHaveBeenCalledTimes(1);
    const prompt = (extractBrief.mock.calls[0][0] as any).prompt as string;
    expect(prompt).toContain('No new deps');
    expect(prompt).toContain('What constraints must hold?');
    expect(classify).not.toHaveBeenCalled();
    const parent = (await getTask(flow!.id))!.metadata;
    expect(parent.flow_phase).toBe('plan');
    expect(parent.flow_brief).toMatchObject({ constraints: 'No new deps', access: 'Local repo', human_actions: 'No deploys' });
    expect(goalState.created).toHaveLength(1);
    expect((await listTasks({ collection: 'project-acme', includeComplete: true })).map(t => t.id).sort())
      .toEqual(tasksBefore.map(t => t.id).sort());

    // A timed reply with no active flow is never treated as a new prompt.
    classify.mockClear();
    extractBrief.mockClear();
    const beforeStray = await listTasks({ collection: 'project-acme', includeComplete: true });
    const stray = timedReplyMessage('timed-stray', CLARIFY_QUESTIONS, [
      { id: 'constraints', selected: ['x'] },
    ]);
    await routePrompt('agent-timed-stray', '', stray);
    expect(classify).not.toHaveBeenCalled();
    expect(extractBrief).not.toHaveBeenCalled();
    expect(router.flowForSession('agent-timed-stray')).toBeUndefined();
    expect((await listTasks({ collection: 'project-acme', includeComplete: true })).map(t => t.id).sort())
      .toEqual(beforeStray.map(t => t.id).sort());
  });

  it('recovers a timed-mode question reply from session history', async () => {
    classify.mockResolvedValueOnce({
      kind: 'workstream', title: 'Timed history', value: 'v', acceptance: 'a', size_hint: 'program tracker', non_goals: 'none',
    });
    await routePrompt('agent-timed-history', 'please rework this project');
    const flow = router.flowForSession('agent-timed-history');
    classify.mockClear();
    extractBrief.mockClear();

    const time = Date.now();
    const reply = timedReplyMessage('timed-history-1', CLARIFY_QUESTIONS, [
      { id: 'constraints', selected: ['No new deps'] },
      { id: 'access', selected: ['Local repo'] },
      { id: 'human_actions', selected: ['No deploys'] },
    ]);
    const events = [{
      type: 'user/message', seq: 1, time,
      data: { id: reply.id, role: 'user', source: reply.source, content: reply.content },
    }];
    const session = { id: 'agent-timed-history', header: { cwd: TEST_CWD() }, readEvents: vi.fn(async () => events) };
    extractBrief.mockResolvedValueOnce({ constraints: 'No new deps', access: 'Local repo', human_actions: 'No deploys' });
    await preStep(
      { agent: agent('agent-timed-history', TEST_CWD(), session), messages: [] },
      async () => ({ kind: 'enter', messages: [] }),
    );

    expect(extractBrief).toHaveBeenCalledTimes(1);
    const prompt = (extractBrief.mock.calls[0][0] as any).prompt as string;
    expect(prompt).toContain('No new deps');
    expect(classify).not.toHaveBeenCalled();
    const parent = (await getTask(flow!.id))!.metadata;
    expect(parent.flow_phase).toBe('plan');
    expect(parent.flow_brief).toMatchObject({ constraints: 'No new deps', access: 'Local repo', human_actions: 'No deploys' });
    expect(goalState.created).toHaveLength(1);
  });

  it('ignores a historical card that predates the flow parent', async () => {
    classify.mockResolvedValueOnce({
      kind: 'workstream', title: 'Predated card', value: 'v', acceptance: 'a', size_hint: 'program tracker', non_goals: 'none',
    });
    await routePrompt('agent-predated', 'please rework this project');
    const flow = router.flowForSession('agent-predated');
    const parent = (await getTask(flow!.id))!;
    classify.mockClear();
    extractBrief.mockClear();

    const createdMs = Number(parent.metadata.created_at) * 1000;
    const events = historyCardEvents('old-card', CLARIFY_QUESTIONS, [
      { id: 'constraints', selected: ['Old constraint'] },
    ], createdMs - 60_000);
    const session = { id: 'agent-predated', header: { cwd: TEST_CWD() }, readEvents: vi.fn(async () => events) };
    extractBrief.mockResolvedValue({ constraints: 'Old constraint' });
    await preStep(
      { agent: agent('agent-predated', TEST_CWD(), session), messages: [] },
      async () => ({ kind: 'enter', messages: [] }),
    );
    expect(extractBrief).not.toHaveBeenCalled();
    expect((await getTask(flow!.id))!.metadata.flow_phase).toBe('clarify');
    expect(goalState.created).toHaveLength(0);
  });

  it('does not scan session history repeatedly for empty-text or repeated messages', async () => {
    classify.mockResolvedValueOnce({
      kind: 'workstream', title: 'No repeat scans', value: 'v', acceptance: 'a', size_hint: 'program tracker', non_goals: 'none',
    });
    await routePrompt('agent-empty-scan', 'please rework this project');
    classify.mockClear();
    extractBrief.mockClear();

    const readEvents = vi.fn(async () => []);
    const session = { id: 'agent-empty-scan', header: { cwd: TEST_CWD() }, readEvents };
    const empty = createUserMessage({ content: [{ type: 'text', text: '   ' }], source: { kind: 'user' } as any });
    await routePrompt('agent-empty-scan', '', empty, session);
    expect(readEvents).toHaveBeenCalledTimes(1);
    await routePrompt('agent-empty-scan', '', empty, session);
    expect(readEvents).toHaveBeenCalledTimes(1);

    const anotherEmpty = createUserMessage({ content: [{ type: 'text', text: '' }], source: { kind: 'user' } as any });
    await routePrompt('agent-empty-scan', '', anotherEmpty, session);
    expect(readEvents).toHaveBeenCalledTimes(1);
    expect(extractBrief).not.toHaveBeenCalled();
    expect(classify).not.toHaveBeenCalled();
  });

  it('applies a queued tools/result answer before the next pre-step without whenIdle', async () => {
    classify.mockResolvedValueOnce({
      kind: 'workstream', title: 'Queued before pre-step', value: 'v', acceptance: 'a', size_hint: 'program tracker', non_goals: 'none',
    });
    await routePrompt('agent-queued', 'please rework this project');
    const flow = router.flowForSession('agent-queued');
    classify.mockClear();
    extractBrief.mockClear();
    extractBrief.mockResolvedValueOnce({ constraints: 'No new deps', access: 'Local repo', human_actions: 'No deploys' });
    fireQuestionCardResult('agent-queued', 'queued-card', CLARIFY_QUESTIONS, [
      { id: 'constraints', selected: ['No new deps'] },
      { id: 'access', selected: ['Local repo'] },
      { id: 'human_actions', selected: ['No deploys'] },
    ]);

    await preStep(
      { agent: agent('agent-queued', TEST_CWD()), messages: [] },
      async () => ({ kind: 'enter', messages: [] }),
    );
    const parent = (await getTask(flow!.id))!.metadata;
    expect(parent.flow_phase).toBe('plan');
    expect(parent.flow_brief).toMatchObject({ constraints: 'No new deps', access: 'Local repo', human_actions: 'No deploys' });
    expect(extractBrief).toHaveBeenCalledTimes(1);
    expect(goalState.created).toHaveLength(1);
  });

  it('whenIdle waits for queued question-card handling', async () => {
    classify.mockResolvedValueOnce({
      kind: 'workstream', title: 'When idle', value: 'v', acceptance: 'a', size_hint: 'program tracker', non_goals: 'none',
    });
    await routePrompt('agent-when-idle', 'please rework this project');
    const flow = router.flowForSession('agent-when-idle');
    classify.mockClear();
    extractBrief.mockClear();
    extractBrief.mockResolvedValueOnce({ constraints: 'No new deps', access: 'Local repo', human_actions: 'No deploys' });
    fireQuestionCardResult('agent-when-idle', 'when-idle-card', CLARIFY_QUESTIONS, [
      { id: 'constraints', selected: ['No new deps'] },
      { id: 'access', selected: ['Local repo'] },
      { id: 'human_actions', selected: ['No deploys'] },
    ]);
    await router.whenIdle();
    const parent = (await getTask(flow!.id))!.metadata;
    expect(parent.flow_phase).toBe('plan');
    expect(parent.flow_brief).toMatchObject({ constraints: 'No new deps', access: 'Local repo', human_actions: 'No deploys' });
    expect(extractBrief).toHaveBeenCalledTimes(1);
    expect(goalState.created).toHaveLength(1);
  });

  it('matches a timed-mode reply that carries only answers using field-name ids', async () => {
    classify.mockResolvedValueOnce({
      kind: 'workstream', title: 'Timed minimal', value: 'v', acceptance: 'a', size_hint: 'program tracker', non_goals: 'none',
    });
    await routePrompt('agent-timed-minimal', 'please rework this project');
    const flow = router.flowForSession('agent-timed-minimal');
    classify.mockClear();
    extractBrief.mockClear();
    const reply = createUserMessage({
      content: [{
        type: 'text',
        text: JSON.stringify({
          answers: [
            { id: 'constraints', selected: ['No new deps'] },
            { id: 'access', selected: ['Local repo'] },
            { id: 'human_actions', selected: ['No deploys'] },
          ],
        }),
      }],
      source: { kind: 'user-question-reply', callId: 'timed-minimal-1', outcome: 'answered' } as any,
    });
    extractBrief.mockResolvedValueOnce({ constraints: 'No new deps', access: 'Local repo', human_actions: 'No deploys' });
    await routePrompt('agent-timed-minimal', '', reply);
    expect(extractBrief).toHaveBeenCalledTimes(1);
    expect(classify).not.toHaveBeenCalled();
    const parent = (await getTask(flow!.id))!.metadata;
    expect(parent.flow_phase).toBe('plan');
    expect(parent.flow_brief).toMatchObject({ constraints: 'No new deps', access: 'Local repo', human_actions: 'No deploys' });
  });

  it('consumes multiple historical cards in one scan until the brief is complete', async () => {
    classify.mockResolvedValueOnce({
      kind: 'workstream', title: 'Multi-card history', value: 'v', acceptance: 'a', size_hint: 'program tracker', non_goals: 'none',
    });
    await routePrompt('agent-multi-card', 'please rework this project');
    const flow = router.flowForSession('agent-multi-card');
    classify.mockClear();
    extractBrief.mockClear();
    const parent = (await getTask(flow!.id))!;
    const time = Math.max(Date.now(), Number(parent.metadata.created_at) * 1000 + 1000);

    const events = [
      ...historyCardEvents('card-constraints', [
        { id: 'constraints', question: 'What constraints must hold?' },
      ], [{ id: 'constraints', selected: ['No new deps'] }], time, 1),
      ...historyCardEvents('card-rest', [
        { id: 'access', question: 'What access is available?' },
        { id: 'human_actions', question: 'What may only a person do?' },
      ], [
        { id: 'access', selected: ['Local repo'] },
        { id: 'human_actions', selected: ['No deploys'] },
      ], time + 1000, 3),
    ];
    const session = { id: 'agent-multi-card', header: { cwd: TEST_CWD() }, readEvents: vi.fn(async () => events) };
    extractBrief
      .mockResolvedValueOnce({ access: 'Local repo', human_actions: 'No deploys' })
      .mockResolvedValueOnce({ constraints: 'No new deps' });
    await preStep(
      { agent: agent('agent-multi-card', TEST_CWD(), session), messages: [] },
      async () => ({ kind: 'enter', messages: [] }),
    );

    expect(extractBrief).toHaveBeenCalledTimes(2);
    expect(classify).not.toHaveBeenCalled();
    const metadata = (await getTask(flow!.id))!.metadata;
    expect(metadata.flow_phase).toBe('plan');
    expect(metadata.flow_brief).toMatchObject({ constraints: 'No new deps', access: 'Local repo', human_actions: 'No deploys' });
    expect(goalState.created).toHaveLength(1);
  });

  it('recovers a live tools/result answer from history after a transient flow read failure', async () => {
    classify.mockResolvedValueOnce({
      kind: 'workstream', title: 'Live retry via history', value: 'v', acceptance: 'a', size_hint: 'program tracker', non_goals: 'none',
    });
    await routePrompt('agent-live-retry', 'please rework this project');
    const flow = router.flowForSession('agent-live-retry');
    classify.mockClear();
    extractBrief.mockClear();
    const parent = (await getTask(flow!.id))!;
    const time = Math.max(Date.now(), Number(parent.metadata.created_at) * 1000 + 1000);
    let events: any[] = [];
    const session = { id: 'agent-live-retry', header: { cwd: TEST_CWD() }, readEvents: vi.fn(async () => events) };

    // First scan (no cards yet) marks the clarify flow as scanned.
    await preStep(
      { agent: agent('agent-live-retry', TEST_CWD(), session), messages: [] },
      async () => ({ kind: 'enter', messages: [] }),
    );
    expect(extractBrief).not.toHaveBeenCalled();

    const answers = [
      { id: 'constraints', selected: ['No new deps'] },
      { id: 'access', selected: ['Local repo'] },
      { id: 'human_actions', selected: ['No deploys'] },
    ];
    flowMocks.get.mockRejectedValueOnce(new Error('transient store read'));
    fireQuestionCardResult('agent-live-retry', 'live-retry-card', CLARIFY_QUESTIONS, answers);
    await router.whenIdle();
    expect(extractBrief).not.toHaveBeenCalled();
    expect((await getTask(flow!.id))!.metadata.flow_phase).toBe('clarify');

    // The live failure cleared the scan marker, so the next pre-step recovers
    // the same card result from session history.
    events = historyCardEvents('live-retry-card', CLARIFY_QUESTIONS, answers, time);
    extractBrief.mockReset();
    extractBrief.mockResolvedValueOnce({ constraints: 'No new deps', access: 'Local repo', human_actions: 'No deploys' });
    await preStep(
      { agent: agent('agent-live-retry', TEST_CWD(), session), messages: [] },
      async () => ({ kind: 'enter', messages: [] }),
    );

    expect(extractBrief).toHaveBeenCalledTimes(1);
    expect(classify).not.toHaveBeenCalled();
    const metadata = (await getTask(flow!.id))!.metadata;
    expect(metadata.flow_phase).toBe('plan');
    expect(metadata.flow_brief).toMatchObject({ constraints: 'No new deps', access: 'Local repo', human_actions: 'No deploys' });
    expect(goalState.created).toHaveLength(1);
  });

  it('normalizes history event times provided in seconds', async () => {
    classify.mockResolvedValueOnce({
      kind: 'workstream', title: 'Second-unit history', value: 'v', acceptance: 'a', size_hint: 'program tracker', non_goals: 'none',
    });
    await routePrompt('agent-second-time', 'please rework this project');
    const flow = router.flowForSession('agent-second-time');
    classify.mockClear();
    extractBrief.mockClear();
    const parent = (await getTask(flow!.id))!;
    const timeSeconds = Number(parent.metadata.created_at) + 5;
    const events = historyCardEvents('second-card', CLARIFY_QUESTIONS, [
      { id: 'constraints', selected: ['No new deps'] },
      { id: 'access', selected: ['Local repo'] },
      { id: 'human_actions', selected: ['No deploys'] },
    ], timeSeconds);
    const session = { id: 'agent-second-time', header: { cwd: TEST_CWD() }, readEvents: vi.fn(async () => events) };
    extractBrief.mockResolvedValueOnce({ constraints: 'No new deps', access: 'Local repo', human_actions: 'No deploys' });
    await preStep(
      { agent: agent('agent-second-time', TEST_CWD(), session), messages: [] },
      async () => ({ kind: 'enter', messages: [] }),
    );
    expect(extractBrief).toHaveBeenCalledTimes(1);
    const metadata = (await getTask(flow!.id))!.metadata;
    expect(metadata.flow_phase).toBe('plan');
    expect(metadata.flow_brief).toMatchObject({ constraints: 'No new deps', access: 'Local repo', human_actions: 'No deploys' });
  });

  it('falls back to message.source.callId when a timed reply omits the call id in content', async () => {
    classify.mockResolvedValueOnce({
      kind: 'workstream', title: 'Source call id', value: 'v', acceptance: 'a', size_hint: 'program tracker', non_goals: 'none',
    });
    await routePrompt('agent-source-callid', 'please rework this project');
    const flow = router.flowForSession('agent-source-callid');
    classify.mockClear();
    extractBrief.mockClear();
    extractBrief.mockResolvedValueOnce({ constraints: 'No new deps', access: 'Local repo', human_actions: 'No deploys' });
    const reply = timedReplyMessage('source-call-1', CLARIFY_QUESTIONS, [
      { id: 'constraints', selected: ['No new deps'] },
      { id: 'access', selected: ['Local repo'] },
      { id: 'human_actions', selected: ['No deploys'] },
    ], { callIdInPayload: null });
    await routePrompt('agent-source-callid', '', reply);
    expect(extractBrief).toHaveBeenCalledTimes(1);
    expect(classify).not.toHaveBeenCalled();
    const metadata = (await getTask(flow!.id))!.metadata;
    expect(metadata.flow_phase).toBe('plan');
    expect(metadata.flow_brief).toMatchObject({ constraints: 'No new deps', access: 'Local repo', human_actions: 'No deploys' });
  });

  it('keeps an active flow when the parent read throws, and clears it when the parent is missing', async () => {
    classify.mockResolvedValueOnce({
      kind: 'workstream', title: 'Clear flow', value: 'v', acceptance: 'a', size_hint: 'program tracker',
      non_goals: 'none', constraints: 'follow project rules', access: 'local repo', human_actions: 'none',
    });
    await routePrompt('agent-clear', 'please rework this project');
    const active = router.flowForSession('agent-clear');
    expect(active).toBeDefined();

    getTaskMocks.get.mockRejectedValueOnce(new Error('store down'));
    await (router as any).clearClosedActiveFlow(agent('agent-clear', TEST_CWD()));
    expect(router.flowForSession('agent-clear')).toEqual(active);

    getTaskMocks.get.mockResolvedValueOnce(undefined);
    await (router as any).clearClosedActiveFlow(agent('agent-clear', TEST_CWD()));
    expect(router.flowForSession('agent-clear')).toBeUndefined();
  });

  it('keeps the active flow when activateFlow cannot read its parent', async () => {
    classify.mockResolvedValueOnce({
      kind: 'workstream', title: 'Activation flow', value: 'v', acceptance: 'a', size_hint: 'program tracker',
      non_goals: 'none', constraints: 'follow project rules', access: 'local repo', human_actions: 'none',
    });
    await routePrompt('agent-activate-unknown', 'please rework this project');
    const active = router.flowForSession('agent-activate-unknown');
    expect(active).toBeDefined();

    getTaskMocks.get.mockRejectedValueOnce(new Error('store down'));
    await (router as any).activateFlow(agent('agent-activate-unknown', TEST_CWD()), active!);
    expect(router.flowForSession('agent-activate-unknown')).toEqual(active);
  });
});
