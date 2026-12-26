import { describe, expect, it, vi } from 'vitest';

const { wrappedNames } = vi.hoisted(() => ({ wrappedNames: new Set<string>() }));
vi.mock('./sync-on-write.js', () => ({
  withSyncOnWrite: <T extends { name: string }>(def: T): T => {
    wrappedNames.add(def.name);
    return def;
  },
}));

import { isSyncOnWriteTool } from '@yapa/core';
import { registerTools } from './tools.js';
import { registerMaintenanceTools } from './tools-maintenance.js';
import { registerAdvancedTools } from './tools-advanced.js';
import { registerSpecPublish } from './spec-publish.js';

describe('DSH sync-on-write wiring', () => {
  it('passes every registered tool through withSyncOnWrite', () => {
    const tools = new Map<string, any>();
    const ctx = {
      tools: { register: (def: any) => { tools.set(def.name, def); return () => {}; } },
      on: () => () => {},
    } as any;
    registerTools(ctx);
    registerMaintenanceTools(ctx, () => ({} as any));
    registerAdvancedTools(ctx);
    registerSpecPublish(ctx);

    const writeTools = [...tools.keys()].filter(name => isSyncOnWriteTool(name));
    expect(writeTools).toEqual(expect.arrayContaining([
      'yapa_act', 'yapa_task_create', 'yapa_task_update', 'yapa_task_complete', 'yapa_memory_store',
      'yapa_memory_expire', 'yapa_janitor_now', 'yapa_spec_propose', 'yapa_spec_publish',
    ]));
    for (const name of writeTools) expect(wrappedNames.has(name)).toBe(true);
  });
});
