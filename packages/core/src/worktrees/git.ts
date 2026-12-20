/**
 * Session-isolated git worktrees.
 *
 * Concurrent YAPA sessions on one repository must not share a working tree or
 * branch (baseline WORKTREE-1). These helpers are host-neutral: they find the
 * repository, create a per-session branch and worktree, reuse an existing
 * linked worktree so a resumed session never nests, and remove a worktree at
 * session end only when it is clean and safe to remove. Branches are kept.
 *
 * Git is run directly so these helpers work in every frontend; no host
 * service is required.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { withFileLock } from '../fs-lock.js';

const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER = 1024 * 1024;

/** A folder's relation to its git repository. */
export interface GitCheckoutInfo {
  /** Top-level directory of the checkout the folder is in. */
  topLevel: string;
  /** Main checkout's top-level directory (same as topLevel outside a linked worktree). */
  repositoryRoot: string;
  /** True when the checkout is a linked worktree rather than the main checkout. */
  linked: boolean;
  /** Current branch, or undefined when HEAD is detached. */
  branch?: string;
  /** Absolute git directory for this checkout (the per-worktree admin dir when linked). */
  gitDir: string;
  /** Absolute shared git directory for the repository (the common dir). */
  commonDir: string;
}

export interface SessionWorktree {
  /** Absolute path of the session's checkout. */
  path: string;
  /** Branch checked out there (empty when detached). */
  branch: string;
  /** Commit the checkout started from. */
  baseCommit: string;
  /** Main checkout's top-level directory the worktree came from. */
  repositoryRoot: string;
  /** False when an existing worktree for this session was reused. */
  created: boolean;
}

/** One git repository directly inside a multi-repository workspace folder. */
export interface WorkspaceRepository {
  name: string;
  path: string;
  repositoryRoot: string;
  commonDir: string;
  gitDir: string;
  branch?: string;
}

/** One per-session worktree of a repository inside a workspace view. */
export interface SessionWorkspaceRepositoryView {
  name: string;
  path: string;
  branch: string;
  baseCommit: string;
  repositoryRoot: string;
  commonDir: string;
  gitDir: string;
  created: boolean;
}

/** A session's own multi-repository worktree view inside its workspace. */
export interface SessionWorkspaceView {
  path: string;
  workspaceFolder: string;
  repositories: SessionWorkspaceRepositoryView[];
  created: boolean;
}

export interface WorktreeCleanupResult {
  removed: boolean;
  /** Why the checkout was kept when removed is false. */
  reason?: 'dirty' | 'locked' | 'detached' | 'missing' | 'not-registered' | 'failed';
  detail?: string;
}

interface GitRunResult {
  stdout: string;
  stderr: string;
}

function runGit(args: string[], cwd: string): Promise<GitRunResult> {
  return new Promise((resolvePromise, reject) => {
    execFile('git', args, { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER }, (error, stdout, stderr) => {
      if (error) {
        const message = String(stderr || (error as Error).message).trim();
        reject(new Error(message || `git ${args[0]} failed`));
        return;
      }
      resolvePromise({ stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

async function gitText(args: string[], cwd: string): Promise<string> {
  return (await runGit(args, cwd)).stdout.trim();
}

async function currentBranch(cwd: string): Promise<string | undefined> {
  const name = await gitText(['rev-parse', '--abbrev-ref', 'HEAD'], cwd).catch(() => '');
  return name && name !== 'HEAD' ? name : undefined;
}

function samePath(a: string, b: string): boolean {
  return resolve(a) === resolve(b);
}

/**
 * Inspect `folder`'s git checkout. Returns null when the folder is missing or
 * is not inside a git working tree; git being unavailable is not an error.
 */
export async function inspectGitCheckout(folder: string): Promise<GitCheckoutInfo | null> {
  if (!folder?.trim() || !existsSync(folder)) return null;
  let inside: string;
  try {
    inside = await gitText(['rev-parse', '--is-inside-work-tree'], folder);
  } catch {
    return null;
  }
  if (inside !== 'true') return null;
  const topLevel = await gitText(['rev-parse', '--show-toplevel'], folder);
  const gitDir = resolve(folder, await gitText(['rev-parse', '--git-dir'], folder));
  const commonDir = resolve(folder, await gitText(['rev-parse', '--git-common-dir'], folder));
  const linked = !samePath(gitDir, commonDir);
  const repositoryRoot = linked ? dirname(commonDir) : topLevel;
  const branch = await currentBranch(topLevel);
  return {
    topLevel: resolve(topLevel),
    repositoryRoot: resolve(repositoryRoot),
    linked,
    ...(branch ? { branch } : {}),
    gitDir: resolve(gitDir),
    commonDir: resolve(commonDir),
  };
}

/**
 * Deterministic, branch-safe worktree name for a session: `yapa-<uuid8>-<hash8>`.
 * The session id is hashed so two ids that sanitize alike still differ; the
 * name is used for both the branch and the checkout directory.
 */
export function sessionWorktreeName(sessionId: string): string {
  const id = sessionId.trim();
  if (!id) throw new Error('a session worktree needs a session id');
  const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(id)?.[0]?.slice(0, 8).toLowerCase();
  const hash = createHash('sha256').update(id).digest('hex').slice(0, 8);
  return uuid ? `yapa-${uuid}-${hash}` : `yapa-${hash}`;
}

/** Default pool for YAPA-created worktrees, inside the repository root. */
export function sessionWorktreePool(repositoryRoot: string): string {
  return join(repositoryRoot, '.agents', 'worktrees');
}

async function registeredWorktrees(repositoryRoot: string): Promise<Array<{ path: string; branch?: string; locked: boolean; detached: boolean }>> {
  const text = await gitText(['worktree', 'list', '--porcelain'], repositoryRoot).catch(() => '');
  if (!text) return [];
  const out: Array<{ path: string; branch?: string; locked: boolean; detached: boolean }> = [];
  let current: { path: string; branch?: string; locked: boolean; detached: boolean } | undefined;
  const flush = () => { if (current) out.push(current); current = undefined; };
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      flush();
      current = { path: resolve(line.slice('worktree '.length).trim()), locked: false, detached: true };
    } else if (current && line.startsWith('locked')) {
      current.locked = true;
    } else if (current && line.startsWith('branch ')) {
      current.detached = false;
    }
  }
  flush();
  return out;
}

interface EnsuredWorktree {
  path: string;
  branch: string;
  baseCommit: string;
  created: boolean;
}

/**
 * Create or reuse the worktree at `target` for `branchName`.
 *
 * Creation is serialized with a per-target file lock shared by every YAPA
 * process, so two callers cannot race on `git worktree add -b`: the loser
 * waits, re-checks, and reuses the winner's registered worktree. A failure
 * that leaves no registered worktree at the target is rethrown rather than
 * turned into a fallback to the shared checkout; a lock timeout is an error
 * for the same reason.
 */
async function ensureWorktreeAt(input: {
  repositoryRoot: string;
  commonDir: string;
  target: string;
  branchName: string;
  baseRevision: string;
  /** Runs before creating anything when no registered worktree exists yet. */
  prepare?: () => void;
}): Promise<EnsuredWorktree> {
  const target = resolve(input.target);
  const reuse = async (existing: { branch?: string }, fallbackBranch: string): Promise<EnsuredWorktree> => ({
    path: target,
    branch: existing.branch?.replace(/^refs\/heads\//, '') ?? (await currentBranch(target)) ?? fallbackBranch,
    baseCommit: await gitText(['rev-parse', 'HEAD'], target),
    created: false,
  });
  const existing = (await registeredWorktrees(input.repositoryRoot)).find(w => samePath(w.path, target));
  if (existing && existsSync(target)) return reuse(existing, '');
  input.prepare?.();
  mkdirSync(dirname(target), { recursive: true });
  const lock = join(input.commonDir, 'yapa-worktree-locks', `${input.branchName}.lock`);
  return withFileLock(lock, async () => {
    const again = (await registeredWorktrees(input.repositoryRoot)).find(w => samePath(w.path, target));
    if (again && existsSync(target)) return reuse(again, input.branchName);
    // A session resumed after its clean worktree was reclaimed still has its
    // branch; check that branch out again instead of failing on "-b".
    const branchExists = await runGit(['show-ref', '--verify', '--quiet', `refs/heads/${input.branchName}`], input.repositoryRoot)
      .then(() => true, () => false);
    try {
      if (branchExists) {
        await runGit(['worktree', 'add', target, input.branchName], input.repositoryRoot);
      } else {
        await runGit(['worktree', 'add', '-b', input.branchName, target, input.baseRevision], input.repositoryRoot);
      }
    } catch (e) {
      // A creator outside the lock (an older process, or a person) may have
      // made the checkout; reuse it only when its registration is really there.
      const raced = (await registeredWorktrees(input.repositoryRoot)).find(w => samePath(w.path, target));
      if (!raced || !existsSync(target)) throw e;
      return reuse(raced, input.branchName);
    }
    return {
      path: target,
      branch: input.branchName,
      baseCommit: await gitText(['rev-parse', 'HEAD'], target),
      created: true,
    };
  }, { waitMs: 90_000 });
}

/**
 * Ensure the session has a git worktree in `folder`'s repository.
 *
 * - A folder outside a git repository returns null (sessions without git are
 *   unchanged).
 * - A folder already inside a linked worktree is reused, never nested.
 * - Otherwise a new branch and worktree are created under the repository's
 *   `.agents/worktrees/` pool. An existing registered checkout at that
 *   session's deterministic path is reused.
 */
export async function ensureSessionWorktree(options: {
  folder: string;
  sessionId: string;
  /** Override the checkout pool (defaults to sessionWorktreePool(root)). */
  poolDir?: string;
  /** Local revision to start from (defaults to HEAD). */
  baseRevision?: string;
}): Promise<SessionWorktree | null> {
  const info = await inspectGitCheckout(options.folder);
  if (!info) return null;
  const baseCommitOf = async (path: string) => gitText(['rev-parse', 'HEAD'], path);
  if (info.linked) {
    return {
      path: info.topLevel,
      branch: info.branch ?? '',
      baseCommit: await baseCommitOf(info.topLevel),
      repositoryRoot: info.repositoryRoot,
      created: false,
    };
  }
  const name = sessionWorktreeName(options.sessionId);
  const pool = options.poolDir ? resolve(options.poolDir) : sessionWorktreePool(info.repositoryRoot);
  const target = resolve(pool, name);
  const ignore = join(pool, '.gitignore');
  const made = await ensureWorktreeAt({
    repositoryRoot: info.repositoryRoot,
    commonDir: info.commonDir,
    target,
    branchName: name,
    baseRevision: options.baseRevision ?? 'HEAD',
    prepare: () => {
      mkdirSync(pool, { recursive: true });
      if (!existsSync(ignore)) writeFileSync(ignore, '*\n');
    },
  });
  return {
    path: made.path,
    branch: made.branch,
    baseCommit: made.baseCommit,
    repositoryRoot: info.repositoryRoot,
    created: made.created,
  };
}

/**
 * Remove a session worktree when it is safe to: registered, clean, not
 * locked and not detached. A dirty checkout is retained with its reason; the
 * branch stays in every case. Never force-removes.
 */
export async function cleanupSessionWorktree(options: {
  path: string;
  repositoryRoot: string;
}): Promise<WorktreeCleanupResult> {
  const path = resolve(options.path);
  const root = resolve(options.repositoryRoot);
  if (!existsSync(path)) return { removed: false, reason: 'missing' };
  const registered = (await registeredWorktrees(root)).find(w => samePath(w.path, path));
  if (!registered) return { removed: false, reason: 'not-registered' };
  if (registered.locked) return { removed: false, reason: 'locked' };
  if (registered.detached) return { removed: false, reason: 'detached' };
  const status = await gitText(['status', '--porcelain', '--untracked-files=normal'], path);
  if (status) return { removed: false, reason: 'dirty', detail: status.split(/\r?\n/)[0] };
  try {
    await runGit(['worktree', 'remove', path], root);
    return { removed: true };
  } catch (e) {
    return { removed: false, reason: 'failed', detail: e instanceof Error ? e.message : String(e) };
  }
}

function workspaceCheckoutIgnored(name: string): boolean {
  return name.startsWith('.') || name === 'node_modules';
}

/**
 * The git repositories directly inside a multi-repository workspace folder.
 * Returns [] when the folder itself is inside a git checkout (that checkout
 * owns the session's single-repository worktree) or has no direct sub-repo.
 */
export async function inspectWorkspaceRepositories(folder: string): Promise<WorkspaceRepository[]> {
  if (!folder?.trim() || !existsSync(folder)) return [];
  if (await inspectGitCheckout(folder)) return [];
  let entries: Array<{ name: string; isDirectory(): boolean }>;
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: WorkspaceRepository[] = [];
  for (const entry of entries
    .filter(item => item.isDirectory() && !workspaceCheckoutIgnored(item.name))
    .sort((a, b) => a.name.localeCompare(b.name))) {
    const child = resolve(folder, entry.name);
    const info = await inspectGitCheckout(child);
    if (!info || info.linked || !samePath(info.topLevel, child)) continue;
    out.push({
      name: entry.name,
      path: child,
      repositoryRoot: info.repositoryRoot,
      commonDir: info.commonDir,
      gitDir: info.gitDir,
      ...(info.branch ? { branch: info.branch } : {}),
    });
  }
  return out;
}

/** The deterministic view directory for a session in a multi-repository workspace. */
export function sessionWorkspaceViewRoot(folder: string, sessionId: string): string {
  return join(resolve(folder), '.agents', 'worktrees', sessionWorktreeName(sessionId));
}

async function ensureWorktreeCheckout(
  repositoryRoot: string,
  commonDir: string,
  targetPath: string,
  branchName: string,
): Promise<EnsuredWorktree> {
  return ensureWorktreeAt({
    repositoryRoot,
    commonDir,
    target: targetPath,
    branchName,
    baseRevision: 'HEAD',
  });
}

/**
 * Create or reuse this session's own worktree for every repository in a
 * multi-repository workspace. Concurrent sessions get distinct view
 * directories and branches, while each view contains all sibling repositories.
 * Returns null when the folder is not such a workspace.
 */
export async function ensureWorkspaceSessionView(options: {
  folder: string;
  sessionId: string;
}): Promise<SessionWorkspaceView | null> {
  const repositories = await inspectWorkspaceRepositories(options.folder);
  if (!repositories.length) return null;
  const branchName = sessionWorktreeName(options.sessionId);
  const workspaceFolder = resolve(options.folder);
  const viewRoot = sessionWorkspaceViewRoot(workspaceFolder, options.sessionId);
  const existed = existsSync(viewRoot);
  mkdirSync(viewRoot, { recursive: true });
  const views: SessionWorkspaceRepositoryView[] = [];
  let createdAny = false;
  for (const repository of repositories) {
    const made = await ensureWorktreeCheckout(
      repository.repositoryRoot,
      repository.commonDir,
      join(viewRoot, repository.name),
      branchName,
    );
    createdAny = createdAny || made.created;
    const info = await inspectGitCheckout(made.path);
    views.push({
      name: repository.name,
      path: made.path,
      branch: made.branch,
      baseCommit: made.baseCommit,
      repositoryRoot: repository.repositoryRoot,
      commonDir: info?.commonDir ?? repository.commonDir,
      gitDir: info?.gitDir ?? join(repository.commonDir, 'worktrees', branchName),
      created: made.created,
    });
  }
  return {
    path: viewRoot,
    workspaceFolder,
    repositories: views,
    created: !existed || createdAny,
  };
}

/**
 * Remove a session's multi-repository worktree view when every repository
 * worktree in it is clean and safe to remove. Branches are kept.
 */
export async function cleanupWorkspaceSessionView(options: {
  path: string;
  repositories: Array<{ path: string; repositoryRoot: string }>;
}): Promise<WorktreeCleanupResult> {
  const viewRoot = resolve(options.path);
  let retained: WorktreeCleanupResult | undefined;
  for (const repository of options.repositories) {
    const result = await cleanupSessionWorktree({
      path: repository.path,
      repositoryRoot: repository.repositoryRoot,
    });
    if (!result.removed && result.reason !== 'missing' && result.reason !== 'not-registered') {
      retained = retained ?? result;
    }
  }
  if (retained) return retained;
  try {
    if (existsSync(viewRoot)) {
      const remaining = readdirSync(viewRoot);
      if (remaining.length) return { removed: false, reason: 'dirty', detail: `left in the session view: ${remaining.join(', ')}` };
      rmdirSync(viewRoot);
    }
    return { removed: true };
  } catch (e) {
    return { removed: false, reason: 'failed', detail: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * Whether a session worktree holds changes that have not been integrated:
 * uncommitted/untracked files, or a HEAD that moved past the recorded base
 * commit. A missing worktree or a git failure counts as having changes, so a
 * completion guard errs on the side of requiring integration.
 */
export async function worktreeHasChangesSinceBase(worktreePath: string, baseCommit?: string): Promise<boolean> {
  if (!existsSync(worktreePath)) return false;
  let status: string;
  try {
    status = await gitText(['status', '--porcelain', '--untracked-files=normal'], worktreePath);
  } catch {
    return true;
  }
  if (status) return true;
  if (!baseCommit) return false;
  try {
    return (await gitText(['rev-parse', 'HEAD'], worktreePath)) !== baseCommit;
  } catch {
    return true;
  }
}
