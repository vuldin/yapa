import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, getStore, resetStore, setStore } from '../store/index.js';
import { readImpactEvents, recordImpact } from './ledger.js';
import { buildImpactReport, renderImpactMarkdown, renderImpactText } from './report.js';
import { backfillImpactHistory, renderImpactBackfillText } from './backfill.js';

let root: string;
let storeDir: string;
let impactDir: string;
const oldTs = 1_700_000_000;
const recordedTs = 1_750_000_000;
const collection = 'project-backfill';
const recordedMemory = 'a memory recorded after the ledger began';

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'yapa-impact-backfill-'));
  storeDir = join(root, 'store');
  impactDir = join(root, 'impact');
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_IMPACT_ENABLED: 'true',
    YAPA_IMPACT_DIR: impactDir,
    YAPA_LOCAL_STORE_PATH: storeDir,
    YAPA_SYNC_ENABLED: 'false',
  }));
  setStore(createLocalStore(storeDir));
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

describe('impact backfill', () => {
  it('derives missing memory/task lifecycle events, skips recorded ones, and is idempotent', async () => {
    const store = getStore();
    // Pre-ledger single memory.
    await store.addDocument(collection, 'old-mem', 'an older captured memory', {
      type: 'memory', created_at: oldTs, source: 'auto-capture', salience: 2, sector: 'semantic',
    });
    // Pre-ledger chunked memory: one logical event, not two.
    await store.addDocument(collection, 'old-parent-0', 'first chunk', {
      type: 'memory', created_at: oldTs + 10, parent_id: 'old-parent', chunk_index: 0, source: 'agent', salience: 1, sector: 'episodic',
    });
    await store.addDocument(collection, 'old-parent-1', 'second chunk', {
      type: 'memory', created_at: oldTs + 10, parent_id: 'old-parent', chunk_index: 1, source: 'agent', salience: 1, sector: 'episodic',
    });
    // Legacy chunk group without parent_id: group by the shared id prefix.
    await store.addDocument(collection, 'old-noparent-0', 'first fallback chunk', {
      type: 'memory', created_at: oldTs + 15, chunk_total: 2, chunk_index: 0, source: 'agent',
    });
    await store.addDocument(collection, 'old-noparent-1', 'second fallback chunk', {
      type: 'memory', created_at: oldTs + 15, chunk_total: 2, chunk_index: 1, source: 'agent',
    });
    // Pre-ledger closed task and open task.
    await store.addDocument(collection, 'tester-1', 'closed before the ledger', {
      type: 'task', id: 'tester-1', status: 'complete', created_at: oldTs + 20, started_at: oldTs + 25,
      closed_at: oldTs + 80, resolution: 'cancelled', created_by_actor: 'user', closed_by_actor: 'agent',
      priority: 'high', tags: ['capture'],
    });
    await store.addDocument(collection, 'tester-2', 'open before the ledger', {
      type: 'task', id: 'tester-2', status: 'pending', created_at: oldTs + 30, tags: ['capture'],
    });
    await store.addDocument(collection, 'no-time-mem', 'a memory without a timestamp', {
      type: 'memory', created_at: 'garbage', source: 'agent',
    });
    await store.addDocument(collection, 'tester-4', 'closed task without a close time', {
      type: 'task', id: 'tester-4', status: 'complete', created_at: oldTs + 40, resolution: 'done',
    });
    // A modern memory/task pair whose real events are already in the ledger.
    await store.addDocument(collection, 'recorded-mem', recordedMemory, {
      type: 'memory', created_at: recordedTs, source: 'agent', salience: 1, sector: 'semantic',
    });
    await store.addDocument(collection, 'tester-3', 'recorded task', {
      type: 'task', id: 'tester-3', status: 'complete', created_at: recordedTs, closed_at: recordedTs + 100,
      resolution: 'done', created_by_actor: 'agent', closed_by_actor: 'agent',
    });
    recordImpact({ kind: 'memory.created', collection, source: 'agent', chunks: 1, chars: recordedMemory.length }, recordedTs);
    recordImpact({ kind: 'task.created', collection, source: 'agent' }, recordedTs);
    recordImpact({ kind: 'task.closed', collection, resolution: 'done', source: 'agent' }, recordedTs + 100);

    const dry = await backfillImpactHistory({ dryRun: true });
    expect(dry).toMatchObject({
      dry_run: true,
      scanned: { collections: 1, memories: 5, tasks: 4 },
      events: { memory_created: 3, task_created: 3, task_closed: 1 },
      total_events: 7, written: 0, already_recorded: 3, skipped: 2,
    });
    expect(renderImpactBackfillText(dry)).toContain('would write: 7');
    expect(renderImpactBackfillText(dry, true)).toContain('# YAPA impact backfill');
    expect((await buildImpactReport({ dir: impactDir, since: oldTs - 10, until: recordedTs + 200 })).events.total).toBe(3);

    const result = await backfillImpactHistory();
    expect(result).toMatchObject({
      dry_run: false,
      scanned: { collections: 1, memories: 5, tasks: 4 },
      events: { memory_created: 3, task_created: 3, task_closed: 1 },
      total_events: 7, written: 7, already_recorded: 3, skipped: 2,
    });
    expect(renderImpactBackfillText(result)).toContain('reconstructed from existing store metadata');

    const all = readImpactEvents({ dir: impactDir });
    expect(all).toHaveLength(10);
    const backfilled = all.filter(e => e.backfilled);
    expect(backfilled).toHaveLength(7);
    expect(JSON.stringify(backfilled)).not.toContain('older captured memory');
    expect(backfilled.find(e => e.kind === 'memory.created' && e.chunks === 1)).toMatchObject({
      source: 'capture', chunks: 1, salience: 2, sector: 'semantic',
    });
    expect(backfilled.find(e => e.kind === 'memory.created' && e.chunks === 2)).toMatchObject({
      source: 'agent', chunks: 2, salience: 1, sector: 'episodic',
    });
    const closed = backfilled.find(e => e.kind === 'task.closed');
    expect(closed).toMatchObject({
      resolution: 'cancelled', source: 'agent', age_seconds: 60, cycle_seconds: 55,
    });
    expect(backfilled.find(e => e.kind === 'task.created' && e.priority === 'high')).toMatchObject({ source: 'user' });
    expect(backfilled.filter(e => e.kind === 'task.created').some(e => e.source === 'capture')).toBe(true);

    const report = await buildImpactReport({ dir: impactDir, since: oldTs - 10, until: recordedTs + 200 });
    expect(report.events).toMatchObject({ total: 10, backfilled: 7 });
    expect(report.memories.created).toBe(4);
    expect(report.tasks).toMatchObject({ created: 4, closed: 2, closed_by_resolution: { cancelled: 1, done: 1 } });
    expect(renderImpactText(report)).toContain('reconstructed by backfill');
    expect(renderImpactMarkdown(report)).toContain('reconstructed by backfill');

    const again = await backfillImpactHistory();
    expect(again).toMatchObject({
      events: { memory_created: 0, task_created: 0, task_closed: 0 },
      total_events: 0, written: 0, already_recorded: 10, skipped: 2,
    });
    expect(readImpactEvents({ dir: impactDir })).toHaveLength(10);
  });

  it('refuses to backfill while impact measurement is disabled', async () => {
    setConfig(createConfig({
      YAPA_USERNAME: 'tester', YAPA_IMPACT_ENABLED: 'false', YAPA_IMPACT_DIR: impactDir,
      YAPA_LOCAL_STORE_PATH: storeDir,
    }));
    try {
      await expect(backfillImpactHistory()).rejects.toThrow(/disabled/);
      expect(await backfillImpactHistory({ dryRun: true })).toBeTruthy();
    } finally {
      setConfig(createConfig({
        YAPA_USERNAME: 'tester', YAPA_IMPACT_ENABLED: 'true', YAPA_IMPACT_DIR: impactDir,
        YAPA_LOCAL_STORE_PATH: storeDir, YAPA_SYNC_ENABLED: 'false',
      }));
    }
  });
});
