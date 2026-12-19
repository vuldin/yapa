#!/usr/bin/env node
// Version-dependent release checks for project-yapa command rules. Reads the
// release version from package.json so a rule needs no version argument:
//   node scripts/release-check.mjs assets     # npm run release:assets -- <version>
//   node scripts/release-check.mjs preflight  # release-preflight <version>
//   node scripts/release-check.mjs listing    # release-preflight <version> --listing
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const RELEASE_CHECKS = ['assets', 'preflight', 'listing'];

export function releaseCheckCommand(check, version, nodePath = process.execPath) {
  if (!RELEASE_CHECKS.includes(check)) throw new Error(`unknown release check "${check}"; use ${RELEASE_CHECKS.join(', ')}`);
  if (!version || !String(version).trim()) throw new Error('a release version is required');
  if (check === 'assets') return { command: 'npm', args: ['run', 'release:assets', '--', version] };
  if (check === 'preflight') return { command: nodePath, args: ['scripts/release-preflight.mjs', version] };
  return { command: nodePath, args: ['scripts/release-preflight.mjs', version, '--listing'] };
}

export function readReleaseVersion(root) {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  if (typeof pkg.version !== 'string' || !pkg.version.trim()) throw new Error('package.json has no version');
  return pkg.version.trim();
}

function main(argv) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const check = argv[0];
  try {
    if (!check) throw new Error(`usage: node scripts/release-check.mjs <${RELEASE_CHECKS.join('|')}>`);
    const version = readReleaseVersion(root);
    const { command, args } = releaseCheckCommand(check, version);
    execFileSync(command, args, { cwd: root, stdio: 'inherit', timeout: check === 'assets' ? 600_000 : 120_000 });
    return 0;
  } catch (error) {
    console.error(`release-check failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
