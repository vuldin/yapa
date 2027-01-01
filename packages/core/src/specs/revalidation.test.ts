import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import {
  beginSpecRevalidation, endSpecRevalidation, getSpecRevalidation, listSpecRevalidations,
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

  it('does not clear another batch and ignores corrupt state files when listing', () => {
    const collection = 'project-other-batch';
    childWrite(specRevalidationStatePath(collection), {
      state: 'revalidating', collection, batchId: 'vuldin-newer', completed: 1, total: 2,
    });
    childWrite(join(root, 'store.spec-revalidation', 'unrelated.json'), { not: 'a revalidation' });
    try {
      endSpecRevalidation(collection, 'vuldin-older');
      expect(getSpecRevalidation(collection)).toMatchObject({ batchId: 'vuldin-newer' });
      expect(listSpecRevalidations().map(entry => entry.collection)).toContain(collection);
    } finally {
      endSpecRevalidation(collection, 'vuldin-newer');
    }
  });
});
