import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, patchDocument, resetStore, setStore } from '../store/index.js';
import { claimsFor, TaskClaimedError } from './claim.js';
import { createTask } from './create.js';
import { listTasks } from './list.js';
import { nextTasks } from './next.js';
import {
  isTaskClosed,
  TaskDefinitionOfDoneError,
  TaskDefinitionOfReadyError,
  TaskIntakeError,
} from './status.js';
import { closeTask, completeTask, getTask, updateTask } from './update.js';

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-state-transitions-'));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_SYNC_ENABLED: 'false',
    YAPA_TASK_VERIFICATION_STRICT: 'true',
    YAPA_LOCAL_STORE_PATH: join(root, 'store'),
    YAPA_LOCAL_COORD_DIR: join(root, 'coord'),
  }));
  setStore(createLocalStore(join(root, 'store')));
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

const DOR = {
  value: 'The task is worth doing',
  acceptance: 'The task reaches the expected state',
  size_hint: '<= 1 day',
};
const CLOSURE_KEYS = [
  'resolution',
  'closed_at',
  'closed_by_session',
  'closed_by_actor',
  'close_reason',
  'duplicate_of',
  'superseded_by',
  'evidence',
  'verified_at',
  'verified_by_actor',
  'verified_by_session',
  'outcome',
];
type CreateOptions = NonNullable<Parameters<typeof createTask>[1]>;

function proposed(collection: string, title: string, extra: CreateOptions = {}): Promise<string> {
  return createTask(title, { status: 'proposed', ...DOR, ...extra }, collection);
}

function ready(collection: string, title: string, extra: CreateOptions = {}): Promise<string> {
  return createTask(title, { status: 'pending', ...DOR, ...extra }, collection);
}

async function metadata(id: string): Promise<Record<string, any>> {
  const task = await getTask(id);
  if (!task) throw new Error(`task ${id} is missing`);
  return task.metadata;
}

describe('task state transitions', () => {
  it('walks a task through proposed, pending, in_progress, verifying and complete', async () => {
    const C = 'private-state-lifecycle';
    const id = await proposed(C, 'walk the full task lifecycle');
    expect((await metadata(id)).status).toBe('proposed');
    expect((await nextTasks({ collection: C })).ready.map(t => t.id)).not.toContain(id);

    await updateTask(id, { status: 'pending' }, { actor: 'agent' });
    expect((await metadata(id)).status).toBe('pending');
    expect((await nextTasks({ collection: C })).ready.map(t => t.id)).toContain(id);

    const started = await updateTask(id, { status: 'in_progress' }, { session: 'sess-lifecycle', actor: 'agent' });
    expect(started.claim?.kind).toBe('granted');
    expect((await metadata(id)).status).toBe('in_progress');
    expect(typeof (await metadata(id)).started_at).toBe('number');
    expect((await claimsFor(C))?.get(id)?.holder.session).toBe('sess-lifecycle');

    const verifying = await updateTask(id, { status: 'verifying' }, { session: 'sess-lifecycle', actor: 'agent' });
    expect(verifying.claim).toBeDefined();
    expect((await metadata(id)).status).toBe('verifying');
    expect(typeof (await metadata(id)).verifying_at).toBe('number');
    expect((await claimsFor(C))?.get(id)?.holder.session).toBe('sess-lifecycle');

    const done = await completeTask(id, undefined, { session: 'sess-lifecycle', actor: 'agent' }, {}, {
      evidence: 'state-transition tests pass',
    });
    expect(done.release).toMatchObject({ kind: 'released' });
    expect(done.metadata).toMatchObject({
      status: 'complete',
      resolution: 'done',
      evidence: 'state-transition tests pass',
    });
    expect(typeof done.metadata.completed_at).toBe('number');
    expect(typeof done.metadata.verified_at).toBe('number');
    expect(isTaskClosed(done.metadata)).toBe(true);
    expect((await claimsFor(C))?.get(id)).toBeUndefined();
    expect((await listTasks({ collection: C })).map(t => t.id)).not.toContain(id);
    expect((await listTasks({ collection: C, includeComplete: true })).map(t => t.id)).toContain(id);
  });

  it('refuses skipped intake transitions and acceptance without a definition of ready', async () => {
    const C = 'private-state-intake-guards';
    const id = await proposed(C, 'cannot start proposed work');
    await expect(updateTask(id, { status: 'in_progress' }, { actor: 'agent' })).rejects.toBeInstanceOf(TaskIntakeError);
    await expect(updateTask(id, { status: 'verifying' }, { actor: 'agent' })).rejects.toBeInstanceOf(TaskIntakeError);
    await expect(completeTask(id, undefined, { actor: 'agent' }, {}, { evidence: 'tests pass' }))
      .rejects.toBeInstanceOf(TaskIntakeError);
    await expect(updateTask(id, { status: 'complete' }, { actor: 'agent' }))
      .rejects.toBeInstanceOf(TaskIntakeError);
    expect((await metadata(id)).status).toBe('proposed');

    const noDor = await proposed(C, 'cannot be accepted without a definition of ready');
    await patchDocument(C, noDor, { value: null, acceptance: null, size_hint: null });
    await expect(updateTask(noDor, { status: 'pending' }, { actor: 'agent' }))
      .rejects.toBeInstanceOf(TaskDefinitionOfReadyError);
    expect((await metadata(noDor)).status).toBe('proposed');
  });

  it('treats every status except complete as open and offers only pending tasks as ready', async () => {
    const C = 'private-state-open';
    const proposedId = await proposed(C, 'open: proposed');
    const pendingId = await ready(C, 'open: pending');
    const inProgressId = await ready(C, 'open: in_progress');
    await updateTask(inProgressId, { status: 'in_progress' }, { session: 'sess-open', actor: 'agent' });
    const verifyingId = await ready(C, 'open: verifying');
    await updateTask(verifyingId, { status: 'verifying' }, { session: 'sess-open', actor: 'agent' });
    const blockedId = await ready(C, 'open: blocked');
    await updateTask(blockedId, { status: 'blocked', blockedReason: 'paused for the test' }, { actor: 'agent' });
    expect((await metadata(inProgressId)).status).toBe('in_progress');
    expect((await metadata(verifyingId)).status).toBe('verifying');
    expect((await metadata(blockedId)).status).toBe('blocked');
    const completeId = await ready(C, 'open: complete');
    await closeTask(completeId, { resolution: 'cancelled', reason: 'closed for the test' }, { actor: 'agent' });

    const open = [proposedId, pendingId, inProgressId, verifyingId, blockedId];
    const listed = (await listTasks({ collection: C })).map(t => t.id);
    expect(listed).toEqual(expect.arrayContaining(open));
    expect(listed).not.toContain(completeId);
    expect((await listTasks({ collection: C, includeComplete: true })).map(t => t.id))
      .toEqual(expect.arrayContaining([...open, completeId]));
    for (const id of open) expect(isTaskClosed(await metadata(id))).toBe(false);
    expect(isTaskClosed(await metadata(completeId))).toBe(true);
    expect((await nextTasks({ collection: C })).ready.map(t => t.id)).toEqual([pendingId]);
  });

  it('claims pending work and releases the claim on return to pending or entering blocked', async () => {
    const C = 'private-state-pause';
    const id = await ready(C, 'pause and resume');
    const started = await updateTask(id, { status: 'in_progress' }, { session: 'sess-pause', actor: 'agent' });
    expect(started.claim?.kind).toBe('granted');
    expect((await claimsFor(C))?.get(id)?.holder.session).toBe('sess-pause');

    const released = await updateTask(id, { status: 'pending' }, { session: 'sess-pause', actor: 'agent' });
    expect(released.release?.kind).toBe('released');
    expect((await metadata(id)).status).toBe('pending');
    expect((await claimsFor(C))?.get(id)).toBeUndefined();

    const restarted = await updateTask(id, { status: 'in_progress' }, { session: 'sess-pause', actor: 'agent' });
    expect(restarted.claim?.kind).toBe('granted');
    const blocked = await updateTask(id, {
      status: 'blocked',
      blockedReason: 'vendor maintenance',
    }, { session: 'sess-pause', actor: 'agent' });
    expect(blocked.release?.kind).toBe('released');
    expect(blocked.metadata).toMatchObject({ status: 'blocked', blockedReason: 'vendor maintenance' });
    expect(typeof blocked.metadata.blocked_at).toBe('number');
    expect((await claimsFor(C))?.get(id)).toBeUndefined();

    const queued = await nextTasks({ collection: C });
    expect(queued.ready.map(t => t.id)).not.toContain(id);
    expect(queued.skipped.find(t => t.id === id)?.reason).toBe('blocked: vendor maintenance');

    const resumed = await updateTask(id, { status: 'pending' }, { session: 'sess-pause', actor: 'agent' });
    expect(resumed.metadata).toMatchObject({ status: 'pending', blockedReason: '' });
    expect(resumed.metadata.blocked_at).toBe(0);
    expect((await nextTasks({ collection: C })).ready.map(t => t.id)).toContain(id);
  });

  it('keeps the claim through verifying and rework, and releases it on return to pending or blocked', async () => {
    const C = 'private-state-verifying';
    const id = await ready(C, 'verification transitions');
    await updateTask(id, { status: 'in_progress' }, { session: 'sess-verifying', actor: 'agent' });
    const verifying = await updateTask(id, { status: 'verifying' }, { session: 'sess-verifying', actor: 'agent' });
    expect(verifying.metadata.status).toBe('verifying');
    expect((await claimsFor(C))?.get(id)?.holder.session).toBe('sess-verifying');

    const rework = await updateTask(id, { status: 'in_progress' }, { session: 'sess-verifying', actor: 'agent' });
    expect(rework.claim).toBeDefined();
    expect(rework.metadata.status).toBe('in_progress');
    expect((await claimsFor(C))?.get(id)?.holder.session).toBe('sess-verifying');

    await updateTask(id, { status: 'verifying' }, { session: 'sess-verifying', actor: 'agent' });
    const released = await updateTask(id, { status: 'pending' }, { session: 'sess-verifying', actor: 'agent' });
    expect(released.release?.kind).toBe('released');
    expect(released.metadata.status).toBe('pending');
    expect((await claimsFor(C))?.get(id)).toBeUndefined();

    await updateTask(id, { status: 'verifying' }, { session: 'sess-verifying-2', actor: 'agent' });
    const blocked = await updateTask(id, {
      status: 'blocked',
      blockedReason: 'awaiting reviewer',
    }, { session: 'sess-verifying-2', actor: 'agent' });
    expect(blocked.release?.kind).toBe('released');
    expect(blocked.metadata.status).toBe('blocked');

    const closed = await closeTask(id, { resolution: 'cancelled', reason: 'no longer needed' }, { actor: 'agent' });
    expect(closed.metadata).toMatchObject({ status: 'complete', resolution: 'cancelled' });
    expect(closed.metadata.verifying_at).toBeUndefined();
    expect(closed.metadata.evidence).toBeUndefined();
    expect(closed.metadata.verified_at).toBeUndefined();
  });

  it('refuses another session’s claim and leaves the holder’s lease when a non-holder moves the task', async () => {
    const C = 'private-state-claim-ownership';
    const id = await ready(C, 'claim ownership');
    const claimed = await updateTask(id, { status: 'in_progress' }, { session: 'sess-owner', actor: 'agent' });
    expect(claimed.claim?.kind).toBe('granted');
    await expect(updateTask(id, { status: 'in_progress' }, { session: 'sess-other', actor: 'agent' }))
      .rejects.toBeInstanceOf(TaskClaimedError);
    expect(await metadata(id)).toMatchObject({ status: 'in_progress', claim: { session: 'sess-owner' } });
    expect((await claimsFor(C))?.get(id)?.holder.session).toBe('sess-owner');

    const moved = await updateTask(id, { status: 'pending' }, { session: 'sess-other', actor: 'agent' });
    expect(moved.release).toMatchObject({ kind: 'held_by_other' });
    expect(moved.metadata.status).toBe('pending');
    expect((await claimsFor(C))?.get(id)?.holder.session).toBe('sess-owner');

    const queued = await nextTasks({ collection: C });
    expect(queued.ready.map(t => t.id)).not.toContain(id);
    expect(queued.skipped.find(t => t.id === id)?.reason).toMatch(/^claimed by/);
  });

  it('refuses done completion until the task has passed through verifying with evidence', async () => {
    const C = 'private-state-done';
    const id = await ready(C, 'done requires verification');
    await expect(completeTask(id, undefined, { actor: 'agent' }, {}, { evidence: 'tests pass' }))
      .rejects.toBeInstanceOf(TaskDefinitionOfDoneError);
    expect((await metadata(id)).status).toBe('pending');

    await updateTask(id, { status: 'in_progress' }, { session: 'sess-done', actor: 'agent' });
    await expect(completeTask(id, undefined, { session: 'sess-done', actor: 'agent' }, {}, { evidence: 'tests pass' }))
      .rejects.toBeInstanceOf(TaskDefinitionOfDoneError);
    expect((await metadata(id)).status).toBe('in_progress');

    await updateTask(id, { status: 'verifying' }, { session: 'sess-done', actor: 'agent' });
    await expect(completeTask(id, undefined, { session: 'sess-done', actor: 'agent' }))
      .rejects.toBeInstanceOf(TaskDefinitionOfDoneError);
    expect((await metadata(id)).status).toBe('verifying');

    const done = await completeTask(id, undefined, { session: 'sess-done', actor: 'agent' }, {}, {
      evidence: 'npm test passes',
    });
    expect(done.metadata).toMatchObject({
      status: 'complete',
      resolution: 'done',
      evidence: 'npm test passes',
    });
  });

  it('closes an open task as cancelled from every open status and reopens it to pending', async () => {
    const C = 'private-state-close';
    for (const status of ['proposed', 'pending', 'in_progress', 'verifying', 'blocked'] as const) {
      const id = status === 'proposed' ? await proposed(C, `close ${status}`) : await ready(C, `close ${status}`);
      if (status === 'in_progress') {
        await updateTask(id, { status: 'in_progress' }, { session: `sess-${status}`, actor: 'agent' });
      } else if (status === 'verifying') {
        await updateTask(id, { status: 'verifying' }, { session: `sess-${status}`, actor: 'agent' });
      } else if (status === 'blocked') {
        await updateTask(id, { status: 'blocked', blockedReason: 'paused for close' }, { actor: 'agent' });
      }
      expect((await metadata(id)).status).toBe(status);

      const closed = await closeTask(id, {
        resolution: 'cancelled',
        reason: 'no longer needed',
      }, { session: `sess-${status}`, actor: 'agent' });
      expect(closed.metadata).toMatchObject({
        status: 'complete',
        resolution: 'cancelled',
        close_reason: 'no longer needed',
      });
      expect(closed.metadata.completed_at ?? null).toBeNull();
      expect(isTaskClosed(closed.metadata)).toBe(true);
      expect((await claimsFor(C))?.get(id)).toBeUndefined();

      const reopened = await updateTask(id, { status: 'pending' }, { actor: 'agent' });
      expect(reopened.metadata).toMatchObject({ status: 'pending' });
      for (const key of CLOSURE_KEYS) expect(key in reopened.metadata, key).toBe(false);
      expect('verifying_at' in reopened.metadata).toBe(false);
      expect(reopened.metadata.completed_at ?? null).toBeNull();
      expect(isTaskClosed(reopened.metadata)).toBe(false);
    }
  });

  it('reopens a closed task into each documented open status with its closure cleared', async () => {
    const C = 'private-state-reopen';
    for (const target of ['pending', 'in_progress', 'verifying', 'blocked'] as const) {
      const id = await ready(C, `reopen to ${target}`);
      await closeTask(id, { resolution: 'cancelled', reason: 'closed before reopen' }, { actor: 'agent' });
      const reopened = await updateTask(id, {
        status: target,
        ...(target === 'blocked' ? { blockedReason: 'reopened paused' } : {}),
      }, { session: `sess-reopen-${target}`, actor: 'agent' });
      expect(reopened.metadata).toMatchObject({ status: target });
      for (const key of CLOSURE_KEYS) expect(key in reopened.metadata, key).toBe(false);
      if (target === 'verifying') {
        expect(typeof reopened.metadata.verifying_at).toBe('number');
      } else {
        expect('verifying_at' in reopened.metadata).toBe(false);
      }
      expect(reopened.metadata.completed_at ?? null).toBeNull();
      expect(isTaskClosed(reopened.metadata)).toBe(false);
    }
  });
});
