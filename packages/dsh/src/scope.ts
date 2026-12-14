/**
 * Session-scope inference lives in @yapa/core (shared with the Claude Code
 * hooks); re-exported here so plugin imports stay stable.
 *
 * @module yapa/scope
 */
import { homedir } from 'node:os';
import { isAbsolute, relative, resolve } from 'node:path';
import { ensureAutoScope } from '@yapa/core';

export { detectCollection, ensureAutoScope, isDetectionStale, scopeFileVersion, scopeNotes, type CollectionDetection } from '@yapa/core';

/**
 * DSH's first-use workspace (`<Documents>/deepseek-harness/default-workspace`)
 * is the installation's cross-cutting area, not a project. Its path is stable
 * across a title change. Anchor it to the user's Documents directory so an
 * unrelated checkout that happens to end in the same two segments is not
 * mistaken for it.
 */
function dshDefaultWorkspaceRoot(): string {
  return resolve(homedir(), 'Documents', 'deepseek-harness', 'default-workspace');
}
function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function isDshDefaultWorkspace(folder: string | undefined): boolean {
  if (!folder) return false;
  const root = dshDefaultWorkspaceRoot();
  const dir = resolve(folder);
  if (samePath(dir, root)) return true;
  const rel = relative(root, dir);
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel);
}

/** Ensure the session's scope; DSH's default workspace maps to `global`. */
export async function ensureSessionScope(folder: string | undefined): Promise<void> {
  if (!folder) return;
  if (isDshDefaultWorkspace(folder)) await ensureAutoScope(dshDefaultWorkspaceRoot(), { collection: 'global' });
  else await ensureAutoScope(folder);
}
