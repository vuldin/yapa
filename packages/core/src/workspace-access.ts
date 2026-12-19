/**
 * Workspace task routing and visibility (YAPA-SCOPE-1, YAPA-DATA-1,
 * YAPA-FLOW-1).
 *
 * A workspace is the permission and visibility unit for tasks; a project or
 * repository inside it remains the task-definition level. The workspace's
 * YAPA collection is the collection its folder maps to (project-*, customer-*,
 * private-* or local-*); a collection not bound to any workspace folder is
 * not a workspace for this rule. A session in one workspace may list and claim
 * tasks in that workspace only, by default. A task may be filed for another
 * workspace: creation routes to the workspace named or referenced by the
 * request rather than the session's folder, and ambiguity is left for the
 * person to answer. Work that spans projects is represented by a
 * workspace-level parent with per-project children inside the workspace.
 *
 * Grants are explicit workspace-pair allowances a person records (the
 * access-approval flow supplies them); none exist by default.
 */
import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { detectCollection } from './scope.js';
import { allProjectRoots, readScopeSettings, type ScopeSettings } from './scope-file.js';
import { listCollections } from './store/index.js';
import { getTask } from './tasks/update.js';
import { workspaceAccessTargets } from './workspace-grants.js';

export class WorkspaceAccessError extends Error {
  readonly code = 'workspace_access';
  constructor(readonly sessionWorkspace: string, readonly targetWorkspace: string, message?: string) {
    super(message ?? (
      `Tasks in workspace \`${targetWorkspace}\` are not visible from this session's workspace \`${sessionWorkspace}\`. `
      + 'YAPA sessions list and claim only tasks in their own workspace by default '
      + `(YAPA-SCOPE-1, YAPA-DATA-1). Work in a session in \`${targetWorkspace}\`, or ask a person for a cross-workspace access grant.`
    ));
    this.name = 'WorkspaceAccessError';
  }
}

export class TaskWorkspaceRoutingError extends Error {
  readonly code = 'task_workspace_routing';
  constructor(readonly candidates: string[], message?: string) {
    super(message ?? (
      `The target workspace is ambiguous: the request references ${candidates.map(name => `\`${name}\``).join(', ')}. `
      + 'Ask the user which workspace this task belongs to, then create it again with `collection` set to that workspace.'
    ));
    this.name = 'TaskWorkspaceRoutingError';
  }
}

/** A recorded allowance for one workspace to see and claim in another. */
export interface WorkspaceGrant {
  from: string;
  to: string;
}

export interface TaskWorkspaceRoute {
  /** The workspace collection selected for the new task. */
  collection: string;
  /** Candidate workspaces named or referenced by the request. */
  candidates: string[];
  /** Set when the request points at more than one workspace; ask the person then. */
  ambiguous?: string[];
  /** True when the request, not the session's folder, chose the workspace. */
  routed: boolean;
  reason: string;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function safeSettings(settings?: ScopeSettings): ScopeSettings {
  if (settings) return settings;
  try {
    return readScopeSettings();
  } catch {
    return { project_roots: [], customers: [], collection_map: {}, records_elsewhere: [] };
  }
}

/**
 * The workspace folder represented by a collection, if one exists on this
 * machine. `global` is the personal collection, not a workspace folder.
 */
export function workspaceFolderForCollection(
  collection: string,
  settings?: ScopeSettings,
): string | undefined {
  if (!collection || collection === 'global') return undefined;
  const s = safeSettings(settings);
  for (const [folder, mapped] of Object.entries(s.collection_map)) {
    if (mapped === collection && isDirectory(folder)) return resolve(folder);
  }
  const match = /^(?:project|customer)-(.+)$/.exec(collection);
  if (match) {
    for (const root of allProjectRoots(s)) {
      const candidate = join(root, match[1]);
      if (isDirectory(candidate)) return resolve(candidate);
    }
  }
  return undefined;
}

/**
 * Whether a session in `sessionWorkspace` may list, read or claim tasks in
 * `targetCollection`. Equal workspaces are always allowed; personal `global`
 * is not a workspace; otherwise two different workspace folders are separate
 * unless a recorded grant connects them. A target collection not attached to
 * any workspace folder is not a workspace and stays usable.
 */
export function sessionMayAccessTaskWorkspace(
  sessionWorkspace: string | undefined,
  targetCollection: string,
  opts: { settings?: ScopeSettings; grants?: readonly WorkspaceGrant[] } = {},
): boolean {
  if (!sessionWorkspace || !targetCollection) return true;
  if (sessionWorkspace === targetCollection) return true;
  if (sessionWorkspace === 'global' || targetCollection === 'global') return true;
  const grants = [
    ...workspaceAccessTargets(sessionWorkspace).map(to => ({ from: sessionWorkspace, to })),
    ...(opts.grants ?? []),
  ];
  if (grants.some(grant => grant.from === sessionWorkspace && grant.to === targetCollection)) return true;
  const settings = safeSettings(opts.settings);
  const fromFolder = workspaceFolderForCollection(sessionWorkspace, settings);
  const toFolder = workspaceFolderForCollection(targetCollection, settings);
  if (!toFolder) return true;
  if (!fromFolder) return false;
  return resolve(fromFolder) === resolve(toFolder);
}

/** Throw when the session may not see the target workspace's tasks. */
export function assertTaskWorkspaceAccess(
  sessionWorkspace: string | undefined,
  targetCollection: string,
  opts: { settings?: ScopeSettings; grants?: readonly WorkspaceGrant[] } = {},
): void {
  if (!sessionMayAccessTaskWorkspace(sessionWorkspace, targetCollection, opts)) {
    throw new WorkspaceAccessError(sessionWorkspace ?? 'unknown', targetCollection);
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function mentionsCollection(text: string, collection: string): boolean {
  if (!collection || collection === 'global') return false;
  const pattern = new RegExp(`(?:^|[^A-Za-z0-9_-])${escapeRegExp(collection)}(?:$|[^A-Za-z0-9_-])`, 'i');
  return pattern.test(text);
}

function pathTokens(text: string): string[] {
  const out: string[] = [];
  const re = /(?:^|[\s`'"(])((?:~\/|\/)[^\s`'"<>|()[\]{}]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    let token = match[1].trim().replace(/[.,;:!?]+$/, '');
    if (!token || token.startsWith('//') || token.includes('://')) continue;
    if (token.startsWith('~/')) token = join(homedir(), token.slice(2));
    out.push(token);
  }
  return out;
}

async function referencesFromPaths(text: string, sessionFolder: string | undefined): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (const raw of pathTokens(text)) {
    let candidate = raw;
    if (!isAbsolute(candidate)) candidate = resolve(sessionFolder ?? process.cwd(), candidate);
    try {
      if (existsSync(candidate) && !isDirectory(candidate)) candidate = dirname(candidate);
    } catch {
      // Keep the path as written; detectCollection works from path shape.
    }
    const detection = await detectCollection(candidate).catch(() => undefined);
    if (!detection || detection.collection === 'global') continue;
    if (!found.has(detection.collection)) found.set(detection.collection, raw);
  }
  return found;
}

/**
 * Choose the workspace for a new task from the request and its referenced
 * paths/repos, never just the session's cwd. An explicit workspace/collection
 * name in the request wins over incidental paths; two or more workspaces are
 * reported as ambiguous so the caller asks the person.
 */
export async function routeTaskWorkspace(input: {
  text: string;
  sessionFolder?: string;
  sessionCollection?: string;
  collections?: readonly string[];
  settings?: ScopeSettings;
}): Promise<TaskWorkspaceRoute> {
  const text = input.text ?? '';
  const sessionCollection = input.sessionCollection
    ?? (input.sessionFolder ? (await detectCollection(input.sessionFolder).catch(() => undefined))?.collection : undefined);
  const fallback = sessionCollection ?? 'global';
  const settings = safeSettings(input.settings);
  const known = new Set<string>(input.collections ?? []);
  for (const name of await listCollections().catch(() => [])) known.add(name.name);
  for (const name of Object.values(settings.collection_map)) known.add(name);
  known.delete('global');

  const explicit = [...known]
    .filter(name => mentionsCollection(text, name))
    .sort();
  if (explicit.length === 1) {
    return {
      collection: explicit[0],
      candidates: explicit,
      routed: true,
      reason: `the request names workspace \`${explicit[0]}\``,
    };
  }
  if (explicit.length > 1) {
    return {
      collection: explicit[0],
      candidates: explicit,
      ambiguous: explicit,
      routed: true,
      reason: `the request names several workspaces: ${explicit.map(name => `\`${name}\``).join(', ')}`,
    };
  }

  const referenced = await referencesFromPaths(text, input.sessionFolder);
  const pathCandidates = [...referenced.keys()].sort();
  if (pathCandidates.length === 1) {
    return {
      collection: pathCandidates[0],
      candidates: pathCandidates,
      routed: true,
      reason: `referenced path ${referenced.get(pathCandidates[0])} belongs to workspace \`${pathCandidates[0]}\``,
    };
  }
  if (pathCandidates.length > 1) {
    return {
      collection: pathCandidates[0],
      candidates: pathCandidates,
      ambiguous: pathCandidates,
      routed: true,
      reason: `referenced paths belong to several workspaces: ${pathCandidates.map(name => `\`${name}\``).join(', ')}`,
    };
  }

  return {
    collection: fallback,
    candidates: [],
    routed: false,
    reason: sessionCollection
      ? `no other workspace is referenced; using the session workspace \`${sessionCollection}\``
      : 'no workspace is referenced; using `global`',
  };
}

/**
 * Workspace fence at the tool layer for task tools. List, search and claim
 * tools may only name or resolve to the session's workspace; task creation is
 * deliberately not fenced because creation routes to its target workspace
 * (routeTaskWorkspace) and may file work for another workspace.
 */
export async function assertTaskToolWorkspaceAccess(
  tool: string,
  args: Record<string, unknown> | undefined,
  sessionWorkspace: string | undefined,
  opts: { settings?: ScopeSettings; grants?: readonly WorkspaceGrant[] } = {},
): Promise<void> {
  if (!sessionWorkspace) return;
  const name = tool.replace(/^yapa_/, '');
  if (!name.startsWith('task_') || name === 'task_create') return;
  const checkCollection = (collection: unknown): void => {
    if (typeof collection !== 'string' || !collection.trim()) return;
    assertTaskWorkspaceAccess(sessionWorkspace, collection.trim(), opts);
  };
  const checkTask = async (id: unknown): Promise<void> => {
    if (typeof id !== 'string' || !id.trim()) return;
    const task = await getTask(id.trim()).catch(() => null);
    if (task) checkCollection(task.collection);
  };
  switch (name) {
    case 'task_list':
      checkCollection(args?.collection);
      await checkTask(args?.id);
      break;
    case 'task_search':
    case 'task_audit':
      checkCollection(args?.collection);
      break;
    case 'task_next':
      checkCollection(args?.collection);
      await checkTask(args?.parent);
      break;
    case 'task_update':
    case 'task_complete':
    case 'task_close':
    case 'task_delete':
    case 'task_integrate':
      await checkTask(args?.id);
      break;
    case 'task_add_dependency':
    case 'task_remove_dependency':
      await checkTask(args?.task_id);
      await checkTask(args?.depends_on_id);
      break;
    default:
      break;
  }
}
