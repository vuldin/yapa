import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, getStore, resetStore, setStore } from '../store/index.js';
import { backfillImpactHistory } from './backfill.js';

const oldTs = 1_700_000_000;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-backfill-edge-'));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester', YAPA_IMPACT_ENABLED: 'true', YAPA_IMPACT_DIR: join(dir, 'impact'),
    YAPA_LOCAL_STORE_PATH: join(dir, 'store'), YAPA_SYNC_ENABLED: 'false',
  }));
  setStore(createLocalStore(join(dir, 'store')));
});

afterEach(() => {
  resetStore();
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

describe('impact backfill edge cases', () => {
  it('groups chunks by parent_id, falls back to id prefixes, and keeps distinct parents separate', async () => {
    const C = 'project-chunk-groups';
    const store = getStore();
    const add = (id: string, metadata: Record<string, any>) =>
      store.addDocument(C, id, id, {
        type: 'memory', created_at: oldTs, source: 'agent', salience: 1, sector: 'semantic', ...metadata,
      });
    await add('parent-a-0', { parent_id: 'parent-a', chunk_total: 2, chunk_index: 0 });
    await add('parent-a-1', { parent_id: 'parent-a', chunk_total: 2, chunk_index: 1 });
    await add('legacy-b-0', { chunk_total: 2, chunk_index: 0 });
    await add('legacy-b-1', { chunk_total: 2, chunk_index: 1 });
    await add('distinct-0', { parent_id: 'parent-c', chunk_total: 3, chunk_index: 0 });
    await add('distinct-1', { parent_id: 'parent-d', chunk_total: 3, chunk_index: 1 });
    await add('distinct-2', { parent_id: 'parent-e', chunk_total: 3, chunk_index: 2 });

    const result = await backfillImpactHistory({ dryRun: true });

    expect(result.scanned).toMatchObject({ collections: 1, memories: 5, tasks: 0 });
    expect(result.events.memory_created).toBe(5);
    expect(result.skipped).toBe(0);
  });

  it('counts a completed task without a close timestamp as skipped while still emitting task.created', async () => {
    const C = 'project-missing-close';
    const store = getStore();
    await store.addDocument(C, 'tester-1', 'closed without a timestamp', {
      type: 'task', id: 'tester-1', status: 'complete', created_at: oldTs,
    });
    await store.addDocument(C, 'untimed-memory', 'memory with no created_at', {
      type: 'memory', created_at: 'garbage', source: 'agent',
    });

    const result = await backfillImpactHistory({ dryRun: true });

    expect(result.events).toMatchObject({ memory_created: 0, task_created: 1, task_closed: 0 });
    expect(result.skipped).toBe(2);
  });
});
