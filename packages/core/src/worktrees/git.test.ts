import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cleanupWorkspaceSessionView,
  cleanupSessionWorktree,
  ensureSessionWorktree,
  ensureWorkspaceSessionView,
  inspectWorkspaceRepositories,
  inspectGitCheckout,
  sessionWorktreeName,
} from './git.js';

let root: string;
let repo: string;

function git(args: string[], cwd = repo): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(['init', '-q'], dir);
  git(['config', 'user.email', 'test@example.com'], dir);
  git(['config', 'user.name', 'Test'], dir);
  writeFileSync(join(dir, 'README.md'), 'hello\n');
  git(['add', 'README.md'], dir);
  git(['commit', '-q', '-m', 'initial'], dir);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-worktree-'));
  repo = join(root, 'repo');
  initRepo(repo);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('session git worktrees', () => {
  it('names worktrees deterministically and safely per session', () => {
    const id = 'session-3a27ff97-ef3f-4bef-a36d-3a298990a73d';
    expect(sessionWorktreeName(id)).toMatch(/^yapa-3a27ff97-[0-9a-f]{8}$/);
    expect(sessionWorktreeName(id)).toBe(sessionWorktreeName(id));
    expect(sessionWorktreeName(id)).not.toBe(sessionWorktreeName('session-3a27ff97-ef3f-4bef-a36d-3a298990a73e'));
    expect(sessionWorktreeName('/tmp/a b\\c')).toMatch(/^yapa-[0-9a-f]{8}$/);
    expect(() => sessionWorktreeName('  ')).toThrow(/session id/);
  });

  it('treats a non-git folder as having no worktree', async () => {
    const plain = join(root, 'plain');
    mkdirSync(plain);
    expect(await inspectGitCheckout(plain)).toBeNull();
    expect(await ensureSessionWorktree({ folder: plain, sessionId: 's1' })).toBeNull();
    expect(await inspectGitCheckout(join(root, 'missing'))).toBeNull();
  });

  it('creates a distinct worktree and branch per session without touching the source checkout', async () => {
    const headBefore = git(['rev-parse', 'HEAD']);
    const first = await ensureSessionWorktree({ folder: repo, sessionId: 'session-one' });
    const second = await ensureSessionWorktree({ folder: repo, sessionId: 'session-two' });
    expect(first).toMatchObject({ created: true, repositoryRoot: repo });
    expect(second).toMatchObject({ created: true, repositoryRoot: repo });
    expect(first!.path).not.toBe(second!.path);
    expect(first!.branch).not.toBe(second!.branch);
    expect(git(['rev-parse', 'HEAD'])).toBe(headBefore);
    expect(git(['status', '--porcelain'])).toBe('');
    expect(existsSync(join(repo, '.agents', 'worktrees', '.gitignore'))).toBe(true);
    expect(git(['worktree', 'list', '--porcelain']).split('\n').filter(l => l.startsWith('worktree '))).toHaveLength(3);
    expect(first!.branch).toMatch(/^yapa-/);
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], first!.path)).toBe(first!.branch);
  });

  it('reuses a session worktree instead of nesting one', async () => {
    const made = await ensureSessionWorktree({ folder: repo, sessionId: 'session-reuse' });
    const again = await ensureSessionWorktree({ folder: made!.path, sessionId: 'session-reuse' });
    expect(again).toMatchObject({ path: made!.path, branch: made!.branch, created: false, repositoryRoot: repo });
    const same = await ensureSessionWorktree({ folder: repo, sessionId: 'session-reuse' });
    expect(same).toMatchObject({ path: made!.path, branch: made!.branch, created: false });
    expect(git(['worktree', 'list', '--porcelain']).split('\n').filter(l => l.startsWith('worktree '))).toHaveLength(2);
  });

  it('removes a clean worktree and keeps the branch', async () => {
    const made = await ensureSessionWorktree({ folder: repo, sessionId: 'session-clean' });
    const result = await cleanupSessionWorktree({ path: made!.path, repositoryRoot: repo });
    expect(result).toEqual({ removed: true });
    expect(existsSync(made!.path)).toBe(false);
    expect(git(['branch', '--list', made!.branch])).toBe(made!.branch);
  });

  it('re-creates a reclaimed worktree on the same session branch', async () => {
    const made = await ensureSessionWorktree({ folder: repo, sessionId: 'session-again' });
    writeFileSync(join(made!.path, 'file.txt'), 'committed\n');
    git(['add', 'file.txt'], made!.path);
    git(['commit', '-q', '-m', 'session work'], made!.path);
    await cleanupSessionWorktree({ path: made!.path, repositoryRoot: repo });
    const again = await ensureSessionWorktree({ folder: repo, sessionId: 'session-again' });
    expect(again).toMatchObject({ path: made!.path, branch: made!.branch, created: true });
    expect(git(['log', '--oneline', '-1'], again!.path)).toContain('session work');
  });

  it('retains a worktree with uncommitted or untracked changes', async () => {
    const made = await ensureSessionWorktree({ folder: repo, sessionId: 'session-dirty' });
    writeFileSync(join(made!.path, 'scratch.txt'), 'not committed\n');
    const result = await cleanupSessionWorktree({ path: made!.path, repositoryRoot: repo });
    expect(result).toMatchObject({ removed: false, reason: 'dirty' });
    expect(existsSync(made!.path)).toBe(true);
    expect(git(['status', '--porcelain'], made!.path)).toContain('scratch.txt');
  });

  it('reports a missing or unregistered path without removing anything', async () => {
    expect(await cleanupSessionWorktree({ path: join(root, 'gone'), repositoryRoot: repo })).toEqual({ removed: false, reason: 'missing' });
    const unrelated = join(root, 'unrelated');
    mkdirSync(unrelated);
    expect(await cleanupSessionWorktree({ path: unrelated, repositoryRoot: repo })).toEqual({ removed: false, reason: 'not-registered' });
  });

  it('creates separate worktrees for concurrent sessions without interfering', async () => {
    const ids = ['concurrent-a', 'concurrent-b', 'concurrent-c'];
    const made = await Promise.all(ids.map(sessionId => ensureSessionWorktree({ folder: repo, sessionId })));
    expect(new Set(made.map(w => w!.path)).size).toBe(ids.length);
    expect(new Set(made.map(w => w!.branch)).size).toBe(ids.length);
    expect(made.every(w => w!.created && existsSync(w!.path))).toBe(true);
    // Each checkout can change its own files without touching another's.
    writeFileSync(join(made[0]!.path, 'only-a.txt'), 'a\n');
    expect(existsSync(join(made[1]!.path, 'only-a.txt'))).toBe(false);
    expect(git(['status', '--porcelain'], made[0]!.path)).toContain('only-a.txt');
    expect(git(['status', '--porcelain'], made[1]!.path)).toBe('');
  });

  it('converges when two callers ensure the same session worktree at once', async () => {
    const [first, second] = await Promise.all([
      ensureSessionWorktree({ folder: repo, sessionId: 'same-session' }),
      ensureSessionWorktree({ folder: repo, sessionId: 'same-session' }),
    ]);
    expect(first!.path).toBe(second!.path);
    expect(first!.branch).toBe(second!.branch);
    expect([first!.created, second!.created].sort()).toEqual([false, true]);
    expect(git(['worktree', 'list', '--porcelain']).split('\n').filter(l => l.startsWith('worktree '))).toHaveLength(2);
  });

  it('rejects with the git error instead of falling back when the checkout path is occupied', async () => {
    const name = sessionWorktreeName('session-occupied');
    const target = join(repo, '.agents', 'worktrees', name);
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'occupied.txt'), 'not a git worktree\n');
    await expect(ensureSessionWorktree({ folder: repo, sessionId: 'session-occupied' })).rejects.toThrow(/already exists/);
    expect(git(['worktree', 'list', '--porcelain']).split('\n').filter(l => l.startsWith('worktree '))).toHaveLength(1);
    expect(await inspectGitCheckout(repo)).toMatchObject({ linked: false, topLevel: repo });
  });

  it('cleaning one session worktree leaves the other session worktree intact', async () => {
    const a = await ensureSessionWorktree({ folder: repo, sessionId: 'pair-a' });
    const b = await ensureSessionWorktree({ folder: repo, sessionId: 'pair-b' });
    expect(await cleanupSessionWorktree({ path: a!.path, repositoryRoot: repo })).toEqual({ removed: true });
    expect(existsSync(a!.path)).toBe(false);
    expect(existsSync(b!.path)).toBe(true);
    expect(await cleanupSessionWorktree({ path: b!.path, repositoryRoot: repo })).toEqual({ removed: true });
  });

  it('retains locked and detached worktrees', async () => {
    const locked = await ensureSessionWorktree({ folder: repo, sessionId: 'session-locked' });
    git(['worktree', 'lock', locked!.path]);
    expect(await cleanupSessionWorktree({ path: locked!.path, repositoryRoot: repo })).toMatchObject({ removed: false, reason: 'locked' });
    git(['worktree', 'unlock', locked!.path]);
    expect(await cleanupSessionWorktree({ path: locked!.path, repositoryRoot: repo })).toEqual({ removed: true });
    const detached = await ensureSessionWorktree({ folder: repo, sessionId: 'session-detached' });
    git(['checkout', '--detach', '-q'], detached!.path);
    expect(await cleanupSessionWorktree({ path: detached!.path, repositoryRoot: repo })).toMatchObject({ removed: false, reason: 'detached' });
  });

  it('inspects the main checkout and a linked worktree', async () => {
    const main = await inspectGitCheckout(repo);
    expect(main).toMatchObject({
      topLevel: repo,
      repositoryRoot: repo,
      linked: false,
      commonDir: join(repo, '.git'),
    });
    expect(main?.gitDir).toBe(join(repo, '.git'));
    expect(main?.branch).toBeTruthy();
    const made = await ensureSessionWorktree({ folder: repo, sessionId: 'session-inspect' });
    const linked = await inspectGitCheckout(made!.path);
    expect(linked).toMatchObject({ topLevel: made!.path, repositoryRoot: repo, linked: true, branch: made!.branch });
    expect(linked?.commonDir).toBe(join(repo, '.git'));
    expect(linked?.gitDir).toContain(join(repo, '.git', 'worktrees'));
  });

  it('gives each session its own worktree view in a multi-repository workspace', async () => {
    const workspace = join(root, 'drasil');
    const repoA = join(workspace, 'repo-a');
    const repoB = join(workspace, 'repo-b');
    initRepo(repoA);
    initRepo(repoB);
    expect((await inspectWorkspaceRepositories(workspace)).map(repository => repository.name)).toEqual(['repo-a', 'repo-b']);
    expect(await ensureWorkspaceSessionView({ folder: repo, sessionId: 'single' })).toBeNull();

    const first = await ensureWorkspaceSessionView({ folder: workspace, sessionId: 'session-multi-one' });
    const second = await ensureWorkspaceSessionView({ folder: workspace, sessionId: 'session-multi-two' });
    expect(first).toMatchObject({ workspaceFolder: workspace, created: true });
    expect(first!.repositories.map(repository => repository.name)).toEqual(['repo-a', 'repo-b']);
    expect(second!.repositories.map(repository => repository.name)).toEqual(['repo-a', 'repo-b']);
    expect(first!.path).not.toBe(second!.path);
    expect(first!.repositories[0].path).not.toBe(second!.repositories[0].path);
    expect(git(['status', '--porcelain'], repoA)).toBe('');
    expect(git(['status', '--porcelain'], repoB)).toBe('');
    expect(existsSync(join(first!.path, 'repo-a', 'README.md'))).toBe(true);
    expect(existsSync(join(first!.path, 'repo-b', 'README.md'))).toBe(true);
    expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], first!.repositories[0].path)).toBe(first!.repositories[0].branch);
    const again = await ensureWorkspaceSessionView({ folder: workspace, sessionId: 'session-multi-one' });
    expect(again!.repositories.map(repository => repository.path)).toEqual(first!.repositories.map(repository => repository.path));
    expect(again!.repositories.every(repository => !repository.created)).toBe(true);
    expect(again!.repositories.map(repository => repository.branch)).toEqual(first!.repositories.map(repository => repository.branch));
    expect(again!.repositories.every(repository => repository.branch.length > 0)).toBe(true);
    expect(await cleanupWorkspaceSessionView({
      path: first!.path,
      repositories: first!.repositories.map(repository => ({
        path: repository.path,
        repositoryRoot: repository.repositoryRoot,
      })),
    })).toEqual({ removed: true });
    expect(existsSync(first!.path)).toBe(false);
    expect(existsSync(second!.path)).toBe(true);
  });

  it('keeps a multi-repository view when one repository worktree is dirty', async () => {
    const workspace = join(root, 'drasil-dirty');
    initRepo(join(workspace, 'repo-a'));
    initRepo(join(workspace, 'repo-b'));
    const view = await ensureWorkspaceSessionView({ folder: workspace, sessionId: 'session-multi-dirty' });
    writeFileSync(join(view!.repositories[0].path, 'notes.txt'), 'keep me\n');
    const result = await cleanupWorkspaceSessionView({
      path: view!.path,
      repositories: view!.repositories.map(repository => ({
        path: repository.path,
        repositoryRoot: repository.repositoryRoot,
      })),
    });
    expect(result).toMatchObject({ removed: false, reason: 'dirty' });
    expect(existsSync(view!.repositories[0].path)).toBe(true);
    expect(existsSync(view!.path)).toBe(true);
  });

  it('converges when two callers ensure the same multi-repository view at once', async () => {
    const workspace = join(root, 'drasil-race');
    const repoA = join(workspace, 'repo-a');
    const repoB = join(workspace, 'repo-b');
    initRepo(repoA);
    initRepo(repoB);
    const [first, second] = await Promise.all([
      ensureWorkspaceSessionView({ folder: workspace, sessionId: 'same-view' }),
      ensureWorkspaceSessionView({ folder: workspace, sessionId: 'same-view' }),
    ]);
    expect(first!.path).toBe(second!.path);
    expect(first!.repositories.map(repository => repository.path)).toEqual(second!.repositories.map(repository => repository.path));
    expect(first!.repositories.map(repository => repository.branch)).toEqual(second!.repositories.map(repository => repository.branch));
    for (const repository of [repoA, repoB]) {
      expect(git(['worktree', 'list', '--porcelain'], repository).split('\n').filter(l => l.startsWith('worktree '))).toHaveLength(2);
    }
    expect(await cleanupWorkspaceSessionView({
      path: first!.path,
      repositories: first!.repositories.map(repository => ({
        path: repository.path,
        repositoryRoot: repository.repositoryRoot,
      })),
    })).toEqual({ removed: true });
  });
});
