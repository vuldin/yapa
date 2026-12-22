import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setConfig, resetConfig, createConfig } from '../config.js';
import { setStore, resetStore, createLocalStore, getDocumentsByIds, patchDocument } from '../store/index.js';
import { createTask as createTaskRaw } from './create.js';
import { getTask, updateTask } from './update.js';
import { addDependency, removeDependency } from './dependencies.js';
import { deleteTask } from './delete.js';
import { searchTasks } from './search.js';
import { requireCoordination } from '../sync/coordination.js';

let dir: string;

// These fixtures exercise task lifecycle behavior, not the intake gate.
const createTask = (
  title: string,
  options: Parameters<typeof createTaskRaw>[1] = {},
  requested?: string,
) => createTaskRaw(title, {
  status: 'pending', value: 'test value', acceptance: 'test acceptance', size_hint: 'small', ...options,
}, requested);

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'yapa-tasks-test-'));
  setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_SYNC_ENABLED: 'true' }));
  setStore(createLocalStore(dir));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
  resetStore();
  resetConfig();
});

describe('updateTask title', () => {
  it('renames the task: content, metadata title and search follow, and it is re-synced', async () => {
    const id = await createTask('draft the quarterly report', { notes: 'keep it short' }, 'project-acme');
    await updateTask(id, { is_synced: true } as any);

    await updateTask(id, { title: 'rotate the broker TLS certificates' });

    const task = await getTask(id);
    expect(task?.title).toBe('rotate the broker TLS certificates');
    expect(task?.metadata.title).toBe('rotate the broker TLS certificates');
    expect(task?.metadata.notes).toBe('keep it short');
    expect(task?.metadata.is_synced).toBe(false);
    const [doc] = await getDocumentsByIds('project-acme', [id]);
    expect(doc.content).toBe('rotate the broker TLS certificates');

    const [top] = await searchTasks('TLS certificate rotation', { collection: 'project-acme' });
    expect(top.id).toBe(id);
  });
});

describe('create task stage validation', () => {
  it('refuses to create a closed task paused or blocked', async () => {
    const C = 'project-create-closed-paused';
    await expect(createTask('closed and paused', {
      status: 'complete', paused: true, resolution: 'done',
    }, C)).rejects.toThrow(/closed task cannot be created paused/);
    await expect(createTask('closed with a blocked reason', {
      status: 'complete', blockedReason: 'not really', resolution: 'done',
    }, C)).rejects.toThrow(/closed task cannot be created paused/);
  });
});

describe('removeDependency', () => {
  it('removes the edge from both sides', async () => {
    const a = await createTask('task a', {}, 'project-acme');
    const b = await createTask('task b', {}, 'project-acme');
    const c = await createTask('task c', {}, 'project-acme');
    await addDependency(a, b);
    await addDependency(a, c);

    await removeDependency(a, b);

    expect((await getTask(a))?.metadata.depends_on).toEqual([c]);
    expect((await getTask(b))?.metadata.blocks ?? []).toEqual([]);
    expect((await getTask(c))?.metadata.blocks).toEqual([a]);
  });

  it('clears a dangling edge when the other task is gone', async () => {
    const a = await createTask('task d', {}, 'project-acme');
    const b = await createTask('task e', {}, 'project-acme');
    await addDependency(a, b);
    await deleteTask(b);

    await removeDependency(a, b);
    expect((await getTask(a))?.metadata.depends_on ?? []).toEqual([]);

    // And from the blocking side when the dependent task is the one deleted.
    const x = await createTask('task f', {}, 'project-acme');
    const y = await createTask('task g', {}, 'project-acme');
    await addDependency(x, y);
    await deleteTask(x);
    await removeDependency(x, y);
    expect((await getTask(y))?.metadata.blocks ?? []).toEqual([]);
  });

  it('throws when neither task exists', async () => {
    await expect(removeDependency('nope-1', 'nope-2')).rejects.toThrow(/Neither task/);
  });
});

describe('claiming a task', () => {
  it('claims its direct blocking tasks, not the rest of the chain', async () => {
    const C = 'project-claim-cascade';
    const root = await createTask('claim root', {}, C);
    const middle = await createTask('claim middle', {}, C);
    const top = await createTask('claim top', {}, C);
    await addDependency(middle, root);
    await addDependency(top, middle);

    await updateTask(top, { status: 'in_progress' }, { session: 'sess-cascade' });

    expect((await getTask(top))?.metadata.status).toBe('in_progress');
    expect((await getTask(middle))?.metadata.status).toBe('in_progress');
    expect((await getTask(root))?.metadata.status).toBe('pending');
    expect((await getTask(top))?.metadata.claim?.session).toBe('sess-cascade');
    expect((await getTask(middle))?.metadata.claim?.session).toBe('sess-cascade');
  });

  it('does not claim the umbrella that depends on the task being claimed', async () => {
    const C = 'project-claim-umbrella';
    const umbrella = await createTask('program umbrella', {}, C);
    const blocker = await createTask('program child', {}, C);
    await addDependency(umbrella, blocker);

    await updateTask(blocker, { status: 'in_progress' }, { session: 'sess-cascade' });

    expect((await getTask(blocker))?.metadata.status).toBe('in_progress');
    expect((await getTask(umbrella))?.metadata.status).toBe('pending');
    expect((await getTask(umbrella))?.metadata.claim).toBeUndefined();
  });

  it('leaves a paused prerequisite paused at its stage when claiming its dependent', async () => {
    const C = 'project-claim-blocked';
    const root = await createTask('blocked prerequisite', {}, C);
    await updateTask(root, { status: 'in_progress' });
    await updateTask(root, { paused: true, blockedReason: 'waiting on access' });
    const top = await createTask('dependent top', {}, C);
    await addDependency(top, root);

    await updateTask(top, { status: 'in_progress' }, { session: 'sess-cascade' });

    const prerequisite = (await getTask(root))?.metadata;
    expect(prerequisite?.status).toBe('in_progress');
    expect(prerequisite?.paused).toBe(true);
    expect(prerequisite?.blockedReason).toBe('waiting on access');
    expect((await getTask(top))?.metadata.status).toBe('in_progress');
  });

  it('leaves a prerequisite claimed by another session alone', async () => {
    const C = 'project-claim-other';
    const blocker = await createTask('prerequisite held elsewhere', {}, C);
    const top = await createTask('dependent with a held prerequisite', {}, C);
    await addDependency(top, blocker);
    await updateTask(blocker, { status: 'in_progress' }, { session: 'sess-other' });

    const r = await updateTask(top, { status: 'in_progress' }, { session: 'sess-cascade' });

    expect((await getTask(blocker))?.metadata.status).toBe('in_progress');
    expect((await getTask(top))?.metadata.status).toBe('in_progress');
    expect(r.claimedDependencies).toBeUndefined();
  });

  it('reports a prerequisite whose claim is held by another session as busy', async () => {
    const C = 'private-claim-cascade-busy';
    const blocker = await createTask('busy prerequisite', {}, C);
    const top = await createTask('dependent of busy prerequisite', {}, C);
    await addDependency(top, blocker);
    const coord = await requireCoordination();
    await coord.leaseAcquire({ collection: C, key: blocker, session: 'other-session' });

    const r = await updateTask(top, { status: 'in_progress' }, { session: 'sess-cascade' });

    expect(r.claim).toMatchObject({ kind: 'granted' });
    expect(r.claimedDependencies).toBeUndefined();
    expect(r.dependencyClaimFailures).toEqual([
      expect.objectContaining({ id: blocker, reason: 'busy' }),
    ]);
    expect((await getTask(blocker))?.metadata.status).toBe('pending');
  });

  it('reports a read-only prerequisite it could not claim', async () => {
    const C = 'private-claim-cascade-readonly';
    const blocker = await createTask('read-only prerequisite', {}, C);
    const top = await createTask('dependent of read-only prerequisite', {}, C);
    await addDependency(top, blocker);
    await patchDocument(C, blocker, { read_only: true });

    const r = await updateTask(top, { status: 'in_progress' }, { session: 'sess-cascade' });

    expect(r.claim).toMatchObject({ kind: 'granted' });
    expect(r.dependencyClaimFailures).toEqual([
      expect.objectContaining({
        id: blocker, reason: 'read-only', message: expect.stringMatching(/read-only/),
      }),
    ]);
    expect((await getTask(blocker))?.metadata.status).toBe('pending');
  });

  it('ignores a dangling dependency id when claiming', async () => {
    const C = 'project-claim-dangling';
    const top = await createTask(
      'dependent with a dangling prerequisite',
      { depends_on: ['tester-does-not-exist'] },
      C,
    );

    const r = await updateTask(top, { status: 'in_progress' }, { session: 'sess-cascade' });

    expect((await getTask(top))?.metadata.status).toBe('in_progress');
    expect(r.claimedDependencies).toBeUndefined();
  });
});

describe('listTasks', () => {
  it('finds open tasks however many completed tasks the collection holds', async () => {
    const C = 'project-busy';
    for (let i = 0; i < 120; i++) await createTask(`done ${i}`, { status: 'complete' }, C);
    const open = await createTask('still open', {}, C);
    const { listTasks } = await import('./list.js');
    expect((await listTasks({ collection: C })).map(t => t.id)).toEqual([open]);
    expect(await listTasks({ collection: C, includeComplete: true })).toHaveLength(121);
    expect(await listTasks({ collection: C, includeComplete: true, limit: 5 })).toHaveLength(5);
  });
});
