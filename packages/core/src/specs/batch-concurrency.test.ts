import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, resetStore, setStore } from '../store/index.js';
import { DEFAULT_PROJECT_SPEC } from './baseline.js';
import { installBaselineProjectSpec, publishProjectSpecRevision, recordHumanSpecApproval, type ProjectSpecRevision } from './store.js';
import {
  addSpecChangeItem,
  claimSpecChangeBatchDrafting,
  draftingOwnerOf,
  isSpecChangeProposalCurrent,
  listOpenSpecChangeBatches,
  prepareSpecChangeProposal,
  releaseSpecChangeBatchDrafting,
  SpecChangeBatchOwnerError,
  SpecChangeBriefStaleError,
  updateSpecChangeBrief,
} from './batch.js';
import { getTask } from '../tasks/update.js';

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-spec-batch-concurrency-'));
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

function setBody(content: string, id: string, body: string): string {
  const lines = content.split('\n');
  const start = lines.findIndex(line => new RegExp(`^#{2,6}\\s+${id}\\s+[—–-]`).test(line));
  if (start < 0) throw new Error(`clause ${id} not found`);
  let end = start + 1;
  while (end < lines.length && !/^#{2,6}\s+/.test(lines[end])) end++;
  return [...lines.slice(0, start + 1), body, '', ...lines.slice(end)].join('\n');
}

describe('single-batch spec-change concurrency', () => {
  it('serializes parallel contributions into one batch without losing items, and is idempotent per source', async () => {
    const project = 'private-spec-batch-parallel';
    await projectWithClause(project);
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => addSpecChangeItem({
      project, clauses: ['DEMO-PROJECT-1'], goal: `Parallel need ${i}`, details: `Detail ${i}`, source: `task:par-${i}`,
    })));
    const batchIds = new Set(results.map(r => r.batchId));
    expect(batchIds.size).toBe(1);
    const batchId = [...batchIds][0];
    expect(results.filter(r => r.createdBatch)).toHaveLength(1);
    const batch = (await getTask(batchId))?.metadata.spec_change_batch;
    expect(batch.items).toHaveLength(6);
    expect(batch.items.map((item: any) => item.id).sort()).toEqual(['item-1', 'item-2', 'item-3', 'item-4', 'item-5', 'item-6']);
    for (let i = 0; i < 6; i++) {
      expect(batch.items.some((item: any) => item.goal === `Parallel need ${i}`)).toBe(true);
      expect(batch.brief.text).toContain(`Parallel need ${i}`);
    }

    // Same trigger fired concurrently: one item, merged, no duplicate.
    const dup = await Promise.all(Array.from({ length: 4 }, () => addSpecChangeItem({
      project, clauses: ['DEMO-PROJECT-1'], goal: 'Duplicate trigger', source: 'task:dup',
    })));
    expect(new Set(dup.map(r => r.batchId))).toEqual(new Set([batchId]));
    expect(dup.filter(r => r.merged)).toHaveLength(3);
    expect(new Set(dup.map(r => r.item.id)).size).toBe(1);
    const after = (await getTask(batchId))?.metadata.spec_change_batch;
    expect(after.items).toHaveLength(7);
    expect(after.items.filter((item: any) => item.source === 'task:dup')).toHaveLength(1);
    expect(await listOpenSpecChangeBatches(project)).toHaveLength(1);
  });

  it('refuses stale brief writes with the current version and text, keeping the writer edit in the caller', async () => {
    const project = 'private-spec-batch-brief';
    const active = await projectWithClause(project);
    const created = await addSpecChangeItem({ project, clauses: ['DEMO-PROJECT-1'], goal: 'First need', source: 'task:b-1' });
    const batchId = created.batchId;
    expect(created.batch.brief.version).toBe(1);

    const saved = await updateSpecChangeBrief(batchId, {
      text: 'Owner edit of the review brief.', expectedVersion: 1, owner: 'sess-a', updatedBy: 'alice',
    });
    expect(saved).toMatchObject({ version: 2, text: 'Owner edit of the review brief.', changed: true, owner: 'sess-a' });
    const task = await getTask(batchId);
    expect(task?.metadata.spec_change_request.proposedChange).toBe('Owner edit of the review brief.');
    expect(task?.metadata.spec_change_batch.brief).toMatchObject({
      text: 'Owner edit of the review brief.', version: 2, edited: true, updatedBy: 'alice',
    });
    expect(draftingOwnerOf(task!)).toMatchObject({ session: 'sess-a' });

    // A write carrying the old version is refused; the caller learns the current version and text.
    let stale: unknown;
    try {
      await updateSpecChangeBrief(batchId, { text: 'Stale edit.', expectedVersion: 1, owner: 'sess-a' });
    } catch (error) { stale = error; }
    expect(stale).toBeInstanceOf(SpecChangeBriefStaleError);
    expect(stale).toMatchObject({ code: 'spec_brief_stale', currentVersion: 2, currentText: 'Owner edit of the review brief.' });

    // Another session cannot edit the brief or submit a proposal.
    await expect(updateSpecChangeBrief(batchId, { text: 'Other edit.', expectedVersion: 2, owner: 'sess-b' }))
      .rejects.toBeInstanceOf(SpecChangeBatchOwnerError);
    const modified = setBody(active.content, 'DEMO-PROJECT-1', 'New wording.');
    const proposed = await prepareSpecChangeProposal(batchId, {
      proposalId: 'spec-proposal-owner-other', content: modified, parentRevisionId: active.id, sessionId: 'sess-b',
    });
    expect(proposed.ok).toBe(false);
    expect(String(proposed.reason)).toContain('sess-a');

    // An appended need does not overwrite the edited brief.
    await addSpecChangeItem({ project, clauses: ['DEMO-PROJECT-1'], goal: 'Second need', source: 'task:b-2' });
    const withSecond = (await getTask(batchId))?.metadata.spec_change_batch;
    expect(withSecond.brief).toMatchObject({ text: 'Owner edit of the review brief.', version: 2, edited: true });
    expect(withSecond.items).toHaveLength(2);
  });

  it('refuses a brief write or a proposal from a session that does not hold the drafting claim', async () => {
    const project = 'private-spec-batch-owner';
    const active = await projectWithClause(project);
    const created = await addSpecChangeItem({ project, clauses: ['DEMO-PROJECT-1'], goal: 'Draft need', source: 'task:o-1' });
    const batchId = created.batchId;

    const claimed = await claimSpecChangeBatchDrafting(batchId, { session: 'sess-owner' });
    expect(claimed.owner).toBe('sess-owner');
    const task = await getTask(batchId);
    expect(task?.metadata.status).toBe('in_progress');
    expect(draftingOwnerOf(task!)).toMatchObject({ session: 'sess-owner' });

    await expect(updateSpecChangeBrief(batchId, { text: 'Not mine.', expectedVersion: 1, owner: 'sess-other' }))
      .rejects.toBeInstanceOf(SpecChangeBatchOwnerError);

    const content = setBody(active.content, 'DEMO-PROJECT-1', 'Owner wording.');
    const denied = await prepareSpecChangeProposal(batchId, {
      proposalId: 'spec-proposal-owner-1', content, parentRevisionId: active.id, sessionId: 'sess-other',
    });
    expect(denied.ok).toBe(false);
    expect(String(denied.reason)).toContain('sess-owner');

    const allowed = await prepareSpecChangeProposal(batchId, {
      proposalId: 'spec-proposal-owner-1', content, parentRevisionId: active.id, sessionId: 'sess-owner',
    });
    expect(allowed.ok).toBe(true);
    expect((await getTask(batchId))?.metadata.spec_change_batch).toMatchObject({
      state: 'frozen', proposal: { id: 'spec-proposal-owner-1', sessionId: 'sess-owner' },
    });

    await releaseSpecChangeBatchDrafting(batchId, { session: 'sess-owner' });
    const released = await getTask(batchId);
    expect(released?.metadata.status).toBe('pending');
    expect(draftingOwnerOf(released!)).toBeUndefined();
    // The next session can take the claim and edit the brief.
    const second = await claimSpecChangeBatchDrafting(batchId, { session: 'sess-other' });
    expect(second.owner).toBe('sess-other');
    const saved = await updateSpecChangeBrief(batchId, { text: 'New owner brief.', expectedVersion: 1, owner: 'sess-other' });
    expect(saved).toMatchObject({ version: 2, owner: 'sess-other' });
  });

  it('invalidates a pending proposal when the drafting owner edits the brief', async () => {
    const project = 'private-spec-batch-brief-freeze';
    const active = await projectWithClause(project);
    const created = await addSpecChangeItem({ project, clauses: ['DEMO-PROJECT-1'], goal: 'Freeze need', source: 'task:fz-1' });
    const batchId = created.batchId;
    const content = setBody(active.content, 'DEMO-PROJECT-1', 'Frozen wording.');
    const frozen = await prepareSpecChangeProposal(batchId, {
      proposalId: 'spec-proposal-brief-freeze', content, parentRevisionId: active.id, sessionId: 'sess-owner',
    });
    expect(frozen.ok).toBe(true);
    const edited = await updateSpecChangeBrief(batchId, {
      text: 'Revised review brief for the owner.', expectedVersion: 1, owner: 'sess-owner',
    });
    expect(edited.invalidatedProposal).toBe('spec-proposal-brief-freeze');
    const batch = (await getTask(batchId))?.metadata.spec_change_batch;
    expect(batch.state).toBe('collecting');
    expect(batch.proposal).toBeUndefined();
    expect(batch.invalidatedProposalIds).toContain('spec-proposal-brief-freeze');
    expect((await isSpecChangeProposalCurrent(batchId, { id: 'spec-proposal-brief-freeze' })).current).toBe(false);
    const refrozen = await prepareSpecChangeProposal(batchId, {
      proposalId: 'spec-proposal-brief-freeze', content, parentRevisionId: active.id, sessionId: 'sess-owner',
    });
    expect(refrozen.ok).toBe(false);
    expect(String(refrozen.reason)).toContain('invalidated');
  });

  it('allows exactly one of two parallel brief writes from the same version', async () => {
    const project = 'private-spec-batch-parallel-brief';
    await projectWithClause(project);
    const created = await addSpecChangeItem({ project, clauses: ['DEMO-PROJECT-1'], goal: 'Brief race', source: 'task:race' });
    const batchId = created.batchId;
    await claimSpecChangeBatchDrafting(batchId, { session: 'sess-race' });
    const settled = await Promise.allSettled([
      updateSpecChangeBrief(batchId, { text: 'Writer A text.', expectedVersion: 1, owner: 'sess-race' }),
      updateSpecChangeBrief(batchId, { text: 'Writer B text.', expectedVersion: 1, owner: 'sess-race' }),
    ]);
    const fulfilled = settled.filter(r => r.status === 'fulfilled');
    const rejected = settled.filter(r => r.status === 'rejected') as PromiseRejectedResult[];
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(SpecChangeBriefStaleError);
    expect(rejected[0].reason).toMatchObject({ currentVersion: 2 });
    const batch = (await getTask(batchId))?.metadata.spec_change_batch;
    expect(batch.brief.version).toBe(2);
    expect(['Writer A text.', 'Writer B text.']).toContain(batch.brief.text);
  });

  it('adds contributions from other sessions while a drafting owner holds the batch', async () => {
    const project = 'private-spec-batch-contrib';
    await projectWithClause(project);
    const created = await addSpecChangeItem({ project, clauses: ['DEMO-PROJECT-1'], goal: 'Owner need', source: 'task:c-1' });
    const batchId = created.batchId;
    await claimSpecChangeBatchDrafting(batchId, { session: 'sess-owner' });
    const added = await addSpecChangeItem({ project, clauses: ['DEMO-PROJECT-1'], goal: 'Other session need', source: 'task:c-2' });
    expect(added).toMatchObject({ batchId, createdBatch: false, merged: false });
    const batch = (await getTask(batchId))?.metadata.spec_change_batch;
    expect(batch.items).toHaveLength(2);
    expect(batch.state).toBe('collecting');
    // The owner still holds the drafting claim.
    expect(draftingOwnerOf((await getTask(batchId))!)).toMatchObject({ session: 'sess-owner' });
  });
});
