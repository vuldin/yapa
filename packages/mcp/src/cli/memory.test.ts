import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  setConfig, createConfig, resetConfig, setStore, resetStore, createLocalStore, storeMemory, patchDocument, getDocumentsByIds, setHostLLMCaller,
  editScopeSettings, putExternal,
} from '@yapa/core';
import { runMemory } from './memory.js';

let dir: string;
const C = 'project-acme';
let progress: string;
let keep: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-memory-cli-test-'));
  setConfig(createConfig({ YAPA_USERNAME: 'josh' }));
  setStore(createLocalStore(join(dir, 'store')));
  const old = Math.floor(Date.now() / 1000) - 5 * 86400;
  ({ ids: [progress] } = await storeMemory('Release 2.3.0 was tagged and the release notes published.', { collection: C, typed: { kind: 'finding' } }));
  ({ ids: [keep] } = await storeMemory('Uploads over 5 GB fail because the client never switches to multipart.', { collection: C, typed: { kind: 'finding' } }));
  for (const id of [progress, keep]) await patchDocument(C, id, { created_at: old });
  setHostLLMCaller(async o => {
    const ids = [...o.messages[1].content.matchAll(/^- id: (\S+)$/gm)].map(m => m[1]);
    return JSON.stringify(ids.map(id => ({ id, verdict: id === progress ? 'progress' : 'keep', reason: id === progress ? 'a release event' : 'root cause' })));
  });
});

afterAll(() => {
  setHostLLMCaller(undefined);
  rmSync(dir, { recursive: true, force: true });
  resetStore();
  resetConfig();
});

describe('yapa memory sweep-findings', () => {
  it('lists what it would close, saves it, and applies exactly the saved list', async () => {
    const file = join(dir, 'sweep.json');
    let r = await runMemory('sweep-findings', ['--collection', C, '--save', file]);
    expect(r.exit).toBe(0);
    expect(r.text).toContain(`2 of your open finding(s) in project-acme: 1 progress note(s), 0 superseded, 1 kept (dry run, saved to ${file}; apply it with --apply --from ${file})`);
    expect(r.text).toContain(`- ${progress} [progress] a release event | Release 2.3.0 was tagged`);
    expect((await getDocumentsByIds(C, [progress]))[0].metadata.status).toBe('open');

    setHostLLMCaller(async () => { throw new Error('the apply step must not ask the model again'); });
    r = await runMemory('sweep-findings', ['--collection', C, '--apply', '--from', file, '--ids', 'mem-other']);
    expect(r.text).toContain('0 of 0 reviewed finding(s) in project-acme resolved as no-action');
    expect((await getDocumentsByIds(C, [progress]))[0].metadata.status).toBe('open');

    r = await runMemory('sweep-findings', ['--collection', C, '--apply', '--from', file]);
    expect(r.text).toContain('1 of 1 reviewed finding(s) in project-acme resolved as no-action');
    expect((await getDocumentsByIds(C, [progress]))[0].metadata).toMatchObject({ status: 'resolved', disposition: 'no-action', disposition_reason: 'progress note, not a finding: a release event' });
    expect((await getDocumentsByIds(C, [keep]))[0].metadata.status).toBe('open');
  });

  it('refuses bad arguments and a file from another collection', async () => {
    const file = join(dir, 'other.json');
    writeFileSync(file, JSON.stringify({ collection: 'project-other', items: [] }));
    for (const args of [
      [], ['--collection', C, '--limit', 'x'], ['--collection', C, '--min-age-days', '-1'],
      ['--collection', C, '--from', file], ['--collection', C, '--ids', 'a'], ['--collection', C, '--apply', '--from', file],
      ['--collection', C, '--apply', '--from', join(dir, 'missing.json')],
    ]) expect((await runMemory('sweep-findings', args)).exit).toBe(2);
  });
});

describe('yapa memory put from a folder outside every project root', () => {
  it('refuses a new shared collection (exit 3), and writes to an existing one', async () => {
    const scope = join(dir, 'scope.json');
    writeFileSync(scope, JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    const saved = process.env.CLAUDE_PROJECT_DIR;
    process.env.CLAUDE_PROJECT_DIR = join(dir, 'home');
    setConfig(createConfig({ YAPA_USERNAME: 'josh', YAPA_SCOPE_FILE: scope }));
    try {
      const r = await runMemory('put', ['--collection', 'project-brandnew', '--ref', 'r1', '--content', 'x']);
      expect(r).toMatchObject({ exit: 3, json: { ok: false, refused: true, code: 'shared_collection_not_allowed' } });
      expect((await runMemory('put', ['--collection', C, '--ref', 'r1', '--content', 'x'])).exit).toBe(0);
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_PROJECT_DIR;
      else process.env.CLAUDE_PROJECT_DIR = saved;
      setConfig(createConfig({ YAPA_USERNAME: 'josh' }));
    }
  });
});

describe('yapa memory untype', () => {
  it('refuses an unmarked collection, lists with --dry-run, then keeps the copies as notes', async () => {
    const L = 'private-legacy-cli';
    const { ids: [copy] } = await storeMemory('a captured copy of record Q-7', { collection: L, typed: { kind: 'question', owner: 'josh' } });
    const pub = await putExternal(L, 'rec:Q-7', { content: 'Q-7: the published record', typed: { kind: 'question', owner: 'josh' } });
    let r = await runMemory('untype', ['--collection', L, '--dry-run']);
    expect(r.exit).toBe(1);
    expect(r.text).toMatch(/not marked/);
    await editScopeSettings({ op: 'add_records_elsewhere', collection: L });
    try {
      r = await runMemory('untype', ['--collection', L, '--dry-run']);
      expect(r.exit).toBe(0);
      expect(r.text).toMatch(/^1 typed memory without an external ref in private-legacy-cli \(1 question\): dry run/);
      expect(r.text).toContain(`- ${copy} [question, open]`);
      r = await runMemory('untype', ['--collection', L]);
      expect(r.text).toMatch(/kept as notes now/);
      expect((await getDocumentsByIds(L, [copy]))[0].metadata.kind).toBeUndefined();
      expect((await getDocumentsByIds(L, [pub.id]))[0].metadata.kind).toBe('question');
      r = await runMemory('update', [copy, '--collection', L, '--kind', 'question']);
      expect(r).toMatchObject({ exit: 3, json: { refused: true, code: 'records_elsewhere' } });
      expect((await runMemory('untype', [])).exit).toBe(2);
    } finally {
      await editScopeSettings({ op: 'remove_records_elsewhere', collection: L });
    }
  });
});

describe('yapa memory harvest-summaries and forget', () => {
  const H = 'project-harvest-cli';
  it('dry run saves candidates for review, --apply --from writes only what is left, forget needs --force for an unharvested summary', async () => {
    const { SUMMARY_EXTRACTOR_SYSTEM_PROMPT, getDocumentsByFilter } = await import('@yapa/core');
    setHostLLMCaller(async o => o.messages[0].content === SUMMARY_EXTRACTOR_SYSTEM_PROMPT
      ? JSON.stringify([
        { content: 'The acme gateway times out after 30 seconds.', tags: ['gateway'], sector: 'semantic', salience: 2, rationale: 'config' },
        { content: 'Acme deploys on Tuesdays.', tags: ['deploy'], sector: 'semantic', salience: 1, rationale: 'schedule' },
      ])
      : '{"action":"add","rationale":"distinct"}');
    try {
      const meta = { source: 'compaction', harvest: 'pending', harvest_attempts: 0 };
      const { ids: [s1] } = await storeMemory('# Conversation compaction summary\n\nSession one about the acme gateway.', { collection: H, tags: ['compaction', 'journal'], metadata: meta });
      await patchDocument(H, s1, { created_at: Math.floor(Date.now() / 1000) - 60 });
      const { ids: [s2] } = await storeMemory('# Conversation compaction summary\n\nSession two.', { collection: H, tags: ['compaction', 'journal'], metadata: meta });

      const file = join(dir, 'harvest.json');
      let r = await runMemory('harvest-summaries', ['--collection', H, '--limit', '1', '--save', file]);
      expect(r.exit).toBe(0);
      expect(r.text).toMatch(/^1 session summary not harvested yet, 2 candidate\(s\) \(dry run, saved to/);
      const plan = JSON.parse(readFileSync(file, 'utf8'));
      expect(plan.summaries).toEqual([{ collection: H, id: s1, windows: 1 }]);
      expect(plan.candidates[0]).toMatchObject({ summary_id: s1, decision: { action: 'add' } });
      expect(plan.candidates[0]).toHaveProperty('nearest');
      plan.candidates = plan.candidates.slice(0, 1);
      writeFileSync(file, JSON.stringify(plan));

      r = await runMemory('harvest-summaries', ['--apply', '--from', file]);
      expect(r.text).toMatch(/^1 summary marked harvested, 1 memory stored/);
      expect((await getDocumentsByIds(H, [s1]))[0].metadata.harvest).toBe('done');
      expect((await getDocumentsByFilter(H, { source: 'summary-harvest' }, 10)).map(d => d.content)).toEqual(['The acme gateway times out after 30 seconds.']);

      r = await runMemory('forget', [s2]);
      expect(r).toMatchObject({ exit: 3, json: { refused: true, code: 'summary_not_harvested' } });
      r = await runMemory('harvest-summaries', ['--collection', H, '--apply']);
      expect(r.text).toMatch(/^0 of 0 session summaries harvested/); // stored a minute ago: the hook's to harvest
      r = await runMemory('harvest-summaries', ['--collection', H, '--apply', '--force']);
      expect(r.text).toMatch(/^1 of 1 session summary harvested/);
      expect((await runMemory('forget', [s2])).exit).toBe(0);

      expect((await runMemory('harvest-summaries', ['--from', file])).exit).toBe(2);
      expect((await runMemory('harvest-summaries', ['--apply', '--dry-run'])).exit).toBe(2);

      // While the hourly job (or another session) holds the harvest lock, --apply waits its turn.
      const { jobFiles } = await import('@yapa/core');
      setConfig(createConfig({ YAPA_USERNAME: 'josh', YAPA_SYNC_HEALTH_FILE: join(dir, 'state', 'sync-health.json') }));
      try {
        const f = jobFiles('summary-harvest')!;
        mkdirSync(join(dir, 'state'), { recursive: true });
        writeFileSync(f.lock, JSON.stringify({ pid: process.pid, started_at: Date.now() }));
        r = await runMemory('harvest-summaries', ['--apply']);
        expect(r).toMatchObject({ exit: 3, json: { code: 'harvest_running' } });
        expect((await runMemory('harvest-summaries', [])).exit).toBe(0); // a dry run needs no lock
      } finally {
        setConfig(createConfig({ YAPA_USERNAME: 'josh' }));
      }
    } finally {
      setHostLLMCaller(undefined);
    }
  });

  it('leaves a summary purged upstream out unless named with --ids', async () => {
    const P = 'project-purged-cli';
    const { SUMMARY_EXTRACTOR_SYSTEM_PROMPT } = await import('@yapa/core');
    const seen: string[] = [];
    setHostLLMCaller(async o => { if (o.messages[0].content === SUMMARY_EXTRACTOR_SYSTEM_PROMPT) seen.push(o.messages[1].content); return '[]'; });
    try {
      const { ids: [p] } = await storeMemory('# Conversation compaction summary\n\nThe old token was here.', {
        collection: P, tags: ['compaction', 'journal'],
        metadata: { source: 'compaction', harvest: 'pending', archived: true, deleted_upstream: true, deleted_upstream_reason: 'purge', deleted_upstream_at: 1 },
      });
      let r = await runMemory('harvest-summaries', ['--collection', P, '--apply', '--force']);
      expect(r.text).toMatch(/^0 of 0 session summaries harvested/);
      expect(r.text).toContain('1 session summary purged upstream, kept locally, not harvested');
      expect(seen).toEqual([]);
      r = await runMemory('harvest-summaries', ['--collection', P, '--apply', '--ids', p]);
      expect(r.text).toMatch(/^1 of 1 session summary harvested/);
      expect(seen).toHaveLength(1);
      expect(await getDocumentsByIds(P, [p])).toEqual([]); // harvested on purpose, then dropped as purged
    } finally {
      setHostLLMCaller(undefined);
    }
  });
});
