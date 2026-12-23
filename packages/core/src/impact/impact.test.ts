import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, getDocumentsByIds, resetStore, setStore, updateDocument } from '../store/index.js';
import { storeMemory } from '../memory/store.js';
import { recallMemory, settleRecallBoosts } from '../memory/recall.js';
import { createTask as createTaskRaw } from '../tasks/create.js';
import { closeTask, completeTask, getTask, updateTask } from '../tasks/update.js';
import { recallReuseMatch, recallReuseWords } from '../memory/reuse.js';
import {
  buildImpactReport,
  coreVersion,
  impactEventFiles,
  impactFile,
  readImpactEvents,
  recordImpact,
  renderFeatureUsageMarkdown,
  renderFeatureUsageText,
  renderImpactMarkdown,
  renderImpactText,
  setImpactContext,
  tokenEquivalents,
} from './index.js';

let root: string;
let storeDir: string;
let impactDir: string;

// These fixtures exercise impact accounting, not the intake gate.
const createTask = (
  title: string,
  options: Parameters<typeof createTaskRaw>[1] = {},
  requested?: string,
) => createTaskRaw(title, {
  status: 'pending', value: 'test value', acceptance: 'test acceptance', size_hint: 'small', ...options,
}, requested);

const env = (extra: Record<string, string> = {}) => ({
  YAPA_USERNAME: 'tester',
  YAPA_IMPACT_ENABLED: 'true',
  YAPA_IMPACT_DIR: impactDir,
  YAPA_LOCAL_STORE_PATH: storeDir,
  YAPA_TASK_VERIFICATION_STRICT: 'false',
  ...extra,
});

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-impact-'));
  storeDir = join(root, 'store');
  impactDir = join(root, 'impact');
  setConfig(createConfig(env()));
  setStore(createLocalStore(storeDir));
  setImpactContext({ host: 'test', version: '9.9.9' });
});

afterAll(async () => {
  await settleRecallBoosts();
  rmSync(root, { recursive: true, force: true });
  resetStore();
  resetConfig();
  setImpactContext(undefined);
});

describe('impact ledger', () => {
  it('reads the core package version even without a host context', () => {
    setImpactContext(undefined);
    expect(coreVersion()).toMatch(/^\d+\.\d+\.\d+/);
    expect(coreVersion()).not.toBe('0.0.0');
    setImpactContext({ host: 'test', version: '9.9.9' });
  });

  it('appends content-free JSONL events in monthly files and reads them back in order', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yapa-impact-ledger-'));
    try {
      setConfig(createConfig(env({ YAPA_IMPACT_DIR: dir })));
      const ts = Date.UTC(2026, 0, 15, 12, 0, 0) / 1000;
      recordImpact({
        kind: 'memory.created',
        collection: 'project-acme',
        source: 'capture',
        chunks: 2,
        chars: 123,
      }, ts);
      recordImpact({ kind: 'task.created', collection: 'project-acme', source: 'agent' }, ts + 10);

      const file = impactFile(ts, dir);
      expect(file.endsWith('events-2026-01.jsonl')).toBe(true);
      const lines = readFileSync(file, 'utf8').trim().split('\n');
      expect(lines).toHaveLength(2);
      const parsed = JSON.parse(lines[0]);
      expect(parsed).toMatchObject({
        v: 1, ts, kind: 'memory.created', host: 'test', version: '9.9.9',
        collection: 'project-acme', source: 'capture', chunks: 2, chars: 123,
      });
      expect(lines[0]).not.toContain('secret memory text');

      const events = readImpactEvents({ dir });
      expect(events.map(e => e.kind)).toEqual(['memory.created', 'task.created']);
      expect(readImpactEvents({ dir, since: ts + 5 }).map(e => e.kind)).toEqual(['task.created']);
      expect(readImpactEvents({ dir, until: ts }).map(e => e.kind)).toEqual(['memory.created']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      setConfig(createConfig(env()));
    }
  });

  it('reads a mid-month window across two monthly event files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yapa-impact-cross-month-'));
    try {
      setConfig(createConfig(env({ YAPA_IMPACT_DIR: dir })));
      const ts = (month: number, day: number): number => Date.UTC(2026, month - 1, day, 12, 0, 0) / 1000;
      recordImpact({ kind: 'task.created', source: 'agent' }, ts(1, 5));
      recordImpact({ kind: 'task.started', source: 'agent' }, ts(1, 20));
      recordImpact({ kind: 'task.closed', resolution: 'done', source: 'agent' }, ts(2, 5));
      recordImpact({ kind: 'task.reopened' }, ts(2, 20));
      recordImpact({ kind: 'task.created', source: 'user' }, ts(3, 1));
      expect(impactEventFiles(dir).map(file => file.slice(file.lastIndexOf('/') + 1))).toEqual([
        'events-2026-01.jsonl', 'events-2026-02.jsonl', 'events-2026-03.jsonl',
      ]);

      const events = readImpactEvents({ dir, since: ts(1, 15), until: ts(2, 15) });
      expect(events.map(e => e.kind)).toEqual(['task.started', 'task.closed']);
      expect(events.map(e => e.ts)).toEqual([ts(1, 20), ts(2, 5)]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      setConfig(createConfig(env()));
    }
  });

  it('never writes task titles, notes/prompt text, memory_ids or waits_on to the JSONL', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yapa-impact-content-'));
    try {
      setConfig(createConfig(env({ YAPA_IMPACT_DIR: dir })));
      const collection = 'project-impact-private';
      const title = 'SECRET TASK TITLE must not reach the ledger';
      const prompt = 'SECRET PROMPT TEXT must not reach the ledger';
      const memoryId = 'mem-secret-linked-memory';
      const waitId = 'user-secret-waits-on';
      const id = await createTask(title, {
        notes: prompt,
        memory_ids: [memoryId],
        waits_on: [waitId],
        created_by_actor: 'agent',
      }, collection);
      await updateTask(id, {
        title: `${title} updated`,
        notes: prompt,
        memory_ids: [memoryId],
        waits_on: [waitId],
      }, { actor: 'agent' });
      const output = impactEventFiles(dir).map(file => readFileSync(file, 'utf8')).join('\n');
      expect(output).not.toContain(title);
      expect(output).not.toContain(prompt);
      expect(output).not.toContain(memoryId);
      expect(output).not.toContain(waitId);
      expect(output).not.toContain('memory_ids');
      expect(output).not.toContain('waits_on');
      expect(output).not.toContain('"title"');
      expect(output).not.toContain('"prompt"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
      setConfig(createConfig(env()));
    }
  });

  it('skips corrupt lines instead of hiding the rest of the ledger', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yapa-impact-corrupt-'));
    try {
      setConfig(createConfig(env({ YAPA_IMPACT_DIR: dir })));
      const ts = Date.UTC(2026, 1, 1) / 1000;
      recordImpact({ kind: 'task.created', source: 'agent' }, ts);
      const file = impactFile(ts, dir);
      writeFileSync(file, readFileSync(file, 'utf8') + 'not json\n{"kind":"bogus"}\n');
      recordImpact({ kind: 'task.closed', resolution: 'done' }, ts + 1);
      const events = readImpactEvents({ dir });
      expect(events.map(e => e.kind)).toEqual(['task.created', 'task.closed']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      setConfig(createConfig(env()));
    }
  });

  it('does not write when measurement is disabled', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yapa-impact-off-'));
    try {
      setConfig(createConfig(env({ YAPA_IMPACT_DIR: dir, YAPA_IMPACT_ENABLED: 'false' })));
      recordImpact({ kind: 'task.created' });
      expect(impactEventFiles(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      setConfig(createConfig(env()));
    }
  });
});

describe('impact report', () => {
  it('aggregates measured tokens, injected context, aux calls, memories and tasks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yapa-impact-report-'));
    try {
      setConfig(createConfig(env({ YAPA_IMPACT_DIR: dir })));
      const base = Date.UTC(2026, 2, 1, 0, 0, 0) / 1000;
      recordImpact({ kind: 'session.usage', model: 'model-a', provider: 'p', tokens: { input: 100, output: 10, cache_read: 1000, cache_write: 100 } }, base);
      recordImpact({ kind: 'session.usage', model: 'model-b', tokens: { input: 50, output: 2 } }, base + 1);
      recordImpact({ kind: 'context.injected', form: 'recall', chars: 234, hits: 2 }, base + 2);
      recordImpact({ kind: 'context.injected', form: 'session_start', chars: 468 }, base + 3);
      recordImpact({ kind: 'aux.call', purpose: 'capture', model: 'model-b', tokens: { input: 30, output: 5 }, ok: true }, base + 4);
      recordImpact({ kind: 'aux.call', purpose: 'resolver', ok: false }, base + 5);
      recordImpact({ kind: 'memory.created', collection: 'c', source: 'capture' }, base + 6);
      recordImpact({ kind: 'memory.recalled', collection: 'c', hits: 2, chars: 234, tokens_est: 100, distances: [0.2, 0.4] }, base + 7);
      recordImpact({ kind: 'task.created', collection: 'c', source: 'agent' }, base + 8);
      recordImpact({ kind: 'task.deduped', collection: 'c' }, base + 9);
      recordImpact({ kind: 'task.closed', collection: 'c', resolution: 'done', source: 'agent', age_seconds: 60 }, base + 10);
      recordImpact({ kind: 'task.closed', collection: 'c', resolution: 'cancelled', source: 'user', age_seconds: 120 }, base + 11);
      recordImpact({ kind: 'task.reopened', collection: 'c' }, base + 12);

      const report = buildImpactReport({ dir, since: base, until: base + 100, now: base + 100 });

      expect(report.window).toMatchObject({ since: base, until: base + 100, days: 100 / 86_400 });
      expect(report.events.total).toBe(13);
      expect(report.tokens.measured).toMatchObject({ input: 150, output: 12, cache_read: 1000, cache_write: 100, calls: 2 });
      expect(report.tokens.measured.equivalents).toBe(Math.round(150 + 100 * 1.25 + 1000 * 0.1 + 12 * 5));
      expect(report.tokens.by_model['model-a'].equivalents).toBe(100 + 100 * 1.25 + 1000 * 0.1 + 10 * 5);
      expect(report.tokens.by_model['model-b'].calls).toBe(1);
      expect(report.yapa_context).toMatchObject({ count: 2, chars: 702, tokens_est: 100 + 468 / 2.34, hits: 2 });
      expect(report.yapa_context.by_form.recall).toMatchObject({ count: 1, chars: 234, tokens_est: 100, hits: 2 });
      expect(report.yapa_context.by_form.session_start.tokens_est).toBe(Math.round(468 / 2.34));
      expect(report.aux).toMatchObject({ calls: 2, failures: 1 });
      expect(report.aux.by_purpose.capture).toMatchObject({ calls: 1, failures: 0, equivalents: 30 + 5 * 5 });
      expect(report.aux.by_purpose.resolver).toMatchObject({ calls: 1, failures: 1, equivalents: 0 });
      expect(report.memories).toMatchObject({
        created: 1, created_by_source: { capture: 1 },
        recall_events: 1, recall_hits: 2, recall_tokens_est: 100, avg_hits_per_recall: 2,
      });
      expect(report.tasks).toMatchObject({
        created: 1, created_by_source: { agent: 1 }, deduped: 1, closed: 2,
        closed_by_resolution: { done: 1, cancelled: 1 }, reopened: 1, median_close_seconds: 90,
      });

      const text = renderImpactText(report);
      expect(text).toContain('Tokens (measured by the host)');
      expect(text).toContain('YAPA context injected');
      expect(text).toContain('Memories');
      expect(text).toContain('Tasks');
      expect(text).toContain('capture 1');
      const md = renderImpactMarkdown(report);
      expect(md).toContain('# YAPA impact:');
      expect(md).toContain('| Session prompt tokens |');
      expect(md).toContain('## Memories');
    } finally {
      rmSync(dir, { recursive: true, force: true });
      setConfig(createConfig(env()));
    }
  });

  it('renders an honest empty report when nothing was recorded', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yapa-impact-empty-'));
    try {
      const report = buildImpactReport({ dir, since: 100, until: 200, now: 200 });
      expect(report.events.total).toBe(0);
      expect(renderImpactText(report)).toContain('No impact events');
      expect(renderImpactMarkdown(report)).toContain('No impact events');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not warn when the ledger directory has not been created yet', () => {
    const dir = join(root, 'impact-not-created-yet');
    const report = buildImpactReport({ dir, since: 100, until: 200, now: 200 });
    expect(report.ledger.error).toBeUndefined();
    expect(renderImpactText(report)).not.toContain('Impact ledger warning');
    expect(renderImpactText(report)).toContain('No impact events');
  });

  it('reports a ledger directory that cannot be read instead of calling it empty', () => {
    const file = join(root, 'impact-ledger-is-a-file');
    writeFileSync(file, 'not a directory');
    try {
      const report = buildImpactReport({ dir: file, since: 100, until: 200, now: 200 });
      expect(report.events.total).toBe(0);
      expect(report.ledger.error).toMatch(/could not be read/i);
      expect(renderImpactText(report)).toContain('Impact ledger warning');
      expect(renderImpactMarkdown(report)).toContain('Impact ledger warning');
    } finally {
      rmSync(file, { force: true });
    }
  });

  it('reports an unwritable ledger directory and malformed ledger lines', () => {
    if (process.getuid?.() === 0) return;
    const dir = mkdtempSync(join(tmpdir(), 'yapa-impact-unwritable-'));
    const at = Date.UTC(2026, 11, 5, 12, 0, 0) / 1000;
    try {
      chmodSync(dir, 0o500);
      const unwritable = buildImpactReport({ dir, since: 100, until: 200, now: 200 });
      expect(unwritable.ledger.error).toMatch(/not writable/i);
      expect(renderImpactText(unwritable)).toContain('Impact ledger warning');
    } finally {
      chmodSync(dir, 0o700);
    }
    try {
      writeFileSync(impactFile(at, dir), 'not json\n');
      const malformed = buildImpactReport({ dir, since: at - 10, until: at + 10, now: at + 10 });
      expect(malformed.ledger.lines_skipped).toBe(1);
      expect(renderImpactText(malformed)).toContain('malformed ledger line');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('filters events before since even when they share the selected month file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yapa-impact-since-edge-'));
    try {
      setConfig(createConfig(env({ YAPA_IMPACT_DIR: dir })));
      const base = Date.UTC(2026, 11, 5, 12, 0, 0) / 1000;
      recordImpact({ kind: 'task.created', source: 'agent' }, base - 3600);
      recordImpact({ kind: 'task.created', source: 'agent' }, base);
      recordImpact({ kind: 'task.created', source: 'agent' }, base + 3600);

      const report = buildImpactReport({ dir, since: base, until: base + 3600, now: base + 3600 });
      expect(report.events.total).toBe(2);
      expect(report.tasks.created).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      setConfig(createConfig(env()));
    }
  });

  it('counts exactly the events inside a single UTC day window', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yapa-impact-day-window-'));
    try {
      setConfig(createConfig(env({ YAPA_IMPACT_DIR: dir })));
      const dayStart = Date.UTC(2026, 11, 5) / 1000;
      recordImpact({ kind: 'task.created', source: 'agent' }, dayStart - 1);
      recordImpact({ kind: 'task.created', source: 'agent' }, dayStart);
      recordImpact({ kind: 'task.created', source: 'agent' }, dayStart + 12 * 3600);
      recordImpact({ kind: 'task.created', source: 'agent' }, dayStart + 86_400);

      const report = buildImpactReport({
        dir, since: dayStart, until: dayStart + 86_399, now: dayStart + 86_399,
      });
      expect(report.events.total).toBe(2);
      expect(report.tasks.created).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      setConfig(createConfig(env()));
    }
  });

  it('aggregates recall reuse and computes a labelled break-even estimate', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yapa-impact-reuse-'));
    try {
      setConfig(createConfig(env({ YAPA_IMPACT_DIR: dir })));
      const base = Date.UTC(2026, 2, 1, 0, 0, 0) / 1000;
      recordImpact({ kind: 'session.usage', session: 's1', tokens: { input: 100, cache_read: 900, output: 10 } }, base);
      recordImpact({ kind: 'session.usage', session: 's1', tokens: { input: 100, cache_read: 900, output: 10 } }, base + 300);
      recordImpact({ kind: 'context.injected', session: 's1', form: 'recall', chars: 234, hits: 4 }, base + 1);
      recordImpact({ kind: 'memory.reused', session: 's1', collection: 'c', hits: 1, chars: 100, tokens_est: 43, via: 'id' }, base + 2);
      recordImpact({ kind: 'memory.reused', session: 's1', collection: 'c', hits: 1, chars: 50, tokens_est: 21, via: 'preview' }, base + 3);

      const report = buildImpactReport({ dir, since: base, until: base + 300, now: base + 300 });
      expect(report.reuse).toMatchObject({
        used_hits: 2, reused_events: 2, by_via: { id: 1, preview: 1 },
        chars_reused: 150, tokens_est_reused: 64, avg_tokens_est_per_use: 32,
        hits_shown: 4, reuse_rate_est: 0.5,
        baseline_discovery_equivalents_per_reuse: 130_000, median_turn_equivalents: 105_000,
        breaks_even_est: true,
      });
      expect(report.reuse.active_hours_est).toBeCloseTo(300 / 3600, 6);
      expect(report.reuse.active_hours_est).toBe(0.083333);
      expect(report.reuse.reuses_per_active_hour_est).toBe(24);
      // Prompt cache mix: (100 input + 900 cache_read * 0.1) / 1000 tokens = 0.19
      expect(report.reuse.yapa_context_equivalents_est).toBe(19);
      expect(report.reuse.yapa_context_share_est).toBe(0.039583);
      expect(report.reuse.estimated_savings_equivalents).toBe(260_000);
      expect(report.reuse.net_equivalents_est).toBe(259_981);
      expect(report.reuse.break_even_reuses_per_active_hour_est).toBe(0.001754);
      expect(report.reuse.break_even_turns_per_active_hour_est).toBe(0.002171);

      const text = renderImpactText(report);
      expect(text).toContain('Recall reuse and break-even (estimated)');
      expect(text).toContain('Estimates only, not measured dollars');
      const md = renderImpactMarkdown(report);
      expect(md).toContain('## Recall reuse and break-even (estimated)');
      expect(md).toContain('estimates only, not measured dollars');
    } finally {
      rmSync(dir, { recursive: true, force: true });
      setConfig(createConfig(env()));
    }
  });

  it('matches recall reuse conservatively by id or three long preview words', () => {
    expect(recallReuseWords('alphabet bravado charlie delight should because')).toEqual(['alphabet', 'bravado', 'charlie', 'delight']);
    expect(recallReuseMatch('mem-1', ['alphabet', 'bravado', 'charlie'], 'check mem-1')).toBe('id');
    expect(recallReuseMatch('mem-1', ['alphabet', 'bravado', 'charlie'], 'alphabet bravado charlie')).toBe('preview');
    expect(recallReuseMatch('mem-1', ['alphabet', 'bravado', 'charlie'], 'alphabet bravado')).toBeUndefined();
    expect(recallReuseMatch('mem-1', ['alphabet', 'bravado', 'charlie'], 'nothing relevant here')).toBeUndefined();
  });

  it('counts active time from measured session calls and injected context only', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yapa-impact-active-'));
    try {
      setConfig(createConfig(env({ YAPA_IMPACT_DIR: dir })));
      const base = Date.UTC(2026, 2, 1, 0, 0, 0) / 1000;
      recordImpact({ kind: 'session.usage', session: 's', tokens: { input: 1 } }, base);
      recordImpact({ kind: 'context.injected', session: 's', form: 'recall', chars: 10 }, base + 300);
      recordImpact({ kind: 'memory.reused', session: 's', hits: 1, via: 'id' }, base + 600);
      const report = buildImpactReport({ dir, since: base, until: base + 600, now: base + 600 });
      expect(report.reuse.active_hours_est).toBe(0.083333);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      setConfig(createConfig(env()));
    }
  });

  it('weights output and cache tokens as documented', () => {
    expect(tokenEquivalents({ input: 1, output: 1, cache_read: 10, cache_write: 1, reasoning: 5 }))
      .toBe(1 + 5 + 1 + 1.25);
  });

  it('aggregates settings and tool usage and reports available never-used items', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yapa-impact-features-'));
    try {
      setConfig(createConfig(env({ YAPA_IMPACT_DIR: dir })));
      const base = Date.UTC(2026, 3, 1, 0, 0, 0) / 1000;
      recordImpact({ kind: 'settings.available', keys: ['captureMinChars', 'syncEnabled', 'tasksEnabled'], source: 'dsh' }, base);
      recordImpact({ kind: 'settings.active', key: 'captureMinChars', source: 'row' }, base + 1);
      recordImpact({ kind: 'settings.changed', key: 'captureMinChars', source: 'settings-page' }, base + 2);
      recordImpact({ kind: 'settings.changed', key: 'syncEnabled', source: 'settings-page' }, base + 3);
      recordImpact({ kind: 'tools.available', tools: ['yapa_memory_store', 'yapa_task_create'], source: 'dsh' }, base + 4);
      recordImpact({ kind: 'tool.called', tool: 'yapa_task_create' }, base + 5);

      const report = buildImpactReport({ dir, since: base, until: base + 10, now: base + 10 });
      expect(report.features.settings.captureMinChars).toMatchObject({
        active: 1, changes: 1, last_at: base + 2, sources: ['row', 'settings-page'],
      });
      expect(report.features.tools['yapa_task_create']).toMatchObject({ calls: 1, last_at: base + 5 });
      expect(report.features.available).toEqual({
        settings: ['captureMinChars', 'syncEnabled', 'tasksEnabled'],
        tools: ['yapa_memory_store', 'yapa_task_create'],
      });
      expect(report.features.never_used).toEqual({
        settings: ['tasksEnabled'],
        tools: ['yapa_memory_store'],
      });

      const text = renderFeatureUsageText(report);
      expect(text).toContain('YAPA feature usage');
      expect(text).toContain('captureMinChars: 1 active, 1 changed');
      expect(text).toContain('tasksEnabled; last never');
      expect(text).toContain('yapa_task_create: 1 call');
      const md = renderFeatureUsageMarkdown(report);
      expect(md).toContain('# YAPA feature usage:');
      expect(md).toContain('| captureMinChars | 1 | 1 |');
      expect(md).toContain('- tasksEnabled (last: never)');
    } finally {
      rmSync(dir, { recursive: true, force: true });
      setConfig(createConfig(env()));
    }
  });
});

describe('lifecycle instrumentation', () => {
  it('records memory creation and recall without storing content', async () => {
    const collection = 'project-impact-memory';
    await storeMemory('The impact ledger stores counters, never memory text', {
      collection, tags: ['auto-capture'], metadata: { source: 'auto-capture' }, salience: 2,
    });
    await recallMemory('what does the impact ledger store', { collection, boost: false });
    const created = readImpactEvents().find(e => e.kind === 'memory.created' && e.collection === collection);
    expect(created).toMatchObject({ kind: 'memory.created', source: 'capture', chunks: 1, salience: 2, host: 'test', version: '9.9.9' });
    expect(JSON.stringify(created)).not.toContain('impact ledger stores counters');
    const recalled = readImpactEvents().find(e => e.kind === 'memory.recalled' && e.collection === collection);
    expect(recalled).toMatchObject({ kind: 'memory.recalled', hits: 1 });
    expect(Array.isArray((recalled as any).distances)).toBe(true);
  });

  it('records task create, dedupe, close and reopen transitions', async () => {
    const collection = 'project-impact-tasks';
    const id = await createTask('measure the impact of the assistant', {
      created_by_actor: 'agent',
    }, collection);
    // The same open work resolves to the existing task and is recorded as a skip.
    const again = await createTask('measure the impact of the assistant', {}, collection);
    expect(again).toBe(id);
    await completeTask(id, undefined, { actor: 'agent' });
    await updateTask(id, { status: 'pending' }, { actor: 'agent' });
    const other = await createTask('an unrelated closed task', { created_by_actor: 'user' }, collection);
    await closeTask(other, { resolution: 'cancelled', reason: 'no longer needed' }, { actor: 'user' });
    // A ledger entry created already complete (no resolution given) counts as done.
    await createTask('a done ledger entry', { status: 'complete', created_by_actor: 'user' }, collection);

    const events = readImpactEvents().filter(e => e.collection === collection);
    expect(events.filter(e => e.kind === 'task.created').map((e: any) => e.source)).toEqual(['agent', 'user', 'user']);
    expect(events.filter(e => e.kind === 'task.deduped')).toHaveLength(1);
    const closed = events.filter(e => e.kind === 'task.closed') as any[];
    expect(closed.map(e => e.resolution)).toEqual(['done', 'cancelled', 'done']);
    expect(closed.map(e => e.source)).toEqual(['agent', 'user', 'user']);
    expect(typeof closed[0].age_seconds).toBe('number');
    expect(events.filter(e => e.kind === 'task.reopened')).toHaveLength(1);
  });

  it('records task start, block and unblock transitions with cycle time', async () => {
    const collection = 'project-impact-flow-events';
    const id = await createTask('start and finish with a blocker', {}, collection);
    await updateTask(id, { status: 'in_progress' }, { actor: 'agent' });
    await updateTask(id, { paused: true, blockedReason: 'waiting on vendor' }, { actor: 'agent' });
    await updateTask(id, { paused: false }, { actor: 'agent' });
    const active = await getTask(id);
    expect(typeof active?.metadata.started_at).toBe('number');
    expect(active?.metadata.blocked_at).toBe(0);
    // Returning to in_progress after a pause is not a second first start.
    await updateTask(id, { status: 'pending' }, { actor: 'agent' });
    await updateTask(id, { status: 'in_progress' }, { actor: 'agent' });
    await completeTask(id, undefined, { actor: 'agent' });

    const events = readImpactEvents().filter(e => e.collection === collection) as any[];
    expect(events.map(e => e.kind)).toEqual(['task.created', 'task.started', 'task.blocked', 'task.unblocked', 'task.closed']);
    const started = events.find(e => e.kind === 'task.started');
    expect(started.source).toBe('agent');
    expect(started.wait_seconds).toBeGreaterThanOrEqual(0);
    const blocked = events.find(e => e.kind === 'task.blocked');
    expect(blocked.from).toBe('in_progress');
    const unblocked = events.find(e => e.kind === 'task.unblocked');
    expect(unblocked.to).toBe('in_progress');
    expect(unblocked.blocked_seconds).toBeGreaterThanOrEqual(0);
    const closed = events.find(e => e.kind === 'task.closed');
    expect(closed.cycle_seconds).toBeGreaterThanOrEqual(0);
  });

  it('emits task.unblocked without blocked_seconds when no blocked timestamp was recorded', async () => {
    const collection = 'project-impact-flow-missing-blocked-at';
    const id = await createTask('blocked without a timestamp', {}, collection);
    await updateTask(id, { status: 'in_progress' }, { actor: 'agent' });
    await updateTask(id, { paused: true, blockedReason: 'waiting' }, { actor: 'agent' });
    const [doc] = await getDocumentsByIds(collection, [id]);
    // Simulate a task written before blocked_at existed.
    await updateDocument(collection, id, { ...doc.metadata, blocked_at: 0 });
    await updateTask(id, { paused: false }, { actor: 'agent' });

    const events = readImpactEvents().filter(e => e.collection === collection) as any[];
    expect(events.map(e => e.kind)).toEqual(['task.created', 'task.started', 'task.blocked', 'task.unblocked']);
    const unblocked = events.find(e => e.kind === 'task.unblocked');
    expect(unblocked.to).toBe('in_progress');
    expect(unblocked.blocked_seconds).toBeUndefined();
  });

  it('records a block for a task created paused', async () => {
    const collection = 'project-impact-created-paused';
    const id = await createTask('created with a pause', {
      paused: true, blockedReason: 'waiting on vendor',
    }, collection);
    await updateTask(id, { paused: false }, { actor: 'agent' });

    const events = readImpactEvents().filter(e => e.collection === collection) as any[];
    expect(events.map(e => e.kind)).toEqual(['task.created', 'task.blocked', 'task.unblocked']);
    expect(events[1].from).toBe('new');
    expect(events[2].blocked_seconds).toBeGreaterThanOrEqual(0);
  });
});
