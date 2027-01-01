import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  completeTask, createConfig, createLocalStore, createTask, ensureRestartVerificationTask,
  getTask, resetConfig, resetStore, setConfig, setStore, updateTask,
} from '@yapa/core';
import { defaultDshProfilesRoot, defaultInstallStateFile, verifyHostBuildOnStartup } from './host-verification.js';

const C = 'project-host-verification-tests';
const SHA = 'a'.repeat(40);
const DOR = { status: 'pending' as const, value: 'v', acceptance: 'a', size_hint: 'small' };

let root: string;

function gitIn(repo: string, args: string[]): string {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
}

function initGitRepo(repo: string): void {
  mkdirSync(repo, { recursive: true });
  gitIn(repo, ['init', '-q', '-b', 'main']);
  gitIn(repo, ['config', 'user.email', 'test@example.com']);
  gitIn(repo, ['config', 'user.name', 'Test']);
}

function commitText(repo: string, text: string, message: string): string {
  writeFileSync(join(repo, 'file.txt'), text);
  gitIn(repo, ['add', 'file.txt']);
  gitIn(repo, ['commit', '-q', '-m', message]);
  return gitIn(repo, ['rev-parse', 'HEAD']);
}

function writeDevPackage(repo: string): string {
  const packageDir = join(repo, 'packages', 'dsh');
  mkdirSync(join(packageDir, 'dist'), { recursive: true });
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ name: '@vuldin/yapa' }) + '\n');
  writeFileSync(join(packageDir, 'dist', 'index.js'), 'loaded\n');
  return packageDir;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-dsh-host-verification-'));
  setStore(createLocalStore(join(root, 'store')));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_LOCAL_STORE_PATH: join(root, 'store'),
    YAPA_TASK_VERIFICATION_STRICT: 'false',
  }));
});

afterEach(() => {
  resetStore();
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

describe('DSH host verification', () => {
  it('resolves YAPA_DSH_STATE_ROOT for the install state file', () => {
    expect(defaultInstallStateFile({ YAPA_DSH_STATE_ROOT: 'relative/state' })).toBe(join(process.cwd(), 'relative', 'state', 'dsh-install-state.json'));
  });

  it('resolves the DSH profiles root from DSH_HOME or HOME', () => {
    expect(defaultDshProfilesRoot({ DSH_HOME: join(root, 'dsh-home') })).toBe(join(root, 'dsh-home', 'profiles'));
    expect(defaultDshProfilesRoot({ HOME: join(root, 'home') })).toBe(join(root, 'home', '.dsh', 'profiles'));
  });

  it('does not close a restart task when the loaded build is outside the installed release', async () => {
    const taskId = await createTask('Merged change', DOR, C);
    await updateTask(taskId, { integration: { status: 'merged', branch: 'branch', mergeCommit: SHA } }, { actor: 'agent' });
    const restart = await ensureRestartVerificationTask({ taskId, mergeCommit: SHA });
    const releaseDir = join(root, 'release');
    const loaded = join(root, 'other', 'index.js');
    mkdirSync(releaseDir, { recursive: true });
    mkdirSync(join(root, 'other'), { recursive: true });
    writeFileSync(loaded, 'loaded\n');
    const stateFile = join(root, 'dsh-install-state.json');
    writeFileSync(stateFile, JSON.stringify({ installedCommit: SHA, releaseDir, repoRoot: root }));
    const result = await verifyHostBuildOnStartup({ loadedBuildPath: loaded, stateFile, dshProfilesRoot: join(root, 'profiles') });
    expect(result).toMatchObject({ status: 'loaded-build-mismatch', open: [restart.childId] });
    expect(result.reason).toMatch(/local-dsh-install\.mjs/);
    expect((await getTask(restart.childId))?.metadata.status).not.toBe('complete');
  });

  it('closes the restart task when the loaded build is inside the installed release', async () => {
    const taskId = await createTask('Merged change', DOR, C);
    await updateTask(taskId, { integration: { status: 'merged', branch: 'branch', mergeCommit: SHA } }, { actor: 'agent' });
    const restart = await ensureRestartVerificationTask({ taskId, mergeCommit: SHA });
    const releaseDir = join(root, 'release');
    const loaded = join(releaseDir, 'packages', 'dsh', 'dist', 'index.js');
    mkdirSync(join(releaseDir, 'packages', 'dsh', 'dist'), { recursive: true });
    writeFileSync(loaded, 'built\n');
    const stateFile = join(root, 'dsh-install-state.json');
    writeFileSync(stateFile, JSON.stringify({ installedCommit: SHA, releaseDir, repoRoot: root }));
    const result = await verifyHostBuildOnStartup({ loadedBuildPath: loaded, stateFile, dshProfilesRoot: join(root, 'profiles') });
    expect(result).toMatchObject({ status: 'verified', closed: [restart.childId] });
    expect((await getTask(restart.childId))?.metadata.status).toBe('complete');
  });

  it('closes a restart task for a dev-linked checkout whose HEAD contains the merge', async () => {
    const repo = join(root, 'devrepo');
    initGitRepo(repo);
    commitText(repo, 'base\n', 'base');
    const merge = commitText(repo, 'merge\n', 'merge');
    const head = commitText(repo, 'after\n', 'after');
    const packageDir = writeDevPackage(repo);
    const profilesRoot = join(root, 'profiles');
    const profileDir = join(profilesRoot, 'desktop');
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
      dependencies: { '@vuldin/yapa': `link:${packageDir}` },
    }) + '\n');
    const taskId = await createTask('Dev-linked merged change', DOR, C);
    await updateTask(taskId, { integration: { status: 'merged', branch: 'branch', mergeCommit: merge } }, { actor: 'agent' });
    const restart = await ensureRestartVerificationTask({ taskId, mergeCommit: merge });
    await updateTask(taskId, { status: 'verifying', evidence: 'merged' }, { actor: 'agent' });
    await completeTask(taskId, undefined, { actor: 'agent' });
    const releaseDir = join(root, 'release');
    mkdirSync(releaseDir, { recursive: true });
    const stateFile = join(root, 'dsh-install-state.json');
    writeFileSync(stateFile, JSON.stringify({ installedCommit: 'c'.repeat(40), releaseDir, repoRoot: repo }));
    const result = await verifyHostBuildOnStartup({
      loadedBuildPath: join(packageDir, 'dist', 'index.js'),
      stateFile,
      dshProfilesRoot: profilesRoot,
    });
    expect(result).toMatchObject({
      status: 'verified',
      comparison: 'dev-checkout',
      devProfile: 'desktop',
      devCommit: head,
      closed: [restart.childId],
      open: [],
    });
    expect((await getTask(restart.childId))?.metadata.status).toBe('complete');
    expect((await getTask(restart.parentIds[0]))?.metadata.status).toBe('complete');
  });

  it('passes the DSH profiles root through for a dev-linked checkout whose HEAD is unreadable', async () => {
    const taskId = await createTask('Dev-linked startup check', DOR, C);
    await updateTask(taskId, { integration: { status: 'merged', branch: 'branch', mergeCommit: SHA } }, { actor: 'agent' });
    const restart = await ensureRestartVerificationTask({ taskId, mergeCommit: SHA });
    const releaseDir = join(root, 'release');
    mkdirSync(releaseDir, { recursive: true });
    const packageDir = join(root, 'dev-checkout', 'packages', 'dsh');
    mkdirSync(join(packageDir, 'dist'), { recursive: true });
    writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ name: '@vuldin/yapa' }) + '\n');
    const loaded = join(packageDir, 'dist', 'index.js');
    writeFileSync(loaded, 'dev\n');
    const profilesRoot = join(root, 'profiles');
    const profileDir = join(profilesRoot, 'desktop');
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
      dependencies: { '@vuldin/yapa': `link:${packageDir}` },
    }) + '\n');
    const stateFile = join(root, 'dsh-install-state.json');
    writeFileSync(stateFile, JSON.stringify({ installedCommit: SHA, releaseDir, repoRoot: root }));
    const result = await verifyHostBuildOnStartup({ loadedBuildPath: loaded, stateFile, dshProfilesRoot: profilesRoot });
    expect(result).toMatchObject({
      status: 'unverified',
      comparison: 'dev-checkout',
      devProfile: 'desktop',
      open: [restart.childId],
    });
    expect(result.reason).toMatch(/HEAD commit could not be read/);
    expect((await getTask(restart.childId))?.metadata.status).not.toBe('complete');
  });
});
