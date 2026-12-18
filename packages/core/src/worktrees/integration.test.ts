import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureSessionWorktree } from './git.js';
import {
  ghPullRequestService,
  integrateWorktree,
  matchesProtectedPath,
  type IntegrationCommandRunner,
  type PullRequestService,
} from './integration.js';
import { parseLifecyclePolicy } from '../specs/lifecycle.js';
import { DEFAULT_PROJECT_SPEC_CONTENT } from '../specs/default-project-spec.generated.js';

let root: string;
let repo: string;
let origin: string;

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
### YAPA-LIFECYCLE-1 — YAPA test code merge policy {authority=human-only}
\`\`\`yapa-lifecycle
{"human":["merge:spec","merge:release","merge:protected_paths"],"agent":["merge:code"],"protected_paths":["package.json","scripts/**"]}
\`\`\`
`);

class FakePullRequests implements PullRequestService {
  openCalls = 0;
  mergeCalls = 0;
  viewCalls = 0;
  failMerge = false;
  merged = false;
  mergeCommit?: string;
  private branch = '';
  private baseBranch = '';

  async open(input: { cwd: string; branch: string; baseBranch: string; title: string; body: string }) {
    this.openCalls += 1;
    this.branch = input.branch;
    this.baseBranch = input.baseBranch;
    return { url: 'https://example.test/pull/1', number: 1 };
  }

  async merge(input: { cwd: string; number?: number; url?: string; headCommit?: string }) {
    this.mergeCalls += 1;
    if (this.failMerge) throw new Error('merge rejected');
    // Simulate the GitHub merge by fast-forwarding the bare remote's main branch.
    execFileSync('git', ['push', 'origin', `${this.branch}:${this.baseBranch}`], { cwd: input.cwd, encoding: 'utf8' });
    this.merged = true;
    this.mergeCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: input.cwd, encoding: 'utf8' }).trim();
  }

  async view() {
    this.viewCalls += 1;
    return {
      merged: this.merged,
      ...(this.mergeCommit ? { mergeCommit: this.mergeCommit } : {}),
      state: this.merged ? 'MERGED' : 'OPEN',
    };
  }
}

const GATES = { specCheckConforms: true, testsPassed: true, reviewPassed: true };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-integration-'));
  init();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('session worktree integration', () => {
  it('matches protected-path globs used by the lifecycle policy', () => {
    expect(matchesProtectedPath('package.json', 'package.json')).toBe(true);
    expect(matchesProtectedPath('scripts/**', 'scripts/build-release.mjs')).toBe(true);
    expect(matchesProtectedPath('packages/*/package.json', 'packages/core/package.json')).toBe(true);
    expect(matchesProtectedPath('packages/*/package.json', 'packages/core/src/x.ts')).toBe(false);
    expect(matchesProtectedPath('packages/core/specs/**', 'packages/core/specs/default-project-spec.md')).toBe(true);
  });

  it('builds pull-request commands and parses gh output', async () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const run: IntegrationCommandRunner = async (command, args) => {
      calls.push({ command, args });
      if (args[0] === 'pr' && args[1] === 'create') {
        return { code: 0, stdout: 'https://github.com/example/repo/pull/42\n', stderr: '' };
      }
      if (args[0] === 'pr' && args[1] === 'view') {
        return {
          code: 0,
          stdout: JSON.stringify({ state: 'MERGED', mergeCommit: { oid: 'abc123' }, url: 'https://github.com/example/repo/pull/42', headRefOid: 'def456' }),
          stderr: '',
        };
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    const service = ghPullRequestService(run);
    expect(await service.open({ cwd: repo, branch: 'b', baseBranch: 'main', title: 't', body: 'b' }))
      .toEqual({ url: 'https://github.com/example/repo/pull/42', number: 42 });
    await service.merge({ cwd: repo, number: 42, headCommit: 'def456' });
    expect(calls[1].args).toEqual(['pr', 'merge', '42', '--merge', '--match-head-commit', 'def456']);
    expect(await service.view({ cwd: repo, number: 42 })).toMatchObject({
      merged: true, mergeCommit: 'abc123', url: 'https://github.com/example/repo/pull/42', headRefOid: 'def456',
    });
  });

  it('merges gate-passing code under the yapa agent-merge policy', async () => {
    const worktree = await ensureSessionWorktree({ folder: repo, sessionId: 'integration-code' });
    writeFileSync(join(worktree!.path, 'feature.txt'), 'code\n');
    const pr = new FakePullRequests();
    const result = await integrateWorktree({
      collection: 'project-test',
      taskId: 't-code',
      taskTitle: 'Add a feature',
      worktreePath: worktree!.path,
      branch: worktree!.branch,
      repositoryRoot: repo,
      baseBranch: 'main',
      policy: YAPA_POLICY,
      pullRequests: pr,
      gates: GATES,
    });
    expect(result.status).toBe('merged');
    if (result.status !== 'merged') throw new Error('expected merged');
    expect(result.commit).toBe(git(['rev-parse', 'HEAD'], worktree!.path));
    expect(result.mergeCommit).toBe(result.commit);
    expect(pr.openCalls).toBe(1);
    expect(pr.mergeCalls).toBe(1);
    expect(pr.viewCalls).toBe(1);
    expect(git(['rev-parse', 'main'], origin)).toBe(result.mergeCommit);
  });

  it('keeps the baseline default: a human must merge code', async () => {
    const worktree = await ensureSessionWorktree({ folder: repo, sessionId: 'integration-human' });
    writeFileSync(join(worktree!.path, 'feature.txt'), 'code\n');
    const pr = new FakePullRequests();
    const before = git(['rev-parse', 'main'], origin);
    const result = await integrateWorktree({
      collection: 'project-test',
      taskId: 't-human',
      taskTitle: 'Human merge',
      worktreePath: worktree!.path,
      branch: worktree!.branch,
      repositoryRoot: repo,
      baseBranch: 'main',
      policy: parseLifecyclePolicy(DEFAULT_PROJECT_SPEC_CONTENT),
      pullRequests: pr,
      gates: GATES,
    });
    expect(result.status).toBe('needs-human');
    expect(pr.openCalls).toBe(1);
    expect(pr.mergeCalls).toBe(0);
    expect(git(['rev-parse', 'main'], origin)).toBe(before);
  });

  it('keeps protected paths human even under the yapa policy', async () => {
    const worktree = await ensureSessionWorktree({ folder: repo, sessionId: 'integration-protected' });
    writeFileSync(join(worktree!.path, 'package.json'), '{"changed":true}\n');
    const pr = new FakePullRequests();
    const result = await integrateWorktree({
      collection: 'project-test',
      taskId: 't-protected',
      taskTitle: 'Change package.json',
      worktreePath: worktree!.path,
      branch: worktree!.branch,
      repositoryRoot: repo,
      baseBranch: 'main',
      policy: YAPA_POLICY,
      pullRequests: pr,
      gates: GATES,
    });
    expect(result.status).toBe('needs-human');
    if (result.status !== 'needs-human') throw new Error('expected needs-human');
    expect(result.categories).toContain('protected_paths');
    expect(result.reason).toContain('protected_paths');
    expect(pr.mergeCalls).toBe(0);
  });

  it('keeps spec and release changes human even under the yapa policy', async () => {
    for (const category of ['spec', 'release'] as const) {
      const worktree = await ensureSessionWorktree({ folder: repo, sessionId: `integration-${category}` });
      writeFileSync(join(worktree!.path, `${category}.txt`), 'change\n');
      const pr = new FakePullRequests();
      const result = await integrateWorktree({
        collection: 'project-test',
        taskId: `t-${category}`,
        taskTitle: `Change ${category}`,
        worktreePath: worktree!.path,
        branch: worktree!.branch,
        repositoryRoot: repo,
        baseBranch: 'main',
        policy: YAPA_POLICY,
        pullRequests: pr,
        gates: { ...GATES, categories: [category] },
      });
      expect(result.status).toBe('needs-human');
      expect(pr.mergeCalls).toBe(0);
    }
  });

  it('blocks on failed gates without merging', async () => {
    const worktree = await ensureSessionWorktree({ folder: repo, sessionId: 'integration-gates' });
    writeFileSync(join(worktree!.path, 'feature.txt'), 'code\n');
    const pr = new FakePullRequests();
    const result = await integrateWorktree({
      collection: 'project-test',
      taskId: 't-gates',
      taskTitle: 'Failing test',
      worktreePath: worktree!.path,
      branch: worktree!.branch,
      repositoryRoot: repo,
      baseBranch: 'main',
      policy: YAPA_POLICY,
      pullRequests: pr,
      gates: { ...GATES, testsPassed: false },
    });
    expect(result).toMatchObject({ status: 'blocked', stage: 'gates' });
    if (result.status !== 'blocked') throw new Error('expected blocked');
    expect(result.reason).toContain('required tests');
    expect(pr.openCalls).toBe(1);
    expect(pr.mergeCalls).toBe(0);
  });

  it('reports a merge failure and leaves the branch and remote main untouched', async () => {
    const worktree = await ensureSessionWorktree({ folder: repo, sessionId: 'integration-fail' });
    writeFileSync(join(worktree!.path, 'feature.txt'), 'code\n');
    const pr = new FakePullRequests();
    pr.failMerge = true;
    const before = git(['rev-parse', 'main'], origin);
    const result = await integrateWorktree({
      collection: 'project-test',
      taskId: 't-fail',
      taskTitle: 'Merge conflict',
      worktreePath: worktree!.path,
      branch: worktree!.branch,
      repositoryRoot: repo,
      baseBranch: 'main',
      policy: YAPA_POLICY,
      pullRequests: pr,
      gates: GATES,
    });
    expect(result).toMatchObject({ status: 'blocked', stage: 'merge' });
    expect(pr.mergeCalls).toBe(1);
    expect(git(['rev-parse', 'main'], origin)).toBe(before);
    expect(git(['rev-parse', '--verify', `refs/heads/${worktree!.branch}`])).toBeTruthy();
  });

  it('is a no-op for a clean worktree with no commits ahead', async () => {
    const worktree = await ensureSessionWorktree({ folder: repo, sessionId: 'integration-clean' });
    const pr = new FakePullRequests();
    const result = await integrateWorktree({
      collection: 'project-test',
      taskId: 't-clean',
      taskTitle: 'Nothing changed',
      worktreePath: worktree!.path,
      branch: worktree!.branch,
      repositoryRoot: repo,
      baseBranch: 'main',
      policy: YAPA_POLICY,
      pullRequests: pr,
      gates: GATES,
    });
    expect(result).toEqual({ status: 'no-changes' });
    expect(pr.openCalls).toBe(0);
    expect(pr.mergeCalls).toBe(0);
  });
});
