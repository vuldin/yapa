import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, resetStore, setStore } from '../store/index.js';
import { createTaskWithMetadata } from './create.js';
import { updateTask } from './update.js';
import { RELEASE_STEPS, releaseActionBeforeWork, type ReleaseCommandRunner } from './release-gate.js';
import { parseProjectRules } from '../specs/rules.js';

let root: string;
let storeDir: string;
const C = 'project-release-gate';

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-release-gate-'));
  storeDir = join(root, 'store');
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_SYNC_ENABLED: 'false',
    YAPA_LOCAL_STORE_PATH: storeDir,
    YAPA_LOCAL_COORD_DIR: join(root, 'coord'),
    YAPA_TASK_VERIFICATION_STRICT: 'false',
  }));
  setStore(createLocalStore(storeDir));
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

const DOR = { status: 'pending' as const, value: 'v', acceptance: 'a', size_hint: 'small' };

async function step(version: string, id: string, actor: 'user' | 'agent' = 'agent') {
  const made = await createTaskWithMetadata(`Release ${version} ${id}`, {
    ...DOR,
    tags: ['release-flow', `release-version:${version}`, `release-step:${id}`],
  }, C);
  await updateTask(made.id, { status: 'verifying', evidence: `${id} evidence` }, { actor, session: 'sess' });
  await updateTask(made.id, { status: 'complete', evidence: `${id} evidence` }, { actor, session: 'sess' });
}

function workdir(version = '1.25.0') {
  const dir = join(root, `work-${version}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'yapa', version }));
  writeFileSync(join(dir, 'scripts/release-check.mjs'), '// test stub\n');
  return dir;
}

function runner(seen: string[], code = 0): ReleaseCommandRunner {
  return async (_command, args) => {
    seen.push(args[args.length - 1] ?? '');
    return { code, stdout: code === 0 ? 'ok' : '', stderr: code === 0 ? '' : 'preflight not satisfied' };
  };
}

async function tagFlow(version: string, prepareActor: 'user' | 'agent' = 'user') {
  for (const id of ['version', 'build-test', 'assets', 'changelog']) await step(version, id);
  await step(version, 'release-pr', prepareActor);
}

describe('ordered release actions', () => {
  it('allows git tag after the prior release steps and runs the assets check', async () => {
    const version = '1.25.0';
    await tagFlow(version);
    const cwd = workdir(version);
    const checks: string[] = [];
    const result = await releaseActionBeforeWork({
      collection: C, sessionId: 'sess', toolName: 'Bash',
      args: { command: `git tag v${version}` }, cwd, run: runner(checks),
    });
    expect(result).toEqual({ action: 'allow' });
    expect(checks).toEqual(['assets']);
  });

  it('denies an out-of-order public action and names the missing step', async () => {
    const version = '1.26.0';
    for (const id of ['version', 'build-test', 'assets', 'changelog']) await step(version, id);
    const result = await releaseActionBeforeWork({
      collection: C, sessionId: 'sess', toolName: 'Bash',
      args: { command: `gh release create v${version}` }, cwd: workdir(version), run: runner([]),
    });
    expect(result).toMatchObject({ action: 'deny' });
    if (result.action === 'deny') expect(result.reason).toContain('release-pr');
  });

  it('denies a human step completed by an agent', async () => {
    const version = '1.27.0';
    await tagFlow(version, 'agent');
    const result = await releaseActionBeforeWork({
      collection: C, sessionId: 'sess', toolName: 'Bash',
      args: { command: `git tag v${version}` }, cwd: workdir(version), run: runner([]),
    });
    expect(result).toMatchObject({ action: 'deny' });
    if (result.action === 'deny') expect(result.reason).toContain('needs a person');
  });

  it('gates npm publish on the tag-release step and the preflight check', async () => {
    const version = '1.28.0';
    await tagFlow(version);
    await step(version, 'tag-release', 'user');
    const cwd = workdir(version);
    const checks: string[] = [];
    const allowed = await releaseActionBeforeWork({
      collection: C, sessionId: 'sess', toolName: 'Bash',
      args: { command: 'npm publish' }, cwd, run: runner(checks),
    });
    expect(allowed).toEqual({ action: 'allow' });
    expect(checks).toEqual(['preflight']);
    const failed = await releaseActionBeforeWork({
      collection: C, sessionId: 'sess', toolName: 'Bash',
      args: { command: 'npm publish' }, cwd, run: runner([], 1),
    });
    expect(failed).toMatchObject({ action: 'deny' });
    if (failed.action === 'deny') expect(failed.reason).toContain('release check "preflight"');
  });

  it('gates a listing PR on the publish step and the listing check', async () => {
    const version = '1.29.0';
    await tagFlow(version);
    await step(version, 'tag-release', 'user');
    await step(version, 'publish', 'user');
    const cwd = workdir(version);
    const checks: string[] = [];
    const result = await releaseActionBeforeWork({
      collection: C, sessionId: 'sess', toolName: 'Bash',
      args: { command: 'gh pr create --repo awesome-dsh-plugin/awesome-dsh-plugin --title x --body y' }, cwd, run: runner(checks),
    });
    expect(result).toEqual({ action: 'allow' });
    expect(checks).toEqual(['listing']);
  });

  it('denies a public action when no release flow exists for its version', async () => {
    const result = await releaseActionBeforeWork({
      collection: C, sessionId: 'sess', toolName: 'Bash',
      args: { command: 'git tag v9.99.99' }, cwd: workdir('9.99.99'), run: runner([]),
    });
    expect(result).toMatchObject({ action: 'deny' });
    if (result.action === 'deny') expect(result.reason).toContain('requires a release flow');
  });

  it('keeps the prepared project-yapa rules block and release step template in sync', () => {
    const rulesText = readFileSync(fileURLToPath(new URL('../../../../scripts/project-yapa-rules.json', import.meta.url)), 'utf8');
    const { rules } = parseProjectRules(`\`\`\`yapa-rules\n${rulesText}\n\`\`\`\n`);
    expect(rules.map(rule => rule.id)).toEqual([
      'feature-pr-leaves-release-files', 'release-version-files', 'release-changelog', 'release-bundles',
      'release-version-consistency', 'build-and-test', 'build-all', 'feature-pr-release-note',
      'release-assets-check', 'release-preflight', 'release-listing-preflight',
    ]);
    expect(rules.filter(rule => rule.kind === 'command')).toEqual([
      expect.objectContaining({ id: 'release-version-consistency', args: ['scripts/check-release-versions.mjs'], timeoutMs: 60000 }),
      expect.objectContaining({ id: 'build-and-test', args: ['test'], timeoutMs: 600000 }),
      expect.objectContaining({ id: 'build-all', args: ['run', 'build:all'], timeoutMs: 300000 }),
      expect.objectContaining({ id: 'release-assets-check', args: ['scripts/release-check.mjs', 'assets'], timeoutMs: 600000 }),
      expect.objectContaining({ id: 'release-preflight', args: ['scripts/release-check.mjs', 'preflight'], timeoutMs: 120000 }),
      expect.objectContaining({ id: 'release-listing-preflight', args: ['scripts/release-check.mjs', 'listing'], timeoutMs: 120000 }),
    ]);
    const template = JSON.parse(readFileSync(
      fileURLToPath(new URL('../../../../scripts/project-yapa-release-steps.json', import.meta.url)),
      'utf8',
    ));
    expect(template.steps).toEqual(RELEASE_STEPS);
  });
});
