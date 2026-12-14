import { describe, expect, it } from 'vitest';
import {
  buildExtractorUserPrompt,
  extractMemories,
  extractTurn,
  EXTRACTOR_SYSTEM_PROMPT,
  parseExtractorResponse,
  parseExtractorTurn,
} from './extractor.js';

describe('parseExtractorResponse', () => {
  it('parses a well-formed JSON array', () => {
    const raw = JSON.stringify([
      { content: 'The FD codec requires frame sync.', tags: ['codec'], sector: 'semantic', salience: 2.5, rationale: 'non-obvious fact' },
      { content: 'Deploy window is Fridays.', tags: [], sector: 'episodic', salience: 1.5, rationale: 'decision' },
    ]);
    const results = parseExtractorResponse(raw);
    expect(results).toHaveLength(2);
    expect(results[0].content).toContain('FD codec');
    expect(results[0].salience).toBe(2.5);
    expect(results[1].sector).toBe('episodic');
  });

  it('returns [] for an explicit empty array (the common case)', () => {
    expect(parseExtractorResponse('[]')).toHaveLength(0);
  });

  it('strips markdown code fences', () => {
    const raw = '```json\n[{"content":"X is at /etc/yapa.yml","tags":["config"],"sector":"semantic","salience":2,"rationale":"path"}]\n```';
    const results = parseExtractorResponse(raw);
    expect(results).toHaveLength(1);
  });

  it('extracts a JSON array from surrounding commentary', () => {
    const raw = 'Found one:\n[{"content":"Root cause: stale inode cache.","tags":[],"sector":"semantic","salience":3,"rationale":"root cause"}]\nDone.';
    const results = parseExtractorResponse(raw);
    expect(results).toHaveLength(1);
    expect(results[0].salience).toBe(3);
  });

  it('drops entries without non-empty content', () => {
    const raw = JSON.stringify([
      { content: '', tags: [], sector: 'semantic', salience: 2, rationale: 'empty' },
      { nope: true },
      { content: 'Real fact.', tags: [], sector: 'semantic', salience: 2, rationale: 'ok' },
    ]);
    const results = parseExtractorResponse(raw);
    expect(results).toHaveLength(1);
    expect(results[0].content).toBe('Real fact.');
  });

  it('clamps salience to [1, 3] and defaults unknown sector to semantic', () => {
    const raw = JSON.stringify([
      { content: 'a', tags: [], sector: 'weird', salience: 9, rationale: '' },
      { content: 'b', tags: [], sector: 'episodic', salience: 'nope', rationale: '' },
    ]);
    const results = parseExtractorResponse(raw);
    expect(results[0].salience).toBe(3);
    expect(results[0].sector).toBe('semantic');
    expect(results[1].salience).toBe(1);
  });

  it('normalizes tags: lowercase, non-empty strings only, max 4', () => {
    const raw = JSON.stringify([
      { content: 'x', tags: [' Bug ', '', 42, 'FIX', 'c', 'd', 'e'], sector: 'semantic', salience: 1, rationale: '' },
    ]);
    const results = parseExtractorResponse(raw);
    expect(results[0].tags).toEqual(['bug', 'fix', 'c', 'd']);
  });

  it('throws on a response with no extractable JSON array', () => {
    expect(() => parseExtractorResponse('nothing here')).toThrow();
  });
});

describe('buildExtractorUserPrompt', () => {
  it('includes collection, user text, and assistant text', () => {
    const prompt = buildExtractorUserPrompt({
      collection: 'customer-acme',
      userText: 'why did the deploy fail?',
      assistantText: 'The deploy failed because the token expired.',
    });
    expect(prompt).toContain('customer-acme');
    expect(prompt).toContain('why did the deploy fail?');
    expect(prompt).toContain('token expired');
  });

  it('marks an absent user message explicitly', () => {
    const prompt = buildExtractorUserPrompt({ collection: 'global', userText: '', assistantText: 'x' });
    expect(prompt).toContain('(none — injected or continuation turn)');
  });
});

describe('extractMemories', () => {
  const input = { collection: 'global', userText: 'u', assistantText: 'a' };

  it('returns [] without calling the LLM when assistant text is blank', async () => {
    let called = false;
    const results = await extractMemories(
      { ...input, assistantText: '   ' },
      { call: async () => { called = true; return '[]'; } },
    );
    expect(results).toHaveLength(0);
    expect(called).toBe(false);
  });

  it('sends the extractor system prompt and parses the response', async () => {
    let seenSystem = '';
    const results = await extractMemories(input, {
      call: async ({ messages }) => {
        seenSystem = String(messages[0].content);
        return '[{"content":"Fact.","tags":["t"],"sector":"semantic","salience":2,"rationale":"r"}]';
      },
    });
    expect(seenSystem).toBe(EXTRACTOR_SYSTEM_PROMPT);
    expect(results).toHaveLength(1);
    expect(results[0].content).toBe('Fact.');
  });

  it('clamps to maxMemories', async () => {
    const many = JSON.stringify(
      Array.from({ length: 5 }, (_, i) => ({ content: `fact ${i}`, tags: [], sector: 'semantic', salience: 1, rationale: '' })),
    );
    const results = await extractMemories(input, { call: async () => many, maxMemories: 2 });
    expect(results).toHaveLength(2);
  });

  it('v2: keeps a known kind, an owner on questions only, and drops unknown kinds', () => {
    const r = parseExtractorResponse(JSON.stringify([
      { content: 'Ask the vendor about limits', kind: 'question', owner: 'alex' },
      { content: 'A finding', kind: 'finding', owner: 'ignored' },
      { content: 'Strange kind', kind: 'banana' },
    ]));
    expect(r.map(x => [x.kind, x.owner])).toEqual([['question', 'alex'], ['finding', undefined], [undefined, undefined]]);
  });
});

describe('extractTurn tasks', () => {
  it('parses the v4 object shape with memories and tasks', () => {
    const raw = JSON.stringify({
      memories: [{ content: 'The importer rejects empty headers.', tags: ['importer'], sector: 'semantic', salience: 2, rationale: 'root cause' }],
      tasks: [
        { title: 'Fix importer header validation', notes: 'Reject empty headers with a clear error.', priority: 'high', tags: ['Importer'], requested: true },
        { title: 'Add a regression test', tags: [], requested: false },
        { title: '', requested: true },
      ],
    });
    const r = parseExtractorTurn(raw);
    expect(r.memories).toHaveLength(1);
    expect(r.tasks).toHaveLength(2);
    expect(r.tasks[0]).toMatchObject({ title: 'Fix importer header validation', priority: 'high', tags: ['importer'], requested: true });
    expect(r.tasks[1]).toMatchObject({ title: 'Add a regression test', requested: false });
  });

  it('returns tasks from one LLM call and clamps them', async () => {
    let calls = 0;
    const r = await extractTurn(
      { collection: 'global', userText: 'u', assistantText: 'a' },
      {
        maxTasks: 1,
        call: async () => {
          calls++;
          return JSON.stringify({
            memories: [],
            tasks: [
              { title: 'first', requested: true },
              { title: 'second', requested: false },
            ],
          });
        },
      },
    );
    expect(calls).toBe(1);
    expect(r.memories).toHaveLength(0);
    expect(r.tasks.map(t => t.title)).toEqual(['first']);
  });

  it('still accepts the legacy bare array (no tasks)', async () => {
    const r = await extractTurn(
      { collection: 'global', userText: 'u', assistantText: 'a' },
      { call: async () => '[{"content":"Fact.","tags":[],"sector":"semantic","salience":2,"rationale":""}]' },
    );
    expect(r.memories).toHaveLength(1);
    expect(r.tasks).toEqual([]);
  });
});

describe('extractTurn work items', () => {
  it('parses the v5 work array, keeping certainty only for done work', () => {
    const r = parseExtractorTurn(JSON.stringify({
      memories: [],
      tasks: [],
      work: [
        { title: 'Deploy the unified feed', notes: 'Live at feed.xml', state: 'done', certain: true, evidence: 'curl returned 200', tags: ['podcast'], task_id: 'tester-7' },
        { title: 'Verify Podcast Addict', state: 'in_progress', certain: true, tags: [] },
        { title: 'Add DHCP reservation', state: 'done', certain: false, tags: ['network'] },
        { title: 'Maybe plan', state: 'nonsense', certain: true },
        { title: '' },
      ],
    }));
    expect(r.work).toHaveLength(4);
    expect(r.work[0]).toMatchObject({ title: 'Deploy the unified feed', state: 'done', certain: true, task_id: 'tester-7', evidence: 'curl returned 200' });
    expect(r.work[1]).toMatchObject({ state: 'in_progress', certain: false });
    expect(r.work[2]).toMatchObject({ state: 'done', certain: false });
    expect(r.work[3]).toMatchObject({ state: 'planned', certain: false });
  });

  it('passes todos, tools, owned tasks and goal into the user prompt', () => {
    const prompt = buildExtractorUserPrompt({
      collection: 'project-acme',
      userText: 'deploy it',
      assistantText: 'Deployed.',
      workContext: {
        goal: { objective: 'Ship the new feed', status: 'active' },
        todos: [{ content: 'Verify the route', status: 'completed' }],
        tasks: [{ id: 'acme-7', title: 'Deploy the feed', status: 'in_progress', primary: true }],
        tools: [{ name: 'apply_patch', summary: 'Caddyfile', ok: true }, { name: 'bash', summary: 'verify.sh', ok: false }],
      },
    });
    expect(prompt).toContain('[SESSION CONTEXT');
    expect(prompt).toContain('Goal: Ship the new feed (active)');
    expect(prompt).toContain('- [completed] Verify the route');
    expect(prompt).toContain('PRIMARY SESSION TASK: acme-7');
    expect(prompt).toContain('- acme-7 [in_progress] (PRIMARY) Deploy the feed');
    expect(prompt).toContain('- apply_patch: Caddyfile [ok]');
    expect(prompt).toContain('- bash: verify.sh [failed]');
  });

  it('returns work items from the same single LLM call and clamps them', async () => {
    let calls = 0;
    const r = await extractTurn(
      { collection: 'global', userText: 'u', assistantText: 'a', workContext: { todos: [{ content: 'x', status: 'pending' }] } },
      {
        maxWork: 1,
        call: async () => {
          calls++;
          return JSON.stringify({
            memories: [],
            tasks: [],
            work: [
              { title: 'first', state: 'done', certain: true },
              { title: 'second', state: 'planned', certain: false },
            ],
          });
        },
      },
    );
    expect(calls).toBe(1);
    expect(r.work.map(w => w.title)).toEqual(['first']);
  });

  it('parses the primary-task verdict and only allows certainty on done', () => {
    const done = parseExtractorTurn(JSON.stringify({
      memories: [], tasks: [], work: [],
      primary: { done: true, certain: true, evidence: 'live checks passed' },
    }));
    expect(done.primary).toEqual({ done: true, certain: true, evidence: 'live checks passed' });
    const doubtful = parseExtractorTurn(JSON.stringify({
      memories: [], tasks: [], work: [],
      primary: { done: true, certain: false },
    }));
    expect(doubtful.primary).toEqual({ done: true, certain: false });
    const notDone = parseExtractorTurn(JSON.stringify({
      memories: [], tasks: [], work: [],
      primary: { done: false, certain: true },
    }));
    expect(notDone.primary).toEqual({ done: false, certain: false });
  });
});
