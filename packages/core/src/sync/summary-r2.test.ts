import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setConfig, resetConfig, createConfig } from '../config.js';
import { setStore, resetStore, createLocalStore, getStore, getDocumentsByIds, patchDocument } from '../store/index.js';
import { setSyncBackend, type SyncBackend } from './backend.js';
import { pushToRemote } from './push.js';
import { repush } from './repush.js';
import { heldDocsLine, listHeldDocs, HOLD_LIMIT_DAYS } from './repush-hold.js';
import { storeMemory } from '../memory/store.js';
import { normalizeAllSummaries, normalizeSummaries } from '../memory/summaries.js';
import { harvestBacklog, harvestKeptLines, summariesAwaitingHarvest, harvestableHere } from '../memory/summary-state.js';
import { runSummaryHarvestIfDue } from '../curation/harvest-schedule.js';
import { mergeCollections } from '../collections/manage.js';
import { refreshFileLock, tryAcquireFileLock } from '../jobs.js';

const C = 'project-acme';
let dir: string;
let upserts: Array<{ id: string; metadata: Record<string, any> }> = [];
let ownerCalls: string[][] = [];
let remoteRows = new Set<string>();
let pullFeed: any[] = [];

const stub = (): SyncBackend => ({
  kind: 'postgres', target: 'stub',
  pull: async () => ({ documents: pullFeed, deletions: [], hasMore: false }) as any,
  upsertMany: async (docs: Array<{ id: string; metadata: Record<string, any> }>) => {
    upserts.push(...docs.map(d => ({ id: d.id, metadata: d.metadata })));
    return docs.map(() => ({ ok: true, similar: [] }));
  },
  delete: async (ids: string[]) => ids.length,
  collections: async () => [], collectionsForUser: async () => [], collectionsByIds: async () => new Map(),
  ownersByIds: async (ids: string[]) => { ownerCalls.push(ids); return new Map(ids.filter(i => remoteRows.has(i)).map(i => [i, { owner: 'dana', createdAt: 1 }])); },
  createdAt: async () => undefined, maxTaskNumber: async () => 0, similar: async () => [], addRelatedIds: async () => {},
  health: async () => ({ ok: true }), prepare: async () => {},
}) as unknown as SyncBackend;

function configure(env: Record<string, string> = {}) {
  setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_DEVICE_ID: 'dev-A', YAPA_SYNC_ENABLED: 'true', YAPA_SYNC_DATABASE_URL: 'postgres://u:p@127.0.0.1:9/db', YAPA_LOCAL_COORD_DIR: join(dir, 'coord'), ...env }));
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-summary-r2-'));
  configure();
  setStore(createLocalStore(join(dir, 'store')));
  setSyncBackend(stub());
  upserts = [];
  ownerCalls = [];
  remoteRows = new Set();
  pullFeed = [];
  for (const c of [C, 'project-other', 'global']) await getStore().createCollection(c);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  setSyncBackend(undefined);
  resetStore();
  resetConfig();
});

const HEADER = '# Conversation compaction summary\n\n';
const summaryMeta = (md: Record<string, any> = {}) => ({ type: 'memory', username: 'tester', source: 'compaction', tags: ['compaction', 'journal'], created_at: 1_700_000_000, ...md });
const doc = async (id: string, c = C) => (await getDocumentsByIds(c, [id]))[0];

describe('push keeps local markers on the local copy', () => {
  it('strips harvest_device from the payload but not from the doc', async () => {
    configure({ YAPA_SYNC_SESSION_SUMMARIES: 'true' });
    await getStore().addDocument(C, 'mem-sum', `${HEADER}x`, summaryMeta({ harvest: 'pending', harvest_device: 'dev-A', is_synced: false }));
    await pushToRemote();
    expect(upserts[0].metadata).not.toHaveProperty('harvest_device');
    expect((await doc('mem-sum')).metadata).toMatchObject({ harvest_device: 'dev-A', is_synced: true });
  });
});

describe('teammates\' docs go only to a remote known to have them', () => {
  it('records when a doc was first held, stops asking after the limit, and reports it', async () => {
    await getStore().addDocument(C, 'mem-theirs', 'theirs, edited here', { type: 'memory', origin_user: 'dana', username: 'dana', is_synced: false, created_at: 1 });
    await repush();
    const since = (await doc('mem-theirs')).metadata.push_held_since;
    expect(since).toBeGreaterThan(0);
    const held = await listHeldDocs();
    expect(held).toMatchObject([{ id: 'mem-theirs', owner: 'dana', overdue: false }]);
    expect(heldDocsLine(held)).toMatch(/^1 teammate doc\(s\) you edited held back until their owners' copies reach this remote/);

    await patchDocument(C, 'mem-theirs', { push_held_since: since - (HOLD_LIMIT_DAYS + 1) * 86400 });
    ownerCalls = [];
    await pushToRemote();
    expect(ownerCalls.flat()).not.toContain('mem-theirs');
    expect(upserts.map(u => u.id)).not.toContain('mem-theirs');
    expect(heldDocsLine(await listHeldDocs())).toMatch(/1 waiting over 14 days need a decision/);
  });

  it('after a repush and a push that held nothing, a teammate\'s doc edited later is still held until the remote delivers it', async () => {
    await getStore().addDocument(C, 'mem-mine', 'mine', { type: 'memory', username: 'tester', is_synced: true, created_at: 1 });
    await getStore().addDocument(C, 'mem-theirs', 'theirs', { type: 'memory', origin_user: 'dana', username: 'dana', is_synced: true, created_at: 1, seen_on_remote: 'stub' });
    await repush();
    await pushToRemote(); // holds nothing
    expect((await doc('mem-theirs')).metadata.seen_on_remote).toBeUndefined();
    await getStore().addDocument(C, 'mem-theirs', 'theirs, edited here later', { ...(await doc('mem-theirs')).metadata, is_synced: false, updated_at: 2_000_000_000 });
    upserts = [];
    await pushToRemote();
    expect(upserts.map(u => u.id)).toEqual([]);

    const { pullCollection } = await import('./pull.js');
    pullFeed = [{ id: 'mem-theirs', collection: C, content: 'theirs', metadata: { type: 'memory', username: 'dana' }, origin_user: 'dana', related_ids: [], synced_at: 1, created_at: 1, updated_at: 1 }];
    await pullCollection(C, 0);
    expect((await doc('mem-theirs')).metadata).toMatchObject({ seen_on_remote: 'stub', is_synced: false });
    await pushToRemote();
    expect(upserts.map(u => u.id)).toEqual(['mem-theirs']);
    expect(upserts[0].metadata).not.toHaveProperty('seen_on_remote');
    expect((await doc('mem-theirs')).metadata).toMatchObject({ seen_on_remote: 'stub', is_synced: true });
  });
});

describe('round 4', () => {
  it('names a failed row lookup in the held line, and a teammate\'s doc deleted remotely with your edits is held, not pushed', async () => {
    const failing = { ...stub(), ownersByIds: async () => { throw new Error('documents:owners is not forwarded by this gateway'); } } as unknown as SyncBackend;
    setSyncBackend(failing);
    await getStore().addDocument(C, 'mem-theirs', 'theirs, edited here', { type: 'memory', origin_user: 'dana', username: 'dana', is_synced: false, created_at: 1 });
    await pushToRemote();
    expect(upserts).toEqual([]);
    expect(heldDocsLine(await listHeldDocs())).toMatch(/\(the remote's row lookup failed: documents:owners is not forwarded by this gateway\)/);

    setSyncBackend(stub());
    remoteRows = new Set(['mem-theirs']);
    await pushToRemote();
    expect(upserts.map(u => u.id)).toEqual(['mem-theirs']);
    expect((await doc('mem-theirs')).metadata.push_held_reason).toBeUndefined();

    await getStore().addDocument(C, 'mem-theirs', 'edited again', { ...(await doc('mem-theirs')).metadata, is_synced: false });
    remoteRows = new Set();
    const { pullCollection } = await import('./pull.js');
    const deleting = { ...stub(), pull: async () => ({ documents: [], deletions: [{ id: 'mem-theirs', deleted_by: 'dana', deleted_at: 1 }], hasMore: false }) } as unknown as SyncBackend;
    setSyncBackend(deleting);
    await pullCollection(C, 0);
    expect((await doc('mem-theirs')).metadata.seen_on_remote).toBeUndefined();
    setSyncBackend(stub());
    upserts = [];
    await pushToRemote();
    expect(upserts).toEqual([]);
  });
});

describe('round 3', () => {
  it('a pulled move into another collection keeps the summary\'s harvest state and marker', async () => {
    const { pullCollection } = await import('./pull.js');
    await getStore().addDocument('project-other', 'mem-s', `${HEADER}x`, summaryMeta({ harvest: 'failed', harvest_attempts: 2, harvest_device: 'dev-A', is_synced: true }));
    pullFeed = [{ id: 'mem-s', collection: C, content: `${HEADER}x`, metadata: summaryMeta({ origin_device: 'dev-B' }), origin_user: 'tester', related_ids: [], synced_at: 1, created_at: 1, updated_at: 1 }];
    await pullCollection(C, 0);
    expect(await doc('mem-s', 'project-other')).toBeUndefined();
    expect((await doc('mem-s')).metadata).toMatchObject({ harvest: 'failed', harvest_attempts: 2, harvest_device: 'dev-A' });
  });

  it('retention archives (never deletes) a copy held for another machine, which then stops being counted', async () => {
    const { sweepSessionSummaries } = await import('../memory/summary-retention.js');
    await getStore().addDocument(C, 'mem-elsewhere', `${HEADER}other machine`, summaryMeta({ harvest: 'backlog', origin_user: 'tester', origin_device: 'dev-B', created_at: 1 }));
    await getStore().addDocument(C, 'mem-mine', `${HEADER}mine`, summaryMeta({ harvest: 'backlog', created_at: 1 }));
    expect((await harvestBacklog()).elsewhere).toBe(1);
    expect(await sweepSessionSummaries(Math.floor(Date.now() / 1000))).toBe(1);
    expect((await doc('mem-elsewhere')).metadata.archived).toBe(true);
    expect((await doc('mem-mine')).metadata.archived).toBeUndefined();
    expect((await harvestBacklog()).elsewhere).toBeUndefined();
  });

  it('refreshes a lock by replacing the file whole', async () => {
    const { readdirSync, readFileSync } = await import('node:fs');
    const lock = join(dir, 'locks2', 'job.lock');
    const release = tryAcquireFileLock(lock, 1000, { now: 0 })!;
    refreshFileLock(lock, 5000);
    expect(JSON.parse(readFileSync(lock, 'utf8'))).toMatchObject({ pid: process.pid, started_at: 0, refreshed_at: 5000 });
    expect(readdirSync(join(dir, 'locks2'))).toEqual(['job.lock']);
    release();
    expect(readdirSync(join(dir, 'locks2'))).toEqual([]);
  });

  it('records the normalization marker only when every collection was read', async () => {
    await getStore().addDocument(C, 'mem-s', `${HEADER}x`, summaryMeta());
    const store = getStore();
    const real = store.getDocumentsByFilter.bind(store);
    let fail = true;
    (store as any).getDocumentsByFilter = async (c: string, f: any, n?: number) => {
      if (fail && c === 'project-other' && f?.type === 'memory') throw new Error('unreadable');
      return real(c, f, n);
    };
    try {
      expect(await normalizeAllSummaries()).toBe(1);
      fail = false;
      expect(await normalizeAllSummaries()).toBe(1); // not recorded: runs again
      expect(await normalizeAllSummaries()).toBeUndefined();
    } finally {
      (store as any).getDocumentsByFilter = real;
    }
  });
});

describe('raw summaries are never left marked for push', () => {
  it('a new summary isn\'t marked (unless summaries sync), normalization fixes old marks, and a merge moves one unmarked', async () => {
    const { ids: [a] } = await storeMemory(`${HEADER}A session.`, { collection: C, tags: ['compaction', 'journal'], metadata: { source: 'compaction', harvest: 'pending' } });
    expect((await doc(a)).metadata.is_synced).toBeUndefined();
    const { ids: [note] } = await storeMemory('A note.', { collection: C });
    expect((await doc(note)).metadata.is_synced).toBe(false);

    await getStore().addDocument(C, 'mem-old', `${HEADER}old`, summaryMeta({ harvest: 'done', is_synced: false }));
    await normalizeSummaries(C, [await doc('mem-old')]);
    expect((await doc('mem-old')).metadata.is_synced).toBeUndefined();

    configure({ YAPA_SYNC_SESSION_SUMMARIES: 'true' });
    await normalizeSummaries(C, [await doc('mem-old')]);
    expect((await doc('mem-old')).metadata.is_synced).toBe(false);
    const { ids: [b] } = await storeMemory(`${HEADER}B session.`, { collection: C, tags: ['compaction', 'journal'], metadata: { source: 'compaction', harvest: 'pending' } });
    expect((await doc(b)).metadata.is_synced).toBe(false);

    configure();
    await getStore().addDocument('project-other', 'mem-moving', `${HEADER}moving`, summaryMeta({ harvest: 'done', is_synced: true }));
    await mergeCollections('project-other', C);
    expect((await doc('mem-moving')).metadata.is_synced).toBe(true);
  });

  it('the full normalization pass runs once per version and setting', async () => {
    await getStore().addDocument(C, 'mem-s', `${HEADER}x`, summaryMeta());
    expect(await normalizeAllSummaries()).toBe(1);
    expect((await doc('mem-s')).metadata.harvest).toBe('backlog');
    expect(await normalizeAllSummaries()).toBeUndefined();
    expect(await normalizeAllSummaries({ force: true })).toBe(1);
    configure({ YAPA_SYNC_SESSION_SUMMARIES: 'true' });
    expect(await normalizeAllSummaries()).toBe(1);
  });
});

describe('summaries kept here but not harvested here', () => {
  it('a purged one and one held for its own machine are protected, counted apart, and left out of the job', async () => {
    await getStore().addDocument(C, 'mem-purged', `${HEADER}secret was here`, summaryMeta({ harvest: 'pending', harvest_device: 'dev-A', archived: true, deleted_upstream: true, deleted_upstream_reason: 'purge', deleted_upstream_at: 1, created_at: 1 }));
    await getStore().addDocument(C, 'mem-elsewhere', `${HEADER}other machine`, summaryMeta({ harvest: 'backlog', origin_user: 'tester', origin_device: 'dev-B', created_at: 1 }));
    await getStore().addDocument(C, 'mem-mine', `${HEADER}mine`, summaryMeta({ harvest: 'pending', created_at: 1 }));
    const groups = await summariesAwaitingHarvest();
    expect(groups.map(g => [g.id, g.mine, g.purged]).sort()).toEqual([['mem-elsewhere', false, false], ['mem-mine', true, false], ['mem-purged', true, true]]);
    expect(groups.filter(harvestableHere).map(g => g.id)).toEqual(['mem-mine']);
    const b = await harvestBacklog();
    expect(b).toMatchObject({ count: 1, elsewhere: 1, purged: 1 });
    expect(b.review).toBeUndefined();
    const kept = harvestKeptLines(b);
    expect(kept[0]).toMatch(/^1 session summary of yours held for the machine that wrote it/);
    expect(kept[1]).toMatch(/^1 session summary purged upstream, kept locally, not harvested/);

    const seen: string[] = [];
    const call = async (o: { messages: Array<{ content: string }> }) => { seen.push(o.messages[1].content); return '[]'; };
    const r = await runSummaryHarvestIfDue({ now: Date.now(), call: call as any });
    expect(r).toMatchObject({ attempted: 1, harvested: 1 });
    expect(seen.join('\n')).not.toMatch(/secret was here|other machine/);
  });
});

describe('job lock refresh', () => {
  it('a refreshed lock is not stale while its holder keeps refreshing', async () => {
    const lock = join(dir, 'locks', 'job.lock');
    const release = tryAcquireFileLock(lock, 1000, { now: 0 })!;
    expect(release).toBeDefined();
    refreshFileLock(lock, 5000);
    expect(tryAcquireFileLock(lock, 1000, { now: 5500 })).toBeUndefined();
    expect(tryAcquireFileLock(lock, 1000, { now: 7000 })).toBeDefined();
  });
});
