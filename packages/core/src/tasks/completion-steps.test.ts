import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, resetStore, setStore } from '../store/index.js';
import { createTask } from './create.js';
import { getTask, updateTask } from './update.js';
import {
  deriveRequiredSteps, incompleteRequiredSteps, NO_TRACKED_CHANGE_EVIDENCE, TaskCompletionStepsError,
  waiveCodeCompletionSteps, type CompletionStep,
} from './completion-steps.js';
import { TaskMergeRequiredError } from './status.js';
import { ensureSessionWorktree } from '../worktrees/git.js';
import { readSessionWorktreeRecord, writeSessionWorktreeRecord } from '../worktrees/registry.js';
import {
  installBaselineProjectSpec, publishProjectSpecRevision, recordHumanSpecApproval,
} from '../specs/store.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-completion-steps-'));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_TASK_VERIFICATION_STRICT: 'true',
    YAPA_SYNC_ENABLED: 'false',
    YAPA_LOCAL_STORE_PATH: join(dir, 'store'),
    YAPA_LOCAL_COORD_DIR: join(dir, 'coord'),
  }));
  setStore(createLocalStore(join(dir, 'store')));
});
afterEach(() => {
  resetStore();
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

const DOR = { status: 'pending' as const, value: 'v', acceptance: 'a', size_hint: '<= 1 day' };
const conform = async () => JSON.stringify({ outcome: 'conforms', clauses: ['SCOPE-2'], rationale: 'test' });

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

async function makeWorktree(sessionId: string, repoName = `repo-${sessionId}`) {
  const repo = join(dir, repoName);
  mkdirSync(repo, { recursive: true });
  git(['init', '-q', '-b', 'main'], repo);
  git(['config', 'user.email', 'test@example.com'], repo);
  git(['config', 'user.name', 'Test'], repo);
  writeFileSync(join(repo, 'README.md'), 'hello\n');
  git(['add', 'README.md'], repo);
  git(['commit', '-q', '-m', 'initial'], repo);
  const worktree = await ensureSessionWorktree({ folder: repo, sessionId });
  if (!worktree) throw new Error('expected a session worktree');
  return { repo, worktree };
}

async function dataOnlyWorktree(sessionId: string, createdAt = 1): Promise<string> {
  const { repo, worktree } = await makeWorktree(sessionId);
  writeSessionWorktreeRecord({
    sessionId,
    path: worktree.path,
    branch: worktree.branch,
    repositoryRoot: repo,
    baseCommit: worktree.baseCommit,
    createdAt,
  });
  return worktree.path;
}

async function multiRepoWorktree(sessionId: string): Promise<string> {
  const a = await makeWorktree(sessionId, `repo-a-${sessionId}`);
  const b = await makeWorktree(sessionId, `repo-b-${sessionId}`);
  const view = join(dir, `view-${sessionId}`);
  mkdirSync(view, { recursive: true });
  writeSessionWorktreeRecord({
    sessionId,
    path: view,
    branch: '',
    repositoryRoot: view,
    repositories: [
      {
        name: 'a',
        path: a.worktree.path,
        branch: a.worktree.branch,
        repositoryRoot: a.repo,
        baseCommit: a.worktree.baseCommit,
      },
      {
        name: 'b',
        path: b.worktree.path,
        branch: b.worktree.branch,
        repositoryRoot: b.repo,
        baseCommit: b.worktree.baseCommit,
      },
    ],
    createdAt: 1,
  });
  return b.worktree.path;
}

async function installWithCommandRule(project: string): Promise<string> {
  const base = (await installBaselineProjectSpec(project)).revision;
  const content = `${base.content}

\`\`\`yapa-rules
${JSON.stringify({
  rules: [{
    id: 'test-command', kind: 'command', mode: 'block', trigger: 'integration',
    command: 'node', args: ['-e', 'true'], timeoutMs: 1000,
  }],
})}
\`\`\`
`;
  const approval = await recordHumanSpecApproval({
    project, content, parentRevisionId: base.id, evidence: 'test rules', approvedBy: 'owner', channel: 'test',
  });
  await publishProjectSpecRevision({
    project, parentRevisionId: base.id, content,
    origin: 'human-approved', authorityBasis: `owner approved (${approval.id})`, evidence: 'test rules', approvalId: approval.id,
  });
  return project;
}

describe('per-task required completion steps', () => {
  it('derives lifecycle, review and block-rule steps from the active project spec', async () => {
    const project = 'private-completion-spec';
    await installWithCommandRule(project);
    const id = await createTask('Change the widget behavior', DOR, project, { specAssessmentCall: conform });
    const task = await getTask(id);
    const steps = task!.metadata.required_steps as Array<{ id: string; status: string }>;
    expect(steps.map(step => step.id)).toEqual(expect.arrayContaining([
      'verification', 'review', 'rule:test-command', 'lifecycle:commit', 'lifecycle:pull_request', 'lifecycle:merge', 'lifecycle:verify_merged',
    ]));
    expect(steps.every(step => step.status === 'pending')).toBe(true);
    expect(incompleteRequiredSteps(steps as any).length).toBe(steps.length);
  });

  it('refuses completion while required steps are pending and admits it after merged integration', async () => {
    const project = 'private-completion-gate';
    await installBaselineProjectSpec(project);
    const id = await createTask('Change the widget behavior', DOR, project, { specAssessmentCall: conform });
    await updateTask(id, { status: 'verifying', evidence: 'The acceptance check passed.' }, { actor: 'agent' });
    await expect(updateTask(id, { status: 'complete' }, { actor: 'agent' }))
      .rejects.toBeInstanceOf(TaskCompletionStepsError);
    const blocked = await getTask(id);
    expect(blocked?.metadata.status).toBe('verifying');
    expect(JSON.stringify(blocked?.metadata.required_steps)).toContain('lifecycle:merge');

    await updateTask(id, {
      integration: {
        status: 'merged',
        branch: 'test-branch',
        commit: 'abc123',
        mergeCommit: 'def456',
        pullRequest: 'https://example.test/pr/1',
        ruleResults: [],
        updatedAt: 1_800_000_000,
      },
    }, { actor: 'agent' });
    const merged = await getTask(id);
    const missing = incompleteRequiredSteps(merged!.metadata.required_steps as any);
    expect(missing).toEqual([]);
    await expect(updateTask(id, { status: 'complete' }, { actor: 'agent' })).resolves.toBeTruthy();
    expect((await getTask(id))?.metadata.status).toBe('complete');
  });

  it('keeps verification as the required step when the collection has no project spec', async () => {
    const steps = await deriveRequiredSteps('private-completion-nospec', { status: 'pending', tags: [] });
    expect(steps.map(step => step.id)).toEqual(['verification']);
  });

  it('does not mark a block rule done just because the change merged without its rule result', async () => {
    const project = 'private-completion-rule-result';
    await installWithCommandRule(project);
    const id = await createTask('Run the custom rule', DOR, project, { specAssessmentCall: conform });
    await updateTask(id, { status: 'verifying', evidence: 'checked' }, { actor: 'agent' });
    await updateTask(id, {
      integration: {
        status: 'merged', branch: 'b', commit: 'c', mergeCommit: 'm', pullRequest: 'p', ruleResults: [], updatedAt: 1,
      },
    }, { actor: 'agent' });
    await expect(updateTask(id, { status: 'complete' }, { actor: 'agent' }))
      .rejects.toBeInstanceOf(TaskCompletionStepsError);
    await updateTask(id, {
      integration: {
        status: 'merged', branch: 'b', commit: 'c', mergeCommit: 'm', pullRequest: 'p',
        ruleResults: [{ id: 'test-command', kind: 'command', mode: 'block', passed: true }], updatedAt: 2,
      },
    }, { actor: 'agent' });
    await expect(updateTask(id, { status: 'complete' }, { actor: 'agent' })).resolves.toBeTruthy();
  });

  it('warns instead of refusing missing required steps when strict verification is disabled', async () => {
    setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_TASK_VERIFICATION_STRICT: 'false' }));
    const project = 'private-completion-nonstrict';
    await installBaselineProjectSpec(project);
    const id = await createTask('Non-strict completion', DOR, project, { specAssessmentCall: conform });
    await updateTask(id, { status: 'verifying', evidence: 'checked' }, { actor: 'agent' });
    await expect(updateTask(id, { status: 'complete' }, { actor: 'agent' })).resolves.toBeTruthy();
    const done = await getTask(id);
    expect(done?.metadata.status).toBe('complete');
    expect(JSON.stringify(done?.metadata.required_steps)).toContain('lifecycle:merge');
  });

  it('waives code steps for a task completed from a clean session worktree without an integration', async () => {
    const project = 'private-completion-data-only';
    await installBaselineProjectSpec(project);
    const id = await createTask('Correct stored batch data', DOR, project, { specAssessmentCall: conform });
    await dataOnlyWorktree('sess-data-only');

    await updateTask(id, {
      status: 'verifying',
      evidence: 'The stored batch data was corrected; no repository files changed.',
    }, { session: 'sess-data-only', actor: 'agent' });
    const verifying = await getTask(id);
    const steps = verifying!.metadata.required_steps as CompletionStep[];
    expect(steps.find(step => step.id === 'verification')?.status).toBe('done');
    for (const step of steps.filter(step => step.id !== 'verification')) {
      expect(step.status, step.id).toBe('waived');
    }
    expect(incompleteRequiredSteps(steps)).toEqual([]);
    expect(steps.filter(step => step.status === 'waived').length).toBeGreaterThan(0);

    await expect(updateTask(id, { status: 'complete' }, { session: 'sess-data-only', actor: 'agent' }))
      .resolves.toBeTruthy();
    expect((await getTask(id))?.metadata.status).toBe('complete');
  });

  it('keeps the full step set when the session worktree has a tracked-file change', async () => {
    const project = 'private-completion-code-change';
    await installBaselineProjectSpec(project);
    const id = await createTask('Change tracked code', DOR, project, { specAssessmentCall: conform });
    const worktreePath = await dataOnlyWorktree('sess-code-change');
    writeFileSync(join(worktreePath, 'README.md'), 'changed\n');

    await updateTask(id, {
      status: 'verifying',
      evidence: 'The code change is ready.',
    }, { session: 'sess-code-change', actor: 'agent' });
    const verifying = await getTask(id);
    const steps = verifying!.metadata.required_steps as CompletionStep[];
    expect(steps.some(step => step.id === 'lifecycle:merge' && step.status === 'pending')).toBe(true);
    expect(steps.some(step => step.id === 'review' && step.status === 'pending')).toBe(true);
    expect(steps.some(step => step.status === 'waived')).toBe(false);

    await expect(updateTask(id, { status: 'complete' }, { session: 'sess-code-change', actor: 'agent' }))
      .rejects.toBeInstanceOf(TaskMergeRequiredError);
  });

  it('does not waive code steps for a task first started before the session worktree existed', async () => {
    const project = 'private-completion-older-start';
    await installBaselineProjectSpec(project);
    const id = await createTask('Start before the worktree existed', DOR, project, { specAssessmentCall: conform });
    await updateTask(id, { status: 'in_progress' }, { session: 'sess-older', actor: 'agent' });
    const startedAt = (await getTask(id))!.metadata.started_at as number;
    expect(typeof startedAt).toBe('number');
    await dataOnlyWorktree('sess-older', startedAt + 10);

    await updateTask(id, {
      status: 'verifying',
      evidence: 'No repository files changed.',
    }, { session: 'sess-older', actor: 'agent' });
    const steps = (await getTask(id))!.metadata.required_steps as CompletionStep[];
    expect(steps.some(step => step.id === 'lifecycle:merge' && step.status === 'pending')).toBe(true);
    expect(steps.some(step => step.status === 'waived')).toBe(false);
  });

  it('waives code steps for a clean multi-repository session worktree', async () => {
    const project = 'private-completion-multi-clean';
    await installBaselineProjectSpec(project);
    const id = await createTask('Correct cross-repo data', DOR, project, { specAssessmentCall: conform });
    await multiRepoWorktree('sess-multi-clean');

    await updateTask(id, {
      status: 'verifying',
      evidence: 'No repository files changed.',
    }, { session: 'sess-multi-clean', actor: 'agent' });
    const steps = (await getTask(id))!.metadata.required_steps as CompletionStep[];
    expect(steps.find(step => step.id === 'lifecycle:merge')?.status).toBe('waived');
    expect(steps.some(step => step.status === 'waived')).toBe(true);
    await expect(updateTask(id, { status: 'complete' }, { session: 'sess-multi-clean', actor: 'agent' }))
      .resolves.toBeTruthy();
  });

  it('keeps code steps when a secondary repository has a tracked-file change', async () => {
    const project = 'private-completion-multi-dirty';
    await installBaselineProjectSpec(project);
    const id = await createTask('Change cross-repo code', DOR, project, { specAssessmentCall: conform });
    const secondary = await multiRepoWorktree('sess-multi-dirty');
    writeFileSync(join(secondary, 'README.md'), 'changed\n');

    await updateTask(id, {
      status: 'verifying',
      evidence: 'The code change is ready.',
    }, { session: 'sess-multi-dirty', actor: 'agent' });
    const steps = (await getTask(id))!.metadata.required_steps as CompletionStep[];
    expect(steps.some(step => step.id === 'lifecycle:merge' && step.status === 'pending')).toBe(true);
    expect(steps.some(step => step.status === 'waived')).toBe(false);
    await expect(updateTask(id, { status: 'complete' }, { session: 'sess-multi-dirty', actor: 'agent' }))
      .rejects.toBeInstanceOf(TaskMergeRequiredError);
  });

  it('does not waive code steps when the worktree record cannot prove a clean tree', async () => {
    const project = 'private-completion-unproven-worktree';
    await installBaselineProjectSpec(project);

    const noBase = await createTask('No base commit', DOR, project, { specAssessmentCall: conform });
    await dataOnlyWorktree('sess-no-base');
    const noBaseRecord = readSessionWorktreeRecord('sess-no-base')!;
    writeSessionWorktreeRecord({
      sessionId: 'sess-no-base',
      path: noBaseRecord.path,
      branch: noBaseRecord.branch,
      repositoryRoot: noBaseRecord.repositoryRoot,
      createdAt: noBaseRecord.createdAt,
    });
    await updateTask(noBase, { status: 'verifying', evidence: 'No repository files changed.' },
      { session: 'sess-no-base', actor: 'agent' });
    expect((await getTask(noBase))!.metadata.required_steps.some(
      (step: CompletionStep) => step.id === 'lifecycle:merge' && step.status === 'pending')).toBe(true);

    const deleted = await createTask('Deleted worktree', DOR, project, { specAssessmentCall: conform });
    const deletedPath = await dataOnlyWorktree('sess-deleted');
    rmSync(deletedPath, { recursive: true, force: true });
    await updateTask(deleted, { status: 'verifying', evidence: 'No repository files changed.' },
      { session: 'sess-deleted', actor: 'agent' });
    expect((await getTask(deleted))!.metadata.required_steps.some(
      (step: CompletionStep) => step.id === 'lifecycle:merge' && step.status === 'pending')).toBe(true);

    const legacy = await createTask('Record without creation time', DOR, project, { specAssessmentCall: conform });
    await dataOnlyWorktree('sess-legacy-record');
    const legacyRecord = readSessionWorktreeRecord('sess-legacy-record')!;
    writeSessionWorktreeRecord({ ...legacyRecord, createdAt: 0 });
    await updateTask(legacy, { status: 'verifying', evidence: 'No repository files changed.' },
      { session: 'sess-legacy-record', actor: 'agent' });
    expect((await getTask(legacy))!.metadata.required_steps.some(
      (step: CompletionStep) => step.id === 'lifecycle:merge' && step.status === 'pending')).toBe(true);
  });

  it('waives code steps at done completion when the task was verified before the clean session worktree was consulted', async () => {
    const project = 'private-completion-data-only-done';
    await installBaselineProjectSpec(project);
    const id = await createTask('Correct stored batch data later', DOR, project, { specAssessmentCall: conform });
    await dataOnlyWorktree('sess-data-only-done');
    await updateTask(id, {
      status: 'verifying',
      evidence: 'The stored batch data was corrected; no repository files changed.',
    }, { actor: 'agent' });
    const before = await getTask(id);
    const pendingBefore = before!.metadata.required_steps as CompletionStep[];
    expect(pendingBefore.some(step => step.id === 'lifecycle:merge' && step.status === 'pending')).toBe(true);

    const done = await updateTask(id, { status: 'complete' }, { session: 'sess-data-only-done', actor: 'agent' });
    const steps = done.metadata.required_steps as CompletionStep[];
    expect(done.metadata.status).toBe('complete');
    expect(steps.find(step => step.id === 'verification')?.status).toBe('done');
    expect(steps.find(step => step.id === 'lifecycle:merge')?.status).toBe('waived');
    expect(steps.find(step => step.id === 'review')?.status).toBe('waived');
    expect(incompleteRequiredSteps(steps)).toEqual([]);
  });

  it('waives only code-change steps and preserves verification, outcome and recorded completions', () => {
    const steps: CompletionStep[] = [
      { id: 'verification', label: 'verified', required: true, status: 'pending' },
      { id: 'outcome', label: 'outcome', required: true, status: 'pending' },
      { id: 'lifecycle:merge', label: 'merge', required: true, status: 'pending', evidence: 'existing reason' },
      { id: 'review', label: 'review', required: true, status: 'done', evidence: 'reviewed' },
      { id: 'rule:build-and-test', label: 'tests', required: true, status: 'pending' },
    ];
    const waived = waiveCodeCompletionSteps(steps);
    expect(waived.find(step => step.id === 'verification')?.status).toBe('pending');
    expect(waived.find(step => step.id === 'outcome')?.status).toBe('pending');
    expect(waived.find(step => step.id === 'lifecycle:merge')).toMatchObject({
      status: 'waived',
      evidence: 'existing reason',
    });
    expect(waived.find(step => step.id === 'rule:build-and-test')).toMatchObject({
      status: 'waived',
      evidence: NO_TRACKED_CHANGE_EVIDENCE,
    });
    expect(waived.find(step => step.id === 'review')).toMatchObject({ status: 'done', evidence: 'reviewed' });
  });
});
