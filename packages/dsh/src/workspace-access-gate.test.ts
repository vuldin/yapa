import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  assertTaskToolWorkspaceAccess,
  createConfig,
  createLocalStore,
  createTask,
  resetConfig,
  resetStore,
  setConfig,
  setStore,
  writeSessionWorktreeRecord,
} from '@yapa/core';
import {
  ensureClaimAccess,
  liveWorkspaceGrants,
  readWorkspaceAccessDecisions,
  registerWorkspaceAccessGate,
} from './workspace-access-gate.js';

let root: string;
let projects: string;
let dshFolder: string;
let yapaFolder: string;

beforeEach(() => {
  root = mkdtempSync(join(process.cwd(), '.yapa-claim-access-'));
  projects = join(root, 'projects');
  dshFolder = join(projects, 'dsh');
  yapaFolder = join(projects, 'yapa');
  mkdirSync(dshFolder, { recursive: true });
  mkdirSync(yapaFolder, { recursive: true });
  const scopeFile = join(root, 'scope.json');
  writeFileSync(scopeFile, JSON.stringify({ project_roots: [projects] }));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_SCOPE_FILE: scopeFile,
    YAPA_LOCAL_STORE_PATH: join(root, 'store'),
    YAPA_TASK_VERIFICATION_STRICT: 'false',
  }));
  setStore(createLocalStore(join(root, 'store')));
});

afterEach(() => {
  resetStore();
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

function fakeCtx(policy: any, approvalOutcome: string | undefined) {
  const registrations: Array<{ session: unknown; directory: string }> = [];
  const sandboxPolicy = policy === undefined ? undefined : {
    resolve: () => policy,
    registerWritableRoot: (session: unknown, directory: string) => {
      registrations.push({ session, directory });
      return () => undefined;
    },
  };
  const request = vi.fn(async () => approvalOutcome ?? 'unavailable');
  const handlers: Record<string, Function> = {};
  const ctx = {
    get: (name: string) => name === 'sandboxPolicy' ? sandboxPolicy : undefined,
    ...(approvalOutcome === undefined ? {} : { approval: { request } }),
    on: (name: string, fn: Function) => { handlers[name] = fn; return () => undefined; },
  } as any;
  return { ctx, registrations, request, handlers };
}

function worktreeSession(sessionId: string, folder: string) {
  const view = join(root, 'view');
  const repoPath = join(view, 'repo');
  const commonDir = join(root, 'main-repo', '.git');
  mkdirSync(repoPath, { recursive: true });
  mkdirSync(commonDir, { recursive: true });
  writeSessionWorktreeRecord({
    sessionId,
    path: view,
    branch: 'yapa-test',
    repositoryRoot: join(root, 'main-repo'),
    repositories: [{
      name: 'repo',
      path: repoPath,
      branch: 'yapa-test',
      repositoryRoot: join(root, 'main-repo'),
      commonDir,
    }],
    createdAt: 1_800_000_000,
  });
  return { agent: { id: sessionId, session: { header: { cwd: folder } } }, view, repoPath, commonDir };
}

describe('claim-time workspace access', () => {
  it('asks the host approval prompt when required worktree paths are not writable, registers them on allow, and records the decision', async () => {
    const session = worktreeSession('session-claim', yapaFolder);
    const { ctx, registrations, request } = fakeCtx({
      mode: 'workspace-write',
      workspaceRoot: join(root, 'other-workspace'),
      additionalWritableRoots: [],
    }, 'allowed-once');
    const result = await ensureClaimAccess(ctx, session.agent, {
      toolName: 'yapa_task_update',
      taskId: 'tester-1',
      collection: 'project-yapa',
    });
    expect(result).toMatchObject({ ok: true, requestedApproval: true, outcome: 'allowed-once', workspace: 'project-yapa' });
    expect(request).toHaveBeenCalledTimes(1);
    const req = request.mock.calls[0][0] as any;
    expect(req.agent).toBe(session.agent);
    expect(req.toolName).toBe('yapa_task_update');
    expect(req.reason).toContain('Approve once');
    expect(req.reason).toContain('standing allowance');
    expect(req.reason).toContain('Warning: granting a repository shared .git directory');
    expect(registrations.map(row => row.directory)).toEqual(expect.arrayContaining([
      session.view,
      session.repoPath,
      session.commonDir,
    ]));
    expect(readWorkspaceAccessDecisions()).toEqual([
      expect.objectContaining({
        sessionId: 'session-claim',
        taskId: 'tester-1',
        workspace: 'project-yapa',
        outcome: 'allowed-once',
        scope: 'session',
        channel: 'dsh-approval-prompt',
        approvedBy: 'tester',
      }),
    ]);
  });

  it('proceeds without approval when the host sandbox policy already allows the worktree paths', async () => {
    const session = worktreeSession('session-allowed', yapaFolder);
    const { ctx, request } = fakeCtx({
      mode: 'workspace-write',
      workspaceRoot: root,
      additionalWritableRoots: [],
    }, 'allowed-once');
    const result = await ensureClaimAccess(ctx, session.agent, {
      toolName: 'yapa_task_update',
      taskId: 'tester-2',
      collection: 'project-yapa',
    });
    expect(result).toMatchObject({ ok: true });
    expect(result.requestedApproval).toBeUndefined();
    expect(request).not.toHaveBeenCalled();
  });

  it('leaves the task unclaimed and records rejection', async () => {
    const session = worktreeSession('session-reject', yapaFolder);
    const { ctx, registrations } = fakeCtx({
      mode: 'workspace-write',
      workspaceRoot: join(root, 'other-workspace'),
      additionalWritableRoots: [],
    }, 'rejected');
    const result = await ensureClaimAccess(ctx, session.agent, {
      toolName: 'yapa_task_update',
      taskId: 'tester-3',
      collection: 'project-yapa',
    });
    expect(result).toMatchObject({ ok: false, requestedApproval: true, outcome: 'rejected' });
    expect(result.reason).toContain('not claimed');
    expect(registrations).toEqual([]);
    expect(readWorkspaceAccessDecisions().at(-1)).toMatchObject({ outcome: 'rejected', workspace: 'project-yapa' });
  });

  it('requires human approval for cross-workspace access even when the path is writable, and lets that session through after approval', async () => {
    const taskId = await createTask(
      'YAPA task',
      { status: 'pending', value: 'v', acceptance: 'a', size_hint: 'small' },
      'project-yapa',
    );
    const { ctx, request } = fakeCtx({
      mode: 'workspace-write',
      workspaceRoot: root,
      additionalWritableRoots: [],
    }, 'allowed-once');
    const agent = { id: 'session-cross', session: { header: { cwd: dshFolder } } };
    const result = await ensureClaimAccess(ctx, agent, {
      toolName: 'yapa_task_update',
      taskId,
    });
    expect(result).toMatchObject({ ok: true, requestedApproval: true, outcome: 'allowed-once' });
    const reason = (request.mock.calls[0][0] as any).reason as string;
    expect(reason).toContain('cross-workspace task access is off by default');
    await expect(assertTaskToolWorkspaceAccess('yapa_task_update', { id: taskId, status: 'in_progress' }, 'project-dsh', {
      grants: liveWorkspaceGrants('session-cross', 'project-dsh'),
    })).resolves.toBeUndefined();
  });

  it('denies when the host approval service is unavailable and records the denial', async () => {
    const session = worktreeSession('session-no-approval', yapaFolder);
    const { ctx } = fakeCtx({
      mode: 'workspace-write',
      workspaceRoot: join(root, 'other-workspace'),
      additionalWritableRoots: [],
    }, undefined);
    const result = await ensureClaimAccess(ctx, session.agent, {
      toolName: 'yapa_task_update',
      taskId: 'tester-4',
      collection: 'project-yapa',
    });
    expect(result).toMatchObject({ ok: false });
    expect(result.reason).toContain('approval service is unavailable');
    expect(readWorkspaceAccessDecisions().at(-1)).toMatchObject({ outcome: 'denied' });
  });

  it('records cancelled, unavailable, and unknown approval outcomes as denials (only allowed-once grants access)', async () => {
    const cases = [
      { outcome: 'cancelled', recorded: 'cancelled', reason: /cancelled/ },
      { outcome: 'unavailable', recorded: 'unavailable', reason: /unavailable/ },
      { outcome: 'maybe', recorded: 'denied', reason: /did not allow workspace access \(maybe\)/ },
    ] as const;
    for (const entry of cases) {
      const session = worktreeSession(`session-outcome-${entry.outcome}`, yapaFolder);
      const { ctx } = fakeCtx({
        mode: 'workspace-write',
        workspaceRoot: join(root, 'other-workspace'),
        additionalWritableRoots: [],
      }, entry.outcome);
      const result = await ensureClaimAccess(ctx, session.agent, {
        toolName: 'yapa_task_update',
        taskId: `tester-${entry.outcome}`,
        collection: 'project-yapa',
      });
      expect(result).toMatchObject({ ok: false, requestedApproval: true, outcome: entry.outcome });
      expect(result.reason).toMatch(entry.reason);
      expect(readWorkspaceAccessDecisions().at(-1)).toMatchObject({ outcome: entry.recorded, workspace: 'project-yapa' });
    }
  });

  it('denies the claim and records the failure when the host approval request rejects', async () => {
    const session = worktreeSession('session-approval-throws', yapaFolder);
    const { ctx, registrations } = fakeCtx({
      mode: 'workspace-write',
      workspaceRoot: join(root, 'other-workspace'),
      additionalWritableRoots: [],
    }, 'allowed-once');
    const request = vi.fn(async () => { throw new Error('answerer crashed'); });
    ctx.approval = { request };
    const result = await ensureClaimAccess(ctx, session.agent, {
      toolName: 'yapa_task_update',
      taskId: 'tester-approval-throws',
      collection: 'project-yapa',
    });
    expect(request).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ ok: false, requestedApproval: true, workspace: 'project-yapa' });
    expect(result.reason).toContain('could not ask for workspace access');
    expect(result.reason).toContain('answerer crashed');
    expect(registrations).toEqual([]);
    expect(readWorkspaceAccessDecisions().at(-1)).toMatchObject({
      outcome: 'denied',
      note: expect.stringContaining('approval request failed: answerer crashed'),
    });
  });

  it('denies the claim when an approved writable root cannot be registered', async () => {
    const session = worktreeSession('session-register-fails', yapaFolder);
    const request = vi.fn(async () => 'allowed-once');
    const ctx = {
      get: (name: string) => name === 'sandboxPolicy' ? {
        resolve: () => ({ mode: 'workspace-write', workspaceRoot: join(root, 'other-workspace'), additionalWritableRoots: [] }),
        registerWritableRoot: () => { throw new Error('host refused the root'); },
      } : undefined,
      approval: { request },
      on: () => () => undefined,
    } as any;
    const result = await ensureClaimAccess(ctx, session.agent, {
      toolName: 'yapa_task_update',
      taskId: 'tester-register-fails',
      collection: 'project-yapa',
    });
    expect(result).toMatchObject({ ok: false, requestedApproval: true, outcome: 'allowed-once', workspace: 'project-yapa' });
    expect(result.reason).toContain('could not register every writable root');
    expect(result.reason).toContain('host refused the root');
    expect(readWorkspaceAccessDecisions().at(-1)).toMatchObject({
      outcome: 'denied',
      note: expect.stringContaining('writable-root registration failed'),
    });
  });

  it('returns ok without an approval check when the session has no folder or the target workspace is unknown', async () => {
    const { ctx, request } = fakeCtx({
      mode: 'workspace-write',
      workspaceRoot: join(root, 'other-workspace'),
      additionalWritableRoots: [],
    }, 'allowed-once');
    const noFolder = await ensureClaimAccess(ctx, { id: 'session-no-folder', session: { header: {} } }, {
      toolName: 'yapa_task_update',
      taskId: 'tester-no-folder',
      collection: 'project-yapa',
    });
    expect(noFolder).toEqual({ ok: true });
    const noTarget = await ensureClaimAccess(ctx, worktreeSession('session-no-target', yapaFolder).agent, {
      toolName: 'yapa_task_next',
    });
    expect(noTarget).toEqual({ ok: true });
    expect(request).not.toHaveBeenCalled();
  });

  it('registers the claim gate and only checks claim transitions', async () => {
    const session = worktreeSession('session-gate', yapaFolder);
    const taskId = await createTask(
      'Gate task',
      { status: 'pending', value: 'v', acceptance: 'a', size_hint: 'small' },
      'project-yapa',
    );
    const { ctx, request, handlers } = fakeCtx({
      mode: 'workspace-write',
      workspaceRoot: join(root, 'other-workspace'),
      additionalWritableRoots: [],
    }, 'allowed-once');
    registerWorkspaceAccessGate(ctx, () => ({ tasksEnabled: true } as any));
    expect(typeof handlers['tools/pre-execute']).toBe('function');
    const next = async () => ({ kind: 'allow' });
    const nonClaim = await handlers['tools/pre-execute']({
      name: 'yapa_task_update',
      args: { id: taskId, notes: 'just a note' },
      agent: session.agent,
    }, next);
    expect(nonClaim).toEqual({ kind: 'allow' });
    expect(request).not.toHaveBeenCalled();
    const deny = await handlers['tools/pre-execute']({
      name: 'yapa_task_update',
      args: { id: taskId, status: 'in_progress' },
      agent: session.agent,
    }, next);
    expect(deny).toEqual({ kind: 'allow' });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('denies the claim when the access check itself throws', async () => {
    const session = worktreeSession('session-throws', yapaFolder);
    const { ctx, handlers } = fakeCtx({
      mode: 'workspace-write',
      workspaceRoot: join(root, 'other-workspace'),
      additionalWritableRoots: [],
    }, 'allowed-once');
    registerWorkspaceAccessGate(ctx, () => ({ tasksEnabled: true } as any));
    const brokenAgent = {
      id: 'session-throws',
      session: {
        get header(): never { throw new Error('broken session header'); },
      },
    };
    const result = await handlers['tools/pre-execute']({
      name: 'yapa_task_update',
      args: { id: 'tester-throws', status: 'in_progress' },
      agent: brokenAgent,
    }, async () => ({ kind: 'allow' }));
    expect(result).toMatchObject({ kind: 'deny' });
    expect(String((result as any).reason)).toContain('could not verify workspace access');
  });

  it('checks yapa_task_next claims through the gate and clears live grants on session disposal', async () => {
    const { ctx, request, handlers } = fakeCtx({
      mode: 'workspace-write',
      workspaceRoot: join(root, 'other-workspace'),
      additionalWritableRoots: [],
    }, 'allowed-once');
    registerWorkspaceAccessGate(ctx, () => ({ tasksEnabled: true } as any));
    const next = async () => ({ kind: 'allow' });
    const agent = { id: 'session-next-claim', session: { header: { cwd: dshFolder } } };
    const result = await handlers['tools/pre-execute']({
      name: 'yapa_task_next',
      args: { collection: 'project-yapa', claim: true },
      agent,
    }, next);
    expect(result).toEqual({ kind: 'allow' });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][0]).toMatchObject({ toolName: 'yapa_task_next' });
    expect(liveWorkspaceGrants(agent.id, 'project-dsh')).toEqual([{ from: 'project-dsh', to: 'project-yapa' }]);
    expect(typeof handlers['session/disposed']).toBe('function');
    handlers['session/disposed']({ id: agent.id });
    expect(liveWorkspaceGrants(agent.id, 'project-dsh')).toEqual([]);
    expect(liveWorkspaceGrants(undefined, 'project-dsh')).toEqual([]);
    expect(liveWorkspaceGrants(agent.id, undefined)).toEqual([]);
  });
});
