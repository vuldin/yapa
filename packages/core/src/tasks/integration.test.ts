import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, resetStore, setStore } from '../store/index.js';
import { createTask } from './create.js';
import { completeTask, getTask, updateTask } from './update.js';
import { addDependency } from './dependencies.js';
import { TaskMergeRequiredError } from './status.js';
import { runTaskIntegration } from './integration.js';
import { runTaskAction } from './actions.js';
import { ensureSessionWorktree } from '../worktrees/git.js';
import { writeSessionWorktreeRecord } from '../worktrees/registry.js';
import { DEFAULT_PROJECT_SPEC_CONTENT } from '../specs/default-project-spec.generated.js';
import { parseLifecyclePolicy } from '../specs/lifecycle.js';
import { installBaselineProjectSpec, publishProjectSpecRevision, recordHumanSpecApproval } from '../specs/store.js';
import type { PullRequestService, PullRequestState } from '../worktrees/integration.js';

let root: string;
let repo: string;
let origin: string;
const C = 'project-task-integration';

function git(args: string[], cwd = repo): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function init(): void {
  repo = join(root, 'repo');
  origin = join(root, 'origin.git');
  mkdirSync(repo, { recursive: true });
  git(['init', '-q', '-b', 'main'], repo);
  git(['config', 'user.email', 'test@example.com'], repo);
  git(['config', 'user.name', 'Test'], repo);
  writeFileSync(join(repo, 'README.md'), 'hello\n');
  git(['add', 'README.md'], repo);
  git(['commit', '-q', '-m', 'initial'], repo);
  git(['init', '--bare', '-q', origin], repo);
  git(['remote', 'add', 'origin', origin], repo);
  git(['push', '-q', '-u', 'origin', 'main'], repo);
}

const YAPA_POLICY = parseLifecyclePolicy(`${DEFAULT_PROJECT_SPEC_CONTENT}
### YAPA-LIFECYCLE-1 — Test code merge policy {authority=human-only}
\`\`\`yapa-lifecycle
{"agent":["merge:code"],"protected_paths":["package.json"]}
\`\`\`
`);

class FakePr implements PullRequestService {
  mergeCalls = 0;
  private branch = '';
  private base = '';
  async open(input: { cwd: string; branch: string; baseBranch: string }) {
    this.branch = input.branch;
    this.base = input.baseBranch;
    return { url: 'https://example.test/pull/5', number: 5 };
  }
  async merge(input: { cwd: string }) {
    this.mergeCalls += 1;
    execFileSync('git', ['push', 'origin', `${this.branch}:${this.base}`], { cwd: input.cwd, encoding: 'utf8' });
  }
  async view() {
    return { merged: true, mergeCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim(), state: 'MERGED' };
  }
}

const DOR = { status: 'pending' as const, value: 'v', acceptance: 'a', size_hint: '<= 1 day' };
const RECORDED_PR_URL = 'https://example.test/pull/9';

class RecordedPr implements PullRequestService {
  openCalls = 0;
  mergeCalls = 0;
  viewCalls = 0;
  constructor(private readonly state: PullRequestState) {}
  async open() {
    this.openCalls += 1;
    return { url: RECORDED_PR_URL, number: 9 };
  }
  async merge() {
    this.mergeCalls += 1;
  }
  async view() {
    this.viewCalls += 1;
    return this.state;
  }
}

async function recordedPersonMergeTask(sessionId: string) {
  const id = await createTask('Person-merged change', DOR, C);
  const worktree = await ensureSessionWorktree({ folder: repo, sessionId });
  if (!worktree) throw new Error('expected a session worktree');
  writeFileSync(join(worktree.path, 'code.txt'), 'change\n');
  git(['add', 'code.txt'], worktree.path);
  git(['commit', '-q', '-m', 'change'], worktree.path);
  const head = git(['rev-parse', 'HEAD'], worktree.path);
  await updateTask(id, { status: 'in_progress' }, { session: sessionId, actor: 'agent' });
  writeSessionWorktreeRecord({
    sessionId, path: worktree.path, branch: worktree.branch, repositoryRoot: repo, createdAt: 1,
  });
  await updateTask(id, {
    paused: true,
    blockedNextActor: 'human',
    tags: ['needs-human'],
    blockedReason: 'the project lifecycle requires a human merge',
    integration: {
      status: 'needs-human',
      branch: worktree.branch,
      worktree: worktree.path,
      commit: head,
      pullRequest: RECORDED_PR_URL,
      reason: 'the project lifecycle requires a human merge',
      updatedAt: 1,
    },
  }, { session: sessionId, actor: 'agent' });
  return { id, worktree, head };
}

function personMergeToBase(branch: string): string {
  git(['merge', '--no-ff', '-q', '-m', 'Person merged the pull request', branch], repo);
  const mergeCommit = git(['rev-parse', 'HEAD'], repo);
  git(['push', '-q', 'origin', 'main'], repo);
  return mergeCommit;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-task-integration-'));
  init();
  setStore(createLocalStore(join(root, 'store')));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_LOCAL_STORE_PATH: join(root, 'store'),
    YAPA_TASK_VERIFICATION_STRICT: 'false',
  }));
});

afterEach(() => {
  resetStore();
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

describe('merge-gated task lifecycle', () => {
  it('refuses completion of a task whose integration is not merged, then admits it after merge evidence', async () => {
    const id = await createTask('Unmerged task', DOR, C);
    await updateTask(id, { status: 'verifying', evidence: 'tests pass', integration: { status: 'needs-human', reason: 'human merge required' } }, { session: 'sess', actor: 'agent' });
    await expect(completeTask(id, undefined, { session: 'sess', actor: 'agent' })).rejects.toBeInstanceOf(TaskMergeRequiredError);
    expect((await getTask(id))?.metadata.status).not.toBe('complete');
    await updateTask(id, { integration: { status: 'merged', branch: 'test-branch', mergeCommit: 'abc', commit: 'def' } }, { session: 'sess', actor: 'agent' });
    const done = await completeTask(id, undefined, { session: 'sess', actor: 'agent' });
    expect(done.metadata).toMatchObject({ status: 'complete', resolution: 'done', integration: { status: 'merged', mergeCommit: 'abc' } });
  });

  it('records verified merge evidence and permits completion after the agent merge policy passes', async () => {
    const id = await createTask('Merged task', DOR, C);
    const worktree = await ensureSessionWorktree({ folder: repo, sessionId: 'sess-merged' });
    writeFileSync(join(worktree!.path, 'code.txt'), 'change\n');
    writeSessionWorktreeRecord({ sessionId: 'sess-merged', path: worktree!.path, branch: worktree!.branch, repositoryRoot: repo, createdAt: 1 });
    const pr = new FakePr();
    const result = await runTaskIntegration({
      taskId: id,
      sessionId: 'sess-merged',
      baseBranch: 'main',
      policy: YAPA_POLICY,
      pullRequests: pr,
    });
    expect(result.outcome.status).toBe('merged');
    const task = await getTask(id);
    expect(task?.metadata.integration).toMatchObject({
      status: 'merged', branch: worktree!.branch, worktree: worktree!.path, pullRequest: 'https://example.test/pull/5',
    });
    if (result.outcome.status !== 'merged') throw new Error('expected merged');
    expect(task?.metadata.integration.mergeCommit).toBe(result.outcome.mergeCommit);
    await updateTask(id, { status: 'verifying', evidence: 'tests pass' }, { session: 'sess-merged', actor: 'agent' });
    await expect(completeTask(id, undefined, { session: 'sess-merged', actor: 'agent' })).resolves.toMatchObject({
      metadata: { status: 'complete' },
    });
  });

  it('creates a needs-human restart/verification child under the parent after a verified merge', async () => {
    const parentId = await createTask('Restart handoff parent', {
      status: 'pending', program: true, value: 'v', acceptance: 'a', size_hint: 'small',
    }, C);
    const id = await createTask('Merged child task', DOR, C);
    await addDependency(parentId, id);
    const worktree = await ensureSessionWorktree({ folder: repo, sessionId: 'sess-restart-child' });
    writeFileSync(join(worktree!.path, 'code.txt'), 'change\n');
    const result = await runTaskIntegration({
      taskId: id,
      sessionId: 'sess-restart-child',
      baseBranch: 'main',
      policy: YAPA_POLICY,
      pullRequests: new FakePr(),
      worktree: { path: worktree!.path, branch: worktree!.branch, repositoryRoot: repo },
    });
    expect(result.outcome.status).toBe('merged');
    expect(result.restart).toMatchObject({ created: true, parentIds: [parentId] });
    const parent = await getTask(parentId);
    expect(parent?.metadata.depends_on).toEqual(expect.arrayContaining([id, result.restart?.childId]));

    await updateTask(id, { status: 'verifying', evidence: 'merged' }, { session: 'sess-restart-child', actor: 'agent' });
    await completeTask(id, undefined, { session: 'sess-restart-child', actor: 'agent' });
    expect((await getTask(parentId))?.metadata.status).not.toBe('complete');
  });

  it('evaluates the active project rules and stores their results on the task', async () => {
    const project = 'project-task-integration-rules';
    const installed = await installBaselineProjectSpec(project);
    const content = `${installed.revision.content}

\`\`\`yapa-rules
{"rules":[{"id":"no-blocked-file","kind":"paths","mode":"block","forbid":["blocked.txt"]},{"id":"always-pass","kind":"command","mode":"block","command":"node","args":["-e","true"]}]}
\`\`\`
`;
    const approval = await recordHumanSpecApproval({
      project,
      content,
      parentRevisionId: installed.revision.id,
      evidence: 'rules integration test',
      approvedBy: 'tester',
      channel: 'integration-test-human',
    });
    const revision = await publishProjectSpecRevision({
      project,
      parentRevisionId: installed.revision.id,
      content,
      origin: 'human-approved',
      authorityBasis: `human approval ${approval.id}`,
      evidence: 'rules integration test',
      approvalId: approval.id,
    });
    const specCheck = {
      revision: revision.id,
      outcome: 'conforms',
      clauses: ['SCOPE-2'],
      rationale: 'The task is tests for a permitted change.',
      assessor: 'agent:test',
      assessed_at: 1_800_000_000,
    };
    const id = await createTask('Rule-gated task', { ...DOR, spec_check: specCheck }, project);
    const worktree = await ensureSessionWorktree({ folder: repo, sessionId: 'sess-rules' });
    writeFileSync(join(worktree!.path, 'blocked.txt'), 'change\n');
    const result = await runTaskIntegration({
      taskId: id,
      sessionId: 'sess-rules',
      baseBranch: 'main',
      policy: YAPA_POLICY,
      pullRequests: new FakePr(),
      worktree: { path: worktree!.path, branch: worktree!.branch, repositoryRoot: repo },
    });
    expect(result.outcome).toMatchObject({ status: 'blocked', stage: 'gates' });
    if (result.outcome.status === 'blocked') {
      expect(result.outcome.reason).toContain('project rule "no-blocked-file" failed');
    }
    expect((await getTask(id))?.metadata.integration).toMatchObject({
      status: 'blocked',
      ruleResults: expect.arrayContaining([
        expect.objectContaining({ id: 'no-blocked-file', kind: 'paths', mode: 'block', passed: false }),
        expect.objectContaining({ id: 'always-pass', kind: 'command', mode: 'block', passed: true }),
      ]),
    });
  });

  it('blocks a human-required merge and tags the task needs-human instead of completing it', async () => {
    const id = await createTask('Human merge task', DOR, C);
    const worktree = await ensureSessionWorktree({ folder: repo, sessionId: 'sess-human' });
    writeFileSync(join(worktree!.path, 'code.txt'), 'change\n');
    const result = await runTaskIntegration({
      taskId: id,
      sessionId: 'sess-human',
      baseBranch: 'main',
      policy: parseLifecyclePolicy(DEFAULT_PROJECT_SPEC_CONTENT),
      pullRequests: new FakePr(),
      worktree: { path: worktree!.path, branch: worktree!.branch, repositoryRoot: repo },
    });
    expect(result.outcome.status).toBe('needs-human');
    const task = await getTask(id);
    expect(task?.metadata).toMatchObject({ status: 'pending', paused: true, integration: { status: 'needs-human' } });
    expect(task?.metadata.tags).toContain('needs-human');
    await expect(completeTask(id, undefined, { session: 'sess-human', actor: 'agent' })).rejects.toBeInstanceOf(TaskMergeRequiredError);
  });

  it('refuses a spec-governed merge without a YAPA-executed verification command', async () => {
    const project = 'project-task-integration-no-command';
    const installed = await installBaselineProjectSpec(project);
    const specCheck = {
      revision: installed.revision.id,
      outcome: 'conforms',
      clauses: ['SCOPE-2'],
      rationale: 'The task is a permitted change.',
      assessor: 'agent:test',
      assessed_at: 1_800_000_000,
    };
    const id = await createTask('No verification command task', { ...DOR, spec_check: specCheck }, project);
    const worktree = await ensureSessionWorktree({ folder: repo, sessionId: 'sess-no-command' });
    writeFileSync(join(worktree!.path, 'code.txt'), 'change\n');
    const pr = new FakePr();
    const result = await runTaskIntegration({
      taskId: id,
      sessionId: 'sess-no-command',
      baseBranch: 'main',
      policy: YAPA_POLICY,
      pullRequests: pr,
      worktree: { path: worktree!.path, branch: worktree!.branch, repositoryRoot: repo },
    });
    expect(result.outcome).toMatchObject({ status: 'blocked', stage: 'gates' });
    expect(pr.mergeCalls).toBe(0);
    if (result.outcome.status === 'blocked') {
      expect(result.outcome.reason).toContain('no applicable YAPA-executed block-mode verification command rule');
    }
    const task = await getTask(id);
    expect(task?.metadata).toMatchObject({ status: 'pending', paused: true, integration: { status: 'blocked' } });
    expect(task?.metadata.tags).toContain('needs-human');
  });

  it('blocks completion when a session worktree has unintegrated changes without integration metadata', async () => {
    const id = await createTask('Unintegrated worktree task', DOR, C);
    const worktree = await ensureSessionWorktree({ folder: repo, sessionId: 'sess-unintegrated' });
    const baseCommit = git(['rev-parse', 'HEAD'], worktree!.path);
    writeFileSync(join(worktree!.path, 'code.txt'), 'change\n');
    writeSessionWorktreeRecord({
      sessionId: 'sess-unintegrated', path: worktree!.path, branch: worktree!.branch, repositoryRoot: repo, baseCommit, createdAt: 1,
    });
    await updateTask(id, { status: 'verifying', evidence: 'tests pass' }, { session: 'sess-unintegrated', actor: 'agent' });
    await expect(completeTask(id, undefined, { session: 'sess-unintegrated', actor: 'agent' })).rejects.toBeInstanceOf(TaskMergeRequiredError);
    expect((await getTask(id))?.metadata.status).not.toBe('complete');
  });

  it('refuses a self-asserted merged integration without merge evidence', async () => {
    const id = await createTask('Forged merge evidence', DOR, C);
    await updateTask(id, { status: 'verifying', evidence: 'tests pass' }, { session: 'sess', actor: 'agent' });
    await expect(updateTask(id, { integration: { status: 'merged' as any } }, { session: 'sess', actor: 'agent' }))
      .rejects.toThrow(/merge evidence|branch and mergeCommit/);
  });
});

describe('recorded person-performed merges', () => {
  it('records a merged stored pull request and clears the needs-human gate', async () => {
    const sessionId = 'sess-recorded-merged';
    const { id, worktree, head } = await recordedPersonMergeTask(sessionId);
    const mergeCommit = personMergeToBase(worktree.branch);
    const pr = new RecordedPr({
      merged: true, mergeCommit, state: 'MERGED', url: RECORDED_PR_URL, headRefOid: head, baseRefName: 'main',
    });
    const result = await runTaskIntegration({
      taskId: id,
      sessionId,
      pullRequests: pr,
      worktree: { path: worktree.path, branch: worktree.branch, repositoryRoot: repo },
    });
    expect(result.outcome).toMatchObject({ status: 'merged', mergeCommit });
    expect(result.personMerged).toBe(true);
    const task = await getTask(id);
    expect(task?.metadata.integration).toMatchObject({
      status: 'merged', mergeCommit, commit: head, pullRequest: RECORDED_PR_URL, branch: worktree.branch,
    });
    expect(task?.metadata.paused).toBeUndefined();
    expect(task?.metadata.tags).not.toContain('needs-human');
    expect(result.restart?.created).toBe(true);
    expect(pr.openCalls).toBe(0);
    expect(pr.mergeCalls).toBe(0);
    await updateTask(id, { status: 'verifying', evidence: 'merged by a person' }, { session: sessionId, actor: 'agent' });
    await expect(completeTask(id, undefined, { session: sessionId, actor: 'agent' })).resolves.toMatchObject({
      metadata: { status: 'complete' },
    });
  });

  it('finishes a person-merged stored pull request without opening another PR', async () => {
    const sessionId = 'sess-recorded-finish';
    const { id, worktree, head } = await recordedPersonMergeTask(sessionId);
    const mergeCommit = personMergeToBase(worktree.branch);
    const bin = join(root, 'fake-bin');
    mkdirSync(bin, { recursive: true });
    const calls = join(root, 'gh-calls.log');
    const state = {
      state: 'MERGED', mergeCommit: { oid: mergeCommit }, url: RECORDED_PR_URL, headRefOid: head, baseRefName: 'main',
    };
    const gh = join(bin, 'gh');
    writeFileSync(gh, `#!/bin/sh\necho "$@" >> "${calls}"\nif [ "$1" = "pr" ] && [ "$2" = "view" ]; then\n  printf '%s\\n' '${JSON.stringify(state)}'\n  exit 0\nfi\nexit 1\n`);
    chmodSync(gh, 0o755);
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath ?? ''}`;
    try {
      const result = await runTaskAction({ collection: C, action: 'finish', taskId: id, sessionId, inputs: {} });
      expect(result).toMatchObject({ action: 'finish', status: 'done', task_id: id });
      expect(result.summary).toContain('person-performed merge');
    } finally {
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
    }
    const task = await getTask(id);
    expect(task?.metadata.status).toBe('complete');
    expect(task?.metadata.integration).toMatchObject({ status: 'merged', mergeCommit, commit: head });
    expect(String(task?.metadata.evidence)).toContain('person-performed merge');
    const log = readFileSync(calls, 'utf8');
    expect(log).toContain('pr view');
    expect(log).not.toContain('pr create');
    expect(log).not.toContain('pr merge');
  });

  it('leaves an open recorded pull request in needs-human without opening a duplicate', async () => {
    const sessionId = 'sess-recorded-open';
    const { id, worktree, head } = await recordedPersonMergeTask(sessionId);
    const pr = new RecordedPr({
      merged: false, state: 'OPEN', url: RECORDED_PR_URL, headRefOid: head, baseRefName: 'main',
    });
    const result = await runTaskIntegration({
      taskId: id,
      sessionId,
      pullRequests: pr,
      worktree: { path: worktree.path, branch: worktree.branch, repositoryRoot: repo },
    });
    expect(result.outcome).toMatchObject({ status: 'needs-human' });
    if (result.outcome.status === 'needs-human') expect(result.outcome.reason).toContain('not merged yet');
    expect(pr.openCalls).toBe(0);
    expect(pr.mergeCalls).toBe(0);
    const task = await getTask(id);
    expect(task?.metadata.integration).toMatchObject({ status: 'needs-human', pullRequest: RECORDED_PR_URL });
    expect(task?.metadata.paused).toBe(true);
    expect(task?.metadata.tags).toContain('needs-human');
  });
});
