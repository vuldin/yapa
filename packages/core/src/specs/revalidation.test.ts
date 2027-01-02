import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { claimBeforeWork } from '../tasks/claim-gate.js';
import {
  beginSpecRevalidation, beginSpecRevalidationLease, clearStaleSpecRevalidation, endSpecRevalidation, getSpecRevalidation,
  listSpecRevalidations, SPEC_REVALIDATION_UNREADABLE_BATCH,
  recordSpecRevalidationProgress, specRevalidationStatePath,
} from './revalidation.js';

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-revalidation-state-'));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_SYNC_ENABLED: 'false',
    YAPA_LOCAL_STORE_PATH: join(root, 'store'),
    YAPA_LOCAL_COORD_DIR: join(root, 'coord'),
    YAPA_LEASE_STATE_DIR: join(root, 'leases'),
  }));
});
afterAll(() => {
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

/** Read a state file from a separate OS process, as a hook or MCP process does. */
function childRead(path: string): string {
  return execFileSync(process.execPath, ['-e',
    'process.stdout.write(require("node:fs").readFileSync(process.env.STATE_PATH, "utf8"))',
  ], { env: { ...process.env, STATE_PATH: path }, encoding: 'utf8', timeout: 10_000 });
}

/** Write a state file from a separate OS process, as the DSH host does. */
function childWrite(path: string, state: unknown): void {
  execFileSync(process.execPath, ['-e',
    'const fs = require("node:fs"); const path = require("node:path");'
    + 'fs.mkdirSync(path.dirname(process.env.STATE_PATH), { recursive: true });'
    + 'fs.writeFileSync(process.env.STATE_PATH, process.env.STATE_JSON)',
  ], { env: { ...process.env, STATE_PATH: path, STATE_JSON: JSON.stringify(state) }, timeout: 10_000 });
}

describe('shared spec revalidation state', () => {
  it('writes a hold and progress another process can read, and clears the file on completion', () => {
    const collection = 'project-cross-process';
    const statePath = specRevalidationStatePath(collection);
    beginSpecRevalidation({ collection, batchId: 'vuldin-1653' });
    try {
      expect(JSON.parse(childRead(statePath))).toMatchObject({
        state: 'revalidating', collection, batchId: 'vuldin-1653', completed: 0, total: 0,
      });
      recordSpecRevalidationProgress(collection, 'vuldin-1653', { completed: 2, total: 5 });
      expect(JSON.parse(childRead(statePath))).toMatchObject({
        state: 'revalidating', collection, batchId: 'vuldin-1653', completed: 2, total: 5,
      });
    } finally {
      endSpecRevalidation(collection, 'vuldin-1653');
    }
    expect(existsSync(statePath)).toBe(false);
    expect(getSpecRevalidation(collection)).toBeUndefined();
  });

  it('reads a hold written by another process, without any local begin', () => {
    const collection = 'project-external-writer';
    const state = {
      state: 'revalidating', collection, batchId: 'vuldin-test-external', completed: 2, total: 4,
    };
    childWrite(specRevalidationStatePath(collection), state);
    try {
      expect(getSpecRevalidation(collection)).toEqual(state);
      expect(listSpecRevalidations()).toEqual([state]);
      expect(getSpecRevalidation('project-not-held')).toBeUndefined();
    } finally {
      endSpecRevalidation(collection, 'vuldin-test-external');
    }
    expect(getSpecRevalidation(collection)).toBeUndefined();
  });

  it('does not clear another batch and ignores non-state files when listing', () => {
    const collection = 'project-other-batch';
    childWrite(specRevalidationStatePath(collection), {
      state: 'revalidating', collection, batchId: 'vuldin-newer', completed: 1, total: 2,
    });
    childWrite(join(root, 'store.spec-revalidation', 'unrelated.json'), { not: 'a revalidation' });
    try {
      endSpecRevalidation(collection, 'vuldin-older');
      expect(getSpecRevalidation(collection)).toMatchObject({ batchId: 'vuldin-newer' });
      expect(listSpecRevalidations().map(entry => entry.collection)).toEqual([collection]);
      expect(listSpecRevalidations().some(entry => entry.batchId === SPEC_REVALIDATION_UNREADABLE_BATCH)).toBe(false);
    } finally {
      endSpecRevalidation(collection, 'vuldin-newer');
    }
  });

  it('fails closed when a hold state file is unreadable and lets a new sweep replace it', async () => {
    const collection = 'project-corrupt-hold';
    const file = specRevalidationStatePath(collection);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '{not a revalidation state');
    try {
      expect(getSpecRevalidation(collection)).toMatchObject({
        collection, batchId: SPEC_REVALIDATION_UNREADABLE_BATCH, completed: 0, total: 0,
      });
      expect(listSpecRevalidations().some(entry => entry.batchId === SPEC_REVALIDATION_UNREADABLE_BATCH)).toBe(true);
      expect(await claimBeforeWork({ collection, sessionId: 'session', candidateIds: [] })).toMatchObject({
        action: 'deny', reason: expect.stringContaining('unreadable'),
      });
      expect(clearStaleSpecRevalidation(collection, 'any-batch')).toBe(false);
      endSpecRevalidation(collection, 'any-batch');
      expect(existsSync(file)).toBe(true);

      const lease = beginSpecRevalidationLease({ collection, batchId: 'vuldin-recovered' });
      expect(getSpecRevalidation(collection)).toMatchObject({ batchId: 'vuldin-recovered' });
      endSpecRevalidation(collection, 'vuldin-recovered', lease.token);
      expect(existsSync(file)).toBe(false);
    } finally {
      rmSync(file, { force: true });
    }
  });

  it('fails closed when the hold state directory cannot be read', async () => {
    const collection = 'project-unreadable-dir';
    const stateDir = dirname(specRevalidationStatePath(collection));
    const backup = `${stateDir}.bak`;
    mkdirSync(stateDir, { recursive: true });
    rmSync(backup, { recursive: true, force: true });
    renameSync(stateDir, backup);
    try {
      writeFileSync(stateDir, 'not a directory');
      expect(listSpecRevalidations()).toEqual([
        expect.objectContaining({ batchId: SPEC_REVALIDATION_UNREADABLE_BATCH }),
      ]);
      expect(await claimBeforeWork({ collection, sessionId: 'session', candidateIds: [] })).toMatchObject({
        action: 'deny', reason: expect.stringContaining('unreadable'),
      });
    } finally {
      rmSync(stateDir, { force: true });
      renameSync(backup, stateDir);
    }
  });

  it('preserves progress on resume and ignores a previous owner token', () => {
    const collection = 'project-resume-lease';
    const first = beginSpecRevalidationLease({ collection, batchId: 'vuldin-resume-batch' });
    const startedAt = JSON.parse(readFileSync(specRevalidationStatePath(collection), 'utf8')).startedAt;
    recordSpecRevalidationProgress(collection, 'vuldin-resume-batch', { completed: 2, total: 5 }, first.token);
    const second = beginSpecRevalidationLease({ collection, batchId: 'vuldin-resume-batch' });
    expect(second.state).toMatchObject({ completed: 2, total: 5 });
    expect(JSON.parse(readFileSync(specRevalidationStatePath(collection), 'utf8')).startedAt).toBe(startedAt);
    // The old sweep cannot lower progress or clear the resumed hold.
    recordSpecRevalidationProgress(collection, 'vuldin-resume-batch', { completed: 0, total: 5 }, first.token);
    expect(getSpecRevalidation(collection)).toMatchObject({ completed: 2, total: 5 });
    endSpecRevalidation(collection, 'vuldin-resume-batch', first.token);
    expect(getSpecRevalidation(collection)).toMatchObject({ completed: 2, total: 5 });
    // Progress is monotonic for the current owner too.
    recordSpecRevalidationProgress(collection, 'vuldin-resume-batch', { completed: 1, total: 5 }, second.token);
    expect(getSpecRevalidation(collection)).toMatchObject({ completed: 2, total: 5 });
    recordSpecRevalidationProgress(collection, 'vuldin-resume-batch', { completed: 4, total: 5 }, second.token);
    expect(getSpecRevalidation(collection)).toMatchObject({ completed: 4, total: 5 });
    endSpecRevalidation(collection, 'vuldin-resume-batch', second.token);
    expect(getSpecRevalidation(collection)).toBeUndefined();
  });

  it('resets completed progress when a resumed sweep has a different total', () => {
    const collection = 'project-progress-reset';
    const first = beginSpecRevalidationLease({ collection, batchId: 'vuldin-progress-batch' });
    recordSpecRevalidationProgress(collection, 'vuldin-progress-batch', { completed: 8, total: 10 }, first.token);
    const second = beginSpecRevalidationLease({ collection, batchId: 'vuldin-progress-batch' });
    expect(second.state).toMatchObject({ completed: 8, total: 10 });
    recordSpecRevalidationProgress(collection, 'vuldin-progress-batch', { completed: 0, total: 6 }, second.token);
    expect(getSpecRevalidation(collection)).toMatchObject({ completed: 0, total: 6 });
    endSpecRevalidation(collection, 'vuldin-progress-batch', second.token);
  });

  it('keeps a hold owned by a live process instead of clearing it as stale', () => {
    const collection = 'project-live-hold';
    beginSpecRevalidation({ collection, batchId: 'vuldin-live-batch' });
    try {
      expect(clearStaleSpecRevalidation(collection, 'vuldin-live-batch')).toBe(false);
      expect(getSpecRevalidation(collection)).toMatchObject({ batchId: 'vuldin-live-batch' });
    } finally {
      endSpecRevalidation(collection, 'vuldin-live-batch');
    }
  });

  it('lets a new batch take the collection without the old owner clearing it', () => {
    const collection = 'project-overlapping-lease';
    const old = beginSpecRevalidationLease({ collection, batchId: 'vuldin-old-batch' });
    const current = beginSpecRevalidationLease({ collection, batchId: 'vuldin-new-batch' });
    endSpecRevalidation(collection, 'vuldin-old-batch', old.token);
    expect(getSpecRevalidation(collection)).toMatchObject({ batchId: 'vuldin-new-batch' });
    endSpecRevalidation(collection, 'vuldin-new-batch', current.token);
    expect(getSpecRevalidation(collection)).toBeUndefined();
  });
});
