import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  beginSpecRevalidation, createConfig, createLocalStore, endSpecRevalidation, recordSpecRevalidationProgress,
  resetConfig, resetStore, setConfig, setStore,
} from '@yapa/core';
import { registerTools } from './tools.js';

const tools = new Map<string, any>();
let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-dsh-status-'));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_LOCAL_STORE_PATH: join(dir, 'store'),
    YAPA_LOCAL_COORD_DIR: join(dir, 'coord'),
  }));
  registerTools({ tools: { register: (def: any) => { tools.set(def.name, def); return () => {}; } } } as any);
});
afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

describe('DSH yapa_status', () => {
  it('checks the active local store and reports failures instead of always healthy', async () => {
    try {
      const def = tools.get('yapa_status');
      setStore(createLocalStore(join(dir, 'store')));
      const ok = await def.execute({}, { signal: new AbortController().signal });
      expect(ok.healthy).toBe(true);
      expect(def.output.render({}, ok)[0].text).toContain('embedded local store');

      setStore({
        kind: 'local',
        listCollections: async () => { throw new Error('disk unavailable'); },
      } as any);
      const failed = await def.execute({}, { signal: new AbortController().signal });
      expect(failed.healthy).toBe(false);
      expect(def.output.render({}, failed)[0].text).toMatch(/could not read the embedded local store/);
    } finally {
      resetStore();
    }
  });

  it('reports a revalidating spec-change batch and its completed/total progress', async () => {
    beginSpecRevalidation({ collection: 'project-status-revalidating', batchId: 'vuldin-1653' });
    recordSpecRevalidationProgress('project-status-revalidating', 'vuldin-1653', { completed: 2, total: 5 });
    try {
      setStore(createLocalStore(join(dir, 'store')));
      const def = tools.get('yapa_status');
      const result = await def.execute({}, { signal: new AbortController().signal });
      expect(result.healthy).toBe(true);
      expect(result.revalidating).toEqual([{
        state: 'revalidating', collection: 'project-status-revalidating',
        batchId: 'vuldin-1653', completed: 2, total: 5,
      }]);
      expect(def.output.render({}, result)[0].text)
        .toContain('Revalidating spec-change batch vuldin-1653 in project-status-revalidating: 2/5 tasks revalidated.');
    } finally {
      endSpecRevalidation('project-status-revalidating', 'vuldin-1653');
      resetStore();
    }
  });
});
