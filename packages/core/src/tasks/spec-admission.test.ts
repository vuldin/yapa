import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { addDocument, createLocalStore, patchDocument, resetStore, setStore } from '../store/index.js';
import { storeMemory } from '../memory/store.js';
import { updateMemory } from '../memory/update.js';
import { DEFAULT_PROJECT_SPEC } from '../specs/baseline.js';
import {
  getProjectSpecHead,
  installBaselineProjectSpec,
  projectSpecHeadDocumentId,
  publishProjectSpecRevision,
  recordHumanSpecApproval,
  type ProjectSpecRevision,
} from '../specs/store.js';
import { TaskSpecAdmissionError, type TaskSpecCheck, type TaskSpecCheckOutcome } from '../specs/admission.js';
import { setHostLLMCaller } from '../curation/provider.js';
import { createTaskWithMetadata } from './create.js';
import { closeTask, getTask, updateTask } from './update.js';
import { nextTasks } from './next.js';
import { applyWorkItems } from './supervise.js';
import { TaskDefinitionOfReadyError, TaskIntakeError, TaskReopenError } from './status.js';

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-task-spec-admission-'));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_SYNC_ENABLED: 'false',
    YAPA_LOCAL_STORE_PATH: join(root, 'store'),
    YAPA_LOCAL_COORD_DIR: join(root, 'coord'),
  }));
  setStore(createLocalStore(join(root, 'store')));
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

afterEach(() => {
  setHostLLMCaller(undefined);
});

const dor = {
  value: 'The task is worth doing',
  acceptance: 'The task outcome is checked',
  size_hint: '<= 1 day',
};

const check = (
  revision: ProjectSpecRevision, outcome: TaskSpecCheckOutcome = 'conforms', overrides: Partial<TaskSpecCheck> = {},
): TaskSpecCheck => ({
  revision: revision.id,
  outcome,
  clauses: ['SCOPE-2'],
  ...(outcome === 'needs-spec-change' || outcome === 'auto-amendable' ? { revise: ['SCOPE-2'] } : {}),
  rationale: 'The task stays inside the specified behavior.',
  assessor: 'agent:test',
  assessed_at: 1_800_000_000,
  ...overrides,
});

async function install(project: string): Promise<ProjectSpecRevision> {
  return (await installBaselineProjectSpec(project)).revision;
}

function model(outcome: TaskSpecCheckOutcome, clauses = ['SCOPE-2']) {
  return async () => JSON.stringify({
    outcome, clauses,
    ...(outcome === 'needs-spec-change' || outcome === 'auto-amendable' ? {
      revise: clauses,
      edits: clauses.map(clause => ({ clause_id: clause, action: 'replace', content: `Revised ${clause}.` })),
    } : {}),
    rationale: `Assessment for ${outcome}.`,
  });
}
async function installHumanRevision(project: string, parentRevisionId: string, content: string): Promise<ProjectSpecRevision> {
  const approval = await recordHumanSpecApproval({
    project, content, parentRevisionId,
    evidence: 'owner approved', approvedBy: 'tester', channel: 'spec-admission-test-human',
  });
  return publishProjectSpecRevision({
    project,
    parentRevisionId,
    content,
    origin: 'human-approved',
    authorityBasis: 'test approval',
    evidence: 'owner approved',
    approvalId: approval.id,
  });
}


async function propose(project: string, title: string, extra: Record<string, any> = {}) {
  return createTaskWithMetadata(title, { status: 'proposed', ...dor, ...extra }, project);
}

describe('task spec admission enforcement', () => {
  it('refuses ready without a conforming current check, then admits with one', async () => {
    const project = 'private-spec-gate-basic';
    const revision = await install(project);
    const task = await propose(project, 'Add a small internal helper');

    await expect(updateTask(task.id, { status: 'pending' })).rejects.toBeInstanceOf(TaskSpecAdmissionError);
    await expect(updateTask(task.id, { status: 'pending' })).rejects.toMatchObject({
      code: 'task_spec_admission', gate: 'spec-check',
    });
    expect((await getTask(task.id))?.metadata.status).toBe('proposed');

    await updateTask(task.id, { status: 'pending', spec_check: check(revision) });
    expect((await getTask(task.id))?.metadata).toMatchObject({
      status: 'pending',
      spec_check: { revision: revision.id, outcome: 'conforms' },
    });
    const admitted = await nextTasks({ collection: project });
    const ready = admitted.ready.find(t => t.id === task.id);
    expect(ready?.spec).toMatchObject({
      applicable: true,
      ready: true,
      check: { revision: revision.id, outcome: 'conforms' },
    });
  });

  it('runs a fresh spec assessment when accepting a proposed task with no current check', async () => {
    const project = 'private-spec-gate-accept-assesses';
    const revision = await install(project);
    const task = await propose(project, 'Accept a task made while the model was down');
    expect((await getTask(task.id))?.metadata.spec_check).toBeUndefined();

    setHostLLMCaller(model('conforms'));
    await updateTask(task.id, { status: 'pending' });
    expect((await getTask(task.id))?.metadata).toMatchObject({
      status: 'pending',
      spec_check: { revision: revision.id, outcome: 'conforms' },
    });
  });

  it('claims a proposed task whose acceptance needs a fresh check in one queue call', async () => {
    const project = 'private-spec-gate-accept-queue';
    const revision = await install(project);
    const task = await propose(project, 'Queue claims a task made while the model was down');

    setHostLLMCaller(model('conforms'));
    const queue = await nextTasks({ collection: project, claim: true, session: 'claim-accept' });
    expect(queue.claimed).toMatchObject({ id: task.id });
    expect((await getTask(task.id))?.metadata).toMatchObject({
      status: 'in_progress',
      claim: { session: 'claim-accept' },
      spec_check: { revision: revision.id, outcome: 'conforms' },
    });
    expect(queue.skipped.find(entry => entry.id === task.id)).toBeUndefined();
  });

  it('does not reopen a proposed task a person closes during acceptance assessment', async () => {
    const project = 'private-spec-gate-accept-closed';
    await install(project);
    const task = await propose(project, 'Task a person cancels while it is being assessed');

    setHostLLMCaller(async () => {
      await closeTask(task.id, { resolution: 'cancelled', reason: 'not worth doing' });
      return JSON.stringify({ outcome: 'conforms', clauses: ['SCOPE-2'], rationale: 'Meets the spec.' });
    });
    const queue = await nextTasks({ collection: project, claim: true, session: 'claim-closed' });
    expect(queue.claimed).toBeUndefined();
    expect((await getTask(task.id))?.metadata).toMatchObject({
      status: 'complete',
      resolution: 'cancelled',
    });
    expect(queue.skipped.find(entry => entry.id === task.id)?.reason).toContain('not proposed');
  });

  it('keeps a current non-conforming check on acceptance: refuses with its gate and does not call the model', async () => {
    const project = 'private-spec-gate-accept-current';
    const revision = await install(project);
    const task = await propose(project, 'Accept a task already judged to need a spec change', {
      spec_check: check(revision, 'needs-spec-change'),
    });
    setHostLLMCaller(async () => { throw new Error('the model must not be called'); });
    await expect(updateTask(task.id, { status: 'pending' })).rejects.toMatchObject({
      code: 'task_spec_admission', gate: 'spec-change',
    });
    expect((await getTask(task.id))?.metadata.status).toBe('proposed');
  });

  it('keeps refusing a conflicted task while its decision is open, and re-checks it once a person settles it (CONFLICT-1)', async () => {
    const project = 'private-spec-gate-conflict-resolved';
    const revision = await install(project);
    setHostLLMCaller(model('conflict'));
    const task = await propose(project, 'Deny tools without a claim by default');
    const gated = (await getTask(task.id))!.metadata;
    const gate = typeof gated.spec_gate === 'string' ? JSON.parse(gated.spec_gate) : gated.spec_gate;
    expect(gate).toMatchObject({ kind: 'human-decision', next_actor: 'human' });
    const decision = gate.target as string;
    expect(decision).toBeTruthy();

    // Still needed: refused with its gate, and the model is not asked again.
    setHostLLMCaller(async () => { throw new Error('the model must not be called while the decision is open'); });
    await expect(updateTask(task.id, { status: 'pending' })).rejects.toMatchObject({
      code: 'task_spec_admission', gate: 'human-decision',
    });

    // The person reshapes the task and settles the decision: accepting re-checks it.
    await updateMemory(decision, { status: 'accepted', note: 'Reshape: warn first, deny opt-in.' }, project);
    setHostLLMCaller(model('conforms'));
    await updateTask(task.id, { title: 'Warn on tools without a claim; deny only when opted in' });
    await updateTask(task.id, { status: 'pending' });
    const after = (await getTask(task.id))!.metadata;
    expect(after).toMatchObject({ status: 'pending', spec_check: { revision: revision.id, outcome: 'conforms' } });
    expect(String(after.waits_on ?? '')).not.toContain(decision);
  });

  it('does not let the turn supervisor claim a spec-gated proposed task it saw work on (vuldin-766)', async () => {
    // Replays 2026-12-17 19:25:24Z: the agent rewrote vuldin-780's notes, the
    // extractor called that work in progress, and the supervisor claimed a
    // proposed task behind a human-decision gate.
    const project = 'private-spec-gate-supervisor';
    await install(project);
    setHostLLMCaller(model('conflict'));
    const task = await propose(project, 'Deny tools without a claim by default', { created_by_session: 'sess-sup' });
    setHostLLMCaller(async () => { throw new Error('the model must not be called while the decision is open'); });
    const r = await applyWorkItems(project, 'sess-sup', [
      { title: 'Deny tools without a claim by default', state: 'in_progress', certain: false, tags: [], task_id: task.id },
    ] as any);
    expect(r.claimed).toEqual([]);
    expect((await getTask(task.id))?.metadata).toMatchObject({ status: 'proposed' });
    expect((await getTask(task.id))?.metadata.claim).toBeUndefined();
  });

  it('does not treat a missing decision record as settled', async () => {
    const project = 'private-spec-gate-conflict-missing';
    await install(project);
    setHostLLMCaller(model('conflict'));
    const task = await propose(project, 'Another conflicting proposal');
    const raw = (await getTask(task.id))!.metadata.spec_gate;
    const gate = typeof raw === 'string' ? JSON.parse(raw) : raw;
    await patchDocument(project, task.id, { spec_gate: JSON.stringify({ ...gate, target: 'mem-does-not-exist' }) });
    setHostLLMCaller(async () => { throw new Error('the model must not be called'); });
    await expect(updateTask(task.id, { status: 'pending' })).rejects.toMatchObject({ gate: 'human-decision' });
  });

  it('records the gate and keeps a proposed task out of ready when acceptance assessment does not conform', async () => {
    const project = 'private-spec-gate-accept-gated';
    await install(project);
    const task = await propose(project, 'Accept a task that needs a spec change');

    setHostLLMCaller(model('needs-spec-change'));
    await expect(updateTask(task.id, { status: 'pending' })).rejects.toMatchObject({
      code: 'task_spec_admission', gate: 'human-decision',
    });
    expect((await getTask(task.id))?.metadata).toMatchObject({
      status: 'proposed',
      spec_gate: { kind: 'human-decision', next_actor: 'human' },
    });
  });

  it('refuses each non-conforming outcome with its blocking gate', async () => {
    const project = 'private-spec-gate-outcomes';
    const revision = await install(project);
    for (const [outcome, gate] of [
      ['auto-amendable', 'spec-change'],
      ['needs-spec-change', 'spec-change'],
      ['conflict', 'human-decision'],
      ['unclear', 'spec-clarity'],
    ] as const) {
      const task = await propose(project, `Task with ${outcome}`);
      await expect(updateTask(task.id, { status: 'pending', spec_check: check(revision, outcome) }))
        .rejects.toMatchObject({ code: 'task_spec_admission', gate });
      expect((await getTask(task.id))?.metadata.status).toBe('proposed');
    }
  });

  it('rejects a check against an old revision and admits after checking the new one', async () => {
    const project = 'private-spec-gate-stale';
    const v1 = await install(project);
    const task = await propose(project, 'Add a project-specific behavior');
    const v2 = await installHumanRevision(
      project, v1.id,
      `${DEFAULT_PROJECT_SPEC.content}\n### TEST-EXTRA-1 — Extra rule {authority=human-only}\nKeep the new rule.\n`,
    );

    await expect(updateTask(task.id, { status: 'pending', spec_check: check(v1) }))
      .rejects.toMatchObject({ code: 'task_spec_admission', gate: 'spec-check' });
    await updateTask(task.id, { status: 'pending', spec_check: check(v2) });
    expect((await getTask(task.id))?.metadata.status).toBe('pending');
    const admitted = await nextTasks({ collection: project });
    const ready = admitted.ready.find(t => t.id === task.id);
    expect(ready?.spec).toMatchObject({
      applicable: true,
      ready: true,
      check: { revision: v2.id, outcome: 'conforms' },
    });
  });

  it('surfaces a stale pending task and refreshes its check when claimed', async () => {
    const project = 'private-spec-gate-revalidate';
    const v1 = await install(project);
    const task = await propose(project, 'Task whose check becomes stale');
    await updateTask(task.id, { status: 'pending', spec_check: check(v1) });
    const v2 = await installHumanRevision(
      project, v1.id,
      `${DEFAULT_PROJECT_SPEC.content}\n### TEST-EXTRA-2 — Extra rule {authority=human-only}\nKeep the other new rule.\n`,
    );

    const queue = await nextTasks({ collection: project });
    expect(queue.ready.map(t => t.id)).toContain(task.id);
    expect(queue.ready.find(t => t.id === task.id)?.spec).toMatchObject({
      applicable: true,
      ready: false,
      check: { revision: v1.id, outcome: 'conforms' },
      gate: { kind: 'spec-check', next_actor: 'agent' },
    });
    setHostLLMCaller(model('conforms'));
    const claimed = await nextTasks({ collection: project, claim: true, session: 'claim-stale' });
    expect(claimed.claimed).toMatchObject({ id: task.id });
    expect((await getTask(task.id))?.metadata).toMatchObject({
      status: 'in_progress',
      spec_check: { revision: v2.id, outcome: 'conforms' },
    });
    expect((await getTask(task.id))?.metadata.spec_gate).toBeUndefined();
  });

  it('refuses claims for unclear or unavailable checks and records their gates', async () => {
    for (const [outcome, expectedGate] of [
      ['unclear', 'spec-clarity'],
      ['unavailable', 'spec-check'],
    ] as const) {
      const project = `private-spec-claim-${outcome}`;
      const task = await createTaskWithMetadata(`Task with ${outcome}`, { status: 'pending', ...dor }, project);
      const revision = await install(project);
      setHostLLMCaller(outcome === 'unavailable'
        ? async () => { throw new Error('assessment offline'); }
        : model('unclear'));
      await expect(updateTask(task.id, { status: 'in_progress' }))
        .rejects.toMatchObject({ code: 'task_spec_admission', gate: expectedGate });
      const after = await getTask(task.id);
      expect(after?.metadata).toMatchObject({
        status: 'pending',
        spec_gate: { kind: expectedGate, next_actor: 'agent' },
      });
      if (outcome === 'unclear') {
        expect(after?.metadata.spec_check).toMatchObject({ revision: revision.id, outcome: 'unclear' });
      } else {
        expect(after?.metadata.spec_check).toBeUndefined();
      }
    }
  });

  it('checks a pre-spec pending task when it is claimed', async () => {
    const project = 'private-spec-gate-legacy';
    const legacy = await createTaskWithMetadata('Legacy pending task', { status: 'pending', ...dor }, project);
    const { revision, head } = await installBaselineProjectSpec(project);
    await patchDocument(project, legacy.id, { created_at: head.createdAt - 1 });

    expect((await nextTasks({ collection: project })).ready.map(t => t.id)).toContain(legacy.id);
    setHostLLMCaller(model('conforms'));
    const claimed = await nextTasks({ collection: project, claim: true, session: 'claim-legacy' });
    expect(claimed.claimed).toMatchObject({ id: legacy.id });
    expect((await getTask(legacy.id))?.metadata).toMatchObject({
      status: 'in_progress',
      spec_check: { revision: revision.id, outcome: 'conforms' },
    });
  });

  describe('re-checks a task edited after its check (vuldin-743)', () => {
    const gateOf = (m: Record<string, any>) => (typeof m.spec_gate === 'string' ? JSON.parse(m.spec_gate) : m.spec_gate);

    it('editing a task re-checks it immediately, and acceptance uses the fresh check', async () => {
      const project = 'private-spec-recheck-edit';
      const revision = await install(project);
      setHostLLMCaller(model('needs-spec-change'));
      const task = await propose(project, 'Add an override flag for personal reads');
      expect(gateOf((await getTask(task.id))!.metadata)).toMatchObject({ kind: 'human-decision' });

      // The owner drops the override: the edit itself is judged against the active spec.
      setHostLLMCaller(model('conforms'));
      await updateTask(task.id, { acceptance: 'Personal reads are refused; there is no override.' });
      expect((await getTask(task.id))!.metadata).toMatchObject({
        spec_check: { revision: revision.id, outcome: 'conforms' },
      });
      await updateTask(task.id, { status: 'pending' });
      expect((await getTask(task.id))!.metadata).toMatchObject({
        status: 'pending', spec_check: { revision: revision.id, outcome: 'conforms' },
      });
    });

    it('accepting re-checks an unclear task once its text is clarified', async () => {
      const project = 'private-spec-recheck-unclear';
      await install(project);
      setHostLLMCaller(model('unclear'));
      const task = await propose(project, 'Bring the gate up to date');
      setHostLLMCaller(async () => { throw new Error('the model must not be called before the edit'); });
      await expect(updateTask(task.id, { status: 'pending' })).rejects.toMatchObject({ gate: 'spec-clarity' });

      setHostLLMCaller(model('conforms'));
      await updateTask(task.id, { value: 'Re-check a task edited after its check, restoring ADMISSION-1.' });
      expect((await getTask(task.id))!.metadata).toMatchObject({
        spec_check: { outcome: 'conforms' },
      });
      await updateTask(task.id, { status: 'pending' });
      expect((await getTask(task.id))!.metadata.status).toBe('pending');
    });

    it('accepting re-checks a task whose spec-change request was cancelled', async () => {
      const project = 'private-spec-recheck-withdrawn';
      await install(project);
      setHostLLMCaller(model('needs-spec-change'));
      const task = await propose(project, 'Task whose request is withdrawn');
      const request = gateOf((await getTask(task.id))!.metadata).target as string;
      expect(request).toBeTruthy();
      await closeTask(request, { resolution: 'cancelled', reason: 'the owner reshaped the task' });

      setHostLLMCaller(model('conforms'));
      await updateTask(task.id, { status: 'pending' });
      const after = (await getTask(task.id))!.metadata;
      expect(after.status).toBe('pending');
      expect(String(after.depends_on ?? '')).not.toContain(request);
    });

    it('does not call the model again when neither the task nor the spec changed', async () => {
      const project = 'private-spec-recheck-unchanged';
      await install(project);
      setHostLLMCaller(model('needs-spec-change'));
      const task = await propose(project, 'Task judged once');
      setHostLLMCaller(async () => { throw new Error('the model must not be called'); });
      await expect(updateTask(task.id, { status: 'pending' })).rejects.toMatchObject({ gate: 'spec-change' });
    });

    it('does not reassess or duplicate an item for a pending task waiting on an open spec-change batch', async () => {
      const project = 'private-spec-recheck-open-batch';
      const base = await install(project);
      await installHumanRevision(
        project,
        base.id,
        `${base.content}\n### DEMO-GATE-1 — Gate rule {authority=human-only}\nExisting gate rule.\n`,
      );
      let checks = 0;
      const made = await createTaskWithMetadata('Task waiting on a spec change', { ...dor }, project, {
        specAssessmentCall: async () => {
          checks++;
          return JSON.stringify({
            outcome: 'needs-spec-change',
            clauses: ['SCOPE-2'],
            revise: ['DEMO-GATE-1'],
            edits: [{ clause_id: 'DEMO-GATE-1', action: 'replace', content: 'Revised gate rule.' }],
            rationale: 'Needs a project-rule revision.',
          });
        },
      });
      expect(checks).toBe(1);
      expect(made.metadata.spec_gate?.target).toBeTruthy();
      // This is the queued-task shape that triggered the bug: a pending task
      // whose existing plain check is non-conforming and whose gate is open.
      await patchDocument(project, made.id, { status: 'pending' });
      const batchId = made.metadata.spec_gate.target as string;
      const before = (await getTask(batchId))?.metadata.spec_change_batch.items.length;
      setHostLLMCaller(async () => { throw new Error('the model must not be called while the batch is open'); });
      await expect(updateTask(made.id, { status: 'in_progress' }, { session: 'claim-open-batch' }))
        .rejects.toMatchObject({ code: 'task_spec_admission', gate: 'spec-change' });
      expect(checks).toBe(1);
      expect((await getTask(batchId))?.metadata.spec_change_batch.items).toHaveLength(before);
      expect((await getTask(made.id))?.metadata.status).toBe('pending');
    });

    it('does not offer a pending task behind an open spec-change batch even when its check admits', async () => {
      const project = 'private-spec-queue-open-batch';
      const revision = await install(project);
      await addDocument(project, 'open-spec-batch', 'Open spec-change batch', {
        type: 'task', status: 'proposed', priority: 'medium', tags: [], notes: '', ...dor,
      });
      await addDocument(project, 'task-queued-batch', 'Task waiting on the open batch', {
        type: 'task', status: 'pending', priority: 'medium', tags: [], notes: '', ...dor,
        spec_check: check(revision),
        spec_gate: {
          kind: 'spec-change',
          reason: 'waiting on the open spec-change batch',
          next_actor: 'agent',
          target: 'open-spec-batch',
        },
      });
      const queue = await nextTasks({ collection: project });
      expect(queue.ready.map(t => t.id)).not.toContain('task-queued-batch');
      expect(queue.skipped.find(s => s.id === 'task-queued-batch')?.reason).toContain('waiting on the open spec-change batch');
      setHostLLMCaller(async () => { throw new Error('the model must not be called while the batch is open'); });
      await expect(updateTask('task-queued-batch', { status: 'in_progress' }))
        .rejects.toMatchObject({ code: 'task_spec_admission', gate: 'spec-change' });
      expect((await getTask('task-queued-batch'))?.metadata.status).toBe('pending');
    });

    it('accepting re-checks a check made against an older revision', async () => {
      const project = 'private-spec-recheck-stale';
      const v1 = await install(project);
      const task = await propose(project, 'Task checked under v1', { spec_check: check(v1, 'needs-spec-change') });
      const v2 = await installHumanRevision(
        project, v1.id,
        `${DEFAULT_PROJECT_SPEC.content}\n### TEST-EXTRA-2 — Extra rule {authority=human-only}\nKeep the newer rule.\n`,
      );
      setHostLLMCaller(model('conforms'));
      await updateTask(task.id, { status: 'pending' });
      expect((await getTask(task.id))!.metadata).toMatchObject({ status: 'pending', spec_check: { revision: v2.id } });
    });

    it('editing a pending task re-checks it immediately, and claiming does not ask again', async () => {
      const project = 'private-spec-recheck-claim';
      const revision = await install(project);
      const edited = await createTaskWithMetadata('Pending task edited later', { status: 'pending', ...dor, spec_check: check(revision) }, project);
      let calls = 0;
      setHostLLMCaller(async () => { calls++; return model('conforms')(); });
      await updateTask(edited.id, { notes: 'Scope widened after the check.' });
      expect(calls).toBe(1);
      expect((await getTask(edited.id))!.metadata.spec_check.assessed_at).not.toBe(1_800_000_000);

      // Fingerprinted by that check: a second claim cycle does not ask again.
      await updateTask(edited.id, { status: 'in_progress' }, { session: 'recheck-claim' });
      expect(calls).toBe(1);
      await updateTask(edited.id, { status: 'pending' }, { session: 'recheck-claim' });
      await updateTask(edited.id, { status: 'in_progress' }, { session: 'recheck-claim' });
      expect(calls).toBe(1);
    });
  });

  it('does not re-run a current conforming check when claiming', async () => {
    const project = 'private-spec-gate-current';
    const revision = await install(project);
    const task = await createTaskWithMetadata('Already checked task', {
      status: 'pending', ...dor, spec_check: check(revision),
    }, project);
    setHostLLMCaller(async () => { throw new Error('the model must not be called'); });
    const claimed = await nextTasks({ collection: project, claim: true, session: 'claim-current' });
    expect(claimed.claimed).toMatchObject({ id: task.id });
    expect((await getTask(task.id))?.metadata).toMatchObject({
      status: 'in_progress',
      spec_check: { revision: revision.id, outcome: 'conforms' },
    });
  });

  it('re-assesses the task content supplied with a claim', async () => {
    const project = 'private-spec-gate-claim-edit';
    const revision = await install(project);
    const task = await createTaskWithMetadata('Old task wording', {
      status: 'pending', ...dor, spec_check: check(revision),
    }, project);
    let prompt = '';
    setHostLLMCaller(async (request) => {
      prompt = request.messages.map(message => message.content).join('\n');
      return JSON.stringify({
        outcome: 'conforms',
        clauses: ['SCOPE-2'],
        rationale: 'The edited task still fits the spec.',
      });
    });
    await updateTask(task.id, {
      status: 'in_progress',
      title: 'New task wording',
      notes: 'New scope note',
    }, { session: 'claim-edit', actor: 'agent' });
    expect(prompt).toContain('New task wording');
    expect(prompt).toContain('New scope note');
    expect((await getTask(task.id))?.metadata).toMatchObject({
      status: 'in_progress',
      spec_check: { revision: revision.id, outcome: 'conforms' },
    });
  });

  it('completes a missing definition of ready from the claim update', async () => {
    const project = 'private-spec-gate-claim-dor';
    await install(project);
    await addDocument(project, 'task-claim-dor', 'Task with ready fields supplied at claim', {
      type: 'task', status: 'pending', priority: 'medium', tags: [], notes: '',
      acceptance: 'A check', size_hint: 'small',
    });
    setHostLLMCaller(model('conforms'));
    await updateTask('task-claim-dor', {
      status: 'in_progress',
      value: 'Why this matters',
    }, { session: 'claim-dor', actor: 'agent' });
    expect((await getTask('task-claim-dor'))?.metadata).toMatchObject({
      status: 'in_progress',
      value: 'Why this matters',
      spec_check: { outcome: 'conforms' },
    });
  });

  it('holds the claim lease while the claim-time assessment runs', async () => {
    const project = 'private-spec-gate-claim-race';
    const task = await createTaskWithMetadata('Claim race task', { status: 'pending', ...dor }, project);
    const revision = await install(project);
    let assessmentStarted!: () => void;
    const started = new Promise<void>(resolve => { assessmentStarted = resolve; });
    let releaseAssessment!: () => void;
    const released = new Promise<void>(resolve => { releaseAssessment = resolve; });
    let calls = 0;
    setHostLLMCaller(async () => {
      calls += 1;
      if (calls === 1) {
        assessmentStarted();
        await released;
      }
      return JSON.stringify({ outcome: 'conforms', clauses: ['SCOPE-2'], rationale: 'The task fits.' });
    });
    const first = updateTask(task.id, { status: 'in_progress' }, { session: 'race-first', actor: 'agent' });
    await started;
    try {
      await expect(updateTask(task.id, { status: 'in_progress' }, { session: 'race-second', actor: 'agent' }))
        .rejects.toMatchObject({ code: 'task_claimed' });
      expect(calls).toBe(1);
    } finally {
      releaseAssessment();
    }
    await expect(first).resolves.toMatchObject({ id: task.id });
    expect((await getTask(task.id))?.metadata).toMatchObject({
      status: 'in_progress',
      spec_check: { revision: revision.id, outcome: 'conforms' },
      claim: { session: 'race-first' },
    });
  });

  it('replaces a stale check with the unavailable gate at claim time', async () => {
    const project = 'private-spec-gate-claim-unavailable';
    const v1 = await install(project);
    const task = await createTaskWithMetadata('Task checked before the revision', {
      status: 'pending', ...dor, spec_check: check(v1),
    }, project);
    await installHumanRevision(
      project, v1.id,
      `${DEFAULT_PROJECT_SPEC.content}\n### TEST-EXTRA-3 — Another new rule {authority=human-only}\nKeep this rule.\n`,
    );
    setHostLLMCaller(async () => { throw new Error('assessment offline'); });
    await expect(updateTask(task.id, { status: 'in_progress' }))
      .rejects.toMatchObject({ code: 'task_spec_admission', gate: 'spec-check' });
    const after = await getTask(task.id);
    expect(after?.metadata).toMatchObject({
      status: 'pending',
      spec_gate: { kind: 'spec-check', next_actor: 'agent', reason: expect.stringContaining('assessment offline') },
    });
    expect(after?.metadata.spec_check).toBeUndefined();
  });

  it('keeps pending tasks with an incomplete definition of ready out of the queue', async () => {
    const project = 'private-spec-gate-queue-dor';
    const revision = await install(project);
    await addDocument(project, 'task-queue-dor', 'Task missing ready fields', {
      type: 'task', status: 'pending', priority: 'medium', tags: [], notes: '',
      acceptance: 'A check', size_hint: 'small', spec_check: check(revision),
    });
    const queue = await nextTasks({ collection: project });
    expect(queue.ready.map(t => t.id)).not.toContain('task-queue-dor');
    expect(queue.skipped.find(s => s.id === 'task-queue-dor')?.reason).toContain('definition of ready');
  });

  it('keeps a pending human-gated task out of the queue and refuses its claim', async () => {
    const project = 'private-spec-gate-human-pending';
    const revision = await install(project);
    await addDocument(project, 'task-human-pending', 'Task resolving a spec conflict', {
      type: 'task', status: 'pending', priority: 'medium', tags: [], notes: '', ...dor,
      spec_check: check(revision, 'conflict'),
    });
    const queue = await nextTasks({ collection: project });
    expect(queue.ready.map(t => t.id)).not.toContain('task-human-pending');
    expect(queue.skipped.find(s => s.id === 'task-human-pending')?.spec).toMatchObject({
      gate: { kind: 'human-decision', next_actor: 'human' },
    });
    await expect(updateTask('task-human-pending', { status: 'in_progress' }))
      .rejects.toMatchObject({ code: 'task_spec_admission', gate: 'human-decision' });
    const after = (await getTask('task-human-pending'))?.metadata;
    expect(after).toMatchObject({
      status: 'proposed',
      spec_gate: { kind: 'human-decision', next_actor: 'human', target: expect.any(String) },
    });
    expect(after?.waits_on).toContain(after?.spec_gate.target);
  });

  it('normalizes a spec-read failure during accept or claim to proposed with a spec-check gate', async () => {
    for (const [mode, status, target] of [
      ['accept', 'proposed', 'pending'],
      ['claim', 'pending', 'in_progress'],
    ] as const) {
      const project = `private-spec-read-failure-${mode}`;
      const task = await createTaskWithMetadata(`Spec read failure during ${mode}`, { status, ...dor }, project);
      await addDocument(project, projectSpecHeadDocumentId(project), `Corrupt project specification for ${project}`, {
        type: 'project_spec',
        project,
        active_revision_id: 'missing-revision',
        active_revision_sequence: 1,
        active_revision_hash: 'a'.repeat(64),
        created_at: 100,
        updated_at: 100,
        is_synced: false,
      });
      await expect(updateTask(task.id, { status: target }))
        .rejects.toMatchObject({ code: 'task_spec_admission', gate: 'spec-check' });
      expect((await getTask(task.id))?.metadata).toMatchObject({
        status: 'proposed',
        spec_gate: {
          kind: 'spec-check',
          next_actor: 'agent',
          reason: expect.stringContaining('the project spec could not be read while admitting this task'),
        },
      });
    }
  });

  it('accepts and claims after a transient assessor failure, retrying automatically', async () => {
    for (const [mode, status, target] of [
      ['accept', 'proposed', 'pending'],
      ['claim', 'pending', 'in_progress'],
    ] as const) {
      const project = `private-spec-retry-${mode}`;
      const task = await createTaskWithMetadata(`Transient assessor failure during ${mode}`, { status, ...dor }, project);
      const revision = await install(project);
      let calls = 0;
      setHostLLMCaller(async () => {
        calls++;
        if (calls === 1) throw new Error('assessor timed out');
        return JSON.stringify({
          outcome: 'conforms', clauses: ['SCOPE-2'], rationale: 'The task stays inside the specified behavior.',
        });
      });
      await updateTask(task.id, { status: target }, { session: `retry-${mode}`, actor: 'agent' });
      expect(calls, mode).toBe(2);
      expect((await getTask(task.id))?.metadata, mode).toMatchObject({
        status: target,
        spec_check: { revision: revision.id, outcome: 'conforms' },
      });
    }
  });

  it('normalizes a claim-time conflict assessment to proposed with a target decision', async () => {
    const project = 'private-spec-claim-conflict-target';
    const task = await createTaskWithMetadata('Pending task that conflicts at assessment', { status: 'pending', ...dor }, project);
    const revision = await install(project);
    setHostLLMCaller(model('conflict'));
    await expect(updateTask(task.id, { status: 'in_progress' }))
      .rejects.toMatchObject({ code: 'task_spec_admission', gate: 'human-decision' });
    const after = (await getTask(task.id))?.metadata;
    expect(after).toMatchObject({
      status: 'proposed',
      spec_check: { revision: revision.id, outcome: 'conflict' },
      spec_gate: { kind: 'human-decision', next_actor: 'human', target: expect.any(String) },
    });
    expect(after?.waits_on).toContain(after?.spec_gate.target);
  });

  it('keeps pending tasks behind unresolved agent spec gates out of the queue', async () => {
    const project = 'private-spec-gate-agent-pending';
    const revision = await install(project);
    await addDocument(project, 'task-missing-check', 'Task whose check is missing', {
      type: 'task', status: 'pending', priority: 'medium', tags: [], notes: '', ...dor,
    });
    await addDocument(project, 'task-agent-spec-change', 'Task needing a spec change', {
      type: 'task', status: 'pending', priority: 'medium', tags: [], notes: '', ...dor,
      spec_check: check(revision, 'needs-spec-change'),
    });
    await addDocument(project, 'task-agent-spec-clarity', 'Task whose spec fit is unclear', {
      type: 'task', status: 'pending', priority: 'medium', tags: [], notes: '', ...dor,
      spec_check: check(revision, 'unclear'),
    });
    const queue = await nextTasks({ collection: project });
    expect(queue.ready.map(t => t.id)).toEqual(['task-missing-check']);
    expect(queue.skipped.find(s => s.id === 'task-agent-spec-change')?.spec).toMatchObject({
      gate: { kind: 'spec-change', next_actor: 'agent' },
    });
    expect(queue.skipped.find(s => s.id === 'task-agent-spec-clarity')?.spec).toMatchObject({
      gate: { kind: 'spec-clarity', next_actor: 'agent' },
    });
  });

  it('keeps complete pending work with a stale definition-of-ready gate in the queue', async () => {
    const project = 'private-spec-gate-dor-stale';
    const revision = await install(project);
    await addDocument(project, 'task-dor-stale', 'Task whose readiness gate is stale', {
      type: 'task', status: 'pending', priority: 'medium', tags: [], notes: '', ...dor,
      spec_check: check(revision),
      spec_gate: { kind: 'definition-of-ready', next_actor: 'agent', reason: 'definition of ready was incomplete' },
    });
    const queue = await nextTasks({ collection: project });
    expect(queue.ready.map(t => t.id)).toContain('task-dor-stale');
  });

  it('enforces the definition of ready after a fresh claim-time check', async () => {
    const project = 'private-spec-gate-dor';
    const revision = await install(project);
    await addDocument(project, 'task-spec-dor', 'Task missing its definition of ready', {
      type: 'task', status: 'pending', priority: 'medium', tags: [], notes: '',
      acceptance: 'A check', size_hint: 'small',
    });
    setHostLLMCaller(model('conforms'));
    await expect(updateTask('task-spec-dor', { status: 'in_progress' }))
      .rejects.toBeInstanceOf(TaskDefinitionOfReadyError);
    expect((await getTask('task-spec-dor'))?.metadata).toMatchObject({
      status: 'pending',
      spec_check: { revision: revision.id, outcome: 'conforms' },
      spec_gate: { kind: 'definition-of-ready', next_actor: 'agent' },
    });
  });

  it('gates a failing claim and claims the next ready task', async () => {
    const project = 'private-spec-gate-next';
    const ambiguous = await createTaskWithMetadata('Ambiguous high-priority task', {
      status: 'pending', priority: 'high', ...dor,
    }, project);
    const clear = await createTaskWithMetadata('Clear low-priority task', {
      status: 'pending', priority: 'low', ...dor,
    }, project);
    await install(project);
    setHostLLMCaller(async (request) => {
      const prompt = request.messages.map(message => message.content).join('\n');
      return prompt.includes('Ambiguous high-priority task')
        ? JSON.stringify({ outcome: 'unclear', clauses: ['SCOPE-2'], rationale: 'The task is ambiguous.' })
        : JSON.stringify({ outcome: 'conforms', clauses: ['SCOPE-2'], rationale: 'The task fits the spec.' });
    });
    const claimed = await nextTasks({ collection: project, claim: true, session: 'claim-next' });
    expect(claimed.claimed).toMatchObject({ id: clear.id });
    expect((await getTask(ambiguous.id))?.metadata).toMatchObject({
      status: 'pending',
      spec_gate: { kind: 'spec-clarity', next_actor: 'agent' },
    });
    expect((await getTask(clear.id))?.metadata).toMatchObject({
      status: 'in_progress',
      spec_check: { outcome: 'conforms' },
    });
  });

  it('uses existing dependency and decision gates on top of a conforming check', async () => {
    const project = 'private-spec-gate-open';
    const revision = await install(project);
    const dependency = await createTaskWithMetadata('Open prerequisite', { status: 'pending', ...dor }, project);
    const gated = await createTaskWithMetadata('Waiting on prerequisite', {
      status: 'pending', ...dor, spec_check: check(revision), depends_on: [dependency.id],
    }, project);
    const decision = await storeMemory('Pick an approach', {
      collection: project,
      typed: { kind: 'decision', status: 'needed', owner: 'tester', options: ['a', 'b'] },
    });
    const waiting = await createTaskWithMetadata('Waiting on a decision', {
      status: 'pending', ...dor, spec_check: check(revision), waits_on: decision.ids,
    }, project);

    const queue = await nextTasks({ collection: project });
    expect(queue.ready.map(t => t.id)).not.toContain(gated.id);
    expect(queue.skipped.find(s => s.id === gated.id)?.reason).toContain(dependency.id);
    expect(queue.ready.map(t => t.id)).not.toContain(waiting.id);
    expect(queue.skipped.find(s => s.id === waiting.id)?.reason).toContain('waiting on');
  });

  it('leaves projects without a spec on the old admission rule', async () => {
    const project = 'private-spec-gate-legacy-free';
    const task = await propose(project, 'Task without a project spec');
    await updateTask(task.id, { status: 'pending' });
    expect((await getTask(task.id))?.metadata.status).toBe('pending');
    expect((await nextTasks({ collection: project })).ready.map(t => t.id)).toContain(task.id);
  });

  it('reports spec-gated proposed tasks in the ready queue by their actual gate', async () => {
    const project = 'private-spec-gate-queue-reason';
    const revision = await install(project);
    const task = await propose(project, 'Conflicting proposed task', {
      spec_check: check(revision, 'conflict'),
    });
    const queue = await nextTasks({ collection: project });
    expect(queue.ready.map(t => t.id)).not.toContain(task.id);
    expect(queue.skipped.find(s => s.id === task.id)?.reason).toContain('conflicts with the active spec');
    expect(queue.skipped.find(s => s.id === task.id)?.spec?.gate).toMatchObject({
      kind: 'human-decision',
      next_actor: 'human',
    });
  });

  it('fails closed in the ready queue when the project spec head points at a missing revision', async () => {
    const project = 'private-spec-gate-corrupt';
    await addDocument(project, projectSpecHeadDocumentId(project), `Project specification for ${project}`, {
      type: 'project_spec',
      project,
      active_revision_id: 'missing-revision',
      active_revision_sequence: 1,
      active_revision_hash: 'a'.repeat(64),
      created_at: 100,
      updated_at: 100,
      is_synced: false,
    });
    const task = await createTaskWithMetadata('Task under corrupt spec', { status: 'pending', ...dor }, project);
    const queue = await nextTasks({ collection: project });
    expect(queue.ready.map(t => t.id)).not.toContain(task.id);
    expect(queue.skipped.find(s => s.id === task.id)?.reason).toContain('project spec is unavailable');
  });

  describe('admission on every entry to ready or active work, edits and reopens', () => {
    it('validates paused creation and keeps a conforming paused task paused at ready', async () => {
      const project = 'private-spec-blocked-create';
      const revision = await install(project);
      setHostLLMCaller(model('conforms'));
      const blocked = await createTaskWithMetadata('Paused task with ready fields', { status: 'pending', paused: true, blockedReason: 'waiting', ...dor }, project, { allowDuplicate: true });
      expect(blocked.metadata).toMatchObject({
        status: 'pending',
        paused: true,
        spec_check: { revision: revision.id, outcome: 'conforms' },
      });
      await expect(createTaskWithMetadata('Paused task without ready fields', { status: 'pending', paused: true }, project, { allowDuplicate: true }))
        .rejects.toBeInstanceOf(TaskDefinitionOfReadyError);
    });

    it('resumes a paused ready task at ready without re-accepting it', async () => {
      const project = 'private-spec-blocked-pending';
      await install(project);
      setHostLLMCaller(model('conforms'));
      const task = await createTaskWithMetadata('Paused ready then resumed', { status: 'pending', paused: true, blockedReason: 'waiting', ...dor }, project, { allowDuplicate: true });
      const before = (await getTask(task.id))!.metadata;
      expect(before).toMatchObject({ status: 'pending', paused: true, spec_check: { outcome: 'conforms' } });
      await updateTask(task.id, { paused: true, blockedReason: 'waiting' });
      const resumed = await updateTask(task.id, { paused: false });
      expect(resumed.metadata).toMatchObject({ status: 'pending', spec_check: before.spec_check });
      expect(resumed.metadata.paused).toBeUndefined();
    });

    it('refreshes and enforces admission for paused work entering in_progress or verifying', async () => {
      const project = 'private-spec-blocked-active';
      const revision = await install(project);
      setHostLLMCaller(model('conforms'));
      const blocked = await createTaskWithMetadata('Paused task ready to start', { status: 'pending', paused: true, blockedReason: 'waiting', ...dor }, project, { allowDuplicate: true });
      await updateTask(blocked.id, { status: 'in_progress', paused: false }, { session: 'blocked-start', actor: 'agent' });
      expect((await getTask(blocked.id))?.metadata).toMatchObject({
        status: 'in_progress',
        spec_check: { revision: revision.id, outcome: 'conforms' },
      });

      const refused = await createTaskWithMetadata('Paused task with unclear work', { status: 'pending', paused: true, blockedReason: 'waiting', ...dor }, project, { allowDuplicate: true });
      await patchDocument(project, refused.id, { spec_check: check(revision, 'unclear') });
      setHostLLMCaller(model('unclear'));
      await expect(updateTask(refused.id, { status: 'verifying', paused: false }, { session: 'blocked-verify', actor: 'agent' }))
        .rejects.toMatchObject({ code: 'task_spec_admission', gate: 'spec-clarity' });
      expect((await getTask(refused.id))?.metadata).toMatchObject({
        status: 'pending',
        paused: true,
        spec_check: { outcome: 'unclear' },
      });
    });

    it('revalidates on reopen from complete and refuses an unadmitted reopen', async () => {
      const project = 'private-spec-reopen-guard';
      const revision = await install(project);
      setHostLLMCaller(model('conforms'));
      const task = await createTaskWithMetadata('Closed task to reopen', { status: 'pending', ...dor }, project, { allowDuplicate: true });
      await closeTask(task.id, { resolution: 'cancelled', reason: 'paused' }, { actor: 'agent' });
      let calls = 0;
      setHostLLMCaller(async () => { calls++; return model('conforms')(); });
      await updateTask(task.id, { status: 'pending' }, { actor: 'agent' });
      expect(calls).toBe(1);
      expect((await getTask(task.id))?.metadata).toMatchObject({
        status: 'pending',
        spec_check: { revision: revision.id, outcome: 'conforms' },
      });

      const refused = await createTaskWithMetadata('Closed task to reopen badly', { status: 'pending', ...dor }, project, { allowDuplicate: true });
      await closeTask(refused.id, { resolution: 'cancelled', reason: 'paused' }, { actor: 'agent' });
      setHostLLMCaller(model('unclear'));
      await expect(updateTask(refused.id, { status: 'pending' }, { actor: 'agent' }))
        .rejects.toMatchObject({ code: 'task_spec_admission', gate: 'spec-clarity' });
      expect((await getTask(refused.id))?.metadata.status).toBe('complete');
    });

    it('revalidates a task edit immediately and records the gate without changing its state', async () => {
      const project = 'private-spec-edit-immediate';
      const revision = await install(project);
      setHostLLMCaller(model('conforms'));
      const task = await createTaskWithMetadata('Task whose scope will change', { status: 'pending', ...dor }, project, { allowDuplicate: true });
      setHostLLMCaller(model('unclear'));
      await updateTask(task.id, { notes: 'Scope widened after the check.' });
      expect((await getTask(task.id))?.metadata).toMatchObject({
        status: 'pending',
        spec_check: { revision: revision.id, outcome: 'unclear' },
        spec_gate: { kind: 'spec-clarity', next_actor: 'agent' },
      });
    });

    it('revalidates edits on active work without changing its state', async () => {
      const project = 'private-spec-edit-active';
      const revision = await install(project);
      setHostLLMCaller(model('conforms'));
      const task = await createTaskWithMetadata('Active task whose scope will change', { status: 'pending', ...dor }, project, { allowDuplicate: true });
      await updateTask(task.id, { status: 'in_progress' }, { session: 'edit-active', actor: 'agent' });
      setHostLLMCaller(model('unclear'));
      await updateTask(task.id, { notes: 'Scope widened while active.' });
      expect((await getTask(task.id))?.metadata).toMatchObject({
        status: 'in_progress',
        spec_check: { revision: revision.id, outcome: 'unclear' },
        spec_gate: { kind: 'spec-clarity', next_actor: 'agent' },
      });
    });

    it('refreshes a stale paused task check when it enters verifying', async () => {
      const project = 'private-spec-blocked-stale';
      const v1 = await install(project);
      setHostLLMCaller(model('conforms'));
      const blocked = await createTaskWithMetadata('Paused task with a stale check', { status: 'pending', paused: true, blockedReason: 'waiting', ...dor }, project, { allowDuplicate: true });
      const v2 = await installHumanRevision(
        project,
        v1.id,
        `${DEFAULT_PROJECT_SPEC.content}\n### TEST-EXTRA-BLOCKED — Stale check rule {authority=human-only}\nKeep this rule.\n`,
      );
      setHostLLMCaller(model('conforms'));
      await updateTask(blocked.id, { status: 'verifying', paused: false }, { session: 'blocked-stale', actor: 'agent' });
      expect((await getTask(blocked.id))?.metadata).toMatchObject({
        status: 'verifying',
        spec_check: { revision: v2.id, outcome: 'conforms' },
      });
    });

    it('validates a caller-supplied check on an ordinary update', async () => {
      const project = 'private-spec-supplied-check';
      const v1 = await install(project);
      setHostLLMCaller(model('conforms'));
      const task = await createTaskWithMetadata('Task with caller-supplied check', { status: 'pending', ...dor }, project, { allowDuplicate: true });
      await installHumanRevision(
        project,
        v1.id,
        `${DEFAULT_PROJECT_SPEC.content}\n### TEST-EXTRA-SUPPLIED — Supplied check rule {authority=human-only}\nKeep this rule.\n`,
      );
      await expect(updateTask(task.id, { notes: 'edited', spec_check: check(v1) }))
        .rejects.toMatchObject({ code: 'task_spec_admission', gate: 'spec-check' });
      const after = (await getTask(task.id))?.metadata;
      expect(after?.status).toBe('pending');
      expect(after?.spec_check).toMatchObject({ revision: v1.id });
      expect(after?.notes ?? '').not.toBe('edited');
    });

    it('refuses every entry into pending, in_progress or verifying for an unadmitted task', async () => {
      const project = 'private-spec-transition-matrix';
      const revision = await install(project);
      const sources = ['proposed', 'pending', 'in_progress', 'verifying', 'complete'] as const;
      const targets = ['pending', 'in_progress', 'verifying'] as const;
      for (const source of sources) {
        for (const target of targets) {
          if (source === target) continue;
          const id = `task-${source}-to-${target}`;
          await addDocument(project, id, `Move ${source} to ${target}`, {
            type: 'task',
            status: source,
            priority: 'medium',
            tags: [],
            notes: '',
            ...dor,
            ...(source === 'complete' ? { resolution: 'cancelled', close_reason: 'test' } : {}),
            spec_check: check(revision, 'conflict'),
          });
          const error = await updateTask(id, { status: target }, { session: `sess-${id}`, actor: 'agent' })
            .catch((e: unknown) => e);
          if (source === 'proposed' && target !== 'pending') {
            expect(error).toBeInstanceOf(TaskIntakeError);
          } else if (source === 'complete' && target !== 'pending') {
            expect(error).toBeInstanceOf(TaskReopenError);
          } else {
            expect(error).toMatchObject({ code: 'task_spec_admission', gate: 'human-decision' });
          }
          const humanGatedPendingRefusal = source === 'pending'
            && (target === 'in_progress' || target === 'verifying');
          expect((await getTask(id))?.metadata.status).toBe(humanGatedPendingRefusal ? 'proposed' : source);
        }
      }
    });
  });
});
