import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { buildFlowReport } from '../impact/index.js';
import { createLocalStore, resetStore, setStore } from '../store/index.js';
import { createTask } from './create.js';
import { claimsFor, TaskClaimedError } from './claim.js';
import { nextTasks } from './next.js';
import { TaskDefinitionOfDoneError } from './status.js';
import { closeTask, completeTask, getTask, updateTask } from './update.js';

let root: string;
let storeDir: string;
let impactDir: string;

const env = (strict?: boolean) => ({
  YAPA_USERNAME: 'tester',
  YAPA_IMPACT_ENABLED: 'true',
  YAPA_IMPACT_DIR: impactDir,
  YAPA_LOCAL_STORE_PATH: storeDir,
  ...(strict === undefined ? {} : { YAPA_TASK_VERIFICATION_STRICT: strict ? 'true' : 'false' }),
});
const ready = {
  status: 'pending' as const,
  value: 'The verification lane is visible',
  acceptance: 'A verifying task is in the verification WIP and not in task_next',
  size_hint: 'small',
};

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-verification-'));
  storeDir = join(root, 'store');
  impactDir = join(root, 'impact');
  setConfig(createConfig(env()));
  setStore(createLocalStore(storeDir));
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

describe('verification lane', () => {
  it('claims a verifying task and counts it in verification WIP', async () => {
    const C = 'private-verification-lane';
    const id = await createTask('verify the route', ready, C);
    await updateTask(id, { status: 'in_progress' }, { session: 'sess-one', actor: 'agent' });
    const moved = await updateTask(id, { status: 'verifying' }, { session: 'sess-one', actor: 'agent' });
    expect(moved.claim).toBeDefined();
    const task = await getTask(id);
    expect(task?.metadata).toMatchObject({ status: 'verifying' });
    expect(typeof task?.metadata.verifying_at).toBe('number');
    expect((await claimsFor(C))?.get(id)?.holder.session).toBe('sess-one');

    await expect(updateTask(id, { status: 'verifying' }, { session: 'sess-two', actor: 'agent' }))
      .rejects.toThrow(TaskClaimedError);
    const next = await nextTasks({ collection: C });
    expect(next.ready.map(t => t.id)).not.toContain(id);
    expect(next.skipped.find(s => s.id === id)?.reason).toMatch(/^claimed by/);

    const report = await buildFlowReport({ dir: impactDir, collection: C });
    expect(report.wip.total).toBe(1);
    expect(report.wip.by_stage.in_progress.total).toBe(0);
    expect(report.wip.by_stage.verifying.total).toBe(1);
    expect(report.wip.by_stage.verifying.by_collection).toEqual({ [C]: 1 });
    expect(report.wip.by_stage.verifying.age_seconds.count).toBe(1);

    const done = await completeTask(id, undefined, { session: 'sess-one', actor: 'agent' }, {}, { evidence: 'tests pass' });
    expect(done.release?.kind).toBe('released');
    expect((await claimsFor(C))?.get(id)).toBeUndefined();
  });

  it('offers unclaimed verifying tasks in a separate verification queue and claims them in place', async () => {
    const C = 'private-verification-queue';
    const id = await createTask('verify the queue', { ...ready, status: 'verifying' }, C);
    const pending = await createTask('start the next thing', ready, C);
    const claimedByImplementer = await createTask('verify the claimed one', ready, C);
    await updateTask(claimedByImplementer, { status: 'in_progress' }, { session: 'sess-impl', actor: 'agent' });
    await updateTask(claimedByImplementer, { status: 'verifying' }, { session: 'sess-impl', actor: 'agent' });

    let queue = await nextTasks({ collection: C, queue: 'verification' });
    expect(queue.ready.map(t => t.id)).toEqual([id]);
    expect(queue.skipped.map(s => s.id)).not.toContain(pending);
    expect(queue.skipped.find(s => s.id === claimedByImplementer)?.reason).toMatch(/^claimed by/);

    expect(queue.queue).toBe('verification');
    expect(queue.ready[0]).toMatchObject({ status: 'verifying' });
    expect(queue.cleanup).toEqual([]);
    // The default ready queue offers the same unclaimed verifying task; the
    // verification queue is now a verification-only view of that work.
    const defaultQueue = await nextTasks({ collection: C });
    expect(defaultQueue.ready.map(t => t.id)).toContain(id);
    expect(defaultQueue.ready.map(t => t.id)).not.toContain(claimedByImplementer);

    const claimed = await nextTasks({ collection: C, queue: 'verification', claim: true, session: 'sess-verifier' });
    expect(claimed.claimed).toMatchObject({ kind: 'granted', id });
    expect((await getTask(id))?.metadata.status).toBe('verifying');
    expect((await claimsFor(C))?.get(id)?.holder.session).toBe('sess-verifier');
    expect((await nextTasks({ collection: C })).ready.map(t => t.id)).not.toContain(id);
  });

  it('offers an unclaimed verifying task in the default ready queue and claims it without leaving verifying', async () => {
    const C = 'private-verification-default-queue';
    const id = await createTask('verify through the ready queue', { ...ready, status: 'verifying' }, C);
    const queue = await nextTasks({ collection: C });
    expect(queue.ready.map(t => t.id)).toContain(id);

    const claimed = await nextTasks({ collection: C, claim: true, session: 'sess-default-verifier' });
    expect(claimed.claimed).toMatchObject({ kind: 'granted', id });
    expect((await getTask(id))?.metadata.status).toBe('verifying');
    expect((await claimsFor(C))?.get(id)?.holder.session).toBe('sess-default-verifier');
  });

  it('refuses unverified completion by default when strict verification is not configured', async () => {
    const C = 'private-verification-default';
    const id = await createTask('default strict completion', ready, C);
    await updateTask(id, { status: 'in_progress' }, { actor: 'agent' });
    await expect(completeTask(id, undefined, { actor: 'agent' }, {}, { evidence: 'tests pass' }))
      .rejects.toThrow(/verification lane.*acceptance evidence/);
    expect((await getTask(id))?.metadata.status).toBe('in_progress');
    await updateTask(id, { status: 'verifying' }, { actor: 'agent' });
    const done = await completeTask(id, undefined, { actor: 'agent' }, {}, { evidence: 'tests pass' });
    expect(done.verificationWarning).toBeUndefined();
    expect((await getTask(id))?.metadata).toMatchObject({ status: 'complete', evidence: 'tests pass' });
  });

  it('warns on unverified completion when strict verification is turned off, and records evidence when supplied', async () => {
    const C = 'private-verification-warn';
    setConfig(createConfig(env(false)));
    try {
      const warnedId = await createTask('unverified completion', ready, C);
      await updateTask(warnedId, { status: 'in_progress' }, { actor: 'agent' });
      await updateTask(warnedId, { status: 'verifying' }, { actor: 'agent' });
      const warned = await completeTask(warnedId, undefined, { actor: 'agent' });
      expect(warned.verificationWarning).toMatch(/acceptance evidence/);
      expect((await getTask(warnedId))?.metadata.verified_at).toBeUndefined();

      const evidencedId = await createTask('verified completion', ready, C);
      await updateTask(evidencedId, { status: 'in_progress' }, { actor: 'agent' });
      await updateTask(evidencedId, { status: 'verifying' }, { actor: 'agent' });
      const verified = await completeTask(evidencedId, undefined, { actor: 'agent', session: 'sess-verify' }, {}, { evidence: 'npm test: 887 passed' });
      expect(verified.verificationWarning).toBeUndefined();
      expect((await getTask(evidencedId))?.metadata).toMatchObject({
        status: 'complete',
        evidence: 'npm test: 887 passed',
        verified_by_actor: 'agent',
        verified_by_session: 'sess-verify',
      });
      expect(typeof (await getTask(evidencedId))?.metadata.verified_at).toBe('number');
      const again = await completeTask(evidencedId, undefined, { actor: 'agent' });
      expect(again.verificationWarning).toBeUndefined();
    } finally {
      setConfig(createConfig(env()));
    }
  });

  it('strict mode requires the verifying lane and acceptance evidence', async () => {
    setConfig(createConfig(env(true)));
    try {
      const C = 'private-verification-strict';
      const id = await createTask('strict completion', ready, C);
      await updateTask(id, { status: 'in_progress' }, { actor: 'agent' });
      await expect(completeTask(id, undefined, { actor: 'agent' }, {}, { evidence: 'tests pass' }))
        .rejects.toThrow(/Move the task through verifying with acceptance evidence.*YAPA_TASK_VERIFICATION_STRICT=false/);
      await updateTask(id, { status: 'verifying' }, { actor: 'agent' });
      await expect(completeTask(id, undefined, { actor: 'agent' }))
        .rejects.toThrow(TaskDefinitionOfDoneError);
      const done = await completeTask(id, undefined, { actor: 'agent' }, {}, { evidence: 'tests pass' });
      expect(done.verificationWarning).toBeUndefined();
      expect((await getTask(id))?.metadata).toMatchObject({ status: 'complete', evidence: 'tests pass' });
    } finally {
      setConfig(createConfig(env()));
    }
  });

  it('clears verification metadata when a verifying task is closed without being done', async () => {
    const C = 'private-verification-closed';
    const id = await createTask('close while verifying', ready, C);
    await updateTask(id, { status: 'in_progress' }, { actor: 'agent' });
    await updateTask(id, { status: 'verifying', evidence: 'partial check' }, { actor: 'agent' });
    await closeTask(id, { resolution: 'cancelled', reason: 'not worth verifying' }, { actor: 'agent' });
    const task = await getTask(id);
    expect(task?.metadata.status).toBe('complete');
    expect(task?.metadata.evidence).toBeUndefined();
    expect(task?.metadata.verified_at).toBeUndefined();
    expect(task?.metadata.verifying_at).toBeUndefined();
  });

  it('clears verification metadata when a completed task is reopened', async () => {
    const C = 'private-verification-reopen';
    const id = await createTask('reopen after verification', ready, C);
    await updateTask(id, { status: 'in_progress' }, { actor: 'agent' });
    await updateTask(id, { status: 'verifying' }, { actor: 'agent' });
    await completeTask(id, undefined, { actor: 'agent', session: 'sess-reopen' }, {}, { evidence: 'tests pass' });
    expect((await getTask(id))?.metadata.verified_at).toEqual(expect.any(Number));
    await updateTask(id, { status: 'pending' }, { actor: 'agent' });
    const task = await getTask(id);
    expect(task?.metadata).toMatchObject({ status: 'pending' });
    expect(task?.metadata.evidence).toBeUndefined();
    expect(task?.metadata.verifying_at).toBeUndefined();
    expect(task?.metadata.verified_at).toBeUndefined();
    expect(task?.metadata.verified_by_actor).toBeUndefined();
    expect(task?.metadata.verified_by_session).toBeUndefined();
  });
});
