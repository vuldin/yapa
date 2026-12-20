import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Mimic the local store's limit slice so the test proves the max-id scan is
// not cut off at 1000 tasks in a large collection.
const limitSeen = vi.hoisted(() => ({ value: 0 }));
vi.mock('../store/index.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../store/index.js')>();
  const docs = Array.from({ length: 1000 }, (_, i) => ({
    id: `tester-${i + 1}`,
    content: `task ${i + 1}`,
    metadata: { type: 'task' },
    collection: 'project-big',
  }));
  docs.push({ id: 'tester-1500', content: 'latest task', metadata: { type: 'task' }, collection: 'project-big' });
  return {
    ...actual,
    listCollections: vi.fn(async () => [{ name: 'project-big', count: docs.length }]),
    getDocumentsByFilter: vi.fn(async (_collection: string, _filter: Record<string, any>, limit = 1000) => {
      limitSeen.value = limit;
      return docs.slice(0, limit);
    }),
  };
});

import { createConfig, resetConfig, setConfig } from '../config.js';
import { getNextTaskId } from './create.js';

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-next-task-id-'));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_SYNC_ENABLED: 'false',
    YAPA_LOCAL_COORD_DIR: join(root, 'coord'),
  }));
});

afterAll(() => {
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

describe('getNextTaskId in a large collection', () => {
  it('sees past the first 1000 tasks and allocates above the highest id', async () => {
    const id = await getNextTaskId();
    expect(limitSeen.value).toBeGreaterThan(1000);
    expect(id).toBe('tester-1501');
  });
});
