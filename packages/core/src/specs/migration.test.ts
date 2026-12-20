import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, getStore, resetStore, setStore } from '../store/index.js';
import { DEFAULT_PROJECT_SPEC } from './baseline.js';
import { installBaselineProjectSpec, publishProjectSpecRevision, recordHumanSpecApproval, type ProjectSpecRevision } from './store.js';
import { addSpecChangeItem, findOpenSpecChangeBatch, listOpenSpecChangeBatches } from './batch.js';
import { applySpecChangeBatchMigration, legacySpecChangeGoalDetails, planSpecChangeBatchMigration } from './migration.js';
import { getTask, updateTask } from '../tasks/update.js';

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-spec-migration-'));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_SYNC_ENABLED: 'false',
    YAPA_LOCAL_STORE_PATH: join(root, 'store'),
    YAPA_LOCAL_COORD_DIR: join(root, 'coord'),
    YAPA_LEASE_STATE_DIR: join(root, 'leases'),
  }));
  setStore(createLocalStore(join(root, 'store')));
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

async function projectWithClause(project: string): Promise<ProjectSpecRevision> {
  const base = (await installBaselineProjectSpec(project)).revision;
  const content = `${DEFAULT_PROJECT_SPEC.content}\n### DEMO-PROJECT-1 — Project wording {authority=human-only}\nOriginal wording.\n`;
  const approval = await recordHumanSpecApproval({
    project, content, parentRevisionId: base.id, evidence: 'owner approved', approvedBy: 'owner', channel: 'test-human',
  });
  return publishProjectSpecRevision({
    project, parentRevisionId: base.id, content, origin: 'human-approved',
    authorityBasis: `owner approved (${approval.id})`, evidence: 'owner approved', approvalId: approval.id,
  });
}

async function addRequest(project: string, id: string, title: string, request: Record<string, unknown>, notes = '') {
  await getStore().addDocument(project, id, title, {
    type: 'task', status: 'pending', priority: 'high', tags: ['spec-change', 'spec'], notes,
    spec_change_request: request,
  });
}

async function addWaitingTask(project: string, id: string, title: string, requestId: string) {
  await getStore().addDocument(project, id, title, {
    type: 'task', status: 'proposed', priority: 'high', tags: [], notes: '',
    depends_on: [requestId],
    spec_gate: { kind: 'spec-change', reason: 'Waiting on the spec change', next_actor: 'agent', target: requestId },
    spec_check: {
      revision: 'spec-rev-old', outcome: 'needs-spec-change', clauses: ['SCOPE-2'], revise: ['DEMO-PROJECT-1'],
      rationale: 'Needs a project wording change.', assessor: 'agent:test', assessed_at: 1_800_000_000,
    },
  });
}

describe('single-batch spec-change migration', () => {
  it('plans and applies the migration idempotently, leaving baseline requests alone', async () => {
    const project = 'private-spec-migrate-basic';
    const active = await projectWithClause(project);
    // Legacy request A: fold into the batch; one waiting task.
    await addRequest(project, 'legacy-a', 'Revise project spec: DEMO-PROJECT-1', {
      revisionId: active.id, clauses: ['DEMO-PROJECT-1'], target: `project:${project}`,
      proposedChange: 'Change goal: clarify wording.\n\nDetails: make the rule explicit.',
    });
    await addWaitingTask(project, 'wait-a1', 'Waiting task A', 'legacy-a');
    // Legacy request B: no waiting tasks -> closable.
    await addRequest(project, 'legacy-b', 'Revise project spec: DEMO-PROJECT-1 (closed need)', {
      revisionId: active.id, clauses: ['DEMO-PROJECT-1'], target: `project:${project}`,
    });
    // Legacy request C: baseline clause -> baseline-decision, never folded.
    await addRequest(project, 'legacy-c', 'Revise project spec: SCOPE-2', {
      revisionId: active.id, clauses: ['SCOPE-2'],
    });
    await addWaitingTask(project, 'wait-c1', 'Waiting task C', 'legacy-c');

    const plan = await planSpecChangeBatchMigration(project);
    expect(plan.dryRun).toBe(true);
    expect(plan.batchId).toBeUndefined();
    expect(plan.counts).toMatchObject({ fold: 1, closable: 1, baselineDecision: 1, alreadyFolded: 0, leave: 0 });
    const planA = plan.requests.find(r => r.requestId === 'legacy-a');
    expect(planA).toMatchObject({
      disposition: 'fold', waitingTaskIds: ['wait-a1'],
      close: { resolution: 'superseded', reason: expect.stringContaining('Folded into') },
    });
    expect(plan.requests.find(r => r.requestId === 'legacy-b')).toMatchObject({
      disposition: 'closable', close: { resolution: 'cancelled', reason: 'no open waiting tasks after the single-batch design' },
    });
    const planC = plan.requests.find(r => r.requestId === 'legacy-c');
    expect(planC).toMatchObject({ disposition: 'baseline-decision', baselineClauses: ['SCOPE-2'], waitingTaskIds: ['wait-c1'] });
    expect(planC?.close).toBeUndefined();
    // The dry run changed nothing.
    expect((await getTask('legacy-a'))?.metadata.status).toBe('pending');
    expect((await getTask('wait-a1'))?.metadata.spec_gate.target).toBe('legacy-a');
    expect(await listOpenSpecChangeBatches(project)).toHaveLength(0);

    const applied = await applySpecChangeBatchMigration(project, { apply: true });
    expect(applied.dryRun).toBe(false);
    expect(applied.changed).toBe(true);
    expect(applied.createdBatch).toBe(true);
    const batchId = applied.batchId as string;
    expect(batchId).toBeTruthy();
    expect(await listOpenSpecChangeBatches(project)).toHaveLength(1);

    const batch = (await getTask(batchId))?.metadata.spec_change_batch;
    expect(batch.items).toHaveLength(1);
    expect(batch.items[0]).toMatchObject({
      sourceRequestId: 'legacy-a', clauses: ['DEMO-PROJECT-1'],
      goal: 'clarify wording.', details: 'make the rule explicit.',
      waitingTaskIds: ['wait-a1'], disposition: 'open',
    });
    const waiting = await getTask('wait-a1');
    expect(waiting?.metadata.spec_gate).toMatchObject({ kind: 'spec-change', target: batchId });
    expect(waiting?.metadata.depends_on).toContain(batchId);
    expect(waiting?.metadata.depends_on).not.toContain('legacy-a');
    expect(waiting?.metadata.status).toBe('proposed');

    const closedA = await getTask('legacy-a');
    expect(closedA?.metadata).toMatchObject({ status: 'complete', resolution: 'superseded', superseded_by: batchId });
    const closedB = await getTask('legacy-b');
    expect(closedB?.metadata).toMatchObject({ status: 'complete', resolution: 'cancelled' });
    expect(String(closedB?.metadata.close_reason)).toContain('no open waiting tasks');
    // Baseline-decision request and its waiting task are untouched.
    expect((await getTask('legacy-c'))?.metadata.status).toBe('pending');
    expect((await getTask('wait-c1'))?.metadata.spec_gate.target).toBe('legacy-c');

    // A second apply (and a fresh plan) changes nothing and reports the same state.
    const again = await applySpecChangeBatchMigration(project, { apply: true });
    expect(again.changed).toBe(false);
    expect(again.batchId).toBe(batchId);
    expect(again.counts).toMatchObject({ fold: 0, closable: 0, baselineDecision: 1, alreadyFolded: 1, leave: 0 });
    const batchAgain = (await getTask(batchId))?.metadata.spec_change_batch;
    expect(batchAgain.items).toHaveLength(1);
    expect(await findOpenSpecChangeBatch(project, `project:${project}`)).toMatchObject({ id: batchId });
    expect((await getTask('legacy-a'))?.metadata.resolution).toBe('superseded');
    expect((await getTask('wait-a1'))?.metadata.spec_gate.target).toBe(batchId);

    const rerunPlan = await planSpecChangeBatchMigration(project);
    expect(rerunPlan.counts).toMatchObject({ fold: 0, closable: 0, baselineDecision: 1, alreadyFolded: 1, leave: 0 });
    expect(rerunPlan.requests.filter(r => r.disposition === 'already-folded').map(r => r.requestId)).toEqual(['legacy-a']);
  });

  it('closes an open request whose contribution is already in the batch as a duplicate without adding an item', async () => {
    const project = 'private-spec-migrate-duplicate';
    const active = await projectWithClause(project);
    const batch = await addSpecChangeItem({
      project, clauses: ['DEMO-PROJECT-1'], goal: 'Existing contribution',
      source: 'migration:legacy-dup', sourceRequestId: 'legacy-dup',
    });
    await addRequest(project, 'legacy-dup', 'Revise project spec: DEMO-PROJECT-1', {
      revisionId: active.id, clauses: ['DEMO-PROJECT-1'], target: `project:${project}`,
      proposedChange: 'Change goal: clarify.',
    });
    await addWaitingTask(project, 'wait-dup', 'Waiting task dup', 'legacy-dup');

    const plan = await planSpecChangeBatchMigration(project);
    const entry = plan.requests.find(r => r.requestId === 'legacy-dup');
    expect(entry).toMatchObject({
      disposition: 'already-folded', duplicateItem: true, existingItemId: 'item-1',
      close: { resolution: 'duplicate', link: batch.batchId },
    });
    const applied = await applySpecChangeBatchMigration(project, { apply: true });
    expect(applied.changed).toBe(true);
    expect(applied.batchId).toBe(batch.batchId);
    const after = (await getTask(batch.batchId))?.metadata.spec_change_batch;
    expect(after.items).toHaveLength(1);
    expect((await getTask('legacy-dup'))?.metadata).toMatchObject({
      status: 'complete', resolution: 'duplicate', duplicate_of: batch.batchId,
    });
    const waiting = await getTask('wait-dup');
    expect(waiting?.metadata.spec_gate.target).toBe(batch.batchId);
    expect(waiting?.metadata.depends_on).toContain(batch.batchId);
    expect(waiting?.metadata.depends_on).not.toContain('legacy-dup');
  });

  it('folds multiple valid requests into the same single open batch', async () => {
    const project = 'private-spec-migrate-many';
    const active = await projectWithClause(project);
    await addRequest(project, 'legacy-1', 'Revise project spec: DEMO-PROJECT-1 (first)', {
      revisionId: active.id, clauses: ['DEMO-PROJECT-1'], target: `project:${project}`, proposedChange: 'Change goal: first.',
    });
    await addWaitingTask(project, 'wait-1', 'Waiting 1', 'legacy-1');
    await addRequest(project, 'legacy-2', 'Revise project spec: YAPA-ANOTHER-1 (second)', {
      revisionId: active.id, clauses: ['YAPA-ANOTHER-1'], target: `project:${project}`, proposedChange: 'Change goal: second.',
    });
    await addWaitingTask(project, 'wait-2', 'Waiting 2', 'legacy-2');
    const applied = await applySpecChangeBatchMigration(project, { apply: true });
    expect(applied.changed).toBe(true);
    const batchId = applied.batchId as string;
    expect(await listOpenSpecChangeBatches(project)).toHaveLength(1);
    const batch = (await getTask(batchId))?.metadata.spec_change_batch;
    expect(batch.items).toHaveLength(2);
    expect(batch.items.map((item: any) => item.sourceRequestId).sort()).toEqual(['legacy-1', 'legacy-2']);
    for (const [wait, request, clause] of [['wait-1', 'legacy-1', 'DEMO-PROJECT-1'], ['wait-2', 'legacy-2', 'YAPA-ANOTHER-1']] as const) {
      const task = await getTask(wait);
      expect(task?.metadata.spec_gate.target).toBe(batchId);
      expect(task?.metadata.depends_on).toContain(batchId);
      expect(task?.metadata.depends_on).not.toContain(request);
      expect((await getTask(request))?.metadata.superseded_by).toBe(batchId);
      expect(batch.items.some((item: any) => item.clauses.includes(clause))).toBe(true);
    }
  });

  it('uses legacy task notes for old requests and repairs already-migrated items idempotently', async () => {
    const project = 'private-spec-migrate-notes';
    const active = await projectWithClause(project);
    await addRequest(project, 'legacy-notes', 'Revise project spec: DEMO-PROJECT-1', {
      revisionId: active.id, clauses: ['DEMO-PROJECT-1'], target: `project:${project}`,
    }, 'Raised while checking: Clarify the project wording\n\nSpec check: The active wording is ambiguous for new projects.\n\nPrepared wording follows.');
    await addWaitingTask(project, 'wait-notes', 'Waiting on wording clarity', 'legacy-notes');

    const applied = await applySpecChangeBatchMigration(project, { apply: true });
    const batchId = applied.batchId as string;
    const folded = (await getTask(batchId))?.metadata.spec_change_batch;
    expect(folded.items[0]).toMatchObject({
      goal: 'Clarify the project wording',
      details: 'The active wording is ambiguous for new projects.',
    });

    // Simulate the earlier migration result: generic goal, no details and a stale generated brief.
    const { details: _details, ...withoutDetails } = folded.items[0];
    await updateTask(batchId, {
      spec_change_batch: {
        ...folded,
        items: [{ ...withoutDetails, goal: 'Revise project spec: DEMO-PROJECT-1' }],
        brief: { ...folded.brief, text: 'Change goal: Revise project spec: DEMO-PROJECT-1\nTarget clauses: DEMO-PROJECT-1.' },
      },
    }, { actor: 'agent' });

    const plan = await planSpecChangeBatchMigration(project);
    expect(plan.counts.repair).toBe(1);
    expect(plan.repairs[0]).toMatchObject({
      batchId, itemId: 'item-1', sourceRequestId: 'legacy-notes',
      goal: 'Clarify the project wording', details: 'The active wording is ambiguous for new projects.',
    });
    expect(plan.actions.some(line => line.includes('repair') && line.includes('item-1'))).toBe(true);

    const repaired = await applySpecChangeBatchMigration(project, { apply: true });
    expect(repaired.changed).toBe(true);
    const after = (await getTask(batchId))?.metadata.spec_change_batch;
    expect(after.items[0]).toMatchObject({
      goal: 'Clarify the project wording',
      details: 'The active wording is ambiguous for new projects.',
    });
    expect(after.brief.text).toContain('Change goal: Clarify the project wording');
    expect(after.brief.text).toContain('Details: The active wording is ambiguous for new projects.');
    expect(after.brief.text).not.toContain('Revise project spec: DEMO-PROJECT-1');

    const again = await applySpecChangeBatchMigration(project, { apply: true });
    expect(again.changed).toBe(false);
    expect(again.counts.repair).toBe(0);
    expect((await planSpecChangeBatchMigration(project)).counts.repair).toBe(0);
  });

  it('falls back to unstructured proposed-change text and the task title for legacy items', () => {
    expect(legacySpecChangeGoalDetails({
      title: 'Fallback title',
      proposedChange: 'Please clarify the wording for every project.',
    })).toEqual({ goal: 'Fallback title', details: 'Please clarify the wording for every project.' });
    expect(legacySpecChangeGoalDetails({ title: 'Title only' })).toEqual({ goal: 'Title only' });
  });
});
