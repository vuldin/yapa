import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, resetStore, setStore } from '../store/index.js';
import {
  assertTaskSpecAdmission,
  evaluateTaskSpecAdmission,
  isTaskSpecCheck,
  taskSpecAdmission,
  TaskSpecAdmissionError,
  TASK_SPEC_CHECK_OUTCOMES,
  type TaskSpecCheck,
} from './admission.js';
import { installBaselineProjectSpec } from './store.js';

let root: string;
let spec: Awaited<ReturnType<typeof installBaselineProjectSpec>>['revision'];

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'yapa-spec-admission-'));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_SYNC_ENABLED: 'false',
    YAPA_LOCAL_STORE_PATH: join(root, 'store'),
    YAPA_LOCAL_COORD_DIR: join(root, 'coord'),
  }));
  setStore(createLocalStore(join(root, 'store')));
  spec = (await installBaselineProjectSpec('private-spec-admission')).revision;
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

const check = (outcome: TaskSpecCheck['outcome'], overrides: Partial<TaskSpecCheck> = {}): TaskSpecCheck => ({
  revision: spec.id,
  outcome,
  clauses: ['SCOPE-2'],
  rationale: 'The task stays inside the specified behavior.',
  assessor: 'agent:test',
  assessed_at: 1_800_000_000,
  ...overrides,
});

describe('task spec admission', () => {
  it('is inactive for a project with no active spec', () => {
    expect(evaluateTaskSpecAdmission(undefined, null)).toEqual({ applicable: false, ready: true });
    expect(evaluateTaskSpecAdmission(check('conflict'), null)).toEqual({ applicable: false, ready: true });
  });

  it('admits only a current, valid, conforming or defect-fix check', () => {
    for (const outcome of ['conforms', 'defect-fix'] as const) {
      expect(evaluateTaskSpecAdmission(check(outcome), spec)).toEqual({
        applicable: true, ready: true, outcome, revision: spec.id,
      });
    }
    for (const outcome of TASK_SPEC_CHECK_OUTCOMES.filter(o => o !== 'conforms' && o !== 'defect-fix')) {
      const admission = evaluateTaskSpecAdmission(check(outcome), spec);
      expect(admission.ready).toBe(false);
      expect(admission.reason).toBeTruthy();
    }
  });

  it('classifies the blocking gate for each non-conforming outcome', () => {
    expect(evaluateTaskSpecAdmission(check('auto-amendable'), spec)).toMatchObject({ gate: 'spec-change' });
    expect(evaluateTaskSpecAdmission(check('needs-spec-change'), spec)).toMatchObject({ gate: 'spec-change' });
    expect(evaluateTaskSpecAdmission(check('conflict'), spec)).toMatchObject({ gate: 'human-decision' });
    const unclear = evaluateTaskSpecAdmission(check('unclear', { rationale: 'The task could be verification or new behavior.' }), spec);
    expect(unclear).toMatchObject({ gate: 'spec-clarity' });
    expect(unclear.reason).toContain('The task could be verification or new behavior.');
    expect(unclear.reason).toContain('Clarify the task scope');
  });

  it('requires a defect-fix check to cite the clauses it restores', () => {
    expect(evaluateTaskSpecAdmission(check('defect-fix', { clauses: ['SCOPE-2'] }), spec)).toMatchObject({
      ready: true, outcome: 'defect-fix',
    });
    expect(isTaskSpecCheck(check('defect-fix', { clauses: [] }))).toBe(false);
    expect(evaluateTaskSpecAdmission(check('defect-fix', { clauses: [] }), spec)).toMatchObject({
      ready: false, gate: 'spec-check',
    });
  });

  it('validates the revise list shape and its clause ids against the active revision', () => {
    expect(evaluateTaskSpecAdmission(check('needs-spec-change', { revise: ['SCOPE-2'] }), spec)).toMatchObject({
      ready: false, gate: 'spec-change',
    });
    const unknown = evaluateTaskSpecAdmission(check('needs-spec-change', { revise: ['NO-SUCH-CLAUSE'] }), spec);
    expect(unknown).toMatchObject({ ready: false, gate: 'spec-check' });
    expect(unknown.reason).toContain('NO-SUCH-CLAUSE');
    expect(isTaskSpecCheck(check('conforms', { revise: [] }))).toBe(true);
    expect(isTaskSpecCheck(check('conforms', { revise: ['SCOPE-2'] }))).toBe(true);
    expect(isTaskSpecCheck({ ...check('conforms'), revise: 'SCOPE-2' })).toBe(false);
    expect(isTaskSpecCheck({ ...check('conforms'), revise: [''] })).toBe(false);
    expect(isTaskSpecCheck({ ...check('conforms'), revise: [1] })).toBe(false);
    const contradictory = evaluateTaskSpecAdmission(check('defect-fix', { revise: ['SCOPE-2'] }), spec);
    expect(contradictory).toMatchObject({ ready: false, gate: 'spec-check' });
    expect(contradictory.reason).toContain('defect-fix');
  });

  it('refuses a missing, malformed, stale or unknown-clause check', () => {
    expect(evaluateTaskSpecAdmission(undefined, spec)).toMatchObject({ ready: false, gate: 'spec-check' });
    expect(evaluateTaskSpecAdmission({ outcome: 'conforms' }, spec)).toMatchObject({ ready: false, gate: 'spec-check' });
    expect(evaluateTaskSpecAdmission(check('conforms', { revision: 'rev-old' }), spec)).toMatchObject({
      ready: false, gate: 'spec-check',
    });
    expect(evaluateTaskSpecAdmission(check('conforms', { revision: 'rev-old' }), spec).reason).toContain(spec.id);
    expect(evaluateTaskSpecAdmission(check('conforms', { clauses: ['NO-SUCH-CLAUSE'] }), spec)).toMatchObject({
      ready: false, gate: 'spec-check',
    });
    expect(evaluateTaskSpecAdmission(check('conforms', { clauses: ['NO-SUCH-CLAUSE'] }), spec).reason).toContain('NO-SUCH-CLAUSE');
  });

  it('validates check shape and gates without requiring a spec', () => {
    expect(isTaskSpecCheck(check('conforms'))).toBe(true);
    expect(isTaskSpecCheck({ ...check('conforms'), clauses: [] })).toBe(false);
    expect(isTaskSpecCheck({ ...check('conforms'), assessor: '' })).toBe(false);
    expect(isTaskSpecCheck({ ...check('conforms'), assessed_at: 0 })).toBe(false);
    expect(isTaskSpecCheck({ ...check('conforms'), outcome: 'probably' })).toBe(false);
    expect(new TaskSpecAdmissionError('human-decision', 'needs owner').message).toContain('human-decision');
  });

  it('the async wrappers read the task check and throw the matching gate', async () => {
    expect(await taskSpecAdmission('private-spec-admission', {})).toMatchObject({
      applicable: true, ready: false, gate: 'spec-check',
    });
    expect(await taskSpecAdmission('private-spec-admission', { spec_check: check('conflict') })).toMatchObject({
      applicable: true, ready: false, gate: 'human-decision',
    });
    await expect(assertTaskSpecAdmission('private-spec-admission', { spec_check: check('conflict') }))
      .rejects.toMatchObject({ code: 'task_spec_admission', gate: 'human-decision' });
    await expect(assertTaskSpecAdmission('private-spec-admission', { spec_check: check('conforms') }))
      .resolves.toBeUndefined();
    await expect(assertTaskSpecAdmission('private-spec-admission-no-spec', {})).resolves.toBeUndefined();
  });
});
