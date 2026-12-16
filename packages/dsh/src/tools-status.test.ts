import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, createLocalStore, resetConfig, resetStore, setConfig, setStore } from '@yapa/core';
import { registerTools } from './tools.js';

const tools = new Map<string, any>();
beforeAll(() => {
  setConfig(createConfig({ YAPA_USERNAME: 'tester' }));
  registerTools({ tools: { register: (def: any) => { tools.set(def.name, def); return () => {}; } } } as any);
});
afterAll(() => {
  resetStore();
  resetConfig();
});

describe('DSH yapa_status', () => {
  it('checks the active local store and reports failures instead of always healthy', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yapa-dsh-status-'));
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
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
