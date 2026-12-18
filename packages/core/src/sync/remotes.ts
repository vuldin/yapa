/**
 * Named sync remotes (multi-remote design vuldin-845, phase 1).
 *
 * A remote is defined in the folder-rules file (`scope.json`, `remotes`) by
 * name and the username this person uses on it; its database URL is a secret
 * and comes only from `YAPA_REMOTE_<NAME>_DATABASE_URL` (or, for a machine
 * with a single remote, `YAPA_SYNC_DATABASE_URL`). With no `remotes` at all,
 * `YAPA_SYNC_DATABASE_URL` is one implicit remote named `REMOTE_NAME` (or
 * `default`) with `USERNAME`, exactly as before.
 *
 * Each remote has its own health record (`sync-health-<name>.json` beside the
 * default one; the implicit remote keeps the default file) and its own sync
 * cycle under a config derived from it. Until collections can be routed to a
 * remote (phases 2 and 3, vuldin-861), a machine with more than one remote
 * syncs nothing (YAPA-DATA-1: a shared collection with no assigned remote does
 * not sync) and says so in every remote's health record.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getConfig, installConfigTransform, withConfig, type YapaConfig } from '../config.js';
import { allProjectRoots, editScopeSettings, readScopeSettings, remoteForFolder, scopeFileVersion, type RemoteSpec } from '../scope-file.js';
import { isSyncableCollection } from './syncable.js';
import { recordSyncHealth, readSyncHealth, type SyncHealth } from './health.js';

export interface Remote {
  name: string;
  username: string;
  /** The database URL (a secret: never displayed or recorded). Empty while unset. */
  databaseUrl: string;
  caCert: string;
  intervalMs: number;
  /** The single remote `YAPA_SYNC_DATABASE_URL` defines when no remotes are listed. */
  implicit: boolean;
  /** The environment variable this remote's URL is read from. */
  urlEnv: string;
  /** This remote's health record ('' when health recording is off). */
  healthFile: string;
  /** Folders whose projects sync to this remote (absolute). */
  projectRoots: string[];
}

export interface RemoteResolution {
  remotes: Remote[];
  /** Problems that keep sync off, worded for a person. Never contain a URL. */
  problems: string[];
}

/**
 * Remote URLs a host resolved from its own secret store (the DSH credential
 * store), by variable name. Kept in memory only, never in process.env, so a
 * shell the agent runs can't read them.
 */
const hostSecrets = new Map<string, string>();

/** Install (or with '' remove) a host-held URL for a remote's variable. */
export function setRemoteUrlSecret(urlEnv: string, url: string): void {
  if (url) hostSecrets.set(urlEnv, url);
  else hostSecrets.delete(urlEnv);
}

/** `YAPA_REMOTE_<NAME>_DATABASE_URL` for a remote name. */
export function remoteUrlEnv(name: string): string {
  return `YAPA_REMOTE_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_DATABASE_URL`;
}

/** A named remote's health record, beside the default one. */
export function remoteHealthFile(name: string, defaultFile: string): string {
  return defaultFile ? join(dirname(defaultFile), `sync-health-${name.toLowerCase()}.json`) : '';
}

/** The remotes this machine syncs to, from the folder rules and the environment. */
export function resolveRemotes(
  config: YapaConfig,
  specs: RemoteSpec[] | undefined = readScopeSettings({ file: config.SCOPE_FILE }).remotes,
  env: Record<string, string | undefined> = process.env,
): RemoteResolution {
  const listed = specs ?? [];
  if (!listed.length) {
    if (!config.SYNC_DATABASE_URL) return { remotes: [], problems: [] };
    return {
      remotes: [{
        name: config.REMOTE_NAME || 'default',
        username: config.USERNAME,
        databaseUrl: config.SYNC_DATABASE_URL,
        caCert: config.SYNC_CA_CERT,
        intervalMs: config.SYNC_INTERVAL_MS,
        implicit: true,
        urlEnv: 'YAPA_SYNC_DATABASE_URL',
        healthFile: config.SYNC_HEALTH_FILE,
        projectRoots: [],
      }],
      problems: [],
    };
  }
  const problems: string[] = [];
  const names = new Set<string>();
  const users = new Map<string, string>();
  const remotes = listed.map(spec => {
    const key = spec.name.toLowerCase();
    if (names.has(key)) problems.push(`the remote name "${spec.name}" is defined twice`);
    names.add(key);
    const user = spec.username.toLowerCase();
    const other = users.get(user);
    // D3: task ids are <username>-<n>; two remotes on one name would mint the same ids.
    if (other !== undefined) problems.push(`remotes "${other}" and "${spec.name}" both use the username "${spec.username}"; each remote needs its own`);
    else users.set(user, spec.name);
    const urlEnv = remoteUrlEnv(spec.name);
    const databaseUrl = env[urlEnv] || hostSecrets.get(urlEnv) || (listed.length === 1 ? config.SYNC_DATABASE_URL : '') || '';
    return {
      name: spec.name,
      username: spec.username,
      databaseUrl,
      caCert: spec.ca_cert ?? (listed.length === 1 ? config.SYNC_CA_CERT : ''),
      intervalMs: spec.interval_ms ?? config.SYNC_INTERVAL_MS,
      implicit: false,
      urlEnv,
      healthFile: remoteHealthFile(spec.name, config.SYNC_HEALTH_FILE),
      projectRoots: spec.project_roots ?? [],
    };
  });
  // A collection routed to a remote that isn't defined would silently never sync.
  const routes = readRoutes(config);
  for (const [collection, remote] of Object.entries(routes)) {
    if (!remotes.some(r => r.name.toLowerCase() === remote.toLowerCase())) {
      problems.push(`${collection} is assigned to the remote "${remote}", which is not defined`);
    }
  }
  return { remotes, problems };
}

/** scope.json collection_remotes (collection → remote name); empty when unreadable. */
function readRoutes(config: YapaConfig): Record<string, string> {
  try {
    return readScopeSettings({ file: config.SCOPE_FILE }).collection_remotes ?? {};
  } catch {
    return {};
  }
}

/**
 * Routing is by assignment (and project root) rather than "everything to the
 * one remote" when there are several remotes, or when any remote lists the
 * project roots whose projects sync to it.
 */
export function isRoutedSetup(remotes: Remote[]): boolean {
  return remotes.length > 1 || remotes.some(r => r.projectRoots.length > 0);
}

/**
 * The remote a collection's project folder assigns it to, before any explicit
 * assignment is recorded: a folder mapped to it (collection_map), or its
 * project folder under a remote's root (project-<x> / customer-<x> for
 * <root>/<x>). Undefined when no remote's root holds it.
 */
const folderRemoteCache = new Map<string, { value: string | undefined; at: number }>();
/** Folders on disk can change without the scope file changing: cached results expire. */
const FOLDER_REMOTE_TTL_MS = 60_000;

function remoteFromFolders(collection: string, config: YapaConfig): string | undefined {
  // Per scope-file version: this runs for every collection a fence or a list
  // looks at, and the folder check touches the disk.
  const key = `${config.SCOPE_FILE}\u0000${scopeFileVersion(config.SCOPE_FILE)}\u0000${collection}`;
  const hit = folderRemoteCache.get(key);
  if (hit && Date.now() - hit.at < FOLDER_REMOTE_TTL_MS) return hit.value;
  const value = remoteFromFoldersUncached(collection, config);
  if (folderRemoteCache.size > 5000) folderRemoteCache.clear();
  folderRemoteCache.set(key, { value, at: Date.now() });
  return value;
}

function remoteFromFoldersUncached(collection: string, config: YapaConfig): string | undefined {
  let s: ReturnType<typeof readScopeSettings>;
  try {
    s = readScopeSettings({ file: config.SCOPE_FILE });
  } catch {
    return undefined;
  }
  if (!s.remotes?.some(r => r.project_roots?.length)) return undefined;
  // A folder the person mapped to this collection decides on its own.
  const mapped = Object.entries(s.collection_map).filter(([, c]) => c === collection).map(([dir]) => dir);
  if (mapped.length) {
    const owners = new Set(mapped.map(dir => remoteForFolder(dir, s)));
    return owners.size === 1 ? [...owners][0] : undefined;
  }
  // Otherwise a project folder of that name: only when exactly one root
  // (top-level roots included) holds one, so a folder name nobody opted in
  // through never routes a collection.
  const m = /^(?:project|customer)-(.+)$/.exec(collection);
  if (!m) return undefined;
  const holders = allProjectRoots(s).filter(root => existsSync(join(root, m[1])));
  return holders.length === 1 ? remoteForFolder(join(holders[0], m[1]), s) : undefined;
}

/**
 * The config one remote's sync runs under: its URL, username, certificate,
 * interval, name and health file. `routed` (several remotes) also names the
 * remote, so push and pull take only the collections assigned to it.
 */
export function remoteConfig(base: YapaConfig, remote: Remote, routed = false): YapaConfig {
  return {
    ...base,
    SYNC_DATABASE_URL: remote.databaseUrl,
    USERNAME: remote.username,
    SYNC_CA_CERT: remote.caCert,
    SYNC_INTERVAL_MS: remote.intervalMs,
    REMOTE_NAME: remote.implicit ? base.REMOTE_NAME : remote.name,
    SYNC_HEALTH_FILE: remote.healthFile,
    SYNC_REMOTE: routed ? remote.name : '',
    SYNC_ROUTED: routed,
  };
}

/**
 * The remote `collection` syncs to: none for a local-only collection; the
 * single remote for every shared collection when there is one; with several,
 * the one it is assigned to in collection_remotes (none while unassigned).
 */
export function collectionRemote(collection: string, config: YapaConfig = getConfig()): Remote | undefined {
  if (!isSyncableCollection(collection)) return undefined;
  let remotes: Remote[];
  try {
    remotes = resolveRemotes(config).remotes;
  } catch {
    return undefined;
  }
  if (!isRoutedSetup(remotes)) return remotes[0];
  // An explicit assignment wins; else the remote whose project root holds it.
  const name = readRoutes(config)[collection] ?? remoteFromFolders(collection, config);
  return name ? remotes.find(r => r.name.toLowerCase() === name.toLowerCase()) : undefined;
}

/**
 * Does `collection` sync to the remote this config is for? Every shared
 * collection does with a single remote; with several, only the ones assigned
 * to this config's remote (SYNC_REMOTE). Outside any remote's scope, with
 * several remotes, none does.
 */
export function syncsHere(collection: string, config: YapaConfig = getConfig()): boolean {
  if (!isSyncableCollection(collection)) return false;
  if (!config.SYNC_ROUTED) return true;
  if (!config.SYNC_REMOTE) return false;
  const name = readRoutes(config)[collection] ?? remoteFromFolders(collection, config);
  return !!name && name.toLowerCase() === config.SYNC_REMOTE.toLowerCase();
}

/**
 * For a collection the current remote lists, with several remotes: true when
 * it is assigned here, or was unassigned and is now assigned here (a
 * collection first seen on a remote belongs to that remote). False when it is
 * assigned to another remote.
 */
export async function claimForThisRemote(collection: string, config: YapaConfig = getConfig()): Promise<boolean> {
  if (!isSyncableCollection(collection)) return false;
  if (!config.SYNC_ROUTED) return true;
  if (!config.SYNC_REMOTE) return false;
  const name = readRoutes(config)[collection] ?? remoteFromFolders(collection, config);
  if (name) return name.toLowerCase() === config.SYNC_REMOTE.toLowerCase();
  try {
    await editScopeSettings({ op: 'assign_remote', collection, remote: config.SYNC_REMOTE }, { file: config.SCOPE_FILE });
    process.stderr.write(`[yapa-sync] ${collection} was first seen on the remote ${config.SYNC_REMOTE}: it now syncs there\n`);
    return true;
  } catch (e) {
    process.stderr.write(`[yapa-sync] could not assign ${collection} to ${config.SYNC_REMOTE}: ${(e as Error).message}\n`);
    return false;
  }
}

/**
 * Record a session folder's root-derived remote for its collection, once
 * (collection_remotes), so the assignment survives a move of the folder and
 * sync, which knows collections by name only, routes it. Nothing is recorded
 * for a local-only collection, one already assigned, or a folder under no
 * remote's root.
 */
export async function recordFolderRemote(folder: string, collection: string, config: YapaConfig = getConfig()): Promise<string | undefined> {
  if (!isSyncableCollection(collection)) return undefined;
  let s: ReturnType<typeof readScopeSettings>;
  try {
    s = readScopeSettings({ file: config.SCOPE_FILE });
  } catch {
    return undefined;
  }
  if (s.collection_remotes?.[collection]) return undefined;
  const remote = remoteForFolder(folder, s);
  if (!remote) return undefined;
  // Folders mapped to this collection that disagree on its remote (one under
  // another remote's root, or under none) leave it unassigned: no session
  // decides for the others.
  const mapped = Object.entries(s.collection_map).filter(([, c]) => c === collection).map(([dir]) => dir);
  if (mapped.some(dir => remoteForFolder(dir, s) !== remote)) return undefined;
  // A scope file that can't be written (read-only, locked) is not retried on
  // every detection; the folder still routes the collection meanwhile.
  const key = `${config.SCOPE_FILE}\u0000${scopeFileVersion(config.SCOPE_FILE)}\u0000${collection}`;
  if (failedRecords.has(key)) return undefined;
  try {
    await editScopeSettings({ op: 'assign_remote', collection, remote }, { file: config.SCOPE_FILE });
    return remote;
  } catch {
    failedRecords.add(key);
    return undefined;
  }
}

const failedRecords = new Set<string>();

/** The configs of every remote to sync, one per remote with a URL; [] without sync. */
export function remoteConfigs(base: YapaConfig = getConfig()): YapaConfig[] {
  if (!base.SYNC_ROUTED) return [];
  let remotes: Remote[];
  try {
    remotes = resolveRemotes(base).remotes;
  } catch {
    return [];
  }
  return remotes.filter(r => r.databaseUrl).map(r => remoteConfig(base, r, true));
}

/**
 * Run `fn` under the config of the remote `collection` syncs to, when there
 * are several remotes; under the current config otherwise (and for a
 * collection with no remote, which then has no sync at all).
 */
export function withCollectionRemote<T>(collection: string, fn: () => T, base: YapaConfig = getConfig()): T {
  if (!base.SYNC_ROUTED || base.SYNC_REMOTE) return fn();
  const remote = collectionRemote(collection, base);
  return remote?.databaseUrl ? withConfig(remoteConfig(base, remote, true), fn) : fn();
}

/**
 * The domain a collection belongs to: the (lowercased) name of the remote it
 * syncs to, or '' for personal: `global`, `private-*`, `local-*`, a shared
 * collection with no remote assigned, and everything while sync is off. A
 * session works in its scope collection's domain (YAPA-DATA-1).
 */
export function domainOf(collection: string, config: YapaConfig = getConfig()): string {
  if (!config.SYNC_ENABLED) return '';
  const remote = collectionRemote(collection, config)?.name.toLowerCase();
  if (remote) return remote;
  // Routed, and a shared collection with no remote yet: kept on its own, a
  // domain of one, so nothing from any other collection reaches it before it
  // is assigned (YAPA-DATA-1).
  if (config.SYNC_ROUTED && isSyncableCollection(collection)) return `${UNASSIGNED}${collection}`;
  return '';
}

/** Domain prefix of a shared collection with no remote: a domain of one. */
export const UNASSIGNED = '?';

/** Is `domain` an unassigned collection's own domain? */
export function isUnassignedDomain(domain: string): boolean {
  return domain.startsWith(UNASSIGNED);
}

/** Is this process routed across several remotes, outside any one remote's scope? */
export function isRoutedBase(config: YapaConfig = getConfig()): boolean {
  return config.SYNC_ROUTED && !config.SYNC_REMOTE;
}

/**
 * Run an operation on the record `id` under the config of the remote its
 * collection syncs to (several remotes only): its username, its claims and
 * its counters. Without several remotes, just `fn()`.
 */
export async function withRecordRemote<T>(id: string, fn: () => Promise<T>, base: YapaConfig = getConfig()): Promise<T> {
  if (!isRoutedBase(base)) return fn();
  const { recordCollection } = await import('../memory/session-fence.js');
  const collection = await recordCollection(id);
  return collection ? withCollectionRemote(collection, fn, base) : fn();
}

const homes = new Map<string, string>();

/** Tests: forget the collection homes this process learned. */
export function resetHomeCache(): void {
  homes.clear();
}

/**
 * Before pushing `collection` to the current remote (several remotes only):
 * refuse when another remote this machine knows says the collection is its
 * own (a machine with a wrong or missing assignment must not leak it here);
 * otherwise record it as this remote's. Another remote that can't be reached
 * is not asked again until it answers. Returns the remote that owns it
 * instead, or undefined when the push may go ahead.
 */
export async function foreignHome(collection: string): Promise<string | undefined> {
  const cfg = getConfig();
  if (!cfg.SYNC_ROUTED || !cfg.SYNC_REMOTE) return undefined;
  const here = cfg.SYNC_REMOTE.toLowerCase();
  const known = homes.get(`${here}\u0000${collection}`);
  if (known !== undefined) return known || undefined;
  const { getSyncBackend } = await import('./backend.js');
  let others: Remote[] = [];
  try {
    others = resolveRemotes(cfg).remotes.filter(r => r.name.toLowerCase() !== here && r.databaseUrl);
  } catch { /* no other remotes */ }
  for (const other of others) {
    try {
      const owner = await withConfig(remoteConfig(cfg, other, true), async () => {
        const b = await getSyncBackend();
        return b?.homes ? (await b.homes.homesHere([collection])).has(collection) : false;
      });
      if (owner) {
        homes.set(`${here}\u0000${collection}`, other.name);
        return other.name;
      }
    } catch {
      return undefined; // can't ask now: ask again next time, push meanwhile
    }
  }
  try {
    const b = await getSyncBackend();
    await b?.homes?.claim([collection]);
    homes.set(`${here}\u0000${collection}`, '');
  } catch { /* claim again next time */ }
  return undefined;
}

/** Is any sync configured: the single remote, or at least one of several? */
export function isAnySyncConfigured(config: YapaConfig = getConfig()): boolean {
  if (!config.SYNC_ENABLED) return false;
  if (config.SYNC_DATABASE_URL) return true;
  return config.SYNC_ROUTED && remoteConfigs(config).length > 0;
}

/**
 * `sync-remotes.json` beside the health records: the named remotes, names
 * only, so readers that don't load the folder rules (the Claude Code status
 * line script) know which `sync-health-<name>.json` records to show. Removed
 * when no remote is named.
 */
export function remotesIndexFile(defaultHealthFile: string): string {
  return defaultHealthFile ? join(dirname(defaultHealthFile), 'sync-remotes.json') : '';
}

function writeRemotesIndex(defaultHealthFile: string, names: string[]): void {
  const file = remotesIndexFile(defaultHealthFile);
  if (!file) return;
  try {
    if (!names.length) {
      rmSync(file, { force: true });
      return;
    }
    const text = JSON.stringify({ remotes: names }) + '\n';
    let current = '';
    try { current = readFileSync(file, 'utf-8'); } catch { /* none yet */ }
    if (current === text) return;
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, file);
  } catch {
    // Display only.
  }
}

const reported = new Set<string>();

/**
 * The config this process runs under, given its remotes: unchanged with no
 * remote or the implicit one, the remote's own with exactly one named remote,
 * and with sync off (no database URL) while a problem stands. A problem is
 * written once to stderr and to every remote's health record.
 */
export function applyRemotes(config: YapaConfig, env: Record<string, string | undefined> = process.env): YapaConfig {
  let resolution: RemoteResolution;
  try {
    resolution = resolveRemotes(config, undefined, env);
  } catch {
    return config;
  }
  const { remotes, problems } = resolution;
  writeRemotesIndex(config.SYNC_HEALTH_FILE, remotes.filter(r => !r.implicit).map(r => r.name));
  if (!problems.length) {
    if (isRoutedSetup(remotes)) {
      // Several remotes, or roots that decide which projects sync: the process itself has no URL, so nothing outside a
      // remote's scope (withConfig) can reach any remote; each remote's sync
      // and each collection's operations run under that remote's config.
      return { ...config, SYNC_DATABASE_URL: '', SYNC_ROUTED: true, SYNC_REMOTE: '' };
    }
    return remotes.length === 1 && !remotes[0].implicit ? remoteConfig(config, remotes[0]) : config;
  }
  const message = `Sync is off: ${problems.join('; ')}.`;
  if (!reported.has(message)) {
    reported.add(message);
    process.stderr.write(`[yapa] ${message}\n`);
  }
  for (const r of remotes) {
    if (!r.healthFile) continue;
    const prev = readSyncHealth(r.healthFile);
    if (prev?.code === 'remote_config' && prev.message === message) continue;
    recordSyncHealth({ status: 'error', code: 'remote_config', message }, Date.now(), r.healthFile);
  }
  return { ...config, SYNC_DATABASE_URL: '', SYNC_ROUTED: false, SYNC_REMOTE: '', SYNC_HEALTH_FILE: remotes[0]?.healthFile || config.SYNC_HEALTH_FILE };
}

export interface RemoteStatus {
  name: string;
  implicit: boolean;
  /** Whether a database URL is set for it (never the URL). */
  configured: boolean;
  urlEnv: string;
  health?: SyncHealth;
}

/** Every remote with its health record, for status displays. Never a URL. */
export function remoteStatuses(config: YapaConfig, env: Record<string, string | undefined> = process.env): { remotes: RemoteStatus[]; problems: string[] } {
  let resolution: RemoteResolution;
  try {
    resolution = resolveRemotes(config, undefined, env);
  } catch (e) {
    return { remotes: [], problems: [(e as Error).message] };
  }
  return {
    problems: resolution.problems,
    remotes: resolution.remotes.map(r => ({
      name: r.name,
      implicit: r.implicit,
      configured: !!r.databaseUrl,
      urlEnv: r.urlEnv,
      ...(r.healthFile && readSyncHealth(r.healthFile) ? { health: readSyncHealth(r.healthFile)! } : {}),
    })),
  };
}

/**
 * Status lines for the named remotes: each with whether its URL variable is
 * set (never the URL) and its last health, then any problem keeping sync off.
 * Empty for the implicit single remote, whose status is the usual one.
 */
export function remoteStatusLines(config: YapaConfig, env: Record<string, string | undefined> = process.env): string[] {
  const { remotes, problems } = remoteStatuses(config, env);
  const named = remotes.filter(r => !r.implicit);
  const lines = named.map(r => `Remote \`${r.name}\`: ${r.configured ? 'URL set' : `no URL (set ${r.urlEnv})`}`
    + `${r.health ? `, last ${r.health.status}${r.health.code ? ` [${r.health.code}]` : ''}` : ''}`);
  if (problems.length) lines.push(`Sync is off: ${problems.join('; ')}.`);
  return lines;
}

/**
 * With several remotes: the shared collections on this machine that are
 * assigned to no remote, so they don't sync (YAPA-DATA-1). Empty otherwise.
 */
export async function unassignedSharedCollections(config: YapaConfig = getConfig()): Promise<string[]> {
  if (!config.SYNC_ROUTED) return [];
  const { listCollections } = await import('../store/index.js');
  const names = (await listCollections().catch(() => [])).map(c => c.name);
  return names.filter(n => isSyncableCollection(n) && !collectionRemote(n, config)).sort();
}

/** The status line for unassigned shared collections, or undefined when there are none. */
export async function unassignedLine(config: YapaConfig = getConfig()): Promise<string | undefined> {
  const names = await unassignedSharedCollections(config);
  if (!names.length) return undefined;
  return `Not syncing (no remote assigned): ${names.join(', ')}. Put its folder under a remote's project root, or assign one with the scope tool (action assign_remote) or \`yapa scope assign-remote COLLECTION REMOTE\`.`;
}

installConfigTransform(config => applyRemotes(config));
