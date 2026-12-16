import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setConfig, resetConfig, createConfig } from '../config.js';
import { setStore, resetStore, createLocalStore, getStore, getDocumentsByIds } from '../store/index.js';
import { setSyncBackend, type SyncBackend } from './backend.js';
import { countUnpushed, pushToRemote } from './push.js';
import { getSyncPullTimestamp, updateSyncPullTimestamp } from './sentinel.js';
import { repush, RepushRefusedError } from './repush.js';

const C = 'project-acme';
let dir: string;
let pushed: string[] = [];

const stub = (): SyncBackend => ({
  kind: 'postgres', target: 'stub',
  pull: async () => ({ documents: [], deletions: [], hasMore: false }) as any,
  upsertMany: async (docs: Array<{ id: string }>) => { pushed.push(...docs.map(d => d.id)); return docs.map(() => ({ ok: true, similar: [] })); },
  delete: async (ids: string[]) => ids.length,
  collections: async () => [], collectionsForUser: async () => [], collectionsByIds: async () => new Map(), ownersByIds: async () => new Map(),
  createdAt: async () => undefined, maxTaskNumber: async () => 0, similar: async () => [], addRelatedIds: async () => {},
  health: async () => ({ ok: true }), prepare: async () => {},
}) as unknown as SyncBackend;

function configure(env: Record<string, string> = {}) {
  setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_DEVICE_ID: 'dev-A', YAPA_SYNC_ENABLED: 'true', YAPA_SYNC_DATABASE_URL: 'postgres://u:p@127.0.0.1:9/db', YAPA_LOCAL_COORD_DIR: join(dir, 'coord'), ...env }));
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-summary-sync-'));
  configure();
  setStore(createLocalStore(join(dir, 'store')));
  setSyncBackend(stub());
  pushed = [];
  for (const c of [C, 'private-notes', 'global']) await getStore().createCollection(c);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  setSyncBackend(undefined);
  resetStore();
  resetConfig();
});

const HEADER = '# Conversation compaction summary\n\n';
const add = (id: string, content: string, md: Record<string, any> = {}, c = C) =>
  getStore().addDocument(c, id, content, { type: 'memory', username: 'tester', created_at: 1_700_000_000, is_synced: false, ...md });

async function seed() {
  await add('mem-fact', 'The acme cluster runs three brokers.');
  await add('mem-sum', `${HEADER}Session text.`, { source: 'compaction', tags: ['compaction', 'journal'], harvest: 'done' });
  for (let i = 0; i < 3; i++) await add(`mem-leg-${i}`, i ? `part ${i}` : `${HEADER}part 0`, { tags: 'compaction,journal', parent_id: 'mem-leg', chunk_index: i, ...(i ? {} : { is_synced: true }) });
  await add('mem-tagged', 'Log compaction is on the roadmap.', { tags: ['tiered-storage', 'compaction', 'roadmap'] });
}

describe('raw session summaries stay local', () => {
  it('push leaves out summaries, legacy chunks included, but not a note merely tagged compaction', async () => {
    await seed();
    expect(await countUnpushed()).toBe(2);
    await pushToRemote();
    expect(pushed.sort()).toEqual(['mem-fact', 'mem-tagged']);
    // Not left marked for push either (pushMark): normalization drops the stale flag.
    const [sum] = await getDocumentsByIds(C, ['mem-sum']);
    expect(sum.metadata.is_synced).toBeUndefined();
  });

  it('pushes them when SYNC_SESSION_SUMMARIES is on', async () => {
    configure({ YAPA_SYNC_SESSION_SUMMARIES: 'true' });
    await seed();
    await pushToRemote();
    expect(pushed.sort()).toEqual(['mem-fact', 'mem-leg-1', 'mem-leg-2', 'mem-sum', 'mem-tagged']);
  });
});

describe('repush', () => {
  async function synced() {
    await add('mem-fact', 'The acme cluster runs three brokers.', { is_synced: true, related_ids: ['old-remote-doc'], sync_rejected: 'secret', sync_rejected_fp: 'x' });
    await add('tester-1', 'Upgrade the acme brokers', { type: 'task', is_synced: true });
    await add('mem-theirs', 'A teammate\'s note.', { origin_user: 'dana', is_synced: true });
    await add('mem-sum', `${HEADER}Session text.`, { source: 'compaction', tags: ['compaction', 'journal'], harvest: 'done', is_synced: true });
    await add('mem-draft', 'draft', { type: 'journal_draft', is_synced: true });
    await add('mem-priv', 'private note', { is_synced: true }, 'private-notes');
    await updateSyncPullTimestamp(1_700_000_500);
  }

  it('dry run counts per collection and changes nothing', async () => {
    await synced();
    const r = await repush({ dryRun: true });
    expect(r.collections).toEqual([{ collection: C, docs: 2, others: 1, summaries: 1, unharvested: 0 }]);
    expect((await getDocumentsByIds(C, ['mem-fact']))[0].metadata.is_synced).toBe(true);
    expect(await getSyncPullTimestamp()).toBe(1_700_000_500);
  });

  it('marks your shared docs unsynced, drops the old remote\'s state, resets the pull point and pushes them', async () => {
    await synced();
    const r = await repush();
    expect(r).toMatchObject({ marked: 2, pull_reset: true, remaining: 0 });
    expect(pushed.sort()).toEqual(['mem-fact', 'tester-1']);
    const [fact] = await getDocumentsByIds(C, ['mem-fact']);
    expect(fact.metadata.related_ids ?? []).toEqual([]);
    expect(fact.metadata.sync_rejected).toBeUndefined();
    expect(fact.metadata.is_synced).toBe(true);
    expect(await getSyncPullTimestamp()).toBe(0);
    expect((await getDocumentsByIds('private-notes', ['mem-priv']))[0].metadata.is_synced).toBe(true);
    expect((await getDocumentsByIds(C, ['mem-theirs']))[0].metadata.is_synced).toBe(true);
  });

  it('refuses while a shared summary is not harvested, unless allowed', async () => {
    await synced();
    await add('mem-pending', `${HEADER}Pending session.`, { source: 'compaction', tags: ['compaction', 'journal'] });
    await expect(repush()).rejects.toBeInstanceOf(RepushRefusedError);
    expect(await getSyncPullTimestamp()).toBe(1_700_000_500);
    expect((await repush({ dryRun: true })).unharvested).toBe(1);
    const r = await repush({ allowUnharvested: true });
    expect(r.marked).toBe(2);
    expect(pushed).not.toContain('mem-pending');
    await expect(repush({ collection: 'private-notes' })).rejects.toThrow(/never syncs/);
  });
});
