import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setHostLLMCaller } from '../curation/provider.js';
import {
  buildFlowRouterPrompt, classifyFlowRequest, FLOW_ROUTER_PROMPT_VERSION, FLOW_ROUTER_SYSTEM_PROMPT,
  isDirectTextRequest, isWorkflowInstruction, parseFlowRoute,
} from './classify.js';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, resetStore, setStore } from '../store/index.js';
import { ensureChangeFlow } from './change.js';
import { listTasks } from '../tasks/list.js';
import { createTask } from '../tasks/create.js';

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-flow-classify-'));
  setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_LOCAL_STORE_PATH: join(root, 'store'), YAPA_TASK_VERIFICATION_STRICT: 'false' }));
  setStore(createLocalStore(join(root, 'store')));
});

afterAll(() => {
  setHostLLMCaller(undefined);
  resetStore();
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

describe('flow classification', () => {
  it('parses a route and strips fences/defaults', () => {
    expect(parseFlowRoute('```json\n{"kind":"change","title":" Fix the bug ","value":"v","acceptance":"a","size_hint":"<= 1 day"}\n```')).toEqual({
      kind: 'change', title: 'Fix the bug', value: 'v', acceptance: 'a', size_hint: '<= 1 day',
    });
    expect(parseFlowRoute('{"kind":"answer"}')).toEqual({ kind: 'answer' });
    expect(parseFlowRoute('garbage {"kind":"change","title":"x"} trailing')).toEqual({ kind: 'change', title: 'x' });
    expect(() => parseFlowRoute('{"a":{"b":1}')).toThrow();
    expect(() => parseFlowRoute('{"kind":"bogus"}')).toThrow(/unknown kind/);
    expect(() => parseFlowRoute('no json')).toThrow();
  });

  it('calls the auxiliary LLM with collection/active-flow context and returns the route', async () => {
    let seen: any;
    setHostLLMCaller(async (options) => {
      seen = options;
      return '{"kind":"workstream","title":"Simplify YAPA","value":"v","acceptance":"a","size_hint":"program tracker"}';
    });
    const route = await classifyFlowRequest({ prompt: 'please simplify YAPA', collection: 'project-yapa', activeFlow: 'change vuldin-1: prior' });
    expect(route.kind).toBe('workstream');
    expect(seen.purpose).toBe('flow_route');
    expect(JSON.stringify(seen.messages)).toContain('project-yapa');
    expect(JSON.stringify(seen.messages)).toContain('ACTIVE FLOW');
    expect(JSON.stringify(seen.messages)).toContain('please simplify YAPA');
  });

  it('returns answer for an empty prompt without calling the LLM', async () => {
    let called = false;
    setHostLLMCaller(async () => { called = true; return '{"kind":"change"}'; });
    expect(await classifyFlowRequest({ prompt: '   ' })).toEqual({ kind: 'answer' });
    expect(called).toBe(false);
  });

  it('treats workflow instructions as answers when a goal is active without calling the LLM', async () => {
    let called = false;
    setHostLLMCaller(async () => { called = true; return '{"kind":"change","title":"Bogus"}'; });
    const instruction = 'if any task is not detailed enough to complete the task, then add an update saying so an mark it as needs-human then proceed to the next';
    const goalInstruction = 'work on yapa tasks in order of priority: look at open tasks, claim the task and start the work; if any task is blocked by needs-human then skip and move to the next open and ready task';
    expect(isWorkflowInstruction(instruction)).toBe(true);
    expect(isWorkflowInstruction(goalInstruction)).toBe(true);
    expect(isWorkflowInstruction('please fix the widget')).toBe(false);
    expect(isWorkflowInstruction('implement a feature so under-specified tasks are marked needs-human and skipped')).toBe(false);
    expect(isWorkflowInstruction('if any task is missing tests, update the task and add unit tests')).toBe(false);
    expect(await classifyFlowRequest({ prompt: instruction, activeGoal: goalInstruction })).toEqual({ kind: 'answer' });
    expect(await classifyFlowRequest({ prompt: goalInstruction, activeGoal: goalInstruction })).toEqual({ kind: 'answer' });
    expect(called).toBe(false);
  });

  it('treats a direct text/instructions handoff request as an answer, not a workstream', async () => {
    let called = false;
    setHostLLMCaller(async () => { called = true; return '{"kind":"workstream","title":"Bogus"}'; });
    const incident = "let's put together text/instructions for a new yapa project session to follow to ensure tasks are updated appropriately. "
      + 'i want to make sure the behavior I\'ve described is not just followed for updating these specific tasks, but I want the default behavior of yapa to work this way for new tasks and session as well. '
      + 'we need to clearly define the paths and use cases for when tasks for one project are uncovered in sessions from other projects.';
    expect(isDirectTextRequest(incident)).toBe(true);
    expect(await classifyFlowRequest({ prompt: incident, collection: 'project-dsh' })).toEqual({ kind: 'answer' });
    expect(called).toBe(false);
    expect(isDirectTextRequest('please simplify YAPA')).toBe(false);
    expect(isDirectTextRequest('write instructions in docs/handoff.md and add tests')).toBe(false);
    expect(FLOW_ROUTER_SYSTEM_PROMPT).toContain('text, instructions');
    expect(FLOW_ROUTER_SYSTEM_PROMPT).toContain('adds an idea, candidate or scope detail');
  });

  it('sends active-goal context and workflow-rule guidance to the classifier for real requests', async () => {
    let seen: any;
    setHostLLMCaller(async options => { seen = options; return '{"kind":"answer"}'; });
    await classifyFlowRequest({ prompt: 'please fix the widget', activeGoal: 'work on yapa tasks in order of priority' });
    const messages = JSON.stringify(seen.messages);
    expect(messages).toContain('ACTIVE GOAL: work on yapa tasks in order of priority');
    expect(messages).toContain('workflow rules');
  });

  it('builds the ACTIVE GOAL line with clipping and keeps the v3 workflow-rule clause', () => {
    expect(FLOW_ROUTER_PROMPT_VERSION).toBe('v3');
    expect(FLOW_ROUTER_SYSTEM_PROMPT).toContain('If an ACTIVE GOAL is given');
    expect(FLOW_ROUTER_SYSTEM_PROMPT).toContain('workflow rules');

    const goal = 'g'.repeat(2050);
    const prompt = buildFlowRouterPrompt({
      collection: 'project-classify', prompt: 'please fix the widget', activeGoal: goal,
    });
    expect(prompt).toContain(`ACTIVE GOAL: ${'g'.repeat(1999)}…`);
    expect(prompt).not.toContain(goal);
    expect(prompt.indexOf('ACTIVE GOAL:')).toBeLessThan(prompt.indexOf('Request:'));
  });
});

describe('change flows', () => {
  it('creates a single ready task with flow metadata and reuses it by key', async () => {
    const C = 'private-change-flow';
    const first = await ensureChangeFlow({
      collection: C, title: 'Fix the widget', key: 'sess-change-1', request: 'please fix the widget',
      value: 'The widget is broken', acceptance: 'The widget works and tests pass', size_hint: '<= 1 day',
      createdBySession: 'sess-change-1',
    });
    expect(first.created).toBe(true);
    const task = (await listTasks({ collection: C, includeComplete: true })).find(t => t.id === first.taskId);
    expect(task?.metadata).toMatchObject({
      flow_kind: 'change', flow_key: 'sess-change-1', status: 'pending',
      value: 'The widget is broken', acceptance: 'The widget works and tests pass', size_hint: '<= 1 day',
    });
    const again = await ensureChangeFlow({
      collection: C, title: 'Other title is ignored', key: 'sess-change-1',
      value: 'v', acceptance: 'a', size_hint: '<= 1 day',
    });
    expect(again.created).toBe(false);
    expect(again.taskId).toBe(first.taskId);
    expect((await listTasks({ collection: C, includeComplete: true })).length).toBe(1);
  });

  it('does not duplicate a completed change with the same key and rejects an empty title', async () => {
    const C = 'private-change-closed';
    const first = await ensureChangeFlow({
      collection: C, title: 'Close me', key: 'sess-change-2', value: 'v', acceptance: 'a', size_hint: '<= 1 day',
    });
    await createTask('unrelated', { status: 'pending', value: 'v', acceptance: 'a', size_hint: '<= 1 day' }, C);
    // Mark the change task complete directly; the key must still resolve to it.
    const { updateTask } = await import('../tasks/update.js');
    await updateTask(first.taskId, { status: 'complete' });
    const again = await ensureChangeFlow({
      collection: C, title: 'Close me', key: 'sess-change-2', value: 'v', acceptance: 'a', size_hint: '<= 1 day',
    });
    expect(again.taskId).toBe(first.taskId);
    expect(again.created).toBe(false);
    await expect(ensureChangeFlow({ collection: C, title: '   ', value: 'v', acceptance: 'a', size_hint: '<= 1 day' })).rejects.toThrow(/title/);
  });

  it('does not create a duplicate for a newly-keyed semantically identical open ask', async () => {
    const C = 'private-change-dedupe';
    const first = await ensureChangeFlow({
      collection: C, title: 'Fix the duplicate widget', key: 'sess-change-3', value: 'v', acceptance: 'a', size_hint: '<= 1 day',
    });
    const second = await ensureChangeFlow({
      collection: C, title: 'Fix the duplicate widget', key: 'sess-change-4', value: 'v', acceptance: 'a', size_hint: '<= 1 day',
    });
    expect(second.created).toBe(false);
    expect(second.taskId).toBe(first.taskId);
    expect((await listTasks({ collection: C, includeComplete: true })).length).toBe(1);
  });
});
