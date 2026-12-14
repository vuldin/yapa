import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setConfig, resetConfig, createConfig } from '../config.js';
import { setStore, resetStore, createLocalStore, getStore, getDocumentsByIds } from '../store/index.js';
import { readFindingsSweepRecord, runFindingsSweepIfDue } from './findings-sweep-schedule.js';

const HOUR = 3600_000;
const C = 'global';
let dir: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-findings-sweep-'));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_SYNC_HEALTH_FILE: join(dir, 'state', 'sync-health.json'),
    YAPA_FINDINGS_SWEEP_MIN_AGE_DAYS: '2',
    YAPA_FINDINGS_SWEEP_MAX_FINDINGS: '20',
  }));
  setStore(createLocalStore(join(dir, 'store')));
  await getStore().createCollection(C);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  resetStore();
  resetConfig();
});

const T0 = Date.now();
const S0 = Math.floor(T0 / 1000);
const addFinding = (id: string, createdAt = S0 - 3 * 86400) =>
  getStore().addDocument(C, id, `Finding ${id}: the importer drops rows when the header is missing.`, {
    type: 'memory', username: 'tester', kind: 'finding', status: 'open', salience: 2, created_at: createdAt,
  });

const progress = async () => JSON.stringify([{ id: 'f1', verdict: 'progress', reason: 'a progress note' }]);

describe('runFindingsSweepIfDue', () => {
  it('closes only progress/superseded findings and records the run', async () => {
    await addFinding('f1');
    const r = await runFindingsSweepIfDue({ now: T0, call: progress });
    expect(r).toMatchObject({ collections: 1, considered: 1, closed: 1, kept: 0 });
    const meta = (await getDocumentsByIds(C, ['f1']))[0].metadata;
    expect(meta.status).toBe('resolved');
    expect(meta.disposition).toBe('no-action');
    expect(String(meta.disposition_reason)).toContain('progress note');
    expect(readFindingsSweepRecord()?.result?.closed).toBe(1);

    expect(await runFindingsSweepIfDue({ now: T0 + HOUR, call: progress })).toBeUndefined();
  });

  it('leaves keep verdicts open and honors the minimum age', async () => {
    await addFinding('f1', S0 - 3600);
    const r = await runFindingsSweepIfDue({ now: T0, call: async () => '[]' });
    expect(r).toMatchObject({ collections: 0, considered: 0, closed: 0 });
    const meta = (await getDocumentsByIds(C, ['f1']))[0].metadata;
    expect(meta.status).toBe('open');
  });

  it('records a model error without closing anything', async () => {
    await addFinding('f1');
    const r = await runFindingsSweepIfDue({ now: T0, call: async () => { throw new Error('model down'); } });
    expect(r?.closed).toBe(0);
    expect(r?.errors).toHaveLength(1);
    const meta = (await getDocumentsByIds(C, ['f1']))[0].metadata;
    expect(meta.status).toBe('open');
  });

  it('does nothing when disabled', async () => {
    await addFinding('f1');
    expect(await runFindingsSweepIfDue({ enabled: false, call: progress })).toBeUndefined();
  });
});
