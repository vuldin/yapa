import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  canPathBeWritten,
  registerSessionWritableRoot,
  resolveSessionSandboxPolicy,
  sandboxPolicyService,
  sessionWriteCapability,
} from './sandbox-access.js';

let root: string;

function policy(mode: string, workspaceRoot: string, additionalWritableRoots: string[] = []) {
  return {
    mode,
    workspaceRoot,
    ...(additionalWritableRoots.length ? { additionalWritableRoots } : {}),
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-sandbox-access-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('DSH sandbox write capability', () => {
  it('reports an unknown capability when the host exposes no sandboxPolicy service', () => {
    expect(sandboxPolicyService({ get: () => undefined })).toBeUndefined();
    expect(resolveSessionSandboxPolicy({ get: () => undefined }, {})).toBeUndefined();
    const capability = sessionWriteCapability({ get: () => undefined }, {}, join(root, 'file.txt'));
    expect(capability).toMatchObject({ known: false, writable: false });
    expect(capability.reason).toContain('sandboxPolicy');
  });

  it('answers workspace-write, read-only and danger-full-access like the policy', () => {
    const workspace = join(root, 'workspace');
    const extra = join(root, 'extra');
    const outside = join(homedir(), 'yapa-sandbox-access-outside');
    mkdirSync(workspace);
    mkdirSync(extra);
    const writePolicy = policy('workspace-write', workspace, [extra]);
    expect(canPathBeWritten(writePolicy, join(workspace, 'file.txt'))).toBe(true);
    expect(canPathBeWritten(writePolicy, join(extra, 'nested', 'file.txt'))).toBe(true);
    expect(canPathBeWritten(writePolicy, join(outside, 'file.txt'))).toBe(false);
    expect(canPathBeWritten(policy('read-only', workspace), join(workspace, 'file.txt'))).toBe(false);
    expect(canPathBeWritten(policy('danger-full-access', workspace), join(outside, 'file.txt'))).toBe(true);
  });

  it('resolves symlink escapes and allows platform temporary roots', () => {
    const workspace = join(root, 'workspace');
    const outside = join(homedir(), 'yapa-sandbox-access-outside');
    mkdirSync(workspace);
    symlinkSync(outside, join(workspace, 'escape'));
    const writePolicy = policy('workspace-write', workspace);
    expect(canPathBeWritten(writePolicy, join(workspace, 'escape', 'file.txt'))).toBe(false);
    expect(canPathBeWritten(writePolicy, join(tmpdir(), 'yapa-sandbox-temp-check.txt'))).toBe(true);
  });

  it('queries a live session policy and reports the canonical path', () => {
    const workspace = join(root, 'workspace');
    const outside = join(homedir(), 'yapa-sandbox-access-outside');
    mkdirSync(workspace);
    const service = {
      resolve: ({ session }: any) => policy('workspace-write', session.header.cwd),
    };
    const ctx = { get: (name: string) => name === 'sandboxPolicy' ? service : undefined };
    const session = { header: { cwd: workspace } };
    expect(sessionWriteCapability(ctx, session, join(workspace, 'file.txt'))).toMatchObject({
      known: true,
      writable: true,
      mode: 'workspace-write',
      resolvedPath: join(realpathSync(workspace), 'file.txt'),
    });
    const denied = sessionWriteCapability(ctx, session, join(outside, 'file.txt'));
    expect(denied).toMatchObject({ known: true, writable: false });
    expect(denied.reason).toContain('outside');
  });

  it('sees a registered writable root through resolve(), and loses it when disposed', () => {
    const workspace = join(root, 'workspace');
    const extra = homedir();
    mkdirSync(workspace);
    const registered = new Set<string>();
    const service = {
      resolve: () => policy('workspace-write', workspace, [...registered]),
      registerWritableRoot: (_session: unknown, directory: string) => {
        const resolved = realpathSync(directory);
        registered.add(resolved);
        return () => registered.delete(resolved);
      },
    };
    const ctx = { get: () => service };
    expect(sessionWriteCapability(ctx, {}, join(extra, 'file.txt'))).toMatchObject({ known: true, writable: false });
    const registration = registerSessionWritableRoot(ctx, { id: 'session-1' }, extra);
    expect(registration).toMatchObject({ registered: true, directory: realpathSync(extra) });
    expect(sessionWriteCapability(ctx, {}, join(extra, 'file.txt'))).toMatchObject({ known: true, writable: true });
    registration.dispose?.();
    expect(sessionWriteCapability(ctx, {}, join(extra, 'file.txt'))).toMatchObject({ known: true, writable: false });
  });

  it('refuses missing or non-directory roots without throwing', () => {
    const file = join(root, 'file.txt');
    writeFileSync(file, 'x');
    const service = {
      resolve: () => policy('workspace-write', root),
      registerWritableRoot: () => () => undefined,
    };
    const ctx = { get: () => service };
    expect(registerSessionWritableRoot(ctx, { id: 'session-2' }, join(root, 'missing'))).toMatchObject({ registered: false });
    expect(registerSessionWritableRoot(ctx, { id: 'session-2' }, file)).toMatchObject({ registered: false });
    expect(registerSessionWritableRoot({ get: () => undefined }, { id: 'session-2' }, root)).toMatchObject({ registered: false });
  });
});
