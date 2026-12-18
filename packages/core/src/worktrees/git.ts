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
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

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
  return { topLevel: resolve(topLevel), repositoryRoot: resolve(repositoryRoot), linked, ...(branch ? { branch } : {}) };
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
  const existing = (await registeredWorktrees(info.repositoryRoot)).find(w => samePath(w.path, target));
  if (existing && existsSync(target)) {
    return {
      path: target,
      branch: existing.branch?.replace(/^refs\/heads\//, '') ?? (await currentBranch(target)) ?? '',
      baseCommit: await baseCommitOf(target),
      repositoryRoot: info.repositoryRoot,
      created: false,
    };
  }
  mkdirSync(pool, { recursive: true });
  const ignore = join(pool, '.gitignore');
  if (!existsSync(ignore)) writeFileSync(ignore, '*\n');
  // A session resumed after its clean worktree was reclaimed still has its
  // branch; check that branch out again instead of failing on "-b".
  const branchExists = await runGit(['show-ref', '--verify', '--quiet', `refs/heads/${name}`], info.repositoryRoot)
    .then(() => true, () => false);
  try {
    if (branchExists) {
      await runGit(['worktree', 'add', target, name], info.repositoryRoot);
    } else {
      await runGit(['worktree', 'add', '-b', name, target, options.baseRevision ?? 'HEAD'], info.repositoryRoot);
    }
  } catch (e) {
    // Another process for the same session may have just created it.
    const raced = (await registeredWorktrees(info.repositoryRoot)).find(w => samePath(w.path, target));
    if (!raced || !existsSync(target)) throw e;
    return {
      path: target,
      branch: raced.branch?.replace(/^refs\/heads\//, '') ?? (await currentBranch(target)) ?? name,
      baseCommit: await baseCommitOf(target),
      repositoryRoot: info.repositoryRoot,
      created: false,
    };
  }
  return {
    path: target,
    branch: name,
    baseCommit: await baseCommitOf(target),
    repositoryRoot: info.repositoryRoot,
    created: true,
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
