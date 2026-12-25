import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { bundleManifest, providerEntries, pruneProviderFiles } from './build-release-assets.mjs';
import { MANIFEST_PATHS, validateReleaseVersions } from './check-release-versions.mjs';
import { readReleaseVersion, releaseCheckCommand } from './release-check.mjs';
// The local DSH install refresh tests ship with the release-script tests so
// the root `npm test` entry point runs them without a package.json change.
import './local-dsh-install.test.mjs';

test('pruneProviderFiles removes only onnxruntime GPU provider libraries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yapa-release-assets-'));
  try {
    const keep = join(dir, 'node_modules/onnxruntime-node/bin/napi-v6/linux/x64');
    mkdirSync(keep, { recursive: true });
    writeFileSync(join(keep, 'libonnxruntime.so.1'), 'cpu');
    writeFileSync(join(keep, 'onnxruntime_binding.node'), 'binding');
    writeFileSync(join(keep, 'libonnxruntime_providers_cuda.so'), 'gpu');
    writeFileSync(join(keep, 'libonnxruntime_providers_tensorrt.so'), 'gpu');
    writeFileSync(join(keep, 'libonnxruntime_providers_shared.so'), 'gpu');

    const removed = pruneProviderFiles(dir);

    assert.equal(removed.length, 3);
    assert.equal(existsSync(join(keep, 'libonnxruntime.so.1')), true);
    assert.equal(existsSync(join(keep, 'onnxruntime_binding.node')), true);
    assert.equal(existsSync(join(keep, 'libonnxruntime_providers_cuda.so')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('providerEntries detects a leaked provider library in a tar listing', () => {
  assert.deepEqual(providerEntries('package/node_modules/onnxruntime-node/bin/napi-v6/linux/x64/libonnxruntime.so.1\n'), []);
  assert.deepEqual(
    providerEntries('package/node_modules/onnxruntime-node/bin/napi-v6/linux/x64/libonnxruntime_providers_cuda.so\n'),
    ['package/node_modules/onnxruntime-node/bin/napi-v6/linux/x64/libonnxruntime_providers_cuda.so'],
  );
});

test('bundleManifest strips devDependencies and declares the bundled runtime deps', () => {
  const p = JSON.parse(bundleManifest(JSON.stringify({
    name: '@vuldin/yapa',
    version: '1.23.0',
    dependencies: { '@huggingface/transformers': '^4.3.1', pg: '^8.23.1' },
    devDependencies: { '@yapa/core': '*' },
  })));
  assert.equal(p.devDependencies, undefined);
  assert.deepEqual(p.bundledDependencies, ['@huggingface/transformers', 'pg']);
});

function releaseFixture(version) {
  const manifests = Object.fromEntries(MANIFEST_PATHS.map(path => [path, JSON.stringify({ name: path, version })]));
  const lock = JSON.stringify({
    name: 'yapa',
    version,
    packages: {
      '': { version },
      'packages/core': { version },
      'packages/dsh': { version },
      'packages/mcp': { version },
      'node_modules/foo': { version: '1.0.0' },
    },
  });
  return { manifests, lock };
}

test('validateReleaseVersions accepts matching manifests/lock and unchanged dependencies', () => {
  const { manifests, lock } = releaseFixture('1.25.0');
  const result = validateReleaseVersions({ manifests, lock, baseLock: lock });
  assert.equal(result.version, '1.25.0');
  assert.deepEqual(result.errors, []);
});

test('validateReleaseVersions reports manifest and package-lock version disagreements', () => {
  const { manifests, lock } = releaseFixture('1.25.0');
  manifests['packages/dsh/package.json'] = JSON.stringify({ name: 'dsh', version: '1.24.9' });
  const parsed = JSON.parse(lock);
  parsed.packages['packages/mcp'].version = '1.24.8';
  const result = validateReleaseVersions({ manifests, lock: JSON.stringify(parsed), baseLock: lock });
  assert.match(result.errors.join('\n'), /manifest versions disagree/);
  assert.match(result.errors.join('\n'), /packages\["packages\/mcp"\]\.version/);
});

test('validateReleaseVersions rejects dependency changes in a version bump', () => {
  const base = releaseFixture('1.24.0');
  const next = releaseFixture('1.25.0');
  const parsed = JSON.parse(next.lock);
  parsed.packages['node_modules/foo'].version = '1.0.1';
  const result = validateReleaseVersions({ manifests: next.manifests, lock: JSON.stringify(parsed), baseLock: base.lock });
  assert.deepEqual(result.errors, ['package-lock.json changed beyond the version lines; leave dependency versions alone']);
});

function writeReleaseRepo(root, version, dependencyVersion = '1.0.0') {
  for (const path of MANIFEST_PATHS) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), JSON.stringify({ name: path, version }, null, 2));
  }
  mkdirSync(join(root, 'scripts'), { recursive: true });
  copyFileSync(
    fileURLToPath(new URL('./check-release-versions.mjs', import.meta.url)),
    join(root, 'scripts/check-release-versions.mjs'),
  );
  writeFileSync(join(root, 'package-lock.json'), JSON.stringify({
    name: 'yapa',
    version,
    packages: {
      '': { version },
      'packages/core': { version },
      'packages/dsh': { version },
      'packages/mcp': { version },
      'node_modules/foo': { version: dependencyVersion },
    },
  }, null, 2));
}

function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

function runCheck(root) {
  return spawnSync(process.execPath, ['scripts/check-release-versions.mjs'], { cwd: root, encoding: 'utf8' });
}

test('check-release-versions CLI accepts a release bump against the base branch', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yapa-release-version-cli-'));
  try {
    writeReleaseRepo(dir, '1.24.0');
    git(dir, ['init', '-q', '-b', 'main']);
    git(dir, ['config', 'user.email', 'test@example.com']);
    git(dir, ['config', 'user.name', 'Test']);
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'base']);
    writeReleaseRepo(dir, '1.25.0');
    const result = runCheck(dir);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /OK\s+release versions 1\.25\.0/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('check-release-versions CLI rejects dependency changes during a version bump', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yapa-release-version-cli-dep-'));
  try {
    writeReleaseRepo(dir, '1.24.0');
    git(dir, ['init', '-q', '-b', 'main']);
    git(dir, ['config', 'user.email', 'test@example.com']);
    git(dir, ['config', 'user.name', 'Test']);
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'base']);
    writeReleaseRepo(dir, '1.25.0', '1.0.1');
    const result = runCheck(dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /leave dependency versions alone/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('check-release-versions CLI fails when no base ref can be resolved', () => {
  const dir = mkdtempSync(join(tmpdir(), 'yapa-release-version-cli-nobase-'));
  try {
    writeReleaseRepo(dir, '1.25.0');
    git(dir, ['init', '-q', '-b', 'main']);
    const result = runCheck(dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /could not read package-lock\.json from a base ref/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('releaseCheckCommand builds the version-dependent release commands', () => {
  assert.deepEqual(releaseCheckCommand('assets', '1.25.0', 'node'), {
    command: 'npm', args: ['run', 'release:assets', '--', '1.25.0'],
  });
  assert.deepEqual(releaseCheckCommand('preflight', '1.25.0', 'node'), {
    command: 'node', args: ['scripts/release-preflight.mjs', '1.25.0'],
  });
  assert.deepEqual(releaseCheckCommand('listing', '1.25.0', 'node'), {
    command: 'node', args: ['scripts/release-preflight.mjs', '1.25.0', '--listing'],
  });
  const dir = mkdtempSync(join(tmpdir(), 'yapa-release-version-read-'));
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ version: '1.25.0' }));
    assert.equal(readReleaseVersion(dir), '1.25.0');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
