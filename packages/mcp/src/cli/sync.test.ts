import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setConfig, createConfig, resetConfig, setStore, resetStore, createLocalStore, getStore } from '@yapa/core';
import { runSyncCli } from './sync.js';

let dir: string;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-sync-cli-'));
  setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_DEVICE_ID: 'dev-A' }));
  setStore(createLocalStore(join(dir, 'store')));
  await getStore().addDocument('project-acme', 'mem-1', 'The acme cluster runs three brokers.', { type: 'memory', username: 'tester', is_synced: true });
  await getStore().addDocument('project-acme', 'mem-s', '# Conversation compaction summary\n\nx', { type: 'memory', username: 'tester', source: 'compaction', is_synced: true });
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  resetStore();
  resetConfig();
});

describe('yapa sync repush', () => {
  it('prints per-collection counts on a dry run, refuses with an unharvested summary, and checks its arguments', async () => {
    let r = await runSyncCli('repush', ['--dry-run']);
    expect(r.exit).toBe(0);
    expect(r.text).toContain('- project-acme: 1 of yours, 1 raw summary chunk(s) left out, 1 summary not harvested yet');
    expect(r.text).toMatch(/refused until 1 session summary is harvested/);
    r = await runSyncCli('repush', []);
    expect(r).toMatchObject({ exit: 3, json: { refused: true, code: 'summaries_not_harvested' } });
    r = await runSyncCli('repush', ['--allow-unharvested']);
    expect(r.exit).toBe(1);
    expect(r.text).toMatch(/sync is not configured/);
    expect((await runSyncCli('status', [])).exit).toBe(2);
    expect((await runSyncCli('repush', ['--bogus'])).exit).toBe(2);
  });
});
