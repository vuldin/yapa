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
  TaskReopenError,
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
    expect((await nextTasks({ collection: C })).ready.map(t => t.id)).toContain(id);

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

  it('treats every status except complete as open and offers pending and acceptable intake work as ready', async () => {
    const C = 'private-state-open';
    const proposedId = await proposed(C, 'open: proposed');
    const pendingId = await ready(C, 'open: pending');
    const inProgressId = await ready(C, 'open: in_progress');
    await updateTask(inProgressId, { status: 'in_progress' }, { session: 'sess-open', actor: 'agent' });
    const verifyingId = await ready(C, 'open: verifying');
    await updateTask(verifyingId, { status: 'verifying' }, { session: 'sess-open', actor: 'agent' });
    const blockedId = await ready(C, 'open: paused at ready');
    await updateTask(blockedId, { paused: true, blockedReason: 'paused for the test' }, { actor: 'agent' });
    expect((await metadata(inProgressId)).status).toBe('in_progress');
    expect((await metadata(verifyingId)).status).toBe('verifying');
    expect((await metadata(blockedId))).toMatchObject({ status: 'pending', paused: true });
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
    expect((await nextTasks({ collection: C })).ready.map(t => t.id)).toEqual([proposedId, pendingId]);
  });

  it('releases the claim on pausing, keeps the stage, and resumes where it was paused', async () => {
    const C = 'private-state-pause';
    const id = await ready(C, 'pause and resume');
    const started = await updateTask(id, { status: 'in_progress' }, { session: 'sess-pause', actor: 'agent' });
    expect(started.claim?.kind).toBe('granted');
    expect((await claimsFor(C))?.get(id)?.holder.session).toBe('sess-pause');

    const released = await updateTask(id, { status: 'pending' }, { session: 'sess-pause', actor: 'agent' });
    expect(released.release).toBeDefined();
    expect(released.release?.kind).toBe('released');
    expect((await metadata(id)).status).toBe('pending');
    expect((await claimsFor(C))?.get(id)).toBeUndefined();

    const restarted = await updateTask(id, { status: 'in_progress' }, { session: 'sess-pause', actor: 'agent' });
    expect(restarted.claim?.kind).toBe('granted');
    const blocked = await updateTask(id, {
      paused: true,
      blockedReason: 'vendor maintenance',
    }, { session: 'sess-pause', actor: 'agent' });
    expect(blocked.release).toBeDefined();
    expect(blocked.release?.kind).toBe('released');
    expect(blocked.metadata).toMatchObject({ status: 'in_progress', paused: true, blockedReason: 'vendor maintenance' });
    expect(typeof blocked.metadata.blocked_at).toBe('number');
    expect((await claimsFor(C))?.get(id)).toBeUndefined();

    const queued = await nextTasks({ collection: C });
    expect(queued.ready.map(t => t.id)).not.toContain(id);
    const pausedSkip = queued.skipped.find(t => t.id === id);
    expect(pausedSkip).toBeDefined();
    expect(pausedSkip?.reason).toBe('blocked: vendor maintenance');

    const resumed = await updateTask(id, { paused: false }, { session: 'sess-pause', actor: 'agent' });
    expect(resumed.metadata).toMatchObject({ status: 'in_progress', blockedReason: '' });
    expect(resumed.metadata.blocked_at).toBe(0);
    expect(resumed.metadata.paused).toBeUndefined();
    const reclaimed = await updateTask(id, { status: 'in_progress' }, { session: 'sess-pause', actor: 'agent' });
    expect(reclaimed.claim?.kind).toBe('granted');
    expect(reclaimed.metadata.status).toBe('in_progress');
    const readyAgain = await updateTask(id, { status: 'pending' }, { session: 'sess-pause', actor: 'agent' });
    expect(readyAgain.metadata.status).toBe('pending');
    expect((await nextTasks({ collection: C })).ready.map(t => t.id)).toContain(id);
  });

  it('clears pause attributes when a task is closed', async () => {
    const C = 'private-state-close-paused';
    const id = await ready(C, 'close while pausing');
    await updateTask(id, { status: 'in_progress' }, { session: 'sess-close-pause', actor: 'agent' });
    await updateTask(id, { status: 'verifying' }, { session: 'sess-close-pause', actor: 'agent' });
    const closed = await updateTask(id, {
      status: 'complete', paused: true, blockedReason: 'not now', evidence: 'closed with evidence',
    }, { session: 'sess-close-pause', actor: 'agent' });
    expect(closed.metadata).toMatchObject({ status: 'complete' });
    expect(closed.metadata.paused).toBeUndefined();
    expect(closed.metadata.blockedReason).toBe('');
    expect(closed.metadata.blockedNextActor).toBeUndefined();
  });

  it('records who resumes a pause next, defaults to a person, and clears it on resume', async () => {
    const C = 'private-state-pause-next';
    const id = await ready(C, 'pause next actor');
    const paused = await updateTask(id, { paused: true, blockedReason: 'waiting on access' }, { actor: 'agent' });
    expect(paused.metadata).toMatchObject({ paused: true, blockedNextActor: 'human' });
    const forAgent = await updateTask(id, { blockedNextActor: 'agent' }, { actor: 'agent' });
    expect(forAgent.metadata.blockedNextActor).toBe('agent');
    await expect(updateTask(id, { blockedNextActor: 'someone' as any })).rejects.toThrow(/agent or human/);
    const resumed = await updateTask(id, { paused: false }, { actor: 'agent' });
    expect(resumed.metadata.blockedNextActor).toBeUndefined();
    expect(resumed.metadata.status).toBe('pending');
  });

  it('keeps the claim through verifying and rework, releases it on pause, and resumes at the stage', async () => {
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
    expect(released.release).toBeDefined();
    expect(released.release?.kind).toBe('released');
    expect(released.metadata.status).toBe('pending');
    expect((await claimsFor(C))?.get(id)).toBeUndefined();

    await updateTask(id, { status: 'verifying' }, { session: 'sess-verifying-2', actor: 'agent' });
    const blocked = await updateTask(id, {
      paused: true,
      blockedReason: 'awaiting reviewer',
    }, { session: 'sess-verifying-2', actor: 'agent' });
    expect(blocked.release).toBeDefined();
    expect(blocked.release?.kind).toBe('released');
    expect(blocked.metadata).toMatchObject({ status: 'verifying', paused: true });

    const closed = await closeTask(id, { resolution: 'cancelled', reason: 'no longer needed' }, { actor: 'agent' });
    expect(closed.metadata).toMatchObject({ status: 'complete', resolution: 'cancelled' });
    expect(closed.metadata.verifying_at).toBeUndefined();
    expect(closed.metadata.evidence).toBeUndefined();
    expect(closed.metadata.verified_at).toBeUndefined();
    expect(closed.metadata.paused).toBeUndefined();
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
    expect(moved.release).toBeDefined();
    expect(moved.release).toMatchObject({
      kind: 'held_by_other',
      lease: { holder: { session: 'sess-owner' } },
    });
    expect(moved.metadata.status).toBe('pending');
    expect((await claimsFor(C))?.get(id)?.holder.session).toBe('sess-owner');

    const queued = await nextTasks({ collection: C });
    expect(queued.ready.map(t => t.id)).not.toContain(id);
    const heldSkip = queued.skipped.find(t => t.id === id);
    expect(heldSkip).toBeDefined();
    expect(heldSkip?.reason).toMatch(/^claimed by/);
  });

  it('lets a non-holder complete a verifying task and ends this user’s other-session lease', async () => {
    const C = 'private-state-complete-other-session';
    const id = await ready(C, 'complete another session’s verifying work');
    await updateTask(id, { status: 'in_progress' }, { session: 'sess-owner', actor: 'agent' });
    await updateTask(id, { status: 'verifying' }, { session: 'sess-owner', actor: 'agent' });

    const done = await completeTask(id, undefined, { session: 'sess-closer', actor: 'agent' }, {}, {
      evidence: 'another session reviewed the verification evidence',
    });
    expect(done.release).toBeDefined();
    expect(done.release).toMatchObject({
      kind: 'released_other',
      lease: { holder: { session: 'sess-owner' } },
    });
    expect(done.metadata).toMatchObject({ status: 'complete', resolution: 'done' });
    expect((await claimsFor(C))?.get(id)).toBeUndefined();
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

  it('closes an open task as cancelled from every open stage and from a pause, and reopens it to ready', async () => {
    const C = 'private-state-close';
    for (const status of ['proposed', 'pending', 'in_progress', 'verifying'] as const) {
      const id = status === 'proposed' ? await proposed(C, `close ${status}`) : await ready(C, `close ${status}`);
      if (status === 'in_progress') {
        await updateTask(id, { status: 'in_progress' }, { session: `sess-${status}`, actor: 'agent' });
      } else if (status === 'verifying') {
        await updateTask(id, { status: 'verifying' }, { session: `sess-${status}`, actor: 'agent' });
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
    const pausedId = await ready(C, 'close paused');
    await updateTask(pausedId, { paused: true, blockedReason: 'paused for close' }, { actor: 'agent' });
    expect((await metadata(pausedId))).toMatchObject({ status: 'pending', paused: true });
    const closed = await closeTask(pausedId, { resolution: 'cancelled', reason: 'no longer needed' }, { actor: 'agent' });
    expect(closed.metadata).toMatchObject({ status: 'complete', resolution: 'cancelled' });
    expect(closed.metadata.paused).toBeUndefined();
    expect(closed.metadata.blockedReason).toBe('');
    const reopened = await updateTask(pausedId, { status: 'pending' }, { actor: 'agent' });
    expect(reopened.metadata.status).toBe('pending');
    expect(reopened.metadata.paused).toBeUndefined();
  });

  it('reopens a closed task only to intake or ready, with its closure cleared', async () => {
    const C = 'private-state-reopen';
    for (const [stage, stored] of [['intake', 'proposed'], ['ready', 'pending']] as const) {
      const id = await ready(C, `reopen to ${stage}`);
      await closeTask(id, { resolution: 'cancelled', reason: 'closed before reopen' }, { actor: 'agent' });
      const reopened = await updateTask(id, { status: stage as any }, { session: `sess-reopen-${stage}`, actor: 'agent' });
      expect(reopened.metadata).toMatchObject({ status: stored });
      for (const key of CLOSURE_KEYS) expect(key in reopened.metadata, key).toBe(false);
      expect('verifying_at' in reopened.metadata).toBe(false);
      expect(reopened.metadata.paused).toBeUndefined();
      expect(reopened.metadata.completed_at ?? null).toBeNull();
      expect(isTaskClosed(reopened.metadata)).toBe(false);
    }
    for (const target of ['in_progress', 'verifying'] as const) {
      const id = await ready(C, `reopen to ${target} is refused`);
      await closeTask(id, { resolution: 'cancelled', reason: 'closed before reopen' }, { actor: 'agent' });
      await expect(updateTask(id, { status: target }, { actor: 'agent' }))
        .rejects.toBeInstanceOf(TaskReopenError);
      expect((await metadata(id)).status).toBe('complete');
    }
  });
});
