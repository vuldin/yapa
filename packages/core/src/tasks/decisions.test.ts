import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, getDocumentsByFilter, resetStore, setStore } from '../store/index.js';
import { storeMemory } from '../memory/store.js';
import { updateMemory } from '../memory/update.js';
import { createTask, createTaskWithMetadata } from './create.js';
import { getTask } from './update.js';
import { requestDecision } from './close.js';
import { settleDecisionTask } from './decisions.js';
import { nextTasks } from './next.js';
import { waitingOn } from './waiting.js';
import { findOpenItems } from '../curation/follow-through.js';

let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'yapa-decisions-test-'));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_SYNC_ENABLED: 'false',
    YAPA_COMPACTION_THRESHOLD: '100000',
    YAPA_TASK_VERIFICATION_STRICT: 'true',
  }));
  setStore(createLocalStore(dir));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
  resetStore();
  resetConfig();
});

const ready = async (title: string, collection: string) => (await createTaskWithMetadata(title, {
  status: 'pending', value: 'test value', acceptance: 'test acceptance', size_hint: 'small',
}, collection, { allowDuplicate: true })).id;

const decisionTasks = async (collection: string) =>
  (await getDocumentsByFilter(collection, { type: 'task' }, 500))
    .filter(t => t.metadata.decision_needed);

describe('human-decision tasks', () => {
  it('turns one decision linked to several tasks into one decision task both tasks wait on', async () => {
    const C = 'private-decision-capture';
    const a = await ready('blocked on the cache choice (a)', C);
    const b = await ready('blocked on the cache choice (b)', C);
    const { ids: [memoryId] } = await storeMemory('Shared cache or per-user cache?', {
      collection: C,
      typed: {
        kind: 'decision', status: 'needed', owner: 'tester',
        options: ['shared', 'per user'], recommendation: 'shared', task_ids: [a, b],
      },
    });
    const tasks = await decisionTasks(C);
    expect(tasks).toHaveLength(1);
    const decision = tasks[0];
    expect(decision.metadata).toMatchObject({
      status: 'pending',
      decision_needed: {
        question: 'Shared cache or per-user cache?', owner: 'tester',
        options: ['shared', 'per user'], recommendation: 'shared', memory_id: memoryId,
      },
      memory_ids: [memoryId],
    });
    for (const id of [a, b]) {
      const task = await getTask(id);
      expect(task?.metadata.depends_on).toContain(decision.id);
      expect(task?.metadata.waits_on).toBeUndefined();
      expect(task?.metadata.memory_ids).toContain(memoryId);
    }
    // The memory remains the audit record.
    expect((await getDocumentsByFilter(C, { type: 'memory', kind: 'decision' }, 20))
      .find(m => m.id === memoryId)?.metadata).toMatchObject({ kind: 'decision', status: 'needed' });

    const waiting = await waitingOn({ collection: C });
    expect(waiting.decisions.map(d => d.id)).toEqual([decision.id]);
    expect(waiting.decisions[0].waiting_tasks?.sort()).toEqual([a, b].sort());

    const next = await nextTasks({ collection: C });
    expect(next.ready).toEqual([]);
    expect(next.skipped.find(s => s.id === a)?.reason).toBe(`waiting on decision ${decision.id} (needed, for tester)`);

    await settleDecisionTask(decision.id, 'Decision recorded: shared cache');
    expect((await getTask(decision.id))?.metadata.status).toBe('complete');
    expect((await waitingOn({ collection: C })).decisions).toEqual([]);
    expect((await nextTasks({ collection: C })).ready.map(t => t.id).sort()).toEqual([a, b].sort());
    // The audit memory stays; the task is the gate that was resolved.
    const audit = (await getDocumentsByFilter(C, { type: 'memory', kind: 'decision' }, 20)).find(m => m.id === memoryId);
    expect(audit?.metadata).toMatchObject({ kind: 'decision', status: 'needed' });
    await updateMemory(memoryId, { status: 'accepted', note: 'shared cache' });
  });

  it('reuses one decision task when the same decision is requested for two tasks', async () => {
    const C = 'private-decision-reuse';
    const a = await ready('first task needing the choice', C);
    const b = await ready('second task needing the choice', C);
    const decisionNeeded = { question: 'Ship behind the flag?', options: ['yes', 'no'], owner: 'tester' };
    const first = await requestDecision(a, decisionNeeded);
    const second = await requestDecision(b, decisionNeeded);
    expect(second.decision).toBe(first.decision);
    expect(second.decision_memory).toBe(first.decision_memory);
    expect((await decisionTasks(C))).toHaveLength(1);
    expect((await getTask(a))?.metadata.depends_on).toContain(first.decision);
    expect((await getTask(b))?.metadata.depends_on).toContain(first.decision);
    expect((await getDocumentsByFilter(C, { type: 'memory', kind: 'decision' }, 50))
      .filter(m => m.content.startsWith('Ship behind the flag?'))).toHaveLength(1);
  });

  it('turns a task-creation wait on a decision memory into a dependency on the decision task', async () => {
    const C = 'private-decision-create';
    const { ids: [memoryId] } = await storeMemory('Keep the old endpoint for a month?', {
      collection: C,
      typed: { kind: 'decision', status: 'needed', owner: 'tester', options: ['keep', 'remove'] },
    });
    const id = await createTask('migrate the clients', {
      status: 'pending', value: 'test value', acceptance: 'test acceptance', size_hint: 'small',
      waits_on: [memoryId],
    }, C);
    const decision = (await decisionTasks(C))[0];
    expect(decision.metadata.decision_needed.memory_id).toBe(memoryId);
    expect((await getTask(id))?.metadata).toMatchObject({ depends_on: [decision.id] });
    expect((await getTask(id))?.metadata.waits_on).toBeUndefined();
    expect((await getTask(id))?.metadata.memory_ids).toContain(memoryId);
  });

  it('creates one gate for a chunked decision memory and settles it from its base id', async () => {
    const C = 'private-decision-chunked';
    const a = await ready('chunked decision task one', C);
    const b = await ready('chunked decision task two', C);
    const question = 'Shared cache or per-user cache for the long-lived session cache?';
    const content = `${question}\n\n${'The cache stores rendered widgets across many tenants. '.repeat(80)}`;
    const { ids } = await storeMemory(content, {
      collection: C,
      typed: {
        kind: 'decision', status: 'needed', owner: 'tester',
        options: ['shared', 'per user'], recommendation: 'shared', task_ids: [a, b],
      },
    });
    expect(ids.length).toBeGreaterThan(1);
    const baseId = ids[0].replace(/-\d+$/, '');
    const tasks = await decisionTasks(C);
    expect(tasks).toHaveLength(1);
    const decision = tasks[0];
    expect(decision.metadata.decision_needed).toMatchObject({ question, memory_id: baseId });
    expect(decision.metadata.memory_ids).toEqual([baseId]);
    expect((await getTask(a))?.metadata.depends_on).toContain(decision.id);
    expect((await waitingOn({ collection: C })).decisions.map(d => d.id)).toEqual([decision.id]);
    const openItems = await findOpenItems(C, question, [a]);
    expect(openItems.filter(i => i.kind === 'decision')).toEqual([
      expect.objectContaining({ id: decision.id, memory_id: baseId }),
    ]);
    expect(openItems.some(i => i.id === baseId || i.id.startsWith(`${baseId}-`))).toBe(false);

    await updateMemory(baseId, { status: 'accepted', note: 'shared cache' });
    const { settleDecisionTaskForMemory } = await import('./decisions.js');
    expect(await settleDecisionTaskForMemory(baseId, 'Decision recorded: shared cache', C)).toBe(true);
    expect((await getTask(decision.id))?.metadata.status).toBe('complete');
    expect((await waitingOn({ collection: C })).decisions).toEqual([]);
  });

  it('rejects moving a decision to needed without the two options a gate needs', async () => {
    const C = 'private-decision-invalid';
    const { ids: [id] } = await storeMemory('Pick a color', {
      collection: C, typed: { kind: 'decision', status: 'proposed' },
    });
    await expect(updateMemory(id, { status: 'needed' })).rejects.toThrow(/two options/);
  });

  it('settles a gate through a superseded decision memory chain', async () => {
    const C = 'private-decision-chain';
    const { ids: [old] } = await storeMemory('Pick a region', {
      collection: C, typed: { kind: 'decision', status: 'needed', owner: 'tester', options: ['east', 'west'] },
    });
    const { ids: [replacement] } = await storeMemory('Pick a region (with latency numbers)', {
      collection: C, supersedes: old,
      typed: { kind: 'decision', status: 'needed', owner: 'tester', options: ['east', 'west'] },
    });
    const id = await createTask('deploy to the chosen region', {
      status: 'pending', value: 'test value', acceptance: 'test acceptance', size_hint: 'small',
      waits_on: [old],
    }, C);
    const decision = (await decisionTasks(C))[0];
    expect(decision.metadata.decision_needed.memory_id).toBe(replacement);
    expect((await getTask(id))?.metadata.depends_on).toContain(decision.id);
    await updateMemory(replacement, { status: 'accepted', note: 'east' });
    const { settleDecisionTaskForMemory } = await import('./decisions.js');
    expect(await settleDecisionTaskForMemory(old, 'Decision recorded: east', C)).toBe(true);
    expect((await getTask(decision.id))?.metadata.status).toBe('complete');
  });
});
