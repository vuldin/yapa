import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setConfig, resetConfig, createConfig } from '../config.js';
import { setStore, resetStore, createLocalStore, getStore, getDocumentsByIds, patchDocument } from '../store/index.js';
import { setSyncBackend, type SyncBackend } from './backend.js';
import { pushToRemote } from './push.js';
import { repush } from './repush.js';
import { heldDocsLine, listHeldDocs, repushHoldActive, REPUSH_HOLD_LIMIT_DAYS } from './repush-hold.js';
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

const stub = (): SyncBackend => ({
  kind: 'service', target: 'stub',
  pull: async () => ({ documents: [], deletions: [], hasMore: false }) as any,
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
  setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_DEVICE_ID: 'dev-A', YAPA_SYNC_ENABLED: 'true', YAPA_SYNC_SERVICE_URL: 'https://sync.example.test', YAPA_LOCAL_COORD_DIR: join(dir, 'coord'), ...env }));
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-summary-r2-'));
  configure();
  setStore(createLocalStore(join(dir, 'store')));
  setSyncBackend(stub());
  upserts = [];
  ownerCalls = [];
  remoteRows = new Set();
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

describe('the repush hold lifts and expires', () => {
  it('records when a doc was first held, stops asking after the limit, reports it, and ends once nothing is held', async () => {
    await getStore().addDocument(C, 'mem-theirs', 'theirs, edited here', { type: 'memory', origin_user: 'dana', username: 'dana', is_synced: false, created_at: 1 });
    await repush();
    const since = (await doc('mem-theirs')).metadata.repush_held_since;
    expect(since).toBeGreaterThan(0);
    expect(await repushHoldActive()).toBe(true);
    const held = await listHeldDocs();
    expect(held).toMatchObject([{ id: 'mem-theirs', owner: 'dana', overdue: false }]);
    expect(heldDocsLine(held)).toMatch(/^1 teammate doc\(s\) you edited held back since a repush/);

    await patchDocument(C, 'mem-theirs', { repush_held_since: since - (REPUSH_HOLD_LIMIT_DAYS + 1) * 86400 });
    ownerCalls = [];
    await pushToRemote();
    expect(ownerCalls.flat()).not.toContain('mem-theirs');
    expect(upserts.map(u => u.id)).not.toContain('mem-theirs');
    expect(heldDocsLine(await listHeldDocs())).toMatch(/1 waiting over 14 days need a decision/);

    await getStore().deleteDocument(C, 'mem-theirs');
    await pushToRemote();
    expect(await repushHoldActive()).toBe(false);
    expect(await listHeldDocs()).toEqual([]);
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
