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
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { detectCollection } from './scope.js';
import { allProjectRoots, readScopeSettings, type ScopeSettings } from './scope-file.js';
import { getDocumentsByIds, listCollections } from './store/index.js';
import { taskIdsInText } from './tasks/duplicates.js';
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
  /** Project/workspace names the request mentions that match no known workspace. */
  unresolved?: string[];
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

/**
 * Ordinary names a request can use for a workspace: the project/customer
 * suffix (`project-yapa` → `yapa`) and the basename of a folder mapped to the
 * collection. The literal collection name is matched separately.
 */
function workspaceAliases(collection: string, settings: ScopeSettings): string[] {
  if (!collection || collection === 'global') return [];
  const aliases = new Set<string>();
  const suffix = /^(?:project|customer|private|local)-(.+)$/.exec(collection);
  if (suffix?.[1]) aliases.add(suffix[1].toLowerCase());
  for (const [folder, mapped] of Object.entries(settings.collection_map)) {
    if (mapped === collection) aliases.add(basename(folder).toLowerCase());
  }
  aliases.delete(collection.toLowerCase());
  return [...aliases].filter(alias => alias.length >= 2);
}

/**
 * A project named in ordinary language, not just as a collection name:
 * "the YAPA project", "project yapa", "project named YAPA", "YAPA's docs", "yapa repo".
 * Generic folder names still need one of these contexts, so an incidental
 * word in prose is not mistaken for a workspace.
 */
function mentionsProjectAlias(text: string, alias: string): boolean {
  const a = escapeRegExp(alias);
  const boundary = '(?=$|[^A-Za-z0-9_-])';
  const patterns = [
    new RegExp(`(?:^|[^A-Za-z0-9_-])(?:project|workspace|repo|repository|codebase|collection)\\s+(?:named\\s+|called\\s+)?["'\`]?${a}["'\`]?${boundary}`, 'i'),
    new RegExp(`(?:^|[^A-Za-z0-9_-])${a}(?:['’]s)?\\s+(?:project|workspace|repo|repository|codebase|collection|docs?|documentation|spec|tasks?|issues?|code)\\b`, 'i'),
  ];
  return patterns.some(re => re.test(text));
}

/** Workspaces explicitly declared as `workspace <name>` / `collection <name>`. */
function declaredWorkspaces(text: string, aliasIndex: ReadonlyMap<string, string[]>): string[] {
  const out = new Set<string>();
  const re = /\b(?:workspace|collection)\s+(?:named\s+|called\s+)?["'`]?([A-Za-z0-9][A-Za-z0-9._-]*)["'`]?/gi;
  for (const match of text.matchAll(re)) {
    const token = match[1].replace(/[.,;:!?]+$/, '').toLowerCase();
    if (GENERIC_PROJECT_WORDS.has(token)) continue;
    for (const collection of aliasIndex.get(token) ?? []) out.add(collection);
  }
  return [...out].sort();
}

/** Existing project folders under configured roots, even before their first collection write. */
function projectFolderCollections(settings: ScopeSettings): string[] {
  const out: string[] = [];
  for (const root of allProjectRoots(settings)) {
    try {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || /[^A-Za-z0-9._-]/.test(entry.name)) continue;
        out.push(settings.customers.includes(entry.name) ? `customer-${entry.name}` : `project-${entry.name}`);
      }
    } catch {
      // A missing or unreadable root contributes no aliases; path detection still works.
    }
  }
  return out;
}

function pathTokens(text: string): string[] {
  const out: string[] = [];
  // Absolute paths, `~/...`, and path-like relative tokens (including repo
  // slugs such as `github.com/org/yapa`). Words without a separator are not
  // treated as paths here.
  const re = /(?:^|[\s`'"(=])((?:~\/|\/|\.{1,2}\/|[A-Za-z0-9._-]+\/)[^\s`'"<>|()[\]{}]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    let token = match[1].trim().replace(/[.,;:!?]+$/, '');
    if (!token || token.startsWith('//') || token.includes('://')) continue;
    out.push(token);
  }
  return out;
}

function memoryIdsInText(text: string): string[] {
  const ids = new Set<string>();
  const re = /(?<![A-Za-z0-9_-])(mem-[A-Za-z0-9_-]+)(?![A-Za-z0-9_-])/g;
  for (const match of text.matchAll(re)) ids.add(match[1]);
  return [...ids];
}

async function referencesFromPaths(
  text: string,
  sessionFolder: string | undefined,
  aliasIndex: ReadonlyMap<string, string[]>,
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const add = (collection: string, raw: string): void => {
    if (!collection || collection === 'global') return;
    if (!found.has(collection)) found.set(collection, raw);
  };
  const bySegments = (raw: string): void => {
    for (const segment of raw.split(/[\\/]+/).filter(Boolean)) {
      for (const collection of aliasIndex.get(segment.toLowerCase()) ?? []) add(collection, raw);
    }
  };
  for (const raw of pathTokens(text)) {
    const expanded = raw.startsWith('~/') ? join(homedir(), raw.slice(2)) : raw;
    const candidate = isAbsolute(expanded) ? expanded : resolve(sessionFolder ?? process.cwd(), expanded);
    const absolute = isAbsolute(expanded);
    let existing = false;
    try {
      existing = existsSync(candidate);
    } catch {
      existing = false;
    }
    if (absolute || existing) {
      const target = existing && !isDirectory(candidate) ? dirname(candidate) : candidate;
      const detection = await detectCollection(target).catch(() => undefined);
      if (detection && detection.collection !== 'global') {
        add(detection.collection, raw);
        continue;
      }
    }
    // A relative or repo-slug path can still name its workspace by a segment:
    // `yapa/docs/tasks.md`, `github.com/vuldin/yapa`.
    bySegments(raw);
  }
  return found;
}

async function referencesFromDocuments(text: string, known: ReadonlySet<string>): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (const id of taskIdsInText(text)) {
    const task = await getTask(id).catch(() => null);
    if (task && task.collection !== 'global') found.set(task.collection, `task ${id}`);
  }
  const memoryIds = memoryIdsInText(text);
  if (memoryIds.length) {
    for (const collection of known) {
      if (collection === 'global') continue;
      const docs = await getDocumentsByIds(collection, memoryIds).catch(() => []);
      for (const doc of docs) {
        if (!found.has(collection)) found.set(collection, `memory ${doc.id}`);
      }
    }
  }
  return found;
}

const GENERIC_PROJECT_WORDS = new Set([
  'this', 'that', 'the', 'a', 'an', 'new', 'current', 'same', 'other', 'another',
  'my', 'your', 'our', 'their', 'its', 'each', 'every', 'any', 'some', 'one',
  'local', 'remote', 'separate', 'target', 'owning', 'active', 'latest', 'whole',
  'entire', 'main', 'next', 'previous', 'old', 'given', 'named', 'own', 'code',
  'source', 'destination', 'work', 'task', 'tasks', 'session', 'branch', 'feature',
  'bug', 'issue', 'repo', 'repository', 'project', 'workspace', 'folder', 'file',
  'owner', 'spec', 'specs', 'documentation', 'docs', 'rules', 'readme', 'plan',
  'management', 'setup', 'config', 'configuration', 'structure', 'files', 'directory',
  'collection', 'record', 'records', 'history', 'codebase', 'guidance', 'requirements',
  'constraints', 'context', 'state', 'status', 'name', 'names', 'decision', 'decisions',
  'workstream', 'board', 'flow', 'list', 'notes', 'details', 'summary', 'overview',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'has', 'have', 'had', 'do', 'does',
  'did', 'can', 'could', 'should', 'would', 'will', 'may', 'might', 'must', 'not', 'no',
  'only', 'also', 'just', 'then', 'than', 'when', 'where', 'which', 'who', 'whom', 'whose',
  'what', 'how', 'why', 'or', 'and', 'but', 'if', 'so', 'as', 'at', 'by', 'for', 'from',
  'in', 'into', 'of', 'off', 'on', 'onto', 'out', 'over', 'per', 'to', 'up', 'via', 'with',
  'within', 'without', 'needs', 'need', 'uses', 'use', 'make', 'goes', 'go', 'about',
]);

/** Project-like names in the request that match no known workspace. */
function unknownProjectMentions(
  text: string,
  known: ReadonlySet<string>,
  aliases: ReadonlyMap<string, string[]>,
): string[] {
  const out = new Set<string>();
  const consider = (raw: string): void => {
    const name = raw.trim().replace(/[.,;:!?]+$/, '');
    const lower = name.toLowerCase();
    if (!lower || lower.length < 2 || GENERIC_PROJECT_WORDS.has(lower)) return;
    // A two-letter lowercase word after "project"/"workspace" is prose, not a name.
    if (lower.length < 3 && raw === raw.toLowerCase()) return;
    if (known.has(lower) || aliases.has(lower)) return;
    if (known.has(`project-${lower}`) || known.has(`customer-${lower}`)) return;
    out.add(name);
  };
  for (const m of text.matchAll(/\b(?:in|for|to|of|from|within|under|about|into)\s+(?:the\s+)?(?:project|workspace|repo|repository)\s+(?:named\s+|called\s+)?["'`]?([A-Za-z0-9][A-Za-z0-9._-]{1,})["'`]?/gi)) {
    consider(m[1]);
  }
  for (const m of text.matchAll(/\b(?:project|workspace|repo|repository)\s+(?:named|called)\s+["'`]?([A-Za-z0-9][A-Za-z0-9._-]{1,})["'`]?/gi)) {
    consider(m[1]);
  }
  for (const m of text.matchAll(/\b([A-Za-z0-9][A-Za-z0-9._-]{1,})(?:['’]s)?\s+(?:project|workspace|repo|repository)\b/gi)) {
    consider(m[1]);
  }
  for (const m of text.matchAll(/\b((?:project|customer|private|local)-[A-Za-z0-9._-]+)\b/gi)) {
    const name = m[1];
    if (!known.has(name) && !aliases.has(name.toLowerCase())) out.add(name);
  }
  return [...out];
}

/**
 * Choose the workspace for a new task from the request and its referenced
 * paths/repos, never just the session's cwd. An explicit workspace/collection
 * or project name in the request wins over incidental paths. A task or memory
 * reference in another workspace selects that workspace; otherwise referenced
 * paths, repos, docs/spec paths and project names select it. Two or more
 * workspaces are reported as ambiguous, and a named project with no known
 * workspace is reported as unresolved, so the caller asks the person instead
 * of defaulting to the session workspace.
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
  for (const name of projectFolderCollections(settings)) known.add(name);
  known.delete('global');

  const aliases = new Map<string, string[]>();
  for (const collection of known) {
    for (const alias of [collection.toLowerCase(), ...workspaceAliases(collection, settings)]) {
      const list = aliases.get(alias) ?? [];
      if (!list.includes(collection)) list.push(collection);
      aliases.set(alias, list);
    }
  }
  // Alias keys also serve path-segment lookup; a literal collection segment
  // (`project-yapa/docs`) is covered by the same map.

  // A declaration of the workspace/collection the request is running in is
  // the primary owner; background prose naming another project does not make
  // that explicit declaration ambiguous.
  const declared = declaredWorkspaces(text, aliases);
  if (declared.length === 1) {
    return {
      collection: declared[0],
      candidates: declared,
      routed: true,
      reason: `the request declares workspace \`${declared[0]}\``,
    };
  }
  if (declared.length > 1) {
    return {
      collection: declared[0],
      candidates: declared,
      ambiguous: declared,
      routed: true,
      reason: `the request declares several workspaces: ${declared.map(name => `\`${name}\``).join(', ')}`,
    };
  }

  const explicit = new Map<string, string>();
  for (const name of [...known].sort()) {
    if (mentionsCollection(text, name)) {
      if (!explicit.has(name)) explicit.set(name, `the request names workspace \`${name}\``);
    }
  }
  for (const [alias, collections] of [...aliases].sort(([a], [b]) => b.length - a.length)) {
    if (collections.length === 1 && collections[0] === alias) continue; // literal collection already matched above
    if (!mentionsProjectAlias(text, alias)) continue;
    for (const collection of collections) {
      if (!explicit.has(collection)) {
        explicit.set(collection, `the request names project \`${alias}\` (workspace \`${collection}\`)`);
      }
    }
  }
  const explicitNames = [...explicit.keys()].sort();
  if (explicitNames.length === 1) {
    return {
      collection: explicitNames[0],
      candidates: explicitNames,
      routed: true,
      reason: explicit.get(explicitNames[0])!,
    };
  }
  if (explicitNames.length > 1) {
    return {
      collection: explicitNames[0],
      candidates: explicitNames,
      ambiguous: explicitNames,
      routed: true,
      reason: `the request names several workspaces: ${explicitNames.map(name => `\`${name}\``).join(', ')}`,
    };
  }

  const referencedDocuments = await referencesFromDocuments(text, known);
  const documentCollections = [...referencedDocuments.keys()].sort();
  // A reference to work in the session's own workspace is not a cross-workspace
  // signal; a reference to another workspace selects that workspace even when
  // incidental paths mention the session's.
  if (documentCollections.some(name => name !== sessionCollection)) {
    if (documentCollections.length === 1) {
      return {
        collection: documentCollections[0],
        candidates: documentCollections,
        routed: true,
        reason: `the request references ${referencedDocuments.get(documentCollections[0])}, which belongs to workspace \`${documentCollections[0]}\``,
      };
    }
    return {
      collection: documentCollections[0],
      candidates: documentCollections,
      ambiguous: documentCollections,
      routed: true,
      reason: `the request references work in several workspaces: ${documentCollections.map(name => `\`${name}\``).join(', ')}`,
    };
  }

  const referenced = await referencesFromPaths(text, input.sessionFolder, aliases);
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

  const unresolved = unknownProjectMentions(text, known, aliases);
  if (unresolved.length) {
    return {
      collection: fallback,
      candidates: [],
      unresolved,
      routed: false,
      reason: `the request names ${unresolved.map(name => `\`${name}\``).join(', ')}, which matches no known workspace`,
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
  if (name === 'act') {
    const checkCollection = (collection: unknown): void => {
      if (typeof collection === 'string' && collection.trim()) {
        assertTaskWorkspaceAccess(sessionWorkspace, collection.trim(), opts);
      }
    };
    checkCollection(args?.collection);
    if (typeof args?.task === 'string' && args.task.trim()) {
      const task = await getTask(args.task.trim()).catch(() => null);
      if (task) checkCollection(task.collection);
    }
    return;
  }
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
