import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setConfig, resetConfig, createConfig } from '../config.js';
import { setStore, resetStore, createLocalStore, getDocumentsByFilter } from '../store/index.js';
import { createTask as createTaskRaw } from './create.js';
import { closeTask, completeTask, getTask, updateTask } from './update.js';
import { listTasks } from './list.js';
import { nextTasks } from './next.js';
import { claimsFor } from './claim.js';
import { waitingOn } from './waiting.js';
import { taskResolution, taskStatusText, taskStatusLabel } from './status.js';

let dir: string;
const C = 'private-closed';

// These fixtures exercise closed outcomes, not the intake gate.
const createTask = (
  title: string,
  options: Parameters<typeof createTaskRaw>[1] = {},
  requested?: string,
) => createTaskRaw(title, {
  status: 'pending', value: 'test value', acceptance: 'test acceptance', size_hint: 'small', ...options,
}, requested);

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'yapa-closed-test-'));
  setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_SYNC_ENABLED: 'false', YAPA_COMPACTION_THRESHOLD: '100000', YAPA_TASK_VERIFICATION_STRICT: 'false' }));
  setStore(createLocalStore(dir));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
  resetStore();
  resetConfig();
});

describe('closed outcomes', () => {
  it('closes a duplicate without deleting it: linked, audited, claim released, hidden from open views, reopenable', async () => {
    const canonical = await createTask('evaluate ad skipping', { tags: ['auto'] }, C);
    const dup = await createTask('test ad skipping on one feed', { tags: ['auto'] }, C);
    const claimed = await updateTask(dup, { status: 'in_progress' }, { session: 'sess-1' });
    expect(claimed.claim?.kind).toBe('granted');

    const r = await closeTask(dup, { resolution: 'duplicate', duplicate_of: canonical, reason: 'same work as the evaluation' }, { session: 'sess-1', actor: 'supervisor' });
    expect(r.resolution).toBe('duplicate');
    expect(r.release?.kind).toBe('released');
    const t = await getTask(dup);
    expect(t?.metadata).toMatchObject({
      status: 'complete', resolution: 'duplicate', duplicate_of: canonical, close_reason: 'same work as the evaluation',
      closed_by_session: 'sess-1', closed_by_actor: 'supervisor',
    });
    expect(t?.metadata.completed_at ?? null).toBeNull();
    expect(typeof t?.metadata.closed_at).toBe('number');
    expect(taskResolution(t?.metadata)).toBe('duplicate');
    expect(taskStatusLabel(t?.metadata)).toBe('closed (duplicate)');
    expect(taskStatusText('complete', 'duplicate')).toBe('closed (duplicate)');

    expect((await claimsFor(C))?.has(dup)).toBe(false);
    expect((await listTasks({ collection: C })).map(x => x.id)).toEqual([canonical]);
    expect((await listTasks({ collection: C, includeComplete: true })).map(x => x.id)).toEqual(expect.arrayContaining([canonical, dup]));
    expect((await nextTasks({ collection: C })).ready.map(x => x.id)).toEqual([canonical]);
    expect((await waitingOn({ collection: C })).actions.map(x => x.id)).not.toContain(dup);

    await updateTask(dup, { status: 'pending' }, { session: 'sess-1' });
    const reopened = await getTask(dup);
    expect(reopened?.metadata.status).toBe('pending');
    expect(reopened?.metadata.resolution ?? undefined).toBeUndefined();
    expect(reopened?.metadata.duplicate_of ?? undefined).toBeUndefined();
    expect(reopened?.metadata.closed_at ?? undefined).toBeUndefined();
    expect(reopened?.metadata.closed_by_session ?? undefined).toBeUndefined();
    expect(taskResolution(reopened?.metadata)).toBeUndefined();
    expect((await listTasks({ collection: C })).map(x => x.id)).toEqual(expect.arrayContaining([canonical, dup]));
    // The history is still there, so the reopened task can be completed normally.
    const done = await completeTask(dup);
    expect(done.metadata).toMatchObject({ status: 'complete', resolution: 'done' });
    expect(typeof done.metadata?.completed_at).toBe('number');
  });

  it('requires the right link or reason, and refuses invalid closures without writing', async () => {
    const a = await createTask('close me safely', {}, C);
    await expect(closeTask(a, { resolution: 'cancelled' })).rejects.toThrow(/needs a reason/);
    await expect(closeTask(a, { resolution: 'duplicate' })).rejects.toThrow(/needs duplicate_of/);
    await expect(closeTask(a, { resolution: 'superseded' })).rejects.toThrow(/needs superseded_by/);
    await expect(closeTask(a, { resolution: 'duplicate', duplicate_of: a })).rejects.toThrow(/of itself/);
    await expect(closeTask(a, { resolution: 'duplicate', duplicate_of: 'tester-999999' })).rejects.toThrow(/not found/);
    await expect(closeTask(a, { resolution: 'superseded', superseded_by: 'tester-999999' })).rejects.toThrow(/not found/);
    await expect(closeTask(a, { resolution: 'bogus' as any })).rejects.toThrow(/unknown task resolution/);
    expect((await getTask(a))?.metadata.status).toBe('pending');
    expect((await getTask(a))?.metadata.resolution ?? undefined).toBeUndefined();

    const cancelled = await closeTask(a, { resolution: 'cancelled', reason: 'no longer needed' }, { actor: 'agent' });
    expect(cancelled.metadata).toMatchObject({ status: 'complete', resolution: 'cancelled', close_reason: 'no longer needed', closed_by_actor: 'agent' });
    expect(cancelled.metadata?.completed_at ?? null).toBeNull();
  });

  it('superseded closure links the replacement', async () => {
    const old = await createTask('old plan', {}, C);
    const replacement = await createTask('new plan', {}, C);
    const r = await closeTask(old, { resolution: 'superseded', superseded_by: replacement });
    expect(r.metadata).toMatchObject({ status: 'complete', resolution: 'superseded', superseded_by: replacement });
    expect(r.metadata?.completed_at ?? null).toBeNull();
    expect((await getTask(old))?.metadata.status).toBe('complete');
  });

  it('does not complete a task closed for another reason until it is reopened', async () => {
    const id = await createTask('closed already', {}, C);
    await closeTask(id, { resolution: 'cancelled', reason: 'abandoned' });
    await expect(completeTask(id)).rejects.toThrow(/closed as cancelled; reopen it/);
    expect((await getTask(id))?.metadata.resolution).toBe('cancelled');
    await updateTask(id, { status: 'pending' });
    const done = await completeTask(id);
    expect(done.metadata).toMatchObject({ status: 'complete', resolution: 'done' });
  });

  it('resolution done is completeTask: recurring regeneration still works and records done', async () => {
    const id = await createTask('monthly report', { recurrence_pattern: 'monthly' }, C);
    const r = await closeTask(id, { resolution: 'done' }, { session: 'sess-2', actor: 'agent' });
    expect(r.resolution).toBe('done');
    expect(r.metadata).toMatchObject({ status: 'complete', resolution: 'done', closed_by_session: 'sess-2', closed_by_actor: 'agent' });
    expect(typeof r.metadata?.completed_at).toBe('number');
    expect(typeof r.metadata?.closed_at).toBe('number');
    expect(r.regeneratedId).toBeDefined();
    expect((await getTask(id))?.metadata.next_occurrence).toBe(r.regeneratedId);
  });

  it('closing a recurring occurrence for a non-done reason creates no successor', async () => {
    const id = await createTask('monthly cleanup', { recurrence_pattern: 'monthly' }, C);
    const r = await closeTask(id, { resolution: 'cancelled', reason: 'cancel this series' });
    expect(r.regeneratedId).toBeUndefined();
    expect(await getDocumentsByFilter(C, { type: 'task', previous_occurrence: id }, 5)).toEqual([]);
    expect((await getTask(id))?.metadata.status).toBe('complete');
  });

  it('can reclassify completed work as a non-done closure and clears completed_at', async () => {
    const canonical = await createTask('canonical work', {}, C);
    const id = await createTask('mis-tracked work', {}, C);
    await completeTask(id);
    expect(typeof (await getTask(id))?.metadata.completed_at).toBe('number');
    const r = await closeTask(id, { resolution: 'duplicate', duplicate_of: canonical });
    expect(r.metadata).toMatchObject({ resolution: 'duplicate', duplicate_of: canonical });
    expect(r.metadata?.completed_at ?? null).toBeNull();
  });

  it('can create a ledger entry already closed, with creator and closure provenance', async () => {
    const canonical = await createTask('ledger canonical', {}, C);
    const id = await createTask('ledger duplicate', {
      status: 'complete', resolution: 'duplicate', duplicate_of: canonical,
      closed_at: 1700000000, closed_by_session: 'sess-3', closed_by_actor: 'supervisor',
      created_by_session: 'sess-3', created_by_actor: 'supervisor',
    }, C);
    const t = await getTask(id);
    expect(t?.metadata).toMatchObject({
      status: 'complete', resolution: 'duplicate', duplicate_of: canonical,
      closed_at: 1700000000, closed_by_session: 'sess-3', closed_by_actor: 'supervisor',
      created_by_session: 'sess-3', created_by_actor: 'supervisor',
    });
    expect(t?.metadata.completed_at ?? null).toBeNull();
    expect((await listTasks({ collection: C })).map(x => x.id)).not.toContain(id);
    expect((await listTasks({ collection: C, includeComplete: true })).map(x => x.id)).toContain(id);

    await expect(createTask('bad closed', { status: 'pending', resolution: 'duplicate', duplicate_of: canonical }, C)).rejects.toThrow(/requires status complete/);
    await expect(createTask('bad duplicate', { status: 'complete', resolution: 'duplicate' }, C)).rejects.toThrow(/needs duplicate_of/);
    await expect(createTask('bad link', { status: 'complete', duplicate_of: canonical }, C)).rejects.toThrow(/need a resolution/);
  });
});
