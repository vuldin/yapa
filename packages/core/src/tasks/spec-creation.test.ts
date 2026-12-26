import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, getDocumentsByIds, getDocumentsByFilter, resetStore, setStore } from '../store/index.js';
import { installBaselineProjectSpec, publishProjectSpecRevision, recordHumanSpecApproval, type ProjectSpecRevision } from '../specs/store.js';
import type { TaskSpecCheck, TaskSpecCheckOutcome } from '../specs/admission.js';
import { createTask, createTaskWithMetadata, ensureSpecChangeTask } from './create.js';
import { completeTask, getTask, updateTask } from './update.js';
import { nextTasks } from './next.js';
import { applyWorkItems } from './supervise.js';
import { ensureWorkstreamFlow } from '../flows/workstream.js';
import { setHostLLMCaller } from '../curation/provider.js';
import { captureTurn, type CaptureDeps } from '../curation/capture.js';

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-spec-creation-'));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_SYNC_ENABLED: 'false',
    YAPA_LOCAL_STORE_PATH: join(root, 'store'),
    YAPA_LOCAL_COORD_DIR: join(root, 'coord'),
    YAPA_TASK_VERIFICATION_STRICT: 'false',
  }));
  setStore(createLocalStore(join(root, 'store')));
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

const dor = {
  value: 'The task is worth doing',
  acceptance: 'The task outcome is checked',
  size_hint: '<= 1 day',
};

function check(
  revision: ProjectSpecRevision,
  outcome: TaskSpecCheckOutcome = 'conforms',
  clauses: string[] = ['SCOPE-2'],
): TaskSpecCheck {
  return {
    revision: revision.id,
    outcome,
    clauses,
    ...(outcome === 'needs-spec-change' || outcome === 'auto-amendable' ? { revise: clauses } : {}),
    rationale: `Assessment for ${outcome}.`,
    assessor: 'agent:test',
    assessed_at: 1_800_000_000,
  };
}

function model(outcome: string, clauses: string[] = ['SCOPE-2'], rationale = `Assessment for ${outcome}.`) {
  return async () => JSON.stringify({
    outcome, clauses,
    ...(outcome === 'needs-spec-change' || outcome === 'auto-amendable' ? {
      revise: clauses,
      edits: clauses.map(clause => ({ clause_id: clause, action: 'replace', content: `Revised ${clause}.` })),
    } : {}),
    rationale,
  });
}

async function install(project: string): Promise<ProjectSpecRevision> {
  return (await installBaselineProjectSpec(project)).revision;
}

async function installWithClause(
  project: string, id: string, title: string, body: string,
): Promise<ProjectSpecRevision> {
  const base = (await installBaselineProjectSpec(project)).revision;
  const content = `${base.content}\n### ${id} — ${title} {authority=human-only}\n${body}\n`;
  const evidence = 'test project clause';
  const approval = await recordHumanSpecApproval({
    project, content, parentRevisionId: base.id, evidence, approvedBy: 'owner', channel: 'test-human',
  });
  return publishProjectSpecRevision({
    project,
    parentRevisionId: base.id,
    content,
    origin: 'human-approved',
    authorityBasis: `owner approved (${approval.id})`,
    evidence,
    approvalId: approval.id,
  });
}

describe('task creation spec admission', () => {
  it('records a conforming automatic check without accepting the intake task', async () => {
    const project = 'private-spec-create-auto';
    const revision = await install(project);
    let seen: any;
    const id = await createTask('Add an optional flag to an existing command', { ...dor }, project, {
      specAssessmentCall: async (request) => {
        seen = request;
        return model('conforms')();
      },
    });
    const made = await getTask(id);
    expect(made?.metadata).toMatchObject({
      status: 'proposed',
      spec_check: {
        revision: revision.id,
        outcome: 'conforms',
        clauses: ['SCOPE-2'],
        assessor: 'aux-llm',
      },
    });
    expect(made?.metadata.spec_gate).toBeUndefined();
    expect(seen.purpose).toBe('task_spec_check');
    expect(seen.messages[1].content).toContain('Add an optional flag to an existing command');
    // The ready queue offers the intake task to an agent, which still has to
    // accept it; the check itself does not move it out of intake.
    expect((await nextTasks({ collection: project })).ready.map(task => task.id)).toContain(id);
    await updateTask(id, { status: 'pending' });
    expect((await getTask(id))?.metadata.status).toBe('pending');
    expect((await nextTasks({ collection: project })).ready.map(task => task.id)).toContain(id);
  });

  it('keeps intake work in intake when an edit records a conforming check', async () => {
    const project = 'private-spec-intake-edit';
    const revision = await install(project);
    const id = await createTask('Draft an optional flag', { ...dor }, project, {
      specAssessmentCall: model('conforms'),
    });
    expect((await getTask(id))?.metadata).toMatchObject({
      status: 'proposed', spec_check: { revision: revision.id, outcome: 'conforms' },
    });
    setHostLLMCaller(async request => request.purpose === 'task_spec_check'
      ? model('conforms')()
      : '');
    try {
      await updateTask(id, { notes: 'More detail for the spec check.' });
    } finally {
      setHostLLMCaller(undefined);
    }
    expect((await getTask(id))?.metadata).toMatchObject({
      status: 'proposed', spec_check: { revision: revision.id, outcome: 'conforms' },
    });
    await updateTask(id, { status: 'pending' });
    expect((await getTask(id))?.metadata.status).toBe('pending');
  });

  it('uses a supplied current check without calling the model', async () => {
    const project = 'private-spec-create-supplied';
    const revision = await install(project);
    let called = 0;
    const made = await createTaskWithMetadata('Carry a precomputed check', {
      status: 'pending',
      ...dor,
      spec_check: check(revision),
    }, project, {
      specAssessmentCall: async () => {
        called++;
        return JSON.stringify({ outcome: 'conforms', clauses: ['SCOPE-2'], rationale: 'Should not run.' });
      },
    });
    expect(called).toBe(0);
    expect(made.metadata).toMatchObject({ status: 'pending', spec_check: { outcome: 'conforms' } });
  });

  it('admits a defect-fix check like conforms while a needs-spec-change task stays gated', async () => {
    const project = 'private-spec-create-defect-fix';
    const revision = await installWithClause(project, 'DEMO-CATEGORY-1', 'Category', 'A project category.');
    const fix = await createTaskWithMetadata('Restore behavior an existing clause already requires', {
      status: 'pending',
      ...dor,
      spec_check: check(revision, 'defect-fix', ['SCOPE-2']),
    }, project);
    expect(fix.metadata).toMatchObject({
      status: 'pending',
      spec_check: { revision: revision.id, outcome: 'defect-fix', clauses: ['SCOPE-2'] },
    });
    expect(fix.metadata.spec_gate).toBeUndefined();

    const needs = await createTaskWithMetadata('Add a brand-new externally visible behavior', {
      ...dor,
      spec_check: { ...check(revision, 'needs-spec-change', ['SCOPE-2']), revise: ['DEMO-CATEGORY-1'] },
    }, project);
    expect(needs.metadata).toMatchObject({
      status: 'proposed',
      spec_check: { outcome: 'needs-spec-change' },
      spec_gate: { kind: 'spec-change', next_actor: 'agent' },
    });
    expect(needs.metadata.spec_gate.target).toBeTruthy();

    const queue = await nextTasks({ collection: project });
    expect(queue.ready.map(task => task.id)).toContain(fix.id);
    expect(queue.ready.map(task => task.id)).not.toContain(needs.id);
  });

  it('builds an automatic spec-change request from the assessor\'s revise list', async () => {
    const project = 'private-spec-create-revise';
    await installWithClause(project, 'DEMO-CATEGORY-1', 'Category', 'A project category.');
    const id = await createTask('Change an existing rule', { ...dor }, project, {
      specAssessmentCall: async () => JSON.stringify({
        outcome: 'needs-spec-change',
        clauses: ['SCOPE-2'],
        revise: ['DEMO-CATEGORY-1'],
        edits: [{ clause_id: 'DEMO-CATEGORY-1', action: 'replace', content: 'Revised category rule.' }],
        rationale: 'Needs a category revision.',
      }),
    });
    const made = await getTask(id);
    expect(made?.metadata.status).toBe('proposed');
    expect(made?.metadata.spec_gate).toMatchObject({ kind: 'spec-change', next_actor: 'agent' });
    expect(String(made?.metadata.spec_gate.reason)).toContain(`target: ${project}'s own spec`);
    const gateId = made?.metadata.spec_gate?.target as string;
    expect(gateId).toBeTruthy();
    const gate = await getTask(gateId);
    expect(gate?.title).toBe(`Spec-change batch: ${project}'s own spec`);
    expect(gate?.metadata.spec_change_request).toMatchObject({
      clauses: ['DEMO-CATEGORY-1'],
      target: `project:${project}`,
    });
    expect(gate?.metadata.spec_change_batch.items[0]).toMatchObject({
      clauses: ['DEMO-CATEGORY-1'],
      generatedEdits: [{
        clauseId: 'DEMO-CATEGORY-1',
        action: 'replace',
        content: 'Revised category rule.',
      }],
    });
    expect(gate?.metadata.spec_change_request.proposedChange).toContain('Change goal: Change an existing rule');
    expect(gate?.metadata.spec_change_request.proposedChange).toContain('Needs a category revision.');
    expect(gate?.metadata.spec_change_request.proposedChange).toContain('currently active revision');
  });

  it('does not open a spec-change item when the automatic check omits generated edits', async () => {
    const project = 'private-spec-create-no-edits';
    await installWithClause(project, 'DEMO-NO-EDITS-1', 'No edits', 'A project rule.');
    let calls = 0;
    const id = await createTask('Change a rule without generated edits', { ...dor }, project, {
      specAssessmentCall: async () => {
        calls++;
        return JSON.stringify({
          outcome: 'needs-spec-change',
          clauses: ['SCOPE-2'],
          revise: ['DEMO-NO-EDITS-1'],
          rationale: 'Needs a project rule revision.',
        });
      },
    });
    expect(calls).toBe(2);
    expect((await getTask(id))?.metadata).toMatchObject({
      status: 'proposed',
      spec_gate: { kind: 'spec-check', next_actor: 'agent' },
    });
    const batches = (await getDocumentsByFilter(project, { type: 'task' }, 1000))
      .filter(doc => doc.metadata.spec_change_batch);
    expect(batches).toHaveLength(0);
  });

  it('does not open a spec-change item for generated edits that change nothing', async () => {
    const project = 'private-spec-create-no-op-edit';
    await installWithClause(project, 'DEMO-NO-OP-1', 'No-op rule', 'An unchanged project rule.');
    let calls = 0;
    const id = await createTask('Restate a rule without changing it', { ...dor }, project, {
      specAssessmentCall: async () => {
        calls++;
        return JSON.stringify({
          outcome: 'needs-spec-change',
          clauses: ['SCOPE-2'],
          revise: ['DEMO-NO-OP-1'],
          edits: [{ clause_id: 'DEMO-NO-OP-1', action: 'replace', content: 'An unchanged project rule.' }],
          rationale: 'Needs a project rule revision.',
        });
      },
    });
    expect(calls).toBe(2);
    expect((await getTask(id))?.metadata).toMatchObject({
      status: 'proposed',
      spec_gate: { kind: 'spec-check', next_actor: 'agent' },
    });
    const batches = (await getDocumentsByFilter(project, { type: 'task' }, 1000))
      .filter(doc => doc.metadata.spec_change_batch);
    expect(batches).toHaveLength(0);
  });

  it('omits a no-op generated edit when ensureSpecChangeTask is called directly', async () => {
    const project = 'private-spec-create-direct-no-op';
    const revision = await installWithClause(project, 'DEMO-DIRECT-NO-OP-1', 'No-op direct rule', 'An unchanged direct rule.');
    const batchId = await ensureSpecChangeTask(
      project,
      'Restate the rule without changing it',
      revision.id,
      ['DEMO-DIRECT-NO-OP-1'],
      'The generated edit does not change the clause.',
      undefined,
      undefined,
      {
        generatedEdits: [{
          clauseId: 'DEMO-DIRECT-NO-OP-1',
          action: 'replace',
          content: 'An unchanged direct rule.',
        }],
      },
    );
    const item = (await getTask(batchId))?.metadata.spec_change_batch.items[0];
    expect(item.clauses).toEqual(['DEMO-DIRECT-NO-OP-1']);
    expect(item.generatedEdits).toBeUndefined();
  });

  it('routes a baseline-content spec check to a human decision owned by the user', async () => {
    const project = 'private-spec-create-baseline';
    const revision = await install(project);
    const id = await createTask('Change a baseline governance rule', { ...dor }, project, {
      specAssessmentCall: model('needs-spec-change', ['SCOPE-2'], 'A baseline rule needs to change.'),
    });
    const made = await getTask(id);
    expect(made?.metadata.status).toBe('proposed');
    expect(made?.metadata.spec_gate).toMatchObject({
      kind: 'human-decision', next_actor: 'human', target: expect.any(String),
    });
    expect(String(made?.metadata.spec_gate.reason)).toContain('target: the default spec every new project copies');
    const decisionId = made?.metadata.spec_gate.target as string;
    expect(made?.metadata.waits_on).toContain(decisionId);
    const [decision] = await getDocumentsByIds(project, [decisionId]);
    expect(decision?.metadata).toMatchObject({ kind: 'decision', status: 'needed', owner: 'tester' });
    expect(decision?.content).toContain('SCOPE-2');
    expect(decision?.content).toContain('baseline');
    expect(decision?.content).toContain(revision.id);
    const options = (decision?.metadata.options ?? []).join(' | ');
    expect(options).toContain('not offered to existing copies');
    expect(options).toContain('offered to existing copies');
    const requests = (await getDocumentsByFilter(project, { type: 'task' }, 1000))
      .filter(doc => doc.metadata.spec_change_request);
    expect(requests).toHaveLength(0);
  });

  it('admits a defect-fix produced by the assessor without a gate', async () => {
    const project = 'private-spec-create-defect-fix-model';
    const revision = await install(project);
    const id = await createTask('Fix behavior that contradicts an existing clause', { status: 'pending', ...dor }, project, {
      specAssessmentCall: async () => JSON.stringify({
        outcome: 'defect-fix',
        clauses: ['SCOPE-2'],
        revise: [],
        rationale: 'The fix restores what SCOPE-2 already requires.',
      }),
    });
    const made = await getTask(id);
    expect(made?.metadata).toMatchObject({
      status: 'pending',
      spec_check: { revision: revision.id, outcome: 'defect-fix', clauses: ['SCOPE-2'] },
    });
    expect(made?.metadata.spec_gate).toBeUndefined();
  });

  it('gates needs-spec-change and auto-amendable tasks behind one reusable spec-change task, which waits for a person', async () => {
    const project = 'private-spec-create-change';
    const revision = await installWithClause(project, 'DEMO-CATEGORY-1', 'Category', 'A project category.');
    const first = await createTaskWithMetadata('Store a new data category', {
      ...dor,
      spec_check: { ...check(revision, 'needs-spec-change'), revise: ['DEMO-CATEGORY-1'] },
    }, project);
    const second = await createTaskWithMetadata('Expose the new data category through a flag', {
      ...dor,
      spec_check: { ...check(revision, 'auto-amendable'), revise: ['DEMO-CATEGORY-1'] },
    }, project);

    expect(first.metadata).toMatchObject({
      status: 'proposed',
      spec_check: { outcome: 'needs-spec-change' },
      spec_gate: { kind: 'spec-change', next_actor: 'agent' },
    });
    expect(second.metadata).toMatchObject({
      status: 'proposed',
      spec_check: { outcome: 'auto-amendable' },
      spec_gate: { kind: 'spec-change', next_actor: 'agent' },
    });
    const firstGate = first.metadata.spec_gate.target;
    expect(second.metadata.spec_gate.target).toBe(firstGate);
    expect(first.metadata.depends_on).toContain(firstGate);
    expect(second.metadata.depends_on).toContain(firstGate);

    const gateTasks = (await getDocumentsByFilter(project, { type: 'task' }, 1000))
      .filter(doc => doc.metadata.spec_change_request);
    expect(gateTasks).toHaveLength(1);
    expect(gateTasks[0]).toMatchObject({
      id: firstGate,
      metadata: {
        status: 'pending',
        spec_change_request: { revisionId: revision.id, clauses: ['DEMO-CATEGORY-1'], target: `project:${project}` },
      },
    });
    const queue = await nextTasks({ collection: project });
    expect(queue.ready.map(task => task.id)).not.toContain(firstGate);
    expect(queue.ready.map(task => task.id)).not.toContain(first.id);
    expect(queue.ready.map(task => task.id)).not.toContain(second.id);
    expect(queue.skipped.find(task => task.id === firstGate)?.reason).toMatch(/needs a person/i);
  });

  it('routes a conflicting task to a named human decision record', async () => {
    const project = 'private-spec-create-conflict';
    const revision = await install(project);
    let waits: string[] | undefined;
    const made = await createTaskWithMetadata('Remove a protected guarantee', {
      ...dor,
      waits_on: ['existing-wait'],
      spec_check: check(revision, 'conflict', ['SAFETY-1']),
    }, project);
    expect(made.metadata).toMatchObject({
      status: 'proposed',
      spec_check: { outcome: 'conflict', clauses: ['SAFETY-1'] },
      spec_gate: { kind: 'human-decision', next_actor: 'human' },
    });
    const decisionId = made.metadata.spec_gate.target as string;
    expect(decisionId).toBeTruthy();
    expect(made.metadata.waits_on).toEqual(expect.arrayContaining(['existing-wait', decisionId]));
    waits = made.metadata.waits_on;
    const [decision] = await getDocumentsByIds(project, [decisionId]);
    expect(decision?.metadata).toMatchObject({
      kind: 'decision',
      status: 'needed',
      owner: 'tester',
    });
    expect(decision?.metadata.options?.length).toBeGreaterThanOrEqual(2);
    expect(decision?.content).toContain('Remove a protected guarantee');
    if (!waits?.includes(decisionId)) throw new Error('decision was not linked to the task');
  });

  it('gates unclear and unavailable assessments with explicit next actors, never a fabricated conforming check', async () => {
    const project = 'private-spec-create-clarity';
    const revision = await install(project);
    const unclear = await createTaskWithMetadata('Ambiguous new behavior', { ...dor }, project, {
      specAssessmentCall: model('unclear'),
    });
    expect(unclear.metadata).toMatchObject({
      status: 'proposed',
      spec_check: { outcome: 'unclear' },
      spec_gate: { kind: 'spec-clarity', next_actor: 'agent' },
    });

    const unavailable = await createTaskWithMetadata('A task with no usable model', { ...dor }, project, {
      specAssessmentCall: async () => {
        throw new Error('model down');
      },
    });
    expect(unavailable.metadata).toMatchObject({
      status: 'proposed',
      spec_gate: { kind: 'spec-check', next_actor: 'agent' },
    });
    expect(unavailable.metadata.spec_check).toBeUndefined();
    expect(String(unavailable.metadata.spec_gate.reason)).toContain('model down');

    const malformed = await createTaskWithMetadata('A task with a malformed check', { ...dor }, project, {
      specAssessmentCall: async () => 'not json',
    });
    expect(malformed.metadata).toMatchObject({
      status: 'proposed',
      spec_gate: { kind: 'spec-check', next_actor: 'agent' },
    });
    expect(malformed.metadata.spec_check).toBeUndefined();
  });

  it('exempts program parent trackers from spec admission', async () => {
    const project = 'private-spec-create-program';
    const revision = await install(project);
    let assessed = 0;
    const parent = await createTaskWithMetadata('Program exemption probe 724', {
      status: 'pending',
      program: true,
      ...dor,
    }, project, {
      specAssessmentCall: async () => {
        assessed++;
        return model('conforms')();
      },
    });
    expect(parent.created).toBe(true);
    expect(assessed).toBe(0);
    expect(parent.metadata).toMatchObject({ status: 'pending', program: true });
    expect(parent.metadata.spec_check).toBeUndefined();
    expect(parent.metadata.spec_gate).toBeUndefined();

    // Control: the same pending task without the program marker is assessed.
    const control = await createTaskWithMetadata('Program exemption control 724', {
      status: 'pending',
      ...dor,
    }, project, {
      specAssessmentCall: async () => {
        assessed++;
        return model('conforms')();
      },
    });
    expect(control.created).toBe(true);
    expect(assessed).toBe(1);
    expect(control.metadata.spec_check).toMatchObject({ revision: revision.id, outcome: 'conforms' });
  });

  it('exempts a direct spec-change request task from spec admission', async () => {
    const project = 'private-spec-create-change-exempt';
    const revision = await install(project);
    let assessed = 0;
    const made = await createTaskWithMetadata('Spec change request exemption probe', {
      status: 'pending',
      ...dor,
      spec_change_request: { revisionId: revision.id, clauses: ['SCOPE-2'] },
    }, project, {
      specAssessmentCall: async () => {
        assessed++;
        return model('conforms')();
      },
    });
    expect(made.created).toBe(true);
    expect(assessed).toBe(0);
    expect(made.metadata).toMatchObject({
      status: 'pending',
      spec_change_request: { revisionId: revision.id, clauses: ['SCOPE-2'] },
    });
    expect(made.metadata.spec_check).toBeUndefined();
    expect(made.metadata.spec_gate).toBeUndefined();
  });

  it('does not exempt a malformed spec-change request', async () => {
    const project = 'private-spec-create-change-malformed';
    const revision = await install(project);
    let assessed = 0;
    const made = await createTaskWithMetadata('Malformed spec-change exemption probe', {
      status: 'pending',
      ...dor,
      spec_change_request: { revisionId: revision.id, clauses: [] },
    }, project, {
      specAssessmentCall: async () => {
        assessed++;
        return model('conforms')();
      },
    });
    expect(made.created).toBe(true);
    expect(assessed).toBe(1);
    expect(made.metadata).toMatchObject({
      status: 'pending',
      spec_check: { revision: revision.id, outcome: 'conforms' },
    });
    expect(made.metadata.spec_gate).toBeUndefined();
  });

  it('applies admission to tasks captured from a turn', async () => {
    const project = 'private-spec-create-capture';
    const revision = await install(project);
    setHostLLMCaller(async request => {
      if (request.purpose === 'task_spec_check') {
        return JSON.stringify({ outcome: 'conforms', clauses: ['SCOPE-2'], rationale: 'Fits.' });
      }
      if (request.purpose === 'proposed_task_ready_fields') {
        return JSON.stringify({ value: 'Captured value', acceptance: 'Captured acceptance', size_hint: '<= 1 day' });
      }
      return '';
    });
    try {
      const deps = {
        followThrough: vi.fn(async () => ({ judged: 0, changes: [] })) as any,
        extractTurn: vi.fn(async () => ({
          memories: [],
          tasks: [{ title: 'Captured follow-up work', requested: true, tags: [] }],
        })) as any,
        extractMemories: vi.fn(async () => []) as any,
        log: vi.fn(),
        record: vi.fn(),
      } as CaptureDeps;
      const captured = await captureTurn({
        collection: project, sessionId: 'spec-capture-session', turn: 1,
        userText: 'look at this', assistantText: 'We should follow this up.',
      }, {
        maxMemories: 3, maxSalience: 2, dedupeDistance: 0.25,
        tasksEnabled: true, maxTasks: 5, taskDedupeDistance: 0.2,
      }, deps);
      expect(captured.tasks).toHaveLength(1);
      const task = await getTask(captured.tasks![0].id);
      expect(task?.metadata).toMatchObject({
        status: 'proposed',
        spec_check: { revision: revision.id, outcome: 'conforms' },
      });
    } finally {
      setHostLLMCaller(undefined);
    }
  });

  it('applies the same admission to follow-ups, supervisor work and flow children', async () => {
    const project = 'private-spec-create-paths';
    const revision = await install(project);
    const seen: string[] = [];
    setHostLLMCaller(async request => {
      seen.push(String(request.purpose));
      if (request.purpose === 'task_spec_check') {
        return JSON.stringify({ outcome: 'conforms', clauses: ['SCOPE-2'], rationale: 'Fits.' });
      }
      if (request.purpose === 'proposed_task_ready_fields') {
        return JSON.stringify({ value: 'Follow-up value', acceptance: 'Follow-up acceptance', size_hint: '<= 1 day' });
      }
      return '';
    });
    try {
      const parent = await createTaskWithMetadata('Deliver the feature', {
        status: 'pending',
        ...dor,
        spec_check: check(revision),
      }, project);
      const completed = await completeTask(parent.id, undefined, {}, {
        follow_ups: [{ title: 'Follow up on the feature', tags: ['auto'] }],
      });
      const followUp = await getTask(completed.recorded!.follow_ups[0]);
      expect(followUp?.metadata).toMatchObject({
        status: 'proposed',
        spec_check: { revision: revision.id, outcome: 'conforms' },
      });

      const supervised = await applyWorkItems(project, 'session-spec-creation', [{
        title: 'Supervised planned work',
        state: 'planned',
        certain: false,
        tags: [],
      }]);
      expect(supervised.created).toHaveLength(1);
      expect((await getTask(supervised.created[0]))?.metadata).toMatchObject({
        status: 'proposed',
        spec_check: { revision: revision.id, outcome: 'conforms' },
      });

      const flow = await ensureWorkstreamFlow({
        collection: project,
        title: 'Deliver through a workstream',
        key: 'spec-creation-flow',
        brief: { outcome: 'outcome', acceptance: 'acceptance', non_goals: 'none', constraints: 'repo', access: 'local', human_actions: 'none' },
      });
      for (const role of ['documentation', 'tests', 'verification'] as const) {
        const child = await getTask(flow.final[role]!);
        expect(child?.metadata).toMatchObject({
          status: 'pending',
          spec_check: { revision: revision.id, outcome: 'conforms' },
        });
      }
      expect(seen.filter(purpose => purpose === 'task_spec_check').length).toBeGreaterThanOrEqual(5);
    } finally {
      setHostLLMCaller(undefined);
    }
  });

  it('returns a duplicate before assessing, but does not reuse a completed task', async () => {
    const project = 'private-spec-create-duplicate';
    const revision = await install(project);
    const original = await createTaskWithMetadata('Rotate the staging credential', {
      ...dor,
      spec_check: check(revision),
    }, project);
    let assessed = 0;
    const duplicate = await createTaskWithMetadata('Rotate the staging credential', { ...dor }, project, {
      specAssessmentCall: async () => {
        assessed++;
        return model('conforms')();
      },
    });
    expect(duplicate).toMatchObject({ id: original.id, created: false, existing: { match: 'title' } });
    expect(assessed).toBe(0);

    await createTaskWithMetadata('Clean up the retired queue', {
      status: 'complete',
      resolution: 'cancelled',
      close_reason: 'already done elsewhere',
      ...dor,
      spec_check: check(revision),
    }, project);
    const fresh = await createTaskWithMetadata('Clean up the retired queue', {
      ...dor,
      spec_check: check(revision),
    }, project);
    expect(fresh.created).toBe(true);
  });

  it('records completed supervisor ledger work without spec admission or a spec change item', async () => {
    const project = 'private-spec-ledger-exempt';
    await installWithClause(project, 'DEMO-LEDGER-1', 'Ledger rule', 'The existing ledger rule.');
    let assessed = 0;
    setHostLLMCaller(async request => {
      if (request.purpose === 'task_spec_check') assessed++;
      return JSON.stringify({
        outcome: 'needs-spec-change', clauses: ['DEMO-LEDGER-1'], revise: ['DEMO-LEDGER-1'],
        rationale: 'Needs a new rule.',
      });
    });
    try {
      const result = await applyWorkItems(project, 'session-ledger', [{
        title: 'Add a ledger rule', state: 'done', certain: true,
        notes: 'Recorded the completed batch repair.', evidence: 'The batch was repaired.', tags: ['ledger-test'],
      }], { turn: 1 });
      expect(result.created).toHaveLength(1);
      const task = await getTask(result.created[0]);
      expect(task?.metadata).toMatchObject({ status: 'complete', resolution: 'done' });
      expect(task?.metadata.spec_check).toBeUndefined();
      expect(task?.metadata.spec_gate).toBeUndefined();
      expect(assessed).toBe(0);
    } finally {
      setHostLLMCaller(undefined);
    }
  });

  it('still runs spec admission for ordinary pending work even when it carries the ledger tag', async () => {
    const project = 'private-spec-ledger-boundary';
    await installWithClause(project, 'DEMO-BOUNDARY-1', 'Boundary rule', 'The existing boundary rule.');
    let assessed = 0;
    const made = await createTaskWithMetadata('Ordinary pending work', {
      status: 'pending', ...dor, tags: ['ledger'], created_by_actor: 'agent',
    }, project, {
      specAssessmentCall: async () => {
        assessed++;
        return JSON.stringify({ outcome: 'defect-fix', clauses: ['DEMO-BOUNDARY-1'], rationale: 'Restores the boundary rule.' });
      },
    });
    expect(assessed).toBe(1);
    expect((await getTask(made.id))?.metadata.spec_check).toMatchObject({ outcome: 'defect-fix' });
  });

  it('records generated clause edits from an automatic spec-change check', async () => {
    const project = 'private-spec-edits-auto';
    const revision = await installWithClause(project, 'DEMO-AUTO-1', 'Auto rule', 'Existing auto rule.');
    const id = await createTask('Change the automatic rule', { ...dor }, project, {
      specAssessmentCall: async () => JSON.stringify({
        outcome: 'needs-spec-change',
        clauses: ['DEMO-AUTO-1'],
        revise: ['DEMO-AUTO-1'],
        edits: [{ clause_id: 'DEMO-AUTO-1', action: 'replace', content: 'Changed auto rule.' }],
        rationale: 'The automatic rule needs a new wording.',
      }),
    });
    const task = await getTask(id);
    const batchId = task?.metadata.spec_gate?.target as string | undefined;
    expect(batchId).toBeTruthy();
    const batch = (await getTask(batchId!))?.metadata.spec_change_batch;
    expect(batch.items[0].generatedEdits).toEqual([
      { clauseId: 'DEMO-AUTO-1', action: 'replace', content: 'Changed auto rule.' },
    ]);
    expect(batch.items[0].generatedEditsRevisionId).toBe(revision.id);
  });
});
