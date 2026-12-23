import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, patchDocument, resetStore, setStore } from '../store/index.js';
import { installBaselineProjectSpec, projectSpecHeadDocumentId } from './store.js';
import { projectSpecReadView, readProjectSpecForDisplay, taskSpecClausesText, taskSpecOutcomeLabel, taskSpecSurfaceView } from './surface.js';
import type { TaskSpecCheck } from './admission.js';

let root: string;
let spec: Awaited<ReturnType<typeof installBaselineProjectSpec>>['revision'];

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'yapa-spec-surface-'));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_SYNC_ENABLED: 'false',
    YAPA_LOCAL_STORE_PATH: join(root, 'store'),
    YAPA_LOCAL_COORD_DIR: join(root, 'coord'),
  }));
  setStore(createLocalStore(join(root, 'store')));
  spec = (await installBaselineProjectSpec('private-spec-surface')).revision;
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

describe('project spec read view', () => {
  it('exposes the active revision identity, provenance and clause metadata', () => {
    const view = projectSpecReadView('private-spec-surface', spec);
    expect(view).toMatchObject({
      project: 'private-spec-surface',
      revision: spec.id,
      sequence: 1,
      contentHash: spec.contentHash,
      origin: 'baseline',
      clauses: expect.arrayContaining([
        expect.objectContaining({ id: 'SCOPE-2', title: expect.any(String), authority: 'human-only', body: expect.any(String) }),
      ]),
    });
    expect(view.clauses.find(clause => clause.id === 'SCOPE-2')?.body).toContain('The absence of a prohibition is not permission');
    expect(view.content).toBe(spec.content);
  });
});

describe('task spec surface view', () => {
  it('shows a conforming check and no gate against the active revision', () => {
    const view = taskSpecSurfaceView({ spec_check: check('conforms') }, spec);
    expect(view).toMatchObject({
      applicable: true,
      ready: true,
      revision: spec.id,
      check: { revision: spec.id, outcome: 'conforms', clauses: ['SCOPE-2'] },
    });
    expect(view.gate).toBeUndefined();
  });

  it('admits a defect-fix check like conforms and keeps a revise list on other checks', () => {
    const fix = taskSpecSurfaceView({ spec_check: check('defect-fix') }, spec);
    expect(fix).toMatchObject({
      applicable: true,
      ready: true,
      revision: spec.id,
      check: { outcome: 'defect-fix', clauses: ['SCOPE-2'] },
    });
    expect(fix.gate).toBeUndefined();
    const revise = taskSpecSurfaceView({ spec_check: check('needs-spec-change', { revise: ['ADMISSION-1'] }) }, spec);
    expect(revise.check).toMatchObject({ outcome: 'needs-spec-change', revise: ['ADMISSION-1'] });
    expect(taskSpecOutcomeLabel('defect-fix')).toBe('fix (defect-fix)');
    expect(taskSpecOutcomeLabel('conforms')).toBe('conforms');
    expect(taskSpecOutcomeLabel(undefined)).toBe('unknown');
  });

  it('shows the active override next to a cited overridden clause', () => {
    const override = `${spec.content}\n### DEMO-SCOPE-1 — Local scope {authority=human-only} {overrides=SCOPE-2}\nLocal scope.\n`;
    const active = {
      ...spec,
      id: 'spec-rev-override',
      content: override,
      clauses: [
        ...spec.clauses,
        { id: 'DEMO-SCOPE-1', title: 'Local scope', authority: 'human-only', overrides: 'SCOPE-2' },
      ],
    };
    const view = taskSpecSurfaceView({ spec_check: check('conforms', { revision: active.id }) }, active);
    expect(view.overrides).toEqual([{ clause: 'SCOPE-2', by: ['DEMO-SCOPE-1'] }]);
    expect(taskSpecClausesText(view.check?.clauses, view.overrides)).toBe('SCOPE-2 (overridden by DEMO-SCOPE-1)');
    const notCited = taskSpecSurfaceView({
      spec_check: check('conforms', { revision: active.id, clauses: ['SAFETY-1'] }),
    }, active);
    expect(notCited.overrides).toBeUndefined();
    const read = projectSpecReadView('private-spec-surface', active);
    expect(read.clauses.find(clause => clause.id === 'DEMO-SCOPE-1')).toMatchObject({ overrides: 'SCOPE-2' });
  });

  it('retains a stale check and exposes the synthesized spec-check gate', () => {
    const view = taskSpecSurfaceView({
      spec_check: check('conforms', { revision: 'spec-rev-old', assessed_at: 1_700_000_000 }),
    }, spec);
    expect(view.ready).toBe(false);
    expect(view.check).toMatchObject({ revision: 'spec-rev-old', outcome: 'conforms' });
    expect(view.gate).toMatchObject({ kind: 'spec-check', next_actor: 'agent' });
    expect(view.gate?.reason).toContain(spec.id);
  });

  it('uses the human next actor for a conflict gate', () => {
    const view = taskSpecSurfaceView({ spec_check: check('conflict') }, spec);
    expect(view.ready).toBe(false);
    expect(view.gate).toMatchObject({ kind: 'human-decision', next_actor: 'human' });
  });

  it('preserves a persisted gate with its target and next actor', () => {
    const view = taskSpecSurfaceView({
      spec_check: check('needs-spec-change'),
      spec_gate: {
        kind: 'spec-change',
        reason: 'Revise the scope clause first.',
        next_actor: 'agent',
        target: 'spec-change-task-1',
      },
    }, spec);
    expect(view.gate).toEqual({
      kind: 'spec-change',
      reason: 'Revise the scope clause first.',
      next_actor: 'agent',
      target: 'spec-change-task-1',
    });
    expect(view.check?.outcome).toBe('needs-spec-change');
  });

  it('keeps a stored spec-change gate target while the spec check is stale', () => {
    const view = taskSpecSurfaceView({
      spec_check: check('needs-spec-change', { revision: 'spec-rev-old', assessed_at: 1_700_000_000 }),
      spec_gate: {
        kind: 'spec-change',
        reason: 'Revise the scope clause first.',
        next_actor: 'agent',
        target: 'spec-change-batch-1',
      },
    }, spec);
    expect(view.ready).toBe(false);
    expect(view.gate).toEqual({
      kind: 'spec-change',
      reason: 'Revise the scope clause first.',
      next_actor: 'agent',
      target: 'spec-change-batch-1',
    });
    expect(view.gate?.reason).not.toContain(spec.id);
  });

  it('marks pre-spec pending tasks as legacy but no longer admits them without a check', () => {
    expect(taskSpecSurfaceView({ status: 'pending', created_at: 50 }, spec, { headCreatedAt: 100 })).toMatchObject({
      applicable: true,
      ready: false,
      revision: spec.id,
      legacy: true,
      gate: { kind: 'spec-check', next_actor: 'agent' },
    });
    expect(taskSpecSurfaceView({ status: 'pending', created_at: 50 }, spec, { headCreatedAt: 100 }).gate).toBeDefined();
    expect(taskSpecSurfaceView({ status: 'pending', created_at: 50 }, spec, { headCreatedAt: 10 })).toMatchObject({
      applicable: true,
      ready: false,
      gate: { kind: 'spec-check', next_actor: 'agent' },
    });
  });

  it('names a spec head read failure and an active-spec read failure', async () => {
    const headFailure = 'private-spec-surface-head-failure';
    await installBaselineProjectSpec(headFailure);
    await patchDocument(headFailure, projectSpecHeadDocumentId(headFailure), { type: 'not_project_spec_head' });
    expect(await readProjectSpecForDisplay(headFailure)).toMatchObject({
      activeSpec: null,
      unavailable: { source: 'spec-head', reason: expect.stringContaining('project spec head') },
    });
    expect(await readProjectSpecForDisplay('private-spec-surface-no-spec')).toEqual({ activeSpec: null, head: null });

    const activeFailure = 'private-spec-surface-active-failure';
    await installBaselineProjectSpec(activeFailure);
    await patchDocument(activeFailure, projectSpecHeadDocumentId(activeFailure), { active_revision_id: 'spec-rev-missing' });
    expect(await readProjectSpecForDisplay(activeFailure)).toMatchObject({
      activeSpec: null,
      unavailable: { source: 'active-spec', reason: expect.stringContaining('spec-rev-missing') },
    });
  });

  it('fails a task view closed on an unavailable spec and keeps legacy information', () => {
    const view = taskSpecSurfaceView({ status: 'pending', created_at: 50 }, null, {
      headCreatedAt: 100,
      unavailable: { source: 'active-spec', reason: 'head points at a missing revision' },
    });
    expect(view).toMatchObject({
      applicable: true,
      ready: false,
      legacy: true,
      unavailable: { source: 'active-spec', reason: 'head points at a missing revision' },
      reason: expect.stringContaining('project spec is unavailable'),
    });
    expect(view.check).toBeUndefined();
    expect(view.gate).toBeUndefined();
  });

  it('does not show a stale spec gate once the spec check admits the task', () => {
    const view = taskSpecSurfaceView({
      spec_check: check('conforms'),
      spec_gate: { kind: 'spec-change', reason: 'Old gate', next_actor: 'agent', target: 'old-request' },
    }, spec);
    expect(view).toMatchObject({ applicable: true, ready: true });
    expect(view.gate).toBeUndefined();
    const dor = taskSpecSurfaceView({
      spec_check: check('conforms'),
      spec_gate: { kind: 'definition-of-ready', reason: 'Missing value', next_actor: 'agent' },
    }, spec);
    expect(dor.gate).toEqual({ kind: 'definition-of-ready', reason: 'Missing value', next_actor: 'agent' });
  });

  it('replaces a stored gate that disagrees with the current check', () => {
    const view = taskSpecSurfaceView({
      spec_check: check('conflict'),
      spec_gate: { kind: 'spec-change', reason: 'Old gate', next_actor: 'agent', target: 'old-request' },
    }, spec);
    expect(view.ready).toBe(false);
    expect(view.gate).toMatchObject({ kind: 'human-decision', next_actor: 'human' });
  });

  it('shows no applicable admission for exemption tasks and no-spec projects', () => {
    expect(taskSpecSurfaceView({ program: true, spec_check: check('conflict') }, spec)).toMatchObject({
      applicable: false,
      ready: true,
    });
    expect(taskSpecSurfaceView({ spec_change_request: { revisionId: spec.id, clauses: ['SCOPE-2'] } }, spec)).toMatchObject({
      applicable: false,
      ready: true,
    });
    expect(taskSpecSurfaceView({}, null)).toMatchObject({ applicable: false, ready: true });
  });
});
