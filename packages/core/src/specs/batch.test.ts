import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, getDocumentsByFilter, getDocumentsByIds, resetStore, setStore } from '../store/index.js';
import { DEFAULT_PROJECT_SPEC, baselineSpecRevisionId } from './baseline.js';
import { installBaselineProjectSpec, publishProjectSpecRevision, recordHumanSpecApproval, type ProjectSpecRevision } from './store.js';
import {
  addSpecChangeItem,
  attachWaitingTaskToBatch,
  findOpenSpecChangeBatch,
  isSpecChangeProposalCurrent,
  isSpecChangeBatchTask,
  listOpenSpecChangeBatches,
  prepareSpecChangeProposal,
  materializeSpecChangeBatch,
  repairSpecChangeItems,
  repointWaitingTaskToBatch,
  specChangeBatchClauses,
  SpecChangeBatchError,
  waitingTasksForBatch,
  withdrawSpecChangeItem,
} from './batch.js';
import { approveBaselineSpecChange, createSpecChangeRequest, linkSpecChangeRequest, publishHumanSpecChange, rebaseSpecChangeRequest, SpecChangeError, withdrawSpecChangeRequest } from './change.js';
import { isSpecChangeRequestTask, type TaskSpecCheck } from './admission.js';
import { createTaskWithMetadata } from '../tasks/create.js';
import { getTask, updateTask } from '../tasks/update.js';

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-spec-batch-'));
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

const dor = {
  value: 'The task is worth doing',
  acceptance: 'The task outcome is checked',
  size_hint: '<= 1 day',
};

async function install(project: string): Promise<ProjectSpecRevision> {
  return (await installBaselineProjectSpec(project)).revision;
}

async function publishHumanRevision(project: string, parent: ProjectSpecRevision, content: string): Promise<ProjectSpecRevision> {
  const approval = await recordHumanSpecApproval({
    project, content, parentRevisionId: parent.id, evidence: 'owner approved', approvedBy: 'owner', channel: 'test-human',
  });
  return publishProjectSpecRevision({
    project, parentRevisionId: parent.id, content, origin: 'human-approved',
    authorityBasis: `owner approved (${approval.id})`, evidence: 'owner approved', approvalId: approval.id,
  });
}

function check(revision: ProjectSpecRevision, outcome: TaskSpecCheck['outcome'], clauses: string[], revise?: string[]): TaskSpecCheck {
  return {
    revision: revision.id,
    outcome,
    clauses,
    ...(revise ? { revise } : {}),
    rationale: `Assessment for ${outcome}.`,
    assessor: 'agent:test',
    assessed_at: 1_800_000_000,
  };
}

async function projectWithClause(project: string, clause = 'DEMO-PROJECT-1'): Promise<ProjectSpecRevision> {
  const base = await install(project);
  return publishHumanRevision(project, base,
    `${DEFAULT_PROJECT_SPEC.content}\n### ${clause} — Project wording {authority=human-only}\nOriginal wording.\n`);
}

describe('generated clause edits on batch items', () => {
  it('stores generated edits and materializes them against the active revision', async () => {
    const project = 'private-edit-materialize';
    const base = await projectWithClause(project);
    const created = await createSpecChangeRequest({
      project,
      clauses: ['DEMO-PROJECT-1'],
      title: 'Clarify the project wording',
      reason: 'The project wording should be explicit.',
      generatedEdits: [{ clauseId: 'DEMO-PROJECT-1', action: 'replace', content: 'Clarified wording.' }],
    });
    const batch = (await getTask(created.batchId))!.metadata.spec_change_batch;
    expect(batch.items[0].generatedEdits).toEqual([
      { clauseId: 'DEMO-PROJECT-1', action: 'replace', content: 'Clarified wording.' },
    ]);
    expect(batch.items[0].generatedEditsRevisionId).toBe(base.id);

    const active = await publishHumanRevision(project, base, `${base.content}\n### DEMO-PROJECT-2 — Added later {authority=human-only}\nAdded later.\n`);
    const result = await materializeSpecChangeBatch(created.batchId);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.materialization.parentRevisionId).toBe(active.id);
    expect(result.materialization.before).toBe(active.content);
    expect(result.materialization.after).toContain('Clarified wording.');
    expect(result.materialization.after).toContain('DEMO-PROJECT-2');
    expect(result.materialization.after).not.toContain('Original wording.');
  });

  it('refuses materialization when a live item has no generated edits', async () => {
    const project = 'private-edit-missing';
    await projectWithClause(project);
    const created = await createSpecChangeRequest({
      project,
      clauses: ['DEMO-PROJECT-1'],
      title: 'Clarify the wording',
      reason: 'No generated clause text was supplied.',
    });
    const result = await materializeSpecChangeBatch(created.batchId);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toContain('no generated clause edits');
  });

  it('refuses generated edits that leave the active spec unchanged', async () => {
    const project = 'private-edit-no-op';
    await projectWithClause(project);
    await expect(createSpecChangeRequest({
      project,
      clauses: ['DEMO-PROJECT-1'],
      title: 'Restate the same wording',
      reason: 'The generated edit did not actually change the clause.',
      generatedEdits: [{ clauseId: 'DEMO-PROJECT-1', action: 'replace', content: 'Original wording.' }],
    })).rejects.toThrow(/do not change the active spec/);
    expect(await listOpenSpecChangeBatches(project)).toHaveLength(0);
  });

  it('still names the no-change error for legacy stored edits that leave the active spec unchanged', async () => {
    const project = 'private-edit-legacy-no-op';
    await projectWithClause(project);
    const created = await createSpecChangeRequest({
      project,
      clauses: ['DEMO-PROJECT-1'],
      title: 'Clarify the wording',
      reason: 'A real edit was stored originally.',
      generatedEdits: [{ clauseId: 'DEMO-PROJECT-1', action: 'replace', content: 'Clarified wording.' }],
    });
    const task = await getTask(created.batchId);
    const batch = task!.metadata.spec_change_batch;
    batch.items[0].generatedEdits[0].content = 'Original wording.';
    await updateTask(created.batchId, { spec_change_batch: batch }, { actor: 'agent' });
    const result = await materializeSpecChangeBatch(created.batchId);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('do not change the active spec');
  });

  it('refuses a second live item that edits a clause another live item already edits', async () => {
    const project = 'private-edit-duplicate-clause';
    await projectWithClause(project);
    await createSpecChangeRequest({
      project,
      clauses: ['DEMO-PROJECT-1'],
      title: 'Clarify the wording',
      reason: 'First need for this clause.',
      source: 'test:duplicate-edit-1',
      generatedEdits: [{ clauseId: 'DEMO-PROJECT-1', action: 'replace', content: 'First wording.' }],
    });
    await expect(createSpecChangeRequest({
      project,
      clauses: ['DEMO-PROJECT-1'],
      title: 'Clarify the wording again',
      reason: 'Second need for the same clause.',
      source: 'test:duplicate-edit-2',
      generatedEdits: [{ clauseId: 'DEMO-PROJECT-1', action: 'replace', content: 'Second wording.' }],
    })).rejects.toThrow(/appear in both/);
  });
});

let projectYapaSpec: ProjectSpecRevision | undefined;
/** project-yapa is shared by the baseline-target tests; install its spec once. */
async function ensureProjectYapaSpec(): Promise<ProjectSpecRevision> {
  if (!projectYapaSpec) projectYapaSpec = await projectWithClause('project-yapa');
  return projectYapaSpec;
}

describe('single-batch spec-change model', () => {
  it('creates exactly one open batch for a project target and reuses it for every need', async () => {
    const project = 'private-spec-batch-reuse';
    await projectWithClause(project);

    const first = await addSpecChangeItem({
      project, clauses: ['DEMO-PROJECT-1'], goal: 'Change wording', details: 'Be clearer.', source: 'task:t-1', sourceTaskIds: ['t-1'],
    });
    expect(first.createdBatch).toBe(true);
    const second = await addSpecChangeItem({
      project, clauses: ['YAPA-NEW-1'], goal: 'Add a new rule', details: 'New clause body.', source: 'task:t-2', sourceTaskIds: ['t-2'],
    });
    expect(second.createdBatch).toBe(false);
    expect(second.batchId).toBe(first.batchId);
    expect(await listOpenSpecChangeBatches(project)).toHaveLength(1);

    const task = await getTask(first.batchId);
    expect(task?.metadata.status).toBe('pending');
    expect(task?.title).toBe(`Spec-change batch: ${project}'s own spec`);
    expect(isSpecChangeRequestTask(task?.metadata)).toBe(true);
    expect(isSpecChangeBatchTask(task?.metadata)).toBe(true);
    expect(task?.metadata.spec_change_request).toMatchObject({
      clauses: ['DEMO-PROJECT-1', 'YAPA-NEW-1'],
      target: `project:${project}`,
    });
    const batch = task?.metadata.spec_change_batch;
    expect(batch).toMatchObject({ target: `project:${project}`, state: 'collecting', nextItemNumber: 3 });
    expect(batch.items.map((item: any) => item.id)).toEqual(['item-1', 'item-2']);
    expect(batch.items[1]).toMatchObject({
      clauses: ['YAPA-NEW-1'], goal: 'Add a new rule', details: 'New clause body.', disposition: 'open',
    });
    expect(specChangeBatchClauses(batch)).toEqual(['DEMO-PROJECT-1', 'YAPA-NEW-1']);
    expect(batch.brief.text).toContain('Change goal: Change wording');
    expect(batch.brief.text).toContain('Change goal: Add a new rule');
    expect(String(task?.metadata.notes)).toContain('- item-2: Add a new rule');
    expect(String(task?.metadata.value)).toContain('Change wording; Add a new rule');
  });

  it('merges duplicate needs from the same trigger instead of creating a second item', async () => {
    const project = 'private-spec-batch-dedupe';
    await projectWithClause(project);
    const first = await addSpecChangeItem({
      project, clauses: ['DEMO-PROJECT-1'], goal: 'Update wording', details: 'Detail one.', source: 'task:t-9',
    });
    const merged = await addSpecChangeItem({
      project, clauses: ['YAPA-ADDED-1'], goal: 'Update wording differently', details: 'Detail two.', source: 'task:t-9',
    });
    expect(merged.batchId).toBe(first.batchId);
    expect(merged.merged).toBe(true);
    expect(merged.item.id).toBe('item-1');
    const batch = (await getTask(first.batchId))?.metadata.spec_change_batch;
    expect(batch.items).toHaveLength(1);
    expect(batch.items[0].clauses).toEqual(['DEMO-PROJECT-1', 'YAPA-ADDED-1']);
    expect(batch.items[0].goal).toBe('Update wording');
    expect(batch.nextItemNumber).toBe(2);
    expect(batch.brief.text).toContain('DEMO-PROJECT-1, YAPA-ADDED-1');
  });

  it('links waiting tasks to the batch by dependency and records them on the change item', async () => {
    const project = 'private-spec-batch-links';
    const revision = await projectWithClause(project);
    const waiting = await createTaskWithMetadata('Needs a spec change', {
      status: 'proposed', ...dor, spec_check: check(revision, 'needs-spec-change', ['SCOPE-2'], ['DEMO-PROJECT-1']),
    }, project);
    const gateId = waiting.metadata.spec_gate.target as string;
    expect(waiting.metadata.spec_gate).toMatchObject({ kind: 'spec-change', target: gateId });
    expect(waiting.metadata.depends_on).toContain(gateId);
    expect(isSpecChangeBatchTask((await getTask(gateId))?.metadata)).toBe(true);
    const batch = (await getTask(gateId))?.metadata.spec_change_batch;
    expect(batch.items[0].waitingTaskIds).toContain(waiting.id);
    expect(batch.items[0].source).toBe('trigger:Needs a spec change');

    const second = await createTaskWithMetadata('Another waiting task', { ...dor }, project);
    const created = await createSpecChangeRequest({
      project, clauses: ['DEMO-PROJECT-1'], waitingTaskIds: [second.id], title: 'Manual request', source: 'manual:1',
      reason: 'Clarify the project wording for the waiting task.',
    });
    expect(created.batchId).toBe(gateId);
    expect((await getTask(second.id))?.metadata.depends_on).toContain(gateId);
    const linked = (await getTask(gateId))?.metadata.spec_change_batch;
    expect(linked.items).toHaveLength(2);
    expect(linked.items[1].waitingTaskIds).toEqual([second.id]);
    expect((await waitingTasksForBatch(project, gateId)).map(task => task.id).sort())
      .toEqual([waiting.id, second.id].sort());
  });

  it('keeps a baseline target batch separate from the project batch and validates baseline clauses', async () => {
    const project = 'project-yapa';
    await ensureProjectYapaSpec();
    const projectBatch = await addSpecChangeItem({
      project, clauses: ['DEMO-PROJECT-1'], goal: 'Change project wording', source: 'task:p-1',
    });
    const baselineRequest = await createSpecChangeRequest({
      project, clauses: ['SCOPE-2'], reason: 'Clarify the baseline scope rule.',
    });
    expect(baselineRequest.target).toBe('baseline');
    expect(baselineRequest.requestId).toBe(baselineRequest.batchId);
    expect(baselineRequest.batchId).not.toBe(projectBatch.batchId);
    const baselineTask = await getTask(baselineRequest.requestId);
    expect(isSpecChangeBatchTask(baselineTask?.metadata)).toBe(true);
    expect(baselineTask?.title).toBe('Spec-change batch: the default spec every new project copies');
    expect(baselineTask?.metadata.spec_change_request).toMatchObject({
      clauses: ['SCOPE-2'], target: 'baseline', revisionId: baselineSpecRevisionId(),
    });
    expect(baselineTask?.metadata.spec_change_batch).toMatchObject({
      target: 'baseline', revisionId: baselineSpecRevisionId(), state: 'collecting',
    });
    expect(await listOpenSpecChangeBatches(project, 'baseline')).toHaveLength(1);
    expect(await listOpenSpecChangeBatches(project, `project:${project}`)).toHaveLength(1);
    expect(await listOpenSpecChangeBatches(project)).toHaveLength(2);

    // A same-source baseline need merges into the baseline item, and a new
    // baseline-style clause id is accepted.
    const baselineItem = baselineTask!.metadata.spec_change_batch.items[0];
    const merged = await addSpecChangeItem({
      project, target: 'baseline', clauses: ['SCOPE-2', 'SCOPE-9'], goal: 'Clarify the baseline scope rule.',
      source: baselineItem.source,
    });
    expect(merged.batchId).toBe(baselineRequest.batchId);
    expect(merged.merged).toBe(true);
    expect(merged.item.clauses).toEqual(['SCOPE-2', 'SCOPE-9']);

    // A waiting task can be linked to the baseline batch, and re-basing keeps
    // the baseline revision id rather than comparing it with the project spec.
    const waiting = await createTaskWithMetadata('Waits on the baseline change', { ...dor }, project);
    await linkSpecChangeRequest(baselineRequest.batchId, [waiting.id]);
    expect((await getTask(waiting.id))?.metadata.depends_on).toContain(baselineRequest.batchId);
    const linked = await getTask(baselineRequest.batchId);
    expect(linked?.metadata.spec_change_batch.items.some((item: any) => item.waitingTaskIds.includes(waiting.id))).toBe(true);
    expect(await rebaseSpecChangeRequest(baselineRequest.batchId)).toMatchObject({
      rebased: false, revisionId: baselineSpecRevisionId(),
    });
    await withdrawSpecChangeRequest(baselineRequest.batchId, 'test cleanup');

    // Baseline clauses cannot enter a project batch and project-only clauses
    // cannot enter the baseline batch.
    await expect(addSpecChangeItem({
      project, clauses: ['SCOPE-2'], goal: 'Change baseline clause in a project batch',
    })).rejects.toMatchObject({ code: 'spec_change' });
    await expect(addSpecChangeItem({
      project, target: 'baseline', clauses: ['DEMO-PROJECT-1'], goal: 'Change project clause in a baseline batch',
    })).rejects.toThrow(/baseline/);
  });

  it('freezes a baseline target proposal against the baseline and validates coverage', async () => {
    const project = 'project-yapa';
    await ensureProjectYapaSpec();
    const first = await addSpecChangeItem({
      project, target: 'baseline', clauses: ['SCOPE-2'], goal: 'Clarify baseline scope', details: 'Make the baseline scope rule explicit.',
      source: 'task:b-1',
    });
    await addSpecChangeItem({
      project, target: 'baseline', clauses: ['SCOPE-1'], goal: 'Clarify baseline scope ownership', details: 'State who records scope.',
      source: 'task:b-2',
    });

    // Changing only one item's listed clause leaves the other item unaddressed.
    const partial = await prepareSpecChangeProposal(first.batchId, {
      proposalId: 'spec-proposal-baseline-partial',
      content: setBody(DEFAULT_PROJECT_SPEC.content, 'SCOPE-2', 'Clarified baseline scope rule.'),
      evidence: 'Covers one item only.',
      parentRevisionId: baselineSpecRevisionId(),
    });
    expect(partial.ok).toBe(false);
    expect(partial.reason).toContain('does not address');

    // A clause no baseline item lists is out of scope for the proposal.
    const outOfScope = await prepareSpecChangeProposal(first.batchId, {
      proposalId: 'spec-proposal-baseline-out-of-scope',
      content: setBody(DEFAULT_PROJECT_SPEC.content, 'PURPOSE-1', 'Clarified purpose.'),
      evidence: 'Changes an unlisted clause.',
      parentRevisionId: baselineSpecRevisionId(),
    });
    expect(outOfScope.ok).toBe(false);
    expect(outOfScope.reason).toContain('PURPOSE-1');

    const content = setBody(
      setBody(DEFAULT_PROJECT_SPEC.content, 'SCOPE-2', 'Clarified baseline scope rule.'),
      'SCOPE-1', 'Scope ownership is recorded by a person.',
    );
    const prepared = await prepareSpecChangeProposal(first.batchId, {
      proposalId: 'spec-proposal-baseline-1',
      content,
      evidence: 'Covers both baseline items.',
      parentRevisionId: baselineSpecRevisionId(),
    });
    expect(prepared.ok).toBe(true);
    expect(prepared.batch?.state).toBe('frozen');
    expect(prepared.batch?.proposal).toMatchObject({
      id: 'spec-proposal-baseline-1', parentRevisionId: baselineSpecRevisionId(),
    });
    expect(prepared.batch?.revisionId).toBe(baselineSpecRevisionId());
    expect((await getTask(first.batchId))?.metadata.spec_change_request.revisionId).toBe(baselineSpecRevisionId());

    // A project-spec publication path cannot publish a baseline batch.
    await expect(publishHumanSpecChange(first.batchId, {
      content,
      evidence: 'Trying to publish the baseline as a project revision.',
      approvedBy: 'owner',
      channel: 'test-human',
    })).rejects.toThrow(/baseline/);

    // A person approves the frozen baseline proposal with an approver and
    // human channel; the approval record is stored and the batch completes.
    await expect(approveBaselineSpecChange(first.batchId, {
      content, evidence: 'Owner approved.', approvedBy: 'owner', channel: '',
    })).rejects.toThrow(/approver|human channel/);
    const approved = await approveBaselineSpecChange(first.batchId, {
      content, evidence: 'Owner approved.', approvedBy: 'owner', channel: 'test-human',
      rollout: 'not-offered',
    });
    expect(approved).toMatchObject({
      batchId: first.batchId, rollout: 'not-offered', requestCompleted: true,
    });
    const [approvalDoc] = await getDocumentsByIds(project, [approved.approvalId]);
    expect(approvalDoc?.metadata).toMatchObject({
      type: 'baseline_spec_approval', batch_id: first.batchId,
      parent_revision_id: baselineSpecRevisionId(), content_hash: approved.contentHash,
      approved_by: 'owner', channel: 'test-human', rollout: 'not-offered',
    });
    const completed = await getTask(first.batchId);
    expect(completed?.metadata.status).toBe('complete');
    expect(completed?.metadata.spec_change_batch).toMatchObject({
      state: 'published', baselineApprovalId: approved.approvalId, baselineRollout: 'not-offered',
    });
    expect(completed?.metadata.spec_change_batch.items.every((item: any) => item.disposition === 'published')).toBe(true);
  });

  it('refuses baseline targets outside the project-yapa collection', async () => {
    const project = 'private-spec-batch-baseline-other';
    await projectWithClause(project);
    await expect(createSpecChangeRequest({
      project, clauses: ['SCOPE-2'], reason: 'Clarify the baseline scope rule elsewhere.',
    })).rejects.toThrow(/project-yapa/);
    await expect(addSpecChangeItem({
      project, target: 'baseline', clauses: ['SCOPE-2'], goal: 'Baseline change elsewhere',
    })).rejects.toThrow(/project-yapa/);
    expect(await listOpenSpecChangeBatches(project)).toHaveLength(0);
  });

  it('routes a project-yapa task baseline need into the baseline batch and keeps other projects on the decision path', async () => {
    const active = await ensureProjectYapaSpec();
    const task = await createTaskWithMetadata('Baseline need from project-yapa', {
      status: 'proposed', ...dor,
      spec_check: check(active, 'needs-spec-change', ['SCOPE-2'], ['SCOPE-2']),
    }, 'project-yapa');
    expect(task.metadata.spec_gate).toMatchObject({ kind: 'spec-change', target: expect.any(String) });
    const batchId = task.metadata.spec_gate.target as string;
    const batchTask = await getTask(batchId);
    expect(batchTask?.metadata.spec_change_batch).toMatchObject({ target: 'baseline' });
    expect(batchTask?.metadata.spec_change_batch.items.some((item: any) => item.waitingTaskIds.includes(task.id))).toBe(true);
    await withdrawSpecChangeRequest(batchId, 'test cleanup');

    const other = 'private-spec-batch-baseline-task-other';
    const otherActive = await projectWithClause(other);
    const otherTask = await createTaskWithMetadata('Baseline need from another project', {
      status: 'proposed', ...dor,
      spec_check: check(otherActive, 'needs-spec-change', ['SCOPE-2'], ['SCOPE-2']),
    }, other);
    expect(otherTask.metadata.spec_gate).toMatchObject({ kind: 'human-decision', next_actor: 'human' });
    expect(await listOpenSpecChangeBatches(other, 'baseline')).toHaveLength(0);
  });

  it('refuses unknown unprefixed clauses but accepts proposed clause ids with the project prefix', async () => {
    const project = 'private-spec-batch-new-clauses';
    await projectWithClause(project);
    await expect(addSpecChangeItem({
      project, clauses: ['UNKNOWN-9'], goal: 'Add an unprefixed clause',
    })).rejects.toThrow(/project prefix/);
    const ok = await addSpecChangeItem({
      project, clauses: ['YAPA-PROPOSED-1'], goal: 'Add a prefixed clause',
    });
    expect(ok.clauses).toEqual(['YAPA-PROPOSED-1']);
  });

  it('stops and reports when more than one open batch exists for a target', async () => {
    const project = 'private-spec-batch-ambiguous';
    await projectWithClause(project);
    const created = await addSpecChangeItem({ project, clauses: ['DEMO-PROJECT-1'], goal: 'One need', source: 'task:a' });
    const batchTask = await getTask(created.batchId);
    // Simulate a second open batch for the same target (e.g. after an unsafe concurrent create).
    const copy = await createTaskWithMetadata('Second batch', {
      status: 'pending', priority: 'high',
      value: 'duplicate batch', acceptance: 'none', size_hint: '<= 1 day',
      notes: 'duplicate',
      spec_change_request: batchTask!.metadata.spec_change_request,
      spec_change_batch: batchTask!.metadata.spec_change_batch,
    }, project, { allowDuplicate: true, exactCollection: true });
    await expect(findOpenSpecChangeBatch(project, `project:${project}`)).rejects.toThrow(/more than one open spec-change batch/);
    await expect(addSpecChangeItem({ project, clauses: ['DEMO-PROJECT-1'], goal: 'Another need', source: 'task:b' }))
      .rejects.toBeInstanceOf(SpecChangeBatchError);
    await updateTask(copy.id, { status: 'complete', resolution: 'cancelled', close_reason: 'test cleanup' }, { actor: 'agent' });
  });

  it('publishes one revision for the batch, closes it and marks its items published', async () => {
    const project = 'private-spec-batch-publish';
    const active = await projectWithClause(project);
    const waiting = await createTaskWithMetadata('Waiting on batch', {
      status: 'proposed', ...dor, spec_check: check(active, 'needs-spec-change', ['SCOPE-2'], ['DEMO-PROJECT-1']),
    }, project);
    const batchId = waiting.metadata.spec_gate.target as string;
    const content = setBody(active.content, 'DEMO-PROJECT-1', 'Clearer wording approved in the batch.');
    const result = await publishHumanSpecChange(batchId, {
      content, evidence: 'Owner approved the whole batch.', approvedBy: 'owner', channel: 'test-human',
    }, { assessmentCall: async () => JSON.stringify({ outcome: 'conforms', clauses: ['DEMO-PROJECT-1'], rationale: 'Now conforms.' }) });
    expect(result.requestCompleted).toBe(true);
    expect(result.revision.requestId).toBe(batchId);
    const batchTask = await getTask(batchId);
    expect(batchTask?.metadata.status).toBe('complete');
    expect(batchTask?.metadata.spec_change_batch).toMatchObject({
      state: 'published',
      publishedRevisionId: result.revision.id,
    });
    expect(batchTask?.metadata.spec_change_batch.items.every((item: any) => item.disposition === 'published')).toBe(true);
    expect((await getTask(waiting.id))?.metadata).toMatchObject({ status: 'proposed', spec_check: { outcome: 'conforms' } });
    // The next need opens a new batch.
    const next = await addSpecChangeItem({
      project, clauses: ['DEMO-PROJECT-1'], goal: 'Follow-up change', source: 'task:next',
    });
    expect(next.createdBatch).toBe(true);
    expect(next.batchId).not.toBe(batchId);
  });

  it('refuses creating a request in a project without an active spec', async () => {
    const project = 'private-spec-batch-no-spec';
    await expect(createSpecChangeRequest({ project, clauses: ['YAPA-ANY-1'] })).rejects.toBeInstanceOf(SpecChangeError);
  });

  it('freezes the change set at proposal, invalidates on a new need, and refuses stale or partial proposals', async () => {
    const project = 'private-spec-batch-freeze';
    const active = await projectWithClause(project);
    const created = await addSpecChangeItem({
      project, clauses: ['DEMO-PROJECT-1'], goal: 'Change demo wording', details: 'Make it clearer.', source: 'task:f-1', sourceTaskIds: ['f-1'],
    });
    const batchId = created.batchId;
    const content = setBody(active.content, 'DEMO-PROJECT-1', 'Clearer wording.');
    const proposalId = 'spec-proposal-freeze-1';
    const prepared = await prepareSpecChangeProposal(batchId, {
      proposalId, content, evidence: 'Covers item 1.', parentRevisionId: active.id, proposedBy: 'agent',
    });
    expect(prepared.ok).toBe(true);
    expect(prepared.changed).toBe(true);
    const frozen = (await getTask(batchId))?.metadata.spec_change_batch;
    expect(frozen).toMatchObject({ state: 'frozen', proposal: { id: proposalId, parentRevisionId: active.id, briefVersion: 1 } });
    // Re-submitting the same proposal is idempotent.
    const again = await prepareSpecChangeProposal(batchId, {
      proposalId, content, evidence: 'Covers item 1.', parentRevisionId: active.id, proposedBy: 'agent',
    });
    expect(again).toMatchObject({ ok: true, changed: false });
    expect((await isSpecChangeProposalCurrent(batchId, { id: proposalId })).current).toBe(true);

    // A proposal that changes a clause no item lists is refused.
    const outOfScope = await prepareSpecChangeProposal(batchId, {
      proposalId: 'spec-proposal-freeze-scope', content: setBody(content, 'SCOPE-2', 'Unlisted change.'),
      evidence: 'Out of scope.', parentRevisionId: active.id,
    });
    expect(outOfScope.ok).toBe(false);
    expect(String(outOfScope.reason)).toContain('no change item in the batch lists');

    // A new need during review invalidates the pending proposal.
    const second = await addSpecChangeItem({
      project, clauses: ['YAPA-NEW-2'], goal: 'Add a new rule', details: 'New clause body.', source: 'task:f-2', sourceTaskIds: ['f-2'],
    });
    expect(second.invalidatedProposal).toBe(true);
    const collecting = (await getTask(batchId))?.metadata.spec_change_batch;
    expect(collecting.state).toBe('collecting');
    expect(collecting.proposal).toBeUndefined();
    expect(collecting.invalidatedProposalIds).toContain(proposalId);
    expect((await isSpecChangeProposalCurrent(batchId, { id: proposalId })).current).toBe(false);
    // Re-proposing the old content is refused: the batch changed and the proposal must be regenerated.
    const stale = await prepareSpecChangeProposal(batchId, {
      proposalId, content, evidence: 'Covers item 1.', parentRevisionId: active.id,
    });
    expect(stale.ok).toBe(false);
    expect(String(stale.reason)).toContain('invalidated');

    // A fresh proposal must address every open item, including the added clause.
    const partialId = 'spec-proposal-freeze-partial';
    const partial = await prepareSpecChangeProposal(batchId, {
      proposalId: partialId, content, evidence: 'Only item 1.', parentRevisionId: active.id,
    });
    expect(partial.ok).toBe(false);
    expect(String(partial.reason)).toContain('does not address open change item');

    const fullContent = `${setBody(active.content, 'DEMO-PROJECT-1', 'Clearer wording.')}\n### YAPA-NEW-2 — New rule {authority=human-only}\nThe new rule body.\n`;
    const fullId = 'spec-proposal-freeze-full';
    const full = await prepareSpecChangeProposal(batchId, {
      proposalId: fullId, content: fullContent, evidence: 'Covers both items.', parentRevisionId: active.id,
    });
    expect(full.ok).toBe(true);
    expect(full.batch?.proposal?.id).toBe(fullId);
    expect(full.batch?.state).toBe('frozen');
    expect((await isSpecChangeProposalCurrent(batchId, { id: fullId })).current).toBe(true);

    // Moving the spec forward re-bases the batch and invalidates its frozen proposal.
    const moved = await publishHumanRevision(project, active,
      `${active.content}\n### DEMO-EXTRA-1 — Another clause {authority=human-only}\nAdds another clause.\n`);
    const rebased = await rebaseSpecChangeRequest(batchId);
    expect(rebased).toMatchObject({ rebased: true, revisionId: moved.id, previousRevisionId: active.id });
    const afterRebase = (await getTask(batchId))?.metadata.spec_change_batch;
    expect(afterRebase.state).toBe('collecting');
    expect('proposal' in afterRebase).toBe(false);
    expect(afterRebase.invalidatedProposalIds).toContain(fullId);
    expect(afterRebase.revisionId).toBe(moved.id);
    expect((await getTask(batchId))?.metadata.spec_change_request.revisionId).toBe(moved.id);
  });

  it('re-points a waiting task from a legacy request to the batch and records attachments only on live items', async () => {
    const project = 'private-spec-batch-repoint';
    const active = await projectWithClause(project);
    const legacyRequest = await createTaskWithMetadata('Legacy request', {
      status: 'pending', paused: true, blockedReason: 'waiting on the legacy request', ...dor, depends_on: ['legacy-request-id'],
      spec_gate: { kind: 'spec-change', reason: 'Legacy gate', next_actor: 'agent', target: 'legacy-request-id' },
      spec_change_request: { revisionId: active.id, clauses: ['DEMO-PROJECT-1'], target: `project:${project}` },
      spec_change_batch: undefined,
    }, project, { allowDuplicate: true, exactCollection: true }).catch(() => null);
    // A waiting task can be paused at ready with the fields above.
    let waiting = legacyRequest;
    if (!waiting) throw new Error('test setup: legacy waiting task was not created');
    const batch = await addSpecChangeItem({ project, clauses: ['DEMO-PROJECT-1'], goal: 'Batch need', source: 'task:legacy' });
    const repointed = await repointWaitingTaskToBatch(waiting.id, batch.batchId, { previousTarget: 'legacy-request-id' });
    expect(repointed).toBe(true);
    const after = await getTask(waiting.id);
    expect(after?.metadata.spec_gate).toMatchObject({ kind: 'spec-change', target: batch.batchId });
    expect(after?.metadata.depends_on).toContain(batch.batchId);
    expect(after?.metadata.depends_on).not.toContain('legacy-request-id');
    expect(after?.metadata).toMatchObject({ status: 'pending', paused: true });

    // Attaching to a published batch changes nothing: closed items stay closed.
    const content = setBody(active.content, 'DEMO-PROJECT-1', 'Approved wording.');
    await publishHumanSpecChange(batch.batchId, {
      content, evidence: 'Approved.', approvedBy: 'owner', channel: 'test-human',
    }, { assessmentCall: async () => JSON.stringify({ outcome: 'conforms', clauses: ['DEMO-PROJECT-1'], rationale: 'Now conforms.' }) });
    const before = (await getTask(batch.batchId))?.metadata.spec_change_batch;
    await attachWaitingTaskToBatch(project, batch.batchId, 'ghost-task', 'trigger:no-match');
    const afterAttach = (await getTask(batch.batchId))?.metadata.spec_change_batch;
    expect(afterAttach).toEqual(before);
    expect(afterAttach.items.some((item: any) => item.waitingTaskIds.includes('ghost-task'))).toBe(false);
  });

  it('starts a new batch with a fresh item after a batch is withdrawn (closed items are not resurrected)', async () => {
    const project = 'private-spec-batch-reopen';
    await projectWithClause(project);
    const first = await addSpecChangeItem({ project, clauses: ['DEMO-PROJECT-1'], goal: 'First need', source: 'task:r-1' });
    await withdrawSpecChangeRequest(first.batchId, 'not needed any more', { actor: 'agent' });
    const closed = await getTask(first.batchId);
    expect(closed?.metadata.spec_change_batch.items[0].disposition).toBe('withdrawn');
    const next = await addSpecChangeItem({ project, clauses: ['DEMO-PROJECT-1'], goal: 'Second need', source: 'task:r-1' });
    expect(next.createdBatch).toBe(true);
    expect(next.batchId).not.toBe(first.batchId);
    expect(next.merged).toBe(false);
    expect(next.item.id).toBe('item-1');
  });

  it('withdraws one change item without deleting history or leaving it in the active brief and clause scope', async () => {
    const project = 'private-spec-batch-item-withdraw';
    const active = await projectWithClause(project);
    const first = await addSpecChangeItem({
      project, clauses: ['DEMO-PROJECT-1'], goal: 'Clarify wording', details: 'Make the rule explicit.', source: 'task:w-1',
    });
    const second = await addSpecChangeItem({
      project, clauses: ['YAPA-NEW-2'], goal: 'Add another rule', details: 'New rule detail.', source: 'task:w-2',
    });
    const batchId = first.batchId;
    expect(batchId).toBe(second.batchId);

    const repaired = await repairSpecChangeItems(batchId, [
      { itemId: 'item-1', goal: 'Clarify the wording', details: 'Make the rule explicit.' },
    ]);
    expect(repaired).toMatchObject({ repaired: ['item-1'], briefChanged: true });

    const withdrawn = await withdrawSpecChangeItem(batchId, 'item-2', 'Not needed for this spec change');
    expect(withdrawn.changed).toBe(true);
    expect(withdrawn.item).toMatchObject({ disposition: 'withdrawn', closedReason: 'Not needed for this spec change' });
    expect(withdrawn.batch.items).toHaveLength(2);
    expect(withdrawn.batch.items[0]).toMatchObject({ goal: 'Clarify the wording', details: 'Make the rule explicit.' });
    expect(withdrawn.batch.brief.text).toContain('Clarify the wording');
    expect(withdrawn.batch.brief.text).not.toContain('Add another rule');
    expect(specChangeBatchClauses(withdrawn.batch)).toEqual(['DEMO-PROJECT-1']);

    const task = await getTask(batchId);
    expect(task?.metadata.spec_change_request.clauses).toEqual(['DEMO-PROJECT-1']);
    expect(task?.metadata.spec_change_request.proposedChange).toBe(withdrawn.batch.brief.text);
    expect(String(task?.metadata.notes)).toContain('- item-1: Clarify the wording');
    expect(String(task?.metadata.notes)).toContain('- item-2: Add another rule');
    expect(String(task?.metadata.notes)).toContain('disposition: withdrawn');
    expect(String(task?.metadata.value)).toContain('Clarify the wording');
    expect(String(task?.metadata.value)).not.toContain('Add another rule');

    // Withdrawing again is idempotent, and the withdrawn item is no longer required by a proposal.
    await expect(withdrawSpecChangeItem(batchId, 'item-2', '   ')).rejects.toThrow(/reason/);
    const again = await withdrawSpecChangeItem(batchId, 'item-2', 'Still not needed');
    expect(again.changed).toBe(false);
    const content = setBody(active.content, 'DEMO-PROJECT-1', 'Clearer wording.');
    const prepared = await prepareSpecChangeProposal(batchId, {
      proposalId: 'spec-proposal-after-withdraw', content, evidence: 'Covers the open item.', parentRevisionId: active.id,
    });
    expect(prepared.ok).toBe(true);
  });

  it('repairing an item updates the generated brief and invalidates a frozen proposal', async () => {
    const project = 'private-spec-batch-repair-frozen';
    const active = await projectWithClause(project);
    const created = await addSpecChangeItem({
      project, clauses: ['DEMO-PROJECT-1'], goal: 'Old goal', source: 'task:repair',
    });
    const content = setBody(active.content, 'DEMO-PROJECT-1', 'Clearer wording.');
    const frozen = await prepareSpecChangeProposal(created.batchId, {
      proposalId: 'spec-proposal-before-repair', content, evidence: 'Covers item 1.', parentRevisionId: active.id,
    });
    expect(frozen.ok).toBe(true);
    const repaired = await repairSpecChangeItems(created.batchId, [
      { itemId: 'item-1', goal: 'Clear goal', details: 'Generation detail for the repair.' },
    ]);
    expect(repaired).toMatchObject({
      repaired: ['item-1'], briefChanged: true, invalidatedProposal: 'spec-proposal-before-repair',
    });
    const task = await getTask(created.batchId);
    expect(task?.metadata.spec_change_batch.state).toBe('collecting');
    expect(task?.metadata.spec_change_batch.proposal).toBeUndefined();
    expect(task?.metadata.spec_change_batch.invalidatedProposalIds).toContain('spec-proposal-before-repair');
    expect(task?.metadata.spec_change_batch.brief.text).toContain('Change goal: Clear goal');
    expect(task?.metadata.spec_change_request.proposedChange).toContain('Details: Generation detail for the repair.');
  });
});

function setBody(content: string, id: string, body: string): string {
  const lines = content.split('\n');
  const start = lines.findIndex(line => new RegExp(`^#{2,6}\\s+${id}\\s+[—–-]`).test(line));
  if (start < 0) throw new Error(`clause ${id} not found`);
  let end = start + 1;
  while (end < lines.length && !/^#{2,6}\s+/.test(lines[end])) end++;
  return [...lines.slice(0, start + 1), body, '', ...lines.slice(end)].join('\n');
}
