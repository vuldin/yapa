import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';

const store = vi.hoisted(() => ({
  listCollections: vi.fn(),
  getCollectionCount: vi.fn(),
  getDocumentsByFilter: vi.fn(),
}));
vi.mock('../store/index.js', async importOriginal => ({
  ...(await importOriginal<any>()),
  listCollections: store.listCollections,
  getCollectionCount: store.getCollectionCount,
  getDocumentsByFilter: store.getDocumentsByFilter,
}));

import { backfillImpactHistory } from './backfill.js';

let dir: string;

afterEach(() => {
  store.listCollections.mockReset();
  store.getCollectionCount.mockReset();
  store.getDocumentsByFilter.mockReset();
  resetConfig();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('impact backfill failure reporting', () => {
  it('surfaces the per-collection document cap instead of reporting an empty backfill', async () => {
    dir = mkdtempSync(join(tmpdir(), 'yapa-backfill-cap-'));
    setConfig(createConfig({
      YAPA_USERNAME: 'tester', YAPA_IMPACT_ENABLED: 'true', YAPA_IMPACT_DIR: join(dir, 'impact'),
      YAPA_LOCAL_STORE_PATH: join(dir, 'store'), YAPA_SYNC_ENABLED: 'false',
    }));
    store.listCollections.mockResolvedValue([{ name: 'project-too-big' }]);
    store.getCollectionCount.mockResolvedValue(100_001);

    await expect(backfillImpactHistory({ dryRun: true }))
      .rejects.toThrow(/project-too-big.*100000-document backfill scan limit/);
    expect(store.getDocumentsByFilter).not.toHaveBeenCalled();
  });

  it('propagates a collection read failure instead of treating it as empty', async () => {
    dir = mkdtempSync(join(tmpdir(), 'yapa-backfill-read-fail-'));
    setConfig(createConfig({
      YAPA_USERNAME: 'tester', YAPA_IMPACT_ENABLED: 'true', YAPA_IMPACT_DIR: join(dir, 'impact'),
      YAPA_LOCAL_STORE_PATH: join(dir, 'store'), YAPA_SYNC_ENABLED: 'false',
    }));
    store.listCollections.mockResolvedValue([{ name: 'project-broken' }]);
    store.getCollectionCount.mockResolvedValue(1);
    store.getDocumentsByFilter.mockRejectedValue(new Error('store read failed for project-broken'));

    await expect(backfillImpactHistory({ dryRun: true })).rejects.toThrow('store read failed for project-broken');
  });
});
