import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  captureTurn, claimsFor, closeTask, createConfig, createLocalStore, createTaskWithMetadata, getTask, listTasks,
  resetConfig, resetStore, setConfig, setStore, updateTask,
} from '@yapa/core';
import { TaskSupervisor } from './task-supervisor.js';

let dir: string;
let scopeFile: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-dsh-supervisor-'));
  scopeFile = join(dir, 'scope.json');
  mkdirSync(join(dir, 'projects'), { recursive: true });
  writeFileSync(scopeFile, JSON.stringify({ project_roots: [join(dir, 'projects')] }));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester', YAPA_SYNC_ENABLED: 'false', YAPA_SCOPE_FILE: scopeFile,
    YAPA_LOCAL_COORD_DIR: join(dir, 'coord'), YAPA_LEASE_STATE_DIR: join(dir, 'leases'),
  }));
  setStore(createLocalStore(join(dir, 'store')));
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const listeners = new Map<string, Array<(...args: any[]) => any>>();
  const ctx = {
    on: (event: string, fn: (...args: any[]) => any) => {
      listeners.set(event, [...(listeners.get(event) ?? []), fn]);
      return () => {};
    },
  };
  const supervisor = new TaskSupervisor(ctx as any, () => ({ taskSupervisor: true }) as any);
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
  return { supervisor, fire, send, session, toolResult, cwdOf };
}

describe('DSH task supervisor', () => {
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
    expect(task?.metadata).toMatchObject({ status: 'in_progress', created_by_session: 'sess-todo', created_by_actor: 'supervisor' });
    expect(String(task?.metadata.tags)).toContain('supervisor');
    expect(String(task?.metadata.notes)).toContain('- [in_progress] Bootstrap the runtime');
    expect((await claimsFor(task!.collection))?.get(id!)?.holder.session).toBe('sess-todo');

    const ctx = await supervisor.workContext('sess-todo');
    expect(ctx?.todos?.[0]).toMatchObject({ content: 'Bootstrap the runtime', status: 'in_progress' });
    expect(ctx?.tasks?.some(t => t.id === id)).toBe(true);
    expect((await listTasks({ collection: task!.collection })).filter(t => t.title === 'Deploy the podcast service')).toHaveLength(1);
  });

  it('adopts an agent-created task and claims it on the next real work tool', async () => {
    const { supervisor, toolResult, send, session, cwdOf } = setup();
    const cwd = cwdOf('adopt-one');
    const sid = 'sess-adopt';
    const s = session(sid, cwd);
    const made = await createTaskWithMetadata('Fix the feed timeouts', { created_by_session: sid }, 'project-adopt-one');
    toolResult(sid, cwd, 'yapa_task_create', { title: 'Fix the feed timeouts' }, { id: made.id, created: true });
    await supervisor.whenIdle();
    expect(supervisor.activeTaskId(sid)).toBe(made.id);
    expect((await getTask(made.id))?.metadata.status).toBe('pending');

    send(s, 'tool/call', { name: 'apply_patch', callId: 'c1', arguments: '{"input":"*** Begin Patch"}' });
    await supervisor.whenIdle();
    expect((await getTask(made.id))?.metadata.status).toBe('in_progress');
    expect(String((await getTask(made.id))?.metadata.tags)).not.toContain('supervisor');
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

  it('uses a goal to create the umbrella and closes it when the goal completes', async () => {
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
    expect(supervisor.activeTaskId(sid)).toBeUndefined();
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
    expect(String(after?.metadata.notes)).toContain('returned this task to pending');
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

  it('adopts and claims an existing open task matched from the user prompt', async () => {
    const { supervisor, send, session, cwdOf } = setup();
    const sid = 'sess-prompt-match';
    const cwd = cwdOf('prompt-match');
    const matched = await createTaskWithMetadata('Restart DSH and verify the task supervisor live', { tags: ['needs-human'] }, 'project-prompt-match');
    const s = session(sid, cwd);
    send(s, 'turn/start', { turn: 1 });
    send(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'just restarted dsh' }] });
    await supervisor.whenIdle();
    expect(supervisor.activeTaskId(sid)).toBe(matched.id);
    expect((await getTask(matched.id))?.metadata.status).toBe('in_progress');
    expect((await claimsFor('project-prompt-match'))?.get(matched.id)?.holder.session).toBe(sid);
    const ctx = await supervisor.workContext(sid);
    expect(ctx?.tasks?.some(t => t.id === matched.id && t.primary === true)).toBe(true);
  });

  it('closes a prompt-matched existing task from captured work evidence', async () => {
    const { supervisor, send, session, cwdOf } = setup();
    const sid = 'sess-prompt-close';
    const cwd = cwdOf('prompt-close');
    const matched = await createTaskWithMetadata('Restart DSH and verify the task supervisor live', {}, 'project-prompt-close');
    const s = session(sid, cwd);
    send(s, 'turn/start', { turn: 1 });
    send(s, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'just restarted dsh' }] });
    await supervisor.whenIdle();
    expect(supervisor.activeTaskId(sid)).toBe(matched.id);

    const r = await captureTurn(
      {
        collection: 'project-prompt-close', sessionId: sid, turn: 1,
        userText: 'just restarted dsh',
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
});
