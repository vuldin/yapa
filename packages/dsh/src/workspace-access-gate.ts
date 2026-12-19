/**
 * Claim-time workspace access check and host approval (YAPA-WORKTREE-1).
 *
 * Before a task is claimed, YAPA resolves the worktree/files and repository
 * git metadata the task needs and asks the live host sandbox policy whether
 * the session can write them (`sandbox-access.ts`). If access exists, the
 * claim proceeds. If it does not, YAPA raises the host's real approval prompt
 * (ctx.approval.request, the same human-only channel DSH uses for privileged
 * tool calls) and never a task flag an agent can set. An `allowed-once`
 * decision registers the listed roots for THIS live session, records the
 * decision, and allows the claim; rejection/cancellation leaves the task
 * unclaimed. Standing grants in the workspace-grants file are inherited by
 * new sessions; session grants are not saved.
 */
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-tools';
import type {} from '@deepseek-ai/dsh-user-approval';
import {
  detectCollection,
  getConfig,
  getTask,
  inspectGitCheckout,
  inspectWorkspaceRepositories,
  readSessionWorktreeRecord,
  sessionMayAccessTaskWorkspace,
  workspaceFolderForCollection,
  writeJsonAtomic,
  type WorkspaceGrant,
} from '@yapa/core';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ResolvedConfig } from './config.js';
import {
  registerSessionWritableRoot,
  sessionWriteCapability,
  type WriteCapability,
} from './sandbox-access.js';

const log = (msg: string): void => { process.stderr.write(`[yapa] Workspace access: ${msg}\n`); };

export interface WorkspaceAccessDecisionRecord {
  sessionId: string;
  taskId?: string;
  workspace: string;
  paths: string[];
  outcome: 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable' | 'denied';
  scope: 'session';
  channel: 'dsh-approval-prompt';
  approvedBy?: string;
  note?: string;
  at: number;
}

/** Local ledger of claim-time access decisions (never synced). */
export function workspaceAccessDecisionFile(): string {
  return join(dirname(getConfig().LOCAL_STORE_PATH), 'workspace-access-decisions.json');
}

export function readWorkspaceAccessDecisions(file: string = workspaceAccessDecisionFile()): WorkspaceAccessDecisionRecord[] {
  try {
    if (!existsSync(file)) return [];
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    return Array.isArray(raw) ? raw.filter((row): row is WorkspaceAccessDecisionRecord => !!row && typeof row === 'object') : [];
  } catch {
    return [];
  }
}

function recordWorkspaceAccessDecision(record: WorkspaceAccessDecisionRecord, file: string = workspaceAccessDecisionFile()): void {
  try {
    const existing = readWorkspaceAccessDecisions(file);
    writeJsonAtomic(file, [...existing.slice(-199), record], 0o600);
  } catch (e) {
    log(`could not record the access decision (non-fatal): ${e}`);
  }
}

/** Session-scoped workspace visibility grants (live in this process only). */
const liveGrants = new Map<string, Set<string>>();

export function grantLiveWorkspaceAccess(sessionId: string, workspace: string): void {
  let set = liveGrants.get(sessionId);
  if (!set) {
    set = new Set();
    liveGrants.set(sessionId, set);
  }
  set.add(workspace);
}

export function liveWorkspaceGrants(sessionId: string | undefined, sessionWorkspace: string | undefined): WorkspaceGrant[] {
  if (!sessionId || !sessionWorkspace) return [];
  const targets = liveGrants.get(sessionId);
  if (!targets?.size) return [];
  return [...targets].map(to => ({ from: sessionWorkspace, to }));
}

export function clearLiveWorkspaceAccess(sessionId: string): void {
  liveGrants.delete(sessionId);
}

export interface ClaimAccessResult {
  ok: boolean;
  reason?: string;
  workspace?: string;
  paths?: string[];
  requestedApproval?: boolean;
  outcome?: string;
}

interface AgentLike {
  id: string;
  session: { header?: { cwd?: string } };
}

interface ClaimPath {
  path: string;
  capability: WriteCapability;
}

function uniquePaths(paths: readonly (string | undefined)[]): string[] {
  return [...new Set(paths.filter((path): path is string => typeof path === 'string' && path.length > 0))];
}

async function requiredClaimPaths(
  agent: AgentLike,
  sessionWorkspace: string | undefined,
  targetCollection: string,
): Promise<string[]> {
  const record = readSessionWorktreeRecord(agent.id);
  if (sessionWorkspace === targetCollection && record) {
    if (record.repositories?.length) {
      return uniquePaths([
        record.path,
        ...record.repositories.flatMap(repository => [repository.path, repository.commonDir]),
      ]);
    }
    const info = await inspectGitCheckout(record.path).catch(() => null);
    return uniquePaths([record.path, info?.commonDir]);
  }
  const workspaceFolder = workspaceFolderForCollection(targetCollection);
  if (!workspaceFolder) return [];
  const single = await inspectGitCheckout(workspaceFolder).catch(() => null);
  if (single) return uniquePaths([workspaceFolder, single.topLevel, single.commonDir]);
  const repositories = await inspectWorkspaceRepositories(workspaceFolder);
  if (repositories.length) {
    return uniquePaths([
      workspaceFolder,
      ...repositories.flatMap(repository => [repository.path, repository.commonDir]),
    ]);
  }
  return [workspaceFolder];
}

function looksLikeGitMetadata(path: string): boolean {
  return /(?:^|[\\/])\.git(?:[\\/]|$)/.test(path);
}

function approvalReason(input: {
  taskId?: string;
  targetCollection: string;
  sessionWorkspace?: string;
  visibilityAllowed: boolean;
  denied: ClaimPath[];
  allPaths: string[];
}): string {
  const lines: string[] = [];
  lines.push(
    `YAPA needs workspace access before claiming ${input.taskId ? `task ${input.taskId}` : `a task in ${input.targetCollection}`} `
    + `in workspace "${input.targetCollection}".`,
  );
  if (!input.visibilityAllowed) {
    lines.push(
      `This session's workspace is ${input.sessionWorkspace ? `"${input.sessionWorkspace}"` : 'unknown'}; `
      + 'cross-workspace task access is off by default.',
    );
  }
  if (input.denied.length) {
    const details = input.denied.map(entry => {
      const mode = entry.capability.mode ? ` under ${entry.capability.mode} mode` : '';
      const why = entry.capability.known
        ? (entry.capability.reason ?? 'the sandbox policy denies this path')
        : (entry.capability.reason ?? 'the write capability is unknown');
      return `${entry.path} (${why}${mode})`;
    });
    lines.push(`The sandbox capability query reports these required paths are not writable: ${details.join('; ')}.`);
  }
  lines.push(
    'Approve once to grant THIS session write access for this task/session and record the decision; it does not persist as a saved permission. '
    + 'Reject or cancel to leave the task unclaimed. '
    + 'Other choices need a separate action: record a revocable standing allowance for the workspace pair, '
    + 'move this session to the proper worktree/project, or open/continue in a session in the proper workspace.',
  );
  if (input.allPaths.some(looksLikeGitMetadata)) {
    lines.push(
      'Warning: granting a repository shared .git directory exposes hooks and config that later git operations can execute; '
      + 'YAPA registers only the listed paths.',
    );
  }
  return lines.join(' ');
}

/**
 * Check write access and, when needed, ask the host's approval prompt.
 * Exported so the claim gate tests can drive the same path the tools use.
 */
export async function ensureClaimAccess(
  ctx: Context,
  agent: AgentLike,
  opts: { toolName: string; taskId?: string; collection?: string },
): Promise<ClaimAccessResult> {
  const folder = agent.session?.header?.cwd;
  if (!folder) return { ok: true };
  const sessionWorkspace = (await detectCollection(folder).catch(() => undefined))?.collection;
  let targetCollection = opts.collection;
  if (!targetCollection && opts.taskId) {
    targetCollection = (await getTask(opts.taskId).catch(() => null))?.collection;
  }
  if (!targetCollection) return { ok: true };
  const visibilityAllowed = sessionMayAccessTaskWorkspace(sessionWorkspace, targetCollection, {
    grants: liveWorkspaceGrants(agent.id, sessionWorkspace),
  });
  const paths = await requiredClaimPaths(agent, sessionWorkspace, targetCollection);
  const checks: ClaimPath[] = paths.map(path => ({
    path,
    capability: sessionWriteCapability(ctx, agent.session, path),
  }));
  const denied = checks.filter(entry => !entry.capability.known || !entry.capability.writable);
  if (visibilityAllowed && denied.length === 0) {
    return { ok: true, workspace: targetCollection, paths };
  }
  const approval = (ctx as unknown as { approval?: { request?: (req: any) => Promise<string> } }).approval;
  if (typeof approval?.request !== 'function') {
    const reason = `YAPA cannot ask for workspace access to "${targetCollection}" because the host approval service is unavailable; the claim was not allowed.`;
    recordWorkspaceAccessDecision({
      sessionId: agent.id,
      ...(opts.taskId ? { taskId: opts.taskId } : {}),
      workspace: targetCollection,
      paths,
      outcome: 'denied',
      scope: 'session',
      channel: 'dsh-approval-prompt',
      note: 'approval service unavailable',
      at: Math.floor(Date.now() / 1000),
    });
    return { ok: false, reason, workspace: targetCollection, paths };
  }
  const reason = approvalReason({
    ...(opts.taskId ? { taskId: opts.taskId } : {}),
    targetCollection,
    ...(sessionWorkspace ? { sessionWorkspace } : {}),
    visibilityAllowed,
    denied,
    allPaths: paths,
  });
  let outcome: string;
  try {
    outcome = await approval.request({
      agent,
      toolName: opts.toolName,
      reason,
      displayReason: { en: reason },
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    recordWorkspaceAccessDecision({
      sessionId: agent.id,
      ...(opts.taskId ? { taskId: opts.taskId } : {}),
      workspace: targetCollection,
      paths,
      outcome: 'denied',
      scope: 'session',
      channel: 'dsh-approval-prompt',
      note: `approval request failed: ${message}`,
      at: Math.floor(Date.now() / 1000),
    });
    return { ok: false, reason: `YAPA could not ask for workspace access: ${message}`, workspace: targetCollection, paths, requestedApproval: true };
  }
  const at = Math.floor(Date.now() / 1000);
  if (outcome === 'allowed-once') {
    const failures: string[] = [];
    for (const entry of denied) {
      const registered = registerSessionWritableRoot(ctx, agent.session, entry.path);
      if (!registered.registered) failures.push(`${entry.path}: ${registered.reason ?? 'registration failed'}`);
    }
    if (targetCollection !== sessionWorkspace) grantLiveWorkspaceAccess(agent.id, targetCollection);
    recordWorkspaceAccessDecision({
      sessionId: agent.id,
      ...(opts.taskId ? { taskId: opts.taskId } : {}),
      workspace: targetCollection,
      paths,
      outcome: failures.length ? 'denied' : 'allowed-once',
      scope: 'session',
      channel: 'dsh-approval-prompt',
      approvedBy: getConfig().USERNAME,
      ...(failures.length ? { note: `writable-root registration failed: ${failures.join('; ')}` } : {}),
      at,
    });
    if (failures.length) {
      return {
        ok: false,
        reason: `The host approved workspace access for "${targetCollection}", but YAPA could not register every writable root: ${failures.join('; ')}. The claim was left unclaimed.`,
        workspace: targetCollection,
        paths,
        requestedApproval: true,
        outcome,
      };
    }
    return { ok: true, workspace: targetCollection, paths, requestedApproval: true, outcome };
  }
  const outcomeRecord: WorkspaceAccessDecisionRecord['outcome'] = outcome === 'rejected' || outcome === 'cancelled' || outcome === 'unavailable'
    ? outcome
    : 'denied';
  recordWorkspaceAccessDecision({
    sessionId: agent.id,
    ...(opts.taskId ? { taskId: opts.taskId } : {}),
    workspace: targetCollection,
    paths,
    outcome: outcomeRecord,
    scope: 'session',
    channel: 'dsh-approval-prompt',
    at,
  });
  const outcomeText = outcome === 'rejected'
    ? 'The person rejected workspace access'
    : outcome === 'cancelled'
      ? 'The workspace access prompt was cancelled'
      : outcome === 'unavailable'
        ? 'The host approval service was unavailable'
        : `The host did not allow workspace access (${outcome})`;
  return {
    ok: false,
    reason: `${outcomeText}, so task ${opts.taskId ?? `in ${targetCollection}`} was not claimed.`,
    workspace: targetCollection,
    paths,
    requestedApproval: true,
    outcome,
  };
}

function parseArgs(value: unknown): Record<string, any> {
  if (value && typeof value === 'object') return value as Record<string, any>;
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Install the tools/pre-execute claim gate (DSH). */
export function registerWorkspaceAccessGate(ctx: Context, getResolved: () => ResolvedConfig): void {
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (!getResolved().tasksEnabled) return next();
    const name = String((exec as any).name ?? '');
    if (name !== 'yapa_task_update' && name !== 'yapa_task_next') return next();
    const agent = (exec as any).agent as AgentLike | undefined;
    if (!agent?.id || !agent.session) return next();
    const args = parseArgs((exec as any).args ?? (exec as any).arguments ?? (exec as any).input);
    let request: { toolName: string; taskId?: string; collection?: string } | undefined;
    if (name === 'yapa_task_update') {
      if (args.status !== 'in_progress' && args.status !== 'verifying') return next();
      if (typeof args.id !== 'string' || !args.id.trim()) return next();
      request = { toolName: name, taskId: args.id.trim() };
    } else {
      if (args.claim !== true) return next();
      if (typeof args.collection !== 'string' || !args.collection.trim()) return next();
      request = { toolName: name, collection: args.collection.trim() };
    }
    try {
      const result = await ensureClaimAccess(ctx, agent, request);
      if (result.ok) return next();
      return { kind: 'deny', reason: result.reason ?? 'YAPA workspace access was not granted.' };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      log(`claim-time access check failed (claim denied): ${message}`);
      return {
        kind: 'deny',
        reason: `YAPA could not verify workspace access for this claim: ${message}. The task was not claimed; fix the access check or ask a person for a workspace grant.`,
      };
    }
  });
  ctx.on('session/disposed', session => clearLiveWorkspaceAccess(session.id));
}
