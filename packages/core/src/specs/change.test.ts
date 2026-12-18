import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { addDocument, createLocalStore, getDocumentsByFilter, getDocumentsByIds, resetStore, setStore } from '../store/index.js';
import { DEFAULT_PROJECT_SPEC } from './baseline.js';
import {
  getProjectSpecApproval,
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
  rejectSpecChangeRequest, SpecChangeError, withdrawSpecChangeRequest,
} from './change.js';
import type { TaskSpecCheck, TaskSpecCheckOutcome } from './admission.js';
import { createTaskWithMetadata } from '../tasks/create.js';
import { completeTask, getTask, updateTask } from '../tasks/update.js';
import { nextTasks } from '../tasks/next.js';

let root: string;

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
): TaskSpecCheck {
  return {
    revision: revision.id,
    outcome,
    clauses,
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
### EDITORIAL-1 — Help text {authority=editorial}
Help text may be edited without changing behavior.
### GENERATED-1 — Generated inventory {authority=generated}
Generated inventory is refreshed from the source list.
`;

const PROTECTED_CLAUSES = `
### PURPOSE-2 — Purpose placeholder {authority=agent-delegated}
Purpose placeholder that must still be human-owned.
### SCOPE-3 — Future scope placeholder {authority=agent-delegated}
Scope placeholder that must still be human-owned.
### NONGOAL-1 — Non-goal placeholder {authority=agent-delegated}
Non-goal placeholder that must still be human-owned.
### PERMISSION-1 — Permission map placeholder {authority=agent-delegated}
Permission map placeholder that must still be human-owned.
### DELEGATION-2 — Delegation rule placeholder {authority=agent-delegated}
Delegation placeholder that must still be human-owned.
### CHANGE-3 — Approval framework placeholder {authority=agent-delegated}
Approval placeholder that must still be human-owned.
### AUTHORITY-2 — No self-approval placeholder {authority=agent-delegated}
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
  it('human lane publishes an approved revision, records the approval, re-admits the waiting task and invalidates old checks', async () => {
    const project = 'private-spec-change-human';
    const base = await install(project);
    const waiting = await waitingTask(project, 'Add a project-specific capability', base, 'needs-spec-change', ['SCOPE-2']);
    const requestId = waiting.metadata.spec_gate.target as string;
    expect(requestId).toBeTruthy();
    expect(requestId).toBe(waiting.metadata.spec_gate.target);

    const bystander = await createTaskWithMetadata('Bystander with old check', {
      status: 'pending', ...dor, spec_check: check(base),
    }, project);
    expect(bystander.metadata.status).toBe('pending');

    const content = setClauseBody(
      `${DEFAULT_PROJECT_SPEC.content}\n### PROJECT-1 — Project purpose {authority=human-only}\nThis project helps people understand local-first tools.\n`,
      'SCOPE-1', 'This project serves local-first tool users and records project scope in approved clauses.',
    );
    const claimed = await updateTask(requestId, { status: 'in_progress' }, { session: 'sess-agent-draft', actor: 'agent' });
    expect(claimed.metadata.status).toBe('in_progress');
    // The human approval surface must be able to complete a request an agent
    // had claimed while drafting its revision; it reclaims the same user's
    // gate claim rather than leaving the request dangling after publication.
    const result = await publishHumanSpecChange(requestId, {
      content,
      evidence: 'owner approved PROJECT-1 and the SCOPE-1 wording',
      approvedBy: 'owner',
      channel: 'dsh-web',
    }, { assessmentCall: assessment('conforms', ['PROJECT-1']) });

    expect(result.revision).toMatchObject({
      sequence: 2,
      parentRevisionId: base.id,
      origin: 'human-approved',
      evidence: 'owner approved PROJECT-1 and the SCOPE-1 wording',
      requestId,
      approvalId: expect.any(String),
    });
    expect(result.revision.authorityBasis).toContain('human approval');
    expect(result.revision.approvalId).toBeTruthy();
    const approval = await getProjectSpecApproval(project, result.revision.approvalId!);
    expect(approval).toMatchObject({
      project, requestId, parentRevisionId: base.id, contentHash: result.revision.contentHash,
      approvedBy: 'owner', channel: 'dsh-web', evidence: 'owner approved PROJECT-1 and the SCOPE-1 wording',
    });
    expect((await getDocumentsByFilter(project, { type: PROJECT_SPEC_APPROVAL_TYPE })).length).toBe(1);

    const request = await getTask(requestId);
    expect(request?.metadata).toMatchObject({
      status: 'complete',
      spec_change_request: { publishedRevisionId: result.revision.id },
    });
    expect(request?.metadata.evidence).toContain(result.revision.id);

    const admitted = await getTask(waiting.id);
    expect(admitted?.metadata).toMatchObject({
      status: 'pending',
      spec_check: { revision: result.revision.id, outcome: 'conforms' },
    });
    expect(admitted?.metadata.spec_gate).toBeUndefined();
    const queue = await nextTasks({ collection: project });
    expect(queue.ready.map(t => t.id)).toContain(waiting.id);
    expect(queue.ready.find(t => t.id === bystander.id)?.spec).toMatchObject({
      applicable: true,
      ready: false,
      check: { revision: base.id, outcome: 'conforms' },
      gate: { kind: 'spec-check', next_actor: 'agent' },
    });
  });

  it('reuses one request for several waiting tasks and re-admits them through a claimed request and a delegated revision', async () => {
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
        status: 'pending',
        spec_check: { revision: result.revision.id, outcome: 'conforms' },
      });
    }
    expect((await getTask(requestId))?.metadata.status).toBe('complete');
    const queue = await nextTasks({ collection: project });
    expect(queue.ready.map(t => t.id)).toEqual(expect.arrayContaining([first.id, second.id]));
  });

  it('re-admits only waiting tasks whose post-publication check conforms', async () => {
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
      status: 'pending', spec_check: { outcome: 'conforms' },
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
  });

  it('re-admits a waiting task whose post-publication check is defect-fix', async () => {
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
      status: 'pending',
      spec_check: { revision: result.revision.id, outcome: 'defect-fix' },
    });
    expect((await nextTasks({ collection: project })).ready.map(t => t.id)).toContain(fix.id);
  });

  it('publishes generated and editorial agent lanes with evidence and re-admits their waiting tasks', async () => {
    const cases = [
      { lane: 'generated' as const, clause: 'GENERATED-1', title: 'Refresh generated inventory', outcome: 'needs-spec-change' as const },
      { lane: 'editorial' as const, clause: 'EDITORIAL-1', title: 'Tidy help text', outcome: 'needs-spec-change' as const },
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
        status: 'pending',
        spec_check: { revision: result.revision.id, outcome: 'conforms' },
      });
      expect((await getTask(requestId))?.metadata.status).toBe('complete');
    }
  });

  it('refuses agent changes to protected clauses even when they are marked agent-delegated', async () => {
    const project = 'private-spec-change-protected';
    const base = await install(project);
    const active = await publishHumanRevision(project, base, `${DEFAULT_PROJECT_SPEC.content}\n${PROTECTED_CLAUSES}\n`);
    for (const clause of ['PURPOSE-2', 'SCOPE-3', 'NONGOAL-1', 'PERMISSION-1', 'DELEGATION-2', 'CHANGE-3', 'AUTHORITY-2']) {
      const request = await createSpecChangeRequest({ project, clauses: [clause] });
      const content = setClauseBody(active.content, clause, `Agent attempted to change ${clause}.`);
      await expect(publishAgentSpecChange(request.requestId, {
        content, lane: 'agent-delegated', evidence: 'Trying to edit a protected clause.',
      })).rejects.toMatchObject({ code: 'spec_change_denied', reason: 'protected-clause', clauseIds: [clause] });
    }

    const humanOnly = await install('private-spec-change-human-only');
    const humanOnlyRequest = await createSpecChangeRequest({ project: 'private-spec-change-human-only', clauses: ['SAFETY-1'] });
    const humanOnlyContent = setClauseBody(humanOnly.content, 'SAFETY-1', 'Agent attempted a protected safety change.');
    await expect(publishAgentSpecChange(humanOnlyRequest.requestId, {
      content: humanOnlyContent, lane: 'generated', evidence: 'No human approval.',
    })).rejects.toMatchObject({ code: 'spec_change_denied', reason: 'not-delegated' });
  });

  it('refuses agent authority changes, additions and removals without a human approval', async () => {
    const project = 'private-spec-change-structure';
    const active = await installLanes(project);
    const request = await createSpecChangeRequest({ project, clauses: ['AGENT-RELEASE-1'] });
    const changed = setClauseBody(active.content, 'AGENT-RELEASE-1', 'The agent rewrote the title.');
    const authority = changeAuthority(active.content, 'AGENT-RELEASE-1', 'human-only');
    expect(authority).not.toBe(active.content);
    await expect(publishAgentSpecChange(request.requestId, {
      content: authority, lane: 'agent-delegated', evidence: 'Changing authority.',
    })).rejects.toMatchObject({ code: 'spec_change_denied', reason: 'authority-change' });

    const added = `${active.content}\n### NEW-1 — Self-grant {authority=agent-delegated}\nAgent granted itself more work.\n`;
    await expect(publishAgentSpecChange(request.requestId, {
      content: added, lane: 'agent-delegated', evidence: 'Adding a clause.',
    })).rejects.toMatchObject({ code: 'spec_change_denied', reason: 'structural-change' });

    const removed = active.content.replace(/### GENERATED-1[\s\S]*?(?=\n#{2,6}\s|$)/, '');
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
    const generatedOnly = await createSpecChangeRequest({ project, clauses: ['GENERATED-1'] });
    await expect(publishProjectSpecRevision({
      project, parentRevisionId: active.id, content: releaseContent, requestId: generatedOnly.requestId,
      origin: 'agent-delegated', authorityBasis: 'agent-delegated clause', evidence: 'within the delegation',
    })).rejects.toMatchObject({ code: 'project_spec_authorization', reason: 'request-scope' });
    const releaseRequest = await createSpecChangeRequest({ project, clauses: ['AGENT-RELEASE-1'] });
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
    const contentA = `${DEFAULT_PROJECT_SPEC.content}\n### PROJECT-1 — Approved content {authority=human-only}\nHuman approved this.\n`;
    const contentB = `${DEFAULT_PROJECT_SPEC.content}\n### PROJECT-1 — Different content {authority=human-only}\nThis was not approved.\n`;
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
    const content = `${DEFAULT_PROJECT_SPEC.content}\n### PROJECT-1 — Approved content {authority=human-only}\nHuman approved this.\n`;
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
    const base = await install(project);
    const waiting = await waitingTask(project, 'Work that needs a spec change', base, 'needs-spec-change', ['SCOPE-2']);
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
      project, clauses: ['AGENT-RELEASE-1'], waitingTaskIds: [first.id],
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
      project, clauses: ['AGENT-RELEASE-1'], waitingTaskIds: [inFlight.id],
    })).rejects.toMatchObject({ code: 'spec_change' });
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
      status: 'pending',
      spec_check: { revision: published.id, outcome: 'conforms' },
    });
  });

  it('does not finalize one request with another request\'s published revision', async () => {
    const project = 'private-spec-change-cross-request';
    const active = await installLanes(project);
    const first = await createSpecChangeRequest({ project, clauses: ['AGENT-RELEASE-1'] });
    const second = await createSpecChangeRequest({ project, clauses: ['GENERATED-1'] });
    const content = setClauseBody(active.content, 'AGENT-RELEASE-1', 'Agents may tighten release-note wording within the recorded facts.');
    await publishProjectSpecRevision({
      project, parentRevisionId: active.id, content, origin: 'agent-delegated',
      authorityBasis: 'agent-delegated clause(s): AGENT-RELEASE-1', evidence: 'First request published.', requestId: first.requestId,
    });
    await expect(publishAgentSpecChange(second.requestId, {
      content, lane: 'agent-delegated', evidence: 'Trying to finalize another request.',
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
    }, { actor: 'agent' });
    expect((await getTask(requestId))?.metadata.status).toBe('pending');
    const recovered = await publishAgentSpecChange(requestId, {
      content, lane: 'agent-delegated', evidence: 'Recovery evidence.',
    }, { assessmentCall: assessment('conforms', ['AGENT-RELEASE-1']) });
    expect(recovered.revision.id).toBe(published.id);
    expect((await getTask(requestId))?.metadata.status).toBe('complete');
    expect((await getTask(waiting.id))?.metadata.status).toBe('pending');
  });

  it('withdraws and rejects requests without publishing or unblocking their waiting tasks', async () => {
    for (const mode of ['withdraw', 'reject'] as const) {
      const project = `private-spec-change-${mode}`;
      const base = await install(project);
      const waiting = await waitingTask(project, `${mode} waiting task`, base, 'needs-spec-change', ['SCOPE-2']);
      const requestId = waiting.metadata.spec_gate.target as string;
      const before = (await getProjectSpecRevisionsCount(project));
      if (mode === 'withdraw') await withdrawSpecChangeRequest(requestId, 'no longer needed', { actor: 'agent' });
      else await rejectSpecChangeRequest(requestId, 'not a useful change', { actor: 'user' });
      const request = await getTask(requestId);
      expect(request?.metadata).toMatchObject({ status: 'complete', resolution: 'cancelled' });
      expect(String(request?.metadata.close_reason)).toContain(mode === 'withdraw' ? 'withdrawn' : 'rejected');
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
        content: setClauseBody(base.content, 'SCOPE-1', 'This would be published.'),
        lane: 'editorial', evidence: 'after rejection',
      })).rejects.toMatchObject({ code: 'spec_change' });
    }
  });

  it('publishes a person\'s direct edit as a new human-approved revision and refuses stale or empty saves', async () => {
    const project = 'private-spec-edit-human';
    const base = await install(project);
    const edited = `${base.content}\n\n### EDIT-1 — Added in the editor {authority=human-only}\nA person added this clause by editing the spec.\n`;

    await expect(publishHumanSpecEdit({
      project, expectedRevision: base.id, content: base.content, approvedBy: 'owner', channel: 'dsh-web',
    })).rejects.toThrow(/same as the active revision/);

    const result = await publishHumanSpecEdit({
      project, expectedRevision: base.id, content: edited, approvedBy: 'owner', channel: 'dsh-web', note: 'tidy up',
    });
    expect(result.changes.addedClauseIds).toEqual(['EDIT-1']);
    expect(result.revision.origin).toBe('human-approved');
    expect(result.revision.parentRevisionId).toBe(base.id);
    expect(result.revision.content).toBe(edited);
    expect(result.revision.evidence).toContain('Adds: EDIT-1.');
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
});

async function getProjectSpecRevisionsCount(project: string): Promise<number> {
  return (await listProjectSpecRevisions(project)).length;
}
