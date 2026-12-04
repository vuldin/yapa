import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setConfig, resetConfig, createConfig } from '../config.js';
import { setStore, resetStore, createLocalStore, getStore, getDocumentsByIds } from '../store/index.js';
import { jobFiles } from '../jobs.js';
import { SUMMARY_EXTRACTOR_SYSTEM_PROMPT } from './extractor.js';
import { harvestRetryDue, readSummaryHarvestRecord, runSummaryHarvestIfDue, HOOK_GRACE_SECONDS } from './harvest-schedule.js';
import type { LLMRequestOptions } from './provider.js';

const HOUR = 3600_000;
const C = 'project-acme';
let dir: string;
let extracted = 0;
let failing = false;

const call = async (o: LLMRequestOptions) => {
  if (o.messages[0].content !== SUMMARY_EXTRACTOR_SYSTEM_PROMPT) return '{"action":"add","rationale":"distinct"}';
  extracted++;
  if (failing) throw new Error('model down');
  return '[]';
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-harvest-job-'));
  setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_DEVICE_ID: 'dev-A', YAPA_SYNC_HEALTH_FILE: join(dir, 'state', 'sync-health.json'), YAPA_SUMMARY_HARVEST_MAX_PER_RUN: '2' }));
  setStore(createLocalStore(join(dir, 'store')));
  await getStore().createCollection(C);
  extracted = 0;
  failing = false;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  resetStore();
  resetConfig();
  delete process.env.YAPA_HOOK_CHILD;
});

const T0 = Date.now();
const S0 = Math.floor(T0 / 1000);
const add = (id: string, createdAt: number, meta: Record<string, any> = {}) =>
  getStore().addDocument(C, id, `# Conversation compaction summary\n\nSession ${id} about acme.`, {
    type: 'memory', username: 'tester', source: 'compaction', tags: ['compaction', 'journal'], created_at: createdAt, ...meta,
  });

describe('harvestRetryDue', () => {
  it('leaves a fresh summary to the hook, then backs off 1 h, 2 h, 4 h ... up to a day', () => {
    const g = (attempts: number, attempted_at?: number, created_at = 0) => ({ collection: C, id: 'x', docs: [], created_at, state: 'pending' as const, attempts, ...(attempted_at !== undefined ? { attempted_at } : {}) });
    expect(harvestRetryDue(g(0, undefined, 1000), 1000 + HOOK_GRACE_SECONDS - 1)).toBe(false);
    expect(harvestRetryDue(g(0, undefined, 1000), 1000 + HOOK_GRACE_SECONDS)).toBe(true);
    expect(harvestRetryDue(g(1, 0), 3599)).toBe(false);
    expect(harvestRetryDue(g(1, 0), 3600)).toBe(true);
    expect(harvestRetryDue(g(3, 0), 4 * 3600 - 1)).toBe(false);
    expect(harvestRetryDue(g(3, 0), 4 * 3600)).toBe(true);
    expect(harvestRetryDue(g(20, 0), 86400)).toBe(true);
  });
});

describe('runSummaryHarvestIfDue', () => {
  it('harvests the oldest summaries first, at most the cap a run, once per interval, and records the run', async () => {
    await add('mem-c', S0 - 3 * 86400, { harvest: 'pending', harvest_attempts: 0 });
    await add('mem-a', S0 - 5 * 86400, { harvest: 'pending', harvest_attempts: 0 });
    await add('mem-b', S0 - 4 * 86400, { harvest: 'failed', harvest_attempts: 1, harvest_attempted_at: S0 - 4 * 86400 });
    await add('mem-new', S0 - 60, { harvest: 'pending', harvest_attempts: 0 }); // the hook's to harvest for now
    await add('mem-done', S0 - 9 * 86400, { harvest: 'done' });

    const r = await runSummaryHarvestIfDue({ now: T0, call });
    expect(r).toMatchObject({ attempted: 2, harvested: 2, failed: 0, remaining: 2 });
    const state = async (id: string) => (await getDocumentsByIds(C, [id]))[0].metadata.harvest;
    expect(await state('mem-a')).toBe('done');
    expect(await state('mem-b')).toBe('done');
    expect(await state('mem-c')).toBe('pending');
    expect(readSummaryHarvestRecord()?.result).toMatchObject({ harvested: 2 });

    expect(await runSummaryHarvestIfDue({ now: T0 + HOUR / 2, call })).toBeUndefined();
    const next = await runSummaryHarvestIfDue({ now: T0 + HOUR, call });
    expect(next).toMatchObject({ attempted: 2, harvested: 2 });
    expect(await state('mem-c')).toBe('done');
    expect(await state('mem-new')).toBe('done');
  });

  it('leaves summaries from before harvesting (no state, legacy shape included) for review, marked as backlog', async () => {
    await add('mem-old', S0 - 30 * 86400);
    await getStore().addDocument(C, 'mem-legacy', '# Conversation compaction summary\n\nA legacy session.', { type: 'memory', username: 'tester', tags: 'compaction,journal', created_at: S0 - 40 * 86400 });
    await add('mem-new', S0 - 3600, { harvest: 'pending', harvest_attempts: 0 });
    const r = await runSummaryHarvestIfDue({ now: T0, call });
    expect(r).toMatchObject({ attempted: 1, harvested: 1, remaining: 0 });
    const meta = async (id: string) => (await getDocumentsByIds(C, [id]))[0].metadata;
    expect(await meta('mem-old')).toMatchObject({ harvest: 'backlog' });
    expect(await meta('mem-legacy')).toMatchObject({ harvest: 'backlog', source: 'compaction' });
    expect(extracted).toBe(1);
  });

  it('harvests the backlog too with SUMMARY_HARVEST_BACKLOG=auto', async () => {
    setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_DEVICE_ID: 'dev-A', YAPA_SYNC_HEALTH_FILE: join(dir, 'state', 'sync-health.json'), YAPA_SUMMARY_HARVEST_BACKLOG: 'auto' }));
    expect(createConfig({}).SUMMARY_HARVEST_BACKLOG).toBe('review');
    await add('mem-old', S0 - 30 * 86400);
    const r = await runSummaryHarvestIfDue({ now: T0, call });
    expect(r).toMatchObject({ attempted: 1, harvested: 1 });
    expect((await getDocumentsByIds(C, ['mem-old']))[0].metadata.harvest).toBe('done');
  });

  it('retries a failed summary only after its backoff', async () => {
    await add('mem-a', S0 - 86400, { harvest: 'pending' });
    failing = true;
    expect(await runSummaryHarvestIfDue({ now: T0, call })).toMatchObject({ attempted: 1, failed: 1, harvested: 0 });
    failing = false;
    expect(await runSummaryHarvestIfDue({ now: T0 + HOUR - 1000, call, force: false })).toBeUndefined(); // not due
    const r = await runSummaryHarvestIfDue({ now: T0 + HOUR, call });
    expect(r).toMatchObject({ attempted: 1, harvested: 1 });
  });

  it('skips while another live process holds the lock, when turned off, and in a hook\'s aux child', async () => {
    await add('mem-a', S0 - 86400, { harvest: 'pending' });
    const f = jobFiles('summary-harvest')!;
    mkdirSync(join(dir, 'state'), { recursive: true });
    writeFileSync(f.lock, JSON.stringify({ pid: process.pid, started_at: T0 }));
    expect(await runSummaryHarvestIfDue({ now: T0, call })).toBeUndefined();
    rmSync(f.lock);
    expect(await runSummaryHarvestIfDue({ now: T0, call, enabled: false })).toBeUndefined();
    process.env.YAPA_HOOK_CHILD = '1';
    expect(await runSummaryHarvestIfDue({ now: T0, call })).toBeUndefined();
    delete process.env.YAPA_HOOK_CHILD;
    expect(extracted).toBe(0);
    expect(await runSummaryHarvestIfDue({ now: T0, call })).toMatchObject({ harvested: 1 });
  });

  it('leaves teammates\' summaries, and copies from your other machine, to them', async () => {
    await add('mem-theirs', S0 - 86400, { origin_user: 'dana', harvest: 'pending' });
    await add('mem-other-device', S0 - 86400, { origin_user: 'tester', origin_device: 'dev-B', harvest: 'pending' });
    expect(await runSummaryHarvestIfDue({ now: T0, call })).toMatchObject({ attempted: 0, remaining: 0 });
  });
});
