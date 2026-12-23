import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, getDocumentsByFilter, resetStore, setStore } from '../store/index.js';
import { captureTurn, type CaptureDeps } from './capture.js';
import { createTask } from '../tasks/create.js';
import { getTask, updateTask } from '../tasks/update.js';
import { ensureWorkstreamFlow, getWorkstreamFlow } from '../flows/workstream.js';

const C = 'private-capture-tasks';
let dir: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-capture-tasks-'));
  mkdirSync(join(dir, 'projects', 'dsh'), { recursive: true });
  mkdirSync(join(dir, 'projects', 'yapa'), { recursive: true });
  const scopeFile = join(dir, 'scope.json');
  writeFileSync(scopeFile, JSON.stringify({ project_roots: [join(dir, 'projects')] }));
  setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_SCOPE_FILE: scopeFile }));
  setStore(createLocalStore(join(dir, 'store')));
});
afterEach(() => {
  resetStore();
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

const options = {
  maxMemories: 3,
  maxSalience: 2,
  dedupeDistance: 0.25,
  tasksEnabled: true,
  maxTasks: 5,
  taskDedupeDistance: 0.2,
};
const input = { collection: C, sessionId: 's1', turn: 4, userText: 'look at the diff', assistantText: 'Found two issues.' };

function deps(tasks: Array<{
  title: string; requested: boolean; tags?: string[]; priority?: 'high'; notes?: string; flow_required?: boolean;
  value?: string; acceptance?: string; size_hint?: string; non_goals?: string;
  task_type?: 'task' | 'experiment'; hypothesis?: string; discard_criteria?: string;
}>): Partial<CaptureDeps> {
  return {
    followThrough: vi.fn(async () => ({ judged: 0, changes: [] })) as any,
    extractTurn: vi.fn(async () => ({ memories: [], tasks })) as any,
    extractMemories: vi.fn(async () => []) as any,
    log: vi.fn(),
    record: vi.fn(),
  };
}

describe('capture creates tasks from a multi-task turn', () => {
  const FLOW_BRIEF = { outcome: 'v', acceptance: 'a', non_goals: 'none', constraints: 'c', access: 'local', human_actions: 'none' };
  it('creates requested and observed tasks with provenance, then dedupes a repeat', async () => {
    const d = deps([
      { title: 'Fix task_list wording when only completed tasks exist', requested: false, tags: ['ui'] },
      { title: 'Add a regression test for the task_list wording', requested: true, priority: 'high' },
    ]);
    const r = await captureTurn(input, options, d as CaptureDeps);
    expect(r.tasks).toHaveLength(2);
    expect(r.notice).toContain('Created 2 tasks');
    const docs = await getDocumentsByFilter(C, { type: 'task' }, 50);
    expect(docs).toHaveLength(2);
    const observed = docs.find(t => String(t.metadata.title).includes('Fix task_list'))!;
    const requested = docs.find(t => String(t.metadata.title).includes('regression test'))!;
    expect(String(observed.metadata.tags)).toContain('needs-human');
    expect(String(observed.metadata.tags)).toContain('capture');
    expect(String(requested.metadata.tags)).toContain('auto');
    expect(String(requested.metadata.notes)).toContain('session s1, turn 4');
    expect(String(requested.metadata.priority)).toBe('high');

    const again = await captureTurn(input, options, d as CaptureDeps);
    expect(again.tasks).toBeUndefined();
    expect(await getDocumentsByFilter(C, { type: 'task' }, 50)).toHaveLength(2);
  });

  it('stores extractor definition-of-ready fields and fills any missing ones at creation', async () => {
    const d = deps([
      {
        title: 'Fix the importer retry', requested: true, tags: [],
        value: 'The retry drops the last page', acceptance: 'A retry test keeps the last page',
        size_hint: '<= 0.5 day', non_goals: 'Do not rewrite the queue',
      },
      { title: 'Add retry metrics', requested: false, tags: [] },
    ]);
    const r = await captureTurn(input, options, d as CaptureDeps);
    expect(r.tasks).toHaveLength(2);
    const docs = await getDocumentsByFilter(C, { type: 'task' }, 50);
    const explicit = docs.find(t => t.metadata.title === 'Fix the importer retry')!;
    expect(explicit.metadata).toMatchObject({
      status: 'proposed',
      value: 'The retry drops the last page',
      acceptance: 'A retry test keeps the last page',
      size_hint: '<= 0.5 day',
      non_goals: 'Do not rewrite the queue',
    });
    const fallback = docs.find(t => t.metadata.title === 'Add retry metrics')!;
    expect(fallback.metadata).toMatchObject({ status: 'proposed' });
    expect(String(fallback.metadata.value)).toContain('Add retry metrics');
    expect(String(fallback.metadata.acceptance)).toContain('Add retry metrics');
    expect(fallback.metadata.size_hint).toBe('<= 1 day');

    // The filled proposal is ready-verifiable: a person can accept it in one step.
    const accepted = await updateTask(fallback.id, { status: 'pending' }, { actor: 'user' });
    expect(accepted.metadata).toMatchObject({
      status: 'pending',
      value: fallback.metadata.value,
      acceptance: fallback.metadata.acceptance,
      size_hint: fallback.metadata.size_hint,
    });
  });

  it('returns deferred task candidates without creating tasks when deferTaskCreation is set', async () => {
    const d = deps([
      { title: 'Fix the child finding', requested: false, tags: ['review'] },
      { title: 'Add a child regression test', requested: true, priority: 'high' },
    ]);
    const r = await captureTurn(input, { ...options, deferTaskCreation: true }, d as CaptureDeps);
    expect(r.tasks).toBeUndefined();
    expect(r.deferredTasks?.map(task => task.title)).toEqual([
      'Fix the child finding',
      'Add a child regression test',
    ]);
    expect(r.deferredTasks?.[0]).toMatchObject({
      tags: expect.arrayContaining(['capture', 'review']),
      notes: expect.stringContaining('session s1, turn 4'),
    });
    expect(r.deferredTasks?.[0]?.tags).not.toContain('needs-human');
    expect(r.deferredTasks?.[1]?.tags).toContain('auto');
    expect(r.deferredTasks?.[1]?.priority).toBe('high');
    for (const task of r.deferredTasks ?? []) {
      expect(task.value).toBeTruthy();
      expect(task.acceptance).toBeTruthy();
      expect(task.size_hint).toBe('<= 1 day');
    }
    expect(r.notice).toContain('Deferred 2 task candidates');
    expect(await getDocumentsByFilter(C, { type: 'task' }, 50)).toHaveLength(0);
  });

  it('shows tasks owned by another session and avoids creating a duplicate', async () => {
    const W = 'private-capture-foreign-task';
    const existingTitle = 'Fix FlowRouter.activateFlow treating a thrown getTask as a missing task';
    const existing = await createTask(existingTitle, {
      status: 'proposed', created_by_session: 'other-session', created_by_actor: 'agent',
    }, W);
    let seen: Array<{ id: string; title: string; status: string }> = [];
    const d = deps([]);
    d.extractTurn = vi.fn(async (input: any) => {
      seen = input.workContext?.openTasks ?? [];
      const covered = seen.some(t => t.id === existing && /FlowRouter\.activateFlow/.test(t.title));
      return {
        memories: [],
        tasks: covered ? [] : [{
          title: 'Fix FlowRouter.activateFlow to treat thrown getTask as unknown',
          requested: false,
          tags: ['dsh', 'flow-router', 'bug'],
        }],
        work: [],
      };
    }) as any;
    const r = await captureTurn({ ...input, collection: W }, options, d as CaptureDeps);
    expect(seen).toContainEqual({ id: existing, title: existingTitle, status: 'proposed' });
    expect(r.tasks).toBeUndefined();
    const docs = await getDocumentsByFilter(W, { type: 'task' }, 50);
    expect(docs).toHaveLength(1);
    expect(docs[0].id).toBe(existing);
  });

  it('attaches only captured tasks marked flow_required to the active workstream flow', async () => {
    const flow = await ensureWorkstreamFlow({ brief: FLOW_BRIEF, collection: C, title: 'Capture flow', key: 'cap-flow' });
    const d = deps([
      { title: 'Add queue backpressure to the capture pipeline', requested: true, flow_required: true },
      { title: 'Write a deployment runbook for the notification service', requested: true, flow_required: false },
    ]);
    const r = await captureTurn(
      { ...input, workContext: { flow: { id: flow.parentId, title: flow.title } } },
      options,
      d as CaptureDeps,
    );
    expect(r.tasks).toHaveLength(2);
    const required = r.tasks!.find(t => t.title === 'Add queue backpressure to the capture pipeline')!;
    const optional = r.tasks!.find(t => t.title === 'Write a deployment runbook for the notification service')!;
    const view = await getWorkstreamFlow(flow.parentId);
    expect(view.implementation).toEqual([required.id]);
    const parent = await getTask(flow.parentId);
    expect(parent?.metadata.depends_on).toContain(required.id);
    expect(parent?.metadata.depends_on).not.toContain(optional.id);
  });

  it('routes a captured follow-up to the project workspace that owns its work', async () => {
    await createTask('Seed YAPA project', { status: 'pending', value: 'v', acceptance: 'a', size_hint: 'small' }, 'project-yapa');
    const d = deps([{
      title: 'Add ownership instructions to the YAPA project handoff',
      notes: 'Follow-up for the YAPA project docs; update yapa/docs/tasks.md and record the default.',
      requested: true,
    }]);
    const r = await captureTurn({ ...input, collection: 'project-dsh' }, options, d as CaptureDeps);
    expect(r.tasks).toHaveLength(1);
    expect(r.tasks![0]).toMatchObject({ collection: 'project-yapa' });
    expect(r.notice).toContain('project-yapa');
    const made = await getTask(r.tasks![0].id);
    expect(made?.collection).toBe('project-yapa');
    expect(String(made?.metadata.notes)).toContain('Session workspace: project-dsh');
    expect(String(made?.metadata.notes)).toContain('Owning workspace: project-yapa');
    expect(String(made?.metadata.notes)).not.toContain('Likely overlap');
    expect(await getDocumentsByFilter('project-dsh', { type: 'task' }, 50)).toHaveLength(0);
  });

  it('keeps an ambiguous capture out of the session workspace and records a backlog note', async () => {
    const d = deps([{
      title: 'Coordinate the cross-project handoff',
      notes: `Touch ${join(dir, 'projects', 'dsh', 'a.ts')} and ${join(dir, 'projects', 'yapa', 'b.ts')}.`,
      requested: true,
    }]);
    const r = await captureTurn({ ...input, collection: 'project-dsh' }, options, d as CaptureDeps);
    expect(r.tasks).toBeUndefined();
    expect(r.unrouted).toHaveLength(1);
    expect(r.notice).toMatch(/Could not route captured task/);
    expect(r.notice).toMatch(/Ask the user which workspace/);
    expect(await getDocumentsByFilter('project-dsh', { type: 'task' }, 50)).toHaveLength(0);
    expect(await getDocumentsByFilter('project-yapa', { type: 'task' }, 50)).toHaveLength(0);
    const backlog = await getDocumentsByFilter('project-dsh', { type: 'memory' }, 50);
    expect(backlog.some(doc => String(doc.metadata.tags).includes('unresolved-owner'))).toBe(true);
    expect(String(backlog.find(doc => String(doc.metadata.tags).includes('unresolved-owner'))?.content)).toContain('Coordinate the cross-project handoff');
  });

  it('creates in the owning project and notes likely overlap when the session cannot read it', async () => {
    const existing = await createTask('Fix the YAPA handoff ownership instructions', {
      status: 'pending', value: 'v', acceptance: 'a', size_hint: 'small',
    }, 'project-yapa');
    const d = deps([{
      title: 'Fix YAPA handoff ownership instructions in a new captured task',
      notes: `Follow-up to ${existing}; update the YAPA project handoff instructions.`,
      requested: true,
    }]);
    const r = await captureTurn({ ...input, collection: 'project-dsh' }, options, d as CaptureDeps);
    expect(r.tasks).toHaveLength(1);
    expect(r.tasks![0]).toMatchObject({ collection: 'project-yapa' });
    const made = await getTask(r.tasks![0].id);
    expect(made?.collection).toBe('project-yapa');
    expect(String(made?.metadata.notes)).toContain('Likely overlap');
    expect(String(made?.metadata.notes)).toContain(existing);
    expect(await getDocumentsByFilter('project-yapa', { type: 'task' }, 50)).toHaveLength(2);
  });

  it('carries the owning collection on deferred capture tasks for the parent', async () => {
    const d = deps([{
      title: 'Write YAPA ownership instructions',
      notes: 'Follow-up for the YAPA project handoff.',
      requested: true,
    }]);
    const r = await captureTurn({ ...input, collection: 'project-dsh' }, { ...options, deferTaskCreation: true }, d as CaptureDeps);
    expect(r.deferredTasks?.[0]).toMatchObject({ collection: 'project-yapa' });
  });

  it('uses the project named in the turn request when the candidate itself names none', async () => {
    const d = deps([{
      title: 'Update the handoff instructions',
      notes: 'Keep the instructions current.',
      requested: true,
    }]);
    const r = await captureTurn({
      ...input,
      collection: 'project-dsh',
      userText: 'Please make the follow-up explicit for the YAPA project.',
    }, options, d as CaptureDeps);
    expect(r.tasks).toHaveLength(1);
    expect(r.tasks![0]).toMatchObject({ collection: 'project-yapa' });
    expect((await getTask(r.tasks![0].id))?.collection).toBe('project-yapa');
  });

  it('files each captured task for two projects in its own owning collection', async () => {
    const d = deps([
      { title: 'Update the dsh parser', notes: `Work in ${join(dir, 'projects', 'dsh', 'parser.ts')}.`, requested: true },
      { title: 'Update the YAPA handoff instructions', notes: 'Work in the YAPA project handoff docs.', requested: true },
    ]);
    const r = await captureTurn({ ...input, collection: 'project-dsh' }, options, d as CaptureDeps);
    expect(r.tasks).toHaveLength(2);
    const made = await Promise.all(r.tasks!.map(task => getTask(task.id)));
    expect(made.map(task => task?.collection).sort()).toEqual(['project-dsh', 'project-yapa']);
  });

  it('skips a follow-up whose text says an existing task tracks it', async () => {
    const existing = await createTask('Add cross-month window and content-leakage tests for impact ledger', {}, C);
    const d = deps([{
      title: 'Add cross-month window and content-leakage tests for YAPA impact measurement',
      notes: `Tracked as ${existing}; keep the work there.`,
      requested: true,
    }]);
    const r = await captureTurn(input, options, d as CaptureDeps);
    expect(r.tasks).toBeUndefined();
    expect(await getDocumentsByFilter(C, { type: 'task' }, 50)).toHaveLength(1);
  });

  it('also treats a near-copy title that references an open task as the same work', async () => {
    const existing = await createTask('Add cross-month window tests for impact ledger', {}, C);
    const d = deps([{
      title: 'Add cross-month window tests for impact measurement',
      notes: `Related to ${existing}.`,
      requested: true,
    }]);
    const r = await captureTurn(input, options, d as CaptureDeps);
    expect(r.tasks).toBeUndefined();
    expect(await getDocumentsByFilter(C, { type: 'task' }, 50)).toHaveLength(1);
  });

  it('still creates a distinct follow-up that only mentions an existing task as context', async () => {
    const existing = await createTask('Fix the feed timeout', {}, C);
    const d = deps([{
      title: 'Write the deployment runbook',
      notes: `Follow-up to ${existing}.`,
      requested: true,
    }]);
    const r = await captureTurn(input, options, d as CaptureDeps);
    expect(r.tasks).toHaveLength(1);
    expect(await getDocumentsByFilter(C, { type: 'task' }, 50)).toHaveLength(2);
  });

  it('does nothing when task capture is off', async () => {
    const d = deps([{ title: 'Fix something specific', requested: true }]);
    const r = await captureTurn(input, { ...options, tasksEnabled: false }, d as CaptureDeps);
    expect(r.tasks).toBeUndefined();
    expect(await getDocumentsByFilter(C, { type: 'task' }, 50)).toHaveLength(0);
  });

  it('applies extracted work items only when the supervisor is enabled for the capture', async () => {
    const W = 'private-capture-work';
    const d = deps([]);
    d.extractTurn = vi.fn(async () => ({
      memories: [],
      tasks: [],
      work: [{ title: 'Ship the unified feed', state: 'done', certain: true, tags: [] }],
    })) as any;

    const off = await captureTurn({ ...input, collection: W }, { ...options, trackWork: false }, d as CaptureDeps);
    expect(off.work).toBeUndefined();
    expect(await getDocumentsByFilter(W, { type: 'task' }, 50)).toHaveLength(0);

    const on = await captureTurn({ ...input, collection: W, workContext: { todos: [{ content: 'Ship the feed', status: 'completed' }] } }, { ...options, trackWork: true }, d as CaptureDeps);
    expect(on.work?.created).toHaveLength(1);
    expect(on.work?.closed).toEqual(on.work?.created);
    expect(on.notice).toContain('Supervisor tracked work');
    const docs = await getDocumentsByFilter(W, { type: 'task' }, 50);
    expect(docs).toHaveLength(1);
    expect(docs[0].metadata).toMatchObject({ status: 'complete', resolution: 'done' });
    expect(String(docs[0].metadata.tags)).toContain('supervisor');
    expect(String(docs[0].metadata.tags)).toContain('ledger');
  });

  it('does not create a second proposed task for work the supervisor already recorded', async () => {
    const W = 'private-capture-work-overlap';
    const d = deps([]);
    d.extractTurn = vi.fn(async () => ({
      memories: [],
      tasks: [{ title: 'Ship the unified feed', requested: true, tags: [] }],
      work: [{ title: 'Ship the unified feed', state: 'done', certain: true, tags: [], evidence: 'deployed' }],
    })) as any;
    const r = await captureTurn({ ...input, collection: W }, { ...options, trackWork: true }, d as CaptureDeps);
    expect(r.work?.created).toHaveLength(1);
    expect(r.work?.closed).toEqual(r.work?.created);
    expect(r.tasks).toBeUndefined();
    const docs = await getDocumentsByFilter(W, { type: 'task' }, 50);
    expect(docs).toHaveLength(1);
    expect(docs[0].metadata).toMatchObject({ status: 'complete', resolution: 'done' });
  });

  it('lets the extractor close a matched proposed session task presented in the work context', async () => {
    const W = 'private-capture-matched';
    const matched = await createTask('Restart DSH and verify the task supervisor live', { status: 'proposed' }, W);
    const d = deps([]);
    d.extractTurn = vi.fn(async () => ({
      memories: [], tasks: [],
      work: [{ title: 'Restart DSH and verify the task supervisor live', state: 'done', certain: true, evidence: 'live checks passed', task_id: matched }],
    })) as any;
    const r = await captureTurn(
      {
        ...input, collection: W,
        workContext: { tasks: [{ id: matched, title: 'Restart DSH and verify the task supervisor live', status: 'proposed' }] },
      },
      { ...options, trackWork: true },
      d as CaptureDeps,
    );
    expect(r.work?.closed).toEqual([matched]);
    expect((await getTask(matched))?.metadata).toMatchObject({ status: 'complete', resolution: 'done', close_reason: 'live checks passed' });
  });

  it('closes the marked primary task from a certain primary verdict on a prose-only turn', async () => {
    const W = 'private-capture-primary';
    const primary = await createTask('Restart DSH and verify the task supervisor live', {
      status: 'pending', value: 'Live verification', acceptance: 'The supervisor works live', size_hint: '<= 1 day',
    }, W);
    const d = deps([]);
    d.extractTurn = vi.fn(async () => ({
      memories: [], tasks: [], work: [],
      primary: { done: true, certain: true, evidence: 'live verification passed' },
    })) as any;
    const r = await captureTurn(
      {
        ...input, collection: W,
        workContext: { tasks: [{ id: primary, title: 'Restart DSH and verify the task supervisor live', status: 'in_progress', primary: true }] },
      },
      { ...options, trackWork: true },
      d as CaptureDeps,
    );
    expect(r.work?.closed).toEqual([primary]);
    expect((await getTask(primary))?.metadata).toMatchObject({ status: 'complete', resolution: 'done', close_reason: 'live verification passed' });
  });

  it('trusts a host non-bookkeeping flag over an apparently bookkeeping-only tool tail', async () => {
    const W = 'private-capture-host-non-bookkeeping';
    const primary = await createTask('Ship the sidebar', {
      status: 'pending', value: 'The sidebar should ship', acceptance: 'The sidebar works', size_hint: '<= 1 day',
    }, W);
    const d = deps([]);
    d.extractTurn = vi.fn(async () => ({
      memories: [], tasks: [], work: [],
      primary: { done: true, certain: true, evidence: 'sidebar changes and tests passed' },
    })) as any;
    const r = await captureTurn(
      {
        ...input, collection: W,
        workContext: {
          // A long turn's visible tail happens to be bookkeeping, but the host
          // saw earlier non-bookkeeping work.
          bookkeepingOnly: false,
          tools: [{ name: 'yapa_task_update' }],
          tasks: [{ id: primary, title: 'Ship the sidebar', status: 'pending', primary: true }],
        },
      },
      { ...options, trackWork: true },
      d as CaptureDeps,
    );
    expect(r.work?.closed).toEqual([primary]);
    expect((await getTask(primary))?.metadata).toMatchObject({ status: 'complete', resolution: 'done' });
  });

  it('ignores supervisor completion and task creation on bookkeeping-only turns', async () => {
    const cases: Array<{ collection: string; tools: Array<{ name: string; summary?: string }> }> = [
      {
        collection: 'private-capture-bookkeeping-notes',
        tools: [
          { name: 'yapa_task_update', summary: 'amend the plan notes' },
          { name: 'yapa_journal_append' },
        ],
      },
      {
        collection: 'private-capture-bookkeeping-links',
        tools: [
          { name: 'mcp__yapa__task_create' },
          { name: 'mcp__yapa__task_add_dependency' },
        ],
      },
      {
        collection: 'private-capture-bookkeeping-claude',
        tools: [
          { name: 'task_update' },
          { name: 'task_remove_dependency' },
          { name: 'journal_consolidate' },
        ],
      },
    ];
    for (const { collection, tools } of cases) {
      const primary = await createTask('Plan the sidebar', {
        status: 'pending', value: 'The sidebar needs a plan', acceptance: 'The plan exists', size_hint: '<= 1 day',
        created_by_session: 's1',
      }, collection);
      const d = deps([]);
      d.extractTurn = vi.fn(async () => ({
        memories: [{
          content: 'The owner asked for sidebar keyboard shortcuts.',
          tags: ['plan'], sector: 'episodic', salience: 1.5, rationale: 'records the new plan detail',
        }],
        tasks: [{ title: 'Add sidebar keyboard shortcuts', notes: 'The owner asked for them while reviewing the plan.', requested: true, tags: ['ui'] }],
        work: [{ title: 'Amend the plan notes', state: 'done', certain: true, evidence: 'notes amended', tags: [] }],
        primary: { done: true, certain: true, evidence: 'notes amended' },
      })) as any;
      const r = await captureTurn(
        {
          ...input, collection, sessionId: 's1', turn: 2,
          userText: 'amend the plan notes; we also need sidebar keyboard shortcuts',
          assistantText: 'Amended the plan notes and noted the keyboard shortcut follow-up.',
          workContext: {
            tools,
            tasks: [{ id: primary, title: 'Plan the sidebar', status: 'pending', primary: true }],
          },
        },
        { ...options, trackWork: true },
        d as CaptureDeps,
      );
      expect(r.stored, collection).toBe(1);
      expect(r.tasks?.map(t => t.title), collection).toEqual(['Add sidebar keyboard shortcuts']);
      expect(r.work, collection).toBeUndefined();
      expect((await getTask(primary))?.metadata.status, collection).toBe('pending');
      expect(await getDocumentsByFilter(collection, { type: 'task' }, 50), collection).toHaveLength(2);
    }
  });

  it('still closes the primary when the turn also contains real deliverable tool work', async () => {
    const W = 'private-capture-bookkeeping-real-work';
    const primary = await createTask('Ship the sidebar', {
      status: 'pending', value: 'The sidebar should ship', acceptance: 'The sidebar works', size_hint: '<= 1 day',
    }, W);
    const d = deps([]);
    d.extractTurn = vi.fn(async () => ({
      memories: [], tasks: [], work: [],
      primary: { done: true, certain: true, evidence: 'sidebar changes and tests passed' },
    })) as any;
    const r = await captureTurn(
      {
        ...input, collection: W,
        workContext: {
          tools: [
            { name: 'apply_patch' },
            { name: 'yapa_task_update', summary: 'record the task note' },
            { name: 'yapa_journal_append' },
          ],
          tasks: [{ id: primary, title: 'Ship the sidebar', status: 'pending', primary: true }],
        },
      },
      { ...options, trackWork: true },
      d as CaptureDeps,
    );
    expect(r.work?.closed).toEqual([primary]);
    expect((await getTask(primary))?.metadata).toMatchObject({ status: 'complete', resolution: 'done' });
  });
});
