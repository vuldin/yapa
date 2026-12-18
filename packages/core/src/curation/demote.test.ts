import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setConfig, resetConfig, createConfig, SALIENCE_FLOOR } from '../config.js';
import { setStore, resetStore, createLocalStore, getDocumentsByIds, getStore } from '../store/index.js';
import { storeMemory } from '../memory/store.js';
import { isOutdated } from '../memory/outdated.js';
import { createTask } from '../tasks/create.js';
import { addDependency } from '../tasks/dependencies.js';
import { completeTask, updateTask } from '../tasks/update.js';
import { linkMemoryToTasks } from '../memory/links.js';
import { candidateKey, demotionSweep, findDemotionCandidates, parseDemotionVerdict } from './demote.js';
import { decideCandidate, demoteForCandidate } from './candidates.js';
import { queryDocuments } from '../store/index.js';

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-demote-'));
  setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_IMPACT_ENABLED: 'false' }));
  setStore(createLocalStore(dir));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  resetStore();
  resetConfig();
});

/** Store a memory with a given creation time (seconds). */
async function memory(collection: string, text: string, at: number, extra: Record<string, any> = {}): Promise<string> {
  const id = (await storeMemory(text, { collection, salience: 2, ...(extra.kind ? { typed: { kind: extra.kind, status: extra.status } } : {}) })).ids[0];
  const [d] = await getDocumentsByIds(collection, [id]);
  await getStore().updateDocument(collection, id, { ...d.metadata, created_at: at, updated_at: at, origin_user: 'tester' });
  return id;
}

const DOR = { status: 'pending' as const, value: 'v', acceptance: 'a', size_hint: '<= 1 day' };

describe('automatic demotion sweep (vuldin-770)', () => {
  it('demotes a typed finding a newer memory says was fixed, and keeps what the model keeps', async () => {
    const C = 'project-acme-demote';
    const old = await memory(C, 'Finding: the billing export job fails on leap days because of a date bug', 1_000, { kind: 'finding', status: 'open' });
    const keep = await memory(C, 'The billing export job runs nightly at 02:00', 1_001);
    const fix = await memory(C, 'The billing export leap-day date bug was fixed; the export job no longer fails on leap days', 2_000);

    const cands = await findDemotionCandidates(C, { since: 1_500 });
    const forOld = cands.find(c => c.older.id === old);
    expect(forOld?.newer.map(n => n.id)).toContain(fix);

    const judged: string[] = [];
    const call = async (o: { messages: Array<{ role: string; content: string }> }) => {
      const user = o.messages[1].content;
      judged.push(user);
      return user.includes(`ID: ${old}`)
        ? JSON.stringify({ verdict: 'outdated', newer_id: fix, reason: 'the leap-day bug was fixed' })
        : JSON.stringify({ verdict: 'current', reason: 'still true' });
    };
    const stats = await demotionSweep({ collection: C, since: 1_500, call: call as any });
    expect(stats.demotedIds).toEqual([old]);
    const [d] = await getDocumentsByIds(C, [old]);
    expect(d.metadata).toMatchObject({ outdated: true, outdated_replaced_by: fix, outdated_by: 'yapa:demotion-sweep', salience: SALIENCE_FLOOR, kind: 'finding' });
    expect(isOutdated((await getDocumentsByIds(C, [keep]))[0].metadata)).toBe(false);
    expect(stats.keptKeys.length).toBe(stats.kept);
    // A kept judgement is not repeated when its key is remembered.
    const again = await findDemotionCandidates(C, { since: 1_500, skipKeys: new Set(stats.keptKeys) });
    expect(again.every(c => !stats.keptKeys.includes(candidateKey(c)))).toBe(true);
  });

  it('gives a memory that names a task completed since the last run that task and its evidence', async () => {
    const C = 'project-acme-demote-task';
    const task = await createTask('Fix the leap-day export bug', DOR, C);
    const old = await memory(C, `Finding: exports fail on leap days; tracked as ${task}`, 1_000, { kind: 'finding', status: 'open' });
    await updateTask(task, { status: 'verifying', evidence: 'regression test for Feb 29 passes' }, { session: 's' });
    await completeTask(task, undefined, { session: 's' }, {}, { evidence: 'regression test for Feb 29 passes' });
    const cands = await findDemotionCandidates(C, { since: 1_500 });
    const c = cands.find(x => x.older.id === old);
    expect(c?.newer.find(n => n.id === task)?.content).toContain('regression test for Feb 29 passes');

    const call = async () => JSON.stringify({ verdict: 'outdated', newer_id: task, reason: 'the bug was fixed' });
    await demotionSweep({ collection: C, since: 1_500, call: call as any });
    const [d] = await getDocumentsByIds(C, [old]);
    expect(d.metadata.outdated).toBe(true);
    expect(d.metadata.outdated_reason).toBe(`the bug was fixed (${task})`);
    expect(d.metadata.outdated_replaced_by ?? '').toBe('');
  });

  it('never demotes pinned or teammates\' memories, and keeps a memory on an unknown or unparseable verdict', async () => {
    const C = 'project-acme-demote-guard';
    const pinned = await memory(C, 'The staging cluster lives in us-east-1', 1_000);
    const [p] = await getDocumentsByIds(C, [pinned]);
    await getStore().updateDocument(C, pinned, { ...p.metadata, pinned: true });
    const theirs = await memory(C, 'The staging cluster uses three brokers', 1_001);
    const [t] = await getDocumentsByIds(C, [theirs]);
    await getStore().updateDocument(C, theirs, { ...t.metadata, origin_user: 'alex' });
    await memory(C, 'The staging cluster moved to us-west-2 and now uses five brokers', 2_000);
    const cands = await findDemotionCandidates(C, { since: 1_500 });
    expect(cands.map(c => c.older.id)).not.toContain(pinned);
    expect(cands.map(c => c.older.id)).not.toContain(theirs);

    expect(parseDemotionVerdict('{"verdict":"outdated","newer_id":"mem-nope","reason":"x"}', { newer: [] }).verdict).toBe('current');
    expect(parseDemotionVerdict('{"verdict":"outdated","newer_id":"m1","reason":""}', { newer: [{ id: 'm1', content: '', metadata: {} }] }).verdict).toBe('current');
    expect(() => parseDemotionVerdict('no json here', { newer: [] })).toThrow();
  });
});

describe('completing a task resolves the findings that led to it (vuldin-770)', () => {
  it('resolves open findings linked before work started, not ones recorded during or with the completion', async () => {
    const C = 'project-acme-resolve-linked';
    const before = (await storeMemory('Finding: the importer drops rows with empty ids', { collection: C, typed: { kind: 'finding', status: 'open' } })).ids[0];
    const task = await createTask('Fix the importer dropping rows', DOR, C);
    await linkMemoryToTasks(before, [task]);
    await new Promise(r => setTimeout(r, 1100));
    await updateTask(task, { status: 'in_progress' }, { session: 's' });
    await new Promise(r => setTimeout(r, 1100));
    const during = (await storeMemory('Finding: the exporter has the same empty-id problem', { collection: C, typed: { kind: 'finding', status: 'open', task_ids: [task] } })).ids[0];
    await updateTask(task, { status: 'verifying', evidence: 'importer keeps empty-id rows' }, { session: 's' });
    const r = await completeTask(task, undefined, { session: 's' }, {
      learned: [{ content: 'Finding: a third importer path still drops rows', kind: 'finding', status: 'open' }],
    }, { evidence: 'importer keeps empty-id rows' });
    expect(r.resolvedFindings).toEqual([before]);
    expect((await getDocumentsByIds(C, [before]))[0].metadata).toMatchObject({ status: 'resolved', disposition: 'task' });
    expect((await getDocumentsByIds(C, [during]))[0].metadata.status).toBe('open');
    const recorded = r.recorded!.memories[0];
    expect((await getDocumentsByIds(C, [recorded]))[0].metadata.status).toBe('open');
  });
});

describe('capture marks a typed memory a new candidate updates as outdated (vuldin-770)', () => {
  it('stores the update beside it and points the typed memory at it', async () => {
    const C = 'project-acme-capture-demote';
    const finding = (await storeMemory('Finding: the nightly backup job writes to the us-east-1 bucket', { collection: C, typed: { kind: 'finding', status: 'open' } })).ids[0];
    const candidate = { content: 'The nightly backup job now writes to the us-west-2 bucket', tags: [], salience: 1, sector: 'semantic' as const, rationale: 'r' };
    const decision = await decideCandidate(C, candidate, 0.6, {
      queryDocuments,
      resolveConflict: (async () => ({ action: 'supersede', targetId: finding, rationale: 'the bucket moved to us-west-2' })) as any,
      log: () => {},
    });
    expect(decision).toMatchObject({ action: 'add', demotes: finding });
    const stored = (await storeMemory(decision.content, { collection: C })).ids;
    expect(await demoteForCandidate(C, decision, stored, () => {})).toBe(true);
    const [d] = await getDocumentsByIds(C, [finding]);
    expect(d.metadata).toMatchObject({ outdated: true, outdated_replaced_by: stored[0], outdated_by: 'yapa:capture', outdated_reason: 'the bucket moved to us-west-2', kind: 'finding' });
  });
});
