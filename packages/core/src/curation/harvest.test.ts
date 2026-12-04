import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setConfig, resetConfig, createConfig } from '../config.js';
import { setStore, resetStore, createLocalStore, getDocumentsByFilter, getDocumentsByIds, getStore } from '../store/index.js';
import { storeMemory } from '../memory/store.js';
import { SUMMARY_EXTRACTOR_SYSTEM_PROMPT } from './extractor.js';
import { applyHarvestPlan, harvestSummary, splitSummaryWindows, type HarvestPlanFile } from './harvest.js';
import type { LLMRequestOptions } from './provider.js';

const C = 'project-acme';
const dirs: string[] = [];

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'yapa-harvest-'));
  dirs.push(dir);
  setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_DEVICE_ID: 'dev-A' }));
  setStore(createLocalStore(dir));
});
afterAll(() => {
  resetStore();
  resetConfig();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const FIXTURE = `# Conversation compaction summary

This session is being continued from a previous conversation.

1. Primary Request and Intent:
   The user said: "please check why the acme importer stalls, and don't use the old script".

2. Key Technical Concepts:
   - The acme importer stalls when its batch size exceeds 500 rows: the upstream API caps a page at 500.
   - Acme's staging cluster runs three brokers.

3. Errors and fixes:
   - Called the search tool with a wrong parameter name; retried with the right one.
   - Read /home/someone/scratch/notes.txt.

4. Pending Tasks:
   - Open a PR with the batch size fix.

5. Current Work:
   Editing importer.ts line 42.
`;

async function summary(text = FIXTURE, meta: Record<string, any> = {}): Promise<{ id: string; ids: string[] }> {
  const body = text.startsWith('# Conversation') ? text : `# Conversation compaction summary\n\n${text}`;
  const { ids } = await storeMemory(body, {
    collection: C, tags: ['compaction', 'journal'], sector: 'episodic', salience: 1.5,
    metadata: { source: 'compaction', session_id: 'sess-1', harvest: 'pending', harvest_attempts: 0, ...meta },
  });
  return { id: ids.length > 1 ? ids[0].replace(/-0$/, '') : ids[0], ids };
}

const durable = [
  { content: 'The acme importer stalls when its batch size exceeds 500 rows, because the upstream API caps a page at 500.', tags: ['importer'], sector: 'semantic', salience: 3, kind: 'finding', rationale: 'root cause' },
  { content: 'The acme staging cluster runs three brokers.', tags: ['cluster'], sector: 'semantic', salience: 2, rationale: 'config' },
];

/** A fake model: the extractor gets `extract`, the resolver `resolve`. Records every request. */
function model(extract: () => unknown[] | Error, resolve: () => object = () => ({ action: 'add', rationale: 'distinct' })) {
  const calls: LLMRequestOptions[] = [];
  const call = async (o: LLMRequestOptions) => {
    calls.push(o);
    if (o.messages[0].content === SUMMARY_EXTRACTOR_SYSTEM_PROMPT) {
      const r = extract();
      if (r instanceof Error) throw r;
      return JSON.stringify(r);
    }
    return JSON.stringify(resolve());
  };
  return { call, calls, extractCalls: () => calls.filter(c => c.messages[0].content === SUMMARY_EXTRACTOR_SYSTEM_PROMPT) };
}

const harvested = async () => (await getDocumentsByFilter(C, { source: 'summary-harvest' }, 100));

describe('splitSummaryWindows', () => {
  it('keeps a short summary whole, and cuts a long one at sections, then paragraphs, then lines', () => {
    expect(splitSummaryWindows('short')).toEqual(['short']);
    expect(splitSummaryWindows('  \n ')).toEqual([]);
    const sections = Array.from({ length: 6 }, (_, i) => `${i + 1}. Section ${i}:\n${`fact ${i} `.repeat(40)}\n`).join('\n');
    const windows = splitSummaryWindows(sections, 800);
    expect(windows.join('')).toBe(sections);
    expect(windows.every(w => w.length <= 800)).toBe(true);
    expect(windows.slice(1).every(w => /^\d\. Section/.test(w))).toBe(true);

    const paragraphs = Array.from({ length: 10 }, (_, i) => `Paragraph ${i} ${'x'.repeat(150)}`).join('\n\n');
    const p = splitSummaryWindows(paragraphs, 500);
    expect(p.join('')).toBe(paragraphs);
    expect(p.every(w => w.length <= 500 && w.trimStart().startsWith('Paragraph'))).toBe(true);

    const oneLine = 'y'.repeat(1200);
    expect(splitSummaryWindows(oneLine, 500).map(w => w.length)).toEqual([500, 500, 200]);
  });
});

describe('harvestSummary', () => {
  it('sends the summary (without its header) to the summary extractor and stores only what it returns, with provenance', async () => {
    const s = await summary();
    const m = model(() => durable);
    const r = await harvestSummary(C, s.id, { call: m.call });
    expect(r).toMatchObject({ state: 'done', windows: 1, candidates: 2, stored: 2, skipped: 0 });

    const [req] = m.extractCalls();
    const user = req.messages[1].content;
    expect(user).toContain('[SESSION SUMMARY, PART 1 OF 1]');
    expect(user).not.toContain('# Conversation compaction summary');
    expect(SUMMARY_EXTRACTOR_SYSTEM_PROMPT).toMatch(/NEVER copy a credential/);
    expect(SUMMARY_EXTRACTOR_SYSTEM_PROMPT).toMatch(/Session bookkeeping/);

    const docs = await harvested();
    expect(docs.map(d => d.content).sort()).toEqual(durable.map(d => d.content).sort());
    for (const d of docs) {
      expect(d.metadata).toMatchObject({ source: 'summary-harvest', harvested_from: s.id, session_id: 'sess-1', extractor_prompt_version: 'summary-v1', is_synced: false });
      expect(d.metadata.tags).toContain('auto-capture');
      expect(d.metadata.salience).toBeLessThanOrEqual(2); // clamped to CAPTURE_MAX_SALIENCE
      expect(d.content).not.toMatch(/user said|scratch|search tool|importer\.ts/);
    }
    expect(docs.find(d => d.content.includes('stalls'))!.metadata.kind).toBe('finding');

    const [sum] = await getDocumentsByIds(C, [s.id]);
    expect(sum.metadata).toMatchObject({ harvest: 'done', harvest_attempts: 1, harvest_prompt_version: 'summary-v1' });
    expect(sum.metadata.harvested_ids.sort()).toEqual(docs.map(d => d.id).sort());
    expect(typeof sum.metadata.harvested_at).toBe('number');

    // Done: a second harvest does nothing.
    expect((await harvestSummary(C, s.id, { call: m.call })).stored).toBe(0);
    expect(m.extractCalls()).toHaveLength(1);
  });

  it('skips a fact an existing memory already holds (the resolver decides), never matching the raw summary itself', async () => {
    await storeMemory('The acme staging cluster runs three brokers.', { collection: C });
    const s = await summary();
    const seen: string[][] = [];
    const m = model(() => [durable[1]], () => ({ action: 'skip', rationale: 'same fact' }));
    const call = async (o: LLMRequestOptions) => {
      if (o.messages[0].content !== SUMMARY_EXTRACTOR_SYSTEM_PROMPT) seen.push([...o.messages[1].content.matchAll(/ID: (\S+)/g)].map(x => x[1]));
      return m.call(o);
    };
    const r = await harvestSummary(C, s.id, { call });
    expect(r).toMatchObject({ state: 'done', stored: 0, skipped: 1 });
    expect(seen.flat()).not.toContain(s.id);
    expect(await harvested()).toEqual([]);
  });

  it('goes pending -> failed (attempts counted, error kept) -> done', async () => {
    const s = await summary();
    let down = true;
    const m = model(() => (down ? new Error('model unavailable') : durable));
    const r1 = await harvestSummary(C, s.id, { call: m.call, now: 1000 });
    expect(r1).toMatchObject({ state: 'failed', error: 'model unavailable' });
    let [sum] = await getDocumentsByIds(C, [s.id]);
    expect(sum.metadata).toMatchObject({ harvest: 'failed', harvest_attempts: 1, harvest_attempted_at: 1000, harvest_error: 'model unavailable' });

    down = false;
    const r2 = await harvestSummary(C, s.id, { call: m.call, now: 5000 });
    expect(r2.state).toBe('done');
    [sum] = await getDocumentsByIds(C, [s.id]);
    expect(sum.metadata).toMatchObject({ harvest: 'done', harvest_attempts: 2, harvested_at: 5000 });
    expect(sum.metadata.harvest_error).toBeUndefined();
  });

  it('stays failed when a candidate could not be stored', async () => {
    const s = await summary();
    const m = model(() => durable);
    const r = await harvestSummary(C, s.id, { call: m.call }, { storeMemory: async () => { throw new Error('disk full'); } });
    expect(r).toMatchObject({ state: 'failed', error: 'disk full' });
    expect((await getDocumentsByIds(C, [s.id]))[0].metadata.harvest).toBe('failed');
  });

  it('harvests a long, chunked summary window by window and marks every chunk', async () => {
    const long = Array.from({ length: 8 }, (_, i) => `${i + 1}. Section ${i}:\n${`The acme service ${i} detail. `.repeat(70)}\n`).join('\n');
    const s = await summary(long);
    expect(s.ids.length).toBeGreaterThan(1);
    const m = model(() => []);
    const r = await harvestSummary(C, s.ids[2], { call: m.call });
    expect(r.summary_id).toBe(s.id);
    expect(r.windows).toBeGreaterThan(1);
    expect(m.extractCalls()).toHaveLength(r.windows);
    const chunks = await getDocumentsByFilter(C, { parent_id: s.id }, 100);
    expect(chunks.every(c => c.metadata.harvest === 'done')).toBe(true);
  });

  it('dry run writes nothing; a reviewed plan writes only its entries, as edited, and marks the summary done', async () => {
    const s = await summary();
    const m = model(() => durable);
    const dry = await harvestSummary(C, s.id, { call: m.call, dryRun: true });
    expect(dry.plan).toHaveLength(2);
    expect(dry.plan![0]).toMatchObject({ summary_id: s.id, collection: C, decision: { action: 'add' } });
    expect(await harvested()).toEqual([]);
    expect((await getDocumentsByIds(C, [s.id]))[0].metadata.harvest).toBe('pending');

    const plan: HarvestPlanFile = {
      version: 1, created_at: 0,
      summaries: [{ collection: C, id: s.id, windows: 1 }],
      candidates: [{ ...dry.plan![1], content: 'The acme staging cluster runs three brokers (reviewed).' }],
    };
    const r = await applyHarvestPlan(plan);
    expect(r).toMatchObject({ done: [s.id], stored: 1 });
    const docs = await harvested();
    expect(docs.map(d => d.content)).toEqual(['The acme staging cluster runs three brokers (reviewed).']);
    expect(docs[0].metadata.harvest_reviewed).toBe(true);
    expect((await getDocumentsByIds(C, [s.id]))[0].metadata).toMatchObject({ harvest: 'done', harvested_ids: [docs[0].id] });
    expect((await applyHarvestPlan(plan)).skipped).toEqual([{ id: s.id, reason: 'already harvested' }]);
  });

  it('a reviewed plan marks a summary done even when the user removed every candidate (nothing to keep)', async () => {
    const s = await summary(FIXTURE, { harvest: 'backlog' });
    const m = model(() => durable);
    const dry = await harvestSummary(C, s.id, { call: m.call, dryRun: true });
    expect(dry.state).toBe('backlog');
    const r = await applyHarvestPlan({ version: 1, created_at: 0, summaries: [{ collection: C, id: s.id, windows: 1 }], candidates: [] });
    expect(r).toMatchObject({ done: [s.id], stored: 0 });
    expect((await getDocumentsByIds(C, [s.id]))[0].metadata).toMatchObject({ harvest: 'done', harvested_ids: [] });
    expect(await harvested()).toEqual([]);
  });

  it('recognizes a legacy summary without a source, but not a note that is only tagged compaction', async () => {
    const { ids: [legacy] } = await storeMemory('# Conversation compaction summary\n\nAcme runs three brokers.', { collection: C, tags: ['compaction', 'journal'] });
    const { ids: [note] } = await storeMemory('Log compaction in tiered storage is on the roadmap.', { collection: C, tags: ['tiered-storage', 'compaction', 'roadmap'] });
    const m = model(() => [durable[1]]);
    expect((await harvestSummary(C, legacy, { call: m.call })).state).toBe('done');
    expect((await getDocumentsByIds(C, [legacy]))[0].metadata.source).toBe('compaction');
    await expect(harvestSummary(C, note, { call: m.call })).rejects.toThrow(/not a session summary/);
    expect((await getStore().getDocumentsByIds(C, [note]))[0].metadata.source).toBeUndefined();
  });
});

describe('applying a reviewed plan', () => {
  const entry = (summaryId: string, content: string) => ({
    summary_id: summaryId, collection: C, content, candidate_content: content, tags: ['brokers'], sector: 'semantic' as const,
    salience: 2, rationale: 'config', decision: { action: 'add' as const }, nearest: null,
  });
  const plan = (summaries: string[], candidates: ReturnType<typeof entry>[]): HarvestPlanFile =>
    ({ version: 1, created_at: 0, summaries: summaries.map(id => ({ collection: C, id, windows: 1 })), candidates });

  it('stores a fact repeated across summaries (or twice in one) once', async () => {
    const a = await summary(FIXTURE, { harvest: 'backlog' });
    const b = await summary(`${FIXTURE}\nAnother session.`, { harvest: 'backlog' });
    const fact = 'The acme staging cluster runs three brokers.';
    const r = await applyHarvestPlan(plan([a.id, b.id], [entry(a.id, fact), entry(a.id, `${fact} `), entry(b.id, fact.toUpperCase())]));
    expect(r).toMatchObject({ done: [a.id, b.id], stored: 1, duplicates: 1 });
    expect((await harvested()).map(d => d.content)).toEqual([fact]);
  });

  it('decides each entry against the live store again (a near duplicate goes to the resolver)', async () => {
    await storeMemory('The acme staging cluster has three brokers.', { collection: C });
    const a = await summary(FIXTURE, { harvest: 'backlog' });
    const m = model(() => [], () => ({ action: 'skip', rationale: 'same fact' }));
    const r = await applyHarvestPlan(plan([a.id], [entry(a.id, 'The acme staging cluster runs three brokers.')]), {}, { call: m.call });
    expect(r).toMatchObject({ done: [a.id], stored: 0, duplicates: 1 });
    expect(m.calls).toHaveLength(1);
  });

  it('is safe to apply again after a partial failure, and a failed backlog summary stays in the review queue', async () => {
    const a = await summary(FIXTURE, { harvest: 'backlog' });
    let failNext = true;
    const flaky = async (content: string, opts: any) => {
      if (content.startsWith('Second') && failNext) { failNext = false; throw new Error('disk full'); }
      return storeMemory(content, opts);
    };
    const p = plan([a.id], [entry(a.id, 'First acme fact: the gateway times out after 30 s.'), entry(a.id, 'Second acme fact: deploys run on Tuesdays.')]);
    const r1 = await applyHarvestPlan(p, { storeMemory: flaky as any });
    expect(r1).toMatchObject({ done: [], stored: 1 });
    expect((await getDocumentsByIds(C, [a.id]))[0].metadata).toMatchObject({ harvest: 'backlog', harvest_error: 'disk full' });

    const r2 = await applyHarvestPlan(p, { storeMemory: flaky as any });
    expect(r2).toMatchObject({ done: [a.id], stored: 1, duplicates: 1 });
    expect((await harvested()).map(d => d.content).sort()).toEqual(['First acme fact: the gateway times out after 30 s.', 'Second acme fact: deploys run on Tuesdays.']);
  });

  it('a direct harvest of a backlog summary that fails stays backlog in review mode, failed in auto mode', async () => {
    const a = await summary(FIXTURE, { harvest: 'backlog' });
    const down = model(() => new Error('model unavailable'));
    expect((await harvestSummary(C, a.id, { call: down.call })).state).toBe('backlog');
    expect((await getDocumentsByIds(C, [a.id]))[0].metadata).toMatchObject({ harvest: 'backlog', harvest_error: 'model unavailable', harvest_attempts: 1 });
    setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_DEVICE_ID: 'dev-A', YAPA_SUMMARY_HARVEST_BACKLOG: 'auto' }));
    expect((await harvestSummary(C, a.id, { call: down.call })).state).toBe('failed');
  });

  it('asks for up to 15 candidates per window, and a rerun never stores the same candidate twice', async () => {
    const a = await summary();
    const m = model(() => durable);
    let seenMax = 0;
    const extract = async (i: any, o: any) => { seenMax = o.maxMemories; return (await import('./extractor.js')).extractSummaryMemories(i, { ...o, call: m.call }); };
    const r1 = await harvestSummary(C, a.id, { call: m.call }, { extractSummaryMemories: extract, storeMemory: async (c: string, o: any) => { if (c.includes('brokers')) throw new Error('x'); return storeMemory(c, o); } });
    expect(r1).toMatchObject({ state: 'failed', stored: 1 });
    expect(seenMax).toBe(15);
    const r2 = await harvestSummary(C, a.id, { call: m.call }, { extractSummaryMemories: extract });
    expect(r2).toMatchObject({ state: 'done', stored: 1, skipped: 1 });
    expect(await harvested()).toHaveLength(2);
  });
});
