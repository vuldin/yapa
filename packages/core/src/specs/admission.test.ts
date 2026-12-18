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

  it('admits only a current, valid, conforming check', () => {
    expect(evaluateTaskSpecAdmission(check('conforms'), spec)).toEqual({
      applicable: true, ready: true, outcome: 'conforms', revision: spec.id,
    });
    for (const outcome of TASK_SPEC_CHECK_OUTCOMES.filter(o => o !== 'conforms')) {
      const admission = evaluateTaskSpecAdmission(check(outcome), spec);
      expect(admission.ready).toBe(false);
      expect(admission.reason).toBeTruthy();
    }
  });

  it('classifies the blocking gate for each non-conforming outcome', () => {
    expect(evaluateTaskSpecAdmission(check('auto-amendable'), spec)).toMatchObject({ gate: 'spec-change' });
    expect(evaluateTaskSpecAdmission(check('needs-spec-change'), spec)).toMatchObject({ gate: 'spec-change' });
    expect(evaluateTaskSpecAdmission(check('conflict'), spec)).toMatchObject({ gate: 'human-decision' });
    expect(evaluateTaskSpecAdmission(check('unclear'), spec)).toMatchObject({ gate: 'spec-clarity' });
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
