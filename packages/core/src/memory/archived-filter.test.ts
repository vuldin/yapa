import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, resetStore, setStore } from '../store/index.js';
import { patchDocument } from '../store/index.js';
import { storeMemory } from './store.js';
import { listMemories } from './list.js';
import { recallMemory } from './recall.js';

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-archived-filter-'));
  setConfig(createConfig({ YAPA_USERNAME: 'tester' }));
});
beforeEach(() => {
  setStore(createLocalStore(dir));
});
afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

describe('archived memory filtering', () => {
  it('hides archived memories from list and recall by default, and includes them on request', async () => {
    const collection = 'private-archive-filter';
    const { ids: [active] } = await storeMemory('Acme prod maintenance is on Thursdays at 02:00 UTC.', { collection, salience: 2 });
    const { ids: [archived] } = await storeMemory('Acme staging maintenance is on Tuesdays at 04:00 UTC.', { collection, salience: 2 });
    await patchDocument(collection, archived, { archived: true });

    expect((await listMemories({ collection })).map(m => m.id)).toEqual([active]);
    expect((await listMemories({ collection, include_archived: true })).map(m => m.id).sort())
      .toEqual([active, archived].sort());

    expect((await recallMemory('acme maintenance', { collection, nResults: 5, boost: false })).map(h => h.id))
      .toEqual([active]);
    expect((await recallMemory('acme maintenance', { collection, nResults: 5, include_archived: true, boost: false }))
      .map(h => h.id).sort()).toEqual([active, archived].sort());
  });
});
