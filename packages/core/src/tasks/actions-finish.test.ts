import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, resetStore, setStore } from '../store/index.js';
import { runTaskAction } from './actions.js';
import { createTask, createTaskWithMetadata } from './create.js';
import { completeTask, getTask, updateTask } from './update.js';
import { writeSessionWorktreeRecord } from '../worktrees/registry.js';
import { installBaselineProjectSpec } from '../specs/store.js';

const integration = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('./integration.js', () => ({ runTaskIntegration: integration.run }));

let root: string;
const C = 'private-action-finish';

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-action-finish-'));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester', YAPA_SYNC_ENABLED: 'false',
    YAPA_LOCAL_STORE_PATH: join(root, 'store'), YAPA_LOCAL_COORD_DIR: join(root, 'coord'),
    YAPA_LEASE_STATE_DIR: join(root, 'leases'),
    YAPA_TASK_VERIFICATION_STRICT: 'false',
  }));
  setStore(createLocalStore(join(root, 'store')));
});

beforeEach(() => integration.run.mockReset());

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

describe('finish action', () => {
  it('integrates and completes a claimed code task using recorded review evidence', async () => {
    const made = await createTaskWithMetadata('Finish a code task', {
      status: 'pending', value: 'v', acceptance: 'a', size_hint: 'small',
    }, C);
    await updateTask(made.id, { status: 'in_progress' }, { session: 'sess-finish' });
    writeSessionWorktreeRecord({
      sessionId: 'sess-finish',
      path: join(root, 'worktree'),
      branch: 'yapa-finish',
      repositoryRoot: root,
      baseCommit: 'base',
      createdAt: 1,
    });
    integration.run.mockResolvedValue({
      taskId: made.id,
      taskTitle: made.title,
      outcome: {
        status: 'merged',
        commit: 'c1',
        mergeCommit: 'm1',
        branch: 'yapa-finish',
        pullRequest: { url: 'https://example.test/pr/1' },
        categories: ['code'],
        ruleResults: [],
      },
    });
    const result = await runTaskAction({
      collection: C, action: 'finish', taskId: made.id, sessionId: 'sess-finish',
      inputs: { body: '## Release note\nFinishes a code task.' },
    });
    expect(result).toMatchObject({ action: 'finish', status: 'done', task_id: made.id });
    expect(result.summary).toContain('m1');
    expect(integration.run).toHaveBeenCalledWith(expect.objectContaining({
      taskId: made.id,
      sessionId: 'sess-finish',
      body: '## Release note\nFinishes a code task.',
    }));
    const done = await getTask(made.id);
    expect(done?.metadata.status).toBe('complete');
    expect(String(done?.metadata.evidence)).toContain('m1');
  });

  it('returns blocked without completing when integration refuses the push for local verification', async () => {
    const made = await createTaskWithMetadata('Local verification required', {
      status: 'pending', value: 'v', acceptance: 'a', size_hint: 'small',
    }, C);
    await updateTask(made.id, { status: 'in_progress' }, { session: 'sess-local-check' });
    writeSessionWorktreeRecord({
      sessionId: 'sess-local-check',
      path: join(root, 'local-worktree'),
      branch: 'yapa-local',
      repositoryRoot: root,
      baseCommit: 'base',
      createdAt: 1,
    });
    integration.run.mockResolvedValue({
      taskId: made.id,
      taskTitle: made.title,
      outcome: {
        status: 'blocked',
        stage: 'local-verification',
        branch: 'yapa-local',
        reason: 'local-main verification is required before push: main is behind the session branch HEAD',
      },
    });
    const result = await runTaskAction({
      collection: C, action: 'finish', taskId: made.id, sessionId: 'sess-local-check',
    });
    expect(result).toMatchObject({ action: 'finish', status: 'blocked', task_id: made.id });
    expect(result.summary).toContain('local-main verification is required before push');
    expect(integration.run).toHaveBeenCalledTimes(1);
    expect((await getTask(made.id))?.metadata.status).not.toBe('complete');
  });

  it('resumes completion from a recorded merge when the session has no worktree', async () => {
    const made = await createTaskWithMetadata('Already merged code task', {
      status: 'pending', value: 'v', acceptance: 'a', size_hint: 'small',
      integration: {
        status: 'merged', mergeCommit: 'm-resume', pullRequest: 'https://example.test/pr/2', updatedAt: 1,
      },
    }, C);
    await updateTask(made.id, { status: 'in_progress' }, { session: 'sess-resume' });
    await updateTask(made.id, { status: 'verifying' }, { session: 'sess-resume' });
    const result = await runTaskAction({
      collection: C, action: 'finish', taskId: made.id, sessionId: 'sess-resume',
    });
    expect(result).toMatchObject({ action: 'finish', status: 'done', task_id: made.id });
    expect(result.summary).toContain('prior merge');
    expect(integration.run).not.toHaveBeenCalled();
    expect((await getTask(made.id))?.metadata.status).toBe('complete');
  });

  it('creates a review task, waits for its closure, then finishes a spec-governed task', async () => {
    const project = 'private-action-review';
    await installBaselineProjectSpec(project);
    const conform = async () => JSON.stringify({ outcome: 'conforms', clauses: ['SCOPE-2'], rationale: 'test' });
    const made = await createTask('Finish a reviewed change', {
      status: 'pending', value: 'v', acceptance: 'a', size_hint: 'small',
    }, project, { specAssessmentCall: conform });
    await updateTask(made, { status: 'in_progress' }, { session: 'sess-review-flow' });
    writeSessionWorktreeRecord({
      sessionId: 'sess-review-flow',
      path: join(root, 'review-worktree'),
      branch: 'yapa-review',
      repositoryRoot: root,
      baseCommit: 'base',
      createdAt: 1,
    });
    const waiting = await runTaskAction({
      collection: project, action: 'finish', taskId: made, sessionId: 'sess-review-flow',
    });
    expect(waiting).toMatchObject({ status: 'needs-evidence', required_action: 'review' });
    const reviewId = waiting.review_task_id!;
    expect(reviewId).toBeTruthy();
    const review = await getTask(reviewId);
    expect(review?.metadata.review_of).toBe(made);
    expect((await getTask(made))?.metadata.depends_on).toContain(reviewId);
    expect(integration.run).not.toHaveBeenCalled();

    await updateTask(reviewId, { status: 'in_progress' }, { session: 'sess-reviewer' });
    await updateTask(reviewId, { status: 'verifying' }, { session: 'sess-reviewer' });
    await completeTask(reviewId, undefined, { session: 'sess-reviewer', actor: 'agent' }, {}, {
      evidence: 'Reviewed the diff against the task acceptance; no blocking findings.',
    });
    integration.run.mockResolvedValue({
      taskId: made,
      taskTitle: 'Finish a reviewed change',
      outcome: {
        status: 'merged', commit: 'c2', mergeCommit: 'm2', branch: 'yapa-review',
        pullRequest: { url: 'https://example.test/pr/3' }, categories: ['code'], ruleResults: [],
      },
    });
    const done = await runTaskAction({
      collection: project, action: 'finish', taskId: made, sessionId: 'sess-review-flow',
    });
    expect(done).toMatchObject({ status: 'done', task_id: made });
    expect(integration.run).toHaveBeenCalledTimes(1);
    const task = await getTask(made);
    expect(task?.metadata.status).toBe('complete');
    expect(task?.metadata.required_steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'review', status: 'done', evidence: expect.stringContaining(reviewId) }),
    ]));
  });

  it('does not skip the review task for a task whose integration is already recorded merged', async () => {
    const project = 'private-action-merged-review';
    await installBaselineProjectSpec(project);
    const conform = async () => JSON.stringify({ outcome: 'conforms', clauses: ['SCOPE-2'], rationale: 'test' });
    const made = await createTask('Already merged but unreviewed', {
      status: 'pending', value: 'v', acceptance: 'a', size_hint: 'small',
      integration: { status: 'merged', branch: 'b', mergeCommit: 'm-pre', pullRequest: 'https://example.test/pr/4', updatedAt: 1 },
    }, project, { specAssessmentCall: conform });
    await updateTask(made, { status: 'in_progress' }, { session: 'sess-merged-review' });
    const waiting = await runTaskAction({
      collection: project, action: 'finish', taskId: made, sessionId: 'sess-merged-review',
    });
    expect(waiting).toMatchObject({ status: 'needs-evidence', required_action: 'review' });
    expect(waiting.review_task_id).toBeTruthy();
    expect(integration.run).not.toHaveBeenCalled();
  });
});
