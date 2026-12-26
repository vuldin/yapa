#!/usr/bin/env node
/**
 * Refresh the locally installed DSH copy of YAPA from origin/main.
 *
 * This is the repository-owned version of the earlier machine-local refresh
 * script. It is safe to run from a DSH launcher hook and from YAPA's own
 * post-merge command rule:
 *
 *   node scripts/local-dsh-install.mjs
 *
 * On a device with a DSH profile that links this repository's packages/dsh
 * checkout, it:
 *   1. builds merged origin/main in a dedicated release worktree;
 *   2. atomically switches the stable dsh-current symlink after the build;
 *   3. migrates the profile once to the stable DSH install (with backups);
 *   4. points a known DSH launcher hook at this repository command.
 * It retains the last good release when a build or refresh fails and serializes
 * concurrent refreshes with a lock. When no local DSH profile links YAPA it
 * exits successfully without fetching or building.
 *
 * The development checkout is never the install target, and a session worktree
 * is never copied into the installed release: releases are built from the
 * fetched origin/main commit.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const SCRIPT_PATH = fileURLToPath(import.meta.url);
export const SCRIPT_REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), '..');
const DEFAULT_TIMEOUT_MS = 120_000;
const LOCK_WAIT_MS = 300_000;
const LAUNCHER_START = '# >>> YAPA local install refresh (managed by scripts/local-dsh-install.mjs) >>>';
const LAUNCHER_END = '# <<< YAPA local install refresh <<<';
const BUILT_FILES = [
  'packages/core/dist/index.js',
  'packages/dsh/dist/index.js',
  'packages/dsh/dist/client.js',
];

function toPosix(value) {
  return value.split(path.sep).join('/');
}

function flagValue(argv, name, fallback) {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
}

export function defaultRun(command, args, options = {}) {
  return execFileSync(command, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...(options.env ?? {}) },
  }).trim();
}

function mainRootFor(folder) {
  try {
    const common = execFileSync(
      'git',
      ['-C', folder, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
    if (common && path.basename(common) === '.git') return path.dirname(path.resolve(folder, common));
  } catch {
    // Not a git checkout, or an older git without --path-format; use the folder.
  }
  return folder;
}

function shellSingleQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function timestampFor(now = Date.now()) {
  const date = new Date(now);
  const pad = value => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function uniqueBackupPath(file, stamp) {
  let candidate = `${file}.bak-${stamp}`;
  let counter = 1;
  while (existsSync(candidate)) candidate = `${file}.bak-${stamp}-${counter++}`;
  return candidate;
}

function backupFile(file, stamp) {
  if (!existsSync(file)) return undefined;
  const target = uniqueBackupPath(file, stamp);
  copyFileSync(file, target);
  return target;
}

function writeFileAtomic(file, text) {
  const temp = `${file}.tmp-${process.pid}`;
  let mode;
  try {
    mode = statSync(file).mode;
  } catch {
    mode = undefined;
  }
  writeFileSync(temp, text);
  if (mode !== undefined) chmodSync(temp, mode & 0o7777);
  renameSync(temp, file);
}

function replaceSymlink(linkPath, target) {
  const temp = `${linkPath}.tmp-${process.pid}`;
  rmSync(temp, { recursive: true, force: true });
  mkdirSync(path.dirname(linkPath), { recursive: true });
  symlinkSync(target, temp, 'dir');
  renameSync(temp, linkPath);
}

function shellPathForHook(scriptPath) {
  return shellSingleQuote(scriptPath);
}

function launcherBlock(scriptPath, stateRoot) {
  return [
    LAUNCHER_START,
    `YAPA_REFRESH=${shellPathForHook(scriptPath)}`,
    ...(stateRoot ? [`export YAPA_DSH_STATE_ROOT=${shellPathForHook(stateRoot)}`] : []),
    'if [[ -f "$YAPA_REFRESH" ]]; then',
    '  if ! command -v node >/dev/null 2>&1 && [[ -x "$HOME/.local/share/mise/shims/node" ]]; then',
    '    PATH="$HOME/.local/share/mise/shims:$PATH"',
    '  fi',
    '  if command -v node >/dev/null 2>&1; then',
    '    node "$YAPA_REFRESH" --quiet || printf \'dsh-next-launch: YAPA refresh failed; starting the last good release (run: node %s).\\n\' "$YAPA_REFRESH" >&2',
    '  elif [[ -x /usr/bin/node ]]; then',
    '    /usr/bin/node "$YAPA_REFRESH" --quiet || printf \'dsh-next-launch: YAPA refresh failed; starting the last good release.\\n\' >&2',
    '  else',
    '    printf \'dsh-next-launch: node not found; skipping YAPA refresh.\\n\' >&2',
    '  fi',
    'fi',
    LAUNCHER_END,
    '',
  ].join('\n');
}

function replaceLegacyHookBlock(before, scriptPath, stateRoot) {
  const lines = before.split(/\r?\n/);
  const start = lines.findIndex(line => /^\s*YAPA_REFRESH=/.test(line));
  if (start < 0) return undefined;
  let first = start + 1;
  while (first < lines.length && (/^\s*$/.test(lines[first]) || /^\s*#/.test(lines[first]))) first += 1;
  if (first >= lines.length) return undefined;
  if (!/^\s*if\b/.test(lines[first]) || !lines[first].includes('YAPA_REFRESH')) return undefined;
  let depth = 0;
  let end = -1;
  for (let index = first; index < lines.length; index++) {
    const trimmed = lines[index].trim();
    if (/^if\b/.test(trimmed)) depth += 1;
    if (/^fi\b/.test(trimmed)) {
      depth -= 1;
      if (depth === 0) {
        end = index;
        break;
      }
    }
  }
  if (end < 0) return undefined;
  const replacement = launcherBlock(scriptPath, stateRoot).split('\n');
  if (replacement.at(-1) === '') replacement.pop();
  return [...lines.slice(0, start), ...replacement, ...lines.slice(end + 1)].join('\n');
}

/**
 * Profiles under the DSH profile root whose package.json links YAPA from this
 * repository's packages/dsh checkout (dev) or from the dedicated stable install.
 */
export function findYapaProfiles({ repoRoot, stateRoot, dshProfilesRoot }) {
  const devYapa = path.resolve(repoRoot, 'packages', 'dsh');
  const stableYapa = path.resolve(stateRoot, 'dsh-current', 'packages', 'dsh');
  if (!existsSync(dshProfilesRoot)) return [];
  const profiles = [];
  for (const entry of readdirSync(dshProfilesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(dshProfilesRoot, entry.name);
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
    } catch {
      continue;
    }
    const specifier = manifest?.dependencies?.['@vuldin/yapa'];
    if (typeof specifier !== 'string') continue;
    const match = /^(?:link|file):(.+)$/.exec(specifier.trim());
    if (!match) continue;
    const resolved = path.resolve(dir, match[1]);
    const pointsToRepo = resolved === devYapa;
    const pointsToStable = resolved === stableYapa;
    if (!pointsToRepo && !pointsToStable) continue;
    profiles.push({ name: entry.name, dir, specifier, resolved, pointsToRepo, pointsToStable });
  }
  return profiles;
}

/**
 * Migrate one profile from the development checkout link to the dedicated
 * stable install. Backups are made once, before the first manifest change.
 */
export function migrateProfile(profile, { repoRoot, stateRoot, now = Date.now() }) {
  const devYapa = path.resolve(repoRoot, 'packages', 'dsh');
  const stableYapa = path.resolve(stateRoot, 'dsh-current', 'packages', 'dsh');
  const relativeDev = toPosix(path.relative(profile.dir, devYapa));
  const relativeStable = toPosix(path.relative(profile.dir, stableYapa));
  const replacements = [[devYapa, stableYapa], [relativeDev, relativeStable]]
    .filter(([from, to]) => from && from !== to);
  const rewrite = text => replacements.reduce((out, [from, to]) => out.split(from).join(to), text);
  const stamp = timestampFor(now);
  const manifests = [path.join(profile.dir, 'package.json'), path.join(profile.dir, 'pnpm-lock.yaml')];
  const pending = [];
  for (const file of manifests) {
    if (!existsSync(file)) continue;
    const before = readFileSync(file, 'utf8');
    const after = rewrite(before);
    if (after !== before) pending.push({ file, after });
  }
  let changed = false;
  const backups = [];
  if (pending.length) {
    for (const file of manifests) {
      const backup = backupFile(file, stamp);
      if (backup) backups.push(backup);
    }
    for (const { file, after } of pending) writeFileAtomic(file, after);
    changed = true;
  }

  // The profile's installed link is what DSH actually loads. Keep it on the
  // same stable target even when package.json was already migrated.
  const installedLink = path.join(profile.dir, 'node_modules', '@vuldin', 'yapa');
  let installedStat;
  try {
    installedStat = lstatSync(installedLink);
  } catch {
    installedStat = undefined;
  }
  if (installedStat) {
    if (installedStat.isSymbolicLink()) {
      const currentTarget = path.resolve(path.dirname(installedLink), readlinkSync(installedLink));
      if (currentTarget !== path.resolve(stableYapa)) {
        replaceSymlink(installedLink, stableYapa);
        changed = true;
      }
    } else {
      const backup = uniqueBackupPath(installedLink, stamp);
      mkdirSync(path.dirname(installedLink), { recursive: true });
      const tempLink = `${installedLink}.tmp-${process.pid}`;
      rmSync(tempLink, { recursive: true, force: true });
      symlinkSync(stableYapa, tempLink, 'dir');
      try {
        renameSync(installedLink, backup);
      } catch (error) {
        rmSync(tempLink, { force: true });
        throw error;
      }
      backups.push(backup);
      try {
        renameSync(tempLink, installedLink);
      } catch (error) {
        try {
          renameSync(backup, installedLink);
        } catch {
          // The backup remains available if restoring the link also fails.
        }
        try {
          rmSync(tempLink, { force: true });
        } catch {
          // Best effort cleanup.
        }
        throw error;
      }
      changed = true;
    }
  }
  return { profile: profile.name, changed, backups };
}

export function installLauncherHook({ launcherPath, scriptPath, stateRoot, now = Date.now() }) {
  if (!existsSync(launcherPath)) return { launcherPath, changed: false, backup: undefined };
  const before = readFileSync(launcherPath, 'utf8');
  let after = before;
  if (before.includes(LAUNCHER_START) && before.includes(LAUNCHER_END)) {
    const escapedStart = LAUNCHER_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const escapedEnd = LAUNCHER_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    after = before.replace(new RegExp(`${escapedStart}[\\s\\S]*?${escapedEnd}\\n?`), launcherBlock(scriptPath, stateRoot));
  } else {
    const legacy = replaceLegacyHookBlock(before, scriptPath, stateRoot);
    if (legacy !== undefined) {
      after = legacy;
    } else if (/^YAPA_REFRESH=.*$/m.test(before)) {
      const replacement = `YAPA_REFRESH=${shellPathForHook(scriptPath)}${stateRoot ? `\nexport YAPA_DSH_STATE_ROOT=${shellPathForHook(stateRoot)}` : ''}`;
      after = before.replace(/^YAPA_REFRESH=.*$/m, replacement);
    } else {
      const execMatch = /^exec\b.*$/m.exec(before);
      const block = launcherBlock(scriptPath, stateRoot);
      if (execMatch) {
        after = `${before.slice(0, execMatch.index)}${block}${before.slice(execMatch.index)}`;
      } else {
        after = `${before}${before.endsWith('\n') ? '' : '\n'}${block}`;
      }
    }
  }
  if (after === before) return { launcherPath, changed: false, backup: undefined };
  const backup = backupFile(launcherPath, timestampFor(now));
  writeFileAtomic(launcherPath, after);
  return { launcherPath, changed: true, backup };
}

export function prepareDshProfiles({ profiles, repoRoot, stateRoot, launcherPath, scriptPath, now = Date.now() }) {
  const migrations = profiles.map(profile => migrateProfile(profile, { repoRoot, stateRoot, now }));
  const launcherHook = installLauncherHook({ launcherPath, scriptPath, stateRoot, now });
  return { migrations, launcherHook };
}

/** Prefer the installed copy so the launcher does not depend on a current checkout. */
export function launcherRefreshScript({ repoRoot, stateRoot }) {
  const installed = path.join(stateRoot, 'dsh-current', 'scripts', 'local-dsh-install.mjs');
  return existsSync(installed) ? installed : path.join(repoRoot, 'scripts', 'local-dsh-install.mjs');
}

function readState(stateFile) {
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch {
    return {};
  }
}

function writeState(stateFile, state) {
  const temp = `${stateFile}.tmp-${process.pid}`;
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(temp, stateFile);
}

function readCurrentRelease(currentLink) {
  try {
    return path.resolve(path.dirname(currentLink), readlinkSync(currentLink));
  } catch {
    return undefined;
  }
}

export function looksBuilt(release) {
  return BUILT_FILES.every(file => existsSync(path.join(release, file)));
}

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

async function acquireLock(stateRoot) {
  mkdirSync(stateRoot, { recursive: true });
  const lockFile = path.join(stateRoot, 'dsh-install.lock');
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const descriptor = openSync(lockFile, 'wx');
      writeFileSync(descriptor, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
      closeSync(descriptor);
      return lockFile;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let stale = false;
      try {
        const info = JSON.parse(readFileSync(lockFile, 'utf8'));
        if (typeof info.pid === 'number') {
          try {
            process.kill(info.pid, 0);
          } catch (probe) {
            if (probe.code === 'ESRCH') stale = true;
          }
        } else {
          stale = Date.now() - statSync(lockFile).mtimeMs > 600_000;
        }
      } catch {
        try {
          stale = Date.now() - statSync(lockFile).mtimeMs > 600_000;
        } catch {
          stale = true;
        }
      }
      if (stale) {
        rmSync(lockFile, { force: true });
        continue;
      }
      if (Date.now() > deadline) throw new Error('timed out waiting for another YAPA install refresh');
      await sleep(500);
    }
  }
}

function expandWorkspaceDirs(repoRoot, pattern) {
  let dirs = [repoRoot];
  for (const part of pattern.split('/').filter(Boolean)) {
    if (part === '*') {
      const next = [];
      for (const dir of dirs) {
        let entries;
        try {
          entries = readdirSync(dir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const entry of entries) {
          if (entry.isDirectory()) next.push(path.join(dir, entry.name));
        }
      }
      dirs = next;
    } else {
      dirs = dirs.map(dir => path.join(dir, part));
    }
  }
  return dirs;
}

function workspacePackages(repoRoot) {
  const packages = new Map();
  let root;
  try {
    root = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  } catch {
    return packages;
  }
  const patterns = Array.isArray(root?.workspaces)
    ? root.workspaces
    : Array.isArray(root?.workspaces?.packages) ? root.workspaces.packages : [];
  for (const pattern of patterns) {
    if (typeof pattern !== 'string' || pattern.includes('**')) continue;
    for (const dir of expandWorkspaceDirs(repoRoot, pattern)) {
      try {
        const manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
        if (typeof manifest?.name === 'string' && manifest.name) {
          packages.set(manifest.name, path.resolve(dir));
        }
      } catch {
        // A workspace pattern may name a folder that is not a package.
      }
    }
  }
  return packages;
}

function dependencyLink(source, repoRoot, release, packageName, workspaceDirs) {
  const workspaceDir = workspaceDirs.get(packageName);
  if (workspaceDir) {
    const releaseDir = path.join(release, path.relative(repoRoot, workspaceDir));
    if (existsSync(releaseDir)) return { target: releaseDir, type: 'dir' };
  }
  try {
    if (lstatSync(source).isSymbolicLink()) {
      const resolved = path.resolve(path.dirname(source), readlinkSync(source));
      const relative = path.relative(repoRoot, resolved);
      if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
        const mapped = path.join(release, relative);
        if (existsSync(mapped)) {
          return { target: mapped, type: statSync(mapped).isDirectory() ? 'dir' : 'file' };
        }
      }
    }
  } catch {
    // Fall back to linking the source entry itself.
  }
  let type = 'file';
  try {
    if (lstatSync(source).isDirectory() || statSync(source).isDirectory()) type = 'dir';
  } catch {
    // Keep the file type for an unreadable entry; symlinkSync reports the real error.
  }
  return { target: source, type };
}

export function linkDependencies(repoRoot, release) {
  const mainModules = path.join(repoRoot, 'node_modules');
  const targetModules = path.join(release, 'node_modules');
  const workspaceDirs = workspacePackages(repoRoot);
  rmSync(targetModules, { recursive: true, force: true });
  mkdirSync(targetModules);
  const linkOne = (source, target, packageName) => {
    mkdirSync(path.dirname(target), { recursive: true });
    const link = dependencyLink(source, repoRoot, release, packageName, workspaceDirs);
    symlinkSync(link.target, target, link.type);
  };
  for (const entry of readdirSync(mainModules)) {
    if (entry === '.package-lock.json') continue;
    const source = path.join(mainModules, entry);
    let sourceStat;
    try {
      sourceStat = lstatSync(source);
    } catch {
      continue;
    }
    if (entry.startsWith('@') && sourceStat.isDirectory() && !sourceStat.isSymbolicLink()) {
      const group = path.join(targetModules, entry);
      mkdirSync(group, { recursive: true });
      for (const pkg of readdirSync(source)) {
        linkOne(path.join(source, pkg), path.join(group, pkg), `${entry}/${pkg}`);
      }
    } else {
      linkOne(source, path.join(targetModules, entry), entry);
    }
  }
  const packagesDir = path.join(repoRoot, 'packages');
  for (const pkg of readdirSync(packagesDir)) {
    const localModules = path.join(packagesDir, pkg, 'node_modules');
    const releasePackage = path.join(release, 'packages', pkg);
    if (!existsSync(localModules) || !existsSync(releasePackage)) continue;
    const target = path.join(releasePackage, 'node_modules');
    if (!existsSync(target)) symlinkSync(localModules, target, 'dir');
  }
  return 'linked';
}

function installDependencies(release, run) {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  run(npm, ['ci'], { cwd: release, timeoutMs: 900_000, env: { CI: '1' } });
  return 'npm ci';
}

function cleanupReleases(repoRoot, releasesDir, currentRelease, previousRelease, run) {
  const keep = new Set([currentRelease, previousRelease].filter(Boolean).map(value => path.resolve(value)));
  let entries;
  try {
    entries = readdirSync(releasesDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(releasesDir, entry.name);
    if (keep.has(path.resolve(candidate))) continue;
    try {
      run('git', ['-C', repoRoot, 'worktree', 'remove', '--force', candidate], { timeoutMs: 120_000 });
    } catch {
      try {
        rmSync(candidate, { recursive: true, force: true });
      } catch {
        // Best effort cleanup; the next refresh retries it.
      }
    }
  }
  try {
    run('git', ['-C', repoRoot, 'worktree', 'prune'], { timeoutMs: 60_000 });
  } catch {
    // Best effort.
  }
}

async function refreshInstallUnlocked({
  repoRoot,
  stateRoot,
  run = defaultRun,
  note = () => {},
  now = Date.now,
}) {
  const releasesDir = path.join(stateRoot, 'dsh-releases');
  const currentLink = path.join(stateRoot, 'dsh-current');
  const stateFile = path.join(stateRoot, 'dsh-install-state.json');
  mkdirSync(stateRoot, { recursive: true });
  try {
    run('git', ['-C', repoRoot, 'fetch', 'origin', 'main'], { timeoutMs: 180_000 });
  } catch (error) {
    throw new Error(`could not fetch origin/main: ${error.stderr?.trim() || error.message}`);
  }
  const target = run('git', ['-C', repoRoot, 'rev-parse', 'origin/main']).trim();
  const state = readState(stateFile);
  const current = readCurrentRelease(currentLink);
  if (
    state.installedCommit === target
    && current
    && state.releaseDir
    && path.resolve(state.releaseDir) === current
    && looksBuilt(current)
  ) {
    note(`already current at ${target.slice(0, 12)}`);
    return { status: 'current', target, releaseDir: current };
  }

  note(`building ${target.slice(0, 12)}`);
  mkdirSync(releasesDir, { recursive: true });
  const release = path.join(releasesDir, `${target.slice(0, 12)}-${now()}`);
  let switched = false;
  let stateWritten = false;
  try {
    run('git', ['-C', repoRoot, 'worktree', 'add', '--detach', release, target], { timeoutMs: 180_000 });
    const mainLock = path.join(repoRoot, 'package-lock.json');
    const releaseLock = path.join(release, 'package-lock.json');
    let mode;
    if (
      existsSync(mainLock)
      && existsSync(path.join(repoRoot, 'node_modules'))
      && existsSync(releaseLock)
      && digest(readFileSync(mainLock)) === digest(readFileSync(releaseLock))
    ) {
      mode = linkDependencies(repoRoot, release);
    } else {
      mode = installDependencies(release, run);
    }
    note(`dependencies: ${mode}`);
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    run(npm, ['run', 'build'], { cwd: release, timeoutMs: 900_000 });
    if (!looksBuilt(release)) throw new Error('the built release is missing expected dist files');

    const previous = state.releaseDir && path.resolve(state.releaseDir) !== path.resolve(release)
      ? state.releaseDir
      : undefined;
    replaceSymlink(currentLink, release);
    switched = true;
    writeState(stateFile, {
      installedCommit: target,
      releaseDir: release,
      ...(previous ? { previousReleaseDir: previous } : {}),
      repoRoot,
      dependencyMode: mode,
      updatedAt: new Date().toISOString(),
    });
    stateWritten = true;
    try {
      cleanupReleases(repoRoot, releasesDir, release, previous, run);
    } catch {
      // Cleanup is best effort; the new release is already installed.
    }
    note(`installed ${target.slice(0, 12)}; restart DSH to load it`);
    return { status: 'installed', target, releaseDir: release };
  } catch (error) {
    let restored = false;
    if (switched && !stateWritten) {
      try {
        if (current) replaceSymlink(currentLink, current);
        else rmSync(currentLink, { force: true });
        restored = true;
      } catch {
        // Leave the new release in place rather than dangling the symlink.
      }
    }
    if (!stateWritten && (!switched || restored)) {
      try {
        run('git', ['-C', repoRoot, 'worktree', 'remove', '--force', release], { timeoutMs: 60_000 });
      } catch {
        try {
          rmSync(release, { recursive: true, force: true });
        } catch {
          // Best effort.
        }
      }
    }
    throw error;
  }
}

/**
 * Build origin/main and atomically switch the stable release. On failure the
 * existing dsh-current link and install state are left untouched.
 */
export async function refreshInstall(options) {
  const { lock = true, ...rest } = options;
  if (!lock) return refreshInstallUnlocked(rest);
  const lockFile = await acquireLock(rest.stateRoot);
  try {
    return await refreshInstallUnlocked(rest);
  } finally {
    rmSync(lockFile, { force: true });
  }
}

function defaultLauncherPath(env) {
  return path.join(env.HOME || homedir(), '.local', 'bin', 'dsh-next-launch');
}

function defaultDshProfilesRoot(env) {
  const base = env.DSH_HOME || path.join(env.HOME || homedir(), '.dsh');
  return path.join(base, 'profiles');
}

export function defaultStateRoot(env) {
  return path.join(env.HOME || homedir(), '.local', 'share', 'yapa');
}

function parseCli(argv, env) {
  const quiet = argv.includes('--quiet');
  const help = argv.includes('--help') || argv.includes('-h');
  const repoFlag = flagValue(argv, '--repo');
  const stateRoot = path.resolve(flagValue(argv, '--state-root', env.YAPA_DSH_STATE_ROOT || defaultStateRoot(env)));
  const dshProfilesRoot = path.resolve(flagValue(argv, '--dsh-profiles-root', defaultDshProfilesRoot(env)));
  const launcherPath = path.resolve(flagValue(argv, '--launcher', defaultLauncherPath(env)));
  const repoStart = repoFlag ? path.resolve(repoFlag) : SCRIPT_REPO_ROOT;
  const repoRoot = mainRootFor(repoStart);
  return { quiet, help, repoRoot, stateRoot, dshProfilesRoot, launcherPath };
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const options = parseCli(argv, env);
  if (options.help) {
    process.stdout.write(`${[
      'Usage: node scripts/local-dsh-install.mjs [options]',
      '',
      'Refresh the dedicated local DSH install of YAPA from origin/main.',
      '',
      'Options:',
      '  --repo PATH              repository/worktree to start from (default: this checkout)',
      '  --state-root PATH        dedicated install state (default: ~/.local/share/yapa)',
      '  --dsh-profiles-root PATH DSH profiles directory (default: ~/.dsh/profiles)',
      '  --launcher PATH          known DSH launcher hook target (default: ~/.local/bin/dsh-next-launch)',
      '  --quiet                  keep normal progress off stderr',
      '  --help                   show this help',
      '',
    ].join('\n')}`);
    return { status: 'help' };
  }
  const note = message => {
    if (!options.quiet) process.stderr.write(`[yapa-install] ${message}\n`);
  };
  const profiles = findYapaProfiles({
    repoRoot: options.repoRoot,
    stateRoot: options.stateRoot,
    dshProfilesRoot: options.dshProfilesRoot,
  });
  if (!profiles.length) {
    note('no local DSH profile links YAPA; nothing to refresh');
    return { status: 'noop', profiles: [] };
  }
  const lockFile = await acquireLock(options.stateRoot);
  try {
    const result = await refreshInstall({
      repoRoot: options.repoRoot,
      stateRoot: options.stateRoot,
      note,
      lock: false,
    });
    const setup = prepareDshProfiles({
      profiles,
      repoRoot: options.repoRoot,
      stateRoot: options.stateRoot,
      launcherPath: options.launcherPath,
      scriptPath: launcherRefreshScript({ repoRoot: options.repoRoot, stateRoot: options.stateRoot }),
    });
    for (const migration of setup.migrations) {
      if (migration.changed) {
        note(`migrated DSH profile ${migration.profile} to ${path.join(options.stateRoot, 'dsh-current')}`);
      }
    }
    if (setup.launcherHook.changed) note(`updated DSH launcher hook ${setup.launcherHook.launcherPath}`);
    return { status: result.status, refresh: result, setup, profiles: profiles.map(profile => profile.name) };
  } finally {
    rmSync(lockFile, { force: true });
  }
}

function invokedAsScript() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedAsScript()) {
  main().catch(error => {
    const detail = error?.stderr?.trim() || error?.message || String(error);
    process.stderr.write(`[yapa-install] refresh failed: ${detail}\n`);
    process.exitCode = 1;
  });
}
