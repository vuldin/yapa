import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getConfig, setConfig, resetConfig, createConfig } from '../config.js';
import { setStore, resetStore, createLocalStore, getDocumentsByIds, getDocumentsByFilter, getStore } from '../store/index.js';
import { createTask as createTaskRaw } from './create.js';
import { completeTask, getTask, updateTask } from './update.js';
import { requestDecision, openWaits } from './close.js';
import { claimsFor } from './claim.js';
import { nextTasks } from './next.js';
import { LEASE_TTL_DEFAULT } from '../sync/local-coordination.js';
import { setSyncBackend } from '../sync/backend.js';
import { updateMemory } from '../memory/update.js';
import { storeMemory } from '../memory/store.js';
import { waitingOn } from './waiting.js';
import { settleDecisionTask } from './decisions.js';
import { TypedMemoryError } from '../memory/kinds.js';

let dir: string;
const C = 'project-close';

// These fixtures exercise closing work, not the intake gate.
const createTask = (
  title: string,
  options: Parameters<typeof createTaskRaw>[1] = {},
  requested?: string,
) => createTaskRaw(title, {
  status: 'pending', value: 'test value', acceptance: 'test acceptance', size_hint: 'small', ...options,
}, requested);

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'yapa-close-test-'));
  setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_SYNC_ENABLED: 'true', YAPA_COMPACTION_THRESHOLD: '100000', YAPA_TASK_VERIFICATION_STRICT: 'false' }));
  setStore(createLocalStore(dir));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
  resetStore();
  resetConfig();
});

describe('completeTask with what was learned', () => {
  it('stores linked typed memories and follow-up tasks in one call', async () => {
    const id = await createTask('profile the importer', {}, C);
    const r = await completeTask(id, 30, {}, {
      learned: [
        { kind: 'finding', content: 'The importer spends most of its time in JSON parsing.' },
        { kind: 'idea', content: 'Stream the parse instead of loading the whole file.' },
      ],
      follow_ups: [{ title: 'Try a streaming parser in the importer', priority: 'high', tags: ['auto'] }],
    });
    expect(r.nudge).toBeUndefined();
    expect(r.recorded?.memories).toHaveLength(2);
    const task = await getTask(id);
    expect(task?.metadata.status).toBe('complete');
    expect(task?.metadata.memory_ids).toEqual(r.recorded?.memories);
    const [m] = await getDocumentsByIds(C, [r.recorded!.memories[0]]);
    expect(m.metadata).toMatchObject({ kind: 'finding', status: 'open', task_ids: [id] });
    const follow = await getTask(r.recorded!.follow_ups[0]);
    expect(follow?.metadata.status).toBe('proposed');
    expect(follow?.metadata.notes).toBe(`From ${id}.`);
    expect(follow?.metadata.priority).toBe('high');
    for (const key of ['value', 'acceptance', 'size_hint']) {
      expect(String(follow?.metadata[key])).toBeTruthy();
    }
  });

  it('nudges when nothing was recorded, and not when a memory already names the task', async () => {
    const a = await createTask('quiet task', {}, C);
    expect((await completeTask(a)).nudge).toMatch(/^Nothing was recorded for/);
    const b = await createTask('task with a finding', {}, C);
    await storeMemory('b found something', { collection: C, typed: { kind: 'finding', task_ids: [b] } });
    expect((await completeTask(b)).nudge).toBeUndefined();
  });

  it('refuses an invalid learned item before completing anything', async () => {
    const id = await createTask('still open', {}, C);
    await expect(completeTask(id, undefined, {}, { learned: [{ kind: 'decision', status: 'needed', content: 'x', options: ['one'] }] }))
      .rejects.toThrow(TypedMemoryError);
    expect((await getTask(id))?.metadata.status).toBe('pending');
  });
});

describe('a decision only a person can make', () => {
  it('waits the task on the decision until it is recorded, then the task is ready again', async () => {
    const D = 'project-decide';
    const id = await createTask('migrate the queue', { tags: ['auto'] }, D);
    const other = await createTask('something else', { tags: ['auto'] }, D);
    const r = await requestDecision(id, {
      question: 'Migrate with downtime, or run both queues for a week?',
      options: ['a short downtime', 'both queues for a week'], recommendation: 'a short downtime', owner: 'alex',
    });
    const [decisionTask] = await getDocumentsByIds(D, [r.decision]);
    const decisionMemory = String(decisionTask.metadata.decision_needed.memory_id);
    expect(decisionTask.metadata).toMatchObject({ decision_needed: { owner: 'alex', recommendation: 'a short downtime' } });
    expect(decisionTask.metadata.memory_ids).toContain(decisionMemory);
    const task = await getTask(id);
    expect(task?.metadata).toMatchObject({ status: 'pending', depends_on: [r.decision] });
    expect(task?.metadata.waits_on).toBeUndefined();

    let next = await nextTasks({ collection: D });
    expect(next.ready.map(t => t.id)).toEqual([other]);
    expect(next.skipped.find(s => s.id === id)?.reason).toBe(`waiting on decision ${r.decision} (needed, for alex)`);

    const w = await waitingOn({ collection: D, user: 'alex' });
    expect(w.decisions[0]).toMatchObject({ id: r.decision, waiting_tasks: [id], recommendation: 'a short downtime' });

    await updateMemory(decisionMemory, { status: 'accepted', note: 'a short downtime, Saturday 06:00' });
    await settleDecisionTask(r.decision, 'Decision recorded: a short downtime, Saturday 06:00');
    expect(await openWaits((await getTask(id))!.metadata)).toEqual([]);
    next = await nextTasks({ collection: D });
    expect(next.ready.map(t => t.id).sort()).toEqual([id, other].sort());
  });

  it('keeps the task at its stage while it waits on a decision', async () => {
    const D = 'project-decide-stage';
    const id = await createTask('work in progress', { tags: ['auto'] }, D);
    await updateTask(id, { status: 'in_progress' }, { session: 's-decide', actor: 'agent' });
    const r = await requestDecision(id, {
      question: 'Ship behind a flag?', options: ['yes', 'no'],
    });
    expect((await getTask(id))?.metadata).toMatchObject({ status: 'in_progress', depends_on: [r.decision] });
    expect((await getTask(id))?.metadata.waits_on).toBeUndefined();
    expect((await claimsFor(D))?.get(id)?.holder.session).toBe('s-decide');
    await expect(requestDecision(id, { question: 'Change stage?', options: ['yes', 'no'] }, {}, { status: 'pending' }))
      .rejects.toThrow(/stage and claim/);
    await expect(requestDecision(id, { question: 'Pause?', options: ['yes', 'no'] }, {}, { paused: true }))
      .rejects.toThrow(/stage and claim/);

    const intake = await createTaskRaw('unaccepted idea', { status: 'proposed' }, D);
    const r2 = await requestDecision(intake, { question: 'Do it at all?', options: ['yes', 'no'] });
    expect((await getTask(intake))?.metadata).toMatchObject({ status: 'proposed', depends_on: [r2.decision] });
    expect((await getTask(intake))?.metadata.waits_on).toBeUndefined();
  });

  it('migrates a superseded decision wait to a decision task for its replacement', async () => {
    const { ids: [old] } = await storeMemory('Pick a region', { collection: C, typed: { kind: 'decision', status: 'needed', options: ['east', 'west'] } });
    const { ids: [replacement] } = await storeMemory('Pick a region (with the latency numbers)', {
      collection: C, supersedes: old, typed: { kind: 'decision', status: 'needed', options: ['east', 'west'] },
    });
    const id = await createTask('deploy', {}, C);
    await updateTask(id, { waits_on: [old] });
    const task = await getTask(id);
    expect(task?.metadata.waits_on).toBeUndefined();
    expect(task?.metadata.memory_ids).toContain(replacement);
    const decisionTask = (await getDocumentsByFilter(C, { type: 'task' }, 500))
      .find(t => t.metadata.decision_needed?.memory_id === replacement);
    expect(decisionTask).toBeTruthy();
    expect(task?.metadata.depends_on).toContain(decisionTask!.id);
    expect(await openWaits(task!.metadata)).toEqual([]);
  });
});

describe('triage and cleanup in the ready queue', () => {
  it('skips steps that need a person, honors autoOnly, and offers cleanup when nothing is ready', async () => {
    const T = 'project-triage';
    const human = await createTask('approve the budget', { tags: ['needs-human', 'needs:josh'] }, T);
    const untagged = await createTask('tidy the docs', {}, T);
    let next = await nextTasks({ collection: T, autoOnly: true });
    expect(next.ready).toEqual([]);
    expect(next.skipped).toEqual(expect.arrayContaining([
      { id: human, reason: 'needs a person (josh)' },
      { id: untagged, reason: 'not tagged auto' },
    ]));
    expect(next.cleanup.map(c => c.key)).toEqual(['cleanup:triage', 'cleanup:reconcile']);
    expect(next.cleanup[0].count).toBe(1);

    next = await nextTasks({ collection: T, autoOnly: true, claim: true });
    expect(next.claimed).toMatchObject({ kind: 'granted', id: 'cleanup:triage', collection: T });

    next = await nextTasks({ collection: T });
    expect(next.ready.map(t => t.id)).toEqual([untagged]);
    expect(next.cleanup).toEqual([]);
  });

  it('does not count a program parent as an untriaged work task', async () => {
    const T = 'project-triage-program';
    await createTask('automated work', { tags: ['auto'] }, T);
    await createTask('program parent', { program: true, tags: ['program'] }, T);

    const next = await nextTasks({ collection: T, cleanupKey: 'cleanup:triage' });

    expect(next.cleanup).toEqual([]);
  });

  it('clears a pause reason when the task resumes, and syncs a reason-only change', async () => {
    const id = await createTask('blocked one', {}, C);
    await updateTask(id, { paused: true, blockedReason: 'vendor' });
    await updateTask(id, { is_synced: true } as any);
    await updateTask(id, { blockedReason: 'vendor, again' });
    expect((await getTask(id))?.metadata.is_synced).toBe(false);
    await updateTask(id, { paused: false });
    expect((await getTask(id))?.metadata.blockedReason).toBe('');
  });

  it('offers a bounded reconciliation batch and skips recently reviewed tasks', async () => {
    const R = 'project-reconcile';
    const now = Math.floor(Date.now() / 1000);
    const fresh = await createTask('reviewed today', { reviewed_at: now }, R);
    const stale = await createTask('stale task one', {}, R);
    const older = await createTask('stale task two', { reviewed_at: now - 30 * 86400 }, R);

    const next = await nextTasks({ collection: R, cleanupKey: 'cleanup:reconcile' });
    expect(next.ready).toEqual([]);
    expect(next.cleanup.map(c => c.key)).toEqual(['cleanup:reconcile']);
    expect(next.cleanup[0].count).toBe(2);
    expect(next.cleanup[0].task_ids?.sort()).toEqual([stale, older].sort());
    expect(next.cleanup[0].task_ids).not.toContain(fresh);

    const claimed = await nextTasks({ collection: R, cleanupKey: 'cleanup:reconcile', claim: true });
    expect(claimed.claimed).toMatchObject({ kind: 'granted', id: 'cleanup:reconcile', collection: R });

    const reviewed = 'project-reconcile-reviewed';
    const done = await createTask('just reviewed', { reviewed_at: now }, reviewed);
    expect(await nextTasks({ collection: reviewed, cleanupKey: 'cleanup:reconcile' })).toMatchObject({ cleanup: [] });
    expect((await nextTasks({ collection: reviewed })).ready.map(t => t.id)).toEqual([done]);
  });

  it('offers lapsed in-progress tasks for reconciliation and skips live-claimed ones', async () => {
    const R = 'private-reconcile-lapsed';
    const lapsed = await createTask('lapsed in progress', {}, R);
    const doc = (await getTask(lapsed))!;
    const now = Math.floor(Date.now() / 1000);
    await getStore().updateDocument(R, lapsed, { ...doc.metadata, status: 'in_progress', updated_at: now - 3 * 3600 });
    const live = await createTask('live in progress', {}, R);
    await updateTask(live, { status: 'in_progress' }, { session: 'sess-live' });

    const next = await nextTasks({ collection: R, cleanupKey: 'cleanup:reconcile' });
    expect(next.cleanup.map(c => c.key)).toEqual(['cleanup:reconcile']);
    expect(next.cleanup[0].task_ids).toContain(lapsed);
    expect(next.cleanup[0].task_ids).not.toContain(live);
  });

  it('offers an in_progress task whose expired lease row is still present despite a fresh update', async () => {
    const R = 'private-reconcile-expired-lease';
    const task = await createTask('expired lease work', {}, R);
    await updateTask(task, { status: 'in_progress' }, { session: 'sess-expired' });
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + (LEASE_TTL_DEFAULT + 5) * 1000;
      const doc = (await getTask(task))!;
      await getStore().updateDocument(R, task, {
        ...doc.metadata,
        updated_at: Math.floor(Date.now() / 1000),
      });
      expect((await claimsFor(R))?.has(task)).toBe(false);
      const next = await nextTasks({ collection: R, cleanupKey: 'cleanup:reconcile' });
      expect(next.cleanup[0].task_ids).toContain(task);
    } finally {
      Date.now = realNow;
    }
  });

  it('offers a shared-collection in_progress task with no visible claim even when recently updated', async () => {
    const R = 'project-reconcile-shared';
    const task = await createTask('shared in progress without a claim', {}, R);
    const doc = (await getTask(task))!;
    const now = Math.floor(Date.now() / 1000);
    await getStore().updateDocument(R, task, { ...doc.metadata, status: 'in_progress', updated_at: now });
    const previous = getConfig();
    try {
      setConfig(createConfig({
        YAPA_USERNAME: 'tester',
        YAPA_SYNC_ENABLED: 'true',
        YAPA_SYNC_DATABASE_URL: 'postgres://u:p@127.0.0.1:9/db',
        YAPA_COMPACTION_THRESHOLD: '100000',
      }));
      setSyncBackend({
        coordination: {
          leaseList: async () => ({ leases: [], now: Math.floor(Date.now() / 1000) }),
        },
      } as any);
      const next = await nextTasks({ collection: R, cleanupKey: 'cleanup:reconcile' });
      expect(next.cleanup[0].task_ids).toContain(task);
    } finally {
      setSyncBackend(undefined);
      setConfig(previous);
    }
  });

  it('renews the same session cleanup:reconcile lease so a run can drain batches', async () => {
    const R = 'private-reconcile-drain';
    await createTask('stale task for draining', {}, R);
    const opts = { collection: R, cleanupKey: 'cleanup:reconcile', claim: true, session: 'sess-drain' } as const;
    expect((await nextTasks(opts)).claimed).toMatchObject({ kind: 'granted', id: 'cleanup:reconcile' });
    expect((await nextTasks(opts)).claimed).toMatchObject({ kind: 'granted', id: 'cleanup:reconcile' });
  });

  it('renews within the cleanup lease TTL without extending its original deadline', async () => {
    const R = 'private-reconcile-ttl';
    await createTask('stale task for ttl', {}, R);
    const opts = { collection: R, cleanupKey: 'cleanup:reconcile', claim: true, session: 'sess-ttl' } as const;
    await nextTasks(opts);
    const first = (await claimsFor(R))?.get('cleanup:reconcile');
    expect(first).toBeDefined();
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 30 * 60 * 1000;
      const renewed = await nextTasks(opts);
      expect(renewed.claimed).toMatchObject({ kind: 'granted', id: 'cleanup:reconcile', renewed: true });
      const second = (await claimsFor(R))?.get('cleanup:reconcile');
      expect(second?.expires_at).toBeLessThanOrEqual(first!.expires_at);
      expect(second?.heartbeat_at).toBeGreaterThan(first!.heartbeat_at);
    } finally {
      Date.now = realNow;
    }
  });

  it('lets a fresh session claim cleanup:reconcile once the original deadline expires', async () => {
    const R = 'private-reconcile-expiry';
    await createTask('stale task for expiry', {}, R);
    const opts = { collection: R, cleanupKey: 'cleanup:reconcile', claim: true, session: 'sess-old' } as const;
    await nextTasks(opts);
    expect((await claimsFor(R))?.get('cleanup:reconcile')).toBeDefined();
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + (LEASE_TTL_DEFAULT + 5) * 1000;
      const offered = await nextTasks({ ...opts, session: 'sess-fresh' });
      expect(offered.claimed).toMatchObject({ kind: 'granted', id: 'cleanup:reconcile', session: 'sess-fresh' });
    } finally {
      Date.now = realNow;
    }
  });

  it('does not renew when less than the minimum lease TTL remains', async () => {
    const R = 'private-reconcile-min-ttl';
    await createTask('stale task for minimum ttl', {}, R);
    const opts = { collection: R, cleanupKey: 'cleanup:reconcile', claim: true, session: 'sess-min' } as const;
    await nextTasks(opts);
    const first = (await claimsFor(R))?.get('cleanup:reconcile');
    expect(first).toBeDefined();
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + (LEASE_TTL_DEFAULT - 10) * 1000;
      const nearExpiry = await nextTasks(opts);
      expect(nearExpiry.claimed).toBeUndefined();
      const still = (await claimsFor(R))?.get('cleanup:reconcile');
      expect(still?.expires_at).toBe(first!.expires_at);
    } finally {
      Date.now = realNow;
    }
  });

  it('compares cleanup holders with the same normalized session describeHolder uses', async () => {
    const R = 'private-reconcile-session';
    await createTask('stale task for session', {}, R);
    const opts = { collection: R, cleanupKey: 'cleanup:reconcile', claim: true, session: 'sess display' } as const;
    expect((await nextTasks(opts)).claimed).toMatchObject({ kind: 'granted', id: 'cleanup:reconcile' });
    const offered = await nextTasks({ collection: R, cleanupKey: 'cleanup:reconcile', session: 'sess display' });
    expect(offered.cleanup[0].held_by).toMatch(/^you \(this session\) since /);
  });
});
