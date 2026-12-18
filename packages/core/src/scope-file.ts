/**
 * This machine's folder rules, in one JSON file in YAPA's state folder
 * (SCOPE_FILE, default ~/.local/share/yapa/scope.json):
 *
 *   project_roots   folders whose subfolders are projects (project-/customer-
 *                   collections), and the only folders a session may create
 *                   a new shared collection from
 *   customers       folder names under a root that are customers
 *   collection_map  folder → collection, checked first (how a folder gets a
 *                   private-* scope)
 *   records_elsewhere  collections whose project keeps its canonical records
 *                   (findings, decisions, questions) in its own files: there
 *                   only a memory the project publishes with an external_ref
 *                   is typed, and everything else is stored as a note
 *
 * The file is the only place these are set. `yapa scope` and the scope
 * tools edit it; every reader sees a change on its next call.
 *
 * @module @yapa/core/scope-file
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { getConfig } from './config.js';
import { lockFileFor, withFileLock, withFileLockSync, writeJsonAtomic } from './fs-lock.js';
import { isSyncableCollection, looksPrivateButShared } from './sync/syncable.js';

export interface ScopeSettings {
  project_roots: string[];
  customers: string[];
  /** Absolute folder → collection. */
  collection_map: Record<string, string>;
  /** Collections whose canonical records live in the project's own files. */
  records_elsewhere: string[];
  /**
   * Named sync remotes (multi-remote design, vuldin-845). Absent when none are defined:
   * then `YAPA_SYNC_DATABASE_URL` alone is one implicit remote. A remote's
   * database URL is a secret and never lives here: it comes from
   * `YAPA_REMOTE_<NAME>_DATABASE_URL` (sync/remotes.ts).
   */
  remotes?: RemoteSpec[];
  /**
   * Shared collection → the remote it syncs to, when several remotes are
   * defined (YAPA-DATA-1: each shared collection syncs to exactly one).
   * Absent when empty.
   */
  collection_remotes?: Record<string, string>;
}

/** One named remote as the scope file holds it: no secrets. */
export interface RemoteSpec {
  /** Short id shown in status, e.g. `home`, `work`. */
  name: string;
  /** This person's username on that remote; task ids are `<username>-<n>`. */
  username: string;
  /** Optional CA certificate file for the remote's TLS. */
  ca_cert?: string;
  /** Optional sync interval for this remote, in ms. */
  interval_ms?: number;
  /**
   * Folders whose projects sync to this remote: a folder under one of them is
   * a project (project-<folder>, customer-<name>), like a top-level project
   * root, and its shared collection is assigned to this remote.
   */
  project_roots?: string[];
}

/**
 * Every project root: the top-level ones and each remote's. A folder under any
 * of them is a project with a shared collection name.
 */
export function allProjectRoots(s: ScopeSettings): string[] {
  return [...new Set([...s.project_roots, ...(s.remotes ?? []).flatMap(r => r.project_roots ?? [])])].sort();
}

/**
 * The remote that owns `folder`: the innermost project root holding it, among
 * all roots (the same root folder detection names the project from), when
 * that root is a remote's. Undefined when no root holds it or the innermost
 * one is a top-level root, which belongs to no remote.
 */
export function remoteForFolder(folder: string, s: ScopeSettings): string | undefined {
  const owner = new Map<string, string>();
  for (const r of s.remotes ?? []) for (const root of r.project_roots ?? []) owner.set(root, r.name);
  let best: string | undefined;
  for (const root of allProjectRoots(s)) {
    if (pathWithin(folder, root) && (!best || root.length > best.length)) best = root;
  }
  return best ? owner.get(best) : undefined;
}

/** Remote name rule: it also names an environment variable and a file. */
export const REMOTE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

export type ScopeEdit =
  | { op: 'add_root' | 'remove_root'; dir: string }
  | { op: 'add_customer' | 'remove_customer'; name: string }
  | { op: 'map'; dir: string; collection: string }
  | { op: 'unmap'; dir: string }
  | { op: 'add_records_elsewhere' | 'remove_records_elsewhere'; collection: string }
  | { op: 'assign_remote'; collection: string; remote: string }
  | { op: 'unassign_remote'; collection: string };

/** Collection name rule. */
const COLLECTION_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,61}[A-Za-z0-9]$/;

const empty = (): ScopeSettings => ({ project_roots: [], customers: [], collection_map: {}, records_elsewhere: [] });

export class ScopeFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScopeFileError';
  }
}

/** `~` expanded, resolved against `base`, without a trailing separator. */
export function scopePath(dir: string, base: string = process.cwd()): string {
  const expanded = dir.trim().replace(/^~(?=[\\/]|$)/, homedir());
  return path.resolve(base, expanded);
}

function parse(text: string, file: string): ScopeSettings {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    throw new ScopeFileError(`${file} is not valid JSON (${(e as Error).message}); fix or remove it`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ScopeFileError(`${file} must hold a JSON object`);
  const o = raw as Record<string, unknown>;
  const strings = (key: string): string[] => {
    const v = o[key] ?? [];
    if (!Array.isArray(v) || v.some(x => typeof x !== 'string')) throw new ScopeFileError(`${file}: "${key}" must be a list of strings`);
    return v as string[];
  };
  const map = o.collection_map ?? {};
  if (!map || typeof map !== 'object' || Array.isArray(map) || Object.values(map).some(x => typeof x !== 'string')) {
    throw new ScopeFileError(`${file}: "collection_map" must map folders to collection names`);
  }
  const remotesRaw = o.remotes ?? [];
  if (!Array.isArray(remotesRaw)) throw new ScopeFileError(`${file}: "remotes" must be a list of remotes`);
  const remotes: RemoteSpec[] = remotesRaw.map((r, i) => {
    if (!r || typeof r !== 'object' || Array.isArray(r)) throw new ScopeFileError(`${file}: remotes[${i}] must be an object`);
    const x = r as Record<string, unknown>;
    if (typeof x.name !== 'string' || typeof x.username !== 'string') throw new ScopeFileError(`${file}: remotes[${i}] needs a "name" and a "username"`);
    if (x.database_url !== undefined || x.url !== undefined) {
      throw new ScopeFileError(`${file}: remotes[${i}] holds a database URL; put it in YAPA_REMOTE_<NAME>_DATABASE_URL instead, never in this file`);
    }
    if (x.ca_cert !== undefined && typeof x.ca_cert !== 'string') throw new ScopeFileError(`${file}: remotes[${i}].ca_cert must be a path`);
    if (x.interval_ms !== undefined && (typeof x.interval_ms !== 'number' || !(x.interval_ms > 0))) throw new ScopeFileError(`${file}: remotes[${i}].interval_ms must be a positive number`);
    if (x.project_roots !== undefined && (!Array.isArray(x.project_roots) || x.project_roots.some(v => typeof v !== 'string'))) {
      throw new ScopeFileError(`${file}: remotes[${i}].project_roots must be a list of folders`);
    }
    return {
      name: x.name, username: x.username,
      ...(x.ca_cert !== undefined ? { ca_cert: x.ca_cert as string } : {}),
      ...(x.interval_ms !== undefined ? { interval_ms: x.interval_ms as number } : {}),
      ...(Array.isArray(x.project_roots) && x.project_roots.length ? { project_roots: x.project_roots as string[] } : {}),
    };
  });
  const routes = o.collection_remotes ?? {};
  if (!routes || typeof routes !== 'object' || Array.isArray(routes) || Object.values(routes).some(x => typeof x !== 'string')) {
    throw new ScopeFileError(`${file}: "collection_remotes" must map collection names to remote names`);
  }
  return normalize({
    project_roots: strings('project_roots'), customers: strings('customers'), collection_map: map as Record<string, string>,
    records_elsewhere: strings('records_elsewhere'),
    ...(remotes.length ? { remotes } : {}),
    ...(Object.keys(routes).length ? { collection_remotes: routes as Record<string, string> } : {}),
  }, file);
}

function normalize(s: ScopeSettings, file: string): ScopeSettings {
  const abs = (dir: string, key: string) => {
    const d = dir.trim().replace(/^~(?=[\\/]|$)/, homedir());
    if (!path.isAbsolute(d)) throw new ScopeFileError(`${file}: "${key}" entry "${dir}" must be an absolute path or start with ~`);
    return path.resolve(d);
  };
  const collection_map: Record<string, string> = {};
  for (const [dir, c] of Object.entries(s.collection_map)) {
    const name = c.trim();
    if (!COLLECTION_NAME_RE.test(name)) throw new ScopeFileError(`${file}: "${name}" (mapped from ${dir}) is not a valid collection name`);
    collection_map[abs(dir, 'collection_map')] = name;
  }
  const records_elsewhere = s.records_elsewhere.map(c => c.trim());
  for (const name of records_elsewhere) {
    if (!COLLECTION_NAME_RE.test(name)) throw new ScopeFileError(`${file}: "${name}" in records_elsewhere is not a valid collection name`);
  }
  const remotes = (s.remotes ?? []).map(r => {
    const name = r.name.trim();
    const username = r.username.trim();
    if (!REMOTE_NAME_RE.test(name)) throw new ScopeFileError(`${file}: remote name "${r.name}" may use letters, digits, - and _ (up to 32)`);
    if (!username) throw new ScopeFileError(`${file}: remote "${name}" needs a username`);
    const roots = r.project_roots?.length
      ? { project_roots: [...new Set(r.project_roots.map(d => abs(d, 'remotes.project_roots')))].sort() }
      : {};
    const { project_roots: _drop, ...rest } = r;
    return { ...rest, name, username, ...(r.ca_cert !== undefined ? { ca_cert: abs(r.ca_cert, 'remotes.ca_cert') } : {}), ...roots };
  });
  // A root listed for two remotes would sync its projects to both.
  const owner = new Map<string, string>();
  for (const r of remotes) {
    for (const root of r.project_roots ?? []) {
      const other = owner.get(root);
      if (other && other !== r.name) throw new ScopeFileError(`${file}: the project root ${root} is listed for both "${other}" and "${r.name}"; a folder's projects sync to one remote`);
      owner.set(root, r.name);
    }
  }
  const collection_remotes: Record<string, string> = {};
  for (const [c, r] of Object.entries(s.collection_remotes ?? {})) {
    const name = c.trim();
    const remote = r.trim();
    if (!COLLECTION_NAME_RE.test(name)) throw new ScopeFileError(`${file}: "${name}" in collection_remotes is not a valid collection name`);
    if (!isSyncableCollection(name)) throw new ScopeFileError(`${file}: "${name}" never leaves this machine, so it has no remote`);
    if (!REMOTE_NAME_RE.test(remote)) throw new ScopeFileError(`${file}: "${remote}" (for ${name}) is not a valid remote name`);
    collection_remotes[name] = remote;
  }
  return {
    project_roots: [...new Set(s.project_roots.map(r => abs(r, 'project_roots')))].sort(),
    customers: [...new Set(s.customers.map(c => c.trim()).filter(Boolean))].sort(),
    collection_map: Object.fromEntries(Object.entries(collection_map).sort(([a], [b]) => a.localeCompare(b))),
    records_elsewhere: [...new Set(records_elsewhere)].sort(),
    ...(remotes.length ? { remotes } : {}),
    ...(Object.keys(collection_remotes).length
      ? { collection_remotes: Object.fromEntries(Object.entries(collection_remotes).sort(([a], [b]) => a.localeCompare(b))) }
      : {}),
  };
}

let cache: { file: string; key: string; value: ScopeSettings } | undefined;
const warned = new Set<string>();

const copy = (s: ScopeSettings): ScopeSettings => ({
  project_roots: [...s.project_roots], customers: [...s.customers], collection_map: { ...s.collection_map },
  records_elsewhere: [...s.records_elsewhere],
  ...(s.remotes ? { remotes: s.remotes.map(r => ({ ...r, ...(r.project_roots ? { project_roots: [...r.project_roots] } : {}) })) } : {}),
  ...(s.collection_remotes ? { collection_remotes: { ...s.collection_remotes } } : {}),
});

/**
 * The folder rules, read fresh whenever the file changed. A missing file is
 * no rules. An unreadable or invalid one is also treated as no rules (every
 * folder is `global`, nothing new is shared), with one warning on stderr per
 * problem; `strict` throws instead.
 */
export function readScopeSettings(opts: { file?: string; strict?: boolean } = {}): ScopeSettings {
  const file = opts.file ?? getConfig().SCOPE_FILE;
  const key = scopeFileVersion(file);
  if (key === 'missing') return empty();
  if (cache?.file === file && cache.key === key) return copy(cache.value);
  try {
    const value = parse(readFileSync(file, 'utf8'), file);
    cache = { file, key, value };
    return copy(value);
  } catch (e) {
    if (opts.strict) throw e;
    const msg = (e as Error).message;
    if (!warned.has(msg)) {
      warned.add(msg);
      process.stderr.write(`[yapa] ${msg}. Folder rules are off until then.\n`);
    }
    return empty();
  }
}

/** Folder rules as the old options held them: env or plugin option strings, or DSH lists. */
export interface LegacyScope {
  project_roots?: string | string[];
  customers?: string | string[];
  collection_map?: string | string[];
}

/**
 * Move folder rules set the old way (the project_roots, customers and
 * collection_map options) into the scope file, once: only while the file
 * doesn't exist, so the file stays the only source afterwards. Entries that
 * aren't valid are skipped with a warning. Returns whether it wrote the file.
 */
export function importLegacyScope(legacy: LegacyScope, file: string = getConfig().SCOPE_FILE): boolean {
  const items = (v: string | string[] | undefined, split: RegExp) =>
    (Array.isArray(v) ? v : (v ?? '').split(split)).map(x => String(x).trim()).filter(Boolean);
  const roots = items(legacy.project_roots, /[,:]/);
  const customers = items(legacy.customers, /[,:]/);
  const map = items(legacy.collection_map, /[;\n]/);
  if (!roots.length && !customers.length && !map.length) return false;
  if (existsSync(file)) {
    const msg = `the old project_roots, customers and collection_map options are still set but no longer read: ${file} is the only source (yapa scope list). Remove the old options.`;
    if (!warned.has(msg)) {
      warned.add(msg);
      process.stderr.write(`[yapa] ${msg}\n`);
    }
    return false;
  }
  const s = empty();
  const skipped: string[] = [];
  const valid = (what: string, probe: Partial<ScopeSettings>) => {
    try {
      normalize({ ...empty(), ...probe }, file);
      return true;
    } catch {
      skipped.push(what);
      return false;
    }
  };
  for (const r of roots) if (valid(r, { project_roots: [r] })) s.project_roots.push(r);
  for (const c of customers) if (valid(c, { customers: [c] })) s.customers.push(c);
  for (const entry of map) {
    const eq = entry.lastIndexOf('=');
    const dir = entry.slice(0, Math.max(eq, 0)).trim();
    const collection = entry.slice(eq + 1).trim();
    if (eq > 0 && valid(entry, { collection_map: { [dir]: collection } })) s.collection_map[dir] = collection;
    else if (eq <= 0) skipped.push(entry);
  }
  mkdirSync(path.dirname(file), { recursive: true });
  const wrote = withFileLockSync(lockFileFor(file), () => {
    if (existsSync(file)) return false;
    writeJsonAtomic(file, normalize(s, file), 0o644);
    return true;
  });
  cache = undefined;
  if (wrote) {
    process.stderr.write(`[yapa] Moved your folder rules (project_roots, customers, collection_map) from the old options into ${file}; the options are no longer read.${skipped.length ? ` Skipped: ${skipped.join(', ')}.` : ''}\n`);
  }
  return wrote;
}

/**
 * Changes whenever the scope file does (an edit here or in another process):
 * a host that caches a detection re-detects when it differs.
 */
export function scopeFileVersion(file: string = getConfig().SCOPE_FILE): string {
  try {
    const st = statSync(file);
    return `${st.ino}:${st.mtimeMs}:${st.size}`;
  } catch {
    return 'missing';
  }
}

/** Collection-map entries in `matchCollectionMap`'s `path=collection` form. */
export function collectionMapEntries(s: ScopeSettings): string[] {
  return Object.entries(s.collection_map).map(([dir, c]) => `${dir}=${c}`);
}

/**
 * Apply one change to the scope file under its lock. Relative folders
 * resolve against `base`. Refuses to rewrite a file it can't read.
 */
export async function editScopeSettings(edit: ScopeEdit, opts: { file?: string; base?: string } = {}): Promise<{ changed: boolean; settings: ScopeSettings; warning?: string }> {
  const file = opts.file ?? getConfig().SCOPE_FILE;
  mkdirSync(path.dirname(file), { recursive: true });
  return withFileLock(lockFileFor(file), () => {
    const before = existsSync(file) ? parse(readFileSync(file, 'utf8'), file) : empty();
    const s = copy(before);
    let warning: string | undefined;
    switch (edit.op) {
      case 'add_root': s.project_roots.push(scopePath(edit.dir, opts.base)); break;
      case 'remove_root': {
        const dir = scopePath(edit.dir, opts.base);
        s.project_roots = s.project_roots.filter(r => r !== dir);
        break;
      }
      case 'add_customer': {
        const name = edit.name.trim();
        if (!name || /[\\/]/.test(name)) throw new ScopeFileError(`"${edit.name}" is not a folder name`);
        s.customers.push(name);
        break;
      }
      case 'remove_customer': s.customers = s.customers.filter(c => c !== edit.name.trim()); break;
      case 'map': {
        const name = edit.collection.trim();
        if (!COLLECTION_NAME_RE.test(name)) throw new ScopeFileError(`"${name}" is not a valid collection name`);
        if (looksPrivateButShared(name)) warning = `"${name}" is a shared collection name and syncs; local-only names start with lowercase "private-" or "local-"`;
        s.collection_map[scopePath(edit.dir, opts.base)] = name;
        break;
      }
      case 'unmap': delete s.collection_map[scopePath(edit.dir, opts.base)]; break;
      case 'add_records_elsewhere': {
        const name = edit.collection.trim();
        if (!COLLECTION_NAME_RE.test(name)) throw new ScopeFileError(`"${name}" is not a valid collection name`);
        s.records_elsewhere.push(name);
        break;
      }
      case 'remove_records_elsewhere': s.records_elsewhere = s.records_elsewhere.filter(c => c !== edit.collection.trim()); break;
      case 'assign_remote': {
        const name = edit.collection.trim();
        const remote = edit.remote.trim();
        if (!COLLECTION_NAME_RE.test(name)) throw new ScopeFileError(`"${name}" is not a valid collection name`);
        if (!isSyncableCollection(name)) throw new ScopeFileError(`"${name}" never leaves this machine, so it has no remote`);
        const known = (s.remotes ?? []).find(r => r.name.toLowerCase() === remote.toLowerCase());
        if (!known) throw new ScopeFileError(`no remote named "${remote}" is defined${s.remotes?.length ? ` (defined: ${s.remotes.map(r => r.name).join(', ')})` : ''}`);
        const current = s.collection_remotes?.[name];
        // D5: moving a collection's records between remotes is not supported yet.
        if (current && current.toLowerCase() !== known.name.toLowerCase()) {
          throw new ScopeFileError(`"${name}" already syncs to "${current}"; moving a collection to another remote is not supported yet`);
        }
        s.collection_remotes = { ...(s.collection_remotes ?? {}), [name]: known.name };
        break;
      }
      case 'unassign_remote': {
        const next = { ...(s.collection_remotes ?? {}) };
        delete next[edit.collection.trim()];
        s.collection_remotes = Object.keys(next).length ? next : undefined;
        if (!s.collection_remotes) delete s.collection_remotes;
        break;
      }
    }
    const after = normalize(s, file);
    const changed = JSON.stringify(after) !== JSON.stringify(before);
    if (changed) writeJsonAtomic(file, after, 0o644);
    cache = undefined;
    return { changed, settings: after, ...(warning ? { warning } : {}) };
  });
}

/**
 * The collection a host workspace/project folder gets automatically:
 * `{prefix}-{folder name}` (`private-` by default: an automatic scope is only
 * ever recorded for a folder outside every project root, and those stay on
 * this machine), with characters that a collection name cannot hold replaced
 * by `-`. Undefined for a hidden folder or a name that cannot make a valid
 * collection.
 */
export function autoProjectCollection(folder: string | undefined, prefix: 'private' | 'project' = 'private'): string | undefined {
  if (!folder) return undefined;
  const base = path.basename(path.resolve(folder));
  if (!base || base.startsWith('.')) return undefined;
  let segment = base
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .replace(/[^A-Za-z0-9]+$/, '');
  const max = 63 - `${prefix}-`.length;
  if (segment.length > max) segment = segment.slice(0, max).replace(/[^A-Za-z0-9]+$/, '');
  if (!segment) return undefined;
  const name = `${prefix}-${segment}`;
  return COLLECTION_NAME_RE.test(name) ? name : undefined;
}

export interface AutoScopeResult {
  changed: boolean;
  settings: ScopeSettings;
  /** The collection the folder was auto-mapped to, when an entry was added. */
  collection?: string;
}

export interface AutoScopeOptions {
  file?: string;
  /**
   * Add `folder -> collection` instead of deriving `private-{folder name}`.
   * Explicit caller-provided mappings still win. This mode ignores project
   * roots (so a host can make a known cross-cutting folder global).
   */
  collection?: string;
}

/**
 * Give a host session's workspace/project folder a scope when no folder rule
 * already covers it: add `folder -> private-{name}` to the scope file.
 *
 * A folder already covered by a collection_map entry (including one mapped to
 * global), or at/under a project root, is left as the user configured it, so
 * only folders outside every project root get an automatic entry, and that
 * entry is local-only: only project roots, or a mapping the user makes, share
 * a folder's collection. With
 * `collection`, an existing mapping still wins but project roots are ignored,
 * so a host can map a known cross-cutting folder to global. The home folder,
 * filesystem roots and names that cannot form a valid collection are skipped.
 * Collections are still created on first write; this only records the scope.
 */
export async function ensureAutoScope(folder: string | undefined, opts: AutoScopeOptions = {}): Promise<AutoScopeResult> {
  const file = opts.file ?? getConfig().SCOPE_FILE;
  if (!folder) return { changed: false, settings: readScopeSettings({ file }) };
  const dir = path.resolve(scopePath(folder));
  const explicit = opts.collection?.trim();
  const collection = explicit || autoProjectCollection(dir);
  if (!collection || dir === path.parse(dir).root || dir === path.resolve(homedir())) {
    return { changed: false, settings: readScopeSettings({ file }) };
  }
  if (!COLLECTION_NAME_RE.test(collection)) throw new ScopeFileError(`"${collection}" is not a valid collection name`);
  const covered = (s: ScopeSettings) => {
    const mapped = !!matchCollectionMap(dir, collectionMapEntries(s));
    return explicit ? mapped : mapped || allProjectRoots(s).some(r => pathWithin(dir, r));
  };
  const current = readScopeSettings({ file });
  if (covered(current)) return { changed: false, settings: current };
  mkdirSync(path.dirname(file), { recursive: true });
  return withFileLock(lockFileFor(file), () => {
    let before: ScopeSettings;
    try {
      before = existsSync(file) ? parse(readFileSync(file, 'utf8'), file) : empty();
    } catch {
      // An invalid scope file is not ours to rewrite; the normal reader has
      // already warned and will keep treating it as no rules.
      return { changed: false, settings: readScopeSettings({ file }) };
    }
    if (covered(before)) return { changed: false, settings: before };
    const s = copy(before);
    s.collection_map[dir] = collection;
    const after = normalize(s, file);
    const changed = JSON.stringify(after) !== JSON.stringify(before);
    if (changed) writeJsonAtomic(file, after, 0o644);
    cache = undefined;
    return { changed, settings: after, collection };
  });
}

/** Path handling for `matchCollectionMap`; tests pass `path.win32` and a stub realpath. */
export interface PathOptions {
  path?: typeof path;
  /** The real path of an existing path, else undefined. */
  realpath?: (p: string) => string | undefined;
}

const realpathOrUndefined = (p: string): string | undefined => {
  try {
    return realpathSync.native(p);
  } catch {
    return undefined;
  }
};

/**
 * The collection-map entry whose path holds `cwd`, longest path first.
 * Paths are compared resolved, on separator boundaries (`/a/acme` never
 * claims `/a/acme-old`), case-insensitively on Windows, and through
 * symlinks: the cwd and each entry that exists also match by their real
 * path. Entries without `=`, with an empty side, or relative are ignored
 * (config parsing already warned about them).
 */
export function matchCollectionMap(cwd: string, entries: string[], opts: PathOptions = {}): string | undefined {
  const P = opts.path ?? path;
  const real = opts.realpath ?? realpathOrUndefined;
  const fold = P.sep === '\\' ? (s: string) => s.toLowerCase() : (s: string) => s;
  const forms = (p: string) => [...new Set([p, real(p)].filter((x): x is string => !!x).map(fold))];
  const here = forms(P.resolve(cwd));
  const holds = (dir: string, c: string) => c === dir || c.startsWith(dir.endsWith(P.sep) ? dir : dir + P.sep);
  let best: { length: number; collection: string } | undefined;
  for (const entry of entries) {
    const eq = entry.lastIndexOf('=');
    if (eq < 0) continue;
    const dir = entry.slice(0, eq).trim();
    const collection = entry.slice(eq + 1).trim();
    if (!dir || !collection || !P.isAbsolute(dir)) continue;
    const resolved = P.resolve(dir);
    if (!forms(resolved).some(d => here.some(c => holds(d, c)))) continue;
    if (!best || resolved.length > best.length) best = { length: resolved.length, collection };
  }
  return best?.collection;
}

/** True when `dir` is `root` or inside it. */
export function pathWithin(dir: string, root: string): boolean {
  return dir === root || dir.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/**
 * The folder a host's session works in, for the new-shared-collection rule:
 * Claude Code's project folder when set (the MCP server and the agent's
 * shell both get it), else the process's.
 */
export function sessionFolder(env: Record<string, string | undefined> = process.env): string {
  return path.resolve(env.CLAUDE_PROJECT_DIR || process.cwd());
}

/** A write that would create a shared collection from a folder that may not. */
export class SharedCollectionNotAllowedError extends Error {
  readonly code = 'shared_collection_not_allowed';
  constructor(readonly collection: string, readonly folder: string) {
    const local = `private-${collection.replace(/^(project|customer)-/, '')}`;
    super(
      `Refused: "${collection}" does not exist here, and creating it would start a new shared collection that syncs to the team remote. `
      + `New shared collections are only created from a session under a project root, or for a collection that is mapped to a project scope on this machine, and the folder YAPA checked for this session, ${folder}, is neither. `
      + `Use a local-only collection such as "${local}" instead. If "${collection}" already exists on the remote, run sync subscribe ${collection} first. `
      + 'Only if the user explicitly asks, allow this folder with the scope tool (add_root for a folder of projects, or map this folder to the collection), or map the collection to a project folder first, then write again.',
    );
    this.name = 'SharedCollectionNotAllowedError';
  }
}

/**
 * Whether a session in `folder` may create the shared collection
 * `collection`: the folder is at or under a project root, or is mapped to
 * exactly that collection. Local-only names are always allowed.
 */
export function mayCreateSharedFrom(folder: string, collection: string, s: ScopeSettings = readScopeSettings()): boolean {
  if (!isSyncableCollection(collection)) return true;
  const dir = path.resolve(folder);
  if (allProjectRoots(s).some(r => pathWithin(dir, r))) return true;
  if (matchCollectionMap(dir, collectionMapEntries(s)) === collection) return true;
  // A collection that is itself the target of a project scope on this machine
  // is a known collection, not an agent-invented one: another session may
  // write to it before the project's own first write creates it.
  return Object.values(s.collection_map).includes(collection);
}

/** Human-readable listing of the scope file. */
export function formatScopeSettings(s: ScopeSettings, file: string = getConfig().SCOPE_FILE): string {
  const lines = [`Folder rules (${file}):`];
  lines.push(`- project_roots: ${s.project_roots.length ? s.project_roots.join(', ') : '(none: every folder is "global", and no new shared collection can be created)'}`);
  lines.push(`- customers: ${s.customers.length ? s.customers.join(', ') : '(none)'}`);
  const map = Object.entries(s.collection_map);
  lines.push(`- collection_map:${map.length ? '' : ' (none)'}`);
  for (const [dir, c] of map) lines.push(`  - ${dir} → ${c}${isSyncableCollection(c) ? ' (shared)' : ' (local only)'}`);
  lines.push(`- records_elsewhere: ${s.records_elsewhere.length ? `${s.records_elsewhere.join(', ')} (only what the project publishes with an external_ref is typed there; the rest is stored as notes)` : '(none)'}`);
  if (s.remotes?.length) {
    lines.push(`- remotes: ${s.remotes.map(r => `${r.name} (as ${r.username}${r.project_roots?.length ? `; projects under ${r.project_roots.join(', ')}` : ''})`).join(', ')}`);
    const routes = Object.entries(s.collection_remotes ?? {});
    lines.push(`- collection_remotes:${routes.length ? '' : ' (none)'}`);
    for (const [c, r] of routes) lines.push(`  - ${c} → ${r}`);
  }
  return lines.join('\n');
}

/**
 * True when `collection`'s project keeps its canonical records in its own
 * files (records_elsewhere): a typed memory there needs an external_ref.
 */
export function recordsElsewhere(collection: string, s: ScopeSettings = readScopeSettings()): boolean {
  return s.records_elsewhere.includes(collection);
}
