#!/usr/bin/env node
// Check a YAPA release's version lines and that a release bump left dependency
// versions alone. Run from anywhere in the repository; the repository root is
// resolved from this script.
//
// Usage: node scripts/check-release-versions.mjs [--base <ref>]
// The base ref defaults to origin/main, then main, then origin/HEAD. It is
// used only to compare package-lock.json dependency versions.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const MANIFEST_PATHS = [
  'package.json',
  'packages/core/package.json',
  'packages/dsh/package.json',
  'packages/mcp/package.json',
  'plugin/package.json',
  'plugin/.claude-plugin/plugin.json',
];

const LOCK_VERSION_PATHS = ['', 'packages/core', 'packages/dsh', 'packages/mcp'];

/**
 * Validate manifest/lock version agreement and dependency-version stability.
 * `manifests` maps each manifest path to its text; `lock` and optional
 * `baseLock` are package-lock.json texts. Returns the common version and a list
 * of errors (empty when valid).
 */
export function validateReleaseVersions({ manifests, lock, baseLock }) {
  const errors = [];
  const versions = new Map();
  for (const path of MANIFEST_PATHS) {
    let parsed;
    try {
      parsed = JSON.parse(manifests[path] ?? '');
    } catch {
      errors.push(`${path} is missing or not valid JSON`);
      continue;
    }
    const version = parsed?.version;
    if (typeof version !== 'string' || !version.trim()) {
      errors.push(`${path} has no version`);
      continue;
    }
    versions.set(path, version.trim());
  }
  const unique = [...new Set(versions.values())];
  if (unique.length > 1) {
    errors.push(`manifest versions disagree: ${[...versions].map(([path, version]) => `${path}=${version}`).join(', ')}`);
  }
  const version = unique[0];

  let lockObj;
  try {
    lockObj = JSON.parse(lock ?? '');
  } catch {
    errors.push('package-lock.json is not valid JSON');
  }
  if (lockObj && version) {
    const actual = {
      version: lockObj.version,
      'packages[""].version': lockObj.packages?.['']?.version,
      'packages["packages/core"].version': lockObj.packages?.['packages/core']?.version,
      'packages["packages/dsh"].version': lockObj.packages?.['packages/dsh']?.version,
      'packages["packages/mcp"].version': lockObj.packages?.['packages/mcp']?.version,
    };
    for (const [label, value] of Object.entries(actual)) {
      if (value !== version) errors.push(`package-lock ${label} is ${value ?? '(missing)'}, expected ${version}`);
    }
  }

  if (lockObj && baseLock !== undefined) {
    let base;
    try {
      base = JSON.parse(baseLock);
    } catch {
      errors.push('base package-lock.json is not valid JSON');
    }
    if (base) {
      const normalize = obj => {
        const copy = structuredClone(obj);
        copy.version = '<version>';
        for (const path of LOCK_VERSION_PATHS) {
          if (copy.packages?.[path]) copy.packages[path].version = '<version>';
        }
        return copy;
      };
      if (JSON.stringify(normalize(lockObj)) !== JSON.stringify(normalize(base))) {
        errors.push('package-lock.json changed beyond the version lines; leave dependency versions alone');
      }
    }
  }
  return { version, errors };
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

function baseLock(cwd, explicitBase) {
  const candidates = explicitBase ? [explicitBase] : ['origin/main', 'main', 'origin/HEAD'];
  for (const ref of candidates) {
    try {
      const text = git(cwd, ['show', `${ref}:package-lock.json`]);
      if (text) return { ref, text };
    } catch {
      // try the next candidate
    }
  }
  return undefined;
}

function main(argv) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  let explicitBase;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--base') {
      explicitBase = argv[i + 1];
      i += 1;
      if (!explicitBase) {
        console.error('usage: node scripts/check-release-versions.mjs [--base <ref>]');
        return 2;
      }
    } else {
      console.error(`unknown argument: ${argv[i]}\nusage: node scripts/check-release-versions.mjs [--base <ref>]`);
      return 2;
    }
  }
  const manifests = {};
  const errors = [];
  for (const path of MANIFEST_PATHS) {
    try {
      manifests[path] = readFileSync(join(root, path), 'utf8');
    } catch {
      errors.push(`${path} is missing or unreadable`);
    }
  }
  let lock = '';
  try {
    lock = readFileSync(join(root, 'package-lock.json'), 'utf8');
  } catch {
    errors.push('package-lock.json is missing or unreadable');
  }
  const base = errors.length ? undefined : baseLock(root, explicitBase);
  if (!errors.length && !base) {
    errors.push(`could not read package-lock.json from a base ref${explicitBase ? ` (${explicitBase})` : ' (tried origin/main, main, origin/HEAD)'}`);
  }
  const result = validateReleaseVersions({
    manifests,
    lock,
    ...(base ? { baseLock: base.text } : {}),
  });
  for (const error of errors) result.errors.push(error);
  if (result.errors.length) {
    for (const error of result.errors) console.error(`FAIL  ${error}`);
    return 1;
  }
  console.log(`OK  release versions ${result.version} agree across six manifests and the five package-lock lines; dependency versions unchanged vs ${base.ref}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
