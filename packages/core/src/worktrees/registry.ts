/**
 * Persistent session -> worktree records.
 *
 * A hook process that starts a session and another that ends it are separate
 * processes, and a DSH session may resume in a new process; the record lets
 * the end path find the checkout that was created and removes a record only
 * once the checkout is actually gone.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getConfig } from '../config.js';
import { writeJsonAtomic } from '../fs-lock.js';

export interface SessionWorktreeRecord {
  sessionId: string;
  path: string;
  branch: string;
  repositoryRoot: string;
  /** Per-repository worktrees when the session works in a multi-repository workspace view. */
  repositories?: SessionWorktreeRepositoryRecord[];
  baseCommit?: string;
  createdAt: number;
}

export interface SessionWorktreeRepositoryRecord {
  name: string;
  path: string;
  branch: string;
  repositoryRoot: string;
  commonDir?: string;
  baseCommit?: string;
}

/** Directory holding one record per session, beside the local store. */
export function sessionWorktreeRecordDir(): string {
  return join(dirname(getConfig().LOCAL_STORE_PATH), 'worktrees');
}

function recordFile(sessionId: string, dir: string): string {
  const hash = createHash('sha256').update(sessionId).digest('hex').slice(0, 32);
  return join(dir, `${hash}.json`);
}

export function readSessionWorktreeRecord(
  sessionId: string,
  dir: string = sessionWorktreeRecordDir(),
): SessionWorktreeRecord | null {
  try {
    const raw = JSON.parse(readFileSync(recordFile(sessionId, dir), 'utf8')) as Partial<SessionWorktreeRecord>;
    if (raw?.sessionId !== sessionId || typeof raw.path !== 'string' || typeof raw.repositoryRoot !== 'string') return null;
    const repositories = Array.isArray(raw.repositories)
      ? (raw.repositories as unknown[])
        .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
        .filter(item => typeof item.name === 'string' && typeof item.path === 'string' && typeof item.repositoryRoot === 'string')
        .map(item => ({
          name: String(item.name),
          path: String(item.path),
          branch: typeof item.branch === 'string' ? item.branch : '',
          repositoryRoot: String(item.repositoryRoot),
          ...(typeof item.commonDir === 'string' ? { commonDir: item.commonDir } : {}),
          ...(typeof item.baseCommit === 'string' ? { baseCommit: item.baseCommit } : {}),
        }))
      : undefined;
    return {
      sessionId,
      path: raw.path,
      branch: typeof raw.branch === 'string' ? raw.branch : '',
      repositoryRoot: raw.repositoryRoot,
      ...(repositories?.length ? { repositories } : {}),
      ...(typeof raw.baseCommit === 'string' ? { baseCommit: raw.baseCommit } : {}),
      createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : 0,
    };
  } catch {
    return null;
  }
}

export function writeSessionWorktreeRecord(
  record: SessionWorktreeRecord,
  dir: string = sessionWorktreeRecordDir(),
): void {
  try {
    mkdirSync(dir, { recursive: true });
    writeJsonAtomic(recordFile(record.sessionId, dir), record);
  } catch {
    // Recording is best effort; cleanup still works from in-memory state.
  }
}

export function removeSessionWorktreeRecord(
  sessionId: string,
  dir: string = sessionWorktreeRecordDir(),
): void {
  try {
    rmSync(recordFile(sessionId, dir), { force: true });
  } catch {
    // already gone
  }
}
