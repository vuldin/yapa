import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { createConfig, createLocalStore, createTask, editScopeSettings, ensureWorkstreamFlow, resetConfig, resetStore, setConfig, setStore, storeMemory, updateTask } from '@yapa/core';
import { registerInjector } from './injector.js';
import { isDshDefaultWorkspace } from './scope.js';
import { resolveConfig } from './config.js';

const heartbeatIfDue = vi.hoisted(() => vi.fn(async () => 0));
vi.mock('@yapa/core', async importOriginal => ({ ...(await importOriginal<any>()), heartbeatIfDue }));

let dir: string;
let preStep: (event: any, next: () => Promise<any>) => Promise<any>;
let injectTasks = false;
let activeTaskId: string | undefined;
let activeFlow: any;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-dsh-injector-'));
  writeFileSync(join(dir, 'scope.json'), JSON.stringify({ project_roots: [join(dir, 'projects')] }));
  setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_SCOPE_FILE: join(dir, 'scope.json') }));
  setStore(createLocalStore(join(dir, 'store')));
  const ctx = { on: (name: string, fn: any) => { if (name === 'agent/pre-step') preStep = fn; } };
  registerInjector(
    ctx as any,
    () => resolveConfig({ tasksEnabled: injectTasks }),
    { activeTaskId: () => activeTaskId } as any,
    { flowForSession: () => activeFlow },
  );
});
afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

async function scopeLine(agent: any, text: string): Promise<string | undefined> {
  const prompt = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } as any });
  const decision = await preStep({ agent, messages: [prompt], signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [prompt] }));
  const injected = decision.messages.find((m: any) => m.source?.kind === 'yapa');
  const body = injected?.content.map((c: any) => c.text).join('') ?? '';
  return body.split('\n').find((l: string) => l.startsWith('**Scope:**'));
}

describe('the DSH injector', () => {
  it('re-detects the session\'s collection when the folder rules change mid-session', async () => {
    const cwd = join(dir, 'projects', 'acme');
    const agent = { id: 'agent-1', session: { id: 's1', header: { cwd } } };
    expect(await scopeLine(agent, 'where is the staging config?')).toBe('**Scope:** `project-acme`');
    await editScopeSettings({ op: 'map', dir: cwd, collection: 'private-x' });
    expect(await scopeLine(agent, 'and the prod config?')).toBe('**Scope:** `private-x` (local only, never synced)');
  });

  it('auto-creates a project scope for a session workspace that no rule covers', async () => {
    const cwd = join(dir, 'workspaces', 'yapa');
    const agent = { id: 'agent-auto', session: { id: 's-auto', header: { cwd } } };
    expect(await scopeLine(agent, 'what should this workspace remember?')).toBe('**Scope:** `project-yapa`');
    expect(JSON.parse(readFileSync(join(dir, 'scope.json'), 'utf8')).collection_map[cwd]).toBe('project-yapa');
  });

  it('maps the DSH default workspace to global, not project-default-workspace', async () => {
    const cwd = join(homedir(), 'Documents', 'deepseek-harness', 'default-workspace');
    const agent = { id: 'agent-default', session: { id: 's-default', header: { cwd } } };
    expect(await scopeLine(agent, 'what should the default workspace remember?')).toBe('**Scope:** `global`');
    expect(JSON.parse(readFileSync(join(dir, 'scope.json'), 'utf8')).collection_map[cwd]).toBe('global');
  });

  it('recognizes only the Documents default workspace, not a same-named checkout', () => {
    const root = join(homedir(), 'Documents', 'deepseek-harness', 'default-workspace');
    expect(isDshDefaultWorkspace(root)).toBe(true);
    expect(isDshDefaultWorkspace(join(root, 'sub'))).toBe(true);
    expect(isDshDefaultWorkspace(join(homedir(), 'projects', 'deepseek-harness', 'default-workspace'))).toBe(false);
    expect(isDshDefaultWorkspace(join(homedir(), 'Documents', 'deepseek-harness', 'other'))).toBe(false);
    expect(isDshDefaultWorkspace(undefined)).toBe(false);
  });

  it('heartbeats the DSH agent id, not only the Claude hook session', async () => {
    heartbeatIfDue.mockClear();
    const agent = { id: 'agent-heartbeat', session: { id: 's-heartbeat', header: { cwd: join(dir, 'projects', 'acme') } } };
    await scopeLine(agent, 'check that DSH claims renew');
    expect(heartbeatIfDue).toHaveBeenCalledWith(expect.arrayContaining(['agent-heartbeat']));
  });

  it('annotates an open task from its local claim metadata', async () => {
    injectTasks = true;
    const previous = process.env.YAPA_SESSION;
    process.env.YAPA_SESSION = 'hook-session';
    try {
      const cwd = join(dir, 'projects', 'claim-local');
      const id = await createTask('local claim task', {}, 'project-claim-local');
      await updateTask(id, { status: 'in_progress' }, { session: 'agent-claim-local' });
      const prompt = createUserMessage({ content: [{ type: 'text', text: 'what is claimed here?' }], source: { kind: 'user' } as any });
      const decision = await preStep(
        { agent: { id: 'agent-claim-local', session: { id: 's-claim-local', header: { cwd } } }, messages: [prompt], signal: new AbortController().signal },
        async () => ({ kind: 'enter', messages: [prompt] }),
      );
      const injected = decision.messages.find((m: any) => m.source?.kind === 'yapa');
      const body = injected?.content.map((c: any) => c.text).join('') ?? '';
      expect(body).toContain('claimed by you (this session)');
    } finally {
      injectTasks = false;
      if (previous === undefined) delete process.env.YAPA_SESSION;
      else process.env.YAPA_SESSION = previous;
    }
  });

  it('injects the supervisor-tracked active task and its claim', async () => {
    injectTasks = true;
    const cwd = join(dir, 'projects', 'active-task');
    const id = await createTask('Tracked active task', {}, 'project-active-task');
    await updateTask(id, { status: 'in_progress' }, { session: 'agent-active' });
    activeTaskId = id;
    try {
      const prompt = createUserMessage({ content: [{ type: 'text', text: 'what am I working on?' }], source: { kind: 'user' } as any });
      const decision = await preStep(
        { agent: { id: 'agent-active', session: { id: 's-active', header: { cwd } } }, messages: [prompt], signal: new AbortController().signal },
        async () => ({ kind: 'enter', messages: [prompt] }),
      );
      const injected = decision.messages.find((m: any) => m.source?.kind === 'yapa');
      const body = injected?.content.map((c: any) => c.text).join('') ?? '';
      expect(body).toContain('## Active task');
      expect(body).toContain(`**${id}**`);
      expect(body).toContain('claimed by you (this session)');
    } finally {
      activeTaskId = undefined;
      injectTasks = false;
    }
  });

  it('injects active workstream flow state and the next required action', async () => {
    injectTasks = true;
    const cwd = join(dir, 'projects', 'flow-inject');
    const flow = await ensureWorkstreamFlow({
      collection: 'project-flow-inject', title: 'Injected flow', key: 'inject-1',
      brief: { outcome: 'v', acceptance: 'a', non_goals: 'none', constraints: 'follow project rules', access: 'local repo', human_actions: 'none' },
    });
    activeFlow = { kind: 'workstream', id: flow.parentId, title: flow.title };
    try {
      const prompt = createUserMessage({ content: [{ type: 'text', text: 'what flow am I in?' }], source: { kind: 'user' } as any });
      const decision = await preStep(
        { agent: { id: 'agent-flow', session: { id: 's-flow', header: { cwd } } }, messages: [prompt], signal: new AbortController().signal },
        async () => ({ kind: 'enter', messages: [prompt] }),
      );
      const injected = decision.messages.find((m: any) => m.source?.kind === 'yapa');
      const body = injected?.content.map((c: any) => c.text).join('') ?? '';
      expect(body).toContain('## Active flow');
      expect(body).toContain(`Workstream **${flow.parentId}**`);
      expect(body).toContain('phase: plan');
      expect(body).toContain('Mutations and shell commands are blocked');
    } finally {
      activeFlow = undefined;
      injectTasks = false;
    }
  });

  it('injects clarification questions while a workstream brief is incomplete', async () => {
    injectTasks = true;
    const cwd = join(dir, 'projects', 'flow-clarify');
    const flow = await ensureWorkstreamFlow({
      collection: 'project-flow-clarify', title: 'Clarify injected', key: 'inject-2',
      brief: { outcome: 'v', acceptance: 'a', non_goals: 'none' },
    });
    activeFlow = { kind: 'workstream', id: flow.parentId, title: flow.title };
    try {
      const prompt = createUserMessage({ content: [{ type: 'text', text: 'what is missing?' }], source: { kind: 'user' } as any });
      const decision = await preStep(
        { agent: { id: 'agent-flow-clarify', session: { id: 's-flow-clarify', header: { cwd } } }, messages: [prompt], signal: new AbortController().signal },
        async () => ({ kind: 'enter', messages: [prompt] }),
      );
      const injected = decision.messages.find((m: any) => m.source?.kind === 'yapa');
      const body = injected?.content.map((c: any) => c.text).join('') ?? '';
      expect(body).toContain('phase: clarify');
      expect(body).toContain('Clarification needed');
      expect(body).toContain('What constraints or invariants must hold');
    } finally {
      activeFlow = undefined;
      injectTasks = false;
    }
  });

  it('keeps memory-based waiting when task injection is off and hides task actions/blockers', async () => {
    injectTasks = false;
    const cwd = join(dir, 'projects', 'waiting-off');
    const collection = 'project-waiting-off';
    const { ids: [decisionId] } = await storeMemory('Decide the memory waiting path', {
      collection,
      typed: { kind: 'decision', status: 'needed', owner: 'tester', options: ['keep', 'drop'] },
    });
    const actionId = await createTask('Person-only waiting step', { tags: ['needs-human'] }, collection);
    const blockedId = await createTask('Blocked waiting step', {
      status: 'pending', value: 'test', acceptance: 'test', size_hint: '<= 1 day',
    }, collection);
    await updateTask(blockedId, { status: 'blocked', blockedReason: 'vendor' });

    const prompt = createUserMessage({ content: [{ type: 'text', text: 'what is waiting?' }], source: { kind: 'user' } as any });
    const decision = await preStep(
      { agent: { id: 'agent-waiting-off', session: { id: 's-waiting-off', header: { cwd } } }, messages: [prompt], signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [prompt] }),
    );
    const injected = decision.messages.find((m: any) => m.source?.kind === 'yapa');
    const body = injected?.content.map((c: any) => c.text).join('') ?? '';
    expect(body).toContain('## Waiting on you');
    expect(body).toContain('**' + decisionId + '**');
    expect(body).not.toContain('## Open tasks');
    expect(body).not.toContain(actionId);
    expect(body).not.toContain(blockedId);
  });

  it('includes task actions and blocked tasks in waiting when tasks are injected', async () => {
    injectTasks = true;
    try {
      const cwd = join(dir, 'projects', 'waiting-on');
      const collection = 'project-waiting-on';
      const { ids: [decisionId] } = await storeMemory('Decide the task waiting path', {
        collection,
        typed: { kind: 'decision', status: 'needed', owner: 'tester', options: ['keep', 'drop'] },
      });
      const actionId = await createTask('Person-only task waiting step', { tags: ['needs-human'] }, collection);
      const blockedId = await createTask('Blocked task waiting step', {
        status: 'pending', value: 'test', acceptance: 'test', size_hint: '<= 1 day',
      }, collection);
      await updateTask(blockedId, { status: 'blocked', blockedReason: 'vendor' });

      const prompt = createUserMessage({ content: [{ type: 'text', text: 'what is waiting on us?' }], source: { kind: 'user' } as any });
      const decision = await preStep(
        { agent: { id: 'agent-waiting-on', session: { id: 's-waiting-on', header: { cwd } } }, messages: [prompt], signal: new AbortController().signal },
        async () => ({ kind: 'enter', messages: [prompt] }),
      );
      const injected = decision.messages.find((m: any) => m.source?.kind === 'yapa');
      const body = injected?.content.map((c: any) => c.text).join('') ?? '';
      expect(body).toContain('## Waiting on you');
      expect(body).toContain('**' + decisionId + '**');
      expect(body).toContain('**' + actionId + '**');
      expect(body).toContain('**' + blockedId + '**');
    } finally {
      injectTasks = false;
    }
  });
});
