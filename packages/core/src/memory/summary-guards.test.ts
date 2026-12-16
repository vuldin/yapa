import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setConfig, resetConfig, createConfig } from '../config.js';
import { setStore, resetStore, createLocalStore, getStore, getDocumentsByIds } from '../store/index.js';
import { harvestIsMine, isSessionSummary, normalizeSummaries } from './summaries.js';
import { awaitsHarvest, harvestBacklog, harvestBacklogLine, harvestReviewLine, summariesAwaitingHarvest } from './summary-state.js';
import { sweepExpiredMemories } from './expiry.js';
import { isCuratable } from './curatable.js';
import { sweepDeletedUpstream, purgeDocuments } from './trash.js';
import { forgetMemory, UnharvestedSummaryError } from './forget.js';
import { applyCompaction } from './compact.js';
import { janitorSweep } from '../curation/janitor.js';
import { removeCollection, CollectionDeleteRefusedError } from '../collections/manage.js';

const DAY = 86400;
const NOW = 1_800_000_000;
const OLD = NOW - 400 * DAY;
const C = 'project-acme';
let dir: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-summary-guards-'));
  setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_DEVICE_ID: 'dev-A', YAPA_CONTRADICTION_DISTANCE_THRESHOLD: '2', YAPA_LOCAL_COORD_DIR: join(dir, 'coord') }));
  setStore(createLocalStore(join(dir, 'store')));
  await getStore().createCollection(C);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  resetStore();
  resetConfig();
});

const HEADER = '# Conversation compaction summary\n\n';
const base = { type: 'memory', username: 'tester', salience: 0.1, created_at: OLD, accessed_at: OLD };
const add = (id: string, content: string, md: Record<string, any> = {}) => getStore().addDocument(C, id, content, { ...base, ...md });
const summary = (id: string, md: Record<string, any> = {}) => add(id, `${HEADER}Session ${id}: the acme importer was retuned.`, { source: 'compaction', tags: ['compaction', 'journal'], ...md });
const exists = async (id: string) => (await getDocumentsByIds(C, [id])).length === 1;
const archived = async (id: string) => (await getDocumentsByIds(C, [id]))[0]?.metadata.archived === true;

describe('what a session summary is', () => {
  it('source compaction, or a compaction tag with the summary header (array or comma-separated tags); never the tag alone', () => {
    expect(isSessionSummary({ source: 'compaction' })).toBe(true);
    expect(isSessionSummary({ tags: ['compaction', 'journal'] }, `${HEADER}x`)).toBe(true);
    expect(isSessionSummary({ tags: 'compaction,journal' }, `${HEADER}x`)).toBe(true);
    expect(isSessionSummary({ tags: ['compaction', 'journal'] })).toBe(false);
    expect(isSessionSummary({ tags: 'tiered-storage,compaction,roadmap' }, 'Log compaction is on the roadmap.')).toBe(false);
    expect(isSessionSummary({ tags: ['auto-capture', 'compaction'], source: 'auto-capture' }, 'The compaction feature stores summaries.')).toBe(false);
    expect(isSessionSummary({ tags: ['journal'] }, `${HEADER}x`)).toBe(false);
  });

  it('stamps a legacy chunked summary whole (looking up its first chunk), and leaves a note tagged compaction alone', async () => {
    for (let i = 0; i < 3; i++) await add(`mem-old-${i}`, i === 0 ? `${HEADER}part 0` : `part ${i}`, { tags: 'compaction,journal', parent_id: 'mem-old', chunk_index: i, chunk_total: 3 });
    await add('mem-note', 'Compaction of the log topic is tuned by segment.ms.', { tags: ['tiered-storage', 'compaction', 'roadmap'] });
    const later = await getDocumentsByIds(C, ['mem-old-2', 'mem-note']);
    const out = await normalizeSummaries(C, later);
    expect(out.map(d => d.metadata.source)).toEqual(['compaction', undefined]);
    expect((await getDocumentsByIds(C, ['mem-old-2']))[0].metadata.source).toBe('compaction');
    expect((await getDocumentsByIds(C, ['mem-note']))[0].metadata.source).toBeUndefined();
    const groups = await summariesAwaitingHarvest();
    expect(groups.map(g => g.id)).toEqual(['mem-old']);
    expect(groups[0].docs).toHaveLength(3);
    expect(groups[0].state).toBe('backlog');
    const chunks = await getDocumentsByIds(C, ['mem-old-0', 'mem-old-1', 'mem-old-2']);
    expect(chunks.map(c => c.metadata.harvest)).toEqual(['backlog', 'backlog', 'backlog']);
    expect((await getDocumentsByIds(C, ['mem-note']))[0].metadata.harvest).toBeUndefined();
  });

  it('marks a summary with no harvest state as backlog, never one 1.21 stored as pending', async () => {
    await summary('mem-before');
    await summary('mem-after', { harvest: 'pending' });
    await normalizeSummaries(C, await getDocumentsByIds(C, ['mem-before', 'mem-after']));
    const [before, after] = await getDocumentsByIds(C, ['mem-before', 'mem-after']);
    expect(before.metadata.harvest).toBe('backlog');
    expect(after.metadata.harvest).toBe('pending');
  });
});

// Summaries without a harvest state below are backlog (from before harvesting): they get every protection a pending one gets.
describe('nothing drops a summary before its harvest', () => {
  it('awaits harvest: yours, from this machine, not done; counts it for the status lines', async () => {
    expect(awaitsHarvest({ source: 'compaction', username: 'tester' })).toBe(true);
    expect(awaitsHarvest({ source: 'compaction', username: 'tester', harvest: 'failed' })).toBe(true);
    expect(awaitsHarvest({ source: 'compaction', username: 'tester', harvest: 'done' })).toBe(false);
    expect(awaitsHarvest({ source: 'compaction', origin_user: 'dana' })).toBe(false);
    expect(awaitsHarvest({ source: 'compaction', origin_user: 'tester', origin_device: 'dev-B' })).toBe(true); // protected, held for its own machine
    expect(harvestIsMine({ source: 'compaction', origin_user: 'tester', origin_device: 'dev-B' })).toBe(false);
    expect(awaitsHarvest({ source: 'compaction', username: 'tester', read_only: true })).toBe(false);
    expect(awaitsHarvest({ source: 'compaction', username: 'tester', harvest: 'backlog' })).toBe(true);
    await summary('mem-s1', { harvest: 'pending' });
    await summary('mem-s2', { created_at: OLD + DAY, harvest: 'failed' });
    await summary('mem-s3');
    await summary('mem-s4', { harvest: 'backlog' });
    const b = await harvestBacklog();
    expect(b).toEqual({ count: 2, oldest: OLD, review: 2 });
    expect(harvestBacklogLine(b, NOW)).toBe('2 session summaries not yet harvested (oldest 400 days)');
    expect(harvestReviewLine(b)).toMatch(/^2 session summaries from before 1\.21 are waiting for review: run `yapa memory harvest-summaries --save FILE`/);
    expect(harvestBacklogLine({ count: 0 }, NOW)).toBeUndefined();
    expect(harvestReviewLine({ count: 3 })).toBeUndefined();
  });

  it('expiry and the janitor never touch a summary', async () => {
    await summary('mem-s1');
    await add('mem-legacy', `${HEADER}legacy`, { tags: ['compaction', 'journal'] });
    await add('mem-note', 'an old faded note about acme');
    expect(isCuratable({ ...base, source: 'compaction' })).toBe(false);
    const r = await sweepExpiredMemories(NOW);
    expect(r.candidates.map(c => c.id)).toEqual(['mem-note']);
    expect(await archived('mem-s1')).toBe(false);
    expect(await archived('mem-legacy')).toBe(false);
    const stats = await janitorSweep({ call: async () => '{"action":"skip","rationale":"same"}' });
    expect(await archived('mem-s1')).toBe(false);
    expect(await archived('mem-legacy')).toBe(false);
    expect(stats.pairsConsidered).toBe(0);
  });

  it('compaction_apply skips an unharvested summary but archives a harvested one', async () => {
    await summary('mem-s1');
    await summary('mem-s2', { harvest: 'done' });
    await add('mem-n', 'note');
    const r = await applyCompaction({ collection: C, member_ids: ['mem-s1', 'mem-s2', 'mem-n'], summary: 'rolled up' });
    expect(r.archived_ids.sort()).toEqual(['mem-n', 'mem-s2']);
  });

  it('the trash sweep keeps an unharvested summary deleted upstream', async () => {
    const gone = { archived: true, deleted_upstream: true, deleted_upstream_at: OLD, deleted_upstream_by: 'tester' };
    await summary('mem-s1', gone);
    await summary('mem-s2', { ...gone, harvest: 'done' });
    expect(await sweepDeletedUpstream(NOW)).toBe(1);
    expect(await exists('mem-s1')).toBe(true);
    expect(await exists('mem-s2')).toBe(false);
  });

  it('forget and purge need force for an unharvested summary', async () => {
    await summary('mem-s1');
    await summary('mem-s2');
    await expect(forgetMemory('mem-s1')).rejects.toBeInstanceOf(UnharvestedSummaryError);
    expect(await exists('mem-s1')).toBe(true);
    await forgetMemory('mem-s1', { force: true });
    expect(await exists('mem-s1')).toBe(false);

    const p = await purgeDocuments(['mem-s2']);
    expect(p.unharvested).toEqual([{ id: 'mem-s2', collection: C }]);
    expect(await exists('mem-s2')).toBe(true);
    expect((await purgeDocuments(['mem-s2'], { force: true })).local).toEqual(['mem-s2']);
    expect(await exists('mem-s2')).toBe(false);
  });

  it('a collection holding an unharvested summary is not deleted without confirmation', async () => {
    setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_DEVICE_ID: 'dev-A', YAPA_SYNC_ENABLED: 'true', YAPA_LOCAL_COORD_DIR: join(dir, 'coord') }));
    await summary('mem-s1');
    await expect(removeCollection(C)).rejects.toThrow(/not harvested yet/);
    await expect(removeCollection(C)).rejects.toBeInstanceOf(CollectionDeleteRefusedError);
  });
});

describe('review fixes: delete paths, ownership, legacy neighbours', () => {
  it('task_delete (deleteTask) cannot remove an unharvested summary either', async () => {
    const { deleteTask } = await import('../tasks/delete.js');
    await summary('mem-s1');
    await expect(deleteTask('mem-s1')).rejects.toBeInstanceOf(UnharvestedSummaryError);
    expect(await exists('mem-s1')).toBe(true);
  });

  it('ownership follows the local harvest_device marker, not the origin_device the remote database rewrites', async () => {
    expect(harvestIsMine({ source: 'compaction', username: 'tester', origin_user: 'tester', origin_device: 'dev-B', harvest_device: 'dev-A' })).toBe(true);
    expect(harvestIsMine({ source: 'compaction', username: 'tester', harvest_device: 'dev-B' })).toBe(false);
    // No marker: written here (no origin_user: pull always sets one) is ours; a pulled copy only as our own device's echo.
    expect(harvestIsMine({ source: 'compaction', username: 'tester' })).toBe(true);
    expect(harvestIsMine({ source: 'compaction', username: 'tester', origin_user: 'tester', origin_device: 'dev-A' })).toBe(true);
    expect(harvestIsMine({ source: 'compaction', username: 'tester', origin_user: 'tester' })).toBe(false);
    await summary('mem-s1');
    await summary('mem-s2', { origin_user: 'tester', origin_device: 'dev-B' });
    await normalizeSummaries(C, await getDocumentsByIds(C, ['mem-s1', 'mem-s2']));
    const [a, b] = await getDocumentsByIds(C, ['mem-s1', 'mem-s2']);
    expect(a.metadata.harvest_device).toBe('dev-A');
    expect(b.metadata.harvest_device).toBeUndefined();
  });

  it('keeping a deleted summary keeps it a summary, whole, with its harvest state', async () => {
    const { keepDeletedUpstream } = await import('./trash.js');
    const { chunkText } = await import('../chunking.js');
    const { findDocGroup, joinChunks } = await import('./chunks.js');
    const full = `${HEADER}${'a'.repeat(1800)}${'b'.repeat(400)}`;
    for (const c of chunkText(full)) {
      await add(`mem-k-${c.index}`, c.content, {
        source: 'compaction', tags: ['compaction', 'journal'], parent_id: 'mem-k', chunk_index: c.index, chunk_total: c.total, harvest: 'backlog',
        username: 'dana', origin_user: 'dana', archived: true, deleted_upstream: true, deleted_upstream_at: OLD, deleted_upstream_by: 'dana',
      });
    }
    const r = await keepDeletedUpstream('mem-k-0', C);
    const g = (await findDocGroup(r.id))!;
    expect(joinChunks(g.docs)).toBe(full);
    expect(g.docs[0].metadata).toMatchObject({ source: 'compaction', harvest: 'backlog', harvest_device: 'dev-A' });
    expect(awaitsHarvest(g.docs[0].metadata)).toBe(true);
  });

  it('a legacy summary\'s later chunk is no dedupe neighbour and no recall hit, before any normalization', async () => {
    const { withoutSessionSummaries } = await import('./summaries.js');
    const { decideCandidate } = await import('../curation/candidates.js');
    await add('mem-old-0', `${HEADER}part 0`, { tags: 'compaction,journal', parent_id: 'mem-old', chunk_index: 0 });
    await add('mem-old-1', 'the acme gateway times out', { tags: 'compaction,journal', parent_id: 'mem-old', chunk_index: 1 });
    await add('mem-note', 'the acme gateway times out after 30 s', { tags: ['gateway', 'compaction'] });
    const docs = await getDocumentsByIds(C, ['mem-old-1', 'mem-note']);
    expect((await withoutSessionSummaries(docs, C)).map(d => d.id)).toEqual(['mem-note']);
    const d = await decideCandidate(C, { content: 'the acme gateway times out', tags: [], sector: 'semantic', salience: 1, rationale: '' }, 0.25, {
      queryDocuments: (async () => [{ ...docs[0], distance: 0.01 }]) as any,
      resolveConflict: (async () => { throw new Error('should not be asked'); }) as any,
      log: () => {},
    });
    expect(d).toMatchObject({ action: 'add' });
    expect(d.nearest).toBeUndefined();
  });
});
