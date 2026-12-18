import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setConfig, resetConfig, createConfig } from '../config.js';
import { setStore, resetStore, createLocalStore, getStore, getDocumentsByIds } from '../store/index.js';
import { runDecaySweep, shouldRunDecay, markDecayRun } from './decay.js';

const DAY = 86400;
const NOW = 1_800_000_000;
let dir: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-decay-'));
  setConfig(createConfig({}));
  setStore(createLocalStore(dir));
  await getStore().createCollection('global');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  resetStore();
  resetConfig();
});

const add = (id: string, md: Record<string, any>) =>
  getStore().addDocument('global', id, `memory ${id}`, { type: 'memory', salience: 2, sector: 'episodic', created_at: NOW - 200 * DAY, ...md });
const sal = async (id: string) => (await getDocumentsByIds('global', [id]))[0].metadata.salience;

describe('runDecaySweep (wall-clock)', () => {
  it('decays each memory by the time since it was last decayed', async () => {
    await add('a', { decayed_at: NOW - 7 * DAY });
    await add('b', { decayed_at: NOW - 1 * DAY, sector: 'semantic' });
    await runDecaySweep(NOW);
    expect(await sal('a')).toBeCloseTo(2 * 0.98 ** 7);
    expect(await sal('b')).toBeCloseTo(2 * Math.sqrt(0.98));
  });

  it('leaves pinned memories alone', async () => {
    await add('p', { decayed_at: NOW - 30 * DAY, pinned: true });
    await runDecaySweep(NOW);
    expect(await sal('p')).toBe(2);
  });

  it('is idempotent: an immediate re-run decays nothing more', async () => {
    await add('a', { decayed_at: NOW - 3 * DAY });
    await runDecaySweep(NOW);
    const once = await sal('a');
    await runDecaySweep(NOW);
    expect(await sal('a')).toBeCloseTo(once);
  });

  it('starts legacy memories (no decayed_at) from the previous sweep, never from creation', async () => {
    await markDecayRun(NOW - 2 * DAY);
    await add('legacy', {}); // created 200 days ago
    await runDecaySweep(NOW);
    expect(await sal('legacy')).toBeCloseTo(2 * 0.98 ** 2); // not 0.98^200
  });

  it('falls back to one day when no sweep was ever recorded', async () => {
    await add('legacy', {});
    await runDecaySweep(NOW);
    expect(await sal('legacy')).toBeCloseTo(2 * 0.98);
  });

  it('leaves tasks alone', async () => {
    await getStore().addDocument('global', 't1', 'a task', { type: 'task', salience: 3, decayed_at: NOW - 30 * DAY });
    await runDecaySweep(NOW);
    expect(await sal('t1')).toBe(3);
  });
});

describe('shouldRunDecay', () => {
  it('gates sweeps to once per 24h', async () => {
    expect(await shouldRunDecay(NOW)).toBe(true);
    await markDecayRun(NOW);
    expect(await shouldRunDecay(NOW + DAY - 1)).toBe(false);
    expect(await shouldRunDecay(NOW + DAY + 1)).toBe(true);
  });
});

describe('decay by kind and status (vuldin-881)', () => {
  it('holds standing decisions, open limitations and questions, and fades finished work three times as fast', async () => {
    const week = { decayed_at: NOW - 7 * DAY };
    await add('dec-accepted', { ...week, kind: 'decision', status: 'accepted' });
    await add('dec-needed', { ...week, kind: 'decision', status: 'needed' });
    await add('lim-open', { ...week, kind: 'limitation', status: 'open' });
    await add('q-open', { ...week, kind: 'question', status: 'open' });
    await add('find-open', { ...week, kind: 'finding', status: 'open' });
    await add('find-noaction', { ...week, kind: 'finding', status: 'resolved', disposition: 'no-action' });
    await add('dec-superseded', { ...week, kind: 'decision', status: 'superseded' });
    await add('lim-closed', { ...week, kind: 'limitation', status: 'closed' });
    await add('note', week);
    await runDecaySweep(NOW);
    for (const id of ['dec-accepted', 'dec-needed', 'lim-open', 'q-open']) expect(await sal(id), id).toBe(2);
    for (const id of ['find-open', 'note']) expect(await sal(id), id).toBeCloseTo(2 * 0.98 ** 7);
    for (const id of ['find-noaction', 'dec-superseded', 'lim-closed']) expect(await sal(id), id).toBeCloseTo(2 * 0.98 ** 21);
    // A held memory's anchor still moves: once it is superseded, the held time never counts.
    expect((await getDocumentsByIds('global', ['dec-accepted']))[0].metadata.decayed_at).toBe(NOW);
  });
});

describe('ending what a typed memory was about halves its salience (vuldin-881)', () => {
  it('on resolving a finding or superseding a decision, unless a salience is given', async () => {
    const { storeMemory } = await import('./store.js');
    const { updateMemory } = await import('./update.js');
    const f = (await storeMemory('Finding: the importer drops rows', { collection: 'global', salience: 2, typed: { kind: 'finding', status: 'open' } })).ids[0];
    expect((await updateMemory(f, { status: 'resolved', disposition: 'no-action', disposition_reason: 'not reproducible' })).metadata.salience).toBe(1);
    const d = (await storeMemory('Decision: ship weekly', { collection: 'global', salience: 3, typed: { kind: 'decision', status: 'accepted' } })).ids[0];
    expect((await updateMemory(d, { status: 'superseded' })).metadata.salience).toBe(1.5);
    const e = (await storeMemory('Decision: ship daily', { collection: 'global', salience: 3, typed: { kind: 'decision', status: 'accepted' } })).ids[0];
    expect((await updateMemory(e, { status: 'rejected', salience: 2.5 })).metadata.salience).toBe(2.5);
    // A change that does not end it leaves salience alone.
    const q = (await storeMemory('Question: which region?', { collection: 'global', salience: 2, typed: { kind: 'question', status: 'open' } })).ids[0];
    expect((await updateMemory(q, { note: 'asked again' })).metadata.salience).toBe(2);
  });
});
