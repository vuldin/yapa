import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, getDocumentsByFilter, resetStore, setStore } from '../store/index.js';
import { captureTurn, type CaptureDeps } from './capture.js';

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

function deps(tasks: Array<{ title: string; requested: boolean; tags?: string[]; priority?: 'high' }>): Partial<CaptureDeps> {
  return {
    followThrough: vi.fn(async () => ({ judged: 0, changes: [] })) as any,
    extractTurn: vi.fn(async () => ({ memories: [], tasks })) as any,
    extractMemories: vi.fn(async () => []) as any,
    log: vi.fn(),
    record: vi.fn(),
  };
}

describe('capture creates tasks from a multi-task turn', () => {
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

  it('does nothing when task capture is off', async () => {
    const d = deps([{ title: 'Fix something specific', requested: true }]);
    const r = await captureTurn(input, { ...options, tasksEnabled: false }, d as CaptureDeps);
    expect(r.tasks).toBeUndefined();
    expect(await getDocumentsByFilter(C, { type: 'task' }, 50)).toHaveLength(0);
  });
});
