/**
 * Git integration lifecycle for session worktrees.
 *
 * Commits the session's worktree changes, pushes the session branch, opens a
 * pull request, evaluates the merge gates against the project's lifecycle
 * policy and merge only when the policy allows an agent merge and every gate
 * passes. Verification checks that the PR is merged and its merge commit is
 * on the remote base branch. Failures never force-push or discard work; they
 * return a blocked result so the task layer can leave the task incomplete and
 * route it to a person.
 */
import { execFile } from 'node:child_process';
import { matchesGlob } from '../globs.js';
import {
  getProjectLifecyclePolicy,
  lifecycleStepRequiresHuman,
  type LifecycleCategory,
  type LifecyclePolicy,
} from '../specs/lifecycle.js';
import {
  checkProjectPathRule,
  checkProjectPullRequestRule,
  getProjectRules,
  projectRuleApplies,
  type ProjectCommandRule,
  type ProjectRuleContext,
  type ProjectRuleResult,
  type ProjectRules,
} from '../specs/rules.js';

const COMMAND_TIMEOUT_MS = 120_000;
const COMMAND_MAX_BUFFER = 1024 * 1024;

export interface IntegrationCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface IntegrationCommandOptions {
  /** Override the default command timeout (used by project command rules). */
  timeoutMs?: number;
}

export type IntegrationCommandRunner = (
  command: string,
  args: string[],
  cwd: string,
  options?: IntegrationCommandOptions,
) => Promise<IntegrationCommandResult>;

export const defaultIntegrationCommandRunner: IntegrationCommandRunner = (command, args, cwd, options) =>
  new Promise(resolvePromise => {
    execFile(command, args, { cwd, timeout: options?.timeoutMs ?? COMMAND_TIMEOUT_MS, maxBuffer: COMMAND_MAX_BUFFER }, (error, stdout, stderr) => {
      const code = error
        ? typeof (error as NodeJS.ErrnoException).code === 'number' ? (error as NodeJS.ErrnoException).code as unknown as number : 1
        : 0;
      resolvePromise({
        code,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? '') || (error ? error.message : ''),
      });
    });
  });

export interface OpenPullRequestInput {
  cwd: string;
  branch: string;
  baseBranch: string;
  title: string;
  body: string;
  headCommit?: string;
}

export interface OpenedPullRequest {
  url: string;
  number?: number;
}

export interface PullRequestState {
  merged: boolean;
  mergeCommit?: string;
  state?: string;
  url?: string;
  headRefOid?: string;
  baseRefName?: string;
}

export interface PullRequestService {
  open(input: OpenPullRequestInput): Promise<OpenedPullRequest>;
  merge(input: { cwd: string; number?: number; url?: string; headCommit?: string }): Promise<void>;
  view(input: { cwd: string; number?: number; url?: string }): Promise<PullRequestState>;
}

/** GitHub CLI implementation of the PR service. */
export function ghPullRequestService(run: IntegrationCommandRunner = defaultIntegrationCommandRunner): PullRequestService {
  const command = async (args: string[], cwd: string): Promise<string> => {
    const result = await run('gh', args, cwd);
    if (result.code !== 0) {
      throw new Error((result.stderr || result.stdout || `gh ${args[0]} failed`).trim());
    }
    return result.stdout.trim();
  };
  const refOf = (input: { number?: number; url?: string }): string => {
    if (input.number !== undefined) return String(input.number);
    if (input.url) return input.url;
    throw new Error('a pull request number or url is required');
  };
  return {
    async open(input) {
      const args = [
        'pr', 'create',
        '--head', input.branch,
        '--base', input.baseBranch,
        '--title', input.title,
        '--body', input.body,
      ];
      const stdout = await command(args, input.cwd);
      const url = (stdout.match(/https?:\/\/\S+/)?.[0] ?? stdout.split(/\s+/).find(part => part.startsWith('http'))) ?? '';
      if (!url) throw new Error('gh pr create returned no pull request URL');
      const number = Number(url.match(/\/pull\/(\d+)/)?.[1]);
      return { url, ...(Number.isInteger(number) ? { number } : {}) };
    },
    async merge(input) {
      const args = ['pr', 'merge', refOf(input), '--merge'];
      if (input.headCommit) args.push('--match-head-commit', input.headCommit);
      await command(args, input.cwd);
    },
    async view(input) {
      const stdout = await command(['pr', 'view', refOf(input), '--json', 'state,mergeCommit,url,headRefOid,baseRefName'], input.cwd);
      let parsed: Record<string, any>;
      try {
        parsed = JSON.parse(stdout) as Record<string, any>;
      } catch {
        throw new Error('gh pr view returned invalid JSON');
      }
      return {
        merged: parsed.state === 'MERGED',
        ...(typeof parsed?.mergeCommit?.oid === 'string' ? { mergeCommit: parsed.mergeCommit.oid } : {}),
        ...(typeof parsed.state === 'string' ? { state: parsed.state } : {}),
        ...(typeof parsed.url === 'string' ? { url: parsed.url } : {}),
        ...(typeof parsed.headRefOid === 'string' ? { headRefOid: parsed.headRefOid } : {}),
        ...(typeof parsed.baseRefName === 'string' ? { baseRefName: parsed.baseRefName } : {}),
      };
    },
  };
}

async function git(run: IntegrationCommandRunner, args: string[], cwd: string): Promise<IntegrationCommandResult> {
  return run('git', args, cwd);
}

async function gitOk(run: IntegrationCommandRunner, args: string[], cwd: string): Promise<string> {
  const result = await git(run, args, cwd);
  if (result.code !== 0) {
    throw new Error((result.stderr || result.stdout || `git ${args[0]} failed`).trim());
  }
  return result.stdout.trim();
}

/** Stage and commit everything in the session worktree, or report no changes. */
export async function commitWorktreeChanges(input: {
  worktreePath: string;
  message: string;
  run?: IntegrationCommandRunner;
}): Promise<{ committed: boolean; commit?: string }> {
  const run = input.run ?? defaultIntegrationCommandRunner;
  const status = await gitOk(run, ['status', '--porcelain', '--untracked-files=normal'], input.worktreePath);
  if (!status) return { committed: false };
  await gitOk(run, ['add', '-A'], input.worktreePath);
  await gitOk(run, ['commit', '-m', input.message], input.worktreePath);
  return { committed: true, commit: await gitOk(run, ['rev-parse', 'HEAD'], input.worktreePath) };
}

/** Push the session branch without force. */
export async function pushWorktreeBranch(input: {
  worktreePath: string;
  branch: string;
  remote?: string;
  run?: IntegrationCommandRunner;
}): Promise<void> {
  const run = input.run ?? defaultIntegrationCommandRunner;
  await gitOk(run, ['push', '--set-upstream', input.remote ?? 'origin', input.branch], input.worktreePath);
}

/** Repository-relative changed paths on the branch since the base branch. */
export async function changedFilesSince(input: {
  worktreePath: string;
  baseRef: string;
  run?: IntegrationCommandRunner;
}): Promise<string[]> {
  const run = input.run ?? defaultIntegrationCommandRunner;
  const output = await gitOk(run, ['diff', '--name-only', `${input.baseRef}...HEAD`], input.worktreePath);
  return output ? output.split(/\r?\n/).map(line => line.trim()).filter(Boolean) : [];
}

/** Whether a repository-relative path matches a lifecycle protected-path glob. */
export function matchesProtectedPath(pattern: string, path: string): boolean {
  return matchesGlob(pattern, path);
}

export interface IntegrationGateEvidence {
  /** The task's current spec check conforms. */
  specCheckConforms: boolean;
  /**
   * YAPA is integrating a spec-governed change and must have run at least one
   * applicable block-mode verification command rule. This is derived from the
   * active project spec by runTaskIntegration, never supplied by an agent.
   */
  requireCommandEvidence?: boolean;
  /** Additional categories from the caller (for example a spec change). */
  categories?: LifecycleCategory[];
}

export type IntegrationBlockedStage =
  | 'commit' | 'fetch-base' | 'local-verification' | 'push' | 'pull-request' | 'gates' | 'merge' | 'verify-merged';

export type IntegrationOutcome =
  | { status: 'no-changes' }
  | {
      status: 'merged';
      commit: string;
      mergeCommit: string;
      branch: string;
      pullRequest: OpenedPullRequest;
      categories: LifecycleCategory[];
      ruleResults?: ProjectRuleResult[];
    }
  | {
      status: 'needs-human';
      reason: string;
      commit: string;
      branch: string;
      pullRequest: OpenedPullRequest;
      categories: LifecycleCategory[];
      ruleResults?: ProjectRuleResult[];
    }
  | {
      status: 'blocked';
      stage: IntegrationBlockedStage;
      reason: string;
      commit?: string;
      branch: string;
      pullRequest?: OpenedPullRequest;
      categories?: LifecycleCategory[];
      ruleResults?: ProjectRuleResult[];
    };

export interface IntegrateWorktreeInput {
  collection: string;
  taskId: string;
  taskTitle: string;
  worktreePath: string;
  branch: string;
  repositoryRoot: string;
  baseBranch?: string;
  remote?: string;
  /** Resolved project policy; when omitted it is read from the active project spec. */
  policy?: LifecyclePolicy;
  /** Resolved active project rules; when omitted they are read from the active project spec. */
  rules?: ProjectRules;
  /** Tags on the task, used by rule conditions. */
  taskTags?: string[];
  pullRequests?: PullRequestService;
  run?: IntegrationCommandRunner;
  gates: IntegrationGateEvidence;
  commitMessage?: string;
  body?: string;
}

export interface ReconcileRecordedPullRequestInput {
  collection: string;
  worktreePath: string;
  repositoryRoot: string;
  branch: string;
  pullRequest: string;
  commit?: string;
  baseBranch?: string;
  remote?: string;
  taskTags?: string[];
  categories?: LifecycleCategory[];
  rules?: ProjectRules;
  pullRequests?: PullRequestService;
  run?: IntegrationCommandRunner;
}

export type ReconcileRecordedPullRequestOutcome =
  | {
      status: 'merged';
      branch: string;
      commit?: string;
      baseBranch: string;
      mergeCommit: string;
      pullRequest: OpenedPullRequest;
      postMergeRuleResults: ProjectRuleResult[];
    }
  | {
      status: 'waiting';
      branch: string;
      pullRequest: OpenedPullRequest;
      reason: string;
    }
  | {
      status: 'blocked';
      stage: IntegrationBlockedStage;
      branch: string;
      pullRequest: OpenedPullRequest;
      reason: string;
    };

async function detectBaseBranch(run: IntegrationCommandRunner, repositoryRoot: string, remote: string): Promise<string> {
  const head = await run('git', ['symbolic-ref', '--short', `refs/remotes/${remote}/HEAD`], repositoryRoot);
  if (head.code === 0) {
    const name = head.stdout.trim();
    const prefix = `${remote}/`;
    if (name.startsWith(prefix)) return name.slice(prefix.length);
  }
  const config = await run('git', ['config', '--get', 'init.defaultBranch'], repositoryRoot);
  return config.code === 0 && config.stdout.trim() ? config.stdout.trim() : 'main';
}

function categorySet(changedPaths: readonly string[], policy: LifecyclePolicy, extra: readonly LifecycleCategory[] = []): LifecycleCategory[] {
  const categories = new Set<LifecycleCategory>(['code', ...extra]);
  if (changedPaths.some(path => policy.protectedPaths.some(pattern => matchesProtectedPath(pattern, path)))) {
    categories.add('protected_paths');
  }
  return [...categories];
}

/**
 * Verify the configured local branch checkout before a push. The checkout at
 * the repository root must be the configured branch, clean, and at exactly the
 * session branch HEAD, so the pushed branch contains every commit that was
 * built and verified locally.
 */
async function verifyPrePushLocalBranch(input: {
  repositoryRoot: string;
  branch: string;
  headCommit: string;
  run: IntegrationCommandRunner;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const { repositoryRoot, branch, headCommit, run } = input;
  const issues: string[] = [];

  const current = await git(run, ['symbolic-ref', '--quiet', '--short', 'HEAD'], repositoryRoot);
  const currentBranch = current.code === 0 ? current.stdout.trim() : '';
  if (!currentBranch) {
    issues.push(`the repository-root checkout at ${repositoryRoot} is not on a local branch`);
  } else if (currentBranch !== branch) {
    issues.push(`the repository-root checkout at ${repositoryRoot} is on "${currentBranch}", not "${branch}"`);
  }

  const localHead = await git(run, ['rev-parse', '--verify', 'HEAD'], repositoryRoot);
  const localCommit = localHead.code === 0 ? localHead.stdout.trim() : '';
  if (!localCommit) {
    issues.push(`could not resolve the repository-root HEAD at ${repositoryRoot}`);
  } else if (localCommit !== headCommit) {
    issues.push(`"${branch}" at ${repositoryRoot} is at ${localCommit}, but the session branch HEAD is ${headCommit}`);
  }

  const status = await git(run, ['status', '--porcelain'], repositoryRoot);
  if (status.code !== 0) {
    issues.push(`could not read the working tree at ${repositoryRoot}`);
  } else {
    const dirty = status.stdout
      .split(/\r?\n/)
      .map(line => line.slice(3).trim())
      .filter(Boolean);
    if (dirty.length) {
      const shown = dirty.slice(0, 3).join(', ');
      const more = dirty.length > 3 ? `, and ${dirty.length - 3} more` : '';
      issues.push(`the "${branch}" working tree at ${repositoryRoot} is not clean (${shown}${more})`);
    }
  }

  if (!issues.length) return { ok: true };
  return {
    ok: false,
    reason: `local-${branch} verification is required before push: ${issues.join('; ')}. `
      + `Commit the session branch, check out and advance the repository-root ${branch} checkout to that commit with a clean working tree, `
      + 'build and verify the change locally, then finish again.',
  };
}

async function runProjectCommandRule(
  rule: ProjectCommandRule,
  run: IntegrationCommandRunner,
  cwd: string,
): Promise<ProjectRuleResult> {
  let result: IntegrationCommandResult;
  try {
    result = await run(rule.command, rule.args, cwd, { timeoutMs: rule.timeoutMs });
  } catch (e) {
    result = { code: 1, stdout: '', stderr: e instanceof Error ? e.message : String(e) };
  }
  const passed = result.code === 0;
  const output = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n');
  return {
    id: rule.id, kind: rule.kind, mode: rule.mode, passed, trigger: rule.trigger,
    ...(passed ? {} : { reason: `command exited with code ${result.code}` }),
    ...(output ? { output: output.length > 2000 ? `${output.slice(0, 2000)}…` : output } : {}),
  };
}

async function runPostMergeCommandRules(
  rules: ProjectRules,
  ruleContext: ProjectRuleContext,
  run: IntegrationCommandRunner,
  worktreePath: string,
): Promise<ProjectRuleResult[]> {
  const results: ProjectRuleResult[] = [];
  for (const rule of rules.rules) {
    if (rule.kind !== 'command' || rule.trigger !== 'post_merge') continue;
    try {
      if (!projectRuleApplies(rule, ruleContext)) continue;
      results.push(await runProjectCommandRule(rule, run, worktreePath));
    } catch (e) {
      results.push({
        id: rule.id, kind: 'command', mode: 'warn', passed: false, trigger: 'post_merge',
        reason: `post-merge rule could not be run: ${e instanceof Error ? e.message : String(e)}`,
      });
    }
  }
  return results;
}

/**
 * Verify and record a merge that a person performed outside YAPA's finish
 * flow. The pull request must be merged, its head must still be the commit
 * YAPA recorded (when both are known), and its merge commit must be on the
 * remote base branch. Applicable post-merge command rules then run as
 * warnings, matching the post-merge path of an agent merge.
 */
export async function reconcileRecordedPullRequestMerge(
  input: ReconcileRecordedPullRequestInput,
): Promise<ReconcileRecordedPullRequestOutcome> {
  const run = input.run ?? defaultIntegrationCommandRunner;
  const pullRequests = input.pullRequests ?? ghPullRequestService(run);
  const remote = input.remote ?? 'origin';
  const pullRequest: OpenedPullRequest = { url: input.pullRequest };

  let state: PullRequestState;
  try {
    state = await pullRequests.view({ cwd: input.repositoryRoot, url: input.pullRequest });
  } catch (e) {
    return {
      status: 'blocked', stage: 'verify-merged', branch: input.branch, pullRequest,
      reason: `could not read the recorded pull request ${input.pullRequest}: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  if (!state.merged) {
    const closed = String(state.state ?? '').toUpperCase() === 'CLOSED';
    return {
      status: 'waiting', branch: input.branch, pullRequest,
      reason: closed
        ? `the recorded pull request ${input.pullRequest} was closed without being merged; reopen it or replace it before finish can record the merge`
        : `the recorded pull request ${input.pullRequest} is not merged yet; merge it and call finish again`,
    };
  }
  if (!state.mergeCommit) {
    return {
      status: 'blocked', stage: 'verify-merged', branch: input.branch, pullRequest,
      reason: `the recorded pull request ${input.pullRequest} is merged but has no merge commit to verify`,
    };
  }
  if (input.commit && state.headRefOid && input.commit !== state.headRefOid) {
    return {
      status: 'blocked', stage: 'verify-merged', branch: input.branch, pullRequest,
      reason: `the pull request head ${state.headRefOid} does not match the commit ${input.commit} YAPA recorded for this task`,
    };
  }
  if (state.baseRefName && input.baseBranch && state.baseRefName !== input.baseBranch) {
    return {
      status: 'blocked', stage: 'verify-merged', branch: input.branch, pullRequest,
      reason: `the recorded pull request targets ${state.baseRefName}, not the requested base branch ${input.baseBranch}`,
    };
  }

  const baseBranch = state.baseRefName ?? input.baseBranch ?? await detectBaseBranch(run, input.repositoryRoot, remote);
  try {
    await gitOk(run, ['fetch', remote, baseBranch], input.repositoryRoot);
  } catch (e) {
    return {
      status: 'blocked', stage: 'fetch-base', branch: input.branch, pullRequest,
      reason: `could not fetch ${remote}/${baseBranch}: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  const baseRef = `${remote}/${baseBranch}`;
  try {
    const ancestor = await git(run, ['merge-base', '--is-ancestor', state.mergeCommit, baseRef], input.repositoryRoot);
    if (ancestor.code !== 0) {
      return {
        status: 'blocked', stage: 'verify-merged', branch: input.branch, pullRequest,
        reason: `merge commit ${state.mergeCommit} is not on ${baseRef}`,
      };
    }
  } catch (e) {
    return {
      status: 'blocked', stage: 'verify-merged', branch: input.branch, pullRequest,
      reason: `could not verify merge commit ${state.mergeCommit} on ${baseRef}: ${e instanceof Error ? e.message : String(e)}`,
    };
  }

  let rules: ProjectRules;
  try {
    rules = input.rules ?? await getProjectRules(input.collection);
  } catch (e) {
    return {
      status: 'blocked', stage: 'gates', branch: input.branch, pullRequest,
      reason: `could not read project rules: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  const categories = input.categories?.length ? input.categories : ['code'] as LifecycleCategory[];
  const postMergeRuleResults = await runPostMergeCommandRules(
    rules,
    { tags: input.taskTags ?? [], categories },
    run,
    input.worktreePath,
  );
  return {
    status: 'merged',
    branch: input.branch,
    ...(state.headRefOid ?? input.commit ? { commit: state.headRefOid ?? input.commit } : {}),
    baseBranch,
    mergeCommit: state.mergeCommit,
    pullRequest: state.url ? { url: state.url } : pullRequest,
    postMergeRuleResults,
  };
}

/**
 * Run the integration lifecycle for one session worktree. Gate failures and
 * merge failures return `blocked`; a policy-required human merge returns
 * `needs-human` after opening the PR; only a policy-allowed, gate-passing,
 * verified merge returns `merged`.
 */
export async function integrateWorktree(input: IntegrateWorktreeInput): Promise<IntegrationOutcome> {
  const run = input.run ?? defaultIntegrationCommandRunner;
  const pullRequests = input.pullRequests ?? ghPullRequestService(run);
  const remote = input.remote ?? 'origin';
  const branch = input.branch;
  let commit: string | undefined;

  try {
    const made = await commitWorktreeChanges({
      worktreePath: input.worktreePath,
      message: input.commitMessage ?? `Task ${input.taskId}: ${input.taskTitle}`,
      run,
    });
    commit = made.commit;
  } catch (e) {
    return {
      status: 'blocked', stage: 'commit', branch,
      reason: `could not commit the session worktree: ${e instanceof Error ? e.message : String(e)}`,
    };
  }

  const baseBranch = input.baseBranch ?? await detectBaseBranch(run, input.repositoryRoot, remote);
  try {
    await gitOk(run, ['fetch', remote, baseBranch], input.worktreePath);
  } catch (e) {
    return {
      status: 'blocked', stage: 'fetch-base', branch, ...(commit ? { commit } : {}),
      reason: `could not fetch ${remote}/${baseBranch}: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  const baseRef = `${remote}/${baseBranch}`;
  let changedPaths: string[];
  let ahead: number;
  try {
    changedPaths = await changedFilesSince({ worktreePath: input.worktreePath, baseRef, run });
    const count = await gitOk(run, ['rev-list', '--count', `${baseRef}..HEAD`], input.worktreePath);
    ahead = Number(count);
  } catch (e) {
    return {
      status: 'blocked', stage: 'gates', branch, ...(commit ? { commit } : {}),
      reason: `could not inspect the session branch: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  if (!commit && ahead === 0) return { status: 'no-changes' };

  const policy = input.policy ?? await getProjectLifecyclePolicy(input.collection);
  const categories = categorySet(changedPaths, policy, input.gates.categories);
  let headCommit = commit;
  if (!headCommit) {
    try {
      headCommit = await gitOk(run, ['rev-parse', 'HEAD'], input.worktreePath);
    } catch (e) {
      return {
        status: 'blocked', stage: 'gates', branch, categories,
        reason: `could not resolve the session head commit: ${e instanceof Error ? e.message : String(e)}`,
      };
    }
  }

  const prBody = input.body ?? `Task ${input.taskId}: ${input.taskTitle}`;
  let rules: ProjectRules;
  try {
    rules = input.rules ?? await getProjectRules(input.collection);
  } catch (e) {
    return {
      status: 'blocked', stage: 'gates', branch, commit: headCommit, categories,
      reason: `could not read project rules: ${e instanceof Error ? e.message : String(e)}`,
    };
  }

  if (policy.prePushLocalBranch) {
    const local = await verifyPrePushLocalBranch({
      repositoryRoot: input.repositoryRoot,
      branch: policy.prePushLocalBranch,
      headCommit,
      run,
    });
    if (!local.ok) {
      return {
        status: 'blocked', stage: 'local-verification', branch, commit: headCommit, categories,
        reason: local.reason,
      };
    }
  }

  try {
    await pushWorktreeBranch({ worktreePath: input.worktreePath, branch, remote, run });
  } catch (e) {
    return {
      status: 'blocked', stage: 'push', branch, commit: headCommit, categories,
      reason: `could not push ${branch}: ${e instanceof Error ? e.message : String(e)}`,
    };
  }

  let pullRequest: OpenedPullRequest;
  try {
    pullRequest = await pullRequests.open({
      cwd: input.worktreePath,
      branch,
      baseBranch,
      title: `Task ${input.taskId}: ${input.taskTitle}`,
      body: prBody,
      headCommit,
    });
  } catch (e) {
    return {
      status: 'blocked', stage: 'pull-request', branch, commit: headCommit, categories,
      reason: `could not open a pull request: ${e instanceof Error ? e.message : String(e)}`,
    };
  }

  const ruleContext = { tags: input.taskTags ?? [], categories };
  const ruleResults: ProjectRuleResult[] = [];
  for (const rule of rules.rules) {
    if (!projectRuleApplies(rule, ruleContext)) continue;
    if (rule.kind === 'paths') {
      const check = checkProjectPathRule(rule, changedPaths);
      ruleResults.push({
        id: rule.id, kind: rule.kind, mode: rule.mode, passed: check.passed,
        ...(check.reason ? { reason: check.reason } : {}),
      });
    } else if (rule.kind === 'pull_request') {
      const check = checkProjectPullRequestRule(rule, prBody);
      ruleResults.push({
        id: rule.id, kind: rule.kind, mode: rule.mode, passed: check.passed,
        ...(check.reason ? { reason: check.reason } : {}),
      });
    } else if (rule.kind === 'command') {
      // Post-merge commands run only after the merge is verified on the base branch.
      if (rule.trigger === 'post_merge') continue;
      ruleResults.push(await runProjectCommandRule(rule, run, input.worktreePath));
    }
  }
  const failures: string[] = ruleResults
    .filter(result => !result.passed && result.mode === 'block')
    .map(result => `project rule "${result.id}" failed: ${result.reason ?? 'failed'}`);
  const ranVerificationCommand = ruleResults.some(result =>
    result.kind === 'command' && result.mode === 'block' && result.trigger !== 'post_merge');
  if (input.gates.requireCommandEvidence && !ranVerificationCommand) {
    failures.push('no applicable YAPA-executed block-mode verification command rule');
  }
  if (!input.gates.specCheckConforms) failures.push('spec check does not conform');
  if (failures.length) {
    return {
      status: 'blocked', stage: 'gates', branch, commit: headCommit, pullRequest, categories, ruleResults,
      reason: `merge gates failed: ${failures.join('; ')}`,
    };
  }

  if (lifecycleStepRequiresHuman(policy, 'merge', categories)) {
    const why = categories.filter(category => category !== 'code').join(', ') || 'a person must approve the merge';
    return {
      status: 'needs-human', commit: headCommit, branch, pullRequest, categories, ruleResults,
      reason: `the project lifecycle requires a human merge (${why})`,
    };
  }

  try {
    await pullRequests.merge({
      cwd: input.worktreePath,
      ...(pullRequest.number !== undefined ? { number: pullRequest.number } : {}),
      url: pullRequest.url,
      headCommit,
    });
  } catch (e) {
    return {
      status: 'blocked', stage: 'merge', branch, commit: headCommit, pullRequest, categories, ruleResults,
      reason: `merge failed: ${e instanceof Error ? e.message : String(e)}`,
    };
  }

  try {
    const state = await pullRequests.view({
      cwd: input.worktreePath,
      ...(pullRequest.number !== undefined ? { number: pullRequest.number } : {}),
      url: pullRequest.url,
    });
    if (!state.merged || !state.mergeCommit) {
      return {
        status: 'blocked', stage: 'verify-merged', branch, commit: headCommit, pullRequest, categories, ruleResults,
        reason: 'the pull request is not verified as merged',
      };
    }
    await gitOk(run, ['fetch', remote, baseBranch], input.worktreePath);
    const ancestor = await git(run, ['merge-base', '--is-ancestor', state.mergeCommit, baseRef], input.worktreePath);
    if (ancestor.code !== 0) {
      return {
        status: 'blocked', stage: 'verify-merged', branch, commit: headCommit, pullRequest, categories, ruleResults,
        reason: `merge commit ${state.mergeCommit} is not on ${baseRef}`,
      };
    }
    // Post-merge commands are warnings only: they run after the merge is
    // verified, and neither their failure nor a runner error unmerges or blocks.
    ruleResults.push(...await runPostMergeCommandRules(rules, ruleContext, run, input.worktreePath));
    return {
      status: 'merged',
      commit: headCommit,
      mergeCommit: state.mergeCommit,
      branch,
      pullRequest,
      categories,
      ruleResults,
    };
  } catch (e) {
    return {
      status: 'blocked', stage: 'verify-merged', branch, commit: headCommit, pullRequest, categories,
      reason: `could not verify the merged commit: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}
