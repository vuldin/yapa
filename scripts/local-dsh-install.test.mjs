import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  findYapaProfiles,
  installLauncherHook,
  launcherRefreshScript,
  linkDependencies,
  migrateProfile,
  refreshInstall,
} from './local-dsh-install.mjs';

const scriptPath = fileURLToPath(new URL('./local-dsh-install.mjs', import.meta.url));
const NOW = new Date('2026-12-25T16:00:00Z').getTime();
const LATEST = '0123456789abcdef0123456789abcdef01234567';

function profileFixture(root, specifier) {
  const dir = join(root, 'profiles', 'desktop');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({
    name: 'dsh-profile-desktop',
    private: true,
    dependencies: { '@vuldin/yapa': specifier },
  }, null, 2)}\n`);
  return dir;
}

function builtRelease(dir) {
  for (const file of ['packages/core/dist/index.js', 'packages/dsh/dist/index.js', 'packages/dsh/dist/client.js']) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), 'built\n');
  }
}

test('a device with no local DSH profile is a successful no-op', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yapa-install-no-profile-'));
  try {
    const profiles = join(dir, 'profiles');
    mkdirSync(profiles);
    const result = spawnSync(process.execPath, [
      scriptPath,
      '--repo', dir,
      '--state-root', join(dir, 'state'),
      '--dsh-profiles-root', profiles,
      '--launcher', join(dir, 'launcher'),
      '--quiet',
    ], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, '');
    assert.equal(existsSync(join(dir, 'state')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runs when invoked through a symlinked install path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yapa-install-symlink-'));
  try {
    const release = join(dir, 'release');
    mkdirSync(join(release, 'scripts'), { recursive: true });
    symlinkSync(scriptPath, join(release, 'scripts', 'local-dsh-install.mjs'));
    const current = join(dir, 'dsh-current');
    symlinkSync(release, current, 'dir');
    const result = spawnSync(process.execPath, [
      join(current, 'scripts', 'local-dsh-install.mjs'),
      '--help',
    ], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Usage: node scripts\/local-dsh-install\.mjs/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('finds profiles that link the repository checkout or the stable install', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yapa-install-profiles-'));
  try {
    const repoRoot = join(dir, 'repo');
    const stateRoot = join(dir, 'state');
    const devYapa = join(repoRoot, 'packages', 'dsh');
    const stableYapa = join(stateRoot, 'dsh-current', 'packages', 'dsh');
    mkdirSync(devYapa, { recursive: true });
    mkdirSync(stableYapa, { recursive: true });
    profileFixture(dir, `link:${devYapa}`);
    const stableDir = join(dir, 'profiles', 'stable');
    mkdirSync(stableDir, { recursive: true });
    writeFileSync(join(stableDir, 'package.json'), JSON.stringify({
      dependencies: { '@vuldin/yapa': `link:${stableYapa}` },
    }));
    const npmDir = join(dir, 'profiles', 'npm');
    mkdirSync(npmDir, { recursive: true });
    writeFileSync(join(npmDir, 'package.json'), JSON.stringify({
      dependencies: { '@vuldin/yapa': '^1.24.0' },
    }));
    const profiles = findYapaProfiles({
      repoRoot,
      stateRoot,
      dshProfilesRoot: join(dir, 'profiles'),
    });
    assert.equal(profiles.length, 2);
    assert.equal(profiles.find(profile => profile.name === 'desktop').pointsToRepo, true);
    assert.equal(profiles.find(profile => profile.name === 'stable').pointsToStable, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('links workspace packages inside the release, not the checkout', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yapa-install-workspaces-'));
  try {
    const repoRoot = join(dir, 'repo');
    const release = join(dir, 'release');
    const nodeModules = join(repoRoot, 'node_modules');
    const packages = [
      ['@yapa/core', 'packages/core'],
      ['@vuldin/yapa', 'packages/dsh'],
      ['yapa-mcp', 'packages/mcp'],
    ];
    mkdirSync(repoRoot, { recursive: true });
    writeFileSync(join(repoRoot, 'package.json'), JSON.stringify({ name: 'yapa', workspaces: ['packages/*'] }));
    for (const [name, packagePath] of packages) {
      mkdirSync(join(repoRoot, packagePath), { recursive: true });
      writeFileSync(join(repoRoot, packagePath, 'package.json'), JSON.stringify({ name }));
      mkdirSync(join(release, packagePath), { recursive: true });
    }
    for (const [name] of packages) {
      const parts = name.split('/');
      const linkPath = join(nodeModules, ...parts);
      const target = join(repoRoot, 'packages', parts.length === 1 ? 'mcp' : parts[1] === 'core' ? 'core' : 'dsh');
      mkdirSync(dirname(linkPath), { recursive: true });
      symlinkSync(relative(dirname(linkPath), target), linkPath, 'dir');
    }
    mkdirSync(join(nodeModules, 'left-pad'), { recursive: true });
    writeFileSync(join(nodeModules, 'left-pad', 'index.js'), 'module.exports = 1;\n');

    linkDependencies(repoRoot, release);

    assert.equal(readlinkSync(join(release, 'node_modules', '@yapa', 'core')), join(release, 'packages', 'core'));
    assert.equal(readlinkSync(join(release, 'node_modules', '@vuldin', 'yapa')), join(release, 'packages', 'dsh'));
    assert.equal(readlinkSync(join(release, 'node_modules', 'yapa-mcp')), join(release, 'packages', 'mcp'));
    assert.equal(readlinkSync(join(release, 'node_modules', 'left-pad')), join(nodeModules, 'left-pad'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('migrates a dev-linked profile once to the stable install with backups', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yapa-install-migrate-'));
  try {
    const repoRoot = join(dir, 'repo');
    const stateRoot = join(dir, 'state');
    const profilesRoot = join(dir, 'profiles');
    const devYapa = join(repoRoot, 'packages', 'dsh');
    const stableYapa = join(stateRoot, 'dsh-current', 'packages', 'dsh');
    mkdirSync(devYapa, { recursive: true });
    mkdirSync(stableYapa, { recursive: true });
    const profileDir = profileFixture(dir, `link:${devYapa}`);
    const relativeDev = relative(profileDir, devYapa).split(sep).join('/');
    const relativeStable = relative(profileDir, stableYapa).split(sep).join('/');
    writeFileSync(join(profileDir, 'pnpm-lock.yaml'), [
      "lockfileVersion: '9.0'",
      'importers:',
      "  '.':",
      '    dependencies:',
      "      '@vuldin/yapa':",
      `        specifier: link:${devYapa}`,
      `        version: link:${relativeDev}`,
      '',
    ].join('\n'));
    mkdirSync(join(profileDir, 'node_modules', '@vuldin'), { recursive: true });
    symlinkSync(devYapa, join(profileDir, 'node_modules', '@vuldin', 'yapa'), 'dir');
    const [profile] = findYapaProfiles({ repoRoot, stateRoot, dshProfilesRoot: profilesRoot });
    assert.equal(profile.pointsToRepo, true);
    const result = migrateProfile(profile, { repoRoot, stateRoot, now: NOW });
    assert.equal(result.changed, true);
    const backups = readdirSync(profileDir).filter(name => name.includes('.bak-'));
    assert.equal(backups.filter(name => name.startsWith('package.json.bak-')).length, 1);
    assert.equal(backups.filter(name => name.startsWith('pnpm-lock.yaml.bak-')).length, 1);
    const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'));
    assert.equal(manifest.dependencies['@vuldin/yapa'], `link:${stableYapa}`);
    const lock = readFileSync(join(profileDir, 'pnpm-lock.yaml'), 'utf8');
    assert.ok(lock.includes(`specifier: link:${stableYapa}`));
    assert.ok(lock.includes(`version: link:${relativeStable}`));
    assert.equal(readlinkSync(join(profileDir, 'node_modules', '@vuldin', 'yapa')), stableYapa);

    const again = migrateProfile(profile, { repoRoot, stateRoot, now: NOW + 1000 });
    assert.equal(again.changed, false);
    assert.deepEqual(again.backups, []);
    assert.equal(readdirSync(profileDir).filter(name => name.includes('.bak-')).length, backups.length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('migrates a real plugin directory to a backup and installs the stable link', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yapa-install-real-dir-'));
  try {
    const repoRoot = join(dir, 'repo');
    const stateRoot = join(dir, 'state');
    const devYapa = join(repoRoot, 'packages', 'dsh');
    const stableYapa = join(stateRoot, 'dsh-current', 'packages', 'dsh');
    mkdirSync(devYapa, { recursive: true });
    mkdirSync(stableYapa, { recursive: true });
    const profileDir = profileFixture(dir, `link:${devYapa}`);
    const installed = join(profileDir, 'node_modules', '@vuldin', 'yapa');
    mkdirSync(installed, { recursive: true });
    writeFileSync(join(installed, 'package.json'), '{"name":"@vuldin/yapa"}\n');
    const [profile] = findYapaProfiles({ repoRoot, stateRoot, dshProfilesRoot: join(dir, 'profiles') });
    const result = migrateProfile(profile, { repoRoot, stateRoot, now: NOW });
    assert.equal(result.changed, true);
    assert.equal(lstatSync(installed).isSymbolicLink(), true);
    assert.equal(readlinkSync(installed), stableYapa);
    const backups = readdirSync(join(profileDir, 'node_modules', '@vuldin'))
      .filter(name => name.startsWith('yapa.bak-'));
    assert.equal(backups.length, 1);
    assert.equal(existsSync(join(profileDir, 'node_modules', '@vuldin', backups[0], 'package.json')), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('installs a launcher hook and migrates the old machine-local hook', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yapa-install-launcher-'));
  try {
    const hook = join(dir, 'dsh-next-launch');
    const newScript = join(dir, 'repo', 'scripts', 'local-dsh-install.mjs');
    const stateRoot = join(dir, 'state');
    writeFileSync(hook, [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'YAPA_REFRESH="$HOME/.local/share/yapa/refresh-dsh-install.mjs"',
      'if [[ -f "$YAPA_REFRESH" ]]; then',
      '  node "$YAPA_REFRESH" --quiet || true',
      'fi',
      'exec "$newest" "$@"',
      '',
    ].join('\n'));
    const migrated = installLauncherHook({ launcherPath: hook, scriptPath: newScript, stateRoot, now: NOW });
    assert.equal(migrated.changed, true);
    assert.ok(migrated.backup && existsSync(migrated.backup));
    const migratedText = readFileSync(hook, 'utf8');
    assert.ok(migratedText.includes(`YAPA_REFRESH='${newScript}'`));
    assert.ok(migratedText.includes(`export YAPA_DSH_STATE_ROOT='${stateRoot}'`));
    assert.ok(!migratedText.includes('refresh-dsh-install.mjs'));
    assert.ok(migratedText.includes('exec "$newest" "$@"'));
    assert.ok(migratedText.includes('# >>> YAPA local install refresh (managed by scripts/local-dsh-install.mjs) >>>'));
    assert.ok(migratedText.includes('# <<< YAPA local install refresh <<<'));
    assert.equal(migratedText.split('YAPA_REFRESH=').length - 1, 1);
    const again = installLauncherHook({ launcherPath: hook, scriptPath: newScript, stateRoot, now: NOW + 1000 });
    assert.equal(again.changed, false);
    assert.equal(again.backup, undefined);

    const fresh = join(dir, 'fresh-launch');
    writeFileSync(fresh, '#!/usr/bin/env bash\nset -euo pipefail\nexec "$newest" "$@"\n');
    const inserted = installLauncherHook({ launcherPath: fresh, scriptPath: newScript, stateRoot, now: NOW });
    assert.equal(inserted.changed, true);
    const freshText = readFileSync(fresh, 'utf8');
    assert.ok(freshText.indexOf('# >>> YAPA local install refresh') >= 0);
    assert.ok(freshText.indexOf('# >>> YAPA local install refresh') < freshText.indexOf('exec "$newest" "$@"'));
    assert.ok(freshText.includes(`YAPA_REFRESH='${newScript}'`));
    assert.ok(freshText.includes(`export YAPA_DSH_STATE_ROOT='${stateRoot}'`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('updates a bare launcher assignment without deleting unrelated logic', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yapa-install-launcher-bare-'));
  try {
    const hook = join(dir, 'dsh-next-launch');
    const newScript = join(dir, 'repo', 'scripts', 'local-dsh-install.mjs');
    const stateRoot = join(dir, 'state');
    writeFileSync(hook, [
      '#!/usr/bin/env bash',
      'YAPA_REFRESH="$HOME/.local/share/yapa/refresh-dsh-install.mjs"',
      'if [[ -n "${DSH_DEBUG:-}" ]]; then',
      '  echo "debug"',
      'fi',
      'exec "$newest" "$@"',
      '',
    ].join('\n'));
    const result = installLauncherHook({ launcherPath: hook, scriptPath: newScript, stateRoot, now: NOW });
    assert.equal(result.changed, true);
    const text = readFileSync(hook, 'utf8');
    assert.ok(text.includes(`YAPA_REFRESH='${newScript}'`));
    assert.ok(text.includes(`export YAPA_DSH_STATE_ROOT='${stateRoot}'`));
    assert.ok(text.includes('if [[ -n "${DSH_DEBUG:-}" ]]; then'));
    assert.ok(text.includes('  echo "debug"'));
    assert.ok(text.includes('fi\nexec "$newest" "$@"'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('launcherRefreshScript prefers the installed script and falls back to the checkout', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yapa-install-hook-script-'));
  try {
    const repoRoot = join(dir, 'repo');
    const stateRoot = join(dir, 'state');
    const checkoutScript = join(repoRoot, 'scripts', 'local-dsh-install.mjs');
    mkdirSync(dirname(checkoutScript), { recursive: true });
    writeFileSync(checkoutScript, '// checkout\n');
    assert.equal(launcherRefreshScript({ repoRoot, stateRoot }), checkoutScript);
    const installedScript = join(stateRoot, 'dsh-current', 'scripts', 'local-dsh-install.mjs');
    mkdirSync(dirname(installedScript), { recursive: true });
    writeFileSync(installedScript, '// installed\n');
    assert.equal(launcherRefreshScript({ repoRoot, stateRoot }), installedScript);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a failed build preserves the last good install and its state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yapa-install-failure-'));
  try {
    const repoRoot = join(dir, 'repo');
    const stateRoot = join(dir, 'state');
    mkdirSync(join(repoRoot, 'node_modules'), { recursive: true });
    mkdirSync(join(repoRoot, 'packages'), { recursive: true });
    writeFileSync(join(repoRoot, 'package-lock.json'), '{"lockfileVersion":3}\n');
    const oldRelease = join(stateRoot, 'dsh-releases', 'old-release');
    builtRelease(oldRelease);
    symlinkSync(oldRelease, join(stateRoot, 'dsh-current'), 'dir');
    writeFileSync(join(stateRoot, 'dsh-install-state.json'), `${JSON.stringify({
      installedCommit: 'old-commit',
      releaseDir: oldRelease,
    }, null, 2)}\n`);
    const run = (command, args) => {
      if (command === 'git') {
        const sub = args.slice(2);
        if (sub[0] === 'fetch') return '';
        if (sub[0] === 'rev-parse') return LATEST;
        if (sub[0] === 'worktree' && sub[1] === 'add') {
          mkdirSync(sub[3], { recursive: true });
          return '';
        }
        if (sub[0] === 'worktree' && sub[1] === 'remove') {
          rmSync(sub[3], { recursive: true, force: true });
          return '';
        }
        return '';
      }
      if (command === 'npm') {
        if (args[0] === 'ci') return '';
        throw new Error('simulated build failure');
      }
      return '';
    };
    await assert.rejects(
      refreshInstall({ repoRoot, stateRoot, run, note: () => {}, now: () => NOW }),
      /simulated build failure/,
    );
    assert.equal(readlinkSync(join(stateRoot, 'dsh-current')), oldRelease);
    const state = JSON.parse(readFileSync(join(stateRoot, 'dsh-install-state.json'), 'utf8'));
    assert.equal(state.installedCommit, 'old-commit');
    assert.equal(state.releaseDir, oldRelease);
    assert.equal(existsSync(join(stateRoot, 'dsh-install.lock')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('restores dsh-current when writing install state fails after the switch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yapa-install-rollback-'));
  try {
    const repoRoot = join(dir, 'repo');
    const stateRoot = join(dir, 'state');
    mkdirSync(join(repoRoot, 'node_modules'), { recursive: true });
    mkdirSync(join(repoRoot, 'packages'), { recursive: true });
    writeFileSync(join(repoRoot, 'package-lock.json'), '{"lockfileVersion":3}\n');
    const oldRelease = join(stateRoot, 'dsh-releases', 'old-release');
    builtRelease(oldRelease);
    symlinkSync(oldRelease, join(stateRoot, 'dsh-current'), 'dir');
    // Force writeState to fail after the new link has been installed.
    mkdirSync(join(stateRoot, 'dsh-install-state.json'), { recursive: true });
    let releaseDir;
    const run = (command, args) => {
      if (command === 'git') {
        const sub = args.slice(2);
        if (sub[0] === 'fetch') return '';
        if (sub[0] === 'rev-parse') return LATEST;
        if (sub[0] === 'worktree' && sub[1] === 'add') {
          releaseDir = sub[3];
          mkdirSync(releaseDir, { recursive: true });
          return '';
        }
        if (sub[0] === 'worktree' && sub[1] === 'remove') {
          rmSync(sub[3], { recursive: true, force: true });
          return '';
        }
        return '';
      }
      if (command === 'npm') {
        if (args[0] === 'ci') return '';
        if (args[0] === 'run' && args[1] === 'build') {
          builtRelease(releaseDir);
          return '';
        }
        return '';
      }
      return '';
    };
    await assert.rejects(
      refreshInstall({ repoRoot, stateRoot, run, note: () => {}, now: () => NOW }),
    );
    assert.equal(readlinkSync(join(stateRoot, 'dsh-current')), oldRelease);
    assert.equal(existsSync(releaseDir), false);
    assert.equal(existsSync(join(stateRoot, 'dsh-install.lock')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a successful build switches dsh-current and records the installed commit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yapa-install-success-'));
  try {
    const repoRoot = join(dir, 'repo');
    const stateRoot = join(dir, 'state');
    mkdirSync(join(repoRoot, 'node_modules'), { recursive: true });
    mkdirSync(join(repoRoot, 'packages'), { recursive: true });
    writeFileSync(join(repoRoot, 'package-lock.json'), '{"lockfileVersion":3}\n');
    let releaseDir;
    const run = (command, args) => {
      if (command === 'git') {
        const sub = args.slice(2);
        if (sub[0] === 'fetch') return '';
        if (sub[0] === 'rev-parse') return LATEST;
        if (sub[0] === 'worktree' && sub[1] === 'add') {
          releaseDir = sub[3];
          mkdirSync(releaseDir, { recursive: true });
          return '';
        }
        if (sub[0] === 'worktree' && sub[1] === 'remove') {
          rmSync(sub[3], { recursive: true, force: true });
          return '';
        }
        return '';
      }
      if (command === 'npm') {
        if (args[0] === 'ci') return '';
        if (args[0] === 'run' && args[1] === 'build') {
          builtRelease(releaseDir);
          return '';
        }
        return '';
      }
      return '';
    };
    const result = await refreshInstall({ repoRoot, stateRoot, run, note: () => {}, now: () => NOW });
    assert.equal(result.status, 'installed');
    const current = readlinkSync(join(stateRoot, 'dsh-current'));
    assert.equal(current, releaseDir);
    const state = JSON.parse(readFileSync(join(stateRoot, 'dsh-install-state.json'), 'utf8'));
    assert.equal(state.installedCommit, LATEST);
    assert.equal(state.releaseDir, releaseDir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('uses linked dependencies when the release lock matches', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'yapa-install-linked-'));
  try {
    const repoRoot = join(dir, 'repo');
    const stateRoot = join(dir, 'state');
    const nodeModules = join(repoRoot, 'node_modules');
    const workspaces = [
      ['@yapa/core', 'core'],
      ['@vuldin/yapa', 'dsh'],
      ['yapa-mcp', 'mcp'],
    ];
    mkdirSync(repoRoot, { recursive: true });
    writeFileSync(join(repoRoot, 'package.json'), JSON.stringify({ name: 'yapa', workspaces: ['packages/*'] }));
    writeFileSync(join(repoRoot, 'package-lock.json'), '{"lockfileVersion":3}\n');
    for (const [name, packageName] of workspaces) {
      const packageDir = join(repoRoot, 'packages', packageName);
      mkdirSync(packageDir, { recursive: true });
      writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ name }));
      const parts = name.split('/');
      const linkPath = join(nodeModules, ...parts);
      mkdirSync(dirname(linkPath), { recursive: true });
      symlinkSync(relative(dirname(linkPath), packageDir), linkPath, 'dir');
    }
    let releaseDir;
    const run = (command, args) => {
      if (command === 'git') {
        const sub = args.slice(2);
        if (sub[0] === 'fetch') return '';
        if (sub[0] === 'rev-parse') return LATEST;
        if (sub[0] === 'worktree' && sub[1] === 'add') {
          releaseDir = sub[3];
          mkdirSync(releaseDir, { recursive: true });
          for (const [, packageName] of workspaces) mkdirSync(join(releaseDir, 'packages', packageName), { recursive: true });
          writeFileSync(join(releaseDir, 'package-lock.json'), readFileSync(join(repoRoot, 'package-lock.json')));
          return '';
        }
        if (sub[0] === 'worktree' && sub[1] === 'remove') {
          rmSync(sub[3], { recursive: true, force: true });
          return '';
        }
        return '';
      }
      if (command === 'npm') {
        if (args[0] === 'ci') throw new Error('npm ci should not run when the lockfiles match');
        if (args[0] === 'run' && args[1] === 'build') {
          builtRelease(releaseDir);
          return '';
        }
      }
      return '';
    };
    const result = await refreshInstall({ repoRoot, stateRoot, run, note: () => {}, now: () => NOW });
    assert.equal(result.status, 'installed');
    const state = JSON.parse(readFileSync(join(stateRoot, 'dsh-install-state.json'), 'utf8'));
    assert.equal(state.dependencyMode, 'linked');
    assert.equal(readlinkSync(join(releaseDir, 'node_modules', '@vuldin', 'yapa')), join(releaseDir, 'packages', 'dsh'));
    assert.equal(readlinkSync(join(releaseDir, 'node_modules', '@yapa', 'core')), join(releaseDir, 'packages', 'core'));
    assert.equal(readlinkSync(join(releaseDir, 'node_modules', 'yapa-mcp')), join(releaseDir, 'packages', 'mcp'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
