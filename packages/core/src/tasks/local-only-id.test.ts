import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setConfig, resetConfig, createConfig } from '../config.js';
import { setStore, resetStore, createLocalStore } from '../store/index.js';
import { setSyncBackend } from '../sync/backend.js';
import { createTask } from './create.js';

let dir: string;
const nextTaskId = vi.fn(async () => 'tester-500');
const maxTaskNumber = vi.fn(async () => 999);

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'yapa-local-id-'));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_SYNC_ENABLED: 'true',
    YAPA_SYNC_DATABASE_URL: 'postgres://x',
    YAPA_LOCAL_COORD_DIR: join(dir, 'coord'),
  }));
  setStore(createLocalStore(dir));
  // A backend whose coordination would hand out a remote-looking id if asked.
  setSyncBackend({ coordination: { nextTaskId }, maxTaskNumber } as any);
});

afterAll(async () => {
  setSyncBackend(undefined);
  resetStore();
  resetConfig();
  await rm(dir, { recursive: true, force: true });
});

beforeEach(() => {
  nextTaskId.mockClear();
  maxTaskNumber.mockClear();
});

describe('task ids in local-only collections', () => {
  it('never ask the shared backend and do not reuse its numbers', async () => {
    const id = await createTask('a private task', {}, 'private-notes');
    expect(id).toMatch(/^tester-\d+$/);
    expect(nextTaskId).not.toHaveBeenCalled();
    expect(maxTaskNumber).not.toHaveBeenCalled();
  });

  it('still use the backend for a shared collection', async () => {
    const id = await createTask('a shared task', {}, 'project-acme');
    expect(id).toBe('tester-500');
    expect(nextTaskId).toHaveBeenCalled();
    expect(maxTaskNumber).not.toHaveBeenCalled();
  });
});
