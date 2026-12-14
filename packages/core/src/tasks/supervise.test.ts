import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setConfig, resetConfig, createConfig } from '../config.js';
import { setStore, resetStore, createLocalStore } from '../store/index.js';
import { createTask } from './create.js';
import { getTask } from './update.js';
import { listTasks } from './list.js';
import { claimsFor } from './claim.js';
import { applyWorkItems } from './supervise.js';
import type { ExtractedWork } from '../curation/extractor.js';

let dir: string;
const C = 'private-supervise';
const S = 'session-super';

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'yapa-supervise-test-'));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester', YAPA_SYNC_ENABLED: 'false', YAPA_COMPACTION_THRESHOLD: '100000',
    YAPA_LOCAL_COORD_DIR: join(dir, 'coord'), YAPA_LEASE_STATE_DIR: join(dir, 'leases'),
  }));
  setStore(createLocalStore(dir));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
  resetStore();
  resetConfig();
});

const work = (title: string, over: Partial<ExtractedWork> = {}): ExtractedWork => ({
  title, state: 'planned', certain: false, tags: [], ...over,
});

describe('applyWorkItems', () => {
  it('records certain completed work with no task as a closed ledger entry', async () => {
    const r = await applyWorkItems(C, S, [work('Deploy the unified feed', {
      state: 'done', certain: true, notes: 'The feed is live.', evidence: 'curl returned 200', priority: 'high', tags: ['podcast'],
    })], { turn: 4 });
    expect(r.created).toHaveLength(1);
    expect(r.closed).toEqual(r.created);
    const t = await getTask(r.created[0]);
    expect(t?.metadata).toMatchObject({
      status: 'complete', resolution: 'done', close_reason: 'curl returned 200',
      created_by_session: S, created_by_actor: 'supervisor',
    });
    expect(String(t?.metadata.tags)).toContain('ledger');
    expect(String(t?.metadata.tags)).toContain('supervisor');
    expect(String(t?.metadata.notes)).toContain('Evidence: curl returned 200');
    expect((await listTasks({ collection: C })).map(x => x.id)).not.toContain(r.created[0]);
    expect((await listTasks({ collection: C, includeComplete: true })).map(x => x.id)).toContain(r.created[0]);
  });

  it('creates and claims in-progress work, and creates planned work unclaimed', async () => {
    const r = await applyWorkItems(C, S, [
      work('Bootstrap the runtime', { state: 'in_progress', evidence: 'install running' }),
      work('Write the Caddy config', { state: 'planned' }),
    ]);
    expect(r.created).toHaveLength(2);
    expect(r.claimed).toEqual([r.created[0]]);
    const active = await getTask(r.created[0]);
    expect(active?.metadata.status).toBe('in_progress');
    expect((await claimsFor(C))?.get(r.created[0])?.holder.session).toBe(S);
    const planned = await getTask(r.created[1]);
    expect(planned?.metadata.status).toBe('pending');
    expect((await claimsFor(C))?.get(r.created[1])).toBeUndefined();
  });

  it('closes an owned existing task once, and claims an owned pending task for in-progress work', async () => {
    const existing = await createTask('Verify the public route', { created_by_session: S }, C);
    const claimedTask = await createTask('Write the systemd units', { created_by_session: S }, C);
    const r = await applyWorkItems(C, S, [
      work('Verify the public route', { state: 'done', certain: true, evidence: 'verify.sh passed' }),
      work('Write the systemd units', { state: 'in_progress', task_id: claimedTask }),
    ]);
    expect(r.created).toEqual([]);
    expect(r.closed).toEqual([existing]);
    expect(r.claimed).toEqual([claimedTask]);
    expect((await getTask(existing))?.metadata).toMatchObject({ status: 'complete', resolution: 'done', close_reason: 'verify.sh passed' });
    expect((await getTask(claimedTask))?.metadata.status).toBe('in_progress');
  });

  it('leaves unowned tasks alone even when the work matches them', async () => {
    const foreign = await createTask('Review the backup policy', {}, C);
    const r = await applyWorkItems(C, S, [work('Review the backup policy', { state: 'done', certain: true, evidence: 'done' })]);
    expect(r.created).toEqual([]);
    expect(r.closed).toEqual([]);
    expect(r.skipped).toBe(1);
    const t = await getTask(foreign);
    expect(t?.metadata.status).toBe('pending');
    expect(t?.metadata.resolution ?? undefined).toBeUndefined();
  });

  it('keeps doubtful completion open with a verification note', async () => {
    const r = await applyWorkItems(C, S, [work('Remove the test episode', { state: 'done', certain: false, evidence: 'may still be cached' })]);
    expect(r.created).toHaveLength(1);
    expect(r.closed).toEqual([]);
    const t = await getTask(r.created[0]);
    expect(t?.metadata.status).toBe('pending');
    expect(String(t?.metadata.notes)).toContain('Completion was not certain');
  });

  it('skips work referring to a task it does not own or that is missing', async () => {
    const foreign = await createTask('A task from another session', {}, C);
    const r = await applyWorkItems(C, S, [
      work('A task from another session', { state: 'done', certain: true, task_id: foreign }),
      work('A missing task', { state: 'in_progress', task_id: 'tester-999999' }),
    ]);
    expect(r.skipped).toBe(2);
    expect(r.created).toEqual([]);
    expect((await getTask(foreign))?.metadata.status).toBe('pending');
  });

  it('can close an existing task when the host explicitly presents it as this session\'s work', async () => {
    const matched = await createTask('Restart DSH and verify the task supervisor live', {}, C);
    const r = await applyWorkItems(C, S, [
      work('Restart DSH and verify the task supervisor live', { state: 'done', certain: true, task_id: matched, evidence: 'restart and live checks completed' }),
    ], { allowTaskIds: [matched], turn: 2 });
    expect(r.closed).toEqual([matched]);
    expect((await getTask(matched))?.metadata).toMatchObject({
      status: 'complete', resolution: 'done', close_reason: 'restart and live checks completed',
    });
  });

  it('closes the session primary from a certain primary verdict, and leaves it open when doubtful', async () => {
    const primary = await createTask('Complete the primary objective', {}, C);
    const doubtful = await applyWorkItems(C, S, [], {
      allowTaskIds: [primary], primaryTaskId: primary,
      primary: { done: true, certain: false, evidence: 'maybe done' },
    });
    expect(doubtful.closed).toEqual([]);
    expect((await getTask(primary))?.metadata.status).toBe('pending');

    const r = await applyWorkItems(C, S, [], {
      allowTaskIds: [primary], primaryTaskId: primary,
      primary: { done: true, certain: true, evidence: 'tests pass and the user confirmed' },
    });
    expect(r.closed).toEqual([primary]);
    expect((await getTask(primary))?.metadata).toMatchObject({
      status: 'complete', resolution: 'done', close_reason: 'tests pass and the user confirmed',
    });
  });
});
