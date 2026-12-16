import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, getDocumentsByFilter, resetStore, setStore } from '../store/index.js';
import { captureTurn, type CaptureDeps } from './capture.js';
import { createTask } from '../tasks/create.js';
import { getTask } from '../tasks/update.js';
import { ensureWorkstreamFlow, getWorkstreamFlow } from '../flows/workstream.js';

const C = 'private-capture-tasks';
let dir: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-capture-tasks-'));
  setConfig(createConfig({ YAPA_USERNAME: 'tester' }));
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

function deps(tasks: Array<{ title: string; requested: boolean; tags?: string[]; priority?: 'high'; notes?: string; flow_required?: boolean }>): Partial<CaptureDeps> {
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
    expect(String(observed.metadata.tags)).not.toContain('review-batch');
    expect(String(requested.metadata.tags)).toContain('auto');
    expect(String(requested.metadata.notes)).toContain('session s1, turn 4');
    expect(String(requested.metadata.priority)).toBe('high');

    const again = await captureTurn(input, options, d as CaptureDeps);
    expect(again.tasks).toBeUndefined();
    expect(await getDocumentsByFilter(C, { type: 'task' }, 50)).toHaveLength(2);
  });

  it('batches multiple unrequested findings into one review task while keeping requested tasks separate', async () => {
    const d = {
      ...deps([
        { title: 'Fix task_list wording', notes: 'A: first finding.', tags: ['ui', 'tests'], requested: false },
        { title: 'Ship the fix', notes: 'Requested follow-up.', tags: ['release'], requested: true },
        { title: 'Add a regression test', notes: 'B: second finding.', tags: ['tests'], requested: false, priority: 'high' as const },
        { title: 'Add a deployment runbook', notes: 'C: third finding.', tags: ['docs'], requested: false },
      ]),
      queryDocuments: vi.fn(async () => []) as any,
      createTask: vi.fn(async () => 't1') as any,
      storeMemory: vi.fn(async () => ({ ids: [] })) as any,
    };
    (d.createTask as any).mockResolvedValueOnce('t1').mockResolvedValueOnce('t2');

    const r = await captureTurn(input, options, d);

    expect(r.tasks).toEqual([
      { id: 't1', title: 'Fix task_list wording' },
      { id: 't2', title: 'Ship the fix' },
    ]);
    expect(r.notice).toContain('Created 2 tasks');
    const calls = vi.mocked(d.createTask!).mock.calls;
    expect(calls).toHaveLength(2);
    const batchOptions = calls[0][1] as Record<string, any>;
    expect(batchOptions).toMatchObject({
      status: 'proposed',
      priority: 'high',
      tags: expect.arrayContaining(['capture', 'needs-human', 'review-batch', 'ui', 'tests', 'docs']),
    });
    expect(batchOptions.tags).not.toContain('auto');
    expect(batchOptions.notes).toContain('Captured review findings (3):');
    expect(batchOptions.notes).toContain('1. Fix task_list wording');
    expect(batchOptions.notes).toContain('2. Add a regression test');
    expect(batchOptions.notes).toContain('3. Add a deployment runbook');
    expect(batchOptions.notes).toContain('A: first finding.');
    expect(batchOptions.notes).toContain('B: second finding.');
    expect(batchOptions.notes).toContain('C: third finding.');
    expect(calls[1][1]).toMatchObject({
      status: 'proposed',
      tags: expect.arrayContaining(['capture', 'auto', 'release']),
    });
  });

  it('keeps a flow-required unrequested finding individual while batching the rest', async () => {
    const flow = await ensureWorkstreamFlow({ brief: FLOW_BRIEF, collection: C, title: 'Capture flow', key: 'batch-flow' });
    const d = {
      ...deps([
        { title: 'Add queue backpressure tests', notes: 'Required by the flow.', requested: false, flow_required: true },
        { title: 'Write a deployment runbook', notes: 'Optional observation.', requested: false },
        { title: 'Update the operator guide', notes: 'Another optional observation.', requested: false },
      ]),
      queryDocuments: vi.fn(async () => []) as any,
    };

    const r = await captureTurn(
      { ...input, workContext: { flow: { id: flow.parentId, title: flow.title } } },
      options,
      d,
    );

    expect(r.tasks?.map(t => t.title)).toEqual([
      'Add queue backpressure tests',
      'Write a deployment runbook',
    ]);
    expect(r.tasks![1].title).toBe('Write a deployment runbook');
    const view = await getWorkstreamFlow(flow.parentId);
    expect(view.implementation).toEqual([r.tasks![0].id]);
    const batch = await getTask(r.tasks![1].id);
    expect(String(batch?.metadata.tags)).toContain('review-batch');
    expect(String(batch?.metadata.tags)).not.toContain('auto');
  });

  it('counts a batched review item as one task against the per-turn cap', async () => {
    const d = {
      ...deps([
        { title: 'Finding one', requested: false },
        { title: 'Finding two', requested: false },
        { title: 'Finding three', requested: false },
      ]),
      queryDocuments: vi.fn(async () => []) as any,
      createTask: vi.fn(async () => 't1') as any,
      storeMemory: vi.fn(async () => ({ ids: [] })) as any,
    };

    const r = await captureTurn(input, { ...options, maxTasks: 1 }, d);
    expect(r.tasks).toHaveLength(1);
    expect(vi.mocked(d.createTask!)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(d.storeMemory)).not.toHaveBeenCalled();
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

  it('lets the extractor close a matched existing task presented in the work context', async () => {
    const W = 'private-capture-matched';
    const matched = await createTask('Restart DSH and verify the task supervisor live', {}, W);
    const d = deps([]);
    d.extractTurn = vi.fn(async () => ({
      memories: [], tasks: [],
      work: [{ title: 'Restart DSH and verify the task supervisor live', state: 'done', certain: true, evidence: 'live checks passed', task_id: matched }],
    })) as any;
    const r = await captureTurn(
      {
        ...input, collection: W,
        workContext: { tasks: [{ id: matched, title: 'Restart DSH and verify the task supervisor live', status: 'pending' }] },
      },
      { ...options, trackWork: true },
      d as CaptureDeps,
    );
    expect(r.work?.closed).toEqual([matched]);
    expect((await getTask(matched))?.metadata).toMatchObject({ status: 'complete', resolution: 'done', close_reason: 'live checks passed' });
  });

  it('closes the marked primary task from a certain primary verdict even with no work items', async () => {
    const W = 'private-capture-primary';
    const primary = await createTask('Restart DSH and verify the task supervisor live', {}, W);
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
});
