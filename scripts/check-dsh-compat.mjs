#!/usr/bin/env node
// Check that YAPA's declared DSH support matches the DSH packages it is built
// and tested against, and optionally that the newest published DSH is covered.
//
// Usage:
//   node scripts/check-dsh-compat.mjs                              # installed packages
//   node scripts/check-dsh-compat.mjs --latest                     # + latest published in engines.dsh
//   node scripts/check-dsh-compat.mjs --latest --require-tested   # + latest was actually tested
//
// --latest is the release gate: a release must not claim support for a DSH
// version its engines.dsh range rejects. --require-tested is the canary used
// by the scheduled workflow: it fails when a newer DSH has shipped and the
// plugin has not been rebuilt/tested against it yet. Read-only (--latest runs
// `npm view`).
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import semver from 'semver';

const DSH_PACKAGE = '@deepseek-ai/dsh';
const DSH_PREFIX = `${DSH_PACKAGE}-`;
const isDshPackage = (name) => name === DSH_PACKAGE || name.startsWith(DSH_PREFIX);

/** The DSH bundle manifest, resolved from the repository root. */
export function readDshManifest(root) {
  return JSON.parse(readFileSync(join(root, 'packages', 'dsh', 'package.json'), 'utf8'));
}

function installedPackageJson(requireFromDsh, name) {
  try {
    return requireFromDsh.resolve(`${name}/package.json`);
  } catch {
    // The package does not export its package.json. Resolve its entry point and
    // walk up to the package directory instead.
  }
  try {
    let dir = dirname(requireFromDsh.resolve(name));
    for (let depth = 0; depth < 6; depth += 1) {
      const candidate = join(dir, 'package.json');
      if (existsSync(candidate)) {
        try {
          if (JSON.parse(readFileSync(candidate, 'utf8')).name === name) return candidate;
        } catch {
          // keep walking
        }
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // not installed
  }
  return undefined;
}

/**
 * Resolve the DSH packages declared by the YAPA bundle and their installed
 * versions. A package that is missing from node_modules is reported, not
 * guessed from package.json.
 */
export function collectInstalledDsh(root, manifest) {
  const requireFromDsh = createRequire(join(root, 'packages', 'dsh', 'package.json'));
  const names = new Set(
    [...Object.keys(manifest.peerDependencies ?? {}), ...Object.keys(manifest.devDependencies ?? {})]
      .filter(isDshPackage),
  );
  const installed = new Map();
  const missing = [];
  const unreadable = [];
  for (const name of [...names].sort()) {
    const file = installedPackageJson(requireFromDsh, name);
    if (!file) {
      missing.push(name);
      continue;
    }
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      unreadable.push(`${name} (${error instanceof Error ? error.message : String(error)})`);
      continue;
    }
    const version = pkg.version;
    if (typeof version !== 'string' || !version) unreadable.push(`${name} (no version)`);
    else installed.set(name, version);
  }
  return { installed, missing, unreadable };
}

/**
 * Validate the manifest's engine and peer ranges against one set of installed
 * DSH versions. Returns human-readable errors plus the tested version(s).
 */
export function validateInstalledDsh({ enginesRange, peerDependencies, devDependencies = {}, installed, missing = [], unreadable = [] }) {
  const errors = [];
  const range = typeof enginesRange === 'string' ? enginesRange.trim() : '';
  if (!range) errors.push('packages/dsh/package.json has no engines.dsh range');
  else if (!semver.validRange(range)) errors.push(`engines.dsh "${range}" is not a valid semver range`);
  if (missing.length) errors.push(`DSH packages are not installed: ${missing.join(', ')}; run npm install`);
  if (unreadable.length) errors.push(`DSH package metadata is unreadable: ${unreadable.join(', ')}; reinstall or check those packages`);

  for (const [name, version] of installed) {
    if (!semver.valid(version)) {
      errors.push(`${name}@${version} is not a valid version`);
      continue;
    }
    if (range && semver.validRange(range) && !semver.satisfies(version, range)) {
      errors.push(`${name}@${version} is outside engines.dsh ${range}`);
    }
  }

  for (const [name, peerRange] of Object.entries(peerDependencies ?? {})) {
    if (!isDshPackage(name)) continue;
    const version = installed.get(name);
    if (!version) continue;
    if (!semver.validRange(peerRange)) errors.push(`${name} peer range "${peerRange}" is not a valid semver range`);
    else if (!semver.satisfies(version, peerRange)) {
      errors.push(`${name} peer range ${peerRange} does not accept installed ${version}`);
    }
  }

  // The lockfile pins the whole tree, but the manifest must pin the exact DSH
  // release that was built and tested so `npm install` cannot silently move
  // the tested baseline to a newer prerelease.
  for (const [name, spec] of Object.entries(devDependencies ?? {})) {
    if (!isDshPackage(name)) continue;
    if (!semver.valid(spec)) {
      errors.push(`${name} devDependency "${spec}" is not an exact pin; pin the tested DSH version`);
      continue;
    }
    const version = installed.get(name);
    if (version && version !== spec) {
      errors.push(`${name} is pinned to ${spec} but ${version} is installed; run npm install`);
    }
  }

  const versions = [...new Set(installed.values())].sort();
  if (versions.length > 1) {
    errors.push(`installed DSH packages disagree (${versions.join(', ')}); align the DSH dependency versions before testing`);
  }
  return { errors, range, tested: versions };
}

/** Require the newest published DSH to be inside the declared range. */
export function validateLatestDsh({ enginesRange, tested, latest, requireTested = false }) {
  const errors = [];
  if (typeof latest !== 'string' || !semver.valid(latest)) {
    return { errors: [`could not determine the latest published ${DSH_PACKAGE} version (${latest ?? 'none'})`] };
  }
  if (!semver.validRange(enginesRange)) {
    return { errors: [`engines.dsh "${enginesRange}" is not a valid semver range`] };
  }
  if (!semver.satisfies(latest, enginesRange)) {
    errors.push(`latest published ${DSH_PACKAGE}@${latest} is outside engines.dsh ${enginesRange}`);
  }
  if (requireTested && !tested.includes(latest)) {
    errors.push(`latest published ${DSH_PACKAGE}@${latest} has not been tested (tested: ${tested.join(', ') || 'none'})`);
  }
  return { errors };
}

/** Ask npm for the latest published DSH version. */
export function resolveLatestDsh() {
  const result = execFileSync('npm', ['view', DSH_PACKAGE, 'dist-tags.latest', '--json'], {
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, NPM_CONFIG_UPDATE_NOTIFIER: 'false' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const parsed = JSON.parse(result.trim());
  if (typeof parsed !== 'string' || !semver.valid(parsed)) throw new Error(`npm returned an unexpected version: ${result.trim()}`);
  return parsed;
}

/** Installed-manifest validation, optionally including the latest npm version. */
export function checkDshCompatibility({
  root,
  latest = false,
  requireTested = false,
  resolveLatest = resolveLatestDsh,
  readManifest = readDshManifest,
  collect = collectInstalledDsh,
}) {
  const manifest = readManifest(root);
  const { installed, missing, unreadable } = collect(root, manifest);
  const installedResult = validateInstalledDsh({
    enginesRange: manifest.engines?.dsh,
    peerDependencies: manifest.peerDependencies,
    devDependencies: manifest.devDependencies,
    installed,
    missing,
    unreadable,
  });
  const result = {
    ...installedResult,
    packageCount: installed.size,
    errors: [...installedResult.errors],
  };
  if (latest) {
    let latestVersion;
    try {
      latestVersion = resolveLatest();
    } catch (error) {
      result.errors.push(`could not resolve the latest published ${DSH_PACKAGE}: ${error instanceof Error ? error.message : String(error)}`);
      return result;
    }
    const latestResult = validateLatestDsh({
      enginesRange: installedResult.range,
      tested: installedResult.tested,
      latest: latestVersion,
      requireTested,
    });
    result.latest = latestVersion;
    result.errors.push(...latestResult.errors);
  }
  return result;
}

function main(argv) {
  const known = new Set(['--latest', '--require-tested']);
  const unknown = argv.filter((arg) => arg.startsWith('-') && !known.has(arg));
  if (unknown.length || argv.some((arg) => !arg.startsWith('-'))) {
    console.error(`usage: node scripts/check-dsh-compat.mjs [--latest] [--require-tested]${unknown.length ? `\nunknown option: ${unknown[0]}` : ''}`);
    return 2;
  }
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const requireTested = argv.includes('--require-tested');
  const result = checkDshCompatibility({
    root,
    latest: argv.includes('--latest') || requireTested,
    requireTested,
  });
  if (!result.errors.length) {
    console.log(`PASS  engines.dsh ${result.range} covers ${result.packageCount} installed DSH packages at ${result.tested.join(', ')}`);
    if (result.latest) {
      console.log(`PASS  latest published ${DSH_PACKAGE}@${result.latest} is inside ${result.range}${requireTested ? ' and is the tested version' : ''}`);
    }
  } else {
    for (const error of result.errors) console.error(`FAIL  ${error}`);
    console.error('\nDSH compatibility check failed. Update the DSH dependencies/engines range in packages/dsh/package.json, read the DSH upgrade guide, and rerun the build and tests.');
  }
  return result.errors.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
