import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createConfig, createLocalStore, createTask, createTaskWithMetadata, resetConfig, resetStore, setConfig, setStore,
} from '@yapa/core';
import { registerActionGate } from './action-gate.js';

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-action-gate-'));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester', YAPA_SYNC_ENABLED: 'false',
    YAPA_LOCAL_STORE_PATH: join(dir, 'store'), YAPA_LOCAL_COORD_DIR: join(dir, 'coord'),
  }));
  setStore(createLocalStore(join(dir, 'store')));
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

const C = 'private-action-gate';
const DOR = { status: 'pending' as const, value: 'v', acceptance: 'a', size_hint: 'small' };

async function gate() {
  const pre: Array<(exec: any, next: () => Promise<any>) => Promise<any>> = [];
  const ctx = {
    on: (name: string, fn: any) => {
      if (name === 'tools/pre-execute') pre.push(fn);
      return () => {};
    },
  };
  registerActionGate(ctx as any, () => ({ tasksEnabled: true }) as any);
  return pre[0];
}

describe('DSH action gate', () => {
  it('refuses direct completion and integration of code work with the finish action', async () => {
    const check = await gate();
    const task = await createTaskWithMetadata('Integrated code work', {
      ...DOR,
      integration: { status: 'merged', branch: 'b', worktree: '/tmp/wt', commit: 'c', mergeCommit: 'm', updatedAt: 1 },
    }, C);
    const complete = await check({
      name: 'yapa_task_complete', arguments: { id: task.id }, agent: { id: 'sess-gate' },
    }, async () => ({ kind: 'allow' }));
    expect(complete).toMatchObject({ kind: 'deny' });
    expect(complete.reason).toContain(`yapa_act({ action: "finish", task: "${task.id}" })`);

    const update = await check({
      name: 'yapa_task_update', arguments: { id: task.id, status: 'closed' }, agent: { id: 'sess-gate' },
    }, async () => ({ kind: 'allow' }));
    expect(update).toMatchObject({ kind: 'deny' });

    const other = await createTask('Ordinary work', DOR, C);
    const integrate = await check({
      name: 'yapa_task_integrate', arguments: { id: other }, agent: { id: 'sess-gate' },
    }, async () => ({ kind: 'allow' }));
    expect(integrate).toMatchObject({ kind: 'deny' });
    expect(integrate.reason).toContain('Direct integration');
  });

  it('leaves ordinary non-code completion and unintegrated task completion alone', async () => {
    const check = await gate();
    const ordinary = await createTask('Ordinary work', DOR, C);
    const next = vi.fn(async () => ({ kind: 'allow' }));
    expect(await check({
      name: 'yapa_task_complete', arguments: { id: ordinary }, agent: { id: 'sess-gate' },
    }, next)).toEqual({ kind: 'allow' });
    expect(next).toHaveBeenCalled();
  });
});
