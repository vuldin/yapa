import { describe, expect, it } from 'vitest';
import {
  buildExtractorUserPrompt,
  extractMemories,
  extractTurn,
  EXTRACTOR_PROMPT_VERSION,
  EXTRACTOR_SYSTEM_PROMPT,
  isBookkeepingOnlyTurn,
  OPEN_TASK_PROMPT_LIMIT,
  parseExtractorResponse,
  parseExtractorTurn,
} from './extractor.js';

describe('isBookkeepingOnlyTurn', () => {
  it('recognizes only YAPA task bookkeeping/journaling in every host tool naming form', () => {
    expect(isBookkeepingOnlyTurn([
      { name: 'yapa_task_update' }, { name: 'yapa_journal_append' },
    ])).toBe(true);
    expect(isBookkeepingOnlyTurn([
      { name: 'task_create' }, { name: 'task_add_dependency' }, { name: 'journal_consolidate' },
    ])).toBe(true);
    expect(isBookkeepingOnlyTurn([
      { name: 'mcp__yapa__task_update' }, { name: 'mcp__yapa__task_remove_dependency' },
    ])).toBe(true);
    expect(isBookkeepingOnlyTurn([
      { name: 'task_update', sourceName: 'mcp__yapa__task_update' },
    ])).toBe(true);
  });

  it('does not treat unknown, nested or non-bookkeeping tools as YAPA bookkeeping', () => {
    expect(isBookkeepingOnlyTurn([])).toBe(false);
    expect(isBookkeepingOnlyTurn(undefined)).toBe(false);
    expect(isBookkeepingOnlyTurn([{ name: 'apply_patch' }])).toBe(false);
    expect(isBookkeepingOnlyTurn([{ name: 'yapa_task_update' }, { name: 'apply_patch' }])).toBe(false);
    expect(isBookkeepingOnlyTurn([{ name: 'mcp__notes__yapa_task_update' }])).toBe(false);
    expect(isBookkeepingOnlyTurn([{ name: 'mcp__plugin_yapa_mcp__yapa__task_update' }])).toBe(false);
    expect(isBookkeepingOnlyTurn([
      { name: 'task_update', sourceName: 'mcp__notes__yapa_task_update' },
    ])).toBe(false);
    expect(isBookkeepingOnlyTurn([
      { name: 'task_update', sourceName: 'mcp__plugin_yapa_mcp__yapa__task_update' },
    ])).toBe(false);
  });
});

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

describe('flow-aware extraction', () => {
  it('parses flow_required on tasks and work and includes active flow context', async () => {
    const parsed = parseExtractorTurn(JSON.stringify({
      memories: [],
      tasks: [{ title: 'Required task', requested: true, flow_required: true, tags: [] }],
      work: [{ title: 'Required work', state: 'planned', certain: false, flow_required: true, tags: [] }],
    }));
    expect(parsed.tasks[0].flow_required).toBe(true);
    expect(parsed.work[0].flow_required).toBe(true);
    const prompt = buildExtractorUserPrompt({
      collection: 'project-x', userText: 'do it', assistantText: 'done',
      workContext: { flow: { id: 'p-1', title: 'Active flow', phase: 'plan', value: 'outcome', acceptance: 'done check' } },
    });
    expect(prompt).toContain('ACTIVE WORKSTREAM FLOW: p-1');
    expect(prompt).toContain('Flow acceptance: done check');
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

  it('tells the extractor when every tool call was task bookkeeping or journaling', () => {
    const prompt = buildExtractorUserPrompt({
      collection: 'project-yapa', userText: 'amend the notes', assistantText: 'Amended the notes.',
      workContext: { tools: [{ name: 'yapa_task_update' }], bookkeepingOnly: true },
    });
    expect(prompt).toContain('BOOKKEEPING-ONLY TURN');
    expect(prompt).toContain('Do not return WORK items or a PRIMARY done verdict');
    const inferred = buildExtractorUserPrompt({
      collection: 'project-yapa', userText: 'amend the notes', assistantText: 'Amended the notes.',
      workContext: { tools: [{ name: 'yapa_task_update' }] },
    });
    expect(inferred).toContain('BOOKKEEPING-ONLY TURN');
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
      { content: 'A finding', kind: 'finding', owner: 'ignored', needs_action: true },
      { content: 'Strange kind', kind: 'banana' },
    ]));
    expect(r.map(x => [x.kind, x.owner])).toEqual([['question', 'alex'], ['finding', undefined], [undefined, undefined]]);
  });

  it('keeps a finding typed only when someone must act on it; otherwise an ordinary memory tagged finding (vuldin-882)', () => {
    const r = parseExtractorResponse(JSON.stringify([
      { content: 'The importer drops rows with empty ids: needs a fix', kind: 'finding', needs_action: true, tags: ['importer'] },
      { content: 'The importer drop was caused by a missing null check, now fixed', kind: 'finding', needs_action: false, tags: ['importer'] },
      { content: 'The export job takes about four minutes on staging', kind: 'finding', tags: ['a', 'b', 'c', 'd'] },
    ]));
    expect(r[0]).toMatchObject({ kind: 'finding', tags: ['importer'] });
    expect(r[1].kind).toBeUndefined();
    expect(r[1].tags).toEqual(['importer', 'finding']);
    expect(r[2].kind).toBeUndefined();
    expect(r[2].tags).toHaveLength(4);
    expect(r[2].tags).toContain('finding');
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

  it('parses definition-of-ready fields on tasks and work items', () => {
    const r = parseExtractorTurn(JSON.stringify({
      memories: [],
      tasks: [{
        title: 'Fix the retry', requested: true, tags: [],
        value: 'The retry drops a page', acceptance: 'The retry keeps the last page',
        size_hint: '<= 0.5 day', non_goals: 'No queue rewrite',
      }, {
        title: 'Probe the cache', requested: false, tags: [],
        task_type: 'experiment', hypothesis: 'A local cache halves latency',
        discard_criteria: 'Stop if latency does not improve',
      }],
      work: [{
        title: 'Plan the importer fix', state: 'planned', certain: false, tags: [],
        value: 'The importer rejects empty headers', acceptance: 'Empty headers return a clear error',
        size_hint: '<= 1 day',
      }],
    }));
    expect(r.tasks[0]).toMatchObject({
      value: 'The retry drops a page',
      acceptance: 'The retry keeps the last page',
      size_hint: '<= 0.5 day',
      non_goals: 'No queue rewrite',
    });
    expect(r.tasks[1]).toMatchObject({
      task_type: 'experiment',
      hypothesis: 'A local cache halves latency',
      discard_criteria: 'Stop if latency does not improve',
    });
    expect(r.work[0]).toMatchObject({
      value: 'The importer rejects empty headers',
      acceptance: 'Empty headers return a clear error',
      size_hint: '<= 1 day',
    });
    expect(EXTRACTOR_SYSTEM_PROMPT).toContain('value: the concrete problem');
    expect(EXTRACTOR_SYSTEM_PROMPT).toContain('acceptance: the check that proves the work is done');
    expect(EXTRACTOR_SYSTEM_PROMPT).toContain('size_hint: a small estimate');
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
        tasks: [
          { id: 'acme-7', title: 'Deploy the feed', status: 'in_progress', primary: true },
          { id: 'acme-8', title: 'Ship the docs', status: 'complete', closed: true },
        ],
        tools: [{ name: 'apply_patch', summary: 'Caddyfile', ok: true }, { name: 'bash', summary: 'verify.sh', ok: false }],
      },
    });
    expect(prompt).toContain('[SESSION CONTEXT');
    expect(prompt).toContain('Goal: Ship the new feed (active)');
    expect(prompt).toContain('- [completed] Verify the route');
    expect(prompt).toContain('PRIMARY SESSION TASK: acme-7');
    expect(prompt).toContain('- acme-7 [in_progress] (PRIMARY) Deploy the feed');
    expect(prompt).toContain('SESSION TASKS (open and recently closed');
    expect(prompt).toContain('- acme-8 [complete] (CLOSED) Ship the docs');
    expect(prompt).toContain('- apply_patch: Caddyfile [ok]');
    expect(prompt).toContain('- bash: verify.sh [failed]');
  });

  it('marks tasks created this turn in the prompt', () => {
    const prompt = buildExtractorUserPrompt({
      collection: 'project-acme',
      userText: 'follow up later',
      assistantText: 'Filed it.',
      workContext: {
        tasks: [{ id: 'acme-9', title: 'Follow up on the feed', status: 'pending', primary: true, createdThisTurn: true }],
      },
    });
    expect(prompt).toContain('PRIMARY SESSION TASK: acme-9 [pending] (CREATED THIS TURN) Follow up on the feed');
    expect(prompt).toContain('- acme-9 [pending] (PRIMARY) (CREATED THIS TURN) Follow up on the feed');
  });

  it('lists all open collection tasks across sessions for duplicate checks', () => {
    const prompt = buildExtractorUserPrompt({
      collection: 'project-acme',
      userText: 'review the flow router',
      assistantText: 'Found a bug in activateFlow.',
      workContext: {
        tasks: [{ id: 'acme-10', title: 'This session task', status: 'pending' }],
        openTasks: [
          { id: 'acme-10', title: 'This session task', status: 'pending' },
          { id: 'acme-12', title: 'Fix FlowRouter.activateFlow treating thrown getTask as missing', status: 'proposed' },
        ],
      },
    });
    expect(prompt).toContain('ALL OPEN TASKS IN THIS COLLECTION');
    expect(prompt).toContain('- acme-10 [pending] This session task');
    expect(prompt).toContain('- acme-12 [proposed] Fix FlowRouter.activateFlow treating thrown getTask as missing');
    expect(prompt).not.toContain('more open task');
    expect(EXTRACTOR_SYSTEM_PROMPT).toContain('ALL OPEN TASKS IN THIS COLLECTION');
    expect(EXTRACTOR_SYSTEM_PROMPT).toContain('may be capped with a note about omitted tasks');
  });

  it('caps open collection tasks and reports the omitted count', () => {
    const total = OPEN_TASK_PROMPT_LIMIT + 7;
    const prompt = buildExtractorUserPrompt({
      collection: 'project-acme',
      userText: 'find the duplicate',
      assistantText: 'Checked.',
      workContext: {
        openTasks: Array.from({ length: total }, (_, i) => ({
          id: `acme-${i}`, title: `Open task ${i}`, status: 'pending',
        })),
      },
    });
    expect(prompt).toContain('- acme-0 [pending] Open task 0');
    expect(prompt).toContain(`- acme-${OPEN_TASK_PROMPT_LIMIT - 1} [pending] Open task ${OPEN_TASK_PROMPT_LIMIT - 1}`);
    expect(prompt).not.toContain(`- acme-${OPEN_TASK_PROMPT_LIMIT} [pending]`);
    expect(prompt.match(/^- acme-\d+ \[pending\]/gm)).toHaveLength(OPEN_TASK_PROMPT_LIMIT);
    expect(prompt).toContain(`7 more open tasks not shown here; duplicate checks still cover them.`);
  });

  it('does not emit an overflow note at exactly the open-task cap', () => {
    const prompt = buildExtractorUserPrompt({
      collection: 'project-acme',
      userText: 'check the cap boundary',
      assistantText: 'Done.',
      workContext: {
        openTasks: Array.from({ length: OPEN_TASK_PROMPT_LIMIT }, (_, i) => ({
          id: `acme-${i}`, title: `Open task ${i}`, status: 'pending',
        })),
      },
    });
    expect(prompt.match(/^- acme-\d+ \[pending\]/gm)).toHaveLength(OPEN_TASK_PROMPT_LIMIT);
    expect(prompt).not.toContain('more open task');
  });

  it('pins the v13 prompt change', () => {
    expect(EXTRACTOR_PROMPT_VERSION).toBe('v13');
    expect(EXTRACTOR_SYSTEM_PROMPT).toContain('"needs_action": true ONLY when someone must still act on it');
    expect(EXTRACTOR_SYSTEM_PROMPT).toContain('definition-of-ready fields for planned or in-progress work');
    expect(EXTRACTOR_SYSTEM_PROMPT).not.toContain('The caller dedupes against existing open tasks; do not repeat a task already visible in the turn.');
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
