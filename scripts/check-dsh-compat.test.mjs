import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkDshCompatibility,
  collectInstalledDsh,
  readDshManifest,
  validateInstalledDsh,
  validateLatestDsh,
} from './check-dsh-compat.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const engines = '^0.4.0-rc.1';
const installedAt = (version) => new Map([
  ['@deepseek-ai/dsh-agent', version],
  ['@deepseek-ai/dsh-llm', version],
  ['@deepseek-ai/dsh-client-ui-slots', version],
]);
const peers = {
  '@deepseek-ai/dsh-agent': '^0.4.0-rc.1',
  '@deepseek-ai/dsh-llm': '^0.4.0-rc.1',
  'left-pad': '^1.0.0',
};

test('accepts installed DSH packages covered by engines.dsh and the peer ranges', () => {
  const result = validateInstalledDsh({ enginesRange: engines, peerDependencies: peers, installed: installedAt('0.4.0-rc.2') });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.tested, ['0.4.0-rc.2']);
});

test('rejects an installed DSH package outside engines.dsh', () => {
  const result = validateInstalledDsh({ enginesRange: engines, peerDependencies: peers, installed: installedAt('0.5.0-rc.1') });
  assert.ok(result.errors.some((error) => error.includes('outside engines.dsh')));
});

test('rejects an installed DSH package outside its peer range', () => {
  const result = validateInstalledDsh({
    enginesRange: engines,
    peerDependencies: { '@deepseek-ai/dsh-llm': '^0.4.0-rc.2' },
    installed: installedAt('0.4.0-rc.1'),
  });
  assert.ok(result.errors.some((error) => error.includes('peer range')));
});

test('rejects installed DSH packages that disagree on version', () => {
  const installed = new Map([
    ['@deepseek-ai/dsh-agent', '0.4.0-rc.2'],
    ['@deepseek-ai/dsh-llm', '0.4.0-rc.1'],
  ]);
  const result = validateInstalledDsh({ enginesRange: engines, peerDependencies: peers, installed });
  assert.ok(result.errors.some((error) => error.includes('disagree')));
});

test('rejects a missing engines.dsh range or an invalid range', () => {
  assert.ok(validateInstalledDsh({ enginesRange: undefined, peerDependencies: peers, installed: installedAt('0.4.0-rc.2') })
    .errors.some((error) => error.includes('no engines.dsh range')));
  assert.ok(validateInstalledDsh({ enginesRange: 'workspace:*', peerDependencies: peers, installed: installedAt('0.4.0-rc.2') })
    .errors.some((error) => error.includes('not a valid semver range')));
});

test('reports packages that are not installed', () => {
  const result = validateInstalledDsh({
    enginesRange: engines,
    peerDependencies: peers,
    installed: installedAt('0.4.0-rc.2'),
    missing: ['@deepseek-ai/dsh-skill'],
  });
  assert.ok(result.errors.some((error) => error.includes('not installed') && error.includes('dsh-skill')));
});

test('reports unreadable or versionless package metadata separately', () => {
  const result = validateInstalledDsh({
    enginesRange: engines,
    peerDependencies: peers,
    installed: installedAt('0.4.0-rc.2'),
    unreadable: ['@deepseek-ai/dsh-skill (bad json)'],
  });
  assert.ok(result.errors.some((error) => error.includes('metadata is unreadable') && error.includes('dsh-skill')));
});

test('accepts exact DSH devDependency pins that match the installed versions', () => {
  const result = validateInstalledDsh({
    enginesRange: engines,
    peerDependencies: peers,
    devDependencies: { '@deepseek-ai/dsh-agent': '0.4.0-rc.2' },
    installed: installedAt('0.4.0-rc.2'),
  });
  assert.deepEqual(result.errors, []);
});

test('rejects DSH devDependencies that are ranges rather than exact pins', () => {
  const result = validateInstalledDsh({
    enginesRange: engines,
    peerDependencies: peers,
    devDependencies: { '@deepseek-ai/dsh-agent': '^0.4.0-rc.1' },
    installed: installedAt('0.4.0-rc.2'),
  });
  assert.ok(result.errors.some((error) => error.includes('not an exact pin')));
});

test('rejects an installed version that disagrees with its exact devDependency pin', () => {
  const result = validateInstalledDsh({
    enginesRange: engines,
    peerDependencies: peers,
    devDependencies: { '@deepseek-ai/dsh-agent': '0.4.0-rc.2' },
    installed: installedAt('0.4.0-rc.1'),
  });
  assert.ok(result.errors.some((error) => error.includes('is pinned to')));
});

test('requires the latest published DSH to be inside engines.dsh', () => {
  const covered = validateLatestDsh({ enginesRange: engines, tested: ['0.4.0-rc.2'], latest: '0.4.0-rc.2' });
  assert.deepEqual(covered.errors, []);
  const outside = validateLatestDsh({ enginesRange: engines, tested: ['0.4.0-rc.2'], latest: '0.5.0-rc.1' });
  assert.ok(outside.errors.some((error) => error.includes('outside engines.dsh')));
});

test('the canary fails when a newer DSH release is inside the range but untested', () => {
  const result = validateLatestDsh({
    enginesRange: engines,
    tested: ['0.4.0-rc.2'],
    latest: '0.4.0-rc.3',
    requireTested: true,
  });
  assert.ok(result.errors.some((error) => error.includes('has not been tested')));
});

test('the checked-in DSH manifest and installed packages agree', () => {
  const manifest = readDshManifest(repoRoot);
  const { installed, missing } = collectInstalledDsh(repoRoot, manifest);
  const result = validateInstalledDsh({
    enginesRange: manifest.engines?.dsh,
    peerDependencies: manifest.peerDependencies,
    devDependencies: manifest.devDependencies,
    installed,
    missing,
  });
  assert.deepEqual(result.errors, []);
  assert.equal(result.tested.length, 1, `installed DSH versions: ${result.tested.join(', ')}`);
});

test('checkDshCompatibility injects the latest version and enforces the canary', () => {
  const manifest = readDshManifest(repoRoot);
  const { installed } = collectInstalledDsh(repoRoot, manifest);
  const tested = [...new Set(installed.values())][0];
  const pass = checkDshCompatibility({ root: repoRoot, latest: true, requireTested: true, resolveLatest: () => tested });
  assert.deepEqual(pass.errors, []);

  const untested = checkDshCompatibility({ root: repoRoot, latest: true, requireTested: true, resolveLatest: () => '0.4.0-rc.999' });
  assert.ok(untested.errors.some((error) => error.includes('has not been tested')));

  const outside = checkDshCompatibility({ root: repoRoot, latest: true, requireTested: true, resolveLatest: () => '999.0.0' });
  assert.ok(outside.errors.some((error) => error.includes('outside engines.dsh')));
});

test('checkDshCompatibility reports a registry outage instead of throwing', () => {
  const result = checkDshCompatibility({
    root: repoRoot,
    latest: true,
    resolveLatest: () => { throw new Error('offline'); },
  });
  assert.ok(result.errors.some((error) => error.includes('could not resolve the latest published')));
  assert.equal(result.latest, undefined);
});

test('checkDshCompatibility wires missing and unreadable packages through', () => {
  const manifest = readDshManifest(repoRoot);
  const result = checkDshCompatibility({
    root: repoRoot,
    readManifest: () => manifest,
    collect: () => ({
      installed: installedAt('0.4.0-rc.2'),
      missing: ['@deepseek-ai/dsh-skill'],
      unreadable: ['@deepseek-ai/dsh-tools (bad json)'],
    }),
  });
  assert.ok(result.errors.some((error) => error.includes('not installed') && error.includes('dsh-skill')));
  assert.ok(result.errors.some((error) => error.includes('metadata is unreadable') && error.includes('dsh-tools')));
});

test('the CLI rejects unknown options and positional arguments with exit 2', () => {
  const script = join(repoRoot, 'scripts', 'check-dsh-compat.mjs');
  for (const args of [['--bogus'], ['unexpected']]) {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /usage: node scripts\/check-dsh-compat\.mjs/);
  }
});
