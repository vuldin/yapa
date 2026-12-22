import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { addDocument, createLocalStore, getDocumentsByIds, resetStore, setStore } from '../store/index.js';
import { migrateLegacyTaskStages } from './migrate.js';

let dir: string;
const C = 'private-legacy-blocked';
const C2 = 'private-legacy-blocked-two';
const dor = { value: 'worth doing', acceptance: 'the check passes', size_hint: 'small' };

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'yapa-migrate-stages-'));
  setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_SYNC_ENABLED: 'false' }));
  setStore(createLocalStore(dir));
  await addDocument(C, 'legacy-ready', 'legacy ready task', {
    type: 'task', status: 'blocked', priority: 'medium', ...dor, blockedReason: 'vendor', blocked_at: 100, blockedNextActor: 'agent',
  });
  await addDocument(C, 'legacy-ambiguous', 'legacy blocked without ready fields', {
    type: 'task', status: 'blocked', priority: 'medium', blockedReason: 'vendor',
  });
  await addDocument(C, 'legacy-started', 'legacy started task', {
    type: 'task', status: 'blocked', priority: 'medium', started_at: 50, blockedReason: 'awaiting access',
  });
  await addDocument(C, 'legacy-verifying', 'legacy verifying task', {
    type: 'task', status: 'blocked', priority: 'medium', started_at: 50, verifying_at: 60,
  });
  await addDocument(C2, 'legacy-other-collection', 'legacy task in another collection', {
    type: 'task', status: 'blocked', priority: 'medium', ...dor,
  });
});

afterAll(async () => {
  resetStore();
  resetConfig();
  await rm(dir, { recursive: true, force: true });
});

describe('legacy blocked task migration', () => {
  it('dry-runs the inferred stages, then applies them once and preserves the pause', async () => {
    const dry = await migrateLegacyTaskStages({ collection: C });
    expect(dry).toMatchObject({ applied: false, scanned: 4 });
    expect(Object.fromEntries(dry.entries.map(e => [e.id, e.stage]))).toEqual({
      'legacy-ready': 'ready',
      'legacy-ambiguous': 'intake',
      'legacy-started': 'in_progress',
      'legacy-verifying': 'verifying',
    });
    expect((await getDocumentsByIds(C, ['legacy-ready']))[0].metadata.status).toBe('blocked');

    const applied = await migrateLegacyTaskStages({ collection: C, apply: true, now: 1234 });
    expect(applied).toMatchObject({ applied: true, scanned: 4 });
    const ready = (await getDocumentsByIds(C, ['legacy-ready']))[0].metadata;
    expect(ready).toMatchObject({ status: 'pending', paused: true, blockedReason: 'vendor', blocked_at: 100, blockedNextActor: 'agent', updated_at: 1234, is_synced: false });
    expect((await getDocumentsByIds(C, ['legacy-ambiguous']))[0].metadata).toMatchObject({
      status: 'proposed', paused: true, blockedReason: 'vendor', blockedNextActor: 'human',
    });
    expect((await getDocumentsByIds(C, ['legacy-started']))[0].metadata).toMatchObject({
      status: 'in_progress', paused: true, blocked_at: 1234,
    });
    expect((await getDocumentsByIds(C, ['legacy-verifying']))[0].metadata).toMatchObject({
      status: 'verifying', paused: true, verifying_at: 60,
    });

    const again = await migrateLegacyTaskStages({ collection: C, apply: true });
    expect(again).toMatchObject({ scanned: 0, entries: [] });
  });

  it('scans every collection when no collection is named', async () => {
    const dry = await migrateLegacyTaskStages();
    expect(dry.entries.map(entry => [entry.collection, entry.id, entry.stage])).toEqual([
      [C2, 'legacy-other-collection', 'ready'],
    ]);
    await migrateLegacyTaskStages({ apply: true });
    expect((await getDocumentsByIds(C2, ['legacy-other-collection']))[0].metadata).toMatchObject({
      status: 'pending', paused: true, blockedNextActor: 'human',
    });
    expect((await migrateLegacyTaskStages()).scanned).toBe(0);
  });
});
