/**
 * Project rule gate (vuldin-1146).
 *
 * Hosts with hooks call this before file edits and before git commit or push
 * (DSH tools/pre-execute, Claude Code PreToolUse). It evaluates only the
 * project's path rules early, so a session sees a violation before committing
 * it; command and pull-request rules stay at the integration gate.
 *
 * This is guidance through the host's tool gate, not a security boundary: a
 * tool call whose paths cannot be determined is left to integration, and host
 * permissions/sandboxing are unchanged. A malformed rules block warns rather
 * than blocking the host session; the integration gate treats it as a failed
 * gate.
 *
 * @module yapa/tasks/rule-gate
 */
import { execFileSync } from 'node:child_process';
import { isAbsolute, relative, resolve } from 'node:path';
import { matchesGlob } from '../globs.js';
import { metadataList } from '../metadata-adapter.js';
import { getProjectLifecyclePolicy, type LifecycleCategory } from '../specs/lifecycle.js';
import { checkProjectPathRule, getProjectRules, projectRuleApplies, type ProjectRule } from '../specs/rules.js';
import { getActiveProjectSpec } from '../specs/store.js';
import { commandOf, isFileChangingTool, isStateChangingCommand } from './claim-gate.js';
import { getTask } from './update.js';

export interface RuleGateInput {
  collection: string;
  sessionId: string;
  toolName: string;
  /** Tool arguments (object or JSON string). */
  args?: unknown;
  /** Session working directory / worktree root that relative tool paths resolve against. */
  cwd?: string;
  /** The session's held task id, when known; its tags select tag-conditioned rules. */
  taskId?: string;
}

export type RuleGateResult =
  | { action: 'allow' }
  | { action: 'warn' | 'deny'; reason: string };

function parseArgs(args: unknown): Record<string, unknown> {
  let value: unknown = args;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return { patch: value }; }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Resolve a tool path against the session cwd, then express it relative to the repo root. */
function relativePath(raw: string, cwd?: string, root?: string): string | undefined {
  const value = raw.trim();
  if (!value) return undefined;
  let path = value;
  if (isAbsolute(path) || (cwd && root && root !== cwd)) {
    if (!cwd || !root) return undefined;
    const absolute = isAbsolute(path) ? path : resolve(cwd, path);
    path = relative(root, absolute);
    if (!path || path.startsWith('..') || isAbsolute(path)) return undefined;
  }
  path = path.replace(/\\/g, '/').replace(/^\.\//, '');
  return path || undefined;
}

const PATCH_PATH = /^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/;
const DIFF_PATH = /^(?:\+\+\+ b\/|--- a\/)([^\t]+)$/;

function toolPaths(toolName: string, args: unknown, cwd?: string, root?: string): string[] {
  if (!isFileChangingTool(toolName)) return [];
  const obj = parseArgs(args);
  const raw: string[] = [];
  for (const key of ['file_path', 'filePath', 'path', 'notebook_path', 'notebookPath', 'target_file', 'filename']) {
    const value = obj[key];
    if (typeof value === 'string') raw.push(value);
  }
  for (const key of ['paths', 'files']) {
    const value = obj[key];
    if (!Array.isArray(value)) continue;
    for (const item of value) {
      if (typeof item === 'string') raw.push(item);
      else if (item && typeof item === 'object' && typeof (item as { path?: unknown }).path === 'string') raw.push((item as { path: string }).path);
    }
  }
  for (const key of ['patch', 'input', 'diff']) {
    const value = obj[key];
    if (typeof value !== 'string') continue;
    for (const line of value.split(/\r?\n/)) {
      const match = PATCH_PATH.exec(line) ?? DIFF_PATH.exec(line);
      const path = match ? (match[1] ?? match[2] ?? match[3]) : undefined;
      if (path && path !== '/dev/null') raw.push(path);
    }
  }
  return [...new Set(raw.map(path => relativePath(path, cwd, root)).filter((path): path is string => !!path))];
}

function git(cwd: string, args: string[]): string[] | undefined {
  try {
    const output = execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return output ? output.split(/\r?\n/).map(line => line.trim()).filter(Boolean) : [];
  } catch {
    return undefined;
  }
}

function gitChangedPaths(command: string, cwd?: string): string[] | undefined {
  if (!cwd) return [];
  if (/\bcommit\b/.test(command)) {
    return git(cwd, ['diff', '--name-only', 'HEAD']) ?? git(cwd, ['diff', '--cached', '--name-only']);
  }
  if (/\bpush\b/.test(command)) {
    for (const args of [
      ['diff', '--name-only', '@{upstream}...HEAD'],
      ['diff', '--name-only', 'origin/HEAD...HEAD'],
      ['diff', '--name-only', 'origin/main...HEAD'],
      ['diff', '--name-only', 'main...HEAD'],
      ['diff', '--name-only', 'HEAD~1..HEAD'],
    ]) {
      const paths = git(cwd, args);
      if (paths) return paths;
    }
    return undefined;
  }
  return [];
}

/** Repository root for a cwd (git top-level when available), so rules stay repo-relative. */
function repositoryRoot(cwd?: string): string | undefined {
  if (!cwd) return undefined;
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return top || cwd;
  } catch {
    return cwd;
  }
}

function affectedPaths(toolName: string, args: unknown, cwd?: string, root?: string): { paths: string[]; unresolved?: string } {
  if (isFileChangingTool(toolName)) return { paths: toolPaths(toolName, args, cwd, root) };
  if (isStateChangingCommand(toolName, args)) {
    const command = commandOf(args);
    if (/\bgit\b/.test(command) && /\b(?:commit|push)\b/.test(command)) {
      const paths = gitChangedPaths(command, cwd);
      if (paths === undefined) {
        return {
          paths: [],
          unresolved: `could not determine the changed paths for git ${/\bpush\b/.test(command) ? 'push' : 'commit'}`,
        };
      }
      return { paths };
    }
  }
  return { paths: [] };
}

/**
 * Evaluate the project's path rules for a tool call. Never throws: a read or
 * parse failure is reported as a warning, and an unknown tool/path is allowed.
 */
export async function rulesBeforeWork(input: RuleGateInput): Promise<RuleGateResult> {
  try {
    const root = repositoryRoot(input.cwd);
    const affected = affectedPaths(input.toolName, input.args, input.cwd, root);
    if (!affected.paths.length && !affected.unresolved) return { action: 'allow' };
    if (!await getActiveProjectSpec(input.collection)) return { action: 'allow' };
    let rules: ProjectRule[];
    try {
      rules = (await getProjectRules(input.collection)).rules;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { action: 'warn', reason: `YAPA: project rules for ${input.collection} could not be read: ${message}.` };
    }
    const pathRules = rules.filter((rule): rule is Extract<ProjectRule, { kind: 'paths' }> => rule.kind === 'paths');
    if (!pathRules.length) return { action: 'allow' };
    if (affected.unresolved) {
      return { action: 'warn', reason: `YAPA: project rules could not be checked: ${affected.unresolved}.` };
    }
    const paths = affected.paths;

    let tags: string[] = [];
    let tagsKnown = true;
    if (input.taskId) {
      const task = await getTask(input.taskId).catch(() => null);
      if (task && task.collection === input.collection) tags = metadataList(task.metadata.tags);
      else tagsKnown = false;
    }
    const policy = await getProjectLifecyclePolicy(input.collection).catch(() => null);
    const categories: LifecycleCategory[] = ['code'];
    if (policy?.protectedPaths.some(pattern => paths.some(path => matchesGlob(pattern, path)))) categories.push('protected_paths');
    const context = { tags, categories };

    const failures: Array<{ id: string; mode: 'warn' | 'block'; reason: string }> = [];
    let skippedForUnknownTags = 0;
    for (const rule of pathRules) {
      const tagConditioned = !!(rule.when?.tags?.length || rule.when?.anyTags?.length
        || rule.unless?.tags?.length || rule.unless?.anyTags?.length);
      if (!tagsKnown && tagConditioned) {
        skippedForUnknownTags += 1;
        continue;
      }
      if (!projectRuleApplies(rule, context)) continue;
      const check = checkProjectPathRule(rule, paths);
      if (!check.passed) failures.push({ id: rule.id, mode: rule.mode, reason: check.reason ?? 'failed' });
    }
    const blocking = failures.filter(failure => failure.mode === 'block');
    if (blocking.length) {
      return {
        action: 'deny',
        reason: `YAPA: project rule${blocking.length === 1 ? '' : 's'} ${blocking.map(f => `${f.id} (${f.reason})`).join('; ')}.`,
      };
    }
    if (failures.length) {
      const skipped = skippedForUnknownTags
        ? ` ${skippedForUnknownTags} tag-conditioned project rule(s) were not checked because the task tags could not be read.`
        : '';
      return {
        action: 'warn',
        reason: `YAPA: project rule${failures.length === 1 ? '' : 's'} ${failures.map(f => `${f.id} (${f.reason})`).join('; ')}.${skipped}`,
      };
    }
    if (skippedForUnknownTags) {
      return {
        action: 'warn',
        reason: `YAPA: task tags could not be resolved, so ${skippedForUnknownTags} tag-conditioned project rule(s) were not checked.`,
      };
    }
    return { action: 'allow' };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { action: 'warn', reason: `YAPA: project rules could not be checked: ${message}.` };
  }
}
