import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setConfig, resetConfig, createConfig } from '../config.js';
import { setStore, resetStore, createLocalStore } from '../store/index.js';
import { storeMemory } from '../memory/store.js';
import { createTask } from './create.js';
import { updateTask } from './update.js';
import { waitingOn } from './waiting.js';

let dir: string;
const C = 'private-waiting-memory';

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'yapa-waiting-memory-test-'));
  setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_SYNC_ENABLED: 'false', YAPA_COMPACTION_THRESHOLD: '100000' }));
  setStore(createLocalStore(dir));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
  resetStore();
  resetConfig();
});

describe('waitingOn task opt-out', () => {
  it('keeps memory-derived decisions and questions when tasks are excluded', async () => {
    const { ids: [decisionId] } = await storeMemory('Decide the memory-only waiting path', {
      collection: C,
      typed: { kind: 'decision', status: 'needed', owner: 'tester', options: ['keep', 'drop'] },
    });
    const actionId = await createTask('Approve the memory-only waiting change', {
      tags: ['needs-human'], waits_on: [decisionId],
    }, C);
    const blockedId = await createTask('Blocked memory-only waiting work', {
      status: 'pending', value: 'test', acceptance: 'test', size_hint: '<= 1 day',
    }, C);
    await updateTask(blockedId, { paused: true, blockedReason: 'waiting on vendor' });

    const all = await waitingOn({ collection: C, user: 'tester' });
    // The memory is now the audit record; the open decision is carried by a task.
    expect(all.decisions.map(i => i.id)).not.toContain(decisionId);
    expect(all.decisions.find(i => i.waiting_tasks?.includes(actionId))?.id).toBeTruthy();
    expect(all.actions.map(i => i.id)).toContain(actionId);
    expect(all.blocked.map(i => i.id)).toContain(blockedId);

    const memoryOnly = await waitingOn({ collection: C, user: 'tester', includeTasks: false });
    expect(memoryOnly.decisions.map(i => i.id)).toContain(decisionId);
    expect(memoryOnly.decisions.find(i => i.id === decisionId)?.waiting_tasks).toBeUndefined();
    expect(memoryOnly.actions).toEqual([]);
    expect(memoryOnly.blocked).toEqual([]);
  });
});
