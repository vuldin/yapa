/**
 * The session read fence (YAPA-DATA-1): a session whose scope is linked to
 * the remote (a shared collection, with sync configured) reads only shared
 * collections. `global` (the user's personal collection), `private-*` and
 * `local-*` never reach it: a search with no collection skips them, and
 * naming one is refused. There is no override; a person who wants those
 * records opens a session in a personal scope. Sessions that are not linked
 * read everything, as before.
 */
import { isRemoteLinked } from '../sync/backend.js';
import { domainOf, isUnassignedDomain } from '../sync/remotes.js';
import { isSyncableCollection } from '../sync/syncable.js';
import { getDocumentsByFilter, getDocumentsByIds, listCollections } from '../store/index.js';

export class SessionFenceError extends Error {
  readonly code = 'session_fence';
  constructor(readonly collection: string, readonly scope: string, what?: string, message?: string) {
    super(message ?? (
      `${what ?? `\`${collection}\` is personal or local-only`}, and this session's scope \`${scope}\` syncs to a shared database, `
      + 'so YAPA does not read it here (YAPA-DATA-1). Open a session in a personal scope (global or a private-* folder) to read it'
      + (collection ? '.' : ', or name a shared collection.')
    ));
    this.name = 'SessionFenceError';
  }
}

/** Is the session in `scope` fenced: linked to the remote? */
export function sessionFenced(scope: string | undefined): scope is string {
  return !!scope && isRemoteLinked(scope);
}

/** May a session in `scope` read `collection`: on a remote, only collections on that same remote. */
export function sessionMayRead(scope: string | undefined, collection: string): boolean {
  return !sessionFenced(scope) || domainOf(collection) === domainOf(scope);
}

/** How a domain reads to a person. */
function describeDomain(domain: string): string {
  if (!domain) return 'personal';
  if (isUnassignedDomain(domain)) return `a shared project with no remote assigned (${domain.slice(1)})`;
  return `on the remote ${domain}`;
}

/** The refusal for `collection`, worded for whether it is personal or on another remote. */
function fenceError(collection: string, scope: string, what?: string): SessionFenceError {
  // The session's own project has no remote yet: it is kept on its own.
  if (isUnassignedDomain(domainOf(scope))) {
    return new SessionFenceError(collection, scope, undefined,
      `${what ?? `\`${collection}\``} is outside this session's project \`${scope}\`, which has no remote assigned yet, so YAPA keeps it on its own `
      + '(YAPA-DATA-1): nothing from another collection enters it until it is assigned. Assign it a remote (scope tool assign_remote, '
      + '`yapa scope assign-remote`) or put its folder under a remote\'s project root.');
  }
  if (!isSyncableCollection(collection) || !domainOf(collection)) return new SessionFenceError(collection, scope, what);
  return new SessionFenceError(collection, scope, undefined,
    `${what ?? `\`${collection}\``} syncs to another remote (${domainOf(collection)}) than this session's scope \`${scope}\` (${domainOf(scope)}), `
    + 'so YAPA does not touch it here (YAPA-DATA-1). Open a session in that project\'s folder to work on it.');
}

/** Throw SessionFenceError when a session in `scope` names a collection it may not read. */
export function assertSessionMayRead(scope: string | undefined, collection: string | undefined): void {
  if (collection && sessionFenced(scope) && !sessionMayRead(scope, collection)) throw fenceError(collection, scope);
}

/** The collection names a session in `scope` may read, out of `names`. */
export function sessionReadable<T extends string | { name: string }>(scope: string | undefined, names: T[]): T[] {
  if (!sessionFenced(scope)) return names;
  return names.filter(n => sessionMayRead(scope, typeof n === 'string' ? n : n.name));
}

/** The collection a memory or task id lives in (a chunked memory by its base id), or undefined. */
export async function recordCollection(id: string): Promise<string | undefined> {
  for (const c of await listCollections().catch(() => [])) {
    const [doc] = await getDocumentsByIds(c.name, [id]).catch(() => []);
    if (doc) return c.name;
    const chunks = await getDocumentsByFilter(c.name, { parent_id: id }, 1).catch(() => []);
    if (chunks.length) return c.name;
  }
  return undefined;
}

/** Arguments naming one record by id, in every tool that takes one. */
const ID_KEYS = ['id', 'task_id', 'task', 'depends_on_id', 'supersedes', 'replaced_by', 'duplicate_of', 'superseded_by'] as const;
/** Arguments naming several records by id. */
const ID_LIST_KEYS = ['ids', 'member_ids', 'task_ids', 'disposition_ids'] as const;
/** Arguments naming a collection to read, change or write into. */
const COLLECTION_KEYS = ['collection', 'from', 'into'] as const;
/** Tools with nothing to fence: configuration, status and coordination of the setup itself. */
const EXEMPT_TOOLS = new Set(['scope', 'status', 'sync', 'setup_instructions', 'uninstall', 'collection_create', 'collection_list']);
/** Tools that read every collection when no collection is named. */
const UNSCOPED_SCANS = new Set(['memory_expire', 'memory_harvest_summaries', 'janitor_now']);
/** Tools that write: a personal session may not point them at a shared collection (D2). */
const WRITE_TOOLS = new Set([
  'memory_store', 'memory_update', 'memory_forget', 'compaction_apply', 'journal_append', 'journal_consolidate',
  'task_create', 'task_update', 'task_complete', 'task_close', 'task_delete', 'task_add_dependency', 'task_remove_dependency',
  'collection_delete', 'janitor_now', 'decay_sweep', 'lease', 'counter_next',
]);

function isWrite(name: string, args: Record<string, unknown>): boolean {
  if (WRITE_TOOLS.has(name)) return true;
  if (name === 'collection_merge') return args.dry_run !== true;
  if (name === 'trash') return (args.action ?? 'list') !== 'list';
  if (name === 'memory_expire' || name === 'memory_harvest_summaries' || name === 'memory_sweep_findings') return args.apply === true;
  if (name === 'task_next') return args.claim === true;
  if (name === 'act') return args.action !== undefined && args.action !== 'list';
  return false;
}

/** The domain each session started in (D6), by session id. */
const sessionDomains = new Map<string, string>();

/** Tests: forget the domains sessions started in. */
export function resetSessionDomains(): void {
  sessionDomains.clear();
}

/**
 * The tool-level boundary (YAPA-DATA-1; multi-remote design vuldin-845):
 * - a session whose scope is on a remote may not name, by collection or by id,
 *   anything outside that remote: not `global`, `private-*` or `local-*`, nor a
 *   collection on another remote (D1); a scan over every collection must name one;
 * - a session in a personal scope reads anything, but writes only to personal
 *   collections, never to a shared one (D2);
 * - links and merges between remotes are refused through the same checks (D5);
 * - a session keeps the domain of its first YAPA call: once started on one
 *   remote (or as personal), a call from another one is refused (D6).
 * `tool` is the tool name with or without the `yapa_` prefix; `session`
 * identifies the session for D6 (no session: D6 is not checked).
 */
export async function assertToolMayTouch(
  tool: string, args: Record<string, unknown> | undefined, scope: string | undefined, session?: string,
): Promise<void> {
  const name = tool.replace(/^yapa_/, '');
  if (EXEMPT_TOOLS.has(name)) return;
  const linked = sessionFenced(scope);
  const domain = scope ? domainOf(scope) : '';
  if (session && scope) {
    const first = sessionDomains.get(session);
    if (first === undefined) sessionDomains.set(session, domain);
    else if (first !== domain) {
      throw new SessionFenceError(scope, scope, undefined,
        `This session started ${first ? describeDomain(first) : 'in a personal scope'}, and its scope \`${scope}\` is now ${describeDomain(domain)}; `
        + 'YAPA keeps a session on one side, so its context never carries the other\'s data. Start a new session for this folder.');
    }
  }
  if (!args) return;
  const write = isWrite(name, args);
  if (!linked && !write) return;
  const allowed = (collection: string) => domainOf(collection) === domain;
  for (const key of COLLECTION_KEYS) {
    const v = args[key];
    // A merge's dry run only counts what would move: its target is not written.
    if (key === 'into' && name === 'collection_merge' && args.dry_run === true) continue;
    if (typeof v === 'string' && v.trim() && !allowed(v.trim())) {
      if (linked) throw fenceError(v.trim(), scope!);
      throw new SessionFenceError(v.trim(), scope ?? 'global', undefined,
        `\`${v.trim()}\` is a shared collection, and this session's scope is personal: YAPA does not write it from here (YAPA-DATA-1). Open a session in that project's folder to change it.`);
    }
  }
  const named = typeof args.collection === 'string' && args.collection.trim();
  if (linked && !named && (UNSCOPED_SCANS.has(name) || (name === 'trash' && (args.action ?? 'list') === 'list'))) {
    throw new SessionFenceError('', scope!, `\`${name}\` without a collection reads every collection, including personal and local-only ones`);
  }
  const ids = new Set<string>();
  for (const key of ID_KEYS) {
    const v = args[key];
    if (typeof v === 'string' && v.trim()) ids.add(v.trim());
  }
  for (const key of ID_LIST_KEYS) {
    const v = args[key];
    if (Array.isArray(v)) for (const x of v) if (typeof x === 'string' && x.trim()) ids.add(x.trim());
  }
  // A typed memory's learned items carry their own task/disposition links.
  for (const list of [args.learned]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      for (const key of ['task_ids', 'disposition_ids'] as const) {
        const v = (item as Record<string, unknown> | null)?.[key];
        if (Array.isArray(v)) for (const x of v) if (typeof x === 'string' && x.trim()) ids.add(x.trim());
      }
    }
  }
  for (const id of ids) {
    const collection = await recordCollection(id);
    if (!collection || allowed(collection)) continue;
    if (linked) {
      throw domainOf(collection)
        ? fenceError(collection, scope!, `\`${id}\``)
        : new SessionFenceError(collection, scope!, `\`${id}\` is in a personal or local-only collection`);
    }
    throw new SessionFenceError(collection, scope ?? 'global', undefined,
      `\`${id}\` is in a shared collection, and this session's scope is personal: YAPA does not write it from here (YAPA-DATA-1). Open a session in that project's folder to change it.`);
  }
}
