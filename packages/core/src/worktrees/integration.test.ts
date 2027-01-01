import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureSessionWorktree } from './git.js';
import {
  defaultIntegrationCommandRunner,
  ghPullRequestService,
  integrateWorktree,
  matchesProtectedPath,
  reconcileRecordedPullRequestMerge,
  type IntegrationCommandRunner,
  type PullRequestService,
} from './integration.js';
import { parseLifecyclePolicy } from '../specs/lifecycle.js';
import { parseProjectRules } from '../specs/rules.js';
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

const LOCAL_MAIN_POLICY = parseLifecyclePolicy(`${DEFAULT_PROJECT_SPEC_CONTENT}
### YAPA-LIFECYCLE-1 — YAPA test local-main policy {authority=human-only}
\`\`\`yapa-lifecycle
{"human":["merge:spec","merge:release","merge:protected_paths"],"agent":["merge:code"],"pre_push_local_branch":"main"}
\`\`\`
`);

const rulesWith = (rules: unknown[]) => parseProjectRules(`# spec

\`\`\`yapa-rules
${JSON.stringify({ rules })}
\`\`\`
`);

class FakePullRequests implements PullRequestService {
  openCalls = 0;
  mergeCalls = 0;
  viewCalls = 0;
  failMerge = false;
  merged = false;
  mergeCommit?: string;
  headRefOid?: string;
  baseRefName?: string;
  url = 'https://example.test/pull/1';
  private branch = '';
  private baseBranch = '';

  async open(input: { cwd: string; branch: string; baseBranch: string; title: string; body: string }) {
    this.openCalls += 1;
    this.branch = input.branch;
    this.baseBranch = input.baseBranch;
    return { url: this.url, number: 1 };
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
      url: this.url,
      ...(this.headRefOid ? { headRefOid: this.headRefOid } : {}),
      ...(this.baseRefName ? { baseRefName: this.baseRefName } : {}),
    };
  }
}

const GATES = { specCheckConforms: true };

async function committedWorktree(sessionId: string) {
  const worktree = await ensureSessionWorktree({ folder: repo, sessionId });
  if (!worktree) throw new Error('expected a session worktree');
  writeFileSync(join(worktree.path, 'feature.txt'), 'code\n');
  git(['add', 'feature.txt'], worktree.path);
  git(['commit', '-q', '-m', 'feature'], worktree.path);
  return { ...worktree, head: git(['rev-parse', 'HEAD'], worktree.path) };
}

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
          stdout: JSON.stringify({
            state: 'MERGED', mergeCommit: { oid: 'abc123' }, url: 'https://github.com/example/repo/pull/42',
            headRefOid: 'def456', baseRefName: 'main',
          }),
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
      baseRefName: 'main',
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
      gates: { ...GATES, specCheckConforms: false },
    });
    expect(result).toMatchObject({ status: 'blocked', stage: 'gates' });
    if (result.status !== 'blocked') throw new Error('expected blocked');
    expect(result.reason).toContain('spec check');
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

  it('enforces path rules with block, pass and warn results', async () => {
    const worktree = await ensureSessionWorktree({ folder: repo, sessionId: 'integration-rule-path' });
    writeFileSync(join(worktree!.path, 'CHANGELOG.md'), 'change\n');
    const pr = new FakePullRequests();
    const result = await integrateWorktree({
      collection: 'project-test',
      taskId: 't-rule-path',
      taskTitle: 'Change log',
      worktreePath: worktree!.path,
      branch: worktree!.branch,
      repositoryRoot: repo,
      baseBranch: 'main',
      policy: YAPA_POLICY,
      rules: rulesWith([
        { id: 'no-changelog', kind: 'paths', mode: 'block', forbid: ['CHANGELOG.md'] },
        { id: 'changelog-required', kind: 'paths', mode: 'block', require: ['CHANGELOG.md'] },
        { id: 'warn-changelog', kind: 'paths', mode: 'warn', forbid: ['CHANGELOG.md'] },
      ]),
      pullRequests: pr,
      gates: GATES,
    });
    expect(result).toMatchObject({ status: 'blocked', stage: 'gates' });
    if (result.status !== 'blocked') throw new Error('expected blocked');
    expect(result.reason).toContain('project rule "no-changelog" failed');
    expect(result.ruleResults).toEqual([
      expect.objectContaining({ id: 'no-changelog', kind: 'paths', mode: 'block', passed: false }),
      expect.objectContaining({ id: 'changelog-required', kind: 'paths', mode: 'block', passed: true }),
      expect.objectContaining({ id: 'warn-changelog', kind: 'paths', mode: 'warn', passed: false }),
    ]);
    expect(pr.mergeCalls).toBe(0);
  });

  it('runs command rules in the worktree with their timeout and captures output', async () => {
    const worktree = await ensureSessionWorktree({ folder: repo, sessionId: 'integration-rule-command' });
    writeFileSync(join(worktree!.path, 'code.txt'), 'change\n');
    const calls: Array<{ command: string; args: string[]; timeoutMs?: number }> = [];
    const run: IntegrationCommandRunner = async (command, args, cwd, options) => {
      if (command === 'check-pass') {
        calls.push({ command, args, ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}) });
        return { code: 0, stdout: 'ok\n', stderr: '' };
      }
      if (command === 'check-fail') {
        calls.push({ command, args, ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}) });
        return { code: 2, stdout: 'bad\n', stderr: 'boom\n' };
      }
      return defaultIntegrationCommandRunner(command, args, cwd, options);
    };
    const result = await integrateWorktree({
      collection: 'project-test',
      taskId: 't-rule-command',
      taskTitle: 'Run checks',
      worktreePath: worktree!.path,
      branch: worktree!.branch,
      repositoryRoot: repo,
      baseBranch: 'main',
      policy: YAPA_POLICY,
      rules: rulesWith([
        { id: 'cmd-pass', kind: 'command', mode: 'block', command: 'check-pass', args: ['--x'] },
        { id: 'cmd-fail', kind: 'command', mode: 'block', command: 'check-fail', timeoutMs: 1234 },
        { id: 'cmd-warn', kind: 'command', mode: 'warn', command: 'check-fail' },
      ]),
      pullRequests: new FakePullRequests(),
      run,
      gates: GATES,
    });
    expect(calls).toContainEqual({ command: 'check-pass', args: ['--x'], timeoutMs: 600000 });
    expect(calls).toContainEqual({ command: 'check-fail', args: [], timeoutMs: 1234 });
    expect(result).toMatchObject({ status: 'blocked', stage: 'gates' });
    if (result.status !== 'blocked') throw new Error('expected blocked');
    expect(result.reason).toContain('project rule "cmd-fail" failed');
    expect(result.reason).not.toContain('cmd-warn');
    expect(result.ruleResults).toEqual([
      expect.objectContaining({ id: 'cmd-pass', kind: 'command', mode: 'block', passed: true, output: 'ok' }),
      expect.objectContaining({ id: 'cmd-fail', kind: 'command', mode: 'block', passed: false, output: 'bad\nboom' }),
      expect.objectContaining({ id: 'cmd-warn', kind: 'command', mode: 'warn', passed: false }),
    ]);
  });

  it('runs post_merge commands only after the merged commit is verified and never blocks on them', async () => {
    const worktree = await ensureSessionWorktree({ folder: repo, sessionId: 'integration-rule-post-merge' });
    writeFileSync(join(worktree!.path, 'code.txt'), 'change\n');
    const pr = new FakePullRequests();
    const calls: string[] = [];
    let ancestorChecked = false;
    let postMergeSawVerifiedMerge = false;
    const run: IntegrationCommandRunner = async (command, args, cwd, options) => {
      if (command === 'check-pre') {
        calls.push('pre');
        return { code: 0, stdout: 'pre ok\n', stderr: '' };
      }
      if (command === 'check-post') {
        calls.push('post');
        postMergeSawVerifiedMerge = ancestorChecked;
        return { code: 0, stdout: 'post ok\n', stderr: '' };
      }
      if (command === 'check-post-fail') {
        calls.push('post-fail');
        return { code: 3, stdout: 'post failed\n', stderr: 'details\n' };
      }
      if (command === 'check-post-throw') {
        calls.push('post-throw');
        throw new Error('runner exploded');
      }
      const result = await defaultIntegrationCommandRunner(command, args, cwd, options);
      if (command === 'git' && args[0] === 'merge-base' && args[1] === '--is-ancestor') ancestorChecked = true;
      return result;
    };
    const result = await integrateWorktree({
      collection: 'project-test',
      taskId: 't-rule-post-merge',
      taskTitle: 'Post-merge checks',
      worktreePath: worktree!.path,
      branch: worktree!.branch,
      repositoryRoot: repo,
      baseBranch: 'main',
      policy: YAPA_POLICY,
      rules: rulesWith([
        { id: 'pre', kind: 'command', mode: 'block', command: 'check-pre' },
        { id: 'post', kind: 'command', mode: 'warn', trigger: 'post_merge', command: 'check-post' },
        { id: 'post-throw', kind: 'command', mode: 'warn', trigger: 'post_merge', command: 'check-post-throw' },
        { id: 'post-fail', kind: 'command', mode: 'warn', trigger: 'post_merge', command: 'check-post-fail' },
      ]),
      pullRequests: pr,
      run,
      gates: GATES,
    });
    expect(calls).toEqual(['pre', 'post', 'post-throw', 'post-fail']);
    expect(postMergeSawVerifiedMerge).toBe(true);
    expect(result.status).toBe('merged');
    if (result.status !== 'merged') throw new Error('expected merged');
    expect(result.ruleResults).toEqual([
      expect.objectContaining({ id: 'pre', kind: 'command', mode: 'block', trigger: 'integration', passed: true }),
      expect.objectContaining({ id: 'post', kind: 'command', mode: 'warn', trigger: 'post_merge', passed: true, output: 'post ok' }),
      expect.objectContaining({ id: 'post-throw', kind: 'command', mode: 'warn', trigger: 'post_merge', passed: false, output: 'runner exploded' }),
      expect.objectContaining({ id: 'post-fail', kind: 'command', mode: 'warn', trigger: 'post_merge', passed: false, output: 'post failed\ndetails' }),
    ]);
    expect(pr.mergeCalls).toBe(1);
  });

  it('does not run post_merge commands when a pre-merge gate blocks the merge', async () => {
    const worktree = await ensureSessionWorktree({ folder: repo, sessionId: 'integration-rule-post-merge-blocked' });
    writeFileSync(join(worktree!.path, 'CHANGELOG.md'), 'change\n');
    let postMergeRuns = 0;
    const result = await integrateWorktree({
      collection: 'project-test',
      taskId: 't-rule-post-merge-blocked',
      taskTitle: 'Blocked post-merge checks',
      worktreePath: worktree!.path,
      branch: worktree!.branch,
      repositoryRoot: repo,
      baseBranch: 'main',
      policy: YAPA_POLICY,
      rules: rulesWith([
        { id: 'blocked', kind: 'paths', mode: 'block', forbid: ['CHANGELOG.md'] },
        { id: 'post', kind: 'command', mode: 'warn', trigger: 'post_merge', command: 'check-post' },
      ]),
      pullRequests: new FakePullRequests(),
      run: async (command, args, cwd, options) => {
        if (command === 'check-post') {
          postMergeRuns += 1;
          return { code: 0, stdout: 'should not run\n', stderr: '' };
        }
        return defaultIntegrationCommandRunner(command, args, cwd, options);
      },
      gates: GATES,
    });
    expect(result).toMatchObject({ status: 'blocked', stage: 'gates' });
    expect(postMergeRuns).toBe(0);
  });

  it('verifies a recorded person-merged pull request and runs post_merge warnings', async () => {
    const worktree = await committedWorktree('recorded-person-merge');
    git(['merge', '--no-ff', '-q', '-m', 'Person merge', worktree.branch], repo);
    const mergeCommit = git(['rev-parse', 'HEAD'], repo);
    git(['push', '-q', 'origin', 'main'], repo);
    const pr = new FakePullRequests();
    pr.merged = true;
    pr.mergeCommit = mergeCommit;
    pr.headRefOid = worktree.head;
    pr.baseRefName = 'main';
    let ancestorChecked = false;
    let postMergeSawVerifiedMerge = false;
    const result = await reconcileRecordedPullRequestMerge({
      collection: 'project-test',
      worktreePath: worktree.path,
      repositoryRoot: repo,
      branch: worktree.branch,
      pullRequest: pr.url,
      commit: worktree.head,
      rules: rulesWith([
        { id: 'post', kind: 'command', mode: 'warn', trigger: 'post_merge', command: 'check-post' },
      ]),
      pullRequests: pr,
      run: async (command, args, cwd, options) => {
        if (command === 'check-post') {
          postMergeSawVerifiedMerge = ancestorChecked;
          return { code: 0, stdout: 'post ok\n', stderr: '' };
        }
        const result = await defaultIntegrationCommandRunner(command, args, cwd, options);
        if (command === 'git' && args[0] === 'merge-base' && args[1] === '--is-ancestor') ancestorChecked = true;
        return result;
      },
    });
    expect(result).toMatchObject({
      status: 'merged', mergeCommit, branch: worktree.branch, commit: worktree.head,
    });
    if (result.status !== 'merged') throw new Error('expected merged');
    expect(postMergeSawVerifiedMerge).toBe(true);
    expect(result.postMergeRuleResults).toEqual([
      expect.objectContaining({ id: 'post', kind: 'command', trigger: 'post_merge', passed: true, output: 'post ok' }),
    ]);
    expect(pr.openCalls).toBe(0);
    expect(pr.mergeCalls).toBe(0);
    expect(pr.viewCalls).toBe(1);
  });

  it('leaves an open recorded pull request waiting without running post_merge rules', async () => {
    const worktree = await committedWorktree('recorded-person-merge-waiting');
    const pr = new FakePullRequests();
    pr.headRefOid = worktree.head;
    pr.baseRefName = 'main';
    let postMergeRuns = 0;
    const result = await reconcileRecordedPullRequestMerge({
      collection: 'project-test',
      worktreePath: worktree.path,
      repositoryRoot: repo,
      branch: worktree.branch,
      pullRequest: pr.url,
      commit: worktree.head,
      rules: rulesWith([
        { id: 'post', kind: 'command', mode: 'warn', trigger: 'post_merge', command: 'check-post' },
      ]),
      pullRequests: pr,
      run: async (command, args, cwd, options) => {
        if (command === 'check-post') {
          postMergeRuns += 1;
          return { code: 0, stdout: 'should not run\n', stderr: '' };
        }
        return defaultIntegrationCommandRunner(command, args, cwd, options);
      },
    });
    expect(result).toMatchObject({ status: 'waiting' });
    if (result.status !== 'waiting') throw new Error('expected waiting');
    expect(result.reason).toContain('not merged yet');
    expect(postMergeRuns).toBe(0);
    expect(pr.openCalls).toBe(0);
    expect(pr.mergeCalls).toBe(0);
  });

  it('refuses a recorded person-merged pull request whose merge commit is not on the remote base', async () => {
    const worktree = await committedWorktree('recorded-person-merge-off-base');
    const pr = new FakePullRequests();
    pr.merged = true;
    pr.mergeCommit = worktree.head;
    pr.headRefOid = worktree.head;
    pr.baseRefName = 'main';
    const result = await reconcileRecordedPullRequestMerge({
      collection: 'project-test',
      worktreePath: worktree.path,
      repositoryRoot: repo,
      branch: worktree.branch,
      pullRequest: pr.url,
      commit: worktree.head,
      pullRequests: pr,
    });
    expect(result).toMatchObject({ status: 'blocked', stage: 'verify-merged' });
    if (result.status !== 'blocked') throw new Error('expected blocked');
    expect(result.reason).toBe(`merge commit ${worktree.head} is not on origin/main`);
  });

  it('refuses a recorded pull request whose head changed after YAPA verified it', async () => {
    const worktree = await committedWorktree('recorded-person-merge-head');
    git(['merge', '--no-ff', '-q', '-m', 'Person merge', worktree.branch], repo);
    const mergeCommit = git(['rev-parse', 'HEAD'], repo);
    git(['push', '-q', 'origin', 'main'], repo);
    const pr = new FakePullRequests();
    pr.merged = true;
    pr.mergeCommit = mergeCommit;
    pr.headRefOid = 'a-different-head';
    pr.baseRefName = 'main';
    const result = await reconcileRecordedPullRequestMerge({
      collection: 'project-test',
      worktreePath: worktree.path,
      repositoryRoot: repo,
      branch: worktree.branch,
      pullRequest: pr.url,
      commit: worktree.head,
      pullRequests: pr,
    });
    expect(result).toMatchObject({ status: 'blocked', stage: 'verify-merged' });
    if (result.status !== 'blocked') throw new Error('expected blocked');
    expect(result.reason).toContain(`does not match the commit ${worktree.head}`);
  });

  it('refuses a recorded pull request when the caller names a different base branch', async () => {
    const worktree = await committedWorktree('recorded-person-merge-base');
    git(['merge', '--no-ff', '-q', '-m', 'Person merge', worktree.branch], repo);
    const mergeCommit = git(['rev-parse', 'HEAD'], repo);
    git(['push', '-q', 'origin', 'main'], repo);
    const pr = new FakePullRequests();
    pr.merged = true;
    pr.mergeCommit = mergeCommit;
    pr.headRefOid = worktree.head;
    pr.baseRefName = 'main';
    const result = await reconcileRecordedPullRequestMerge({
      collection: 'project-test',
      worktreePath: worktree.path,
      repositoryRoot: repo,
      branch: worktree.branch,
      pullRequest: pr.url,
      commit: worktree.head,
      baseBranch: 'release/2.0',
      pullRequests: pr,
    });
    expect(result).toMatchObject({ status: 'blocked', stage: 'verify-merged' });
    if (result.status !== 'blocked') throw new Error('expected blocked');
    expect(result.reason).toBe('the recorded pull request targets main, not the requested base branch release/2.0');
  });

  it('validates pull-request body rules against the supplied PR body', async () => {
    const worktree = await ensureSessionWorktree({ folder: repo, sessionId: 'integration-rule-pr' });
    writeFileSync(join(worktree!.path, 'code.txt'), 'change\n');
    const pr = new FakePullRequests();
    const result = await integrateWorktree({
      collection: 'project-test',
      taskId: 't-rule-pr',
      taskTitle: 'Body rule',
      worktreePath: worktree!.path,
      branch: worktree!.branch,
      repositoryRoot: repo,
      baseBranch: 'main',
      policy: YAPA_POLICY,
      rules: rulesWith([
        { id: 'pr-body', kind: 'pull_request', mode: 'block', bodyIncludes: ['Release note:'] },
        { id: 'pr-section', kind: 'pull_request', mode: 'block', bodySections: ['Release note'] },
        { id: 'pr-warn', kind: 'pull_request', mode: 'warn', bodySections: ['Upgrading'] },
      ]),
      body: 'Release note: ships',
      pullRequests: pr,
      gates: GATES,
    });
    expect(result).toMatchObject({ status: 'blocked', stage: 'gates' });
    if (result.status !== 'blocked') throw new Error('expected blocked');
    expect(result.reason).toContain('project rule "pr-section" failed');
    expect(result.ruleResults).toEqual([
      expect.objectContaining({ id: 'pr-body', kind: 'pull_request', mode: 'block', passed: true }),
      expect.objectContaining({ id: 'pr-section', kind: 'pull_request', mode: 'block', passed: false }),
      expect.objectContaining({ id: 'pr-warn', kind: 'pull_request', mode: 'warn', passed: false }),
    ]);
    expect(pr.mergeCalls).toBe(0);
  });

  it('does not block on warn-mode failures and records them', async () => {
    const worktree = await ensureSessionWorktree({ folder: repo, sessionId: 'integration-rule-warn' });
    writeFileSync(join(worktree!.path, 'CHANGELOG.md'), 'change\n');
    const pr = new FakePullRequests();
    const result = await integrateWorktree({
      collection: 'project-test',
      taskId: 't-rule-warn',
      taskTitle: 'Warn rules',
      worktreePath: worktree!.path,
      branch: worktree!.branch,
      repositoryRoot: repo,
      baseBranch: 'main',
      policy: YAPA_POLICY,
      rules: rulesWith([
        { id: 'warn-path', kind: 'paths', mode: 'warn', forbid: ['CHANGELOG.md'] },
        { id: 'warn-command', kind: 'command', mode: 'warn', command: 'check-fail' },
        { id: 'warn-pr', kind: 'pull_request', mode: 'warn', bodySections: ['Release note'] },
      ]),
      pullRequests: pr,
      run: async (command, args, cwd, options) => {
        if (command === 'check-fail') return { code: 1, stdout: '', stderr: 'warn\n' };
        return defaultIntegrationCommandRunner(command, args, cwd, options);
      },
      gates: GATES,
    });
    expect(result.status).toBe('merged');
    if (result.status !== 'merged') throw new Error('expected merged');
    expect(result.ruleResults).toEqual([
      expect.objectContaining({ id: 'warn-path', mode: 'warn', passed: false }),
      expect.objectContaining({ id: 'warn-command', mode: 'warn', passed: false }),
      expect.objectContaining({ id: 'warn-pr', mode: 'warn', passed: false }),
    ]);
    expect(pr.mergeCalls).toBe(1);
  });

  it('applies rules by task tags and change categories', async () => {
    const rules = rulesWith([
      { id: 'release-only', kind: 'paths', mode: 'block', when: { tags: ['release'] }, forbid: ['CHANGELOG.md'] },
    ]);
    const plain = await ensureSessionWorktree({ folder: repo, sessionId: 'integration-rule-tag-plain' });
    writeFileSync(join(plain!.path, 'plain.txt'), 'change\n');
    const allowed = await integrateWorktree({
      collection: 'project-test', taskId: 't-rule-plain', taskTitle: 'Plain task',
      worktreePath: plain!.path, branch: plain!.branch, repositoryRoot: repo, baseBranch: 'main',
      policy: YAPA_POLICY, rules, pullRequests: new FakePullRequests(), gates: GATES,
    });
    expect(allowed.status).toBe('merged');
    if (allowed.status === 'merged') expect(allowed.ruleResults).toEqual([]);

    const release = await ensureSessionWorktree({ folder: repo, sessionId: 'integration-rule-tag-release' });
    writeFileSync(join(release!.path, 'CHANGELOG.md'), 'release change\n');
    const blocked = await integrateWorktree({
      collection: 'project-test', taskId: 't-rule-release', taskTitle: 'Release task',
      worktreePath: release!.path, branch: release!.branch, repositoryRoot: repo, baseBranch: 'main',
      policy: YAPA_POLICY, rules, taskTags: ['release'], pullRequests: new FakePullRequests(), gates: GATES,
    });
    expect(blocked).toMatchObject({ status: 'blocked', stage: 'gates' });
    if (blocked.status === 'blocked') expect(blocked.reason).toContain('project rule "release-only" failed');
  });

  describe('pre-push local-main verification', () => {
    it('refuses to push until local main is at the session branch HEAD, then allows it', async () => {
      const worktree = await committedWorktree('integration-local-main-head');
      const pr = new FakePullRequests();
      const first = await integrateWorktree({
        collection: 'project-test',
        taskId: 't-local-main-head',
        taskTitle: 'Add a feature',
        worktreePath: worktree.path,
        branch: worktree.branch,
        repositoryRoot: repo,
        baseBranch: 'main',
        policy: LOCAL_MAIN_POLICY,
        pullRequests: pr,
        gates: GATES,
      });
      expect(first).toMatchObject({ status: 'blocked', stage: 'local-verification' });
      if (first.status !== 'blocked') throw new Error('expected blocked');
      expect(first.reason).toContain('local-main verification is required before push');
      expect(first.reason).toContain('session branch HEAD');
      expect(first.commit).toBe(worktree.head);
      expect(pr.openCalls).toBe(0);
      expect(pr.mergeCalls).toBe(0);

      git(['merge', '--ff-only', worktree.branch], repo);
      const second = await integrateWorktree({
        collection: 'project-test',
        taskId: 't-local-main-head',
        taskTitle: 'Add a feature',
        worktreePath: worktree.path,
        branch: worktree.branch,
        repositoryRoot: repo,
        baseBranch: 'main',
        policy: LOCAL_MAIN_POLICY,
        pullRequests: pr,
        gates: GATES,
      });
      expect(second.status).toBe('merged');
      expect(pr.openCalls).toBe(1);
      expect(pr.mergeCalls).toBe(1);
    });

    it('refuses to push when the local main working tree is dirty', async () => {
      const worktree = await committedWorktree('integration-local-main-dirty');
      git(['merge', '--ff-only', worktree.branch], repo);
      writeFileSync(join(repo, 'local-dirty.txt'), 'uncommitted\n');
      const pr = new FakePullRequests();
      const result = await integrateWorktree({
        collection: 'project-test',
        taskId: 't-local-main-dirty',
        taskTitle: 'Add a feature',
        worktreePath: worktree.path,
        branch: worktree.branch,
        repositoryRoot: repo,
        baseBranch: 'main',
        policy: LOCAL_MAIN_POLICY,
        pullRequests: pr,
        gates: GATES,
      });
      expect(result).toMatchObject({ status: 'blocked', stage: 'local-verification' });
      if (result.status !== 'blocked') throw new Error('expected blocked');
      expect(result.reason).toContain('not clean');
      expect(result.reason).toContain('local-dirty.txt');
      expect(pr.openCalls).toBe(0);
      expect(pr.mergeCalls).toBe(0);
    });

    it('refuses to push when the repository-root checkout is not on main', async () => {
      const worktree = await committedWorktree('integration-local-main-branch');
      git(['merge', '--ff-only', worktree.branch], repo);
      git(['checkout', '-q', '-b', 'other'], repo);
      const pr = new FakePullRequests();
      const result = await integrateWorktree({
        collection: 'project-test',
        taskId: 't-local-main-branch',
        taskTitle: 'Add a feature',
        worktreePath: worktree.path,
        branch: worktree.branch,
        repositoryRoot: repo,
        baseBranch: 'main',
        policy: LOCAL_MAIN_POLICY,
        pullRequests: pr,
        gates: GATES,
      });
      expect(result).toMatchObject({ status: 'blocked', stage: 'local-verification' });
      if (result.status !== 'blocked') throw new Error('expected blocked');
      expect(result.reason).toContain('on "other", not "main"');
      expect(pr.openCalls).toBe(0);
      expect(pr.mergeCalls).toBe(0);
    });

    it('refuses to push when the repository-root checkout is detached', async () => {
      const worktree = await committedWorktree('integration-local-main-detached');
      git(['merge', '--ff-only', worktree.branch], repo);
      git(['checkout', '-q', '--detach', 'HEAD'], repo);
      const pr = new FakePullRequests();
      const result = await integrateWorktree({
        collection: 'project-test',
        taskId: 't-local-main-detached',
        taskTitle: 'Add a feature',
        worktreePath: worktree.path,
        branch: worktree.branch,
        repositoryRoot: repo,
        baseBranch: 'main',
        policy: LOCAL_MAIN_POLICY,
        pullRequests: pr,
        gates: GATES,
      });
      expect(result).toMatchObject({ status: 'blocked', stage: 'local-verification' });
      if (result.status !== 'blocked') throw new Error('expected blocked');
      expect(result.reason).toContain('not on a local branch');
      expect(pr.openCalls).toBe(0);
      expect(pr.mergeCalls).toBe(0);
    });
  });
});
