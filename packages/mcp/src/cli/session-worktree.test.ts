import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createConfig, createLocalStore, readSessionWorktreeRecord, resetConfig, resetStore, sessionWorktreeName, setConfig, setStore,
} from '@yapa/core';
import { sessionEnd, sessionStart } from './hooks.js';

let root: string;
let repo: string;
let out = '';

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

async function capture(run: () => Promise<void>): Promise<Record<string, any>> {
  out = '';
  const original = process.stdout.write.bind(process.stdout);
  (process.stdout as any).write = (chunk: any) => { out += String(chunk); return true; };
  try {
    await run();
  } finally {
    (process.stdout as any).write = original;
  }
  return out.trim() ? JSON.parse(out) : {};
}

function start(sessionId: string, folder: string, source: 'startup' | 'resume' | 'compact' = 'startup') {
  return capture(() => sessionStart({ session_id: sessionId, cwd: folder, source }));
}

function end(sessionId: string, folder: string) {
  return capture(() => sessionEnd({ session_id: sessionId, cwd: folder }));
}

function contextOf(payload: Record<string, any>): string {
  return String(payload?.hookSpecificOutput?.additionalContext ?? '');
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-hook-worktree-'));
  repo = join(root, 'repo');
  initRepo(repo);
  const scopeFile = join(root, 'scope.json');
  writeFileSync(scopeFile, JSON.stringify({ project_roots: [root] }));
  setStore(createLocalStore(join(root, 'store')));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_LOCAL_STORE_PATH: join(root, 'store'),
    YAPA_SCOPE_FILE: scopeFile,
    YAPA_SYNC_ENABLED: 'false',
  }));
});

afterEach(() => {
  resetStore();
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

describe('Claude Code session worktrees', () => {
  it('creates a worktree at session start, names it in context, and removes it at session end', async () => {
    const payload = await start('claude-clean', repo);
    const text = contextOf(payload);
    const name = sessionWorktreeName('claude-clean');
    const path = join(repo, '.agents', 'worktrees', name);
    expect(text).toContain('## Session worktree');
    expect(text).toContain(path);
    expect(text).toContain(name);
    expect(existsSync(path)).toBe(true);
    expect(readSessionWorktreeRecord('claude-clean')).toMatchObject({ path, branch: name });
    await end('claude-clean', repo);
    expect(existsSync(path)).toBe(false);
    expect(readSessionWorktreeRecord('claude-clean')).toBeNull();
    expect(git(['branch', '--list', name])).toBe(name);
  });

  it('reuses the worktree on resume and on compaction', async () => {
    await start('claude-resume', repo);
    const resumed = await start('claude-resume', repo, 'resume');
    expect(contextOf(resumed)).toContain(sessionWorktreeName('claude-resume'));
    const compacted = await start('claude-resume', repo, 'compact');
    expect(contextOf(compacted)).toContain(sessionWorktreeName('claude-resume'));
    expect(git(['worktree', 'list', '--porcelain']).split('\n').filter(l => l.startsWith('worktree '))).toHaveLength(2);
    await end('claude-resume', repo);
  });

  it('retains a worktree with uncommitted work and its record at session end', async () => {
    await start('claude-dirty', repo);
    const path = join(repo, '.agents', 'worktrees', sessionWorktreeName('claude-dirty'));
    writeFileSync(join(path, 'notes.txt'), 'uncommitted\n');
    await end('claude-dirty', repo);
    expect(existsSync(path)).toBe(true);
    expect(readSessionWorktreeRecord('claude-dirty')).toMatchObject({ path });
  });

  it('gives two Claude Code sessions separate worktrees and cleans only the ending one', async () => {
    await start('claude-one', repo);
    await start('claude-two', repo);
    const one = readSessionWorktreeRecord('claude-one')!;
    const two = readSessionWorktreeRecord('claude-two')!;
    expect(one.path).not.toBe(two.path);
    expect(one.branch).not.toBe(two.branch);
    expect(existsSync(one.path)).toBe(true);
    expect(existsSync(two.path)).toBe(true);
    await end('claude-one', repo);
    expect(existsSync(one.path)).toBe(false);
    expect(existsSync(two.path)).toBe(true);
    expect(readSessionWorktreeRecord('claude-two')).toMatchObject({ path: two.path });
    await end('claude-two', repo);
    expect(existsSync(two.path)).toBe(false);
  });

  it('leaves sessions outside git unchanged', async () => {
    const plain = join(root, 'plain');
    mkdirSync(plain);
    const payload = await start('claude-plain', plain);
    expect(contextOf(payload)).not.toContain('Session worktree');
    expect(readSessionWorktreeRecord('claude-plain')).toBeNull();
  });

  it('shows a visible failure and keeps the rest of the context when worktree creation fails', async () => {
    const blocked = join(repo, '.agents', 'worktrees', sessionWorktreeName('claude-blocked'));
    mkdirSync(join(repo, '.agents', 'worktrees'), { recursive: true });
    writeFileSync(blocked, 'not a checkout\n');
    const payload = await start('claude-blocked', repo);
    const text = contextOf(payload);
    expect(text).toContain('could not create a separate worktree');
    expect(text).toContain('# YAPA Context');
  });
});
