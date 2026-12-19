/**
 * Persisted workspace grants (YAPA-WORKTREE-1, YAPA-DATA-1).
 *
 * A workspace grant is made once by a person, recorded here, and inherited by
 * every new session in that workspace rather than approved per session. It
 * records:
 * - `writable_roots`: directories in the workspace that every session in it
 *   may have registered writable through the host sandbox policy;
 * - `can_access`: other workspace collections this workspace's sessions may
 *   list and claim tasks in (standing workspace-pair allowances).
 *
 * The file is local-only and sits beside the local store. Only a person's
 * approval (the DSH access-approval prompt or the Web spec/user surface) may
 * record an entry; `recordWorkspaceGrant` requires an approver and is not
 * exposed as an agent tool.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { getConfig } from './config.js';
import { writeJsonAtomic } from './fs-lock.js';

export interface WorkspaceGrantRecord {
  /** Workspace collection the grant applies to. */
  workspace: string;
  /** Absolute physical directories registered writable for sessions in this workspace. */
  writable_roots?: string[];
  /** Other workspace collections sessions in this workspace may list and claim. */
  can_access?: string[];
  /** The person whose approval recorded the grant. */
  approved_by?: string;
  /** Epoch seconds when the person approved it. */
  approved_at?: number;
}

export interface RecordWorkspaceGrantInput {
  workspace: string;
  writable_roots?: string[];
  can_access?: string[];
  approved_by: string;
  approved_at?: number;
}

/** The local-only workspace-grants file, beside the local store. */
export function workspaceGrantsFile(): string {
  return join(dirname(getConfig().LOCAL_STORE_PATH), 'workspace-grants.json');
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0) : [];
}

function normalizeRecord(raw: unknown): WorkspaceGrantRecord | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const row = raw as Record<string, unknown>;
  if (typeof row.workspace !== 'string' || !row.workspace.trim()) return undefined;
  const roots = stringList(row.writable_roots).map(root => isAbsolute(root) ? resolve(root) : root);
  const access = [...new Set(stringList(row.can_access).map(name => name.trim()).filter(Boolean))];
  return {
    workspace: row.workspace.trim(),
    ...(roots.length ? { writable_roots: [...new Set(roots)] } : {}),
    ...(access.length ? { can_access: access } : {}),
    ...(typeof row.approved_by === 'string' && row.approved_by.trim() ? { approved_by: row.approved_by.trim() } : {}),
    ...(typeof row.approved_at === 'number' && Number.isFinite(row.approved_at) ? { approved_at: row.approved_at } : {}),
  };
}

/** Read stored workspace grants. A missing or unreadable file is no grants. */
export function readWorkspaceGrants(file: string = workspaceGrantsFile()): WorkspaceGrantRecord[] {
  try {
    if (!existsSync(file)) return [];
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.map(normalizeRecord).filter((row): row is WorkspaceGrantRecord => !!row);
  } catch {
    return [];
  }
}

/**
 * Record a person's workspace grant. The approval fields are required: an
 * agent may only call this after a real host approval prompt has allowed it.
 */
export function recordWorkspaceGrant(
  input: RecordWorkspaceGrantInput,
  opts: { file?: string } = {},
): WorkspaceGrantRecord {
  const workspace = input.workspace?.trim();
  if (!workspace) throw new Error('a workspace grant needs a workspace collection');
  const approvedBy = input.approved_by?.trim();
  if (!approvedBy) throw new Error('a workspace grant is recorded only after a person approves it');
  const roots = (input.writable_roots ?? []).map(root => {
    const clean = root.trim();
    if (!isAbsolute(clean)) throw new Error('workspace writable roots must be absolute paths');
    return resolve(clean);
  });
  const access = [...new Set((input.can_access ?? []).map(name => name.trim()).filter(Boolean))];
  const file = opts.file ?? workspaceGrantsFile();
  let existing: WorkspaceGrantRecord[] = [];
  if (existsSync(file)) {
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      if (!Array.isArray(raw)) throw new Error('not a list');
      existing = raw.map(normalizeRecord).filter((row): row is WorkspaceGrantRecord => !!row);
    } catch {
      throw new Error(`the workspace grants file ${file} is unreadable; refusing to overwrite it`);
    }
  }
  const previous = existing.find(row => row.workspace === workspace);
  const record: WorkspaceGrantRecord = {
    workspace,
    ...(roots.length
      ? { writable_roots: [...new Set(roots)] }
      : previous?.writable_roots ? { writable_roots: previous.writable_roots } : {}),
    ...(access.length
      ? { can_access: access }
      : previous?.can_access ? { can_access: previous.can_access } : {}),
    approved_by: approvedBy,
    approved_at: input.approved_at ?? Math.floor(Date.now() / 1000),
  };
  writeJsonAtomic(file, [...existing.filter(row => row.workspace !== workspace), record], 0o600);
  return record;
}

/** Workspace collections the given workspace may list and claim tasks in, by standing grant. */
export function workspaceAccessTargets(workspace: string, file: string = workspaceGrantsFile()): string[] {
  return [...new Set(readWorkspaceGrants(file)
    .filter(grant => grant.workspace === workspace)
    .flatMap(grant => grant.can_access ?? []))];
}

/** Directories every new session in this workspace inherits as writable roots. */
export function workspaceWritableRoots(workspace: string, file: string = workspaceGrantsFile()): string[] {
  return [...new Set(readWorkspaceGrants(file)
    .filter(grant => grant.workspace === workspace)
    .flatMap(grant => grant.writable_roots ?? []))];
}
