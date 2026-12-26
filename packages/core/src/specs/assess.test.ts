import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, resetStore, setStore } from '../store/index.js';
import { assessTaskSpec, SPEC_ASSESSMENT_SYSTEM_PROMPT } from './assess.js';
import { TASK_SPEC_CHECK_OUTCOMES, type TaskSpecCheck, type TaskSpecCheckOutcome } from './admission.js';
import { installBaselineProjectSpec, listProjectSpecRevisions, type ProjectSpecRevision } from './store.js';
import { parseSpecDocument } from './format.js';

let root: string;
let spec: ProjectSpecRevision;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'yapa-spec-assess-'));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_SYNC_ENABLED: 'false',
    YAPA_LOCAL_STORE_PATH: join(root, 'store'),
    YAPA_LOCAL_COORD_DIR: join(root, 'coord'),
  }));
  setStore(createLocalStore(join(root, 'store')));
  spec = (await installBaselineProjectSpec('private-spec-assess')).revision;
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

const check = (outcome: TaskSpecCheckOutcome = 'conforms', overrides: Partial<TaskSpecCheck> = {}): TaskSpecCheck => ({
  revision: spec.id,
  outcome,
  clauses: ['SCOPE-2'],
  rationale: 'The task stays inside the specified behavior.',
  assessor: 'agent:tester',
  assessed_at: 1_800_000_000,
  ...overrides,
});

const input = { collection: 'private-spec-assess', title: 'Add an optional flag to an existing command' };

describe('automatic spec assessment', () => {
  it('instructs the assessor on the routing rule and the defect-fix/revise distinctions', () => {
    expect(SPEC_ASSESSMENT_SYSTEM_PROMPT).toContain('Routing rule');
    expect(SPEC_ASSESSMENT_SYSTEM_PROMPT).toContain('defect-fix');
    expect(SPEC_ASSESSMENT_SYSTEM_PROMPT).toContain('revise');
    expect(SPEC_ASSESSMENT_SYSTEM_PROMPT).toContain('never guess "needs-spec-change"');
    expect(SPEC_ASSESSMENT_SYSTEM_PROMPT).toContain('changes a documented interface, default or data-sharing scope');
    expect(SPEC_ASSESSMENT_SYSTEM_PROMPT).toContain('markdown heading or section title is not a clause ID');
    expect(SPEC_ASSESSMENT_SYSTEM_PROMPT).toContain('Every edit must actually change the spec');
  });

  it('returns no check when the project has no spec and does not call the model', async () => {
    let called = 0;
    const result = await assessTaskSpec({ ...input, collection: 'private-spec-assess-none' }, {
      call: async () => { called++; return '{}'; },
    });
    expect(result).toEqual({ applicable: false });
    expect(called).toBe(0);
  });

  it('parses each valid model outcome into a revision-bound check', async () => {
    for (const outcome of TASK_SPEC_CHECK_OUTCOMES) {
      let seen: any;
      const result = await assessTaskSpec(input, {
        assessor: 'agent:tester',
        now: 1_800_000_000,
        call: async (options) => {
          seen = options;
          return JSON.stringify({ outcome, clauses: ['SCOPE-2'], rationale: `Assessment for ${outcome}.` });
        },
      });
      expect(result).toMatchObject({
        applicable: true,
        revisionId: spec.id,
        check: {
          revision: spec.id, outcome, clauses: ['SCOPE-2'], rationale: `Assessment for ${outcome}.`,
          assessor: 'agent:tester', assessed_at: 1_800_000_000,
        },
      });
      expect(seen.messages[0].content).toBe(SPEC_ASSESSMENT_SYSTEM_PROMPT);
      expect(seen.messages[1].content).toContain('Add an optional flag to an existing command');
      expect(seen.messages[1].content).toContain(spec.id);
      expect(seen.messages[1].content).toContain('SCOPE-2');
      expect(seen.messages[1].content).toContain('Valid clause IDs');
      expect(seen.purpose).toBe('task_spec_check');
    }
  });

  it('accepts a caller-supplied current check without calling the model', async () => {
    let called = 0;
    const supplied = check('conflict');
    const result = await assessTaskSpec({ ...input, check: supplied }, {
      call: async () => { called++; return '{"outcome":"conforms"}'; },
    });
    expect(result).toEqual({ applicable: true, revisionId: spec.id, check: supplied });
    expect(called).toBe(0);
  });

  it('treats a null supplied check as absent and uses the model with default assessor/time', async () => {
    let called = 0;
    const before = Math.floor(Date.now() / 1000);
    const result = await assessTaskSpec({ ...input, check: null }, {
      call: async () => {
        called++;
        return JSON.stringify({ outcome: 'conforms', clauses: ['SCOPE-2'], rationale: 'Fits.' });
      },
    });
    expect(called).toBe(1);
    expect(result.check).toMatchObject({ outcome: 'conforms', assessor: 'aux-llm' });
    expect(result.check?.assessed_at).toBeGreaterThanOrEqual(before);
    expect(Number.isFinite(result.check?.assessed_at)).toBe(true);
  });

  it('uses the default timeout for a non-positive timeout override', async () => {
    const result = await assessTaskSpec(input, {
      timeoutMs: 0,
      call: async () => JSON.stringify({ outcome: 'conforms', clauses: ['SCOPE-2'], rationale: 'Fits.' }),
    });
    expect(result.check).toMatchObject({ outcome: 'conforms' });
  });

  it('rejects caller-supplied stale or unknown-clause checks into a spec-check gate', async () => {
    const stale = await assessTaskSpec({ ...input, check: check('conforms', { revision: 'rev-old' }) }, {
      call: async () => { throw new Error('should not be called'); },
    });
    expect(stale).toMatchObject({ applicable: true, gate: 'spec-check' });
    expect(stale.check).toBeUndefined();
    const unknown = await assessTaskSpec({ ...input, check: check('conforms', { clauses: ['NO-SUCH-CLAUSE'] }) }, {
      call: async () => { throw new Error('should not be called'); },
    });
    expect(unknown).toMatchObject({ applicable: true, gate: 'spec-check' });
    expect(unknown.reason).toContain('NO-SUCH-CLAUSE');
  });

  it('never turns malformed, invalid or unknown-clause model output into a check', async () => {
    for (const raw of [
      'not json',
      JSON.stringify({ outcome: 'probably', clauses: ['SCOPE-2'], rationale: 'x' }),
      JSON.stringify({ outcome: 'conforms', clauses: [], rationale: 'x' }),
      JSON.stringify({ outcome: 'conforms', clauses: ['NO-SUCH-CLAUSE'], rationale: 'x' }),
      JSON.stringify({ outcome: 'conforms', clauses: ['SCOPE-2'], rationale: '' }),
    ]) {
      const result = await assessTaskSpec(input, { call: async () => raw });
      expect(result).toMatchObject({ applicable: true, gate: 'spec-check' });
      expect(result.check).toBeUndefined();
    }
  });

  it('retries an invalid assessor answer with clause-ID feedback and accepts the corrected check', async () => {
    const calls: any[] = [];
    const result = await assessTaskSpec(input, {
      call: async (options) => {
        calls.push(options);
        if (calls.length === 1) {
          return JSON.stringify({
            outcome: 'conforms', clauses: ['SCOPE-2'], revise: ['## Project-specific clauses'],
            rationale: 'Wrong heading as clause.',
          });
        }
        return JSON.stringify({ outcome: 'conforms', clauses: ['SCOPE-2'], rationale: 'Fits.' });
      },
    });
    expect(calls).toHaveLength(2);
    expect(calls[1].messages[1].content).toContain('previous answer was rejected');
    expect(calls[1].messages[1].content).toContain('Valid clause IDs');
    expect(result).toMatchObject({ applicable: true, check: { outcome: 'conforms', clauses: ['SCOPE-2'] } });
  });

  it('reports a retried invalid answer as unavailable, never as a check', async () => {
    let calls = 0;
    const result = await assessTaskSpec(input, {
      call: async () => {
        calls++;
        return JSON.stringify({
          outcome: 'needs-spec-change', clauses: ['SCOPE-2'], revise: ['## Project-specific clauses'],
          rationale: 'Bad heading.',
        });
      },
    });
    expect(calls).toBe(2);
    expect(result).toMatchObject({ applicable: true, gate: 'spec-check' });
    expect(result.check).toBeUndefined();
    expect(result.reason).toContain('after 2 attempts');
  });

  it('retries a transient assessor failure once and succeeds', async () => {
    const valid = JSON.stringify({ outcome: 'conforms', clauses: ['SCOPE-2'], rationale: 'Fits.' });
    const cases: Array<{ name: string; first: () => Promise<string>; timeoutMs?: number }> = [
      { name: 'timeout', first: () => new Promise<string>(() => {}), timeoutMs: 5 },
      { name: 'empty answer', first: async () => '' },
      { name: '429 response', first: async () => { throw new Error('LLM API error: 429 rate limited'); } },
      { name: '503 response', first: async () => { throw new Error('LLM API error: 503 unavailable'); } },
    ];
    for (const c of cases) {
      let calls = 0;
      const result = await assessTaskSpec(input, {
        retryDelayMs: 0,
        ...(c.timeoutMs ? { timeoutMs: c.timeoutMs } : {}),
        call: async () => {
          calls++;
          return calls === 1 ? c.first() : valid;
        },
      });
      expect(calls, c.name).toBe(2);
      expect(result, c.name).toMatchObject({ applicable: true, check: { outcome: 'conforms', clauses: ['SCOPE-2'] } });
      expect(result.gate, c.name).toBeUndefined();
    }
  });

  it('backs off before retrying a transient failure', async () => {
    const valid = JSON.stringify({ outcome: 'conforms', clauses: ['SCOPE-2'], rationale: 'Fits.' });
    const attempts: number[] = [];
    let calls = 0;
    const result = await assessTaskSpec(input, {
      retryDelayMs: 40,
      call: async () => {
        calls++;
        attempts.push(Date.now());
        if (calls === 1) throw new Error('LLM API error: 503 unavailable');
        return valid;
      },
    });
    expect(calls).toBe(2);
    expect(attempts[1] - attempts[0]).toBeGreaterThanOrEqual(25);
    expect(result.check).toMatchObject({ outcome: 'conforms' });
  });

  it('parses a revise list and rejects unknown, malformed or non-string revise ids', async () => {
    const withRevise = await assessTaskSpec(input, {
      assessor: 'agent:tester',
      now: 1_800_000_000,
      call: async () => JSON.stringify({
        outcome: 'needs-spec-change',
        clauses: ['SCOPE-2'],
        revise: ['SCOPE-1', 'SCOPE-2'],
        edits: [
          { clause_id: 'SCOPE-1', action: 'replace', content: 'Revised scope one.' },
          { clause_id: 'SCOPE-2', action: 'replace', content: 'Revised scope two.' },
        ],
        rationale: 'The task needs a scope revision.',
      }),
    });
    expect(withRevise.check).toMatchObject({
      outcome: 'needs-spec-change',
      clauses: ['SCOPE-2'],
      revise: ['SCOPE-1', 'SCOPE-2'],
    });
    expect(withRevise.generatedEdits).toEqual([
      { clauseId: 'SCOPE-1', action: 'replace', content: 'Revised scope one.' },
      { clauseId: 'SCOPE-2', action: 'replace', content: 'Revised scope two.' },
    ]);
    for (const revise of [['NO-SUCH-CLAUSE'], 'SCOPE-1', ['SCOPE-1', ''], ['SCOPE-1', 2]]) {
      const result = await assessTaskSpec(input, {
        call: async () => JSON.stringify({
          outcome: 'needs-spec-change',
          clauses: ['SCOPE-2'],
          revise,
          rationale: 'The task needs a scope revision.',
        }),
      });
      expect(result).toMatchObject({ applicable: true, gate: 'spec-check' });
      expect(result.check).toBeUndefined();
    }
  });

  it('rejects a spec-change assessment that omits the generated clause edits', async () => {
    let calls = 0;
    const result = await assessTaskSpec(input, {
      call: async () => {
        calls++;
        return JSON.stringify({
          outcome: 'needs-spec-change',
          clauses: ['SCOPE-2'],
          revise: ['SCOPE-1'],
          rationale: 'The task needs a scope revision.',
        });
      },
    });
    expect(calls).toBe(2);
    expect(result).toMatchObject({ applicable: true, gate: 'spec-check' });
    expect(result.check).toBeUndefined();
    expect(result.reason).toContain('generated clause edits');
  });

  it('rejects generated clause edits that leave the active spec unchanged', async () => {
    const current = parseSpecDocument(spec.content).blocks.find(block => block.id === 'SCOPE-1')!.body;
    let calls = 0;
    const result = await assessTaskSpec(input, {
      call: async () => {
        calls++;
        return JSON.stringify({
          outcome: 'needs-spec-change',
          clauses: ['SCOPE-2'],
          revise: ['SCOPE-1'],
          edits: [{ clause_id: 'SCOPE-1', action: 'replace', content: current }],
          rationale: 'The task needs a scope revision.',
        });
      },
    });
    expect(calls).toBe(2);
    expect(result).toMatchObject({ applicable: true, gate: 'spec-check' });
    expect(result.check).toBeUndefined();
    expect(result.reason).toContain('do not change the active spec');
  });

  it('rejects a replacement that leaves one clause unchanged even when another clause changes', async () => {
    const blocks = parseSpecDocument(spec.content).blocks;
    const unchanged = blocks.find(block => block.id === 'SCOPE-1')!.body;
    const result = await assessTaskSpec(input, {
      call: async () => JSON.stringify({
        outcome: 'needs-spec-change',
        clauses: ['SCOPE-2'],
        revise: ['SCOPE-1', 'SCOPE-2'],
        edits: [
          { clause_id: 'SCOPE-1', action: 'replace', content: unchanged },
          { clause_id: 'SCOPE-2', action: 'replace', content: 'Revised scope two.' },
        ],
        rationale: 'The task needs a scope revision.',
      }),
    });
    expect(result).toMatchObject({ applicable: true, gate: 'spec-check' });
    expect(result.check).toBeUndefined();
    expect(result.reason).toContain('do not change the active spec');
  });

  it('keeps a defect-fix check free of a revise list when the model returns none', async () => {
    const result = await assessTaskSpec(input, {
      call: async () => JSON.stringify({
        outcome: 'defect-fix',
        clauses: ['SCOPE-2'],
        revise: [],
        rationale: 'The fix restores what SCOPE-2 already requires.',
      }),
    });
    expect(result.check).toMatchObject({ outcome: 'defect-fix', clauses: ['SCOPE-2'] });
    expect(result.check?.revise).toBeUndefined();
  });

  it('reports a spec-check gate when the model throws or times out', async () => {
    const failed = await assessTaskSpec(input, { call: async () => { throw new Error('model down'); } });
    expect(failed).toMatchObject({ applicable: true, gate: 'spec-check' });
    expect(failed.reason).toContain('model down');
    expect(failed.check).toBeUndefined();

    const timedOut = await assessTaskSpec(input, {
      timeoutMs: 5,
      call: async () => new Promise<string>(() => {}),
    });
    expect(timedOut).toMatchObject({ applicable: true, gate: 'spec-check' });
    expect(timedOut.reason).toMatch(/timed out|no text/);
    expect(timedOut.check).toBeUndefined();
  });

  it('is read-only: assessment does not publish a revision or alter spec history', async () => {
    const before = await listProjectSpecRevisions('private-spec-assess');
    await assessTaskSpec(input, { call: async () => JSON.stringify({ outcome: 'conforms', clauses: ['SCOPE-2'], rationale: 'Fits.' }) });
    expect(await listProjectSpecRevisions('private-spec-assess')).toEqual(before);
  });
});
