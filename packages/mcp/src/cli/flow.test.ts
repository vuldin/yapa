import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createConfig, createLocalStore, recordImpact, resetConfig, resetStore,
  setConfig, setImpactContext, setStore,
} from '@yapa/core';
import { runFlow } from './flow.js';

let dir: string;
let storeDir: string;
const NOW = 1_800_000_000; // unix seconds

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-flow-cli-'));
  storeDir = join(dir, 'store');
  setConfig(createConfig({
    YAPA_IMPACT_ENABLED: 'true',
    YAPA_IMPACT_DIR: dir,
    YAPA_USERNAME: 'tester',
    YAPA_LOCAL_STORE_PATH: storeDir,
  }));
  setStore(createLocalStore(storeDir));
  setImpactContext({ host: 'cli', version: '9.9.9' });
});

afterEach(() => {
  setImpactContext(undefined);
  resetStore();
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

describe('runFlow', () => {
  it('reports from the ledger and current task store, with collection filtering', async () => {
    recordImpact({ kind: 'task.closed', collection: 'c1', resolution: 'done', source: 'agent', age_seconds: 600, cycle_seconds: 300 }, NOW - 90);
    recordImpact({ kind: 'task.closed', collection: 'c1', resolution: 'done', source: 'agent', age_seconds: 1200, cycle_seconds: 400 }, NOW - 60);
    recordImpact({ kind: 'task.reopened', collection: 'c1', source: 'agent' }, NOW - 30);
    recordImpact({ kind: 'task.closed', collection: 'c2', resolution: 'done', source: 'agent', age_seconds: 500 }, NOW - 40);

    const all = await runFlow([], NOW * 1000);
    expect(all.exit).toBe(0);
    expect((all.json as any).throughput.total).toBe(3);
    expect((all.json as any).rework.reopened).toBe(1);
    expect((all.json as any).window.days).toBe(30);
    expect(all.text).toContain('YAPA flow');
    expect(all.text).toContain('Throughput: 3 done');

    const scoped = await runFlow(['--collection', 'c1'], NOW * 1000);
    expect(scoped.exit).toBe(0);
    expect((scoped.json as any).throughput.total).toBe(2);
    expect((scoped.json as any).collection).toBe('c1');
    expect(scoped.text).toContain('Scope: collection c1');

    const md = await runFlow(['--md'], NOW * 1000);
    expect(md.exit).toBe(0);
    expect(md.text).toContain('# YAPA flow:');
    expect(md.text).toContain('## Rework');

    const json = await runFlow(['--json'], NOW * 1000);
    expect(json.exit).toBe(0);
    expect((json.json as any).throughput.total).toBe(3);
  });

  it('fails clearly on bad arguments', async () => {
    const bad = await runFlow(['--since', 'nonsense'], NOW * 1000);
    expect(bad.exit).toBe(2);
    expect((bad.json as any).ok).toBe(false);
    expect(bad.text).toContain('could not parse --since');
    const missing = await runFlow(['--collection'], NOW * 1000);
    expect(missing.exit).toBe(2);
    expect(missing.text).toContain('--collection needs a value');
    const unknown = await runFlow(['--wat'], NOW * 1000);
    expect(unknown.exit).toBe(2);
    expect(unknown.text).toContain('unknown argument: --wat');
    const backwards = await runFlow(['--since', '7d', '--until', '14d'], NOW * 1000);
    expect(backwards.exit).toBe(2);
    expect(backwards.text).toContain('--since is after --until');
    const blank = await runFlow(['--collection', '   '], NOW * 1000);
    expect(blank.exit).toBe(2);
    expect(blank.text).toContain('--collection needs a name');
  });
});
