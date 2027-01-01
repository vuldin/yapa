import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { isSpecExemptTask } from '../specs/admission.js';
import { createLocalStore, resetStore, setStore } from '../store/index.js';
import { createTask } from './create.js';
import { closeTask, completeTask, getTask, updateTask } from './update.js';
import { addDependency } from './dependencies.js';
import { listTasks } from './list.js';
import {
  ensureRestartVerificationTask,
  RESTART_MERGE_PREFIX,
  RESTART_TASK_PREFIX,
  RESTART_VERIFY_TAG,
  verifyRestartVerificationTasks,
} from './restart.js';
import { restartVerificationMarker } from './restart-contract.js';
import { parentChildren } from './parent.js';

const C = 'project-restart-tests';
const SHA = 'a'.repeat(40);
const DOR = { status: 'pending' as const, value: 'v', acceptance: 'a', size_hint: 'small' };

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-restart-'));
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

async function markMerged(taskId: string, mergeCommit = SHA): Promise<void> {
  await updateTask(taskId, {
    integration: { status: 'merged', branch: 'branch', mergeCommit },
  }, { actor: 'agent' });
}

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

function writeDevProfile(profilesRoot: string, packageDir: string, name = 'desktop'): void {
  const profileDir = join(profilesRoot, name);
  mkdirSync(profileDir, { recursive: true });
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
    dependencies: { '@vuldin/yapa': `link:${packageDir}` },
  }) + '\n');
}

describe('host restart verification', () => {
  it('creates one needs-human restart child under the merged task parent', async () => {
    const parentId = await createTask('Program parent', {
      status: 'pending', program: true, value: 'v', acceptance: 'a', size_hint: 'small',
    }, C);
    const taskId = await createTask('Merged change', DOR, C);
    await addDependency(parentId, taskId);
    expect((await getTask(taskId))?.metadata.blocks).toContain(parentId);

    const first = await ensureRestartVerificationTask({ taskId, mergeCommit: SHA, now: 1_800_000_000 });
    expect(first.created).toBe(true);
    expect(first.parentIds).toEqual([parentId]);
    const child = await getTask(first.childId);
    expect(child?.metadata.tags).toEqual(expect.arrayContaining([
      'needs-human', RESTART_VERIFY_TAG, `${RESTART_MERGE_PREFIX}${SHA}`, `${RESTART_TASK_PREFIX}${taskId}`,
    ]));
    expect(child?.metadata.restart_verification).toMatchObject({
      target_task_id: taskId,
      merge_commit: SHA,
    });
    expect(child?.metadata.required_steps).toEqual([
      expect.objectContaining({ id: 'verification', status: 'pending' }),
    ]);
    const children = await parentChildren((await getTask(parentId))!);
    expect(children.map(item => item.id).sort()).toEqual([first.childId, taskId].sort());

    const second = await ensureRestartVerificationTask({ taskId, mergeCommit: SHA, now: 1_800_000_001 });
    expect(second).toMatchObject({ childId: first.childId, created: false });
    expect((await parentChildren((await getTask(parentId))!)).filter(item => item.id === first.childId)).toHaveLength(1);
  });

  it('serializes concurrent gate creation for the same merge', async () => {
    const taskId = await createTask('Concurrent merge', DOR, C);
    await markMerged(taskId);
    const [a, b] = await Promise.all([
      ensureRestartVerificationTask({ taskId, mergeCommit: SHA, now: 1_800_000_000 }),
      ensureRestartVerificationTask({ taskId, mergeCommit: SHA, now: 1_800_000_001 }),
    ]);
    expect(a.childId).toBe(b.childId);
    expect([a.created, b.created].filter(Boolean)).toHaveLength(1);
    expect(a.parentIds).toEqual(b.parentIds);
    expect(a.parentIds).toHaveLength(1);
    const tasks = await listTasks({ collection: C, includeComplete: true });
    expect(tasks.filter(item => restartVerificationMarker(item.metadata)?.target_task_id === taskId)).toHaveLength(1);
  });

  it('creates a delivery parent for a merged task that has no parent', async () => {
    const taskId = await createTask('Standalone merged change', DOR, C);
    const result = await ensureRestartVerificationTask({ taskId, mergeCommit: SHA, now: 1_800_000_000 });
    expect(result.parentIds).toHaveLength(1);
    const parent = await getTask(result.parentIds[0]);
    expect(parent?.metadata.program).toBe(true);
    const children = await parentChildren(parent!);
    expect(children.map(item => item.id).sort()).toEqual([result.childId, taskId].sort());
  });

  it('keeps the parent open until the restart child closes, then closes both', async () => {
    const taskId = await createTask('Merged code change', DOR, C);
    await markMerged(taskId);
    const restart = await ensureRestartVerificationTask({ taskId, mergeCommit: SHA, now: 1_800_000_000 });
    await updateTask(taskId, { status: 'verifying', evidence: 'merged' }, { actor: 'agent' });
    await completeTask(taskId, undefined, { actor: 'agent' });
    const parentBefore = await getTask(restart.parentIds[0]);
    expect(parentBefore?.metadata.status).not.toBe('complete');
    await expect(completeTask(restart.childId, undefined, { actor: 'agent' }, {}, { evidence: 'manual completion' }))
      .rejects.toThrow(/host startup verification/i);
    await expect(closeTask(restart.childId, { resolution: 'cancelled', reason: 'cancelled after completion' }, { actor: 'agent' }))
      .rejects.toThrow(/host startup verification/i);
    expect((await getTask(restart.parentIds[0]))?.metadata.status).not.toBe('complete');

    const releaseDir = join(root, 'release');
    const loadedBuild = join(releaseDir, 'packages', 'dsh', 'dist', 'index.js');
    mkdirSync(join(releaseDir, 'packages', 'dsh', 'dist'), { recursive: true });
    writeFileSync(loadedBuild, 'built\n');
    const stateFile = join(root, 'dsh-install-state.json');
    writeFileSync(stateFile, JSON.stringify({ installedCommit: SHA, releaseDir, repoRoot: root }));
    const verified = await verifyRestartVerificationTasks({ loadedBuildPath: loadedBuild, stateFile, now: 1_800_000_000 });
    expect(verified).toMatchObject({ status: 'verified', closed: [restart.childId], open: [] });
    const child = await getTask(restart.childId);
    expect(child?.metadata.status).toBe('complete');
    expect(String(child?.metadata.evidence)).toContain('merge commit');
    expect(child?.metadata.restart_verification).toMatchObject({
      target_task_id: taskId,
      merge_commit: SHA,
      verified_at: 1_800_000_000,
      verified_by: 'yapa-host-startup',
    });
    const parentAfter = await getTask(restart.parentIds[0]);
    expect(parentAfter?.metadata.status).toBe('complete');

    const afterVerification = await ensureRestartVerificationTask({ taskId, mergeCommit: SHA, now: 1_800_000_001 });
    expect(afterVerification).toMatchObject({ childId: restart.childId, created: false });
    expect((await listTasks({ collection: C, tags: [RESTART_VERIFY_TAG], includeComplete: true }))
      .filter(item => item.id === restart.childId)).toHaveLength(1);
  });

  it('leaves the restart child open when the loaded build is outside the installed release', async () => {
    const taskId = await createTask('Merged code change', DOR, C);
    const restart = await ensureRestartVerificationTask({ taskId, mergeCommit: SHA, now: 1_800_000_000 });
    await markMerged(taskId);
    const releaseDir = join(root, 'release');
    const loadedBuild = join(root, 'dev', 'index.js');
    mkdirSync(releaseDir, { recursive: true });
    mkdirSync(join(root, 'dev'), { recursive: true });
    writeFileSync(loadedBuild, 'dev\n');
    const stateFile = join(root, 'dsh-install-state.json');
    writeFileSync(stateFile, JSON.stringify({ installedCommit: SHA, releaseDir, repoRoot: root }));
    const result = await verifyRestartVerificationTasks({ loadedBuildPath: loadedBuild, stateFile });
    expect(result).toMatchObject({ status: 'loaded-build-mismatch', closed: [], open: [restart.childId] });
    expect(result.reason).toMatch(/local-dsh-install\.mjs/);
    expect((await getTask(restart.childId))?.metadata.status).not.toBe('complete');
  });

  it('closes a restart child when a dev-linked checkout HEAD contains the merge', async () => {
    const repo = join(root, 'devrepo');
    initGitRepo(repo);
    commitText(repo, 'base\n', 'base');
    const merge = commitText(repo, 'merge\n', 'merge');
    const head = commitText(repo, 'after\n', 'after');
    const packageDir = writeDevPackage(repo);
    const profilesRoot = join(root, 'profiles');
    writeDevProfile(profilesRoot, packageDir);
    const taskId = await createTask('Dev-linked merged change', DOR, C);
    await markMerged(taskId, merge);
    const restart = await ensureRestartVerificationTask({ taskId, mergeCommit: merge, now: 1_800_000_000 });
    await updateTask(taskId, { status: 'verifying', evidence: 'merged' }, { actor: 'agent' });
    await completeTask(taskId, undefined, { actor: 'agent' });
    const releaseDir = join(root, 'release');
    mkdirSync(releaseDir, { recursive: true });
    const stateFile = join(root, 'dsh-install-state.json');
    writeFileSync(stateFile, JSON.stringify({ installedCommit: 'c'.repeat(40), releaseDir, repoRoot: repo }));

    const result = await verifyRestartVerificationTasks({
      loadedBuildPath: join(packageDir, 'dist', 'index.js'),
      stateFile,
      dshProfilesRoot: profilesRoot,
      now: 1_800_000_100,
    });
    expect(result).toMatchObject({
      status: 'verified',
      comparison: 'dev-checkout',
      devProfile: 'desktop',
      devCheckout: realpathSync(repo),
      devCommit: head,
      closed: [restart.childId],
      open: [],
    });
    const child = await getTask(restart.childId);
    expect(child?.metadata.status).toBe('complete');
    const evidence = String(child?.metadata.evidence);
    expect(evidence).toContain(realpathSync(repo));
    expect(evidence).toContain(head);
    expect(evidence).toContain(merge);
    expect((await getTask(restart.parentIds[0]))?.metadata.status).toBe('complete');
  });

  it('uses a linked development checkout when the install state is missing', async () => {
    const repo = join(root, 'devrepo');
    initGitRepo(repo);
    commitText(repo, 'base\n', 'base');
    const merge = commitText(repo, 'merge\n', 'merge');
    const head = commitText(repo, 'after\n', 'after');
    const packageDir = writeDevPackage(repo);
    const profilesRoot = join(root, 'profiles');
    writeDevProfile(profilesRoot, packageDir);
    const taskId = await createTask('Dev-linked change without install state', DOR, C);
    await markMerged(taskId, merge);
    const restart = await ensureRestartVerificationTask({ taskId, mergeCommit: merge, now: 1_800_000_000 });

    const result = await verifyRestartVerificationTasks({
      loadedBuildPath: join(packageDir, 'dist', 'index.js'),
      stateFile: join(root, 'missing-dsh-install-state.json'),
      dshProfilesRoot: profilesRoot,
    });
    expect(result).toMatchObject({
      status: 'verified',
      comparison: 'dev-checkout',
      devProfile: 'desktop',
      devCheckout: realpathSync(repo),
      devCommit: head,
      closed: [restart.childId],
      open: [],
    });
    expect((await getTask(restart.childId))?.metadata.status).toBe('complete');
  });

  it('leaves a restart child open when a dev-linked checkout HEAD does not contain the merge', async () => {
    const repo = join(root, 'devrepo');
    initGitRepo(repo);
    commitText(repo, 'base\n', 'base');
    gitIn(repo, ['checkout', '-q', '-b', 'feature']);
    const merge = commitText(repo, 'feature\n', 'feature merge');
    gitIn(repo, ['checkout', '-q', 'main']);
    const head = commitText(repo, 'main\n', 'main after');
    const packageDir = writeDevPackage(repo);
    const profilesRoot = join(root, 'profiles');
    writeDevProfile(profilesRoot, packageDir);
    const taskId = await createTask('Dev-linked unmerged feature', DOR, C);
    await markMerged(taskId, merge);
    const restart = await ensureRestartVerificationTask({ taskId, mergeCommit: merge, now: 1_800_000_000 });
    const releaseDir = join(root, 'release');
    mkdirSync(releaseDir, { recursive: true });
    const stateFile = join(root, 'dsh-install-state.json');
    writeFileSync(stateFile, JSON.stringify({ installedCommit: 'c'.repeat(40), releaseDir, repoRoot: repo }));

    const result = await verifyRestartVerificationTasks({
      loadedBuildPath: join(packageDir, 'dist', 'index.js'),
      stateFile,
      dshProfilesRoot: profilesRoot,
    });
    expect(result).toMatchObject({
      status: 'unverified',
      comparison: 'dev-checkout',
      devProfile: 'desktop',
      devCheckout: realpathSync(repo),
      devCommit: head,
      closed: [],
      open: [restart.childId],
    });
    expect(result.errors?.[0]?.reason).toContain(realpathSync(repo));
    expect(result.errors?.[0]?.reason).toContain(head);
    expect(result.errors?.[0]?.reason).toContain(merge);
    expect((await getTask(restart.childId))?.metadata.status).not.toBe('complete');
  });

  it('leaves the restart child open when the installed commit does not contain the merge', async () => {
    const taskId = await createTask('Merged code change', DOR, C);
    const restart = await ensureRestartVerificationTask({ taskId, mergeCommit: SHA, now: 1_800_000_000 });
    await markMerged(taskId);
    const releaseDir = join(root, 'release');
    const loadedBuild = join(releaseDir, 'packages', 'dsh', 'dist', 'index.js');
    mkdirSync(join(releaseDir, 'packages', 'dsh', 'dist'), { recursive: true });
    writeFileSync(loadedBuild, 'built\n');
    const stateFile = join(root, 'dsh-install-state.json');
    writeFileSync(stateFile, JSON.stringify({ installedCommit: 'b'.repeat(40), releaseDir, repoRoot: root }));
    const result = await verifyRestartVerificationTasks({
      loadedBuildPath: loadedBuild,
      stateFile,
      contains: () => false,
    });
    expect(result).toMatchObject({ status: 'unverified', closed: [], open: [restart.childId] });
    expect(result.errors?.[0]?.reason).toMatch(/local-dsh-install\.mjs/);
    expect((await getTask(restart.childId))?.metadata.status).not.toBe('complete');
  });

  it('reports the open restart tasks and state path when the install state is missing', async () => {
    const taskId = await createTask('Merged code change', DOR, C);
    const restart = await ensureRestartVerificationTask({ taskId, mergeCommit: SHA, now: 1_800_000_000 });
    const stateFile = join(root, 'missing-state.json');
    const result = await verifyRestartVerificationTasks({
      loadedBuildPath: join(root, 'loaded.js'),
      stateFile,
    });
    expect(result).toMatchObject({ status: 'no-install-state', open: [restart.childId], closed: [] });
    expect(result.reason).toContain(stateFile);
    expect(result.reason).toMatch(/local-dsh-install\.mjs/);
  });

  it('creates the restart child before completing a merged task that lacks one', async () => {
    const taskId = await createTask('Merged task completed without child', DOR, C);
    await markMerged(taskId);
    await updateTask(taskId, { status: 'verifying', evidence: 'merged' }, { actor: 'agent' });
    await completeTask(taskId, undefined, { actor: 'agent' });
    const children = await listTasks({ collection: C, tags: [RESTART_VERIFY_TAG] });
    expect(children).toHaveLength(1);
    expect((await getTask(taskId))?.metadata.status).toBe('complete');
    expect(children[0].metadata.status).not.toBe('complete');
  });

  it('keeps the parent open when an unverified gate is closed outside the normal close path', async () => {
    const taskId = await createTask('Merged code change', DOR, C);
    await markMerged(taskId);
    const restart = await ensureRestartVerificationTask({ taskId, mergeCommit: SHA, now: 1_800_000_000 });
    await updateTask(taskId, { status: 'verifying', evidence: 'merged' }, { actor: 'agent' });
    await completeTask(taskId, undefined, { actor: 'agent' });
    const parent = restart.parentIds[0];
    expect((await getTask(parent))?.metadata.status).not.toBe('complete');

    await updateTask(restart.childId, { status: 'complete' }, { actor: 'agent', specChangeNonDoneClose: true }, {
      beforeWrite: async () => ({
        resolution: 'cancelled',
        completed_at: null,
        close_reason: 'simulated out-of-band close',
        closed_at: Math.floor(Date.now() / 1000),
        closed_by_actor: 'agent',
      }),
    });
    expect((await getTask(restart.childId))?.metadata.resolution).toBe('cancelled');
    expect((await getTask(parent))?.metadata.status).not.toBe('complete');
  });

  it('trusts only the structural marker, not a user-written restart tag', () => {
    expect(isSpecExemptTask({ tags: [RESTART_VERIFY_TAG] })).toBe(false);
    expect(isSpecExemptTask({
      tags: [RESTART_VERIFY_TAG],
      restart_verification: { target_task_id: 'task-1', merge_commit: SHA },
    })).toBe(true);
  });

  it('does not close a restart gate whose target is not recorded as merged', async () => {
    const taskId = await createTask('Unmerged target', DOR, C);
    const restart = await ensureRestartVerificationTask({ taskId, mergeCommit: SHA, now: 1_800_000_000 });
    const releaseDir = join(root, 'release');
    const loadedBuild = join(releaseDir, 'packages', 'dsh', 'dist', 'index.js');
    mkdirSync(join(releaseDir, 'packages', 'dsh', 'dist'), { recursive: true });
    writeFileSync(loadedBuild, 'built\n');
    const stateFile = join(root, 'dsh-install-state.json');
    writeFileSync(stateFile, JSON.stringify({ installedCommit: SHA, releaseDir, repoRoot: root }));
    const result = await verifyRestartVerificationTasks({ loadedBuildPath: loadedBuild, stateFile });
    expect(result).toMatchObject({ status: 'unverified', closed: [], open: [restart.childId] });
    expect(result.errors?.[0]?.reason).toMatch(/not recorded as merged/);
    expect((await getTask(restart.childId))?.metadata.status).not.toBe('complete');
  });

  it('checks merge ancestry with git for installed commits after the merge', async () => {
    const git = (args: string[]) => execFileSync('git', args, { cwd: join(root, 'gitrepo'), encoding: 'utf8' }).trim();
    const repoRoot = join(root, 'gitrepo');
    mkdirSync(repoRoot, { recursive: true });
    git(['init', '-q', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);
    writeFileSync(join(repoRoot, 'file.txt'), 'base\n');
    git(['add', 'file.txt']);
    git(['commit', '-q', '-m', 'base']);
    const base = git(['rev-parse', 'HEAD']);
    writeFileSync(join(repoRoot, 'file.txt'), 'merge\n');
    git(['commit', '-q', '-am', 'merge']);
    const merge = git(['rev-parse', 'HEAD']);
    writeFileSync(join(repoRoot, 'file.txt'), 'after\n');
    git(['commit', '-q', '-am', 'after']);
    const installed = git(['rev-parse', 'HEAD']);
    git(['checkout', '-q', '-b', 'side', base]);
    writeFileSync(join(repoRoot, 'file.txt'), 'side\n');
    git(['commit', '-q', '-am', 'side']);
    const other = git(['rev-parse', 'HEAD']);
    git(['checkout', '-q', 'main']);

    const installedTask = await createTask('Installed merge', DOR, C);
    const otherTask = await createTask('Uninstalled merge', DOR, C);
    await markMerged(installedTask, merge);
    await markMerged(otherTask, other);
    const inInstalled = await ensureRestartVerificationTask({ taskId: installedTask, mergeCommit: merge, now: 1_800_000_000 });
    const notInstalled = await ensureRestartVerificationTask({ taskId: otherTask, mergeCommit: other, now: 1_800_000_001 });
    const releaseDir = join(root, 'release');
    const loadedBuild = join(releaseDir, 'packages', 'dsh', 'dist', 'index.js');
    mkdirSync(join(releaseDir, 'packages', 'dsh', 'dist'), { recursive: true });
    writeFileSync(loadedBuild, 'built\n');
    const stateFile = join(root, 'dsh-install-state.json');
    writeFileSync(stateFile, JSON.stringify({ installedCommit: installed, releaseDir, repoRoot }));
    const advancedTask = await createTask('Re-integrated target', DOR, C);
    await markMerged(advancedTask, merge);
    const firstGate = await ensureRestartVerificationTask({ taskId: advancedTask, mergeCommit: merge, now: 1_800_000_002 });
    await markMerged(advancedTask, installed);
    const secondGate = await ensureRestartVerificationTask({ taskId: advancedTask, mergeCommit: installed, now: 1_800_000_003 });
    const result = await verifyRestartVerificationTasks({ loadedBuildPath: loadedBuild, stateFile });
    expect(result.closed.sort()).toEqual([inInstalled.childId, firstGate.childId, secondGate.childId].sort());
    expect(result.open).toEqual([notInstalled.childId]);
    expect((await getTask(inInstalled.childId))?.metadata.status).toBe('complete');
    expect((await getTask(notInstalled.childId))?.metadata.status).not.toBe('complete');
    expect((await getTask(firstGate.childId))?.metadata.status).toBe('complete');
    expect((await getTask(secondGate.childId))?.metadata.status).toBe('complete');
  });
});
