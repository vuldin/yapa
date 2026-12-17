import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setConfig, resetConfig, createConfig } from '../config.js';
import { setStore, resetStore, createLocalStore, getStore, getDocumentsByIds, getDocumentsByFilter } from '../store/index.js';
import { createTask as createTaskRaw } from '../tasks/create.js';
import { updateTask } from '../tasks/update.js';
import { requireCoordination } from '../sync/coordination.js';
import { createNewCollection } from './manage.js';
import { moveDocuments } from './move.js';

let dir: string;
let n = 0;

// These fixtures exercise moving tasks, not the intake gate.
const createTask = (
  title: string,
  options: Parameters<typeof createTaskRaw>[1] = {},
  requested?: string,
) => createTaskRaw(title, {
  status: 'pending', value: 'test value', acceptance: 'test acceptance', size_hint: 'small', ...options,
}, requested);
const fresh = (prefix: string) => `${prefix}-${++n}`;
const all = (col: string) => getDocumentsByFilter(col, {}, 1000);

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-move-test-'));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_DEVICE_ID: 'dev-A',
    YAPA_LOCAL_COORD_DIR: join(dir, 'coord'),
    YAPA_LEASE_STATE_DIR: join(dir, 'leases'),
  }));
  setStore(createLocalStore(join(dir, 'store')));
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

describe('moveDocuments', () => {
  it('moves selected docs and their chunks, leaving the rest of the source alone', async () => {
    const from = fresh('private-src');
    const into = fresh('private-dst');
    await createNewCollection(from);
    await createNewCollection(into);
    const store = getStore();
    await store.addDocument(from, 'mem-1', 'the broker port is 9000', {
      type: 'memory', is_synced: true, origin_user: 'tester', remote_checked_at: 123, tags: ['infra'],
    });
    await store.addDocument(from, 'mem-long-0', 'first half of a long memory', {
      type: 'memory', is_synced: true, parent_id: 'mem-long', chunk_index: 0,
    });
    await store.addDocument(from, 'mem-long-1', 'second half of a long memory', {
      type: 'memory', is_synced: true, parent_id: 'mem-long', chunk_index: 1,
    });
    await store.addDocument(from, 'mem-left', 'stays in the source', { type: 'memory', is_synced: true });
    await store.addDocument(into, 'existing', 'already in the target', { type: 'memory', is_synced: true });

    const dry = await moveDocuments(from, into, ['mem-1', 'mem-long-0'], { dryRun: true });
    expect(dry).toMatchObject({ from, into, dryRun: true, moved: 3 });
    expect(dry.ids).toEqual(['mem-1', 'mem-long-0', 'mem-long-1']);
    expect((await all(into)).map(d => d.id)).toEqual(['existing']);

    const r = await moveDocuments(from, into, ['mem-1', 'mem-long-0']);
    expect(r).toMatchObject({ dryRun: false, moved: 3, byType: { memory: 3 } });
    const before = await all(from);
    expect(before.map(d => d.id)).toEqual(['mem-left']);
    const moved = await getDocumentsByIds(into, r.ids);
    expect(moved).toHaveLength(3);
    const mem1 = moved.find(d => d.id === 'mem-1')!;
    expect(mem1.content).toBe('the broker port is 9000');
    expect(mem1.metadata).toMatchObject({ type: 'memory', is_synced: false, tags: ['infra'] });
    expect(mem1.metadata.remote_checked_at).toBeUndefined();
    expect(moved.filter(d => d.id.startsWith('mem-long-')).map(d => d.metadata.chunk_index).sort()).toEqual([0, 1]);
  });

  it('refuses a missing target, a target clash, and internal state documents before changing anything', async () => {
    const from = fresh('private-src');
    const into = fresh('private-dst');
    await createNewCollection(from);
    await getStore().addDocument(from, 'mem-1', 'one', { type: 'memory', is_synced: true });
    await getStore().addDocument(from, '__decay_sentinel__', 'state', { type: 'decay_sentinel' });

    await expect(moveDocuments(from, 'no-such-target', ['mem-1'])).rejects.toThrow(/does not exist/);
    await expect(moveDocuments(from, into, ['mem-1'])).rejects.toThrow(/does not exist/);
    await createNewCollection(into);
    await getStore().addDocument(into, 'mem-1', 'already there', { type: 'memory', is_synced: true });
    await expect(moveDocuments(from, into, ['mem-1'])).rejects.toThrow(/already holds 1 of these/);
    await expect(moveDocuments(from, into, ['__decay_sentinel__'])).rejects.toThrow(/internal YAPA state/);
    expect((await getDocumentsByIds(from, ['mem-1', '__decay_sentinel__'])).map(d => d.id).sort()).toEqual(['__decay_sentinel__', 'mem-1']);
  });

  it('leaves the source intact when target verification fails after a partial write', async () => {
    const from = fresh('private-src');
    const into = fresh('private-dst');
    await createNewCollection(from);
    await createNewCollection(into);
    const store = getStore();
    const task = await createTask('rotate the signing key', {}, from);
    await updateTask(task, { status: 'in_progress' }, { session: 's1' });
    await store.addDocument(from, 'mem-1', 'first', { type: 'memory', is_synced: true });
    const original = store.addDocumentsBatch.bind(store);
    const spy = vi.spyOn(store, 'addDocumentsBatch').mockImplementation(async (collection, docs) => {
      await original(collection, docs.slice(0, 1));
    });
    let spyCalls = 0;
    try {
      await expect(moveDocuments(from, into, [task, 'mem-1'])).rejects.toThrow('Move verification failed');
      spyCalls = spy.mock.calls.length;
    } finally {
      spy.mockRestore();
    }
    expect(spyCalls).toBe(1);
    expect((await all(from)).map(d => d.id).sort()).toEqual(['mem-1', task].sort());
    expect((await all(into)).map(d => d.id)).toEqual(['mem-1']);
    const coord = await requireCoordination();
    expect((await coord.leaseList(from)).leases.map(l => l.key)).toContain(task);
    expect((await coord.leaseList(into)).leases).toEqual([]);
  });

  it('moves a claimed task with its claim', async () => {
    const from = fresh('private-src');
    const into = fresh('private-dst');
    await createNewCollection(from);
    await createNewCollection(into);
    const id = await createTask('rotate the signing key', {}, from);
    await updateTask(id, { status: 'in_progress' }, { session: 's1', title: 'rotation' });
    const coord = await requireCoordination();

    const dry = await moveDocuments(from, into, [id], { dryRun: true });
    expect(dry.leases).toEqual({ moved: 1, kept: [] });
    expect((await coord.leaseList(from)).leases.map(l => l.key)).toContain(id);
    expect((await coord.leaseList(into)).leases).toEqual([]);

    const r = await moveDocuments(from, into, [id]);
    expect(r.leases).toEqual({ moved: 1, kept: [] });
    expect((await coord.leaseList(into)).leases.map(l => [l.key, l.holder.session, l.title])).toEqual([[id, 's1', 'rotation']]);
    expect((await coord.leaseList(from)).leases.filter(l => !l.expired)).toEqual([]);
    expect((await getDocumentsByIds(from, [id]))).toEqual([]);
    expect((await getDocumentsByIds(into, [id])).map(d => d.metadata.type)).toEqual(['task']);
  });

  it('leaves a claim in the source when the target refuses it', async () => {
    const from = fresh('private-src');
    const into = fresh('private-dst');
    await createNewCollection(from);
    await createNewCollection(into);
    const id = await createTask('contended task', {}, from);
    await updateTask(id, { status: 'in_progress' }, { session: 's1' });
    const coord = await requireCoordination();
    await coord.leaseAcquire({ collection: into, key: id, session: 'other' });

    const dry = await moveDocuments(from, into, [id], { dryRun: true });
    expect(dry.leases).toEqual({ moved: 0, kept: [id] });

    const r = await moveDocuments(from, into, [id]);
    expect(r.leases).toEqual({ moved: 0, kept: [id] });
    expect((await coord.leaseList(from)).leases.filter(l => !l.expired).map(l => l.key)).toContain(id);
    expect((await coord.leaseList(into)).leases.filter(l => !l.expired).find(l => l.key === id)?.holder.session).toBe('other');
  });

  it('reports a dry-run scope conflict as kept', async () => {
    const from = fresh('private-src');
    const into = fresh('private-dst');
    await createNewCollection(from);
    await createNewCollection(into);
    const id = await createTask('shared-scope task', {}, from);
    const coord = await requireCoordination();
    await coord.leaseAcquire({ collection: from, key: id, session: 's1', scope: ['res:shared'] });
    await coord.leaseAcquire({ collection: into, key: 'other-work', session: 's2', scope: ['res:shared'] });

    const dry = await moveDocuments(from, into, [id], { dryRun: true });
    expect(dry.leases).toEqual({ moved: 0, kept: [id] });
  });

  it('reports unchecked lease state on a dry run when coordination is unavailable', async () => {
    const from = fresh('project-shared-src');
    const into = fresh('project-shared-dst');
    await createNewCollection(from);
    await createNewCollection(into);
    await getStore().addDocument(from, 'task-1', 'a shared task', { type: 'task', status: 'pending' });
    const base = {
      YAPA_USERNAME: 'tester', YAPA_DEVICE_ID: 'dev-A',
      YAPA_LOCAL_COORD_DIR: join(dir, 'coord'), YAPA_LEASE_STATE_DIR: join(dir, 'leases'),
    };
    setConfig(createConfig({
      ...base, YAPA_SYNC_ENABLED: 'true',
      YAPA_SYNC_DATABASE_URL: 'postgres://u:p@127.0.0.1:9/db',
    }));
    try {
      const dry = await moveDocuments(from, into, ['task-1'], { dryRun: true });
      expect(dry.leases).toEqual({ moved: 0, kept: [], unchecked: true });
    } finally {
      setConfig(createConfig(base));
    }
  }, 30_000);

  it('does not return a partial preview when a mixed local/shared move cannot read the remote side', async () => {
    const from = fresh('private-mixed-src');
    const into = fresh('project-mixed-dst');
    await createNewCollection(from);
    await createNewCollection(into);
    await getStore().addDocument(from, 'task-1', 'a local task', { type: 'task', status: 'pending' });
    const base = {
      YAPA_USERNAME: 'tester', YAPA_DEVICE_ID: 'dev-A',
      YAPA_LOCAL_COORD_DIR: join(dir, 'coord'), YAPA_LEASE_STATE_DIR: join(dir, 'leases'),
    };
    setConfig(createConfig({
      ...base, YAPA_SYNC_ENABLED: 'true',
      YAPA_SYNC_DATABASE_URL: 'postgres://u:p@127.0.0.1:9/db',
    }));
    try {
      const dry = await moveDocuments(from, into, ['task-1'], { dryRun: true });
      expect(dry.leases).toEqual({ moved: 0, kept: [], unchecked: true });
    } finally {
      setConfig(createConfig(base));
    }
  }, 30_000);
});
