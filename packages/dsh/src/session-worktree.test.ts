import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createConfig, ensureSessionWorktree, readSessionWorktreeRecord, recordWorkspaceGrant, resetConfig, sessionWorktreeName, setConfig,
} from '@yapa/core';
import { SessionWorktreeManager } from './session-worktree.js';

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

function makeCtx(services: Record<string, any> = {}) {
  const handlers: Record<string, Function> = {};
  return {
    ctx: {
      on: (name: string, fn: Function) => { handlers[name] = fn; return () => undefined; },
      get: (name: string) => services[name],
    } as any,
    handlers,
  };
}

function agent(id: string, folder: string, extraHeader: Record<string, unknown> = {}) {
  return { id, session: { header: { cwd: folder, ...extraHeader } } } as any;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-dsh-worktree-'));
  repo = join(root, 'repo');
  initRepo(repo);
  setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_LOCAL_STORE_PATH: join(root, 'store') }));
});

afterEach(() => {
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

describe('DSH session worktrees', () => {
  it('leaves sessions outside git untouched', async () => {
    const plain = join(root, 'plain');
    mkdirSync(plain);
    const { ctx } = makeCtx();
    const manager = new SessionWorktreeManager(ctx);
    await manager.ensure(agent('session-plain', plain));
    expect(manager.contextLines('session-plain')).toEqual([]);
  });

  it('moves a git session into a new worktree via the working-directory service', async () => {
    const set = async (_agent: any, path: string) => { movedTo = path; return path; };
    let movedTo = '';
    const { ctx } = makeCtx({ workingDirectory: { get: () => repo, set } });
    const manager = new SessionWorktreeManager(ctx);
    const session = agent('session-fallback', repo);
    await manager.ensure(session);
    const name = sessionWorktreeName('session-fallback');
    const expected = join(repo, '.agents', 'worktrees', name);
    expect(movedTo).toBe(expected);
    expect(existsSync(expected)).toBe(true);
    expect(readSessionWorktreeRecord('session-fallback')).toMatchObject({
      path: expected, branch: name, repositoryRoot: repo,
    });
    const lines = manager.contextLines('session-fallback');
    expect(lines.join('\n')).toContain(expected);
    expect(lines.join('\n')).toContain(name);
    // A later step does not create a second worktree or move the session again.
    movedTo = '';
    await manager.ensure(session);
    expect(movedTo).toBe('');
    expect(git(['worktree', 'list', '--porcelain']).split('\n').filter(l => l.startsWith('worktree '))).toHaveLength(2);
  });

  it('prefers the host worktree service when it is available', async () => {
    const name = sessionWorktreeName('session-host');
    const path = join(repo, '.agents', 'worktrees', name);
    const create = async () => ({ path, branch: name, baseCommit: 'abc', repositoryRoot: repo });
    const { ctx } = makeCtx({ worktrees: { create } });
    const manager = new SessionWorktreeManager(ctx);
    await manager.ensure(agent('session-host', repo));
    expect(manager.contextLines('session-host').join('\n')).toContain(path);
    expect(readSessionWorktreeRecord('session-host')).toMatchObject({ path, branch: name });
  });

  it('skips subagents and sessions already in a non-YAPA worktree', async () => {
    const { ctx } = makeCtx();
    const manager = new SessionWorktreeManager(ctx);
    await manager.ensure(agent('session-sub', repo, { origin: 'subagent' }));
    expect(manager.contextLines('session-sub')).toEqual([]);
    const other = await ensureSessionWorktree({ folder: repo, sessionId: 'someone-else' });
    await manager.ensure(agent('session-other', other!.path));
    expect(manager.contextLines('session-other')).toEqual([]);
  });

  it('adopts an existing YAPA worktree on resume and cleans it at session end', async () => {
    const { ctx } = makeCtx();
    const manager = new SessionWorktreeManager(ctx);
    const made = await ensureSessionWorktree({ folder: repo, sessionId: 'session-resume' });
    await manager.ensure(agent('session-resume', made!.path));
    expect(manager.contextLines('session-resume').join('\n')).toContain(made!.path);
    const result = await manager.cleanup('session-resume');
    expect(result).toEqual({ removed: true });
    expect(existsSync(made!.path)).toBe(false);
    expect(readSessionWorktreeRecord('session-resume')).toBeNull();
  });

  it('isolates two DSH sessions and never cleans another session\'s worktree', async () => {
    const { ctx } = makeCtx({
      workingDirectory: { get: (session: any) => session.header.cwd, set: async (_a: any, path: string) => path },
    });
    const a = new SessionWorktreeManager(ctx);
    const b = new SessionWorktreeManager(ctx);
    await a.ensure(agent('session-a', repo));
    await b.ensure(agent('session-b', repo));
    const pathA = readSessionWorktreeRecord('session-a')!.path;
    const pathB = readSessionWorktreeRecord('session-b')!.path;
    expect(pathA).not.toBe(pathB);
    expect(a.contextLines('session-a').join('\n')).toContain(pathA);
    expect(b.contextLines('session-b').join('\n')).toContain(pathB);
    // A third session started inside session-a's checkout must not adopt or clean it.
    const c = new SessionWorktreeManager(ctx);
    await c.ensure(agent('session-c', pathA));
    expect(c.contextLines('session-c')).toEqual([]);
    expect(await c.cleanup('session-c')).toBeNull();
    // A disposed skipped session must not adopt the foreign worktree on re-ensure.
    await c.ensure(agent('session-c', pathA));
    expect(c.contextLines('session-c')).toEqual([]);
    // Ending session-a removes only its own checkout.
    expect(await a.cleanup('session-a')).toEqual({ removed: true });
    expect(existsSync(pathA)).toBe(false);
    expect(existsSync(pathB)).toBe(true);
    expect(await b.cleanup('session-b')).toEqual({ removed: true });
  });

  it('shares one manager across concurrent sessions without cross-cleaning', async () => {
    const { ctx } = makeCtx({
      workingDirectory: { get: (session: any) => session.header.cwd, set: async (_a: any, path: string) => path },
    });
    const manager = new SessionWorktreeManager(ctx);
    await manager.ensure(agent('session-x', repo));
    await manager.ensure(agent('session-y', repo));
    const x = readSessionWorktreeRecord('session-x')!.path;
    const y = readSessionWorktreeRecord('session-y')!.path;
    expect(x).not.toBe(y);
    expect(await manager.cleanup('session-x')).toEqual({ removed: true });
    expect(existsSync(x)).toBe(false);
    expect(existsSync(y)).toBe(true);
    expect(manager.contextLines('session-y').join('\n')).toContain(y);
    expect(await manager.cleanup('session-y')).toEqual({ removed: true });
  });

  it('retains a dirty worktree and its record at session end', async () => {
    const { ctx } = makeCtx();
    const manager = new SessionWorktreeManager(ctx);
    const made = await ensureSessionWorktree({ folder: repo, sessionId: 'session-dirty' });
    writeFileSync(join(made!.path, 'notes.txt'), 'uncommitted\n');
    await manager.ensure(agent('session-dirty', made!.path));
    const result = await manager.cleanup('session-dirty');
    expect(result).toMatchObject({ removed: false, reason: 'dirty' });
    expect(existsSync(made!.path)).toBe(true);
    expect(readSessionWorktreeRecord('session-dirty')).toMatchObject({ path: made!.path });
  });

  it('reports a worktree failure visibly without throwing', async () => {
    const set = async () => { throw new Error('sandbox denied'); };
    const { ctx } = makeCtx({ workingDirectory: { get: () => repo, set } });
    const manager = new SessionWorktreeManager(ctx);
    await manager.ensure(agent('session-fail', repo));
    expect(manager.contextLines('session-fail').join('\n')).toMatch(/could not create a separate worktree.*sandbox denied/);
  });

  it('registers pre-step and disposal handlers', async () => {
    const { ctx, handlers } = makeCtx({ workingDirectory: { get: () => repo, set: async (_a: any, path: string) => path } });
    const manager = new SessionWorktreeManager(ctx);
    manager.register();
    expect(typeof handlers['agent/pre-step']).toBe('function');
    expect(typeof handlers['session/disposed']).toBe('function');
    let seen = '';
    const next = async () => {
      seen = manager.contextLines('session-hook').join('\n');
      return { kind: 'enter' as const };
    };
    expect(await handlers['agent/pre-step']({ agent: agent('session-hook', repo) }, next)).toEqual({ kind: 'enter' });
    expect(seen).toContain('.agents/worktrees');
    expect(manager.contextLines('session-hook').join('\n')).toContain('.agents/worktrees');
    // The registry file is readable by the cleanup path.
    const record = readSessionWorktreeRecord('session-hook');
    expect(record?.path).toContain('.agents/worktrees');
  });

  it('declares the shared git dir writable for the live session and disposes it at cleanup', async () => {
    const made = await ensureSessionWorktree({ folder: repo, sessionId: 'session-access' });
    const registrations: Array<{ session: unknown; directory: string }> = [];
    const disposers: Array<ReturnType<typeof vi.fn>> = [];
    const sandboxPolicy = {
      resolve: () => ({ mode: 'workspace-write', workspaceRoot: made!.path, additionalWritableRoots: [] }),
      registerWritableRoot: (session: unknown, directory: string) => {
        registrations.push({ session, directory });
        const dispose = vi.fn();
        disposers.push(dispose);
        return dispose;
      },
    };
    const { ctx } = makeCtx({ sandboxPolicy });
    const manager = new SessionWorktreeManager(ctx);
    const session = agent('session-access', made!.path);
    await manager.ensure(session);
    await manager.ensure(session);
    expect(registrations.map(r => r.directory)).toEqual([
      realpathSync(made!.path),
      realpathSync(join(repo, '.git')),
    ]);
    expect(registrations.every(r => r.session === session.session)).toBe(true);
    expect(await manager.cleanup('session-access')).toEqual({ removed: true });
    expect(disposers.every(dispose => dispose.mock.calls.length === 1)).toBe(true);
  });

  it('also declares the worktree directory when the session workspace does not cover it', async () => {
    const made = await ensureSessionWorktree({ folder: repo, sessionId: 'session-cross-workspace' });
    const registrations: string[] = [];
    const sandboxPolicy = {
      resolve: () => ({
        mode: 'workspace-write',
        workspaceRoot: join(root, 'unrelated-workspace'),
        additionalWritableRoots: [],
      }),
      registerWritableRoot: (_session: unknown, directory: string) => {
        registrations.push(directory);
        return () => undefined;
      },
    };
    const { ctx } = makeCtx({ sandboxPolicy });
    const manager = new SessionWorktreeManager(ctx);
    await manager.ensure(agent('session-cross-workspace', made!.path));
    expect(registrations).toEqual(expect.arrayContaining([
      realpathSync(made!.path),
      realpathSync(join(repo, '.git')),
    ]));
  });

  it('gives each session its own multi-repository view and inherits the workspace grant', async () => {
    const projects = join(root, 'projects');
    const workspace = join(projects, 'drasil');
    const repoA = join(workspace, 'repo-a');
    const repoB = join(workspace, 'repo-b');
    const shared = join(workspace, 'shared');
    initRepo(repoA);
    initRepo(repoB);
    mkdirSync(shared);
    const scopeFile = join(root, 'scope.json');
    writeFileSync(scopeFile, JSON.stringify({ project_roots: [projects] }));
    setConfig(createConfig({
      YAPA_USERNAME: 'tester',
      YAPA_LOCAL_STORE_PATH: join(root, 'store-multi'),
      YAPA_SCOPE_FILE: scopeFile,
    }));
    recordWorkspaceGrant({
      workspace: 'project-drasil',
      writable_roots: [shared],
      approved_by: 'tester',
    });
    const moved: string[] = [];
    const registrations: Array<{ session: unknown; directory: string }> = [];
    const sandboxPolicy = {
      resolve: ({ session }: any) => ({ mode: 'workspace-write', workspaceRoot: session.header.cwd, additionalWritableRoots: [] }),
      registerWritableRoot: (session: unknown, directory: string) => {
        registrations.push({ session, directory });
        return () => undefined;
      },
    };
    const { ctx } = makeCtx({
      workingDirectory: { get: () => workspace, set: async (_agent: any, path: string) => { moved.push(path); return path; } },
      sandboxPolicy,
    });
    const manager = new SessionWorktreeManager(ctx);
    const first = agent('session-view-one', workspace);
    const second = agent('session-view-two', workspace);
    await manager.ensure(first);
    await manager.ensure(second);
    expect(moved).toHaveLength(2);
    expect(moved[0]).not.toBe(moved[1]);
    for (const view of moved) {
      expect(existsSync(join(view, 'repo-a', 'README.md'))).toBe(true);
      expect(existsSync(join(view, 'repo-b', 'README.md'))).toBe(true);
    }
    const sharedGrant = realpathSync(shared);
    expect(registrations.filter(row => row.directory === sharedGrant).map(row => row.session)).toEqual([
      first.session,
      second.session,
    ]);
    expect(manager.contextLines('session-view-one').join('\n')).toContain('Multi-repository workspace view');
    expect(readSessionWorktreeRecord('session-view-one')?.repositories?.map(row => row.name)).toEqual(['repo-a', 'repo-b']);

    // Resuming from the view itself resolves back to the workspace folder and
    // reuses the view without moving the session again.
    const resumedMoves: string[] = [];
    const { ctx: resumeCtx } = makeCtx({
      workingDirectory: {
        get: (sessionAgent: any) => sessionAgent.session.header.cwd,
        set: async (_agent: any, path: string) => { resumedMoves.push(path); return path; },
      },
      sandboxPolicy,
    });
    const resumed = new SessionWorktreeManager(resumeCtx);
    await resumed.ensure(agent('session-view-one', moved[0]));
    expect(resumedMoves).toEqual([]);
    expect(resumed.contextLines('session-view-one').join('\n')).toContain(moved[0]);

    // Cleanup removes a clean multi-repository view and retains one with a
    // dirty repository, leaving its record for the user.
    expect(await manager.cleanup('session-view-one')).toEqual({ removed: true });
    expect(existsSync(moved[0])).toBe(false);
    expect(readSessionWorktreeRecord('session-view-one')).toBeNull();
    const dirtyRecord = readSessionWorktreeRecord('session-view-two');
    expect(dirtyRecord?.repositories?.map(row => row.name)).toEqual(['repo-a', 'repo-b']);
    writeFileSync(join(dirtyRecord!.repositories!.find(row => row.name === 'repo-a')!.path, 'dirty.txt'), 'uncommitted\n');
    expect(await manager.cleanup('session-view-two')).toMatchObject({ removed: false, reason: 'dirty' });
    expect(existsSync(moved[1])).toBe(true);
    expect(readSessionWorktreeRecord('session-view-two')).not.toBeNull();
  });
});
