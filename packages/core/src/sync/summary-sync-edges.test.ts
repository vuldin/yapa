import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setConfig, resetConfig, createConfig } from '../config.js';
import { setStore, resetStore, createLocalStore, getStore, getDocumentsByIds } from '../store/index.js';
import { setSyncBackend, type RemoteDeletion, type RemoteDocument, type SyncBackend } from './backend.js';
import { pushToRemote } from './push.js';
import { pullCollection } from './pull.js';
import { getPendingBackfills, getSyncPullTimestamp, updateSyncPullTimestamp } from './sentinel.js';
import { repush } from './repush.js';
import { markHarvest } from '../memory/summary-state.js';
import { sweepSessionSummaries } from '../memory/summary-retention.js';
import { harvestSummary } from '../curation/harvest.js';
import { SUMMARY_EXTRACTOR_SYSTEM_PROMPT } from '../curation/extractor.js';

const C = 'project-acme';
let dir: string;
let upserts: Array<{ id: string; metadata: Record<string, any> }> = [];
let remoteRows = new Map<string, { owner: string; createdAt: number }>();
let pullFeed: { documents: RemoteDocument[]; deletions: RemoteDeletion[] } = { documents: [], deletions: [] };
let movedTo = new Map<string, string>();

const stub = (): SyncBackend => ({
  kind: 'postgres', target: 'stub',
  pull: async () => ({ ...pullFeed, hasMore: false }) as any,
  upsertMany: async (docs: Array<{ id: string; metadata: Record<string, any> }>) => {
    upserts.push(...docs.map(d => ({ id: d.id, metadata: d.metadata })));
    return docs.map(() => ({ ok: true, similar: [] }));
  },
  delete: async (ids: string[]) => ids.length,
  collections: async () => [], collectionsForUser: async () => [],
  collectionsByIds: async (ids: string[]) => new Map(ids.filter(i => movedTo.has(i)).map(i => [i, movedTo.get(i)!])),
  ownersByIds: async (ids: string[]) => new Map(ids.filter(i => remoteRows.has(i)).map(i => [i, remoteRows.get(i)!])),
  createdAt: async () => undefined, maxTaskNumber: async () => 0, similar: async () => [], addRelatedIds: async () => {},
  health: async () => ({ ok: true }), prepare: async () => {},
}) as unknown as SyncBackend;

function configure(env: Record<string, string> = {}) {
  setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_DEVICE_ID: 'dev-A', YAPA_SYNC_ENABLED: 'true', YAPA_SYNC_DATABASE_URL: 'postgres://u:p@127.0.0.1:9/db', YAPA_LOCAL_COORD_DIR: join(dir, 'coord'), ...env }));
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-summary-edges-'));
  configure();
  setStore(createLocalStore(join(dir, 'store')));
  setSyncBackend(stub());
  upserts = [];
  remoteRows = new Map();
  pullFeed = { documents: [], deletions: [] };
  movedTo = new Map();
  for (const c of [C, 'global']) await getStore().createCollection(c);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  setSyncBackend(undefined);
  resetStore();
  resetConfig();
});

const HEADER = '# Conversation compaction summary\n\n';
const meta = (md: Record<string, any> = {}) => ({ type: 'memory', username: 'tester', created_at: 1_700_000_000, ...md });
const summaryMeta = (md: Record<string, any> = {}) => meta({ source: 'compaction', tags: ['compaction', 'journal'], ...md });
const doc = async (id: string) => (await getDocumentsByIds(C, [id]))[0];

describe('push never starves behind summaries', () => {
  it('pushes a new memory past 600 unpushable summary chunks, and repush completes', async () => {
    const s = getStore();
    await s.addDocumentsBatch(C, Array.from({ length: 600 }, (_, i) => ({
      id: `mem-big-${i}`, content: i ? `part ${i}` : `${HEADER}part 0`,
      metadata: summaryMeta({ parent_id: 'mem-big', chunk_index: i, harvest: 'pending', is_synced: false }),
    })));
    await s.addDocument(C, 'mem-new', 'The acme cluster runs three brokers.', meta({ is_synced: false }));
    await pushToRemote();
    expect(upserts.map(u => u.id)).toEqual(['mem-new']);

    const r = await repush({ allowUnharvested: true });
    expect(r.remaining).toBe(0);
    expect(r.marked).toBe(1);
  }, 120_000); // 600 embedded chunks: slow under full-suite load
});

describe('summaries already on the remote stay clean', () => {
  it('harvest state and retention never mark a raw summary for push; with SYNC_SESSION_SUMMARIES they do', async () => {
    await getStore().addDocument(C, 'mem-s', `${HEADER}x`, summaryMeta({ harvest: 'backlog', is_synced: true, created_at: 1 }));
    await markHarvest(C, [await doc('mem-s')], { harvest: 'done' });
    expect((await doc('mem-s')).metadata).toMatchObject({ harvest: 'done', is_synced: true });
    await sweepSessionSummaries(Math.floor(Date.now() / 1000));
    expect((await doc('mem-s')).metadata).toMatchObject({ archived: true, is_synced: true });

    configure({ YAPA_SYNC_SESSION_SUMMARIES: 'true' });
    await markHarvest(C, [await doc('mem-s')], { harvest_note: 'x' });
    expect((await doc('mem-s')).metadata.is_synced).toBe(false);
  });

  it('never sends the local harvest_device marker', async () => {
    configure({ YAPA_SYNC_SESSION_SUMMARIES: 'true' });
    await getStore().addDocument(C, 'mem-s', `${HEADER}x`, summaryMeta({ harvest: 'pending', harvest_device: 'dev-A', is_synced: false }));
    await pushToRemote();
    expect(upserts).toHaveLength(1);
    expect(upserts[0].metadata).not.toHaveProperty('harvest_device');
    expect(upserts[0].metadata.harvest).toBe('pending');
  });
});

describe('pull keeps a summary that awaits its harvest', () => {
  const remote = (id: string, md: Record<string, any>, updated = 1_900_000_000): RemoteDocument => ({
    id, collection: C, content: `${HEADER}remote copy`, metadata: md, origin_user: 'tester', related_ids: [], synced_at: updated, created_at: 1_700_000_000, updated_at: updated,
  });

  it('a purge archives it here instead of dropping it, and the harvest then drops it', async () => {
    await getStore().addDocument(C, 'mem-s', `${HEADER}The acme cluster runs three brokers.`, summaryMeta({ harvest: 'backlog', harvest_device: 'dev-A', is_synced: true }));
    await getStore().addDocument(C, 'mem-done', `${HEADER}y`, summaryMeta({ harvest: 'done', is_synced: true }));
    pullFeed = { documents: [], deletions: [
      { id: 'mem-s', deleted_by: 'tester', deleted_at: 1_900_000_000, purged: true },
      { id: 'mem-done', deleted_by: 'tester', deleted_at: 1_900_000_000, purged: true },
    ] };
    await pullCollection(C, 0);
    expect((await doc('mem-s')).metadata).toMatchObject({ archived: true, deleted_upstream: true, deleted_upstream_reason: 'purge' });
    expect(await doc('mem-done')).toBeUndefined();

    const call = async (o: { messages: Array<{ content: string }> }) => (o.messages[0].content === SUMMARY_EXTRACTOR_SYSTEM_PROMPT ? '[]' : '{"action":"add"}');
    const r = await harvestSummary(C, 'mem-s', { call });
    expect(r.state).toBe('done');
    expect(await doc('mem-s')).toBeUndefined();
  });

  it('a newer remote copy keeps the local harvest state and marker', async () => {
    await getStore().addDocument(C, 'mem-s', `${HEADER}x`, summaryMeta({ harvest: 'failed', harvest_attempts: 2, harvest_device: 'dev-A', is_synced: true, updated_at: 1_700_000_000 }));
    pullFeed = { documents: [remote('mem-s', summaryMeta({ origin_device: 'dev-B' }))], deletions: [] };
    await pullCollection(C, 0);
    const d = await doc('mem-s');
    expect(d.content).toContain('remote copy');
    expect(d.metadata).toMatchObject({ harvest: 'failed', harvest_attempts: 2, harvest_device: 'dev-A', origin_device: 'dev-B' });
  });

  it('a summary whose remote row moved to a collection this store doesn\'t follow stays while it awaits harvest', async () => {
    await getStore().addDocument(C, 'mem-s', `${HEADER}x`, summaryMeta({ harvest: 'backlog', harvest_device: 'dev-A', is_synced: true }));
    await getStore().addDocument(C, 'mem-n', 'a note', meta({ is_synced: true }));
    movedTo = new Map([['mem-s', 'project-elsewhere'], ['mem-n', 'project-elsewhere']]);
    await pullCollection(C, 0, undefined, { followedCollections: new Set([C]) });
    expect(await doc('mem-s')).toBeDefined();
    expect(await doc('mem-n')).toBeUndefined();
  });
});

describe('repush and teammates\' docs', () => {
  it('holds a teammate\'s doc you edited until their copy is on the new remote, and lists it', async () => {
    await getStore().addDocument(C, 'mem-mine', 'mine', meta({ is_synced: true }));
    await getStore().addDocument(C, 'mem-theirs', 'theirs, edited here', meta({ origin_user: 'dana', username: 'dana', is_synced: false }));
    const r = await repush();
    expect(upserts.map(u => u.id)).toEqual(['mem-mine']);
    expect(r.held).toEqual([{ collection: C, id: 'mem-theirs', owner: 'dana' }]);
    expect(r.remaining).toBe(0);

    await pushToRemote();
    expect(upserts.map(u => u.id)).toEqual(['mem-mine']);
    remoteRows.set('mem-theirs', { owner: 'dana', createdAt: 1_700_000_000 });
    await pushToRemote();
    expect(upserts.map(u => u.id)).toEqual(['mem-mine', 'mem-theirs']);
  });

  it('--collection backfills only that collection; summaries syncing raw lift the refusal', async () => {
    await getStore().addDocument(C, 'mem-mine', 'mine', meta({ is_synced: true }));
    await getStore().addDocument(C, 'mem-s', `${HEADER}x`, summaryMeta({ harvest: 'pending', is_synced: true }));
    await updateSyncPullTimestamp(1_700_000_500);
    await expect(repush({ collection: C })).rejects.toThrow(/not harvested yet/);
    configure({ YAPA_SYNC_SESSION_SUMMARIES: 'true' });
    const r = await repush({ collection: C });
    expect(r.marked).toBe(2);
    expect(await getSyncPullTimestamp()).toBe(1_700_000_500);
    expect(await getPendingBackfills()).toContain(C);
  });
});
