import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const listTasksMock = vi.hoisted(() => ({
  fn: vi.fn(),
  real: undefined as undefined | ((filters?: any) => Promise<any>),
}));
vi.mock('@yapa/core', async importOriginal => {
  const actual = await importOriginal<any>();
  listTasksMock.real = actual.listTasks;
  listTasksMock.fn.mockImplementation(actual.listTasks);
  return { ...actual, listTasks: listTasksMock.fn };
});

import {
  claimsFor, createConfig, createLocalStore, createTaskWithMetadata, getTask, resetConfig, resetStore, setConfig, setStore, updateTask,
} from '@yapa/core';
import { clearSupervisorState, readSupervisorState, recordHookPrompt, releaseSessionWork } from './hooks-supervisor.js';

let dir: string;
let previousPluginData: string | undefined;

afterEach(() => {
  clearSupervisorState('sup-list-error');
  clearSupervisorState('sup-end-nofolder');
  resetStore();
  resetConfig();
  listTasksMock.fn.mockImplementation(listTasksMock.real!);
  if (previousPluginData === undefined) delete process.env.CLAUDE_PLUGIN_DATA;
  else process.env.CLAUDE_PLUGIN_DATA = previousPluginData;
  rmSync(dir, { recursive: true, force: true });
});

describe('Claude Code hook task supervisor prompt matching', () => {
  it('skips adoption on a listTasks failure and adopts after the read recovers', async () => {
    dir = mkdtempSync(join(tmpdir(), 'yapa-hooks-supervisor-'));
    previousPluginData = process.env.CLAUDE_PLUGIN_DATA;
    process.env.CLAUDE_PLUGIN_DATA = join(dir, 'plugin-data');
    mkdirSync(join(dir, 'project'), { recursive: true });
    setConfig(createConfig({
      YAPA_USERNAME: 'tester',
      YAPA_SYNC_ENABLED: 'false',
      YAPA_LOCAL_STORE_PATH: join(dir, 'store'),
      YAPA_SYNC_HEALTH_FILE: 'off',
    }));
    setStore(createLocalStore(join(dir, 'store')));
    const collection = 'project-sup-list-error';
    const task = await createTaskWithMetadata('Recover a task prompt match', {
      status: 'pending', value: 'v', acceptance: 'a', size_hint: 'small',
    }, collection);

    listTasksMock.fn.mockRejectedValueOnce(new Error('task list down'));
    await recordHookPrompt('sup-list-error', join(dir, 'project'), collection, `continue ${task.id}`, 1);
    expect(readSupervisorState('sup-list-error').primaryTaskId).toBeUndefined();
    expect((await getTask(task.id))?.metadata.status).toBe('pending');

    await recordHookPrompt('sup-list-error', join(dir, 'project'), collection, `continue ${task.id}`, 2);
    expect(readSupervisorState('sup-list-error').primaryTaskId).toBe(task.id);
    expect((await getTask(task.id))?.metadata.status).toBe('in_progress');
  });
});

describe('Claude Code hook SessionEnd release', () => {
  it('releases an in-progress claim when the recorded state has no cwd or collection', async () => {
    dir = mkdtempSync(join(tmpdir(), 'yapa-hooks-supervisor-end-'));
    previousPluginData = process.env.CLAUDE_PLUGIN_DATA;
    process.env.CLAUDE_PLUGIN_DATA = join(dir, 'plugin-data');
    setConfig(createConfig({
      YAPA_USERNAME: 'tester',
      YAPA_SYNC_ENABLED: 'false',
      YAPA_LOCAL_STORE_PATH: join(dir, 'store'),
      YAPA_SYNC_HEALTH_FILE: 'off',
    }));
    setStore(createLocalStore(join(dir, 'store')));
    const sid = 'sup-end-nofolder';
    const collection = 'project-sup-end-nofolder';
    const task = await createTaskWithMetadata('Copied state has no collection', {
      status: 'pending', value: 'v', acceptance: 'a', size_hint: 'small', created_by_session: sid,
    }, collection);
    await updateTask(task.id, { status: 'in_progress' }, { session: sid });

    mkdirSync(join(dir, 'plugin-data', 'sessions'), { recursive: true });
    writeFileSync(join(dir, 'plugin-data', 'sessions', `${sid}.supervisor`), JSON.stringify({
      sessionId: sid, todos: [], tools: [], createdByTurn: {}, workSignalSeen: true, primaryTaskId: task.id,
    }));

    const released = await releaseSessionWork(sid, undefined);

    expect(released.written).toContainEqual({ collection, id: task.id });
    expect((await getTask(task.id))?.metadata.status).toBe('pending');
    expect((await claimsFor(collection))?.get(task.id)).toBeUndefined();
    expect(readSupervisorState(sid).primaryTaskId).toBeUndefined();
  });
});
