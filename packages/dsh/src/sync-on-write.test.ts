import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { scheduleSyncSoon } = vi.hoisted(() => ({ scheduleSyncSoon: vi.fn() }));
vi.mock('@yapa/core', async importOriginal => ({ ...(await importOriginal<any>()), scheduleSyncSoon }));

import {
  createConfig, createLocalStore, isSyncOnWriteTool, resetConfig, resetStore, setConfig, setStore,
} from '@yapa/core';
import { registerTools } from './tools.js';
import { registerMaintenanceTools } from './tools-maintenance.js';
import { registerAdvancedTools } from './tools-advanced.js';
import { resolveConfig } from './config.js';
import { withSyncOnWrite } from './sync-on-write.js';

describe('withSyncOnWrite', () => {
  beforeEach(() => scheduleSyncSoon.mockClear());

  it('schedules a push after a DSH write tool resolves, not for a read', async () => {
    const write = withSyncOnWrite({ name: 'yapa_task_create', execute: async () => ({ ok: true }) });
    const read = withSyncOnWrite({ name: 'yapa_task_list', execute: async () => ({ ok: true }) });

    await expect(write.execute({}, {})).resolves.toEqual({ ok: true });
    expect(scheduleSyncSoon).toHaveBeenCalledTimes(1);

    await read.execute({}, {});
    expect(scheduleSyncSoon).toHaveBeenCalledTimes(1);
  });

  it('does not schedule when the tool throws', async () => {
    const failing = withSyncOnWrite({
      name: 'yapa_task_update',
      execute: async () => { throw new Error('refused'); },
    });
    await expect(failing.execute({}, {})).rejects.toThrow('refused');
    expect(scheduleSyncSoon).not.toHaveBeenCalled();
  });

  it('recognizes DSH-prefixed and bare write tool names from core', () => {
    for (const name of ['yapa_task_create', 'yapa_task_complete', 'yapa_memory_store', 'yapa_janitor_now', 'yapa_memory_expire', 'yapa_spec_publish']) {
      expect(isSyncOnWriteTool(name)).toBe(true);
    }
    expect(isSyncOnWriteTool('yapa_act')).toBe(true);
    expect(isSyncOnWriteTool('task_create')).toBe(true);
    expect(isSyncOnWriteTool('yapa_task_list')).toBe(false);
    expect(isSyncOnWriteTool('yapa_memory_recall')).toBe(false);
  });
});

describe('registered DSH tools', () => {
  let dir: string;
  const tools = new Map<string, any>();

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'yapa-dsh-sync-on-write-'));
    setConfig(createConfig({
      YAPA_USERNAME: 'tester',
      YAPA_SYNC_HEALTH_FILE: join(dir, 'sync-health.json'),
      YAPA_JANITOR_MAX_DEMOTIONS: '0',
    }));
    setStore(createLocalStore(join(dir, 'store')));
    const ctx = {
      tools: {
        register: (def: any) => { tools.set(def.name, def); return () => {}; },
      },
    } as any;
    registerTools(ctx);
    registerMaintenanceTools(ctx, () => resolveConfig({}));
    registerAdvancedTools(ctx);
  });

  afterAll(() => {
    resetStore();
    resetConfig();
    rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => scheduleSyncSoon.mockClear());

  it('schedules after a write tool call reaches the store', async () => {
    const exec = { signal: new AbortController().signal } as any;
    const stored = await tools.get('yapa_memory_store').execute({ content: 'a synced memory', collection: 'global' }, exec);
    expect(stored.ids.length).toBeGreaterThan(0);
    expect(scheduleSyncSoon).toHaveBeenCalledTimes(1);
  });

  it('does not schedule after a read tool call', async () => {
    const exec = { signal: new AbortController().signal } as any;
    await tools.get('yapa_status').execute({}, exec);
    expect(scheduleSyncSoon).not.toHaveBeenCalled();
  });

  it('wraps maintenance write tools too', async () => {
    const exec = { signal: new AbortController().signal } as any;
    const result = await tools.get('yapa_memory_expire').execute({}, exec);
    expect(result.text).toContain('memories would be archived');
    expect(scheduleSyncSoon).toHaveBeenCalledTimes(1);
  });

  it('wraps advanced write tools too', async () => {
    const exec = { signal: new AbortController().signal } as any;
    const result = await tools.get('yapa_janitor_now').execute({}, exec);
    expect(result.message).toContain('Janitor sweep complete');
    expect(scheduleSyncSoon).toHaveBeenCalledTimes(1);
  });
});
