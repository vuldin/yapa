import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const flowReads = vi.hoisted(() => ({ getWorkstreamFlow: vi.fn() }));
const taskReads = vi.hoisted(() => ({ getTask: vi.fn(), failIds: new Set<string>() }));
vi.mock('@yapa/core', async importOriginal => {
  const actual = await importOriginal<any>();
  flowReads.getWorkstreamFlow.mockImplementation(actual.getWorkstreamFlow);
  taskReads.getTask.mockImplementation(async (id: string) => {
    if (taskReads.failIds.has(id)) throw new Error('store read failed');
    return actual.getTask(id);
  });
  return {
    ...actual,
    getTask: taskReads.getTask,
    getWorkstreamFlow: flowReads.getWorkstreamFlow,
  };
});
import {
  addDependency, beginSpecRevalidation, captureTurn, claimsFor, closeTask, createConfig, createLocalStore,
  createTaskWithMetadata as createTaskWithMetadataRaw, endSpecRevalidation, getTask, listTasks,
  editScopeSettings, ensureWorkstreamFlow, getActiveProjectSpec, getConfig, installBaselineProjectSpec, resetConfig, resetStore, setConfig, setStore, updateTask,
  publishProjectSpecRevision, recordHumanSpecApproval,
} from '@yapa/core';
import { TaskSupervisor, looksLikeRequest } from './task-supervisor.js';
import { FlowRouter } from './flow-router.js';
import { taskReviewPrompt } from './client/task-details.js';
import { sessionParent } from './parent-scope.js';

let dir: string;
let scopeFile: string;

// These fixtures exercise supervision, not the intake gate; explicit statuses win.
const createTaskWithMetadata = (
  title: string,
  options: Parameters<typeof createTaskWithMetadataRaw>[1] = {},
  requested?: string,
) => createTaskWithMetadataRaw(title, {
  status: 'pending', value: 'test value', acceptance: 'test acceptance', size_hint: 'small', ...options,
}, requested);

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-dsh-supervisor-'));
  scopeFile = join(dir, 'scope.json');
  mkdirSync(join(dir, 'projects'), { recursive: true });
  writeFileSync(scopeFile, JSON.stringify({ project_roots: [join(dir, 'projects')] }));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester', YAPA_SYNC_ENABLED: 'false', YAPA_SCOPE_FILE: scopeFile,
    YAPA_LOCAL_COORD_DIR: join(dir, 'coord'), YAPA_LEASE_STATE_DIR: join(dir, 'leases'),
    YAPA_LOCAL_STORE_PATH: join(dir, 'store'),
    YAPA_TASK_VERIFICATION_STRICT: 'false',
  }));
  setStore(createLocalStore(join(dir, 'store')));
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  taskReads.failIds.clear();
});

function setup(tasksEnabled = true, flowRouter?: { flowForSession: (sessionId: string) => any }) {
  const listeners = new Map<string, Array<(...args: any[]) => any>>();
  const ctx = {
    on: (event: string, fn: (...args: any[]) => any) => {
      listeners.set(event, [...(listeners.get(event) ?? []), fn]);
      return () => {};
    },
  };
  const supervisor = new TaskSupervisor(ctx as any, () => ({ tasksEnabled }) as any, flowRouter as any);
  supervisor.register();
  const fire = (event: string, ...args: any[]) => { for (const fn of listeners.get(event) ?? []) fn(...args); };
  const cwdOf = (name: string) => {
    const cwd = join(dir, 'projects', name);
    mkdirSync(cwd, { recursive: true });
    return cwd;
  };
  const session = (id: string, cwd: string) => ({ id, header: { cwd } });
  const send = (session: any, type: string, data: unknown) => fire('session/event', session, { type, data });
  const toolResult = (sessionId: string, cwd: string, name: string, args: unknown, value: unknown) => {
    fire('tools/result', {
      name, arguments: JSON.stringify(args),
      agent: { id: sessionId, session: { header: { cwd } } },
    }, { isError: false, value });
  };
  /** Run the tools/pre-execute waterfall for one call, then its post-execute (returns both decisions). */
  const runTool = async (sessionId: string, cwd: string, name: string, args?: unknown) => {
    const exec = { name, token: Symbol(name), arguments: args, agent: { id: sessionId, session: { header: { cwd } } } };
    let pre: any = { kind: 'allow' };
    for (const fn of listeners.get('tools/pre-execute') ?? []) pre = await fn(exec, async () => ({ kind: 'allow' }));
    let post: any = { kind: 'accept' };
    if (pre.kind === 'allow') for (const fn of listeners.get('tools/post-execute') ?? []) post = await fn(exec, {}, async () => ({ kind: 'accept' }));
    return { pre, post };
  };
  return { supervisor, fire, send, session, toolResult, cwdOf, runTool };
}

describe('DSH task supervisor', () => {
  const BRIEF = { outcome: 'v', acceptance: 'a', non_goals: 'none', constraints: 'c', access: 'local', human_actions: 'none' };

  async function publishRules(project: string, rules: unknown[]) {
    const installed = await installBaselineProjectSpec(project);
    const content = `${installed.revision.content}

\`\`\`yapa-rules
${JSON.stringify({ rules })}
\`\`\`
`;
    const approval = await recordHumanSpecApproval({
      project,
      content,
      parentRevisionId: installed.revision.id,
      evidence: 'supervisor rule gate test',
      approvedBy: 'tester',
      channel: 'supervisor-rule-test',
    });
    await publishProjectSpecRevision({
      project,
      parentRevisionId: installed.revision.id,
      content,
      origin: 'human-approved',
      authorityBasis: `human approval ${approval.id}`,
      evidence: 'supervisor rule gate test',
      approvalId: approval.id,
    });
  }

  it('ignores all session work when tasks are disabled', async () => {
    const { supervisor, send, session, cwdOf } = setup(false);
    const cwd = cwdOf('tasks-off');
    const s = session('sess-tasks-off', cwd);
    send(s, 'turn/start', { turn: 1 });
    send(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Deploy the podcast service' }] });
    send(s, 'todo/write', { todos: [{ content: 'Bootstrap the runtime', status: 'in_progress' }] });
    await supervisor.whenIdle();
    expect(supervisor.activeTaskId('sess-tasks-off')).toBeUndefined();
    expect(await listTasks({ collection: 'project-tasks-off', includeComplete: true })).toEqual([]);
  });

  it('applies project path rules before edits and git commits, and surfaces warnings', async () => {
    const { runTool, cwdOf } = setup();
    const cwd = cwdOf('rules-gate');
    const collection = 'project-rules-gate';
    await publishRules(collection, [
      { id: 'no-changelog', kind: 'paths', mode: 'block', forbid: ['CHANGELOG.md'] },
      { id: 'warn-readme', kind: 'paths', mode: 'warn', forbid: ['README.md'] },
    ]);
    // The project-rule gate is the subject here; turn the claim gate off so a
    // missing claim does not preempt the rule verdicts.
    const previous = getConfig();
    setConfig({ ...previous, CLAIM_GATE: 'off' });
    try {
      const denied = await runTool('sess-rules-gate', cwd, 'Write', { file_path: join(cwd, 'CHANGELOG.md') });
      expect(denied.pre).toMatchObject({ kind: 'deny' });
      expect(denied.pre.reason).toContain('no-changelog');

      const warned = await runTool('sess-rules-gate', cwd, 'Edit', { file_path: join(cwd, 'README.md') });
      expect(warned.pre).toEqual({ kind: 'allow' });
      const text = (warned.post.additionalContexts ?? [])
        .flatMap((message: any) => message.content ?? [])
        .map((block: any) => block.text ?? '')
        .join('\n');
      expect(text).toContain('warn-readme');

      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd });
      writeFileSync(join(cwd, 'base.txt'), 'base\n');
      execFileSync('git', ['add', 'base.txt'], { cwd });
      execFileSync('git', ['commit', '-q', '-m', 'base'], { cwd });
      writeFileSync(join(cwd, 'CHANGELOG.md'), 'change\n');
      execFileSync('git', ['add', 'CHANGELOG.md'], { cwd });
      const committed = await runTool('sess-rules-gate', cwd, 'Bash', { command: 'git commit -m "change"' });
      expect(committed.pre).toMatchObject({ kind: 'deny' });
      expect(committed.pre.reason).toContain('no-changelog');
    } finally {
      setConfig(previous);
    }
  });

  it('denies a public release action when no release flow exists for its version', async () => {
    const { runTool, cwdOf } = setup();
    const cwd = cwdOf('release-gate');
    const result = await runTool('sess-release-gate', cwd, 'Bash', { command: 'git tag v9.9.9' });
    expect(result.pre).toMatchObject({ kind: 'deny' });
    expect(result.pre.reason).toContain('requires a release flow');
  });

  it('titles an umbrella from the active todo, not a short status message (vuldin-803)', async () => {
    const { supervisor, send, session, cwdOf } = setup();
    const cwd = cwdOf('umbrella-title');
    const s = session('sess-title', cwd);
    send(s, 'turn/start', { turn: 1 });
    send(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'restarted DSH' }] });
    send(s, 'todo/write', { todos: [
      { content: 'Verify the supervisor umbrella lands in the right collection', status: 'in_progress' },
      { content: 'Record the evidence', status: 'pending' },
    ] });
    await supervisor.whenIdle();
    const id = supervisor.activeTaskId('sess-title');
    expect((await getTask(id!))?.title).toBe('Verify the supervisor umbrella lands in the right collection');
  });

  it('tells requests from status updates when naming tasks', () => {
    expect(looksLikeRequest('restarted DSH')).toBe(false);
    expect(looksLikeRequest('proceed')).toBe(false);
    expect(looksLikeRequest('yes, go ahead with that')).toBe(false);
    expect(looksLikeRequest('I restarted DSH just now')).toBe(false);
    expect(looksLikeRequest('Deploy the podcast service')).toBe(true);
    expect(looksLikeRequest('work on vuldin-783, vuldin-766, and vuldin-780')).toBe(true);
    expect(looksLikeRequest('restart DSH and then verify that the umbrella lands in project-yapa with a claim')).toBe(true);
  });

  it('follows a folder remap made mid-session instead of the collection it saw first', async () => {
    // vuldin-781: the first prompt resolved the folder to one collection and the
    // supervisor cached it; after the person remapped the folder, the umbrella
    // still went to the old (local-only, later deleted) collection.
    const { supervisor, send, session, cwdOf } = setup();
    const cwd = cwdOf('remap-before');
    const s = session('sess-remap', cwd);
    send(s, 'turn/start', { turn: 1 });
    send(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Look around the project first' }] });
    await supervisor.whenIdle();

    await editScopeSettings({ op: 'map', dir: cwd, collection: 'private-remap-after' }, { file: scopeFile });
    send(s, 'turn/start', { turn: 2 });
    send(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Ship the remapped work' }] });
    send(s, 'todo/write', { todos: [{ content: 'Do the remapped work', status: 'in_progress' }] });
    await supervisor.whenIdle();

    const id = supervisor.activeTaskId('sess-remap');
    expect(id).toBeDefined();
    expect((await getTask(id!))?.collection).toBe('private-remap-after');
    expect(await listTasks({ collection: 'project-remap-before', includeComplete: true })).toEqual([]);
  });

  it('logs instead of silently skipping when its primary task cannot be claimed', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const { supervisor, send, session, toolResult, cwdOf } = setup();
      const cwd = cwdOf('primary-proposed');
      const made = await createTaskWithMetadata('Gated work', {
        status: 'proposed', created_by_session: 'sess-gated',
        spec_gate: { kind: 'human-decision', reason: 'a person decides', next_actor: 'human' } as any,
      }, 'project-primary-proposed');
      const s = session('sess-gated', cwd);
      send(s, 'turn/start', { turn: 1 });
      send(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Work on the gated task' }] });
      toolResult('sess-gated', cwd, 'yapa_task_update', { id: made.id, status: 'in_progress' }, { id: made.id });
      send(s, 'tool/call', { name: 'edit', arguments: '{}' });
      await supervisor.whenIdle();
      expect((await getTask(made.id))?.metadata.status).toBe('proposed');
      expect(stderr).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`not claiming ${made.id}: it is proposed behind a human-decision gate`)));
    } finally {
      stderr.mockRestore();
    }
  });

  it('creates and claims an umbrella from a non-empty todo list', async () => {
    const { supervisor, send, session, cwdOf } = setup();
    const cwd = cwdOf('todo-one');
    const s = session('sess-todo', cwd);
    send(s, 'turn/start', { turn: 1 });
    send(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Deploy the podcast service' }] });
    send(s, 'todo/write', { todos: [{ content: 'Bootstrap the runtime', status: 'in_progress' }, { content: 'Verify the route', status: 'pending' }] });
    await supervisor.whenIdle();
    const id = supervisor.activeTaskId('sess-todo');
    expect(id).toBeDefined();
    const task = await getTask(id!);
    expect(task?.metadata).toMatchObject({
      status: 'in_progress', created_by_session: 'sess-todo', created_by_actor: 'supervisor',
      value: 'Deploy the podcast service',
      acceptance: 'The session work recorded under this umbrella is complete with evidence, and its open tasks are closed.',
      size_hint: 'session-scale umbrella (child work <= 1 day)',
    });
    expect(String(task?.metadata.tags)).toContain('supervisor');
    expect(String(task?.metadata.notes)).toContain('- [in_progress] Bootstrap the runtime');
    expect((await claimsFor(task!.collection))?.get(id!)?.holder.session).toBe('sess-todo');

    const ctx = await supervisor.workContext('sess-todo');
    expect(ctx?.todos?.[0]).toMatchObject({ content: 'Bootstrap the runtime', status: 'in_progress' });
    expect(ctx?.tasks?.some(t => t.id === id)).toBe(true);
    expect((await listTasks({ collection: task!.collection })).filter(t => t.title === 'Deploy the podcast service')).toHaveLength(1);
  });

  it('adopts a hand-created plan parent filed with children instead of creating a todo umbrella', async () => {
    const collection = 'project-plan-parent';
    const sid = 'sess-plan-parent';
    const parent = await createTaskWithMetadata('Parent of planned children', {
      program: true, created_by_session: sid, status: 'pending',
    }, collection);
    const children: string[] = [];
    for (const title of ['Plan child one', 'Plan child two']) {
      const child = await createTaskWithMetadata(title, { created_by_session: sid }, collection);
      await addDependency(parent.id, child.id);
      children.push(child.id);
    }
    const active = new Map<string, any>();
    const activated: string[] = [];
    const router = {
      flowForSession: (id: string) => active.get(id),
      activateParent: async (id: string, parentId: string) => {
        activated.push(parentId);
        active.set(id, { kind: 'workstream', id: parentId, title: parent.title, collection });
        return true;
      },
    };
    const { supervisor, send, session, toolResult, cwdOf } = setup(true, router);
    const cwd = cwdOf('plan-parent');
    const s = session(sid, cwd);
    send(s, 'turn/start', { turn: 1 });
    send(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'proceed with this plan' }] });
    toolResult(sid, cwd, 'yapa_task_create', {
      title: parent.title, program: true, status: 'ready',
    }, { id: parent.id, created: true, status: 'pending' });
    for (const childId of children) {
      const child = await getTask(childId);
      toolResult(sid, cwd, 'yapa_task_create', {
        title: child?.title, status: 'ready',
      }, { id: childId, created: true, status: 'pending' });
    }
    // A transient store failure while looking for the created parent must not
    // fall through to a fresh umbrella.
    taskReads.failIds.add(parent.id);
    send(s, 'todo/write', { todos: [{ content: 'Work the plan children', status: 'in_progress' }] });
    await supervisor.whenIdle();
    expect(supervisor.activeTaskId(sid)).toBeUndefined();
    expect(activated).toEqual([]);
    expect((await listTasks({ collection, includeComplete: true }))
      .filter(t => t.metadata.created_by_actor === 'supervisor')).toHaveLength(0);

    taskReads.failIds.clear();
    send(s, 'todo/write', { todos: [{ content: 'Work the plan children', status: 'in_progress' }] });
    await supervisor.whenIdle();

    expect(supervisor.activeTaskId(sid)).toBe(parent.id);
    expect(sessionParent(sid)).toBe(parent.id);
    expect(activated).toEqual([parent.id]);
    const tasks = await listTasks({ collection, includeComplete: true });
    expect(tasks).toHaveLength(3);
    expect(tasks.filter(t => t.metadata.created_by_actor === 'supervisor')).toHaveLength(0);
    expect((await getTask(parent.id))?.metadata.status).toBe('pending');
    expect((await getTask(parent.id))?.metadata.claim).toBeUndefined();
  });

  it('adopts a created plan parent through the real FlowRouter and arms its goal', async () => {
    const collection = 'project-plan-parent-real';
    const sid = 'sess-plan-parent-real';
    const parent = await createTaskWithMetadata('Parent of a real plan', {
      program: true, created_by_session: sid, status: 'pending',
    }, collection);
    const child = await createTaskWithMetadata('Real plan child', { created_by_session: sid }, collection);
    await addDependency(parent.id, child.id);
    let currentGoal: any;
    const createdGoals: any[] = [];
    const goals = {
      get: () => currentGoal,
      create: (_agent: any, request: any) => {
        currentGoal = { id: 'goal-real-plan', revision: 1, objective: request.objective, phase: 'active', activation: 'armed' };
        createdGoals.push(currentGoal);
        return currentGoal;
      },
      resume: vi.fn(),
      complete: vi.fn(),
    };
    const routerCtx = {
      on: () => () => {},
      get: (name: string) => {
        if (name === 'goals') return goals;
        if (name === 'agents') return { get: (id: string) => id === sid ? { id, session: { header: { cwd: '' } } } : undefined };
        return undefined;
      },
    };
    const router = new FlowRouter(routerCtx as any, () => ({ tasksEnabled: true }) as any);
    const { supervisor, send, session, toolResult, cwdOf } = setup(true, router);
    const cwd = cwdOf('plan-parent-real');
    const s = session(sid, cwd);
    send(s, 'turn/start', { turn: 1 });
    send(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'proceed with this plan' }] });
    toolResult(sid, cwd, 'yapa_task_create', {
      title: parent.title, program: true, status: 'ready',
    }, { id: parent.id, created: true, status: 'pending' });
    const childTask = await getTask(child.id);
    toolResult(sid, cwd, 'yapa_task_create', {
      title: childTask?.title, status: 'ready',
    }, { id: child.id, created: true, status: 'pending' });
    send(s, 'todo/write', { todos: [{ content: 'Work the real plan', status: 'in_progress' }] });
    await supervisor.whenIdle();

    expect(supervisor.activeTaskId(sid)).toBe(parent.id);
    expect(router.flowForSession(sid)).toMatchObject({ kind: 'workstream', id: parent.id });
    expect(createdGoals).toHaveLength(1);
    expect(createdGoals[0].objective).toContain(parent.id);
    const tasks = await listTasks({ collection, includeComplete: true });
    expect(tasks.filter(t => t.metadata.created_by_actor === 'supervisor')).toHaveLength(0);
  });

  it('selects a workstream parent created by yapa_act plan.workstream', async () => {
    const collection = 'project-action-parent';
    const sid = 'sess-action-parent';
    const parent = await createTaskWithMetadata('Action-created plan parent', {
      program: true, created_by_session: sid, status: 'pending',
    }, collection);
    const child = await createTaskWithMetadata('Action-created plan child', {
      created_by_session: sid,
    }, collection);
    await addDependency(parent.id, child.id);
    const active = new Map<string, any>();
    const activated: string[] = [];
    const router = {
      flowForSession: (id: string) => active.get(id),
      activateParent: async (id: string, parentId: string) => {
        activated.push(parentId);
        active.set(id, { kind: 'workstream', id: parentId, title: parent.title, collection });
        return true;
      },
    };
    const { supervisor, toolResult, cwdOf } = setup(true, router);
    const cwd = cwdOf('action-parent');
    toolResult(sid, cwd, 'yapa_act', { action: 'plan.workstream' }, {
      status: 'done', parent_id: parent.id, collection,
    });
    await supervisor.whenIdle();
    expect(supervisor.activeTaskId(sid)).toBe(parent.id);
    expect(sessionParent(sid)).toBe(parent.id);
    expect(activated).toEqual([parent.id]);
  });

  it('adopts an active flow parent from a goal signal as the session scope, without claiming it or creating an umbrella', async () => {
    const cwd = join(dir, 'projects', 'flow-goal');
    mkdirSync(cwd, { recursive: true });
    const flow = await ensureWorkstreamFlow({ brief: BRIEF, collection: 'project-flow-goal', title: 'Goal-signal flow', key: 'sup-goal' });
    const { supervisor, send, session, toolResult } = setup();
    const s = session('sess-flow-goal', cwd);
    send(s, 'turn/start', { turn: 1 });
    send(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'work the flow' }] });
    toolResult('sess-flow-goal', cwd, 'create_goal', { objective: `Complete YAPA flow ${flow.parentId}` }, {});
    await supervisor.whenIdle();
    expect(supervisor.activeTaskId('sess-flow-goal')).toBe(flow.parentId);
    const parent = await getTask(flow.parentId);
    // A parent is the session's scope, never its claim, and claims no children.
    expect(parent?.metadata.status).toBe('pending');
    expect(parent?.metadata.claim).toBeUndefined();
    const tasks = await listTasks({ collection: 'project-flow-goal', includeComplete: true });
    expect(tasks).toHaveLength(4);
    expect(tasks.filter(t => t.metadata.created_by_actor === 'supervisor')).toHaveLength(0);
    expect(tasks.filter(t => Object.values(flow.final).includes(t.id)).every(t => t.metadata.status === 'pending')).toBe(true);
  });

  it('adopts an active flow parent from a todo signal and from a work signal without creating umbrellas', async () => {
    const todoCwd = join(dir, 'projects', 'flow-todo');
    const workCwd = join(dir, 'projects', 'flow-work');
    mkdirSync(todoCwd, { recursive: true });
    mkdirSync(workCwd, { recursive: true });
    const todoFlow = await ensureWorkstreamFlow({ brief: BRIEF, collection: 'project-flow-todo', title: 'Todo-signal flow', key: 'sup-todo' });
    const workFlow = await ensureWorkstreamFlow({ brief: BRIEF, collection: 'project-flow-work', title: 'Work-signal flow', key: 'sup-work' });
    const active = new Map([
      ['sess-flow-todo', { kind: 'workstream', id: todoFlow.parentId, title: todoFlow.title }],
      ['sess-flow-work', { kind: 'workstream', id: workFlow.parentId, title: workFlow.title }],
    ]);
    const { supervisor, send, session, fire } = setup(true, { flowForSession: id => active.get(id) });

    const todoSession = session('sess-flow-todo', todoCwd);
    send(todoSession, 'turn/start', { turn: 1 });
    send(todoSession, 'todo/write', { todos: [{ content: 'Do the child work', status: 'in_progress' }] });
    const workSession = session('sess-flow-work', workCwd);
    send(workSession, 'turn/start', { turn: 1 });
    // A mutating tool call triggers the work signal.
    fire('session/event', workSession, {
      type: 'tool/call',
      data: { callId: 'call-1', name: 'apply_patch', arguments: '{}' },
    });
    await supervisor.whenIdle();

    expect(supervisor.activeTaskId('sess-flow-todo')).toBe(todoFlow.parentId);
    expect(supervisor.activeTaskId('sess-flow-work')).toBe(workFlow.parentId);
    expect((await getTask(todoFlow.parentId))?.metadata.status).toBe('pending');
    expect((await getTask(workFlow.parentId))?.metadata.status).toBe('pending');
    expect((await listTasks({ collection: 'project-flow-todo', includeComplete: true }))
      .filter(t => t.metadata.created_by_actor === 'supervisor')).toHaveLength(0);
    expect((await listTasks({ collection: 'project-flow-work', includeComplete: true }))
      .filter(t => t.metadata.created_by_actor === 'supervisor')).toHaveLength(0);
  });

  it('resolves a goal naming a flow child to its parent, but ignores a flow parent from another collection', async () => {
    const cwd = join(dir, 'projects', 'flow-child');
    const otherCwd = join(dir, 'projects', 'flow-elsewhere');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(otherCwd, { recursive: true });
    const flow = await ensureWorkstreamFlow({ brief: BRIEF, collection: 'project-flow-child', title: 'Child-reference flow', key: 'sup-child' });
    const foreign = await ensureWorkstreamFlow({ brief: BRIEF, collection: 'project-flow-other', title: 'Foreign flow', key: 'sup-foreign' });
    const { supervisor, send, session, toolResult } = setup();

    const s = session('sess-flow-child', cwd);
    send(s, 'turn/start', { turn: 1 });
    send(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'work the docs child' }] });
    toolResult('sess-flow-child', cwd, 'create_goal', { objective: `Complete ${flow.final.documentation}` }, {});
    await supervisor.whenIdle();
    expect(supervisor.activeTaskId('sess-flow-child')).toBe(flow.parentId);

    const foreignSession = session('sess-flow-foreign', otherCwd);
    send(foreignSession, 'turn/start', { turn: 1 });
    send(foreignSession, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'work the foreign flow' }] });
    toolResult('sess-flow-foreign', otherCwd, 'create_goal', { objective: `Complete YAPA flow ${foreign.parentId}` }, {});
    await supervisor.whenIdle();
    expect(supervisor.activeTaskId('sess-flow-foreign')).not.toBe(foreign.parentId);
    expect((await getTask(foreign.parentId))?.metadata.claim?.session).not.toBe('sess-flow-foreign');
  });

  it('falls back to an umbrella for a closed flow parent and for non-workstream or missing router state', async () => {
    const closedCwd = join(dir, 'projects', 'flow-closed');
    mkdirSync(closedCwd, { recursive: true });
    const closedFlow = await ensureWorkstreamFlow({
      brief: BRIEF, collection: 'project-flow-closed', title: 'Closed flow', key: 'sup-closed',
    });
    for (const id of [closedFlow.final.documentation!, closedFlow.final.tests!, closedFlow.final.verification!]) {
      await updateTask(id, { status: 'complete' });
    }
    await updateTask(closedFlow.parentId, { status: 'complete' });
    const { supervisor, send, session, toolResult, cwdOf } = setup();
    const closedSid = 'sess-flow-closed';
    send(session(closedSid, closedCwd), 'turn/start', { turn: 1 });
    toolResult(closedSid, closedCwd, 'create_goal', { objective: `Complete YAPA flow ${closedFlow.parentId}` }, {});
    await supervisor.whenIdle();
    const closedPrimary = supervisor.activeTaskId(closedSid);
    expect(closedPrimary).toBeDefined();
    expect(closedPrimary).not.toBe(closedFlow.parentId);
    expect((await getTask(closedPrimary!))?.metadata.created_by_actor).toBe('supervisor');

    const routerCwd = cwdOf('flow-router-other');
    const routerFlow = await ensureWorkstreamFlow({
      brief: BRIEF, collection: 'project-flow-router-other', title: 'Router-other flow', key: 'sup-router-other',
    });
    const { supervisor: routerSupervisor, send: routerSend, session: routerSession, toolResult: routerResult } = setup(true, {
      flowForSession: id => id === 'sess-flow-router-other'
        ? { kind: 'other', id: routerFlow.parentId, title: routerFlow.title }
        : undefined,
    });
    routerSend(routerSession('sess-flow-router-other', routerCwd), 'turn/start', { turn: 1 });
    routerResult('sess-flow-router-other', routerCwd, 'create_goal', { objective: 'Ship a separate objective' }, {});
    await routerSupervisor.whenIdle();
    expect(routerSupervisor.activeTaskId('sess-flow-router-other')).toBeDefined();
    expect(routerSupervisor.activeTaskId('sess-flow-router-other')).not.toBe(routerFlow.parentId);
    expect((await getTask(routerSupervisor.activeTaskId('sess-flow-router-other')!))?.metadata.created_by_actor).toBe('supervisor');

    const noFlowCwd = cwdOf('flow-no-router');
    const { supervisor: noFlowSupervisor, toolResult: noFlowResult } = setup(true, { flowForSession: () => undefined });
    noFlowResult('sess-flow-no-router', noFlowCwd, 'create_goal', { objective: 'Ship another objective' }, {});
    await noFlowSupervisor.whenIdle();
    expect(noFlowSupervisor.activeTaskId('sess-flow-no-router')).toBeDefined();
    expect((await getTask(noFlowSupervisor.activeTaskId('sess-flow-no-router')!))?.metadata.created_by_actor).toBe('supervisor');
  });

  it('skips flow resolution in workContext when no router, goal or primary reference exists', async () => {
    const flowForSession = vi.fn(() => undefined);
    const { supervisor, send, session, cwdOf } = setup(true, { flowForSession });
    const sid = 'sess-no-flow-scan';
    const s = session(sid, cwdOf('no-flow-scan'));
    send(s, 'turn/start', { turn: 1 });
    send(s, 'todo/write', { todos: [{ content: 'Finished planning', status: 'completed' }] });
    await supervisor.whenIdle();
    flowReads.getWorkstreamFlow.mockClear();

    const ctx = await supervisor.workContext(sid);

    expect(ctx?.todos).toHaveLength(1);
    expect(ctx?.flow).toBeUndefined();
    expect(flowForSession).toHaveBeenCalledTimes(1);
    expect(flowReads.getWorkstreamFlow).not.toHaveBeenCalled();
  });

  it('tracks primarySource flow across tool release, goal close and session disposal', async () => {
    const releaseCwd = join(dir, 'projects', 'flow-source-release');
    mkdirSync(releaseCwd, { recursive: true });
    const releaseFlow = await ensureWorkstreamFlow({
      brief: BRIEF, collection: 'project-flow-source-release', title: 'Release flow', key: 'sup-source-release',
    });
    const { supervisor, send, session, toolResult, fire } = setup();
    const releaseSid = 'sess-flow-source-release';
    send(session(releaseSid, releaseCwd), 'turn/start', { turn: 1 });
    toolResult(releaseSid, releaseCwd, 'create_goal', { objective: `Complete YAPA flow ${releaseFlow.parentId}` }, {});
    await supervisor.whenIdle();
    expect(supervisor.activeTaskId(releaseSid)).toBe(releaseFlow.parentId);
    expect((supervisor as any).states.get(releaseSid)?.primarySource).toBe('flow');
    send(session(releaseSid, releaseCwd), 'tool/call', {
      name: 'yapa_task_update',
      arguments: JSON.stringify({ id: releaseFlow.parentId, status: 'pending' }),
    });
    expect(supervisor.activeTaskId(releaseSid)).toBeUndefined();
    expect((supervisor as any).states.get(releaseSid)?.primarySource).toBeUndefined();

    const disposeCwd = join(dir, 'projects', 'flow-source-dispose');
    mkdirSync(disposeCwd, { recursive: true });
    const disposeFlow = await ensureWorkstreamFlow({
      brief: BRIEF, collection: 'project-flow-source-dispose', title: 'Dispose flow', key: 'sup-source-dispose',
    });
    const disposeSid = 'sess-flow-source-dispose';
    send(session(disposeSid, disposeCwd), 'turn/start', { turn: 1 });
    toolResult(disposeSid, disposeCwd, 'create_goal', { objective: `Complete YAPA flow ${disposeFlow.parentId}` }, {});
    await supervisor.whenIdle();
    expect((supervisor as any).states.get(disposeSid)?.primarySource).toBe('flow');
    fire('session/disposed', session(disposeSid, disposeCwd));
    await supervisor.whenIdle();
    expect(supervisor.activeTaskId(disposeSid)).toBeUndefined();
    expect((await getTask(disposeFlow.parentId))?.metadata.status).toBe('pending');

    const closeCwd = join(dir, 'projects', 'flow-source-close');
    mkdirSync(closeCwd, { recursive: true });
    const closeFlow = await ensureWorkstreamFlow({
      brief: BRIEF, collection: 'project-flow-source-close', title: 'Close flow', key: 'sup-source-close',
    });
    const closeSid = 'sess-flow-source-close';
    send(session(closeSid, closeCwd), 'turn/start', { turn: 1 });
    toolResult(closeSid, closeCwd, 'create_goal', { objective: `Complete YAPA flow ${closeFlow.parentId}` }, {});
    await supervisor.whenIdle();
    expect((supervisor as any).states.get(closeSid)?.primarySource).toBe('flow');
    for (const id of [closeFlow.final.documentation!, closeFlow.final.tests!, closeFlow.final.verification!]) {
      await updateTask(id, { status: 'complete' });
    }
    toolResult(closeSid, closeCwd, 'update_goal', { action: 'complete' }, {});
    await supervisor.whenIdle();
    expect(supervisor.activeTaskId(closeSid)).toBeUndefined();
    expect((await getTask(closeFlow.parentId))?.metadata.status).toBe('complete');
  });

  it('claims an agent-created task when a file-changing tool starts work on it, not on creation (vuldin-780)', async () => {
    const { supervisor, toolResult, send, session, cwdOf, runTool } = setup();
    const cwd = cwdOf('adopt-one');
    const sid = 'sess-adopt';
    const s = session(sid, cwd);
    send(s, 'turn/start', { turn: 1 });
    const made = await createTaskWithMetadata('Fix the feed timeouts', { created_by_session: sid }, 'project-adopt-one');
    toolResult(sid, cwd, 'yapa_task_create', { title: 'Fix the feed timeouts' }, { id: made.id, created: true });
    await supervisor.whenIdle();
    expect(supervisor.activeTaskId(sid)).toBeUndefined();
    expect((await getTask(made.id))?.metadata.status).toBe('pending');

    // A read-only shell call is not work on it.
    send(s, 'tool/call', { name: 'bash', callId: 'c0', arguments: '{"command":"ls"}' });
    await supervisor.whenIdle();
    expect((await getTask(made.id))?.metadata.status).toBe('pending');

    expect((await runTool(sid, cwd, 'apply_patch')).pre.kind).toBe('allow');
    await supervisor.whenIdle();
    expect((await getTask(made.id))?.metadata.status).toBe('in_progress');
    expect(supervisor.activeTaskId(sid)).toBe(made.id);
    expect(String((await getTask(made.id))?.metadata.tags)).not.toContain('supervisor');
  });

  it('does not claim follow-up tasks created after the work, in that turn or later ones (vuldin-780)', async () => {
    const { supervisor, toolResult, send, session, cwdOf } = setup();
    const cwd = cwdOf('followups');
    const sid = 'sess-followups';
    const s = session(sid, cwd);
    send(s, 'turn/start', { turn: 1 });
    send(s, 'tool/call', { name: 'edit', callId: 'e1', arguments: '{}' });
    const a = await createTaskWithMetadata('Follow-up one', { created_by_session: sid }, 'project-followups');
    toolResult(sid, cwd, 'yapa_task_create', { title: 'Follow-up one' }, { id: a.id, created: true });
    const b = await createTaskWithMetadata('Follow-up two', { created_by_session: sid }, 'project-followups');
    toolResult(sid, cwd, 'yapa_task_create', { title: 'Follow-up two' }, { id: b.id, created: true });
    send(s, 'tool/call', { name: 'bash', callId: 'b1', arguments: '{"command":"git status"}' });
    await supervisor.whenIdle();
    expect((await getTask(a.id))?.metadata.status).toBe('pending');
    expect((await getTask(b.id))?.metadata.status).toBe('pending');

    // A later turn's plan for other work does not pick up the old backlog.
    send(s, 'turn/start', { turn: 2 });
    send(s, 'todo/write', { todos: [{ content: 'Unrelated next piece of work', status: 'in_progress' }] });
    await supervisor.whenIdle();
    expect((await getTask(a.id))?.metadata.status).toBe('pending');
    expect((await getTask(b.id))?.metadata.status).toBe('pending');
  });

  it('treats several tasks filed in one turn as a plan: a goal claims none of them, only a task the goal names (vuldin-872)', async () => {
    const { supervisor, toolResult, send, session, cwdOf } = setup();
    const cwd = cwdOf('plan-filed');
    const sid = 'sess-plan-filed';
    const s = session(sid, cwd);
    send(s, 'turn/start', { turn: 1 });
    const named = await createTaskWithMetadata('The work at hand', { status: 'pending', value: 'v', acceptance: 'a', size_hint: '<= 1 day' }, 'project-plan-filed');
    const later: string[] = [];
    for (const title of ['Child filed for later', 'Another child filed for later']) {
      const made = await createTaskWithMetadata(title, { created_by_session: sid }, 'project-plan-filed');
      toolResult(sid, cwd, 'yapa_task_create', { title }, { id: made.id, created: true });
      later.push(made.id);
    }
    toolResult(sid, cwd, 'create_goal', { objective: `Finish ${named.id}, then the children ${later.join(' and ')}` }, {});
    await supervisor.whenIdle();
    expect(supervisor.activeTaskId(sid)).toBe(named.id);
    expect((await getTask(named.id))?.metadata.status).toBe('in_progress');
    for (const id of later) expect((await getTask(id))?.metadata.status).toBe('pending');
  });

  it('claims the session task before a state-changing shell command, but not before a read-only one (vuldin-872)', async () => {
    const { supervisor, toolResult, send, session, cwdOf, runTool } = setup();
    const cwd = cwdOf('shell-gate');
    const sid = 'sess-shell-gate';
    send(session(sid, cwd), 'turn/start', { turn: 1 });
    const made = await createTaskWithMetadata('Land the branch', { created_by_session: sid }, 'project-shell-gate');
    toolResult(sid, cwd, 'yapa_task_create', { title: 'Land the branch' }, { id: made.id, created: true });
    await supervisor.whenIdle();
    await runTool(sid, cwd, 'bash', { command: 'git status && git log --oneline -3' });
    await supervisor.whenIdle();
    expect((await getTask(made.id))?.metadata.status).toBe('pending');
    expect((await runTool(sid, cwd, 'bash', { command: 'git add -A && git commit -m "land it"' })).pre.kind).toBe('allow');
    await supervisor.whenIdle();
    expect((await getTask(made.id))?.metadata.status).toBe('in_progress');
  });

  it('denies file changes in a spec-governed project with no claimable task by default, and warns only in explicit warn mode', async () => {
    const { supervisor, send, session, cwdOf, runTool } = setup();
    const cwd = cwdOf('gate-spec');
    const sid = 'sess-gate';
    await installBaselineProjectSpec('project-gate-spec');
    send(session(sid, cwd), 'turn/start', { turn: 1 });
    const denied = await runTool(sid, cwd, 'edit');
    expect(denied.pre).toMatchObject({ kind: 'deny', reason: expect.stringMatching(/not covered by a task claim/) });
    expect(denied.post.additionalContexts).toBeUndefined();
    // Read tools are never gated.
    const read = await runTool(sid, cwd, 'read');
    expect(read.pre.kind).toBe('allow');
    expect(read.post.additionalContexts).toBeUndefined();
    expect((await runTool(sid, cwd, 'bash', { command: 'git status --short' })).pre.kind).toBe('allow');

    const previous = getConfig();
    setConfig({ ...previous, CLAIM_GATE: 'warn' });
    try {
      const first = await runTool(sid, cwd, 'edit');
      expect(first.pre.kind).toBe('allow');
      const warning = first.post.additionalContexts?.[0]?.content?.[0]?.text as string;
      expect(warning).toMatch(/not covered by a task claim/);
      // One warning per turn, not one per edit.
      expect((await runTool(sid, cwd, 'write')).post.additionalContexts).toBeUndefined();
    } finally {
      setConfig(previous);
    }
    await supervisor.whenIdle();
  });

  it('holds file changes during batch revalidation even while the session holds a claim', async () => {
    const { supervisor, toolResult, send, session, cwdOf, runTool } = setup();
    const cwdName = 'gate-revalidation';
    const project = `project-${cwdName}`;
    const cwd = cwdOf(cwdName);
    const sid = 'sess-gate-revalidation';
    const task = await createTaskWithMetadata('Work while revalidating', { created_by_session: sid, status: 'pending' }, project);
    send(session(sid, cwd), 'turn/start', { turn: 1 });
    toolResult(sid, cwd, 'yapa_task_create', { title: 'Work while revalidating' }, { id: task.id, created: true });
    await supervisor.whenIdle();
    expect((await runTool(sid, cwd, 'edit')).pre.kind).toBe('allow');
    await supervisor.whenIdle();
    expect((await getTask(task.id))?.metadata.status).toBe('in_progress');

    beginSpecRevalidation({ collection: project, batchId: 'vuldin-test-hold' });
    try {
      const denied = await runTool(sid, cwd, 'edit');
      expect(denied.pre).toMatchObject({
        kind: 'deny', reason: expect.stringContaining('vuldin-test-hold'),
      });
      const deniedCommand = await runTool(sid, cwd, 'bash', { command: 'git commit -m hold' });
      expect(deniedCommand.pre).toMatchObject({
        kind: 'deny', reason: expect.stringContaining('vuldin-test-hold'),
      });
    } finally {
      endSpecRevalidation(project, 'vuldin-test-hold');
    }
    expect((await runTool(sid, cwd, 'edit')).pre.kind).toBe('allow');
  });

  it('claims the active flow-router change task before the first file-changing tool', async () => {
    const cwdName = 'change-flow-claim';
    const sid = 'sess-change-flow-claim';
    const flowTask = await createTaskWithMetadata('Fix the declared-workspace routing', {
      status: 'pending',
      flow_kind: 'change',
      flow_key: 'sess-change-flow-claim',
      value: 'v', acceptance: 'a', size_hint: 'small',
    }, `project-${cwdName}`);
    const { supervisor, send, session, runTool, cwdOf } = setup(true, {
      flowForSession: id => id === sid ? { kind: 'change', id: flowTask.id, title: flowTask.content } : undefined,
    });
    const cwd = cwdOf(cwdName);
    const s = session(sid, cwd);
    send(s, 'turn/start', { turn: 1 });
    await supervisor.whenIdle();
    expect((await getTask(flowTask.id))?.metadata.status).toBe('pending');
    expect((await runTool(sid, cwd, 'apply_patch')).pre.kind).toBe('allow');
    await supervisor.whenIdle();
    const claimed = await getTask(flowTask.id);
    expect(claimed?.metadata.status).toBe('in_progress');
    expect((claimed?.metadata.claim as any)?.session).toBe(sid);
  });

  it('leaves the review step pending for the task-specific YAPA review task', async () => {
    const cwdName = 'observed-review-step';
    const sid = 'sess-observed-review';
    const task = await createTaskWithMetadata('Review the change', {
      required_steps: [{
        id: 'review', label: 'Independent review passed', required: true, status: 'pending',
      }],
    }, `project-${cwdName}`);
    const { supervisor, send, session, toolResult, cwdOf } = setup();
    const cwd = cwdOf(cwdName);
    const s = session(sid, cwd);
    send(s, 'turn/start', { turn: 1 });
    send(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: `Complete ${task.id}` }] });
    toolResult(sid, cwd, 'create_goal', { objective: `Complete ${task.id}` }, {});
    await supervisor.whenIdle();
    expect(supervisor.activeTaskId(sid)).toBe(task.id);
    toolResult(sid, cwd, 'local_review', {}, {});
    await supervisor.whenIdle();
    const reviewed = (await getTask(task.id))?.metadata.required_steps as Array<{ id: string; status: string }>;
    expect(reviewed.find(step => step.id === 'review')).toMatchObject({ status: 'pending' });
  });

  it('leaves rule steps to YAPA-executed integration results', async () => {
    const project = 'project-observed-command';
    await publishRules(project, [{
      id: 'test-rule', kind: 'command', mode: 'block', trigger: 'integration',
      command: 'npm', args: ['test'], timeoutMs: 1000,
    }]);
    const spec = await getActiveProjectSpec(project);
    const task = await createTaskWithMetadata('Run the project tests', {
      spec_check: {
        revision: spec!.id, outcome: 'conforms', clauses: ['SCOPE-2'],
        rationale: 'test fixture', assessor: 'agent:test', assessed_at: 1_800_000_000,
      },
      required_steps: [{
        id: 'rule:test-rule', label: 'Project rule test-rule passed', required: true, status: 'pending',
      }],
    }, project);
    const cwdName = 'observed-command';
    const sid = 'sess-observed-command';
    const { supervisor, send, session, toolResult, cwdOf } = setup();
    const cwd = cwdOf(cwdName);
    const s = session(sid, cwd);
    send(s, 'turn/start', { turn: 1 });
    send(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: `Complete ${task.id}` }] });
    toolResult(sid, cwd, 'create_goal', { objective: `Complete ${task.id}` }, {});
    await supervisor.whenIdle();
    toolResult(sid, cwd, 'bash', { command: 'npm test' }, {});
    await supervisor.whenIdle();
    const steps = (await getTask(task.id))?.metadata.required_steps as Array<{ id: string; status: string }>;
    expect(steps.find(step => step.id === 'rule:test-rule')).toMatchObject({ status: 'pending' });
  });

  it('keeps an agent-created task as primary instead of adopting an active flow parent on a later signal', async () => {
    const cwd = join(dir, 'projects', 'flow-agent');
    mkdirSync(cwd, { recursive: true });
    const flow = await ensureWorkstreamFlow({ brief: BRIEF, collection: 'project-flow-agent', title: 'Agent task flow', key: 'sup-agent' });
    const sid = 'sess-flow-agent';
    const { supervisor, toolResult, send, session } = setup(true, {
      flowForSession: id => id === sid ? { kind: 'workstream', id: flow.parentId, title: flow.title } : undefined,
    });
    send(session(sid, cwd), 'turn/start', { turn: 1 });
    const made = await createTaskWithMetadata('Agent-created child', { created_by_session: sid }, 'project-flow-agent');
    toolResult(sid, cwd, 'yapa_task_create', { title: 'Agent-created child' }, { id: made.id, created: true, status: 'pending' });
    await supervisor.whenIdle();
    expect(supervisor.activeTaskId(sid)).toBeUndefined();

    send(session(sid, cwd), 'todo/write', { todos: [{ content: 'work the child', status: 'in_progress' }] });
    await supervisor.whenIdle();
    expect(supervisor.activeTaskId(sid)).toBe(made.id);
    expect((await getTask(made.id))?.metadata.status).toBe('in_progress');
    expect((await listTasks({ collection: 'project-flow-agent', includeComplete: true }))
      .filter(t => t.metadata.created_by_actor === 'supervisor')).toHaveLength(0);
  });

  it('does not adopt a proposed intake task returned by yapa_task_create', async () => {
    const { supervisor, toolResult, session, cwdOf } = setup();
    const cwd = cwdOf('proposed-one');
    const sid = 'sess-proposed';
    const made = await createTaskWithMetadata('A proposal awaiting triage', {
      status: 'proposed', created_by_session: sid, created_by_actor: 'agent',
    }, 'project-proposed-one');
    toolResult(sid, cwd, 'yapa_task_create', { title: made.metadata.title, status: 'proposed' }, {
      id: made.id, title: made.metadata.title, created: true, status: 'proposed',
    });
    await supervisor.whenIdle();
    expect(supervisor.activeTaskId(sid)).toBeUndefined();
    expect((await getTask(made.id))?.metadata.status).toBe('proposed');
  });

  it('does not invent an umbrella from a mutating tool alone', async () => {
    const { supervisor, send, session, cwdOf } = setup();
    const sid = 'sess-notask';
    const s = session(sid, cwdOf('notask-one'));
    send(s, 'turn/start', { turn: 1 });
    send(s, 'tool/call', { name: 'apply_patch', callId: 'c1', arguments: '{"input":"*** Begin Patch"}' });
    await supervisor.whenIdle();
    expect(supervisor.activeTaskId(sid)).toBeUndefined();
    expect((await listTasks({ collection: 'project-notask-one' })).filter(t => t.metadata.created_by_session === sid)).toEqual([]);
  });

  it('uses a goal to create the umbrella and closes it through verification when the goal completes', async () => {
    const previous = getConfig();
    setConfig({ ...previous, TASK_VERIFICATION_STRICT: true });
    try {
      const { supervisor, toolResult, cwdOf } = setup();
      const sid = 'sess-goal';
      const cwd = cwdOf('goal-one');
      toolResult(sid, cwd, 'create_goal', { objective: 'Ship the unified feed' }, {});
      await supervisor.whenIdle();
      const id = supervisor.activeTaskId(sid);
      expect(id).toBeDefined();
      expect((await getTask(id!))?.metadata).toMatchObject({ status: 'in_progress', title: 'Ship the unified feed' });
      expect(await supervisor.workContext(sid).then(c => c?.goal?.objective)).toBe('Ship the unified feed');

      toolResult(sid, cwd, 'update_goal', { action: 'complete' }, {});
      await supervisor.whenIdle();
      const done = await getTask(id!);
      expect(done?.metadata).toMatchObject({ status: 'complete', resolution: 'done', close_reason: 'Goal completed.' });
      expect(done?.metadata.verifying_at).toEqual(expect.any(Number));
      expect(done?.metadata.evidence).toBe('Goal completed.');
      expect(supervisor.activeTaskId(sid)).toBeUndefined();
    } finally {
      setConfig(previous);
    }
  });

  it('releases the session claim on unfinished owned work when the session ends', async () => {
    const { supervisor, send, session, cwdOf, fire } = setup();
    const sid = 'sess-end';
    const s = session(sid, cwdOf('end-one'));
    send(s, 'turn/start', { turn: 1 });
    send(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Track a long deployment' }] });
    send(s, 'todo/write', { todos: [{ content: 'Do the work', status: 'in_progress' }] });
    await supervisor.whenIdle();
    const id = supervisor.activeTaskId(sid)!;
    expect((await getTask(id))?.metadata.status).toBe('in_progress');

    fire('session/disposed', s);
    await supervisor.whenIdle();
    const after = await getTask(id);
    expect(after?.metadata.status).toBe('pending');
    expect(String(after?.metadata.notes)).toContain('returned this task to ready');
    expect((await claimsFor(after!.collection))?.get(id)).toBeUndefined();
  });

  it('releases a task this session claimed but did not create or adopt', async () => {
    const { supervisor, send, session, cwdOf, fire } = setup();
    const sid = 'sess-end-claimed';
    const cwd = cwdOf('end-claimed');
    const task = await createTaskWithMetadata('claimed by this session, created elsewhere', {}, 'project-end-claimed');
    await updateTask(task.id, { status: 'in_progress' }, { session: sid });
    const s = session(sid, cwd);
    send(s, 'turn/start', { turn: 1 });
    fire('session/disposed', s);
    await supervisor.whenIdle();
    expect((await getTask(task.id))?.metadata.status).toBe('pending');
    expect((await claimsFor('project-end-claimed'))?.get(task.id)).toBeUndefined();
  });

  it('leaves a paused in-progress task at its stage when the session ends', async () => {
    const { supervisor, send, session, cwdOf, fire } = setup();
    const sid = 'sess-end-paused';
    const task = await createTaskWithMetadata('paused at in progress', {
      status: 'pending',
      value: 'worth doing',
      acceptance: 'the check passes',
      size_hint: 'small',
      created_by_session: sid,
    }, 'project-end-paused');
    const started = await updateTask(task.id, { status: 'in_progress' }, { session: sid });
    expect(started.claim?.kind).toBe('granted');
    await updateTask(task.id, { paused: true, blockedReason: 'waiting on a person' }, { session: sid });
    const s = session(sid, cwdOf('end-paused'));
    send(s, 'turn/start', { turn: 1 });
    fire('session/disposed', s);
    await supervisor.whenIdle();
    expect((await getTask(task.id))?.metadata).toMatchObject({
      status: 'in_progress', paused: true,
    });
  });

  it('starts a fresh umbrella when the previous primary was already closed', async () => {
    const { supervisor, send, session, cwdOf } = setup();
    const sid = 'sess-reopen-umbrella';
    const s = session(sid, cwdOf('reopen-one'));
    send(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Track a multi-phase job' }] });
    send(s, 'todo/write', { todos: [{ content: 'Phase one', status: 'in_progress' }] });
    await supervisor.whenIdle();
    const first = supervisor.activeTaskId(sid)!;
    await closeTask(first, { resolution: 'done' }, { session: 'someone-else', actor: 'agent' });
    send(s, 'todo/write', { todos: [{ content: 'Phase two', status: 'pending' }] });
    await supervisor.whenIdle();
    const second = supervisor.activeTaskId(sid);
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
    expect((await getTask(second!))?.metadata.status).toBe('in_progress');
  });

  it('adopts and claims an existing open task named explicitly in the user prompt', async () => {
    const { supervisor, send, session, cwdOf } = setup();
    const sid = 'sess-prompt-match';
    const cwd = cwdOf('prompt-match');
    const matched = await createTaskWithMetadata('Restart DSH and verify the task supervisor live', { tags: ['needs-human'] }, 'project-prompt-match');
    const s = session(sid, cwd);
    send(s, 'turn/start', { turn: 1 });
    send(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: `continue ${matched.id}` }] });
    await supervisor.whenIdle();
    expect(supervisor.activeTaskId(sid)).toBe(matched.id);
    expect((await getTask(matched.id))?.metadata.status).toBe('in_progress');
    expect((await claimsFor('project-prompt-match'))?.get(matched.id)?.holder.session).toBe(sid);
    const ctx = await supervisor.workContext(sid);
    expect(ctx?.tasks?.some(t => t.id === matched.id && t.primary === true)).toBe(true);
  });

  it('adopts a strong semantic match without an explicit task id', async () => {
    const { supervisor, send, session, cwdOf } = setup();
    const sid = 'sess-prompt-strong';
    const cwd = cwdOf('prompt-strong');
    const matched = await createTaskWithMetadata('Restart DSH and verify the task supervisor live', {}, 'project-prompt-strong');
    const s = session(sid, cwd);
    send(s, 'turn/start', { turn: 1 });
    send(s, 'user/message', {
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'Restart DSH and verify the task supervisor live' }],
    });
    await supervisor.whenIdle();
    expect(supervisor.activeTaskId(sid)).toBe(matched.id);
    expect((await getTask(matched.id))?.metadata.status).toBe('in_progress');
  });

  it('does not adopt the generic prompt that falsely claimed vuldin-221', async () => {
    const { supervisor, send, session, cwdOf } = setup();
    const sid = 'sess-prompt-generic';
    const cwd = cwdOf('prompt-generic');
    const matched = await createTaskWithMetadata(
      "Fix or report YAPA's git install from the DSH Discover index (missing packages/dsh/dist)",
      {},
      'project-prompt-generic',
    );
    const s = session(sid, cwd);
    send(s, 'turn/start', { turn: 1 });
    send(s, 'user/message', {
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'proceed (just restarted dsh to make sure that was not related or causing the issue)' }],
    });
    await supervisor.whenIdle();
    expect(supervisor.activeTaskId(sid)).toBeUndefined();
    expect((await getTask(matched.id))?.metadata.status).toBe('pending');
  });

  it('does not adopt a task merely mentioned in a question', async () => {
    const { supervisor, send, session, cwdOf } = setup();
    const sid = 'sess-prompt-question';
    const cwd = cwdOf('prompt-question');
    const task = await createTaskWithMetadata('Investigate the feed timeout', {}, 'project-prompt-question');
    const s = session(sid, cwd);
    send(s, 'turn/start', { turn: 1 });
    send(s, 'user/message', {
      source: { kind: 'user' },
      content: [{ type: 'text', text: `What is ${task.id} about?` }],
    });
    await supervisor.whenIdle();
    expect(supervisor.activeTaskId(sid)).toBeUndefined();
    expect((await getTask(task.id))?.metadata.status).toBe('pending');
  });

  it('does not adopt an open task from the generated review prompt', async () => {
    const { supervisor, send, session, cwdOf } = setup();
    const sid = 'sess-review-prompt';
    const cwd = cwdOf('review-prompt');
    const task = await createTaskWithMetadata('A task for review prompt coverage', {}, 'project-review-prompt');
    const s = session(sid, cwd);
    send(s, 'turn/start', { turn: 1 });
    send(s, 'user/message', {
      source: { kind: 'user' },
      content: [{ type: 'text', text: taskReviewPrompt(task.id) }],
    });
    await supervisor.whenIdle();
    expect(supervisor.activeTaskId(sid)).toBeUndefined();
    expect((await getTask(task.id))?.metadata.status).toBe('pending');
  });

  it('drops the primary when an explicit update releases its task', async () => {
    const { supervisor, send, session, cwdOf } = setup();
    const sid = 'sess-prompt-release';
    const cwd = cwdOf('prompt-release');
    const matched = await createTaskWithMetadata('Investigate the feed timeout', {}, 'project-prompt-release');
    const s = session(sid, cwd);
    send(s, 'turn/start', { turn: 1 });
    send(s, 'user/message', {
      source: { kind: 'user' },
      content: [{ type: 'text', text: `continue ${matched.id}` }],
    });
    await supervisor.whenIdle();
    expect(supervisor.activeTaskId(sid)).toBe(matched.id);

    send(s, 'tool/call', {
      name: 'yapa_task_update',
      callId: 'release-1',
      arguments: JSON.stringify({ id: matched.id, status: 'pending' }),
    });
    await updateTask(matched.id, { status: 'pending' }, { session: sid, actor: 'agent' });
    send(s, 'tool/call', {
      name: 'apply_patch',
      callId: 'work-after-release',
      arguments: JSON.stringify({ input: '*** Begin Patch' }),
    });
    await supervisor.whenIdle();

    expect(supervisor.activeTaskId(sid)).toBeUndefined();
    expect((await getTask(matched.id))?.metadata.status).toBe('pending');
  });

  it('closes an explicitly referenced existing task from captured work evidence', async () => {
    const { supervisor, send, session, cwdOf } = setup();
    const sid = 'sess-prompt-close';
    const cwd = cwdOf('prompt-close');
    const matched = await createTaskWithMetadata('Restart DSH and verify the task supervisor live', {}, 'project-prompt-close');
    const s = session(sid, cwd);
    send(s, 'turn/start', { turn: 1 });
    const prompt = `continue ${matched.id}`;
    send(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] });
    await supervisor.whenIdle();
    expect(supervisor.activeTaskId(sid)).toBe(matched.id);

    const r = await captureTurn(
      {
        collection: 'project-prompt-close', sessionId: sid, turn: 1,
        userText: prompt,
        assistantText: 'The restart and task supervisor live checks passed.',
        workContext: await supervisor.workContext(sid),
      },
      { maxMemories: 3, maxSalience: 2, dedupeDistance: 0.25, tasksEnabled: true, trackWork: true, maxTasks: 5, taskDedupeDistance: 0.05 },
      {
        followThrough: vi.fn(async () => ({ judged: 0, changes: [] })) as any,
        extractTurn: vi.fn(async () => ({
          memories: [], tasks: [],
          work: [{ title: 'Restart DSH and verify the task supervisor live', state: 'done', certain: true, evidence: 'restart and live checks passed', task_id: matched.id }],
        })) as any,
      },
    );
    expect(r.work?.closed).toEqual([matched.id]);
    expect((await getTask(matched.id))?.metadata).toMatchObject({
      status: 'complete', resolution: 'done', close_reason: 'restart and live checks passed',
    });
  });

  it('does not auto-close a task created in the same turn from a certain primary verdict', async () => {
    const { supervisor, toolResult, send, session, cwdOf } = setup();
    const sid = 'sess-created-turn';
    const cwd = cwdOf('created-turn');
    const collection = 'project-created-turn';
    const s = session(sid, cwd);
    send(s, 'turn/start', { turn: 1 });
    const made = await createTaskWithMetadata('Fix the feed timeouts', { created_by_session: sid }, collection);
    toolResult(sid, cwd, 'yapa_task_create', { title: 'Fix the feed timeouts' }, { id: made.id, created: true });
    await supervisor.whenIdle();
    // Created this turn, not yet worked: not the session's primary.
    expect(supervisor.activeTaskId(sid)).toBeUndefined();
    const workContext = await supervisor.workContext(sid);
    expect(workContext?.tasks?.find(t => t.id === made.id)).toMatchObject({ createdThisTurn: true });

    const r = await captureTurn(
      {
        collection, sessionId: sid, turn: 1,
        userText: 'recommend next steps',
        assistantText: 'Filed the follow-up task.',
        workContext,
      },
      { maxMemories: 3, maxSalience: 2, dedupeDistance: 0.25, tasksEnabled: true, trackWork: true, maxTasks: 5, taskDedupeDistance: 0.05 },
      {
        followThrough: vi.fn(async () => ({ judged: 0, changes: [] })) as any,
        extractTurn: vi.fn(async () => ({
          memories: [], tasks: [],
          work: [{ title: 'File the follow-up task', state: 'done', certain: true, evidence: 'created the task', task_id: made.id }],
          primary: { done: true, certain: true, evidence: 'created the task' },
        })) as any,
      },
    );
    expect(r.work?.closed).toEqual([]);
    expect((await getTask(made.id))?.metadata.status).not.toBe('complete');
    send(s, 'turn/start', { turn: 2 });
    expect((await supervisor.workContext(sid, 1))?.tasks?.find(t => t.id === made.id)?.createdThisTurn).toBe(true);
    expect((await supervisor.workContext(sid, 2))?.tasks?.find(t => t.id === made.id)?.createdThisTurn).toBeUndefined();
  });

  it('ignores supervisor completion and task creation from a bookkeeping-only turn', async () => {
    const { supervisor, send, session, cwdOf } = setup();
    const sid = 'sess-bookkeeping-only';
    const cwd = cwdOf('bookkeeping-only');
    const collection = 'project-bookkeeping-only';
    const primary = await createTaskWithMetadata('Plan adding Yapa to the sidebar', {}, collection);
    const s = session(sid, cwd);

    // The task is adopted in turn 1, so it predates the bookkeeping-only turn.
    send(s, 'turn/start', { turn: 1 });
    send(s, 'user/message', {
      source: { kind: 'user' }, content: [{ type: 'text', text: `continue ${primary.id}` }],
    });
    await supervisor.whenIdle();
    expect(supervisor.activeTaskId(sid)).toBe(primary.id);

    send(s, 'turn/start', { turn: 2 });
    send(s, 'user/message', {
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'amend the plan notes; we also need sidebar keyboard shortcuts' }],
    });
    send(s, 'tool/call', {
      name: 'yapa_task_update', callId: 'notes-1',
      arguments: JSON.stringify({ id: primary.id, notes: 'amended the plan notes and acceptance' }),
    });
    send(s, 'tool/call', {
      name: 'yapa_journal_append', callId: 'journal-1',
      arguments: JSON.stringify({ entry: 'recorded the plan amendment' }),
    });
    await supervisor.whenIdle();

    const workContext = await supervisor.workContext(sid);
    expect(workContext?.tools?.map(t => t.name)).toEqual(
      expect.arrayContaining(['yapa_task_update', 'yapa_journal_append']),
    );
    expect(workContext?.bookkeepingOnly).toBe(true);
    expect(workContext?.tasks?.find(t => t.id === primary.id)).toMatchObject({ primary: true });

    const r = await captureTurn(
      {
        collection, sessionId: sid, turn: 2,
        userText: 'amend the plan notes; we also need sidebar keyboard shortcuts',
        assistantText: 'Amended the plan notes and recorded the keyboard shortcut follow-up in the journal.',
        workContext,
      },
      { maxMemories: 3, maxSalience: 2, dedupeDistance: 0.25, tasksEnabled: true, trackWork: true, maxTasks: 5, taskDedupeDistance: 0.05 },
      {
        followThrough: vi.fn(async () => ({ judged: 0, changes: [] })) as any,
        extractTurn: vi.fn(async () => ({
          memories: [],
          tasks: [{
            title: 'Add sidebar keyboard shortcuts',
            notes: 'The owner asked for them while reviewing the plan.',
            requested: true, tags: ['ui'],
          }],
          work: [{ title: 'Amend the plan notes', state: 'done', certain: true, evidence: 'notes amended', tags: [] }],
          primary: { done: true, certain: true, evidence: 'notes amended' },
        })) as any,
      },
    );
    expect(r.work).toBeUndefined();
    expect(r.tasks?.map(t => t.title)).toEqual(['Add sidebar keyboard shortcuts']);
    expect((await getTask(primary.id))?.metadata.status).toBe('in_progress');
    expect(await listTasks({ collection, includeComplete: true })).toHaveLength(2);
  });

  it('classifies a long turn by its full tool activity when the visible tail is bookkeeping', async () => {
    const { supervisor, send, session, cwdOf } = setup();
    const cwd = cwdOf('long-tool-trace');
    const s = session('sess-long-tool-trace', cwd);
    send(s, 'turn/start', { turn: 1 });
    send(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'do the work' }] });
    send(s, 'tool/call', {
      name: 'apply_patch', callId: 'work-1', arguments: JSON.stringify({ input: '*** Begin Patch' }),
    });
    for (let i = 0; i < 45; i++) {
      send(s, 'tool/call', {
        name: 'yapa_journal_append', callId: `journal-${i}`,
        arguments: JSON.stringify({ entry: `note ${i}` }),
      });
    }
    await supervisor.whenIdle();
    const workContext = await supervisor.workContext('sess-long-tool-trace');
    expect(workContext?.bookkeepingOnly).toBe(false);
    expect(workContext?.tools?.some(t => t.name === 'apply_patch')).toBe(false);
    expect(workContext?.tools?.length).toBeLessThanOrEqual(40);
  });

  it('does not create ledger work for a bookkeeping-only turn with no primary task', async () => {
    const { supervisor, send, session, cwdOf } = setup();
    const sid = 'sess-bookkeeping-no-primary';
    const cwd = cwdOf('bookkeeping-no-primary');
    const collection = 'project-bookkeeping-no-primary';
    const s = session(sid, cwd);
    send(s, 'turn/start', { turn: 1 });
    send(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'amend the task notes' }] });
    send(s, 'tool/call', {
      name: 'yapa_task_update', callId: 'notes-1',
      arguments: JSON.stringify({ id: 'some-task', notes: 'amended the notes' }),
    });
    send(s, 'tool/call', {
      name: 'yapa_journal_append', callId: 'journal-1',
      arguments: JSON.stringify({ entry: 'recorded the note amendment' }),
    });
    await supervisor.whenIdle();

    const workContext = await supervisor.workContext(sid);
    expect(workContext?.tools?.map(t => t.name)).toEqual(
      expect.arrayContaining(['yapa_task_update', 'yapa_journal_append']),
    );
    expect(workContext?.bookkeepingOnly).toBe(true);
    expect(workContext?.tasks?.some(t => t.primary)).toBeFalsy();

    const r = await captureTurn(
      {
        collection, sessionId: sid, turn: 1,
        userText: 'amend the task notes',
        assistantText: 'Amended the task notes and recorded it in the journal.',
        workContext,
      },
      { maxMemories: 3, maxSalience: 2, dedupeDistance: 0.25, tasksEnabled: true, trackWork: true, maxTasks: 5, taskDedupeDistance: 0.05 },
      {
        followThrough: vi.fn(async () => ({ judged: 0, changes: [] })) as any,
        extractTurn: vi.fn(async () => ({
          memories: [], tasks: [],
          work: [{ title: 'Amend the task notes', state: 'done', certain: true, evidence: 'notes amended', tags: [] }],
        })) as any,
      },
    );
    expect(r.work).toBeUndefined();
    expect(await listTasks({ collection, includeComplete: true })).toEqual([]);
  });

  it('does not build task work context for read-only tools without session work', async () => {
    const { supervisor, send, session, cwdOf } = setup();
    const cwd = cwdOf('read-only-tools');
    const s = session('sess-read-only-tools', cwd);
    send(s, 'turn/start', { turn: 1 });
    send(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'look around the project' }] });
    send(s, 'tool/call', {
      name: 'read', callId: 'read-1', arguments: JSON.stringify({ file_path: 'README.md' }),
    });
    await supervisor.whenIdle();
    expect(await supervisor.workContext('sess-read-only-tools')).toBeUndefined();
  });

  it('resumes the session\'s own claimed in-progress task after a restart, before prompt matching', async () => {
    const { supervisor, send, session, cwdOf } = setup();
    const sid = 'sess-resume';
    const cwd = cwdOf('resume-one');
    const collection = 'project-resume-one';
    const task = await createTaskWithMetadata('Restart DSH and verify the task supervisor live', {}, collection);
    await updateTask(task.id, { status: 'in_progress' }, { session: sid });
    const s = session(sid, cwd);
    send(s, 'turn/start', { turn: 1 });
    // Deliberately too short to match the title semantically: the live claim
    // is what identifies the session's task.
    send(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'just restarted' }] });
    await supervisor.whenIdle();
    expect(supervisor.activeTaskId(sid)).toBe(task.id);
    expect((await getTask(task.id))?.metadata.status).toBe('in_progress');
    expect((await claimsFor(collection))?.get(task.id)?.holder.session).toBe(sid);
    expect((await supervisor.workContext(sid))?.tasks?.some(t => t.id === task.id)).toBe(true);
  });

  it('does not create a fresh umbrella from a completed todo list after the agent task closed', async () => {
    const { supervisor, toolResult, send, session, cwdOf } = setup();
    const sid = 'sess-todo-done';
    const cwd = cwdOf('todo-done');
    const collection = 'project-todo-done';
    const task = await createTaskWithMetadata('Agent finished task', { created_by_session: sid }, collection);
    const s = session(sid, cwd);
    send(s, 'turn/start', { turn: 8 });
    toolResult(sid, cwd, 'yapa_task_create', { title: 'Agent finished task' }, { id: task.id, created: true });
    await supervisor.whenIdle();
    toolResult(sid, cwd, 'yapa_task_complete', { id: task.id }, { id: task.id });
    await supervisor.whenIdle();
    expect(supervisor.activeTaskId(sid)).toBeUndefined();

    send(s, 'todo/write', { todos: [{ content: 'Agent finished task', status: 'completed' }] });
    await supervisor.whenIdle();
    expect((await listTasks({ collection })).map(t => t.id)).toEqual([task.id]);
  });

  it('includes recently closed session tasks in the extractor context', async () => {
    const { supervisor, send, session, cwdOf } = setup();
    const sid = 'sess-closed-context';
    const cwd = cwdOf('closed-context');
    const collection = 'project-closed-context';
    const closed = await createTaskWithMetadata('Already recorded agent work', { created_by_session: sid, created_by_actor: 'agent' }, collection);
    await updateTask(closed.id, { status: 'complete' });
    const s = session(sid, cwd);
    send(s, 'turn/start', { turn: 1 });
    send(s, 'todo/write', { todos: [{ content: 'Continue the remaining work', status: 'in_progress' }] });
    await supervisor.whenIdle();
    const ctx = await supervisor.workContext(sid);
    expect(ctx?.tasks?.some(t => t.id === closed.id && t.closed === true && t.status === 'closed')).toBe(true);
  });

  it('includes spec-change batch tasks and session-claimed tasks in the extractor context', async () => {
    const { supervisor, toolResult, send, session, cwdOf } = setup();
    const sid = 'sess-spec-context';
    const cwd = cwdOf('spec-context');
    const collection = 'project-spec-context';
    const batch = await createTaskWithMetadata('Spec-change batch: demo', {}, collection);
    const proposed = await createTaskWithMetadata('Spec-change batch: proposed', {}, collection);
    const withdrawn = await createTaskWithMetadata('Spec-change batch: withdrawn', {}, collection);
    const claimed = await createTaskWithMetadata('Claimed demo work', {}, collection);
    const s = session(sid, cwd);
    send(s, 'turn/start', { turn: 1 });
    toolResult(sid, cwd, 'yapa_spec_request', { collection }, {
      batch_id: batch.id, clauses: ['SCOPE-2'], target: `project:${collection}`, summary: 'Added a change item.',
    });
    await supervisor.whenIdle();
    toolResult(sid, cwd, 'yapa_spec_propose', { request_id: proposed.id }, {
      proposal_id: 'spec-proposal-test', summary: 'Proposed a change.',
    });
    await supervisor.whenIdle();
    toolResult(sid, cwd, 'yapa_spec_withdraw_item', { batch_id: 'not-the-batch', item_id: 'item-2', reason: 'duplicate' }, {
      batch_id: withdrawn.id, item_id: 'item-2', changed: true, summary: 'Withdrew the item.',
    });
    await supervisor.whenIdle();
    await updateTask(claimed.id, { status: 'in_progress' }, { session: sid });
    const ctx = await supervisor.workContext(sid);
    expect(ctx?.tasks?.some(t => t.id === batch.id)).toBe(true);
    expect(ctx?.tasks?.some(t => t.id === proposed.id)).toBe(true);
    expect(ctx?.tasks?.some(t => t.id === withdrawn.id)).toBe(true);
    expect(ctx?.tasks?.some(t => t.id === claimed.id)).toBe(true);
  });
});
