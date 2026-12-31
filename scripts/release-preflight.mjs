#!/usr/bin/env node
// Release preflight: verify the public artifacts a YAPA release or listing
// references actually exist before announcing or submitting them.
//
// Usage:
//   node scripts/release-preflight.mjs <version>            # tag, release, assets, topic
//   node scripts/release-preflight.mjs <version> --listing  # also npm version + tarball
//
// Read-only. Exits 1 when a check fails, so it can gate a public action.
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDshCompatibility } from './check-dsh-compat.mjs';

const REPO = 'vuldin/yapa';
const PACKAGE = '@vuldin/yapa';
const TOPIC = 'dsh-plugin';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const knownFlags = new Set(['--listing']);
const unknown = args.filter((arg) => arg.startsWith('--') && !knownFlags.has(arg));
const positional = args.filter((arg) => !arg.startsWith('--'));
if (unknown.length || positional.length !== 1) {
  console.error(`usage: node scripts/release-preflight.mjs <version> [--listing]${unknown.length ? `\nunknown option: ${unknown[0]}` : ''}`);
  process.exit(2);
}
const listing = args.includes('--listing');
const raw = positional[0];

process.on('unhandledRejection', (error) => {
  console.error(`FAIL  preflight — ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});

const version = raw.replace(/^v/, '');
const tag = `v${version}`;
const assets = [`vuldin-yapa-${version}.tgz`, `vuldin-yapa-${version}-dsh.tgz`];
const checks = [];

function run(cmd, cmdArgs) {
  const result = spawnSync(cmd, cmdArgs, { encoding: 'utf8' });
  if (result.error) throw new Error(`${cmd}: ${result.error.message}`);
  return result;
}

function must(result, what) {
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim().split('\n')[0];
    throw new Error(`${what}: ${detail || `exit ${result.status}`}`);
  }
  return result.stdout.trim();
}

async function check(name, fn) {
  try {
    const detail = await fn();
    checks.push({ name, ok: true, detail });
  } catch (error) {
    checks.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error) });
  }
}

await check(`git tag ${tag}`, () => {
  const out = must(run('git', ['ls-remote', '--tags', 'origin', tag]), `git tag ${tag} on origin`);
  if (!out.split('\n').some((line) => line.endsWith(`refs/tags/${tag}`))) throw new Error('tag is not pushed to origin');
  return 'present on origin';
});

await check(`GitHub release ${tag}`, () => {
  const out = must(run('gh', ['release', 'view', tag, '--repo', REPO, '--json', 'tagName,assets']), `gh release view ${tag}`);
  const release = JSON.parse(out);
  if (release.tagName !== tag) throw new Error(`release tag is ${release.tagName}`);
  const names = new Set((release.assets ?? []).map((asset) => asset.name));
  const missing = assets.filter((asset) => !names.has(asset));
  if (missing.length) throw new Error(`missing release assets: ${missing.join(', ')}`);
  return assets.join(', ');
});

await check(`GitHub topic ${TOPIC}`, () => {
  const out = must(run('gh', ['repo', 'view', REPO, '--json', 'repositoryTopics', '--jq', '.repositoryTopics[].name']), 'gh repo view');
  const topics = out.split('\n').map((topic) => topic.trim()).filter(Boolean);
  if (!topics.includes(TOPIC)) throw new Error(`missing; add it with: gh repo edit ${REPO} --add-topic ${TOPIC}`);
  return 'present';
});

await check('DSH compatibility', () => {
  const result = checkDshCompatibility({ root, latest: true, requireTested: true });
  if (result.errors.length) throw new Error(result.errors.join('; '));
  return `latest @deepseek-ai/dsh@${result.latest} is tested (${result.tested.join(', ')}) inside engines.dsh ${result.range}`;
});

if (listing) {
  await check(`npm ${PACKAGE}@${version}`, () => {
    const out = must(run('npm', ['view', `${PACKAGE}@${version}`, 'version', '--json']), `npm view ${PACKAGE}@${version}`);
    const published = JSON.parse(out);
    if (published !== version) throw new Error(`registry returned ${published}`);
    return 'published';
  });

  await check(`npm tarball ${PACKAGE}@${version}`, async () => {
    const out = must(run('npm', ['view', `${PACKAGE}@${version}`, 'dist.tarball', '--json']), `npm view ${PACKAGE}@${version} dist.tarball`);
    const url = JSON.parse(out);
    if (typeof url !== 'string' || !url.startsWith('https://')) throw new Error(`unexpected tarball URL: ${url}`);
    const response = await fetch(url, { method: 'HEAD', redirect: 'follow' });
    if (!response.ok) throw new Error(`HEAD ${response.status} ${url}`);
    return url;
  });
}

for (const result of checks) {
  console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${result.name}${result.detail ? ` — ${result.detail}` : ''}`);
}
const failed = checks.filter((result) => !result.ok);
if (failed.length) {
  console.error(`\n${failed.length} check(s) failed${listing ? '' : '; run with --listing before a listing or marketplace PR'}`);
  process.exit(1);
}
console.log('\nAll checks passed.');
