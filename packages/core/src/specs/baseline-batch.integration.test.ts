import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { setHostLLMCaller } from '../curation/provider.js';
import { createLocalStore, getDocumentsByIds, resetStore, setStore } from '../store/index.js';
import { DEFAULT_PROJECT_SPEC, baselineSpecRevisionId } from './baseline.js';
import {
  getActiveProjectSpec,
  installBaselineProjectSpec,
  type ProjectSpecRevision,
} from './store.js';
import {
  addSpecChangeItem,
  listOpenSpecChangeBatches,
  materializeSpecChangeBatch,
  prepareSpecChangeProposal,
  withdrawSpecChangeItem,
} from './batch.js';
import {
  approveBaselineSpecChange,
  createSpecChangeRequest,
  publishHumanSpecEdit,
  withdrawSpecChangeRequest,
} from './change.js';
import { type TaskSpecCheck } from './admission.js';
import { createTaskWithMetadata } from '../tasks/create.js';
import { getTask } from '../tasks/update.js';

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-baseline-batch-integration-'));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_SYNC_ENABLED: 'false',
    YAPA_LOCAL_STORE_PATH: join(root, 'store'),
    YAPA_LOCAL_COORD_DIR: join(root, 'coord'),
  }));
  setStore(createLocalStore(join(root, 'store')));
});

afterAll(() => {
  setHostLLMCaller(undefined);
  resetStore();
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

const dor = {
  value: 'The task is worth doing',
  acceptance: 'The task outcome is checked',
  size_hint: '<= 1 day',
};

function check(revision: ProjectSpecRevision, clauses: string[], revise: string[]): TaskSpecCheck {
  return {
    revision: revision.id,
    outcome: 'needs-spec-change',
    clauses,
    revise,
    rationale: 'The task needs this clause changed first.',
    assessor: 'agent:test',
    assessed_at: 1_800_000_000,
  };
}

function setBody(content: string, id: string, body: string): string {
  const lines = content.split('\n');
  const start = lines.findIndex(line => new RegExp(`^#{2,6}\\s+${id}\\s+[—–-]`).test(line));
  if (start < 0) throw new Error(`clause ${id} not found`);
  let end = start + 1;
  while (end < lines.length && !/^#{2,6}\s+/.test(lines[end])) end++;
  return [...lines.slice(0, start + 1), body, '', ...lines.slice(end)].join('\n');
}

async function projectYapaSpec(): Promise<ProjectSpecRevision> {
  const installed = await installBaselineProjectSpec('project-yapa');
  const edited = await publishHumanSpecEdit({
    project: 'project-yapa',
    expectedRevision: installed.revision.id,
    content: `${installed.revision.content}\n### YAPA-INT-1 — Integration test clause {authority=human-only}\nIntegration clause wording.\n`,
    approvedBy: 'owner',
    channel: 'test-human',
  });
  return edited.revision;
}

describe('baseline and project-yapa spec-change batches together', () => {
  it('routes project-yapa task needs to the right batch and approves the baseline without touching the project batch', async () => {
    const active = await projectYapaSpec();

    const projectTask = await createTaskWithMetadata('Change the integration clause', {
      status: 'proposed', ...dor,
      spec_check: check(active, ['YAPA-INT-1'], ['YAPA-INT-1']),
    }, 'project-yapa');
    const projectBatchId = projectTask.metadata.spec_gate?.target as string;
    expect(projectTask.metadata.spec_gate).toMatchObject({ kind: 'spec-change', target: projectBatchId });
    expect(projectBatchId).toBeTruthy();

    const baselineTask = await createTaskWithMetadata('Change the baseline scope clause', {
      status: 'proposed', ...dor,
      spec_check: check(active, ['SCOPE-2'], ['SCOPE-2']),
    }, 'project-yapa');
    const baselineBatchId = baselineTask.metadata.spec_gate?.target as string;
    expect(baselineTask.metadata.spec_gate).toMatchObject({ kind: 'spec-change', target: baselineBatchId });
    expect(baselineBatchId).toBeTruthy();
    expect(baselineBatchId).not.toBe(projectBatchId);

    const projectBatch = await getTask(projectBatchId);
    const baselineBatch = await getTask(baselineBatchId);
    expect(projectBatch?.metadata.spec_change_batch).toMatchObject({
      target: 'project:project-yapa', state: 'collecting',
    });
    expect(projectBatch?.metadata.spec_change_batch.items.some((item: any) => item.waitingTaskIds.includes(projectTask.id))).toBe(true);
    expect(baselineBatch?.metadata.spec_change_batch).toMatchObject({
      target: 'baseline', revisionId: baselineSpecRevisionId(), state: 'collecting',
    });
    expect(baselineBatch?.metadata.spec_change_batch.items.some((item: any) => item.waitingTaskIds.includes(baselineTask.id))).toBe(true);
    expect(await listOpenSpecChangeBatches('project-yapa', 'baseline')).toHaveLength(1);
    expect(await listOpenSpecChangeBatches('project-yapa', 'project:project-yapa')).toHaveLength(1);

    const content = setBody(DEFAULT_PROJECT_SPEC.content, 'SCOPE-2', 'Clarified baseline scope rule.');
    const frozen = await prepareSpecChangeProposal(baselineBatchId, {
      proposalId: 'spec-proposal-baseline-integration',
      content,
      evidence: 'Owner decided the baseline scope wording.',
      parentRevisionId: baselineSpecRevisionId(),
    });
    expect(frozen.ok).toBe(true);
    expect((await getTask(projectBatchId))?.metadata.spec_change_batch.state).toBe('collecting');
    const activeBefore = (await getActiveProjectSpec('project-yapa'))?.id;

    // Re-checking the waiting baseline task after approval asks the assessor;
    // the task conforms in this stub, proving it was re-checked without being
    // accepted on the task's behalf.
    setHostLLMCaller(async () => JSON.stringify({
      outcome: 'conforms', clauses: ['SCOPE-2'], rationale: 'The owner approved the baseline change.',
    }));
    const approved = await approveBaselineSpecChange(baselineBatchId, {
      content,
      evidence: 'Owner approved the baseline scope wording.',
      approvedBy: 'owner',
      channel: 'test-human',
    });
    expect(approved.requestCompleted).toBe(true);
    expect(approved.rechecked.map(entry => entry.taskId)).toContain(baselineTask.id);
    expect((await getTask(baselineTask.id))?.metadata).toMatchObject({ status: 'proposed' });
    expect((await getTask(baselineTask.id))?.metadata.spec_gate).toBeUndefined();

    // A baseline approval records a baseline approval, not a project spec revision.
    expect((await getActiveProjectSpec('project-yapa'))?.id).toBe(activeBefore);
    const [approvalDoc] = await getDocumentsByIds('project-yapa', [approved.approvalId]);
    expect(approvalDoc?.metadata).toMatchObject({
      type: 'baseline_spec_approval',
      batch_id: baselineBatchId,
      parent_revision_id: baselineSpecRevisionId(),
      rollout: 'not-offered',
    });
    expect((await getTask(baselineBatchId))?.metadata.spec_change_batch).toMatchObject({
      target: 'baseline', state: 'published', baselineApprovalId: approved.approvalId,
    });

    // The project batch and its waiting task are untouched.
    const projectAfter = await getTask(projectBatchId);
    expect(projectAfter?.metadata.spec_change_batch).toMatchObject({
      target: 'project:project-yapa', state: 'collecting',
    });
    expect(projectAfter?.metadata.spec_change_batch.items.every((item: any) => item.disposition === 'open')).toBe(true);
    expect((await getTask(projectTask.id))?.metadata.spec_gate).toMatchObject({
      kind: 'spec-change', target: projectBatchId,
    });
    expect(await listOpenSpecChangeBatches('project-yapa', 'baseline')).toHaveLength(0);
    expect(await listOpenSpecChangeBatches('project-yapa', 'project:project-yapa')).toHaveLength(1);

    await withdrawSpecChangeRequest(projectBatchId, 'test cleanup');
  });

  it('invalidates a frozen baseline proposal when one of its items is withdrawn', async () => {
    const first = await addSpecChangeItem({
      project: 'project-yapa', target: 'baseline', clauses: ['SCOPE-2'],
      goal: 'Clarify baseline scope', source: 'integration:item-1',
    });
    await addSpecChangeItem({
      project: 'project-yapa', target: 'baseline', clauses: ['SCOPE-1'],
      goal: 'Clarify baseline ownership', source: 'integration:item-2',
    });
    const content = setBody(
      setBody(DEFAULT_PROJECT_SPEC.content, 'SCOPE-2', 'Clarified baseline scope rule.'),
      'SCOPE-1', 'Scope ownership is recorded by a person.',
    );
    const frozen = await prepareSpecChangeProposal(first.batchId, {
      proposalId: 'spec-proposal-baseline-withdraw',
      content,
      evidence: 'Covers both baseline items.',
      parentRevisionId: baselineSpecRevisionId(),
    });
    expect(frozen.ok).toBe(true);
    const withdrawn = await withdrawSpecChangeItem(first.batchId, 'item-1', 'No longer needed.');
    expect(withdrawn.changed).toBe(true);
    const task = await getTask(first.batchId);
    expect(task?.metadata.spec_change_batch).toMatchObject({
      target: 'baseline', state: 'collecting', invalidatedProposalIds: ['spec-proposal-baseline-withdraw'],
    });
    expect(task?.metadata.spec_change_batch.proposal).toBeUndefined();
    expect(task?.metadata.spec_change_batch.brief.text).not.toContain('Clarify baseline scope');
    expect(task?.metadata.spec_change_batch.items.find((item: any) => item.id === 'item-1')).toMatchObject({
      disposition: 'withdrawn', closedReason: 'No longer needed.',
    });
    await withdrawSpecChangeRequest(first.batchId, 'test cleanup');
  });

  it('refuses an explicit baseline request from a non-project-yapa collection without creating a batch', async () => {
    const other = 'private-baseline-integration-other';
    await installBaselineProjectSpec(other);
    await expect(createSpecChangeRequest({
      project: other, clauses: ['SCOPE-2'], reason: 'Try a baseline change outside project-yapa.',
    })).rejects.toThrow(/project-yapa/);
    expect(await listOpenSpecChangeBatches(other, 'baseline')).toHaveLength(0);
  });

  it('materializes generated baseline edits against the active baseline', async () => {
    if (!(await getActiveProjectSpec('project-yapa'))) await projectYapaSpec();
    const created = await createSpecChangeRequest({
      project: 'project-yapa',
      target: 'baseline',
      clauses: ['SCOPE-2'],
      title: 'Clarify the baseline scope rule',
      reason: 'The baseline rule needs clearer wording.',
      source: 'integration:materialize-baseline',
      generatedEdits: [{
        clauseId: 'SCOPE-2',
        action: 'replace',
        content: 'Clarified baseline scope rule from generated edits.',
      }],
    });
    const materialized = await materializeSpecChangeBatch(created.batchId);
    expect(materialized.ok).toBe(true);
    if (materialized.ok) {
      expect(materialized.materialization.parentRevisionId).toBe(baselineSpecRevisionId());
      expect(materialized.materialization.before).toBe(DEFAULT_PROJECT_SPEC.content);
      expect(materialized.materialization.after).toContain('Clarified baseline scope rule from generated edits.');
    }
    await withdrawSpecChangeRequest(created.batchId, 'test cleanup');
  });
});
