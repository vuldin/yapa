import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { addDocument, createLocalStore, getDocumentsByFilter, getDocumentsByIds, resetStore, setStore } from '../store/index.js';
import { DEFAULT_PROJECT_SPEC, DEFAULT_PROJECT_SPEC_VERSION, baselineSpecRevisionId } from './baseline.js';
import {
  getProjectSpecApproval,
  baselineUpgradeOfferFor,
  installBaselineProjectSpec,
  listProjectSpecRevisions,
  PROJECT_SPEC_APPROVAL_TYPE,
  ProjectSpecAuthorizationError,
  getProjectSpecRevision,
  publishProjectSpecRevision,
  recordHumanSpecApproval,
  type ProjectSpecRevision,
} from './store.js';
import {
  createSpecChangeRequest, publishAgentSpecChange, publishHumanSpecChange, publishHumanSpecEdit,
  rejectSpecChangeRequest, revalidateOpenTasks, SpecChangeError, withdrawSpecChangeRequest,
} from './change.js';
import { addSpecChangeItem, specChangeBatchClauses, withdrawSpecChangeItem } from './batch.js';
import { checkProjectRevisionContent, checkSpecOverrides } from './change-policy.js';
import type { TaskSpecCheck, TaskSpecCheckOutcome } from './admission.js';
import { createTaskWithMetadata } from '../tasks/create.js';
import { closeTask, completeTask, getTask, updateTask } from '../tasks/update.js';
import { nextTasks } from '../tasks/next.js';
import { claimBeforeWork } from '../tasks/claim-gate.js';
import { waitingOn } from '../tasks/waiting.js';
import { LOCK_HOST } from '../fs-lock.js';
import { getSpecRevalidation, SpecRevalidationHoldError } from './revalidation.js';

let root: string;

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  if (!(await check())) throw new Error('timed out waiting for the expected state');
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-spec-change-'));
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

const humanEvidence = 'owner approved in a human surface';

function check(
  revision: ProjectSpecRevision,
  outcome: TaskSpecCheckOutcome = 'conforms',
  clauses: string[] = ['SCOPE-2'],
  revise?: string[],
): TaskSpecCheck {
  const reviseList = revise ?? ((outcome === 'needs-spec-change' || outcome === 'auto-amendable') ? clauses : undefined);
  return {
    revision: revision.id,
    outcome,
    clauses,
    ...(reviseList ? { revise: reviseList } : {}),
    rationale: `Assessment for ${outcome}.`,
    assessor: 'agent:test',
    assessed_at: 1_800_000_000,
  };
}

function assessment(outcome: string, clauses: string[], rationale = 'Assessment after publication.'): SpecAssessmentCall {
  return async () => JSON.stringify({ outcome, clauses, rationale });
}
type SpecAssessmentCall = NonNullable<Parameters<typeof publishAgentSpecChange>[2]>['assessmentCall'];

async function install(project: string): Promise<ProjectSpecRevision> {
  return (await installBaselineProjectSpec(project)).revision;
}

async function publishHumanRevision(
  project: string,
  parent: ProjectSpecRevision,
  content: string,
  evidence = humanEvidence,
): Promise<ProjectSpecRevision> {
  const approval = await recordHumanSpecApproval({
    project,
    content,
    parentRevisionId: parent.id,
    evidence,
    approvedBy: 'owner',
    channel: 'test-human',
  });
  return publishProjectSpecRevision({
    project,
    parentRevisionId: parent.id,
    content,
    origin: 'human-approved',
    authorityBasis: `owner approved (${approval.id})`,
    evidence,
    approvalId: approval.id,
  });
}

const LANE_CLAUSES = `
### AGENT-RELEASE-1 — Release note wording {authority=agent-delegated}
Agents may update the wording of release notes between releases, within the recorded facts.
### EDITORIAL-HELP-1 — Help text {authority=editorial}
Help text may be edited without changing behavior.
### GENERATED-INVENTORY-1 — Generated inventory {authority=generated}
Generated inventory is refreshed from the source list.
`;

const PROTECTED_CLAUSES = `
### PURPOSE-LOCAL-2 — Purpose placeholder {authority=agent-delegated}
Purpose placeholder that must still be human-owned.
### SCOPE-LOCAL-3 — Future scope placeholder {authority=agent-delegated}
Scope placeholder that must still be human-owned.
### NONGOAL-LOCAL-1 — Non-goal placeholder {authority=agent-delegated}
Non-goal placeholder that must still be human-owned.
### PERMISSION-LOCAL-1 — Permission map placeholder {authority=agent-delegated}
Permission map placeholder that must still be human-owned.
### DELEGATION-LOCAL-2 — Delegation rule placeholder {authority=agent-delegated}
Delegation placeholder that must still be human-owned.
### CHANGE-LOCAL-3 — Approval framework placeholder {authority=agent-delegated}
Approval placeholder that must still be human-owned.
### AUTHORITY-LOCAL-2 — No self-approval placeholder {authority=agent-delegated}
Approval authority placeholder that must still be human-owned.
`;

async function installLanes(project: string): Promise<ProjectSpecRevision> {
  const first = await install(project);
  return publishHumanRevision(project, first, `${DEFAULT_PROJECT_SPEC.content}\n${LANE_CLAUSES}\n`);
}

/** Replace the body of a clause; headings and non-clause text stay byte-identical where possible. */
function setClauseBody(content: string, id: string, body: string): string {
  const lines = content.split('\n');
  const start = lines.findIndex(line => new RegExp(`^#{2,6}\\s+${id}\\s+[—–-]`).test(line));
  if (start < 0) throw new Error(`clause ${id} not found`);
  let end = start + 1;
  while (end < lines.length && !/^#{2,6}\s+/.test(lines[end])) end++;
  return [...lines.slice(0, start + 1), body, '', ...lines.slice(end)].join('\n');
}

function changeAuthority(content: string, id: string, authority: string): string {
  return content.replace(
    new RegExp(`(^#{2,6}\\s+${id}\\s+[—–-][^\\n]*?)\\{authority=[a-z-]+\\}$`, 'm'),
    `$1{authority=${authority}}`,
  );
}

async function waitingTask(
  project: string,
  title: string,
  revision: ProjectSpecRevision,
  outcome: TaskSpecCheckOutcome,
  clauses: string[],
) {
  return createTaskWithMetadata(title, { ...dor, ...checkOptions(revision, outcome, clauses) }, project);
}

function checkOptions(revision: ProjectSpecRevision, outcome: TaskSpecCheckOutcome, clauses: string[]) {
  return { status: 'proposed' as const, spec_check: check(revision, outcome, clauses) };
}

describe('spec-change requests and publication', () => {
  it('human lane publishes an approved revision, records the approval, revalidates open tasks and preserves acceptance', async () => {
    const project = 'private-spec-change-human';
    const base = await install(project);
    const seeded = await publishHumanRevision(project, base,
      `${DEFAULT_PROJECT_SPEC.content}\n### DEMO-PROJECT-1 — Project purpose {authority=human-only}\nThis project helps people understand local-first tools.\n`);
    const waiting = await createTaskWithMetadata('Add a project-specific capability', {
      status: 'proposed', ...dor,
      spec_check: check(seeded, 'needs-spec-change', ['SCOPE-2'], ['DEMO-PROJECT-1']),
    }, project);
    const requestId = waiting.metadata.spec_gate.target as string;
    expect(requestId).toBeTruthy();
    expect(requestId).toBe(waiting.metadata.spec_gate.target);

    const bystander = await createTaskWithMetadata('Bystander with old check', {
      status: 'pending', ...dor, spec_check: check(seeded),
    }, project);
    expect(bystander.metadata.status).toBe('pending');

    const content = setClauseBody(
      seeded.content,
      'DEMO-PROJECT-1', 'This project serves local-first tool users and records its scope in approved clauses.',
    );
    const claimed = await updateTask(requestId, { status: 'in_progress' }, { session: 'sess-agent-draft', actor: 'agent' });
    expect(claimed.metadata.status).toBe('in_progress');
    // The human approval surface must be able to complete a request an agent
    // had claimed while drafting its revision; it reclaims the same user's
    // gate claim rather than leaving the request dangling after publication.
    const result = await publishHumanSpecChange(requestId, {
      content,
      evidence: 'owner approved DEMO-PROJECT-1 and its project wording',
      approvedBy: 'owner',
      channel: 'dsh-web',
    }, { assessmentCall: assessment('conforms', ['DEMO-PROJECT-1']) });

    expect(result.revision).toMatchObject({
      sequence: 3,
      parentRevisionId: seeded.id,
      origin: 'human-approved',
      evidence: 'owner approved DEMO-PROJECT-1 and its project wording',
      requestId,
      approvalId: expect.any(String),
    });
    expect(result.revision.authorityBasis).toContain('human approval');
    expect(result.revision.approvalId).toBeTruthy();
    const approval = await getProjectSpecApproval(project, result.revision.approvalId!);
    expect(approval).toMatchObject({
      project, requestId, parentRevisionId: seeded.id, contentHash: result.revision.contentHash,
      approvedBy: 'owner', channel: 'dsh-web', evidence: 'owner approved DEMO-PROJECT-1 and its project wording',
    });
    expect((await getDocumentsByFilter(project, { type: PROJECT_SPEC_APPROVAL_TYPE })).length).toBe(2);

    const request = await getTask(requestId);
    expect(request?.metadata).toMatchObject({
      status: 'complete',
      spec_change_request: { publishedRevisionId: result.revision.id },
    });
    expect(request?.metadata.evidence).toContain(result.revision.id);

    const admitted = await getTask(waiting.id);
    expect(admitted?.metadata).toMatchObject({
      status: 'proposed',
      spec_check: { revision: result.revision.id, outcome: 'conforms' },
    });
    expect(admitted?.metadata.spec_gate).toBeUndefined();
    expect((await getTask(bystander.id))?.metadata).toMatchObject({
      status: 'pending',
      spec_check: { revision: result.revision.id, outcome: 'conforms' },
    });
    const queue = await nextTasks({ collection: project });
    expect(queue.ready.map(t => t.id)).toContain(waiting.id);
    expect(queue.ready.map(t => t.id)).toContain(bystander.id);
    expect(queue.ready.find(t => t.id === bystander.id)?.spec).toMatchObject({
      applicable: true,
      ready: true,
      check: { revision: result.revision.id, outcome: 'conforms' },
    });
  });

  it('refuses to withdraw or close a spec-change batch while its approval is publishing', async () => {
    const project = 'private-spec-approval-race';
    const active = await installLanes(project);
    const batch = await addSpecChangeItem({
      project, clauses: ['AGENT-RELEASE-1'], goal: 'Change release wording during approval',
      details: 'Refuse concurrent mutations while the approval is publishing.', source: 'task:approval-race',
    });
    await createTaskWithMetadata('Open task that needs revalidation', {
      status: 'pending', ...dor,
      spec_check: { ...check(active, 'conforms', ['AGENT-RELEASE-1']), revision: 'spec-rev-old' },
    }, project);
    const content = setClauseBody(active.content, 'AGENT-RELEASE-1', 'Agents may update release-note wording.');
    let releaseAssessment: (() => void) | undefined;
    let assessmentStarted = false;
    const gate = new Promise<void>((resolve) => { releaseAssessment = resolve; });
    const approval = publishHumanSpecChange(batch.batchId, {
      content,
      evidence: 'owner approved the release wording change',
      approvedBy: 'owner',
      channel: 'test-human',
    }, {
      assessmentCall: async () => {
        assessmentStarted = true;
        await gate;
        return JSON.stringify({ outcome: 'conforms', clauses: ['AGENT-RELEASE-1'], rationale: 'Approved.' });
      },
    });
    let marked = false;
    for (let i = 0; i < 200 && !marked; i++) {
      marked = typeof (await getTask(batch.batchId))?.metadata.spec_change_request?.approvalInProgressAt === 'number';
      if (!marked) await new Promise(resolve => setTimeout(resolve, 0));
    }
    expect(marked).toBe(true);
    await expect(publishHumanSpecChange(batch.batchId, {
      content,
      evidence: 'second attempt while the first is publishing',
      approvedBy: 'owner',
      channel: 'test-human',
    }, { assessmentCall: assessment('conforms', ['AGENT-RELEASE-1']) }))
      .rejects.toThrow(/Another approval is already publishing/);
    await expect(withdrawSpecChangeItem(batch.batchId, 'item-1', 'race withdrawal')).rejects.toThrow(/being published/);
    await expect(closeTask(batch.batchId, { resolution: 'cancelled', reason: 'race close' })).rejects.toThrow(/being published/);

    for (let i = 0; i < 200 && !assessmentStarted; i++) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    expect(assessmentStarted).toBe(true);
    await expect(withdrawSpecChangeItem(batch.batchId, 'item-1', 'second race withdrawal')).rejects.toThrow(/being published/);
    await expect(closeTask(batch.batchId, { resolution: 'cancelled', reason: 'race close after publication' })).rejects.toThrow(/being published/);

    releaseAssessment!();
    const result = await approval;
    expect(result.requestCompleted).toBe(true);
    const done = await getTask(batch.batchId);
    expect(done?.metadata.status).toBe('complete');
    expect(done?.metadata.spec_change_request.publishedRevisionId).toBe(result.revision.id);
    expect(done?.metadata.spec_change_request.approvalInProgressAt).toBeUndefined();
  });

  it('takes over a publication marker whose owner process is gone', async () => {
    const project = 'private-spec-approval-stale-marker';
    const active = await installLanes(project);
    const batch = await addSpecChangeItem({
      project, clauses: ['AGENT-RELEASE-1'], goal: 'Recover an approval after its process died',
      source: 'task:dead-approval',
    });
    const task = await getTask(batch.batchId);
    await updateTask(batch.batchId, {
      spec_change_request: {
        ...task!.metadata.spec_change_request,
        approvalInProgressAt: Math.floor(Date.now() / 1000),
        approvalOwner: 'dead-attempt',
        approvalOwnerPid: 2147483646,
        approvalOwnerHost: LOCK_HOST,
      },
    }, { actor: 'agent' });
    const content = setClauseBody(active.content, 'AGENT-RELEASE-1', 'Agents may update release-note wording.');
    const result = await publishHumanSpecChange(batch.batchId, {
      content,
      evidence: 'owner approved after the earlier attempt died',
      approvedBy: 'owner',
      channel: 'test-human',
    }, { assessmentCall: assessment('conforms', ['AGENT-RELEASE-1']) });
    expect(result.requestCompleted).toBe(true);
    const done = await getTask(batch.batchId);
    expect(done?.metadata.status).toBe('complete');
    expect(done?.metadata.spec_change_request).toMatchObject({ publishedRevisionId: result.revision.id });
    expect(done?.metadata.spec_change_request.approvalOwner).toBeUndefined();
  });

  it('takes over a cross-host publication marker once its lease has expired', async () => {
    const project = 'private-spec-approval-remote-stale-marker';
    const active = await installLanes(project);
    const batch = await addSpecChangeItem({
      project, clauses: ['AGENT-RELEASE-1'], goal: 'Recover an approval left on another host',
      source: 'task:remote-dead-approval',
    });
    const task = await getTask(batch.batchId);
    await updateTask(batch.batchId, {
      spec_change_request: {
        ...task!.metadata.spec_change_request,
        approvalInProgressAt: 1,
        approvalOwner: 'remote-dead-attempt',
        approvalOwnerPid: 1,
        approvalOwnerHost: 'another-host',
      },
    }, { actor: 'agent' });
    const content = setClauseBody(active.content, 'AGENT-RELEASE-1', 'Agents may update release-note wording.');
    const result = await publishHumanSpecChange(batch.batchId, {
      content,
      evidence: 'owner approved after the remote marker lease expired',
      approvedBy: 'owner',
      channel: 'test-human',
    }, { assessmentCall: assessment('conforms', ['AGENT-RELEASE-1']) });
    expect(result.requestCompleted).toBe(true);
    const done = await getTask(batch.batchId);
    expect(done?.metadata.status).toBe('complete');
    expect(done?.metadata.spec_change_request).toMatchObject({ publishedRevisionId: result.revision.id });
    expect(done?.metadata.spec_change_request.approvalOwner).toBeUndefined();
  });

  it('completes and reopens a published request after partial finalization without publishing again', async () => {
    const project = 'private-spec-normal-recovery';
    const active = await installLanes(project);
    const waiting = await waitingTask(project, 'Recover an already published request', active, 'auto-amendable', ['AGENT-RELEASE-1']);
    const requestId = waiting.metadata.spec_gate.target as string;
    const content = setClauseBody(active.content, 'AGENT-RELEASE-1', 'Agents may update release-note wording.');
    const published = await publishProjectSpecRevision({
      project, parentRevisionId: active.id, content, origin: 'agent-delegated',
      authorityBasis: 'agent-delegated clause(s): AGENT-RELEASE-1', evidence: 'Recovery evidence.', requestId,
    });
    const request = await getTask(requestId);
    await updateTask(requestId, {
      spec_change_request: {
        ...request!.metadata.spec_change_request,
        publishedRevisionId: published.id,
        publishedAt: published.createdAt,
      },
    }, { actor: 'agent', specChangeApprovalWrite: true });
    const evidence = `Spec revision ${published.id} published for request ${requestId}.`;
    await updateTask(requestId, { status: 'verifying', evidence }, { actor: 'agent', session: 'sess-normal-recovery' });
    await expect(closeTask(requestId, { resolution: 'cancelled', reason: 'late cancel while finalizing' }))
      .rejects.toThrow(/close it as done/);
    await completeTask(requestId, undefined, { actor: 'agent', session: 'sess-normal-recovery' }, {}, { evidence });
    expect((await getTask(requestId))?.metadata).toMatchObject({ status: 'complete', resolution: 'done' });

    await updateTask(requestId, { status: 'pending' }, { actor: 'agent' });
    await updateTask(requestId, { status: 'verifying', evidence }, { actor: 'agent', session: 'sess-reopen-recovery' });
    await completeTask(requestId, undefined, { actor: 'agent', session: 'sess-reopen-recovery' }, {}, { evidence });
    expect((await getTask(requestId))?.metadata).toMatchObject({ status: 'complete', resolution: 'done' });
  });

  it('reuses one request for several waiting tasks and revalidates them through a claimed request and a delegated revision', async () => {
    const project = 'private-spec-change-multi';
    const active = await installLanes(project);
    const first = await waitingTask(project, 'Clarify release notes', active, 'auto-amendable', ['AGENT-RELEASE-1']);
    const second = await waitingTask(project, 'Shorten release note wording', active, 'auto-amendable', ['AGENT-RELEASE-1']);
    const requestId = first.metadata.spec_gate.target as string;
    expect(second.metadata.spec_gate.target).toBe(requestId);
    await updateTask(requestId, { status: 'in_progress' }, { session: 'sess-agent', actor: 'agent' });

    const content = setClauseBody(active.content, 'AGENT-RELEASE-1',
      'Agents may simplify release-note wording between releases without changing recorded facts.');
    const result = await publishAgentSpecChange(requestId, {
      content,
      lane: 'agent-delegated',
      evidence: 'Within the AGENT-RELEASE-1 wording grant.',
    }, {
      ctx: { session: 'sess-agent', actor: 'agent' },
      assessmentCall: assessment('conforms', ['AGENT-RELEASE-1']),
    });

    expect(result.revision).toMatchObject({
      sequence: active.sequence + 1,
      parentRevisionId: active.id,
      origin: 'agent-delegated',
      evidence: 'Within the AGENT-RELEASE-1 wording grant.',
      delegationClauses: ['AGENT-RELEASE-1'],
      requestId,
    });
    expect(result.revision.approvalId).toBeUndefined();
    expect(result.revision.authorityBasis).toContain('AGENT-RELEASE-1');
    for (const waiting of [first, second]) {
      expect((await getTask(waiting.id))?.metadata).toMatchObject({
        status: 'proposed',
        spec_check: { revision: result.revision.id, outcome: 'conforms' },
      });
    }
    expect((await getTask(requestId))?.metadata.status).toBe('complete');
    const queue = await nextTasks({ collection: project });
    // Revalidated intake now carries a conforming check and a complete
    // definition of ready, so the ready queue may accept it.
    expect(queue.ready.map(t => t.id)).toContain(first.id);
    expect(queue.ready.map(t => t.id)).toContain(second.id);
  });

  it('updates each waiting task gate after publication without changing its acceptance', async () => {
    const project = 'private-spec-change-recheck';
    const active = await installLanes(project);
    const conformingTask = await waitingTask(project, 'Release wording fits the grant', active, 'auto-amendable', ['AGENT-RELEASE-1']);
    const failingTask = await waitingTask(project, 'Still needs a broader change', active, 'auto-amendable', ['AGENT-RELEASE-1']);
    const requestId = conformingTask.metadata.spec_gate.target as string;
    expect(failingTask.metadata.spec_gate.target).toBe(requestId);
    const content = setClauseBody(active.content, 'AGENT-RELEASE-1',
      'Agents may update release-note wording between releases without changing recorded facts.');
    await publishAgentSpecChange(requestId, {
      content, lane: 'agent-delegated', evidence: 'Release wording change within the grant.',
    }, {
      assessmentCall: async (request) => {
        const prompt = String(request.messages?.find(message => message.role === 'user')?.content ?? '');
        const outcome = prompt.includes('Still needs a broader change') ? 'needs-spec-change' : 'conforms';
        return JSON.stringify({ outcome, clauses: ['AGENT-RELEASE-1'], rationale: 'Post-publication re-check.' });
      },
    });
    expect((await getTask(conformingTask.id))?.metadata).toMatchObject({
      status: 'proposed', spec_check: { outcome: 'conforms' },
    });
    expect((await getTask(failingTask.id))?.metadata).toMatchObject({
      status: 'proposed',
      spec_check: { outcome: 'needs-spec-change' },
      spec_gate: { kind: 'spec-change', next_actor: 'agent' },
    });
    expect((await getTask(failingTask.id))?.metadata.spec_gate.target).toBeUndefined();
    const queue = await nextTasks({ collection: project });
    expect(queue.ready.map(t => t.id)).toContain(conformingTask.id);
    expect(queue.ready.map(t => t.id)).not.toContain(failingTask.id);
    expect(queue.skipped.find(s => s.id === failingTask.id)?.reason).toMatch(/^spec change is required/);
  });

  it('revalidates a waiting task whose post-publication check is defect-fix without accepting it', async () => {
    const project = 'private-spec-change-recheck-defect-fix';
    const active = await installLanes(project);
    const fix = await waitingTask(project, 'Restore release wording behavior', active, 'auto-amendable', ['AGENT-RELEASE-1']);
    const requestId = fix.metadata.spec_gate.target as string;
    const content = setClauseBody(active.content, 'AGENT-RELEASE-1',
      'Agents may restore release-note wording to the recorded facts.');
    const result = await publishAgentSpecChange(requestId, {
      content, lane: 'agent-delegated', evidence: 'Restores AGENT-RELEASE-1 wording.',
    }, { assessmentCall: assessment('defect-fix', ['AGENT-RELEASE-1']) });
    expect(result.rechecked).toEqual([{ taskId: fix.id, admitted: true, outcome: 'defect-fix' }]);
    expect((await getTask(fix.id))?.metadata).toMatchObject({
      status: 'proposed',
      spec_check: { revision: result.revision.id, outcome: 'defect-fix' },
    });
    expect((await nextTasks({ collection: project })).ready.map(t => t.id)).toContain(fix.id);
  });

  it('publishes generated and editorial agent lanes with evidence and revalidates their waiting tasks', async () => {
    const cases = [
      { lane: 'generated' as const, clause: 'GENERATED-INVENTORY-1', title: 'Refresh generated inventory', outcome: 'needs-spec-change' as const },
      { lane: 'editorial' as const, clause: 'EDITORIAL-HELP-1', title: 'Tidy help text', outcome: 'needs-spec-change' as const },
    ];
    for (const entry of cases) {
      const project = `private-spec-change-${entry.lane}`;
      const active = await installLanes(project);
      const waiting = await waitingTask(project, entry.title, active, entry.outcome, [entry.clause]);
      const requestId = waiting.metadata.spec_gate.target as string;
      const content = setClauseBody(active.content, entry.clause, `Updated ${entry.lane} content with no normative change.`);
      const result = await publishAgentSpecChange(requestId, {
        content,
        lane: entry.lane,
        evidence: `${entry.lane} maintenance evidence`,
      }, { assessmentCall: assessment('conforms', [entry.clause]) });
      expect(result.revision).toMatchObject({
        origin: entry.lane,
        evidence: `${entry.lane} maintenance evidence`,
        requestId,
      });
      expect(result.revision.delegationClauses).toBeUndefined();
      expect(result.revision.authorityBasis).toContain(entry.lane);
      expect((await getTask(waiting.id))?.metadata).toMatchObject({
        status: 'proposed',
        spec_check: { revision: result.revision.id, outcome: 'conforms' },
      });
      expect((await getTask(requestId))?.metadata.status).toBe('complete');
    }
  });

  it('revalidates every open task on publication without changing its stage', async () => {
    const project = 'private-spec-revalidate-all';
    const active = await installLanes(project);
    const trigger = await waitingTask(project, 'Trigger the new revision', active, 'auto-amendable', ['AGENT-RELEASE-1']);
    const requestId = trigger.metadata.spec_gate.target as string;
    const oldCheck = check(active, 'conforms', ['AGENT-RELEASE-1']);
    const stages: Array<[string, string]> = [
      ['task-revalidate-proposed', 'proposed'],
      ['task-revalidate-pending', 'pending'],
      ['task-revalidate-progress', 'in_progress'],
      ['task-revalidate-verifying', 'verifying'],
      ['task-revalidate-blocked', 'blocked'],
    ];
    for (const [id, status] of stages) {
      await addDocument(project, id, `Open task in ${status}`, {
        type: 'task', status, priority: 'medium', tags: [], notes: '', ...dor,
        spec_check: oldCheck,
        ...(status === 'blocked' ? { blockedReason: 'paused for test' } : {}),
      });
    }
    await addDocument(project, 'task-revalidate-closed', 'Closed task with old check', {
      type: 'task', status: 'complete', resolution: 'cancelled', close_reason: 'test', priority: 'medium',
      tags: [], notes: '', ...dor, spec_check: oldCheck,
    });
    await addDocument(project, 'task-revalidate-program', 'Program parent with old check', {
      type: 'task', status: 'in_progress', program: true, priority: 'medium', tags: [], notes: '', ...dor,
      spec_check: oldCheck,
    });
    let calls = 0;
    const progress: Array<{ completed: number; total: number }> = [];
    const content = setClauseBody(active.content, 'AGENT-RELEASE-1',
      'Agents may update release-note wording within the recorded facts.');
    const result = await publishAgentSpecChange(requestId, {
      content, lane: 'agent-delegated', evidence: 'Revalidate all open tasks.',
    }, {
      assessmentCall: async (request) => {
        calls++;
        const prompt = String(request.messages?.find(message => message.role === 'user')?.content ?? '');
        const outcome = prompt.includes('Open task in pending') || prompt.includes('Open task in in_progress')
          ? 'needs-spec-change' : 'conforms';
        return JSON.stringify({
          outcome,
          clauses: ['AGENT-RELEASE-1'],
          ...(outcome === 'needs-spec-change' ? {
            revise: ['AGENT-RELEASE-1'],
            edits: [{ clause_id: 'AGENT-RELEASE-1', action: 'replace', content: 'Agents may update release-note wording.' }],
          } : {}),
          rationale: 'Checked after publication.',
        });
      },
      onRevalidationProgress: value => progress.push(value),
    });
    for (const [id, status] of stages) {
      const meta = (await getTask(id))!.metadata;
      expect(meta.status).toBe(status);
      expect(meta.spec_check).toMatchObject({ revision: result.revision.id });
      if (status === 'pending' || status === 'in_progress') {
        expect(meta.spec_check).toMatchObject({ outcome: 'needs-spec-change' });
        expect(meta.spec_gate).toMatchObject({ kind: 'spec-change', next_actor: 'agent' });
        expect(meta.spec_gate.target).toBeUndefined();
      } else {
        expect(meta.spec_check).toMatchObject({ outcome: 'conforms' });
        expect(meta.spec_gate).toBeUndefined();
      }
    }
    expect((await getTask('task-revalidate-closed'))?.metadata.spec_check).toEqual(oldCheck);
    expect((await getTask('task-revalidate-program'))?.metadata.spec_check).toEqual(oldCheck);
    expect(result.rechecked.map(entry => entry.taskId)).toEqual(expect.arrayContaining([...stages.map(([id]) => id), trigger.id]));
    expect(result.rechecked.map(entry => entry.taskId)).not.toContain('task-revalidate-closed');
    expect(result.rechecked.map(entry => entry.taskId)).not.toContain('task-revalidate-program');
    expect(calls).toBe(stages.length + 1);
    expect(progress[0]).toEqual({ completed: 0, total: stages.length + 1 });
    expect(progress[1]).toEqual({ completed: 1, total: stages.length + 1 });
    expect(progress[progress.length - 1]).toEqual({ completed: stages.length + 1, total: stages.length + 1 });
    const again = await revalidateOpenTasks(project, result.revision, {
      assessmentCall: async () => { throw new Error('a current check must not be assessed again'); },
    });
    expect(again).toEqual([]);
  });

  it('holds admission, claims and file gates while a batch revision is revalidating, then clears', async () => {
    const project = 'private-spec-revalidation-hold';
    const base = await install(project);
    const seeded = await publishHumanRevision(project, base,
      `${DEFAULT_PROJECT_SPEC.content}\n### DEMO-HOLD-1 — Project hold rule {authority=human-only}\nThe original hold rule.\n`);
    const waiting = await createTaskWithMetadata('Waiting for the hold change', {
      status: 'proposed', ...dor,
      spec_check: check(seeded, 'needs-spec-change', ['SCOPE-2'], ['DEMO-HOLD-1']),
    }, project);
    const requestId = waiting.metadata.spec_gate.target as string;
    const bystander = await createTaskWithMetadata('Bystander during revalidation', {
      status: 'pending', ...dor, spec_check: check(seeded),
    }, project);
    const proposed = await createTaskWithMetadata('Proposed work during revalidation', {
      status: 'proposed', ...dor, spec_check: check(seeded),
    }, project);
    const held = await createTaskWithMetadata('Already claimed before revalidation', {
      status: 'pending', ...dor, spec_check: check(seeded),
    }, project);
    await updateTask(held.id, { status: 'in_progress' }, { session: 'sess-already-claimed' });
    expect((await getTask(requestId))?.metadata.spec_change_batch).toBeTruthy();
    const content = setClauseBody(seeded.content, 'DEMO-HOLD-1', 'The revised hold rule.');

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>(resolve => { releaseSecond = resolve; });
    let assessmentCalls = 0;
    let holding: ReturnType<typeof publishHumanSpecChange> | undefined;
    let publicationError: unknown;
    try {
      holding = publishHumanSpecChange(requestId, {
        content, evidence: 'owner approved the hold rule', approvedBy: 'owner', channel: 'dsh-web',
      }, {
        assessmentCall: async () => {
          assessmentCalls += 1;
          if (assessmentCalls === 1) await firstGate;
          else if (assessmentCalls === 2) await secondGate;
          return JSON.stringify({ outcome: 'conforms', clauses: ['SCOPE-2'], rationale: 'Fits after publication.' });
        },
      });
      await waitFor(async () => {
        const hold = getSpecRevalidation(project);
        return hold?.state === 'revalidating' && hold.total > 0
          && (await getTask(requestId))?.metadata.spec_change_batch?.state === 'revalidating';
      });

      expect(getSpecRevalidation(project)).toMatchObject({
        state: 'revalidating', collection: project, batchId: requestId, completed: 0,
      });
      expect(getSpecRevalidation(project)?.total).toBeGreaterThan(1);
      expect((await getTask(requestId))?.metadata.spec_change_batch).toMatchObject({ state: 'revalidating' });

      // Let one real assessment finish and pause the next: the shared state
      // must report the live 1/N progress, not only the initial count.
      releaseFirst();
      await waitFor(() => {
        const hold = getSpecRevalidation(project);
        return hold?.completed === 1 && hold.total > 1;
      });
      expect(getSpecRevalidation(project)).toMatchObject({ state: 'revalidating', completed: 1 });
      expect(await claimBeforeWork({
        collection: 'private-spec-not-held', sessionId: 'sess-other-project', candidateIds: [],
      })).toMatchObject({ action: 'allow' });

      await expect(updateTask(bystander.id, { status: 'in_progress' }, { session: 'sess-hold' }))
        .rejects.toBeInstanceOf(SpecRevalidationHoldError);
      await expect(updateTask(bystander.id, { status: 'in_progress' }, { session: 'sess-hold' }))
        .rejects.toThrow(new RegExp(requestId));
      await expect(updateTask(held.id, { status: 'in_progress' }, { session: 'sess-already-claimed' }))
        .rejects.toThrow(new RegExp(requestId));
      await expect(updateTask(proposed.id, { status: 'ready' }))
        .rejects.toThrow(new RegExp(requestId));
      await expect(nextTasks({ collection: project, claim: true, session: 'sess-next' }))
        .rejects.toThrow(new RegExp(requestId));

      const heldClaim = await claimBeforeWork({
        collection: project, sessionId: 'sess-already-claimed', candidateIds: [],
      });
      expect(heldClaim).toMatchObject({
        action: 'deny',
        reason: expect.stringContaining(requestId),
      });
      expect(heldClaim).toMatchObject({
        action: 'deny',
        reason: expect.stringMatching(/waiting for spec revalidation/),
      });
      await expect(createTaskWithMetadata('Ready work created during revalidation', {
        status: 'pending', ...dor, spec_check: check(seeded),
      }, project, { allowDuplicate: true })).rejects.toBeInstanceOf(SpecRevalidationHoldError);
      const intake = await createTaskWithMetadata('Intake item created during revalidation', {
        status: 'proposed', ...dor, spec_check: check(seeded),
      }, project, { allowDuplicate: true });
      expect(intake.metadata.status).toBe('proposed');
      const trackerRequest = {
        revisionId: seeded.id, clauses: ['DEMO-HOLD-1'], target: `project:${project}`,
        proposedChange: 'Track a hold-scoped spec change.',
      };
      const tracker = await createTaskWithMetadata('Spec tracker created during revalidation', {
        status: 'pending', ...dor, spec_change_request: trackerRequest,
      }, project, { allowDuplicate: true });
      expect(tracker.metadata.status).toBe('pending');
      await expect(updateTask(tracker.id, { status: 'in_progress' }, { session: 'sess-tracker' }))
        .rejects.toBeInstanceOf(SpecRevalidationHoldError);
      await expect(createTaskWithMetadata('Spec tracker admitted in progress during revalidation', {
        status: 'in_progress', ...dor, spec_change_request: trackerRequest,
      }, project, { allowDuplicate: true })).rejects.toBeInstanceOf(SpecRevalidationHoldError);
    } finally {
      releaseFirst();
      releaseSecond();
      if (holding) {
        try { await holding; } catch (error) { publicationError = error; }
      }
    }
    if (publicationError) throw publicationError;

    expect(getSpecRevalidation(project)).toBeUndefined();
    const claimed = await updateTask(bystander.id, { status: 'in_progress' }, { session: 'sess-after-hold' });
    expect(claimed.metadata?.status).toBe('in_progress');
    expect(await claimBeforeWork({
      collection: project, sessionId: 'sess-after-hold', candidateIds: [bystander.id],
    })).toMatchObject({ action: 'allow', holding: bystander.id });
    // The batch and its waiting task were finalized by the completed revalidation.
    expect((await getTask(requestId))?.metadata.status).toBe('complete');
    expect((await getTask(requestId))?.metadata.spec_change_batch).toMatchObject({ state: 'published' });
    expect((await getTask(waiting.id))?.metadata.spec_check).toMatchObject({
      revision: (await getTask(requestId))?.metadata.spec_change_request?.publishedRevisionId,
    });
  });

  it('restores the batch state and clears the hold when finalization fails', async () => {
    const project = 'private-spec-revalidation-finalization-failure';
    const active = await installLanes(project);
    const batch = await addSpecChangeItem({
      project, clauses: ['AGENT-RELEASE-1'], goal: 'Publish a change whose finalization fails',
      details: 'Exercise the batch-state restoration path.', source: 'task:finalization-failure',
    });
    expect(batch.batch.state).toBe('collecting');
    await createTaskWithMetadata('Open task during failed finalization', {
      status: 'pending', ...dor,
      spec_check: { ...check(active, 'conforms', ['AGENT-RELEASE-1']), revision: 'spec-rev-old' },
    }, project);
    const content = setClauseBody(active.content, 'AGENT-RELEASE-1', 'Agents may update release-note wording.');
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const publication = publishAgentSpecChange(batch.batchId, {
      content, lane: 'agent-delegated', evidence: 'Exercise finalization failure.',
    }, {
      assessmentCall: async () => {
        await gate;
        return JSON.stringify({ outcome: 'conforms', clauses: ['AGENT-RELEASE-1'], rationale: 'Approved.' });
      },
    });
    try {
      await waitFor(async () => {
        const hold = getSpecRevalidation(project);
        return hold?.batchId === batch.batchId && hold.total > 0
          && (await getTask(batch.batchId))?.metadata.spec_change_batch?.state === 'revalidating';
      });
      // Break finalization while the sweep is paused. `program` keeps the
      // task spec-exempt so this update does not trigger a fresh assessment.
      await updateTask(batch.batchId, { spec_change_request: undefined, program: true }, {
        actor: 'agent', specChangeApprovalWrite: true,
      });
      release();
      await expect(publication).rejects.toThrow(/lost its spec-change request metadata/);
    } finally {
      release();
      await publication.catch(() => undefined);
    }
    expect((await getTask(batch.batchId))?.metadata.spec_change_batch).toMatchObject({ state: 'collecting' });
    expect(getSpecRevalidation(project)).toBeUndefined();
  });

  it('preserves an open human-decision gate when the new revision still conflicts', async () => {
    const project = 'private-spec-revalidate-human-gate';
    const active = await installLanes(project);
    const conflict = await createTaskWithMetadata('Conflicting task', {
      status: 'proposed', ...dor, spec_check: check(active, 'conflict', ['SCOPE-2']),
    }, project);
    const gate = conflict.metadata.spec_gate;
    expect(gate).toMatchObject({ kind: 'human-decision' });
    expect(gate.target).toBeTruthy();
    const trigger = await waitingTask(project, 'Trigger a revision beside a human gate', active, 'auto-amendable', ['AGENT-RELEASE-1']);
    const requestId = trigger.metadata.spec_gate.target as string;
    const content = setClauseBody(active.content, 'AGENT-RELEASE-1', 'Agents may update release-note wording.');
    const result = await publishAgentSpecChange(requestId, {
      content, lane: 'agent-delegated', evidence: 'Check the open human gate.',
    }, {
      assessmentCall: async (request) => {
        const prompt = String(request.messages?.find(message => message.role === 'user')?.content ?? '');
        return JSON.stringify({
          outcome: prompt.includes('Conflicting task') ? 'conflict' : 'conforms',
          clauses: ['SCOPE-2'],
          rationale: 'Checked against the new revision.',
        });
      },
    });
    const after = await getTask(conflict.id);
    expect(after?.metadata.status).toBe('proposed');
    expect(after?.metadata.spec_check).toMatchObject({ revision: result.revision.id, outcome: 'conflict' });
    expect(after?.metadata.spec_gate).toMatchObject({ kind: 'human-decision', target: gate.target });
    expect(after?.metadata.waits_on).toContain(gate.target);
  });

  it('clears an open human-decision gate and its wait when the new revision admits the task', async () => {
    const project = 'private-spec-revalidate-human-clear';
    const active = await installLanes(project);
    const conflict = await createTaskWithMetadata('A conflict the new revision resolves', {
      status: 'proposed', ...dor, spec_check: check(active, 'conflict', ['SCOPE-2']),
    }, project);
    const gate = conflict.metadata.spec_gate;
    expect(gate).toMatchObject({ kind: 'human-decision' });
    expect(gate.target).toBeTruthy();
    const trigger = await waitingTask(project, 'Trigger a revision that resolves a conflict', active, 'auto-amendable', ['AGENT-RELEASE-1']);
    const requestId = trigger.metadata.spec_gate.target as string;
    const content = setClauseBody(active.content, 'AGENT-RELEASE-1', 'Agents may update release-note wording.');
    const result = await publishAgentSpecChange(requestId, {
      content, lane: 'agent-delegated', evidence: 'Resolve a task that was waiting on a person.',
    }, {
      assessmentCall: async () => JSON.stringify({
        outcome: 'conforms', clauses: ['AGENT-RELEASE-1'], rationale: 'The new revision resolves the conflict.',
      }),
    });
    const after = (await getTask(conflict.id))!.metadata;
    expect(after.status).toBe('proposed');
    expect(after.spec_check).toMatchObject({ revision: result.revision.id, outcome: 'conforms' });
    expect(after.spec_gate).toBeUndefined();
    expect(after.waits_on ?? []).not.toContain(gate.target);
    expect(after.depends_on ?? []).not.toContain(gate.target);
    const waiting = await waitingOn({ collection: project });
    const decision = waiting.decisions.find(entry => entry.id === gate.target);
    expect(decision?.waiting_tasks ?? []).not.toContain(conflict.id);
  });

  it('keeps an open spec-change gate target that is not the request being resolved', async () => {
    const project = 'private-spec-revalidate-spec-gate';
    const active = await installLanes(project);
    const trigger = await waitingTask(project, 'Trigger a revision while another spec request is open', active, 'auto-amendable', ['AGENT-RELEASE-1']);
    const requestId = trigger.metadata.spec_gate.target as string;
    const otherRequest = 'legacy-other-spec-request';
    await addDocument(project, otherRequest, 'Another open spec request', {
      type: 'task', status: 'pending', priority: 'medium', tags: [], notes: '', ...dor,
      spec_change_request: { revisionId: active.id, clauses: ['AGENT-RELEASE-1'] },
    });
    await addDocument(project, 'task-revalidate-other-gate', 'Task waiting on another open spec change', {
      type: 'task', status: 'proposed', priority: 'medium', tags: [], notes: '', ...dor,
      spec_check: check(active, 'needs-spec-change', ['AGENT-RELEASE-1']),
      spec_gate: { kind: 'spec-change', reason: 'Waiting on another open request.', next_actor: 'agent', target: otherRequest },
      depends_on: [otherRequest],
    });
    const content = setClauseBody(active.content, 'AGENT-RELEASE-1', 'Agents may update release-note wording.');
    const result = await publishAgentSpecChange(requestId, {
      content, lane: 'agent-delegated', evidence: 'Revalidate while another request is open.',
    }, {
      assessmentCall: async (request) => {
        const prompt = String(request.messages?.find(message => message.role === 'user')?.content ?? '');
        const outcome = prompt.includes('Task waiting on another open spec change') ? 'needs-spec-change' : 'conforms';
        return JSON.stringify({
          outcome,
          clauses: ['AGENT-RELEASE-1'],
          ...(outcome === 'needs-spec-change' ? {
            revise: ['AGENT-RELEASE-1'],
            edits: [{ clause_id: 'AGENT-RELEASE-1', action: 'replace', content: 'Agents may update release-note wording, and must record the wording change.' }],
          } : {}),
          rationale: 'Checked against the new revision.',
        });
      },
    });
    const after = (await getTask('task-revalidate-other-gate'))!.metadata;
    expect(after.status).toBe('proposed');
    expect(after.spec_check).toMatchObject({ revision: result.revision.id, outcome: 'needs-spec-change' });
    expect(after.spec_gate).toMatchObject({ kind: 'spec-change', target: otherRequest });
    expect(after.depends_on).toContain(otherRequest);
  });

  it('retries an unavailable post-publication assessment without changing stage or acceptance', async () => {
    const project = 'private-spec-revalidate-retry';
    const active = await installLanes(project);
    const trigger = await waitingTask(project, 'Trigger a revision for retry', active, 'auto-amendable', ['AGENT-RELEASE-1']);
    const requestId = trigger.metadata.spec_gate.target as string;
    const pending = await createTaskWithMetadata('Pending task whose check is unavailable', {
      status: 'pending', ...dor, spec_check: check(active, 'conforms', ['AGENT-RELEASE-1']),
    }, project);
    let unavailable = true;
    const assessmentCall: SpecAssessmentCall = async (request) => {
      const prompt = String(request.messages?.find(message => message.role === 'user')?.content ?? '');
      if (unavailable && prompt.includes('Pending task whose check is unavailable')) throw new Error('assessor down');
      return JSON.stringify({ outcome: 'conforms', clauses: ['AGENT-RELEASE-1'], rationale: 'Now available.' });
    };
    const content = setClauseBody(active.content, 'AGENT-RELEASE-1', 'Agents may update release-note wording.');
    const result = await publishAgentSpecChange(requestId, {
      content, lane: 'agent-delegated', evidence: 'Retry a failed assessment.',
    }, { assessmentCall });
    expect(getSpecRevalidation(project)).toBeUndefined();
    expect((await getTask(requestId))?.metadata.spec_change_batch).toMatchObject({ state: 'published' });
    const failed = await getTask(pending.id);
    expect(failed?.metadata.status).toBe('pending');
    expect(failed?.metadata.spec_check).toBeUndefined();
    expect(failed?.metadata.spec_gate).toMatchObject({ kind: 'spec-check', next_actor: 'agent' });
    unavailable = false;
    const retried = await revalidateOpenTasks(project, result.revision, { assessmentCall });
    expect(retried.map(entry => entry.taskId)).toContain(pending.id);
    expect((await getTask(pending.id))?.metadata).toMatchObject({
      status: 'pending',
      spec_check: { revision: result.revision.id, outcome: 'conforms' },
    });
    expect((await getTask(pending.id))?.metadata.spec_gate).toBeUndefined();
  });

  it('does not re-assess already current tasks when a resolved publication is replayed', async () => {
    const project = 'private-spec-revalidate-replay';
    const active = await installLanes(project);
    const trigger = await waitingTask(project, 'Trigger a revision before a publish replay', active, 'auto-amendable', ['AGENT-RELEASE-1']);
    const requestId = trigger.metadata.spec_gate.target as string;
    const pending = await createTaskWithMetadata('Pending task in a publish replay', {
      status: 'pending', ...dor, spec_check: check(active, 'conforms', ['AGENT-RELEASE-1']),
    }, project);
    const content = setClauseBody(active.content, 'AGENT-RELEASE-1', 'Agents may update release-note wording.');
    const published = await publishProjectSpecRevision({
      project, parentRevisionId: active.id, content, origin: 'agent-delegated',
      authorityBasis: 'agent-delegated clause(s): AGENT-RELEASE-1', evidence: 'Replay evidence.', requestId,
    });
    let calls = 0;
    const assessmentCall: SpecAssessmentCall = async () => {
      calls++;
      return JSON.stringify({ outcome: 'conforms', clauses: ['AGENT-RELEASE-1'], rationale: 'Already current.' });
    };
    const first = await revalidateOpenTasks(project, published, { assessmentCall, resolvedRequestId: requestId });
    expect(first.map(entry => entry.taskId)).toEqual(expect.arrayContaining([trigger.id, pending.id]));
    expect(calls).toBe(2);
    const replay = await publishAgentSpecChange(requestId, {
      content, lane: 'agent-delegated', evidence: 'Replay evidence.',
    }, {
      assessmentCall: async () => { throw new Error('already-current checks must not be assessed again'); },
    });
    expect(replay.requestCompleted).toBe(true);
    expect(calls).toBe(2);
    expect((await getTask(requestId))?.metadata.status).toBe('complete');
    expect((await getTask(pending.id))?.metadata).toMatchObject({
      status: 'pending', spec_check: { revision: published.id, outcome: 'conforms' },
    });
  });

  it('refuses agent changes to protected clauses even when they are marked agent-delegated', async () => {
    const project = 'private-spec-change-protected';
    const base = await install(project);
    const active = await publishHumanRevision(project, base, `${DEFAULT_PROJECT_SPEC.content}\n${PROTECTED_CLAUSES}\n`);
    for (const clause of ['PURPOSE-LOCAL-2', 'SCOPE-LOCAL-3', 'NONGOAL-LOCAL-1', 'PERMISSION-LOCAL-1', 'DELEGATION-LOCAL-2', 'CHANGE-LOCAL-3', 'AUTHORITY-LOCAL-2']) {
      const request = await createSpecChangeRequest({ project, clauses: [clause], reason: 'Attempt a protected clause change.' });
      const content = setClauseBody(active.content, clause, `Agent attempted to change ${clause}.`);
      await expect(publishAgentSpecChange(request.requestId, {
        content, lane: 'agent-delegated', evidence: 'Trying to edit a protected clause.',
      })).rejects.toMatchObject({ code: 'spec_change_denied', reason: 'protected-clause', clauseIds: [clause] });
    }

    const humanOnly = await install('private-spec-change-human-only');
    const humanOnlyActive = await publishHumanRevision('private-spec-change-human-only', humanOnly,
      `${DEFAULT_PROJECT_SPEC.content}\n### SAFETY-LOCAL-1 — Local safety rule {authority=human-only}\nOriginal human-only wording.\n`);
    const humanOnlyRequest = await createSpecChangeRequest({ project: 'private-spec-change-human-only', clauses: ['SAFETY-LOCAL-1'], reason: 'Attempt a protected safety change.' });
    const humanOnlyContent = setClauseBody(humanOnlyActive.content, 'SAFETY-LOCAL-1', 'Agent attempted a protected safety change.');
    await expect(publishAgentSpecChange(humanOnlyRequest.requestId, {
      content: humanOnlyContent, lane: 'generated', evidence: 'No human approval.',
    })).rejects.toMatchObject({ code: 'spec_change_denied', reason: 'not-delegated' });
  });

  it('refuses agent authority changes, additions and removals without a human approval', async () => {
    const project = 'private-spec-change-structure';
    const active = await installLanes(project);
    const request = await createSpecChangeRequest({ project, clauses: ['AGENT-RELEASE-1'], reason: 'Change the agent release rule.' });
    const changed = setClauseBody(active.content, 'AGENT-RELEASE-1', 'The agent rewrote the title.');
    const authority = changeAuthority(active.content, 'AGENT-RELEASE-1', 'human-only');
    expect(authority).not.toBe(active.content);
    await expect(publishAgentSpecChange(request.requestId, {
      content: authority, lane: 'agent-delegated', evidence: 'Changing authority.',
    })).rejects.toMatchObject({ code: 'spec_change_denied', reason: 'authority-change' });

    const added = `${active.content}\n### DEMO-NEW-1 — Self-grant {authority=agent-delegated}\nAgent granted itself more work.\n`;
    await expect(publishAgentSpecChange(request.requestId, {
      content: added, lane: 'agent-delegated', evidence: 'Adding a clause.',
    })).rejects.toMatchObject({ code: 'spec_change_denied', reason: 'structural-change' });

    const removed = active.content.replace(/### GENERATED-INVENTORY-1[\s\S]*?(?=\n#{2,6}\s|$)/, '');
    await expect(publishAgentSpecChange(request.requestId, {
      content: removed, lane: 'generated', evidence: 'Removing a clause.',
    })).rejects.toMatchObject({ code: 'spec_change_denied', reason: 'structural-change' });
    expect(changed).not.toBe(active.content);
  });

  it('refuses unauthorized origins and protected clause edits at the store boundary too', async () => {
    const project = 'private-spec-change-store-gate';
    const active = await installLanes(project);
    const content = setClauseBody(active.content, 'SCOPE-1', 'An agent tries to rewrite the scope.');
    await expect(publishProjectSpecRevision({
      project,
      parentRevisionId: active.id,
      content,
      origin: 'agent-routine',
      authorityBasis: 'routine attempt',
      evidence: 'routine evidence',
    })).rejects.toMatchObject({ code: 'project_spec_authorization', reason: 'unknown-lane' });
    await expect(publishProjectSpecRevision({
      project,
      parentRevisionId: active.id,
      content,
      origin: 'editorial',
      authorityBasis: 'editorial attempt',
      evidence: 'editorial evidence',
    })).rejects.toMatchObject({ code: 'project_spec_authorization', reason: 'protected-clause' });

    const releaseContent = setClauseBody(active.content, 'AGENT-RELEASE-1', 'Agents may update release note wording within the recorded facts.');
    await expect(publishProjectSpecRevision({
      project, parentRevisionId: active.id, content: releaseContent,
      origin: 'agent-delegated', authorityBasis: 'agent-delegated clause', evidence: 'within the delegation',
    })).rejects.toMatchObject({ code: 'project_spec_authorization', reason: 'request-required' });
    await expect(publishProjectSpecRevision({
      project, parentRevisionId: active.id, content: releaseContent, requestId: 'no-such-request',
      origin: 'agent-delegated', authorityBasis: 'agent-delegated clause', evidence: 'within the delegation',
    })).rejects.toMatchObject({ code: 'project_spec_authorization', reason: 'request-missing' });
    const generatedOnly = await createSpecChangeRequest({ project, clauses: ['GENERATED-INVENTORY-1'], reason: 'Change the generated inventory rule.' });
    await expect(publishProjectSpecRevision({
      project, parentRevisionId: active.id, content: releaseContent, requestId: generatedOnly.requestId,
      origin: 'agent-delegated', authorityBasis: 'agent-delegated clause', evidence: 'within the delegation',
    })).rejects.toMatchObject({ code: 'project_spec_authorization', reason: 'request-scope' });
    const releaseRequest = await createSpecChangeRequest({ project, clauses: ['AGENT-RELEASE-1'], reason: 'Change the agent release rule.' });
    expect((await publishProjectSpecRevision({
      project,
      parentRevisionId: active.id,
      content: releaseContent,
      requestId: releaseRequest.requestId,
      origin: 'agent-delegated',
      authorityBasis: 'agent-delegated clause AGENT-RELEASE-1',
      evidence: 'within the delegation',
    })).delegationClauses).toEqual(['AGENT-RELEASE-1']);
  });

  it('refuses self-approval, unapproved human revisions and approvals used for different content', async () => {
    const project = 'private-spec-change-self-approval';
    const base = await install(project);
    const contentA = `${DEFAULT_PROJECT_SPEC.content}\n### DEMO-PROJECT-1 — Approved content {authority=human-only}\nHuman approved this.\n`;
    const contentB = `${DEFAULT_PROJECT_SPEC.content}\n### DEMO-PROJECT-1 — Different content {authority=human-only}\nThis was not approved.\n`;
    await expect(publishProjectSpecRevision({
      project, parentRevisionId: base.id, content: contentA, origin: 'human-approved',
      authorityBasis: 'agent says approved', evidence: 'agent says approved',
    })).rejects.toMatchObject({ code: 'project_spec_authorization', reason: 'approval-required' });

    await addDocument(project, 'fake-approval', 'approved', { type: 'memory', project });
    await expect(publishProjectSpecRevision({
      project, parentRevisionId: base.id, content: contentA, origin: 'human-approved',
      authorityBasis: 'agent says approved', evidence: 'agent says approved', approvalId: 'fake-approval',
    })).rejects.toBeInstanceOf(ProjectSpecAuthorizationError);

    const approval = await recordHumanSpecApproval({
      project, content: contentA, parentRevisionId: base.id,
      evidence: humanEvidence, approvedBy: 'owner', channel: 'test-human',
    });
    await expect(publishProjectSpecRevision({
      project, parentRevisionId: base.id, content: contentB, origin: 'human-approved',
      authorityBasis: 'owner approval', evidence: humanEvidence, approvalId: approval.id,
    })).rejects.toMatchObject({ code: 'project_spec_authorization', reason: 'approval-content-mismatch' });

    const requestScopedApproval = await recordHumanSpecApproval({
      project, content: contentA, parentRevisionId: base.id, requestId: 'request-A',
      evidence: humanEvidence, approvedBy: 'owner', channel: 'test-human',
    });
    await expect(publishProjectSpecRevision({
      project, parentRevisionId: base.id, content: contentA, requestId: 'request-B', origin: 'human-approved',
      authorityBasis: 'owner approval', evidence: humanEvidence, approvalId: requestScopedApproval.id,
    })).rejects.toMatchObject({ code: 'project_spec_authorization', reason: 'approval-request-mismatch' });

    await expect(publishAgentSpecChange('no-such-request', {
      content: contentA, lane: 'human-approved' as any, evidence: 'agent tries to approve itself',
    })).rejects.toMatchObject({ code: 'spec_change_denied', reason: 'unknown-lane' });
  });

  it('rejects an existing approval document whose fields do not match the approval request', async () => {
    const project = 'private-spec-change-approval-tamper';
    const base = await install(project);
    const content = `${DEFAULT_PROJECT_SPEC.content}\n### DEMO-PROJECT-1 — Approved content {authority=human-only}\nHuman approved this.\n`;
    const approval = await recordHumanSpecApproval({
      project, content, parentRevisionId: base.id,
      evidence: humanEvidence, approvedBy: 'owner', channel: 'test-human',
    });
    const [doc] = await getDocumentsByIds(project, [approval.id]);
    await addDocument(project, approval.id, doc.content, { ...doc.metadata, content_hash: '0'.repeat(64) });
    await expect(recordHumanSpecApproval({
      project, content, parentRevisionId: base.id,
      evidence: humanEvidence, approvedBy: 'owner', channel: 'test-human',
    })).rejects.toMatchObject({ code: 'project_spec_approval_conflict' });
    expect(await getProjectSpecRevision(project, base.id)).toMatchObject({ sequence: 1 });
  });

  it('cannot complete a spec-change request before its revision is published', async () => {
    const project = 'private-spec-change-guard';
    const active = await installLanes(project);
    const waiting = await waitingTask(project, 'Work that needs a spec change', active, 'auto-amendable', ['AGENT-RELEASE-1']);
    const requestId = waiting.metadata.spec_gate.target as string;
    await expect(completeTask(requestId, undefined, { actor: 'agent' }, {}, { evidence: 'pretend this is done' }))
      .rejects.toMatchObject({ code: 'task_spec_change' });
    await expect(updateTask(requestId, { status: 'complete' }, { actor: 'supervisor' }))
      .rejects.toMatchObject({ code: 'task_spec_change' });
    expect((await getTask(requestId))?.metadata.status).toBe('pending');
    expect((await nextTasks({ collection: project })).ready.map(t => t.id)).not.toContain(waiting.id);
  });

  it('supports creating, linking, claiming and reusing a request through the public API', async () => {
    const project = 'private-spec-change-link';
    const active = await installLanes(project);
    const first = await createTaskWithMetadata('First waiting task', { ...dor }, project, {
      specAssessmentCall: async () => { throw new Error('no model'); },
    });
    const second = await createTaskWithMetadata('Second waiting task', { ...dor }, project, {
      specAssessmentCall: async () => { throw new Error('no model'); },
    });
    expect(first.metadata.status).toBe('proposed');
    expect(second.metadata.status).toBe('proposed');

    const created = await createSpecChangeRequest({
      project, clauses: ['AGENT-RELEASE-1'], waitingTaskIds: [first.id, second.id], title: 'Manual request',
      reason: 'Change the agent release rule for the waiting tasks.',
    });
    expect(created.requestId).toBeTruthy();
    expect(created.clauses).toEqual(['AGENT-RELEASE-1']);
    const request = await getTask(created.requestId);
    expect(request?.metadata).toMatchObject({
      status: 'pending',
      spec_change_request: { revisionId: active.id, clauses: ['AGENT-RELEASE-1'] },
    });
    for (const taskId of [first.id, second.id]) {
      expect((await getTask(taskId))?.metadata.depends_on).toContain(created.requestId);
    }
    expect(request?.metadata.blocks).toEqual(expect.arrayContaining([first.id, second.id]));

    const again = await createSpecChangeRequest({
      project, clauses: ['AGENT-RELEASE-1'], waitingTaskIds: [first.id], reason: 'Change the agent release rule for the waiting tasks.',
    });
    expect(again.requestId).toBe(created.requestId);
    const openRequests = (await getDocumentsByFilter(project, { type: 'task' }, 5000))
      .filter(doc => doc.metadata.spec_change_request?.revisionId === active.id)
      .filter(doc => !doc.metadata.closed_at && doc.metadata.status !== 'complete');
    expect(openRequests.filter(doc => doc.metadata.spec_change_request.clauses?.join(',') === 'AGENT-RELEASE-1')).toHaveLength(1);

    const claimed = await updateTask(created.requestId, { status: 'in_progress' }, { session: 'sess-manual', actor: 'agent' });
    expect(claimed.metadata.status).toBe('in_progress');

    const inFlight = await createTaskWithMetadata('In-flight work', {
      status: 'pending', ...dor, spec_check: check(active, 'conforms', ['AGENT-RELEASE-1']),
    }, project);
    await updateTask(inFlight.id, { status: 'in_progress' }, { session: 'sess-flight', actor: 'agent' });
    await expect(createSpecChangeRequest({
      project, clauses: ['AGENT-RELEASE-1'], waitingTaskIds: [inFlight.id], reason: 'Change the agent release rule for the waiting task.',
    })).rejects.toMatchObject({ code: 'spec_change' });
  });

  it('refuses a project-target request without change detail in the reason', async () => {
    const project = 'private-spec-change-requires-detail';
    await installLanes(project);
    await expect(createSpecChangeRequest({ project, clauses: ['AGENT-RELEASE-1'] }))
      .rejects.toThrow(/needs a reason/);
    await expect(createSpecChangeRequest({
      project, clauses: ['AGENT-RELEASE-1'], reason: 'Requested spec change',
    })).rejects.toThrow(/needs a reason/);
    const created = await createSpecChangeRequest({
      project, clauses: ['AGENT-RELEASE-1'], reason: 'Make the release rule explicit.',
    });
    const batch = (await getTask(created.batchId))?.metadata.spec_change_batch;
    expect(batch.items[0]).toMatchObject({ goal: 'Spec change request', details: 'Make the release rule explicit.' });
  });

  it('requires change detail for a baseline request too', async () => {
    const project = 'project-yapa';
    await install(project);
    await expect(createSpecChangeRequest({ project, clauses: ['SCOPE-2'] }))
      .rejects.toThrow(/needs a reason/);
    const created = await createSpecChangeRequest({
      project, clauses: ['SCOPE-2'], reason: 'Make the baseline scope rule explicit.',
    });
    const request = await getTask(created.requestId);
    expect(String(request?.metadata.spec_change_request.proposedChange)).toContain('Make the baseline scope rule explicit.');
    await withdrawSpecChangeRequest(created.requestId, 'test cleanup');
  });

  it('recovers a request whose revision was published but whose task was not finalized', async () => {
    const project = 'private-spec-change-recovery';
    const active = await installLanes(project);
    const waiting = await waitingTask(project, 'Recover a published request', active, 'auto-amendable', ['AGENT-RELEASE-1']);
    const requestId = waiting.metadata.spec_gate.target as string;
    const content = setClauseBody(active.content, 'AGENT-RELEASE-1',
      'Agents may simplify release-note wording between releases without changing recorded facts.');
    // Simulate a crash after the revision became active and before the request task was finalized.
    const published = await publishProjectSpecRevision({
      project,
      parentRevisionId: active.id,
      content,
      origin: 'agent-delegated',
      authorityBasis: 'agent-delegated clause(s): AGENT-RELEASE-1',
      evidence: 'Recovery evidence.',
      requestId,
    });
    expect((await getTask(requestId))?.metadata).toMatchObject({ status: 'pending' });
    expect((await getTask(requestId))?.metadata.spec_change_request.publishedRevisionId).toBeUndefined();

    const recovered = await publishAgentSpecChange(requestId, {
      content, lane: 'agent-delegated', evidence: 'Recovery evidence.',
    }, { assessmentCall: assessment('conforms', ['AGENT-RELEASE-1']) });
    expect(recovered.revision.id).toBe(published.id);
    expect((await getTask(requestId))?.metadata).toMatchObject({
      status: 'complete',
      spec_change_request: { publishedRevisionId: published.id },
    });
    expect((await getTask(waiting.id))?.metadata).toMatchObject({
      status: 'proposed',
      spec_check: { revision: published.id, outcome: 'conforms' },
    });
  });

  it('keeps one open batch for different needs and does not finalize it with a different published revision', async () => {
    const project = 'private-spec-change-cross-request';
    const active = await installLanes(project);
    const first = await createSpecChangeRequest({ project, clauses: ['AGENT-RELEASE-1'], reason: 'Change the agent release rule.' });
    const second = await createSpecChangeRequest({ project, clauses: ['GENERATED-INVENTORY-1'], reason: 'Change the generated inventory rule.' });
    // One open batch per project target: both needs are change items in it.
    expect(second.requestId).toBe(first.requestId);
    expect((await getTask(first.requestId))?.metadata.spec_change_batch.items).toHaveLength(2);
    const content = setClauseBody(active.content, 'AGENT-RELEASE-1', 'Agents may tighten release-note wording within the recorded facts.');
    await publishProjectSpecRevision({
      project, parentRevisionId: active.id, content, origin: 'agent-delegated',
      authorityBasis: 'agent-delegated clause(s): AGENT-RELEASE-1', evidence: 'First request published.', requestId: first.requestId,
    });
    const otherContent = setClauseBody(active.content, 'GENERATED-INVENTORY-1', 'Generated inventory is refreshed weekly.');
    await expect(publishAgentSpecChange(second.requestId, {
      content: otherContent, lane: 'editorial', evidence: 'Trying to finalize a different revision.',
    })).rejects.toMatchObject({ code: 'spec_change' });
    expect((await getTask(second.requestId))?.metadata.status).toBe('pending');
  });

  it('recovers a request that was marked published but not completed', async () => {
    const project = 'private-spec-change-recovery-partial';
    const active = await installLanes(project);
    const waiting = await waitingTask(project, 'Recover a partially finalized request', active, 'auto-amendable', ['AGENT-RELEASE-1']);
    const requestId = waiting.metadata.spec_gate.target as string;
    const content = setClauseBody(active.content, 'AGENT-RELEASE-1',
      'Agents may update release-note wording between releases without changing recorded facts.');
    const published = await publishProjectSpecRevision({
      project, parentRevisionId: active.id, content, origin: 'agent-delegated',
      authorityBasis: 'agent-delegated clause(s): AGENT-RELEASE-1', evidence: 'Recovery evidence.', requestId,
    });
    const request = await getTask(requestId);
    await updateTask(requestId, {
      spec_change_request: {
        ...request!.metadata.spec_change_request,
        publishedRevisionId: published.id,
        publishedAt: published.createdAt,
      },
    }, { actor: 'agent', specChangeApprovalWrite: true });
    expect((await getTask(requestId))?.metadata.status).toBe('pending');
    const recovered = await publishAgentSpecChange(requestId, {
      content, lane: 'agent-delegated', evidence: 'Recovery evidence.',
    }, { assessmentCall: assessment('conforms', ['AGENT-RELEASE-1']) });
    expect(recovered.revision.id).toBe(published.id);
    expect((await getTask(requestId))?.metadata.status).toBe('complete');
    expect((await getTask(waiting.id))?.metadata.status).toBe('proposed');
  });

  it('withdraws and rejects requests without publishing or unblocking their waiting tasks', async () => {
    for (const mode of ['withdraw', 'reject'] as const) {
      const project = `private-spec-change-${mode}`;
      const active = await installLanes(project);
      const waiting = await waitingTask(project, `${mode} waiting task`, active, 'auto-amendable', ['AGENT-RELEASE-1']);
      const requestId = waiting.metadata.spec_gate.target as string;
      const before = (await getProjectSpecRevisionsCount(project));
      if (mode === 'withdraw') await withdrawSpecChangeRequest(requestId, 'no longer needed', { actor: 'agent' });
      else await rejectSpecChangeRequest(requestId, 'not a useful change', { actor: 'user' });
      const request = await getTask(requestId);
      expect(request?.metadata).toMatchObject({ status: 'complete', resolution: 'cancelled' });
      expect(String(request?.metadata.close_reason)).toContain(mode === 'withdraw' ? 'withdrawn' : 'rejected');
      const closedBatch = request?.metadata.spec_change_batch;
      expect(closedBatch.items[0]).toMatchObject({
        disposition: mode === 'withdraw' ? 'withdrawn' : 'rejected',
        closedReason: mode === 'withdraw' ? 'no longer needed' : 'not a useful change',
      });
      expect(specChangeBatchClauses(closedBatch)).toEqual([]);
      expect(await getProjectSpecRevisionsCount(project)).toBe(before);
      const afterClose = await getTask(waiting.id);
      expect(afterClose?.metadata.status).toBe('proposed');
      expect(afterClose?.metadata.spec_gate).toMatchObject({
        kind: 'spec-change',
        next_actor: mode === 'withdraw' ? 'agent' : 'human',
      });
      expect(afterClose?.metadata.spec_gate.target).toBeUndefined();
      expect(String(afterClose?.metadata.spec_gate.reason)).toContain(mode === 'withdraw' ? 'withdrawn' : 'rejected');
      expect((await nextTasks({ collection: project })).ready.map(t => t.id)).not.toContain(waiting.id);
      await expect(publishAgentSpecChange(requestId, {
        content: setClauseBody(active.content, 'AGENT-RELEASE-1', 'Agents may rewrite release notes.'),
        lane: 'editorial', evidence: 'after rejection',
      })).rejects.toMatchObject({ code: 'spec_change' });
    }
  });

  it('publishes a person\'s direct edit as a new human-approved revision and refuses stale or empty saves', async () => {
    const project = 'private-spec-edit-human';
    const base = await install(project);
    const edited = `${base.content}\n\n### DEMO-EDIT-1 — Added in the editor {authority=human-only}\nA person added this clause by editing the spec.\n`;

    await expect(publishHumanSpecEdit({
      project, expectedRevision: base.id, content: base.content, approvedBy: 'owner', channel: 'dsh-web',
    })).rejects.toThrow(/same as the active revision/);

    const result = await publishHumanSpecEdit({
      project, expectedRevision: base.id, content: edited, approvedBy: 'owner', channel: 'dsh-web', note: 'tidy up',
    });
    expect(result.changes.addedClauseIds).toEqual(['DEMO-EDIT-1']);
    expect(result.revision.origin).toBe('human-approved');
    expect(result.revision.parentRevisionId).toBe(base.id);
    expect(result.revision.content).toBe(edited);
    expect(result.revision.evidence).toContain('Adds: DEMO-EDIT-1.');
    expect(result.revision.evidence).toContain('Note: tidy up');
    expect(result.requestCompleted).toBe(true);
    const approval = await getProjectSpecApproval(project, result.approvalId!);
    expect(approval).toMatchObject({ approvedBy: 'owner', channel: 'dsh-web' });
    const request = await getTask(result.requestId);
    expect(request?.metadata.status).toBe('complete');
    expect(request?.metadata.spec_change_request).toMatchObject({ revisionId: base.id, publishedRevisionId: result.revision.id });
    // The original revision is untouched: the edit is a new revision, not an overwrite.
    expect((await getProjectSpecRevision(project, base.id))?.content).toBe(base.content);

    await expect(publishHumanSpecEdit({
      project, expectedRevision: base.id, content: `${edited}\nMore.\n`, approvedBy: 'owner', channel: 'dsh-web',
    })).rejects.toMatchObject({ code: 'spec_revision_stale', activeRevisionId: result.revision.id });
    expect(await getProjectSpecRevisionsCount(project)).toBe(2);
  });

  it('records the target and builds request clauses from revise, not cited clauses', async () => {
    const project = 'private-spec-change-revise';
    const base = await install(project);
    const seeded = await publishHumanRevision(project, base,
      `${DEFAULT_PROJECT_SPEC.content}\n### DEMO-PROJECT-1 — Project wording {authority=human-only}\nOriginal wording.\n`);
    const waiting = await createTaskWithMetadata('Update project wording', {
      status: 'proposed', ...dor,
      spec_check: check(seeded, 'needs-spec-change', ['SCOPE-2'], ['DEMO-PROJECT-1']),
    }, project);
    const requestId = waiting.metadata.spec_gate.target as string;
    const request = await getTask(requestId);
    expect(request?.title).toBe(`Spec-change batch: ${project}'s own spec`);
    expect(String(waiting.metadata.spec_gate.reason)).toContain(`target: ${project}'s own spec`);
    expect(request?.metadata.spec_change_request).toMatchObject({
      revisionId: seeded.id,
      clauses: ['DEMO-PROJECT-1'],
      target: `project:${project}`,
    });
    expect(request?.metadata.spec_change_request.clauses).not.toContain('SCOPE-2');
    const created = await createSpecChangeRequest({
      project, clauses: ['DEMO-PROJECT-1'], target: `project:${project}`, reason: 'Clarify the project wording.',
    });
    expect(created).toMatchObject({ clauses: ['DEMO-PROJECT-1'], target: `project:${project}` });
  });

  it('records a baseline target when every revised clause is baseline-derived', async () => {
    const project = 'project-yapa';
    await install(project);
    const created = await createSpecChangeRequest({ project, clauses: ['SCOPE-2'], reason: 'Clarify the baseline scope rule.' });
    expect(created.target).toBe('baseline');
    expect(created.requestId).toBe(created.batchId);
    const request = await getTask(created.requestId);
    expect(request?.title).toBe('Spec-change batch: the default spec every new project copies');
    expect(request?.metadata.spec_change_request).toMatchObject({
      clauses: ['SCOPE-2'], target: 'baseline', revisionId: baselineSpecRevisionId(),
    });
    expect(request?.metadata.spec_change_batch).toMatchObject({
      target: 'baseline', revisionId: baselineSpecRevisionId(),
    });
    await withdrawSpecChangeRequest(created.requestId, 'test cleanup');
  });

  it('refuses a project-target request that would revise a baseline-derived clause', async () => {
    const project = 'private-spec-change-project-target-refusal';
    const base = await install(project);
    await publishHumanRevision(project, base,
      `${DEFAULT_PROJECT_SPEC.content}\n### DEMO-PROJECT-1 — Project wording {authority=human-only}\nOriginal wording.\n`);
    await expect(createSpecChangeRequest({
      project, clauses: ['SCOPE-2'], target: `project:${project}`, reason: 'Try to change a baseline clause.',
    })).rejects.toMatchObject({ code: 'spec_change' });
    await expect(createSpecChangeRequest({
      project, clauses: ['SCOPE-2'], target: `project:${project}`, reason: 'Try to change a baseline clause.',
    })).rejects.toThrow(/baseline/);
    await expect(createSpecChangeRequest({
      project, clauses: ['SCOPE-2', 'DEMO-PROJECT-1'], reason: 'Try to change a baseline and project clause.',
    })).rejects.toThrow(/baseline/);
  });

  it('refuses a project revision that changes or removes a baseline-derived clause', async () => {
    const project = 'private-spec-change-baseline-refusal';
    const base = await install(project);
    const changed = setClauseBody(base.content, 'SCOPE-1', 'A project revision tries to rewrite scope.');
    await expect(publishHumanRevision(project, base, changed)).rejects.toMatchObject({
      code: 'project_spec_authorization', reason: 'baseline-clause', clauseIds: ['SCOPE-1'],
    });
    await expect(publishHumanRevision(project, base, changed)).rejects.toThrow(/\{overrides=<BASELINE-ID>\}/);
    const removed = base.content.replace(/### SCOPE-1[\s\S]*?(?=\n#{2,6}\s|$)/, '');
    await expect(publishHumanRevision(project, base, removed)).rejects.toMatchObject({
      code: 'project_spec_authorization', reason: 'baseline-clause', clauseIds: ['SCOPE-1'],
    });
  });

  it('refuses a new unprefixed clause in a project revision and allows a prefixed one', async () => {
    const project = 'private-spec-change-prefix';
    const base = await install(project);
    const unprefixed = `${base.content}\n### NEW-1 — Unprefixed rule {authority=human-only}\nA new rule.\n`;
    await expect(publishHumanRevision(project, base, unprefixed)).rejects.toMatchObject({
      code: 'project_spec_authorization', reason: 'unprefixed-clause', clauseIds: ['NEW-1'],
    });
    await expect(publishHumanRevision(project, base, unprefixed)).rejects.toThrow(/prefix/);
    const prefixed = `${base.content}\n### DEMO-NEW-1 — Prefixed rule {authority=human-only}\nA new rule.\n`;
    const published = await publishHumanRevision(project, base, prefixed);
    expect(published.clauses.some(clause => clause.id === 'DEMO-NEW-1')).toBe(true);
  });

  it('lets an explicit override clause through the format and project revision checks', async () => {
    const project = 'private-spec-change-override';
    const base = await install(project);
    const content = `${base.content}\n### DEMO-SCOPE-1 — Local scope override {authority=human-only} {overrides=SCOPE-2}\nThis project keeps its data on this machine.\n`;
    const published = await publishHumanRevision(project, base, content);
    expect(published.clauses.find(clause => clause.id === 'DEMO-SCOPE-1')).toEqual({
      id: 'DEMO-SCOPE-1', title: 'Local scope override', authority: 'human-only', overrides: 'SCOPE-2',
    });
  });

  it('refuses an override marker that names no baseline clause or is not human-only', async () => {
    const project = 'private-spec-change-override-invalid';
    const base = await install(project);
    const unknown = `${base.content}\n### DEMO-SCOPE-1 — Local scope {authority=human-only} {overrides=NOPE-1}\nBody.\n`;
    await expect(publishHumanRevision(project, base, unknown)).rejects.toMatchObject({
      code: 'project_spec_authorization', reason: 'override-unknown-baseline', clauseIds: ['DEMO-SCOPE-1'],
    });
    const delegated = `${base.content}\n### DEMO-SCOPE-1 — Local scope {authority=agent-delegated} {overrides=SCOPE-2}\nBody.\n`;
    await expect(publishHumanRevision(project, base, delegated)).rejects.toMatchObject({
      code: 'project_spec_authorization', reason: 'override-not-human-only', clauseIds: ['DEMO-SCOPE-1'],
    });
    const twoBad = `${base.content}\n### DEMO-SCOPE-1 — Local scope {authority=human-only} {overrides=NOPE-1}\nBody.\n### DEMO-SCOPE-2 — Local scope two {authority=agent-delegated} {overrides=SCOPE-2}\nBody.\n`;
    expect(checkSpecOverrides(base.content, twoBad, ['SCOPE-2'], 'human-approved')).toEqual([
      { reason: 'override-unknown-baseline', clauseIds: ['DEMO-SCOPE-1'], overrideIds: ['NOPE-1'] },
      { reason: 'override-not-human-only', clauseIds: ['DEMO-SCOPE-2'], overrideIds: [] },
    ]);
  });

  it('allows only a human-approved revision to add or change an override clause', async () => {
    const project = 'private-spec-change-override-human-only';
    const base = await install(project);
    const content = `${base.content}\n### DEMO-SCOPE-1 — Local scope {authority=human-only} {overrides=SCOPE-2}\nLocal scope.\n`;
    const published = await publishHumanRevision(project, base, content);
    const changed = content.replace('Local scope.', 'Local scope, changed by an agent.');
    await expect(publishProjectSpecRevision({
      project,
      parentRevisionId: published.id,
      content: changed,
      origin: 'editorial',
      authorityBasis: 'agent edit',
      evidence: 'agent tries to change an override clause',
    })).rejects.toMatchObject({ code: 'project_spec_authorization' });
    const next = `${base.content}\n### DEMO-SCOPE-1 — Local scope {authority=human-only} {overrides=SCOPE-2}\nBody.\n`;
    expect(checkSpecOverrides(base.content, next, ['SCOPE-2'], 'editorial')).toContainEqual({
      reason: 'override-not-human-approved', clauseIds: ['DEMO-SCOPE-1'], overrideIds: [],
    });
    expect(checkSpecOverrides(base.content, next, ['SCOPE-2'], 'human-approved')).toEqual([]);
  });

  it('builds a baseline-upgrade offer with only differing clauses and override conflicts', async () => {
    const project = 'private-spec-upgrade-offer';
    const base = await install(project);
    const content = `${base.content}\n### DEMO-SCOPE-1 — Local scope override {authority=human-only} {overrides=SCOPE-2}\nLocal.\n### DEMO-SAFETY-1 — Local safety override {authority=human-only} {overrides=SAFETY-1}\nLocal safety.\n`;
    await publishHumanRevision(project, base, content);
    const newBaseline = DEFAULT_PROJECT_SPEC.content.replace(
      'The absence of a prohibition is not permission.',
      'Silence is never permission.',
    );
    const offer = await baselineUpgradeOfferFor(project, {
      version: DEFAULT_PROJECT_SPEC_VERSION + 1,
      content: newBaseline,
    });
    expect(offer).toMatchObject({
      project,
      fromVersion: DEFAULT_PROJECT_SPEC_VERSION,
      toVersion: DEFAULT_PROJECT_SPEC_VERSION + 1,
      clauses: ['SCOPE-2'],
    });
    expect(offer?.clauses).not.toContain('SAFETY-1');
    expect(offer?.conflicts).toEqual([{ clause: 'SCOPE-2', overrides: ['DEMO-SCOPE-1'] }]);
    expect(await baselineUpgradeOfferFor(project, { version: DEFAULT_PROJECT_SPEC_VERSION })).toBeNull();
    expect(await baselineUpgradeOfferFor(project, { version: DEFAULT_PROJECT_SPEC_VERSION - 1 })).toBeNull();
    expect(await baselineUpgradeOfferFor(project)).toBeNull();
  });

  it('flags added, changed and removed baseline clauses and unprefixed additions in content analysis', () => {
    const projectOnly = '### DEMO-PROJECT-1 — Project {authority=human-only}\nBody.\n';
    const withBaseline = `${projectOnly}\n### SCOPE-2 — Spec silence is not permission {authority=human-only}\nOriginal.\n`;
    const changedBaseline = withBaseline.replace('Original.', 'Changed.');
    expect(checkProjectRevisionContent(projectOnly, changedBaseline, ['SCOPE-2'])).toEqual([
      { reason: 'baseline-clause', clauseIds: ['SCOPE-2'] },
    ]);
    expect(checkProjectRevisionContent(withBaseline, projectOnly, ['SCOPE-2'])).toEqual([
      { reason: 'baseline-clause', clauseIds: ['SCOPE-2'] },
    ]);
    expect(checkProjectRevisionContent(withBaseline, changedBaseline, ['SCOPE-2'])).toEqual([
      { reason: 'baseline-clause', clauseIds: ['SCOPE-2'] },
    ]);
    const unprefixed = `${projectOnly}\n### NEW-1 — New rule {authority=human-only}\nBody.\n`;
    expect(checkProjectRevisionContent(projectOnly, unprefixed, ['SCOPE-2'])).toEqual([
      { reason: 'unprefixed-clause', clauseIds: ['NEW-1'] },
    ]);
  });

  it('routes a mixed baseline revise to a human decision and creates no project request', async () => {
    const project = 'private-spec-change-mixed';
    const base = await install(project);
    const seeded = await publishHumanRevision(project, base,
      `${DEFAULT_PROJECT_SPEC.content}\n### DEMO-PROJECT-1 — Project wording {authority=human-only}\nOriginal wording.\n`);
    const requestsBefore = (await getDocumentsByFilter(project, { type: 'task' }, 1000))
      .filter(doc => doc.metadata.spec_change_request).length;
    const task = await createTaskWithMetadata('Change both baseline and project wording', {
      status: 'proposed', ...dor,
      spec_check: check(seeded, 'needs-spec-change', ['SCOPE-2'], ['SCOPE-2', 'DEMO-PROJECT-1']),
    }, project);
    expect(task.metadata.status).toBe('proposed');
    expect(task.metadata.spec_gate).toMatchObject({
      kind: 'human-decision', next_actor: 'human', target: expect.any(String),
    });
    expect(task.metadata.waits_on).toContain(task.metadata.spec_gate.target);
    expect(String(task.metadata.spec_gate.reason)).toContain('baseline change to clause(s) SCOPE-2');
    expect(String(task.metadata.spec_gate.reason)).toContain('target: the default spec every new project copies');
    const [decision] = await getDocumentsByIds(project, [task.metadata.spec_gate.target as string]);
    expect(decision?.content).toContain('DEMO-PROJECT-1');
    expect(decision?.content).toContain('separate project spec-change request');
    const requestsAfter = (await getDocumentsByFilter(project, { type: 'task' }, 1000))
      .filter(doc => doc.metadata.spec_change_request).length;
    expect(requestsAfter).toBe(requestsBefore);
  });
});

async function getProjectSpecRevisionsCount(project: string): Promise<number> {
  return (await listProjectSpecRevisions(project)).length;
}
