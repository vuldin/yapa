import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setConfig, resetConfig, createConfig } from '../config.js';
import { setStore, resetStore, createLocalStore, getStore, getDocumentsByFilter, getDocumentsByIds } from '../store/index.js';
import { readCompactionRecord, runCompactionIfDue } from './compaction-schedule.js';

const HOUR = 3600_000;
const C = 'global';
let dir: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-auto-compaction-'));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_SYNC_HEALTH_FILE: join(dir, 'state', 'sync-health.json'),
    YAPA_COMPACTION_THRESHOLD: '3',
    YAPA_COMPACTION_MIN_GROUP_SIZE: '3',
    YAPA_COMPACTION_SIMILARITY_DISTANCE: '0.5',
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
const note = (id: string, content: string) =>
  getStore().addDocument(C, id, content, { type: 'memory', username: 'tester', salience: 2, created_at: S0 - 3600 });

describe('runCompactionIfDue', () => {
  it('summarizes a group and archives its members behind the summary', async () => {
    await note('n1', 'The staging cluster uses three brokers on ports 9092, 9093 and 9094.');
    await note('n2', 'Staging brokers: three, on ports 9092-9094.');
    await note('n3', 'The staging cluster has three Kafka brokers (ports 9092, 9093, 9094).');
    const r = await runCompactionIfDue({ now: T0, call: async () => 'The staging cluster runs three Kafka brokers on ports 9092-9094.' });
    expect(r).toMatchObject({ collections: 1, compacted: 1, archived: 3 });
    expect(r?.groups).toBeGreaterThanOrEqual(1);
    const memories = await getDocumentsByFilter(C, { type: 'memory' }, 100);
    const summary = memories.find(m => String(m.metadata.summary_of ?? m.metadata.compacted_from ?? '').length > 0)
      ?? memories.find(m => String(m.metadata.tags ?? '').includes('compacted'));
    expect(summary).toBeDefined();
    expect(summary!.content).toContain('three Kafka brokers');
    for (const id of ['n1', 'n2', 'n3']) {
      const meta = (await getDocumentsByIds(C, [id]))[0].metadata;
      expect(meta.archived).toBe(true);
      expect(meta.compacted_into).toBe(summary!.id);
    }
    expect(readCompactionRecord()?.result?.archived).toBe(3);
    expect(await runCompactionIfDue({ now: T0 + HOUR, call: async () => 'x'.repeat(30) })).toBeUndefined();
  });

  it('leaves members open when the summary call fails', async () => {
    await note('n1', 'The staging cluster uses three brokers.');
    await note('n2', 'Staging uses three brokers.');
    await note('n3', 'Three brokers in staging.');
    const r = await runCompactionIfDue({ now: T0, call: async () => { throw new Error('model down'); } });
    expect(r?.compacted).toBe(0);
    expect(r?.errors.length).toBeGreaterThan(0);
    expect((await getDocumentsByIds(C, ['n1']))[0].metadata.archived).not.toBe(true);
  });

  it('does nothing when disabled or below the threshold', async () => {
    await note('n1', 'one');
    expect(await runCompactionIfDue({ enabled: false, call: async () => 'x'.repeat(30) })).toBeUndefined();
    const r = await runCompactionIfDue({ now: T0, call: async () => 'x'.repeat(30) });
    expect(r).toMatchObject({ collections: 0, compacted: 0 });
  });
});
