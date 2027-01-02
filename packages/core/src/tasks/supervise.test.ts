import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getConfig, setConfig, resetConfig, createConfig } from '../config.js';
import { setStore, resetStore, createLocalStore } from '../store/index.js';
import { createTask as createTaskRaw } from './create.js';
import { getTask, updateTask } from './update.js';
import { listTasks } from './list.js';
import { claimsFor } from './claim.js';
import { applyWorkItems } from './supervise.js';
import type { ExtractedWork } from '../curation/extractor.js';
import { ensureWorkstreamFlow, getWorkstreamFlow } from '../flows/workstream.js';
import { ensureSessionWorktree } from '../worktrees/git.js';
import { writeSessionWorktreeRecord } from '../worktrees/registry.js';
import { installBaselineProjectSpec } from '../specs/store.js';
import { metadataList } from '../metadata-adapter.js';
import { isSpecExemptTask } from '../specs/admission.js';

let dir: string;
const C = 'private-supervise';
const S = 'session-super';

// These fixtures exercise supervision, not the intake gate; explicit
// statuses on a call still win.
const createTask = (
  title: string,
  options: Parameters<typeof createTaskRaw>[1] = {},
  requested?: string,
) => createTaskRaw(title, {
  status: 'pending', value: 'test value', acceptance: 'test acceptance', size_hint: 'small', ...options,
}, requested);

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

/** Complete an ordinary fixture task through the verification lane (strict by default). */
const finishTask = async (id: string) => {
  await updateTask(id, { status: 'verifying' });
  await updateTask(id, { status: 'complete', evidence: 'test fixture' });
};

describe('applyWorkItems', () => {
  const FLOW_BRIEF = { outcome: 'v', acceptance: 'a', non_goals: 'none', constraints: 'c', access: 'local', human_actions: 'none' };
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
      value: 'The feed is live.', acceptance: 'curl returned 200',
      size_hint: 'completed in this session',
    });
    expect(String(t?.metadata.tags)).toContain('ledger');
    expect(String(t?.metadata.tags)).toContain('supervisor');
    expect(String(t?.metadata.notes)).toContain('Evidence: curl returned 200');
    expect((await listTasks({ collection: C })).map(x => x.id)).not.toContain(r.created[0]);
    expect((await listTasks({ collection: C, includeComplete: true })).map(x => x.id)).toContain(r.created[0]);
  });

  it('auto-closes a completed ledger when the session worktree has advanced', async () => {
    const project = 'private-supervise-ledger-worktree';
    await installBaselineProjectSpec(project);
    const session = 'session-super-ledger-worktree';
    const repo = join(dir, 'repo-supervise-ledger');
    mkdirSync(repo, { recursive: true });
    const git = (args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
    git(['init', '-q', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);
    writeFileSync(join(repo, 'README.md'), 'hello\n');
    git(['add', 'README.md']);
    git(['commit', '-q', '-m', 'initial']);
    const worktree = await ensureSessionWorktree({ folder: repo, sessionId: session });
    if (!worktree) throw new Error('expected a session worktree');
    writeSessionWorktreeRecord({
      sessionId: session,
      path: worktree.path,
      branch: worktree.branch,
      repositoryRoot: repo,
      baseCommit: worktree.baseCommit,
      createdAt: 1,
    });
    writeFileSync(join(worktree.path, 'later.txt'), 'change\n');

    const r = await applyWorkItems(project, session, [work('Complete the migration', {
      state: 'done', certain: true, evidence: 'The migration is applied.',
    })], { turn: 5 });
    expect(r.created).toHaveLength(1);
    expect(r.closed).toEqual(r.created);
    const task = await getTask(r.created[0]);
    expect(task?.metadata).toMatchObject({ status: 'complete', resolution: 'done' });
    expect(task?.metadata.required_steps || []).toEqual([]);
  });

  it('does not let an extracted item tag itself as a supervisor ledger', async () => {
    const project = 'private-supervise-reserved-tags';
    const r = await applyWorkItems(project, S, [work('Plan actual code work', {
      state: 'planned', tags: ['ledger', 'custom'],
    })]);
    expect(r.created).toHaveLength(1);
    const task = await getTask(r.created[0]);
    expect(metadataList(task?.metadata.tags)).not.toContain('ledger');
    expect(metadataList(task?.metadata.tags)).toContain('custom');
    expect(isSpecExemptTask(task?.metadata)).toBe(false);
  });

  it('fills planned proposed tasks from item fields or a deterministic fallback', async () => {
    const C4 = 'private-supervise-ready';
    const r = await applyWorkItems(C4, S, [
      work('Plan the importer fix', {
        notes: 'The importer rejects empty headers.',
        value: 'Reject empty headers clearly',
        acceptance: 'Empty headers return a clear error',
        size_hint: '<= 0.5 day',
      }),
      work('Unspecified planned work'),
    ]);
    expect(r.created).toHaveLength(2);
    const explicit = await getTask(r.created[0]);
    expect(explicit?.metadata).toMatchObject({
      status: 'proposed',
      value: 'Reject empty headers clearly',
      acceptance: 'Empty headers return a clear error',
      size_hint: '<= 0.5 day',
    });
    const fallback = await getTask(r.created[1]);
    expect(fallback?.metadata).toMatchObject({ status: 'proposed' });
    expect(String(fallback?.metadata.value)).toContain('Unspecified planned work');
    expect(String(fallback?.metadata.acceptance)).toContain('Unspecified planned work');
    expect(fallback?.metadata.size_hint).toBe('<= 1 day');
  });

  it('attaches only flow_required work items to the active workstream flow', async () => {
    const C2 = 'private-supervise-flow';
    const flow = await ensureWorkstreamFlow({ brief: FLOW_BRIEF, collection: C2, title: 'Supervised flow', key: 'supervise-flow' });
    const r = await applyWorkItems(C2, S, [
      work('Required flow step', { flow_required: true }),
      work('Optional improvement', { flow_required: false }),
    ], { flowParentId: flow.parentId });
    expect(r.created).toHaveLength(2);
    const required = r.created.find(id => id === r.created[0])!;
    const view = await getWorkstreamFlow(flow.parentId);
    expect(view.implementation).toContain(required);
    expect(view.implementation).toHaveLength(1);
    const parent = await getTask(flow.parentId);
    expect(parent?.metadata.depends_on).toContain(required);
    expect(parent?.metadata.depends_on).not.toContain(r.created[1]);
  });

  it('leaves a closed flow parent and its done final children untouched when stale work arrives', async () => {
    const C2 = 'private-supervise-flow-closed';
    const flow = await ensureWorkstreamFlow({ brief: FLOW_BRIEF, collection: C2, title: 'Closed supervised flow', key: 'supervise-flow-closed' });
    for (const id of [flow.final.documentation!, flow.final.tests!, flow.final.verification!]) {
      await finishTask(id);
    }
    if ((await getTask(flow.parentId))?.metadata.status !== 'complete') {
      await updateTask(flow.parentId, { status: 'complete', evidence: 'test fixture' });
    }
    const stale = await createTask('Stale in-progress step', {
      status: 'in_progress', created_by_session: S,
      value: 'stale', acceptance: 'stale', size_hint: 'small',
    }, C2);

    const r = await applyWorkItems(C2, S, [
      work('Stale in-progress step', { flow_required: true, state: 'in_progress', task_id: stale }),
    ], { flowParentId: flow.parentId });

    expect(r.written).toEqual([]);
    const parent = await getTask(flow.parentId);
    expect(parent?.metadata.status).toBe('complete');
    expect(parent?.metadata.depends_on).not.toContain(stale);
    expect((await getWorkstreamFlow(flow.parentId)).implementation).not.toContain(stale);
    for (const id of [flow.final.documentation!, flow.final.tests!, flow.final.verification!]) {
      expect((await getTask(id))?.metadata.status).toBe('complete');
    }
  });

  it('claims in-progress work in the current session and leaves planned work in intake', async () => {
    const C3 = 'private-supervise-active';
    const r = await applyWorkItems(C3, S, [
      work('Bootstrap the runtime', { state: 'in_progress', evidence: 'install running' }),
      work('Write the Caddy config', { state: 'planned' }),
    ]);
    expect(r.created).toHaveLength(2);
    expect(r.claimed).toEqual([r.created[0]]);
    const active = await getTask(r.created[0]);
    expect(active?.metadata.status).toBe('in_progress');
    expect((await claimsFor(C3))?.get(r.created[0])?.holder.session).toBe(S);
    const planned = await getTask(r.created[1]);
    expect(planned?.metadata.status).toBe('proposed');
    expect((await claimsFor(C3))?.get(r.created[1])).toBeUndefined();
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

  it('keeps doubtful completion open and claimed with a verification note', async () => {
    const r = await applyWorkItems(C, S, [work('Remove the test episode', { state: 'done', certain: false, evidence: 'may still be cached' })]);
    expect(r.created).toHaveLength(1);
    expect(r.closed).toEqual([]);
    expect(r.claimed).toEqual(r.created);
    const t = await getTask(r.created[0]);
    expect(t?.metadata.status).toBe('in_progress');
    expect(String(t?.metadata.notes)).toContain('Completion was not certain');
    expect((await claimsFor(C))?.get(r.created[0])?.holder.session).toBe(S);
  });

  it('claims or closes an owned proposed task from session work evidence', async () => {
    const C3 = 'private-supervise-proposed';
    const active = await createTask('Proposed active work', { status: 'proposed', created_by_session: S }, C3);
    const finished = await createTask('Proposed finished work', { status: 'proposed', created_by_session: S }, C3);
    const r = await applyWorkItems(C3, S, [
      work('Proposed active work', { state: 'in_progress', task_id: active, evidence: 'started' }),
      work('Proposed finished work', { state: 'done', certain: true, task_id: finished, evidence: 'verified' }),
    ]);
    expect(r.created).toEqual([]);
    expect(r.claimed).toEqual([active]);
    expect(r.closed).toEqual([finished]);
    expect((await getTask(active))?.metadata.status).toBe('in_progress');
    expect((await claimsFor(C3))?.get(active)?.holder.session).toBe(S);
    expect((await getTask(finished))?.metadata).toMatchObject({
      status: 'complete', resolution: 'done', close_reason: 'verified',
    });
  });

  it('claims an existing owned task when completion is doubtful', async () => {
    const C3 = 'private-supervise-doubtful';
    const pending = await createTask('Pending doubtful work', { created_by_session: S }, C3);
    const proposed = await createTask('Proposed doubtful work', { status: 'proposed', created_by_session: S }, C3);
    const r = await applyWorkItems(C3, S, [
      work('Pending doubtful work', { state: 'done', certain: false, task_id: pending, evidence: 'maybe done' }),
      work('Proposed doubtful work', { state: 'done', certain: false, task_id: proposed, evidence: 'maybe done' }),
    ]);
    expect(r.claimed).toEqual([pending, proposed]);
    expect((await getTask(pending))?.metadata.status).toBe('in_progress');
    expect((await getTask(proposed))?.metadata.status).toBe('in_progress');
    expect((await claimsFor(C3))?.get(pending)?.holder.session).toBe(S);
    expect((await claimsFor(C3))?.get(proposed)?.holder.session).toBe(S);
  });

  it('leaves an unowned proposed task alone even when work matches it', async () => {
    const C3 = 'private-supervise-foreign-proposed';
    const foreign = await createTask('Foreign proposed work', { status: 'proposed' }, C3);
    const r = await applyWorkItems(C3, S, [
      work('Foreign proposed work', { state: 'done', certain: true, task_id: foreign, evidence: 'done' }),
    ]);
    expect(r.closed).toEqual([]);
    expect(r.claimed).toEqual([]);
    expect((await getTask(foreign))?.metadata.status).toBe('proposed');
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

  it('does not auto-close a task created this turn from a work item or primary verdict', async () => {
    const byWork = await createTask('New program task', { created_by_session: S }, C);
    const existing = await createTask('Existing finished task', { created_by_session: S }, C);
    const item = await applyWorkItems(C, S, [
      work('New program task', { state: 'done', certain: true, evidence: 'created the task', task_id: byWork }),
      work('Existing finished task', { state: 'done', certain: true, evidence: 'tests passed', task_id: existing }),
    ], { allowTaskIds: [byWork, existing], turn: 1, createdThisTurn: [byWork] });
    expect(item.closed).toEqual([existing]);
    expect((await getTask(byWork))?.metadata.status).toBe('pending');
    expect((await getTask(existing))?.metadata.status).toBe('complete');

    const byPrimary = await createTask('Another new program task', { created_by_session: S }, C);
    const verdict = await applyWorkItems(C, S, [], {
      allowTaskIds: [byPrimary], primaryTaskId: byPrimary,
      primary: { done: true, certain: true, evidence: 'created the task' },
      createdThisTurn: [byPrimary],
    });
    expect(verdict.closed).toEqual([]);
    expect((await getTask(byPrimary))?.metadata.status).toBe('pending');
  });

  it('does not create a duplicate when a work item references an already closed task', async () => {
    const closed = await createTask('Work already recorded by the agent', {}, C);
    await finishTask(closed);
    const r = await applyWorkItems(C, S, [
      work('Work already recorded by the agent', { state: 'done', certain: true, task_id: closed, evidence: 'done' }),
    ], { allowTaskIds: [closed], turn: 2 });
    expect(r.created).toEqual([]);
    expect(r.closed).toEqual([]);
    const all = await listTasks({ collection: C, includeComplete: true });
    expect(all.filter(t => t.title === 'Work already recorded by the agent')).toHaveLength(1);
  });

  it('closes a program parent without a verifying lane under strict verification', async () => {
    const C4 = 'private-supervise-program-parent';
    const parent = await createTask('Program tracker', { program: true }, C4);
    const r = await applyWorkItems(C4, S, [
      work('Program tracker', { state: 'done', certain: true, task_id: parent, evidence: 'all children verified' }),
    ], { allowTaskIds: [parent], turn: 2 });
    expect(r.closed).toEqual([parent]);
    const done = await getTask(parent);
    expect(done?.metadata).toMatchObject({ status: 'complete', resolution: 'done' });
    expect(done?.metadata.evidence).toBe('all children verified');
    expect(done?.metadata.verifying_at).toBeUndefined();
  });

  it('marks an ordinary supervised completion as verified through the lane with evidence', async () => {
    const C4b = 'private-supervise-verified';
    const task = await createTask('Verified work', {}, C4b);
    const r = await applyWorkItems(C4b, S, [
      work('Verified work', { state: 'done', certain: true, task_id: task, evidence: 'tests passed' }),
    ], { allowTaskIds: [task], turn: 2 });
    expect(r.closed).toEqual([task]);
    const done = await getTask(task);
    expect(done?.metadata).toMatchObject({
      status: 'complete', evidence: 'tests passed', verified_by_actor: 'supervisor',
    });
    expect(done?.metadata.verifying_at).toEqual(expect.any(Number));
  });

  it('leaves the task unchanged when a supervised completion is refused', async () => {
    const C5 = 'private-supervise-refused';
    const prerequisite = await createTask('Open prerequisite', {}, C5);
    const task = await createTask('Depends on the prerequisite', {
      status: 'in_progress', created_by_session: S, depends_on: [prerequisite],
    }, C5);
    const previous = getConfig();
    setConfig({ ...previous, TASK_DEPENDENCY_STRICT: true });
    try {
      const r = await applyWorkItems(C5, S, [
        work('Depends on the prerequisite', { state: 'done', certain: true, task_id: task, evidence: 'done' }),
      ], { allowTaskIds: [task], turn: 2 });
      expect(r.closed).toEqual([]);
      expect(r.skipped).toBe(1);
      expect((await getTask(task))?.metadata.status).toBe('in_progress');
    } finally {
      setConfig(previous);
    }
  });
});
