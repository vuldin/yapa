import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createConfig, createLocalStore, createTask, ensureRestartVerificationTask,
  getTask, resetConfig, resetStore, setConfig, setStore, updateTask,
} from '@yapa/core';
import { defaultInstallStateFile, verifyHostBuildOnStartup } from './host-verification.js';

const C = 'project-host-verification-tests';
const SHA = 'a'.repeat(40);
const DOR = { status: 'pending' as const, value: 'v', acceptance: 'a', size_hint: 'small' };

let root: string;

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
    const result = await verifyHostBuildOnStartup({ loadedBuildPath: loaded, stateFile });
    expect(result).toMatchObject({ status: 'loaded-build-mismatch', open: [restart.childId] });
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
    const result = await verifyHostBuildOnStartup({ loadedBuildPath: loaded, stateFile });
    expect(result).toMatchObject({ status: 'verified', closed: [restart.childId] });
    expect((await getTask(restart.childId))?.metadata.status).toBe('complete');
  });
});
