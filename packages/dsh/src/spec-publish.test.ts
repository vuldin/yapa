import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  addDependency,
  addSpecChangeItem,
  baselineSpecRevisionId,
  createConfig,
  createLocalStore,
  createSpecChangeRequest,
  createTaskWithMetadata,
  getActiveProjectSpec,
  getProjectSpecApproval,
  getTask,
  installBaselineProjectSpec,
  publishHumanSpecEdit,
  removeDependency,
  resetConfig,
  resetStore,
  setConfig,
  setHostLLMCaller,
  setStore,
  updateTask,
  withdrawSpecChangeItem,
  type TaskSpecCheck,
} from '@yapa/core';
import { SPEC_DIFF_PATH, SPEC_PROPOSE_TOOL, SPEC_PROPOSALS_PATH, SPEC_PUBLISH_CHANNEL, SPEC_PUBLISH_TOOL, SPEC_REQUEST_TOOL, SPEC_WITHDRAW_TOOL, decideSpecProposal, materializeBatchSpecProposal, proposalsForQuery, proposalsForRequest, proposalsForSession, registerSpecPublish, type SpecProposalDecisions, type SpecProposals } from './spec-publish.js';
import { SPEC_APPROVAL_CHANNEL } from './spec-route.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-dsh-spec-publish-'));
  setConfig(createConfig({
    YAPA_SYNC_HEALTH_FILE: join(dir, 'sync-health.json'),
    YAPA_SCOPE_FILE: join(dir, 'scope.json'),
    YAPA_LEASE_STATE_DIR: join(dir, 'leases'),
    YAPA_LOCAL_COORD_DIR: join(dir, 'coord'),
    YAPA_LOCAL_STORE_PATH: join(dir, 'store'),
    YAPA_USERNAME: 'tester',
    YAPA_SYNC_ENABLED: 'false',
    YAPA_UPDATE_CHECK: 'false',
    YAPA_DEVICE_ID: 'test-device',
  }));
  setStore(createLocalStore(join(dir, 'store')));
});

afterEach(() => {
  setHostLLMCaller(undefined);
  resetStore();
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

const DOR = { value: 'Why this matters', acceptance: 'A check that proves it is done', size_hint: '<= 1 day' };

function check(revision: string, revise: string[] = ['SCOPE-2']): TaskSpecCheck {
  return {
    revision, outcome: 'needs-spec-change', clauses: ['SCOPE-2'], revise,
    rationale: 'Needs a project-specific rule first.', assessor: 'agent:test', assessed_at: 1_800_000_000,
  };
}

/** A harness stand-in: event listeners, the tool registry and a per-session approval policy. */
function harness(policy: 'ask' | 'never' = 'ask') {
  const listeners = new Map<string, (...args: any[]) => any>();
  const tools = new Map<string, any>();
  const routes: any[] = [];
  const ctx = {
    on: (name: string, fn: any) => { listeners.set(name, fn); return () => listeners.delete(name); },
    tools: { register: (def: any) => { tools.set(def.name, def); return () => tools.delete(def.name); } },
    approval: { overrideOf: () => policy },
    inject: (_deps: string[], callback: (child: any) => void) => {
      callback({ connection: { fetch: { register: (value: any) => { routes.push(value); return () => {}; } } } });
    },
  };
  const proposals: SpecProposals = new Map();
  const decisions: SpecProposalDecisions = new Map();
  registerSpecPublish(ctx as any, undefined, new Set(), proposals, decisions);
  const agent = { id: 'session-1', session: {} };
  return {
    tools,
    routes,
    proposals,
    decisions,
    propose: (args: unknown) => tools.get(SPEC_PROPOSE_TOOL).execute(args, { callId: 'propose', agent }),
    preExecute: (args: unknown, callId?: string) => listeners.get('tools/pre-execute')!(
      { name: SPEC_PUBLISH_TOOL, arguments: args, agent, ...(callId ? { callId } : {}) }, async () => ({ kind: 'allow' }),
    ),
    /** Simulate the person answering DSH's approval prompt. */
    answer: (callId: string, outcome: string, toolName = SPEC_PUBLISH_TOOL) => listeners.get('approval/request')!(
      { agent, toolName, callId }, async () => outcome,
    ),
    execute: (args: unknown, callId: string) => tools.get(SPEC_PUBLISH_TOOL).execute(args, { callId, agent }),
  };
}

async function openRequest(project = 'project-demo') {
  const installed = await installBaselineProjectSpec(project);
  const seeded = await publishHumanSpecEdit({
    project,
    expectedRevision: installed.revision.id,
    content: `${installed.revision.content}\n### DEMO-RELEASE-1 — Release wording {authority=human-only}\nRelease notes use the project's own terms.\n`,
    approvedBy: 'owner',
    channel: 'test-human',
  });
  const base = seeded.revision;
  const waiting = await createTaskWithMetadata('Add a project-specific behavior', {
    status: 'pending', ...DOR, spec_check: check(base.id, ['DEMO-RELEASE-1']),
  }, project);
  const requestId = waiting.metadata.spec_gate?.target as string;
  const content = base.content.replace(
    "Release notes use the project's own terms.",
    "Release notes use the project's own approved terms.",
  );
  return {
    project,
    installed: { ...installed, revision: base },
    requestId,
    content,
    args: { request_id: requestId, content, evidence: 'Owner decided the release wording rule.' },
  };
}

/** Propose, and return the publish args for that proposal. */
async function proposed(h: ReturnType<typeof harness>, args: unknown) {
  const p = await h.propose(args);
  return { proposal: p, publish: { proposal_id: p.proposal_id } };
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  if (!(await check())) throw new Error('timed out waiting for the expected state');
}

describe('spec publication through the harness approval prompt', () => {
  it('shows the before/after diff in the session when proposing, and changes nothing', async () => {
    const { args, project, installed, content } = await openRequest();
    const h = harness();
    const { proposal } = await proposed(h, args);
    expect(proposal.summary).toContain('Changes: DEMO-RELEASE-1 (Release wording)');
    expect(proposal.summary).toContain(`target: ${project}'s own spec`);
    expect(proposal.summary).toContain('Baseline-derived clauses: unchanged.');
    const def = h.tools.get(SPEC_PROPOSE_TOOL);
    const meta = def.output.presentationMeta(args, proposal);
    const view = def.presentResult(args, { content: [], isError: false, meta });
    expect(view).toMatchObject({ card: 'diff', diffs: [{ oldText: installed.revision.content, newText: content }] });
    expect(view.title).toContain(project);
    // The model-facing text is the summary, not the whole spec twice.
    expect(def.output.render(args, proposal)[0].text).toBe(proposal.summary);
    expect((await getActiveProjectSpec(project))?.id).toBe(installed.revision.id);
  });

  it('always asks, and the prompt only asks for approval of the proposal shown in the session', async () => {
    const { args, project } = await openRequest();
    const h = harness();
    const { proposal, publish } = await proposed(h, args);
    const decision = await h.preExecute(publish);
    expect(decision.kind).toBe('ask');
    const prompt = decision.displayReason.en as string;
    expect(prompt.split('\n')[0]).toBe(`YAPA spec approval — target: ${project}'s own spec`);
    expect(prompt).toContain(`Approve publishing ${proposal.proposal_id} for ${project} as tester?`);
    expect(prompt).toContain('Changes: DEMO-RELEASE-1 (Release wording)');
    expect(prompt).toContain('Baseline-derived clauses: unchanged.');
    expect(prompt).toContain('diff is shown above the message box in this session');
    expect(prompt).not.toContain("Release notes use the project's own terms");
    expect(prompt.split('\n')).toHaveLength(3);
  });

  it('refuses before proposing or asking when the request is invalid, unknown or the spec moved', async () => {
    const { args, installed } = await openRequest();
    const h = harness();
    await expect(h.propose({ ...args, request_id: 'missing-1' })).rejects.toThrow(/not found/);
    await expect(h.propose({ ...args, evidence: '' })).rejects.toThrow(/required/);
    await expect(h.propose({ ...args, expected_revision: `${installed.revision.id}-old` })).rejects.toThrow(/re-read the spec/);
    await expect(h.propose({ ...args, content: installed.revision.content })).rejects.toThrow(/same as the active revision/);
    expect(await h.preExecute({})).toMatchObject({ kind: 'deny', reason: expect.stringContaining(SPEC_PROPOSE_TOOL) });
    expect(await h.preExecute({ proposal_id: 'spec-proposal-nope' })).toMatchObject({ kind: 'deny', reason: expect.stringContaining('propose it again') });
  });

  it('refuses a proposal once the active revision moved after it was shown', async () => {
    const { args, project, installed } = await openRequest();
    const h = harness();
    const first = await proposed(h, args);
    // Move the active spec directly (a person's edit) after the proposal was shown.
    const { publishHumanSpecEdit } = await import('@yapa/core');
    await publishHumanSpecEdit({
      project,
      expectedRevision: installed.revision.id,
      content: `${installed.revision.content}\n### DEMO-RULE-2 — Another rule {authority=human-only}\nMore.\n`,
      approvedBy: 'owner',
      channel: 'test-human',
    });
    expect((await getActiveProjectSpec(project))?.id).not.toBe(installed.revision.id);
    expect(await h.preExecute(first.publish)).toMatchObject({ kind: 'deny', reason: expect.stringMatching(/no longer|re-read the spec|propose it again/) });
  });

  it('invalidates a pending proposal when a new need joins the batch, and refuses the stale proposal', async () => {
    const { args, project, requestId, content } = await openRequest();
    setHostLLMCaller(async () => JSON.stringify({ outcome: 'conforms', clauses: ['SCOPE-2'], rationale: 'Fits now.' }));
    const h = harness();
    const first = await proposed(h, args);
    // A new need for another clause joins the same open batch.
    const created = await createSpecChangeRequest({ project, clauses: ['DEMO-RULE-2'], title: 'Add another rule', reason: 'New need', source: 'test:new-need' });
    expect(created.batchId).toBe(requestId);
    const batch = (await getTask(requestId))?.metadata.spec_change_batch;
    expect(batch.state).toBe('collecting');
    expect(batch.proposal).toBeUndefined();
    expect(batch.invalidatedProposalIds).toContain(first.proposal.proposal_id);
    expect(await h.preExecute(first.publish)).toMatchObject({ kind: 'deny', reason: expect.stringContaining('propose') });
    // A fresh proposal covering every item is accepted and publishes one batch revision.
    const both = await proposed(h, {
      ...args,
      content: `${content}\n### DEMO-RULE-2 — Another rule {authority=human-only}\nMore.\n`,
    });
    const decided = await decideSpecProposal(h.proposals, h.decisions, {
      session: 'session-1', id: both.proposal.proposal_id, action: 'approve',
    });
    expect(decided.status).toBe(200);
    expect(decided.body).toMatchObject({ requestCompleted: false, revalidation: 'running' });
    await waitFor(async () => (await getTask(requestId))?.metadata.status === 'complete');
    expect((await getTask(requestId))?.metadata).toMatchObject({ status: 'complete', spec_change_batch: { state: 'published' } });
  });

  it('refuses proposals that change a baseline-derived clause or add an unprefixed clause', async () => {
    const { args, project, installed } = await openRequest();
    const h = harness();
    const changedBaseline = installed.revision.content.replace(
      'The absence of a prohibition is not permission.',
      'Something else entirely.',
    );
    await expect(h.propose({ ...args, content: changedBaseline })).rejects.toThrow(/baseline-derived/);
    const unprefixed = `${installed.revision.content}\n### NEW-1 — Unprefixed rule {authority=human-only}\nA new rule.\n`;
    await expect(h.propose({ ...args, content: unprefixed })).rejects.toThrow(/project prefix/);
    expect((await getActiveProjectSpec(project))?.id).toBe(installed.revision.id);
  });

  it('re-bases a stale spec-change request onto the active revision when proposing', async () => {
    const { args, project, installed, requestId } = await openRequest();
    const request = await getTask(requestId);
    await updateTask(requestId, {
      spec_change_request: { ...request!.metadata.spec_change_request, revisionId: 'spec-rev-older' },
    }, { actor: 'user' });
    setHostLLMCaller(async () => JSON.stringify({ outcome: 'conforms', clauses: ['SCOPE-2'], rationale: 'Fits now.' }));
    const h = harness();
    const { proposal } = await proposed(h, args);
    expect(proposal.parent_revision).toBe(installed.revision.id);
    const rebased = await getTask(requestId);
    expect(rebased?.metadata.spec_change_request.revisionId).toBe(installed.revision.id);
    const decided = await decideSpecProposal(h.proposals, h.decisions, {
      session: 'session-1', id: proposal.proposal_id, action: 'approve',
    });
    expect(decided.status).toBe(200);
    await waitFor(async () => (await getTask(requestId))?.metadata.status === 'complete');
    expect((await getTask(requestId))?.metadata.status).toBe('complete');
  });

  it('opens a spec-change need through the agent tool as a change item in the one open batch', async () => {
    const { project, requestId } = await openRequest();
    const h = harness();
    const tool = h.tools.get(SPEC_REQUEST_TOOL);
    expect(tool).toBeTruthy();
    expect([...h.tools.keys()].some(name => /approve/i.test(name))).toBe(false);
    const args = {
      collection: project,
      clauses: ['DEMO-RELEASE-1'],
      title: 'Proactive wording improvement',
      reason: 'Make the release wording clearer for the team.',
      proposed_change: 'Change goal: clarify release wording.\n\nDetails: use approved terms.',
      clause_edits: [{
        clause_id: 'DEMO-RELEASE-1',
        action: 'replace',
        content: "Release notes use the project's own approved terms.",
      }],
    };
    const first = await tool.execute(args, { agent: { id: 'session-1' } });
    expect(first.batch_id).toBe(requestId);
    expect(first.target).toBe(`project:${project}`);
    expect(first.summary).toContain(`spec-change batch ${requestId}`);
    const batch = (await getTask(requestId))?.metadata.spec_change_batch;
    const before = batch.items.length;
    const again = await tool.execute(args, { agent: { id: 'session-1' } });
    expect(again.batch_id).toBe(requestId);
    const after = (await getTask(requestId))?.metadata.spec_change_batch;
    // Same session/trigger merges into the same item instead of adding another.
    expect(after.items).toHaveLength(before);
    expect(after.items.some((item: any) => item.goal === 'Proactive wording improvement')).toBe(true);
    expect(after.items.find((item: any) => item.goal === 'Proactive wording improvement').generatedEdits).toEqual([{
      clauseId: 'DEMO-RELEASE-1', action: 'replace', content: "Release notes use the project's own approved terms.",
    }]);
    // A proposed new clause id with the project prefix is accepted.
    const added = await tool.execute({
      collection: project,
      clauses: ['YAPA-PROPOSED-1'],
      title: 'Add a new project rule',
      reason: 'Needs a new clause.',
      clause_edits: [{
        clause_id: 'YAPA-PROPOSED-1',
        action: 'add',
        content: '### YAPA-PROPOSED-1 — New project rule {authority=human-only}\nNew rule body.',
      }],
    }, { agent: { id: 'session-1' } });
    expect(added.clauses).toEqual(['YAPA-PROPOSED-1']);
    const edits = (clauseId: string, content: string) => [{ clause_id: clauseId, action: 'replace', content }];
    await expect(tool.execute({
      collection: project, clauses: ['DEMO-RELEASE-1'], title: 'No detail',
      clause_edits: edits('DEMO-RELEASE-1', 'Revised terms.'),
    }, { agent: { id: 'session-1' } })).rejects.toThrow(/reason/);
    await expect(tool.execute({
      collection: project, clauses: ['DEMO-RELEASE-1'], title: 'Blank detail', reason: '   ',
      clause_edits: edits('DEMO-RELEASE-1', 'Revised terms.'),
    }, { agent: { id: 'session-1' } })).rejects.toThrow(/reason/);
    // A baseline-only need is refused outside the project-yapa collection.
    await expect(tool.execute({
      collection: project, clauses: ['SCOPE-2'], title: 'Baseline tweak', reason: 'Clarify the baseline scope rule.',
      clause_edits: edits('SCOPE-2', 'Revised baseline scope.'),
    }, { agent: { id: 'session-1' } })).rejects.toThrow(/project-yapa/);
    // A project need that would revise a baseline-derived clause is refused.
    await expect(tool.execute({
      collection: project, clauses: ['SCOPE-2', 'DEMO-RELEASE-1'], title: 'Mixed tweak',
      reason: 'Try to change a baseline and project clause together.',
      clause_edits: [
        { clause_id: 'SCOPE-2', action: 'replace', content: 'Revised baseline scope.' },
        { clause_id: 'DEMO-RELEASE-1', action: 'replace', content: 'Revised terms.' },
      ],
    }, { agent: { id: 'session-1' } }))
      .rejects.toThrow(/baseline/);
    // Missing generated edits are refused before anything can be added.
    await expect(tool.execute({
      collection: project, clauses: ['DEMO-RELEASE-1'], title: 'No edits', reason: 'No generated edits supplied.',
    }, { agent: { id: 'session-1' } })).rejects.toThrow(/clause_edits/);
    await expect(tool.execute({
      collection: project, clauses: ['DEMO-RELEASE-1'], title: 'Empty edits', reason: 'No generated edits supplied.',
      clause_edits: [],
    }, { agent: { id: 'session-1' } })).rejects.toThrow(/clause_edits/);
  });

  it('builds View Diff for a batch deterministically from its generated clause edits and approves that exact revision', async () => {
    const project = 'project-diff-view';
    const installed = await installBaselineProjectSpec(project);
    const seeded = await publishHumanSpecEdit({
      project,
      expectedRevision: installed.revision.id,
      content: `${installed.revision.content}\n### DEMO-RELEASE-1 — Release wording {authority=human-only}\nRelease notes use the project's own terms.\n`,
      approvedBy: 'owner',
      channel: 'test-human',
    });
    const base = seeded.revision;
    const created = await createSpecChangeRequest({
      project,
      clauses: ['DEMO-RELEASE-1'],
      title: 'Clarify the release wording',
      reason: 'The release wording must use approved terms.',
      source: 'test:deterministic-diff',
      generatedEdits: [{
        clauseId: 'DEMO-RELEASE-1',
        action: 'replace',
        content: "Release notes use the project's own approved terms.",
      }],
    });
    const generated = await materializeBatchSpecProposal({
      task_id: created.batchId, session: 'session-1',
    }, { owner: 'session-1' });
    expect(generated.ok).toBe(true);
    const proposal = generated.proposal!;
    expect(proposal).toMatchObject({
      requestId: created.batchId,
      collection: project,
      target: `project:${project}`,
      parentRevisionId: base.id,
      sessionId: 'session-1',
    });
    expect(proposal.content).toContain("Release notes use the project's own approved terms.");
    expect(proposal.content).not.toContain("Release notes use the project's own terms.");
    expect(proposal.before).toBe(base.content);
    const approved = await decideSpecProposal(
      new Map([[proposal.id, proposal]]) as SpecProposals,
      new Map() as SpecProposalDecisions,
      { session: 'session-1', id: proposal.id, action: 'approve' },
    );
    expect(approved.status).toBe(200);
    expect((await getActiveProjectSpec(project))?.content).toContain("Release notes use the project's own approved terms.");
  });

  it('serves deterministic View Diff on its route and refuses a batch without generated edits', async () => {
    const project = 'project-diff-route';
    const installed = await installBaselineProjectSpec(project);
    const seeded = await publishHumanSpecEdit({
      project,
      expectedRevision: installed.revision.id,
      content: `${installed.revision.content}\n### DEMO-RELEASE-1 — Release wording {authority=human-only}\nRelease notes use the project's own terms.\n`,
      approvedBy: 'owner',
      channel: 'test-human',
    });
    const created = await createSpecChangeRequest({
      project,
      clauses: ['DEMO-RELEASE-1'],
      title: 'Clarify the release wording',
      reason: 'Use approved terms in release notes.',
      source: 'test:diff-route',
      generatedEdits: [{
        clauseId: 'DEMO-RELEASE-1',
        action: 'replace',
        content: "Release notes use the project's own approved terms.",
      }],
    });
    const h = harness();
    const route = h.routes.find(entry => entry.path === SPEC_DIFF_PATH);
    expect(route).toBeTruthy();
    const response = await route.fetch(new Request('http://localhost/api/yapa.task-spec-diff', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taskId: created.batchId, collection: project, session: 'session-1' }),
    }));
    expect(response.status).toBe(200);
    const body = await response.json() as { proposal: { id: string; target: string; sessionId: string; batch?: boolean } };
    expect(body.proposal).toMatchObject({ target: `project:${project}`, sessionId: 'session-1', batch: true });
    expect(h.proposals.get(body.proposal.id)).toMatchObject({ requestId: created.batchId, sessionId: 'session-1', batch: true });
    expect((await getActiveProjectSpec(project))?.id).toBe(seeded.revision.id);

    // The route may materialize a diff for the session that clicked View Diff,
    // but the core drafting-owner rule still refuses another session while
    // this one owns the batch.
    const otherSession = await route.fetch(new Request('http://localhost/api/yapa.task-spec-diff', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taskId: created.batchId, collection: project, session: 'session-2' }),
    }));
    expect(otherSession.status).toBe(409);
    expect((await otherSession.json() as { message: string }).message).toContain('being drafted by');

    const missingProject = 'project-diff-route-missing';
    const missingInstalled = await installBaselineProjectSpec(missingProject);
    await publishHumanSpecEdit({
      project: missingProject,
      expectedRevision: missingInstalled.revision.id,
      content: `${missingInstalled.revision.content}\n### DEMO-MISSING-1 — Missing edits {authority=human-only}\nNo generated text yet.\n`,
      approvedBy: 'owner',
      channel: 'test-human',
    });
    const missing = await createSpecChangeRequest({
      project: missingProject,
      clauses: ['DEMO-MISSING-1'],
      title: 'Clarify silence',
      reason: 'This need has no generated clause text yet.',
    });
    const refused = await route.fetch(new Request('http://localhost/api/yapa.task-spec-diff', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taskId: missing.batchId, collection: missingProject, session: 'session-1' }),
    }));
    expect(refused.status).toBe(409);
    expect((await refused.json() as { message: string }).message).toContain('no generated clause edits');
  });

  it('does not revive a withdrawn need through a previously shown batch proposal', async () => {
    const project = 'project-diff-withdraw';
    const installed = await installBaselineProjectSpec(project);
    const seeded = await publishHumanSpecEdit({
      project,
      expectedRevision: installed.revision.id,
      content: `${installed.revision.content}\n### DEMO-RELEASE-1 — Release wording {authority=human-only}\nRelease notes use the project's own terms.\n`,
      approvedBy: 'owner',
      channel: 'test-human',
    });
    const created = await createSpecChangeRequest({
      project,
      clauses: ['DEMO-RELEASE-1'],
      title: 'Clarify the release wording',
      reason: 'Use approved terms in release notes.',
      source: 'test:diff-withdraw',
      generatedEdits: [{
        clauseId: 'DEMO-RELEASE-1',
        action: 'replace',
        content: "Release notes use the project's own approved terms.",
      }],
    });
    const generated = await materializeBatchSpecProposal({
      task_id: created.batchId, session: 'session-1',
    }, { owner: 'session-1' });
    expect(generated.ok).toBe(true);
    const proposal = generated.proposal!;
    const withdrawn = await withdrawSpecChangeItem(created.batchId, 'item-1', 'No longer needed.');
    expect(withdrawn.changed).toBe(true);
    const decided = await decideSpecProposal(
      new Map([[proposal.id, proposal]]) as SpecProposals,
      new Map() as SpecProposalDecisions,
      { session: 'session-1', id: proposal.id, action: 'approve' },
    );
    expect(decided.status).toBe(409);
    expect((await getActiveProjectSpec(project))?.id).toBe(seeded.revision.id);
  });

  it('lists a pending proposal for its own session only, and drops it when the person rejects it', async () => {
    const { args, requestId } = await openRequest();
    const h = harness();
    const { proposal, publish } = await proposed(h, args);
    const listed = proposalsForSession(h.proposals, 'session-1');
    expect(listed).toEqual([expect.objectContaining({ id: proposal.proposal_id, collection: 'project-demo', after: args.content })]);
    expect(listed[0].before).not.toBe(listed[0].after);
    expect(proposalsForSession(h.proposals, 'session-2')).toEqual([]);
    expect(proposalsForRequest(h.proposals, requestId)).toEqual([expect.objectContaining({
      id: proposal.proposal_id, requestId, sessionId: 'session-1',
    })]);
    expect(proposalsForRequest(h.proposals, 'no-such-request')).toEqual([]);
    expect(proposalsForQuery(h.proposals, { request: requestId })).toHaveLength(1);
    expect(proposalsForQuery(h.proposals, { request: requestId, session: 'session-1' })).toHaveLength(1);
    expect(proposalsForQuery(h.proposals, { request: requestId, session: 'session-2' })).toEqual([]);
    expect(proposalsForQuery(h.proposals, { session: 'session-1' })).toHaveLength(1);
    expect((await h.preExecute(publish, 'call-r')).kind).toBe('ask');
    await h.answer('call-r', 'rejected');
    expect(proposalsForSession(h.proposals, 'session-1')).toEqual([]);
  });

  it('the card approves a proposal as the local user on the web channel, and a later publish call explains instead of asking', async () => {
    const { args, project, installed, requestId, content } = await openRequest();
    setHostLLMCaller(async () => JSON.stringify({ outcome: 'conforms', clauses: ['SCOPE-2'], rationale: 'Fits now.' }));
    const h = harness();
    const { proposal, publish } = await proposed(h, args);
    expect((await decideSpecProposal(h.proposals, h.decisions, { session: 'session-2', id: proposal.proposal_id, action: 'approve' })).status).toBe(404);
    const decided = await decideSpecProposal(h.proposals, h.decisions, { session: 'session-1', id: proposal.proposal_id, action: 'approve' });
    expect(decided).toMatchObject({
      status: 200,
      body: { action: 'approve', collection: project, requestCompleted: false, revalidation: 'running' },
    });
    const active = await getActiveProjectSpec(project);
    expect(active).toMatchObject({ content, origin: 'human-approved', parentRevisionId: installed.revision.id });
    expect(await getProjectSpecApproval(project, active!.approvalId!)).toMatchObject({ approvedBy: 'tester', channel: SPEC_APPROVAL_CHANNEL, requestId });
    await waitFor(() => proposalsForSession(h.proposals, 'session-1').length === 0);
    expect(proposalsForSession(h.proposals, 'session-1')).toEqual([]);
    expect(await h.preExecute(publish)).toMatchObject({ kind: 'deny', reason: expect.stringContaining('already approved') });
  });

  it('the card rejects a proposal without publishing, and refuses an approval once the spec moved', async () => {
    const { args, project, installed } = await openRequest();
    setHostLLMCaller(async () => JSON.stringify({ outcome: 'conforms', clauses: ['SCOPE-2'], rationale: 'Fits now.' }));
    const h = harness();
    const a = await proposed(h, args);
    expect(await decideSpecProposal(h.proposals, h.decisions, { session: 'session-1', id: a.proposal.proposal_id, action: 'reject' }))
      .toMatchObject({ status: 200, body: { action: 'reject' } });
    expect((await getActiveProjectSpec(project))?.id).toBe(installed.revision.id);
    expect(await h.preExecute(a.publish)).toMatchObject({ kind: 'deny', reason: expect.stringContaining('rejected') });

    const b = await proposed(h, args);
    await createSpecChangeRequest({ project, clauses: ['DEMO-RULE-2'], title: 'Add another rule', reason: 'New need', source: 'test:card-need' });
    const c = await proposed(h, { ...args, content: `${args.content}\n### DEMO-RULE-2 — Another rule {authority=human-only}\nMore.\n` });
    await decideSpecProposal(h.proposals, h.decisions, { session: 'session-1', id: c.proposal.proposal_id, action: 'approve' });
    const stale = await decideSpecProposal(h.proposals, h.decisions, { session: 'session-1', id: b.proposal.proposal_id, action: 'approve' });
    expect(stale).toMatchObject({ status: 409, body: { error: expect.stringContaining('Generate a fresh View Diff') } });
  });

  it('denies instead of allowing when the session never asks for approval', async () => {
    const { args } = await openRequest();
    const h = harness('never');
    const { publish } = await proposed(h, args);
    const decision = await h.preExecute(publish);
    expect(decision).toMatchObject({ kind: 'deny', reason: expect.stringContaining('approval prompt') });
  });

  it('publishes only after the prompt for this exact call was answered allowed-once', async () => {
    const { args, project, installed, requestId, content } = await openRequest();
    setHostLLMCaller(async () => JSON.stringify({ outcome: 'conforms', clauses: ['SCOPE-2'], rationale: 'Fits now.' }));
    const h = harness();
    const { publish } = await proposed(h, args);
    await h.answer('call-1', 'allowed-once');
    const result = await h.execute(publish, 'call-1');
    expect(result.summary).toContain('approved by tester in the approval prompt');
    expect(proposalsForSession(h.proposals, 'session-1')).toEqual([]);

    const active = await getActiveProjectSpec(project);
    expect(active).toMatchObject({ content, origin: 'human-approved' });
    expect(await getProjectSpecApproval(project, active!.approvalId!)).toMatchObject({
      approvedBy: 'tester', channel: SPEC_PUBLISH_CHANNEL, parentRevisionId: installed.revision.id, requestId,
    });
  });

  it('fails closed without an approved answer: nothing is published', async () => {
    const { args, project, installed } = await openRequest();
    const h = harness();
    const { publish } = await proposed(h, args);
    // Reached execution without any prompt (e.g. another listener allowed it).
    await expect(h.execute(publish, 'call-none')).rejects.toThrow(/not approved in the approval prompt/);
    // The person rejected it.
    await h.answer('call-rejected', 'rejected');
    await expect(h.execute(publish, 'call-rejected')).rejects.toThrow(/not approved/);
    // An approval for another tool, or another call, does not carry over.
    await h.answer('call-other-tool', 'allowed-once', 'yapa_task_delete');
    await expect(h.execute(publish, 'call-other-tool')).rejects.toThrow(/not approved/);
    await h.answer('call-a', 'allowed-once');
    await expect(h.execute(publish, 'call-b')).rejects.toThrow(/not approved/);
    expect((await getActiveProjectSpec(project))?.id).toBe(installed.revision.id);
  });

  it('uses one approval for one publication only', async () => {
    const { args } = await openRequest();
    setHostLLMCaller(async () => JSON.stringify({ outcome: 'conforms', clauses: ['SCOPE-2'], rationale: 'Fits now.' }));
    const h = harness();
    const { publish } = await proposed(h, args);
    await h.answer('call-1', 'allowed-once');
    await h.execute(publish, 'call-1');
    await expect(h.execute(publish, 'call-1')).rejects.toThrow(/not approved/);
  });

  it('returns the approval response before revalidation ends, keeps live progress and is idempotent', async () => {
    const { args, project, requestId } = await openRequest('project-progress');
    const h = harness();
    const { proposal } = await proposed(h, args);
    let release: (() => void) | undefined;
    let autoRelease = false;
    setHostLLMCaller(async () => {
      if (!autoRelease) await new Promise<void>(resolve => { release = resolve; });
      return JSON.stringify({ outcome: 'conforms', clauses: ['DEMO-RELEASE-1'], rationale: 'Fits now.' });
    });
    const progress = new Map<string, { completed: number; total: number }>();
    const decided = await decideSpecProposal(h.proposals, h.decisions, {
      session: 'session-1', id: proposal.proposal_id, action: 'approve',
    }, progress);
    expect(decided).toMatchObject({
      status: 200,
      body: {
        action: 'approve', requestCompleted: false, revalidation: 'running',
        revision: expect.stringMatching(/^spec-rev-/),
      },
    });
    const active = await getActiveProjectSpec(project);
    expect(active?.id).toBe(decided.body.revision);
    expect((await getTask(requestId))?.metadata.status).not.toBe('complete');
    await waitFor(() => !!progress.get(proposal.proposal_id)?.total);
    const observed = progress.get(proposal.proposal_id)!;
    expect(observed.total).toBeGreaterThan(0);
    expect(observed.completed).toBe(0);
    expect(proposalsForQuery(h.proposals, { session: 'session-1' }, progress)
      .find(p => p.id === proposal.proposal_id)?.approval).toMatchObject({
        state: 'revalidating',
        revisionId: decided.body.revision,
      });
    const proposalsRoute = h.routes.find(entry => entry.path === SPEC_PROPOSALS_PATH)!;
    const lookup = await proposalsRoute.fetch(new Request(
      `http://localhost${SPEC_PROPOSALS_PATH}?proposal=${proposal.proposal_id}&session=session-1`,
    ));
    expect(await lookup.json()).toMatchObject({
      proposal: { id: proposal.proposal_id, approval: { state: 'revalidating', revisionId: decided.body.revision } },
      decision: null,
    });
    const diffRoute = h.routes.find(entry => entry.path === SPEC_DIFF_PATH)!;
    const diffWhileApproved = await diffRoute.fetch(new Request(`http://localhost${SPEC_DIFF_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taskId: requestId, collection: project, session: 'session-1' }),
    }));
    expect(diffWhileApproved.status).toBe(409);
    expect(await diffWhileApproved.json()).toMatchObject({ code: 'spec_approval_in_progress' });
    const duplicate = await decideSpecProposal(h.proposals, h.decisions, {
      session: 'session-1', id: proposal.proposal_id, action: 'approve',
    }, progress);
    expect(duplicate).toMatchObject({
      status: 200,
      body: { idempotent: true, revision: decided.body.revision, requestCompleted: false },
    });
    expect((await getActiveProjectSpec(project))?.id).toBe(active?.id);
    await waitFor(() => typeof release === 'function');
    autoRelease = true;
    release!();
    await waitFor(() => proposalsForSession(h.proposals, 'session-1').length === 0);
    expect(progress.has(proposal.proposal_id)).toBe(false);
    expect(await getProjectSpecApproval(project, active!.approvalId!)).toBeTruthy();
    await waitFor(async () => (await getTask(requestId))?.metadata.status === 'complete');
    const lookupDone = await proposalsRoute.fetch(new Request(
      `http://localhost${SPEC_PROPOSALS_PATH}?proposal=${proposal.proposal_id}&session=session-1`,
    ));
    expect(await lookupDone.json()).toMatchObject({
      proposal: null,
      decision: {
        action: 'approved', revision: decided.body.revision, sessionId: 'session-1',
        requestCompleted: true, rechecked: expect.any(Number),
      },
    });
    const retryAfterCompletion = await decideSpecProposal(h.proposals, h.decisions, {
      session: 'session-1', id: proposal.proposal_id, action: 'approve',
    });
    expect(retryAfterCompletion).toMatchObject({
      status: 200,
      body: {
        idempotent: true, revision: decided.body.revision, requestCompleted: true,
        rechecked: expect.any(Number),
      },
    });
    expect((await getActiveProjectSpec(project))?.id).toBe(active?.id);
  });
});

describe('baseline batches and change-item withdrawal through DSH tools', () => {
  it('accepts a baseline-only need from project-yapa and approves it on the card as a human baseline change', async () => {
    const project = 'project-yapa';
    const installed = await installBaselineProjectSpec(project);
    const h = harness();
    const created = await h.tools.get(SPEC_REQUEST_TOOL).execute({
      collection: project, clauses: ['SCOPE-2'], title: 'Clarify baseline scope',
      reason: 'Make the baseline scope rule explicit.',
      clause_edits: [{ clause_id: 'SCOPE-2', action: 'replace', content: 'Clarified baseline scope rule.' }],
    }, { agent: { id: 'session-1' } });
    expect(created.target).toBe('baseline');
    const content = setBody(installed.revision.content, 'SCOPE-2', 'Clarified baseline scope rule.');
    const p = await h.propose({ request_id: created.batch_id, content, evidence: 'Owner decided the baseline scope wording.' });
    expect(p.parent_revision).toBe(baselineSpecRevisionId());
    expect(p.summary).toContain('the default spec every new project copies');
    expect(proposalsForRequest(h.proposals, created.batch_id)).toEqual([
      expect.objectContaining({ target: 'baseline', parentRevisionId: baselineSpecRevisionId() }),
    ]);
    // The approval prompt tool refuses baseline proposals; the card is the human surface.
    expect(await h.preExecute({ proposal_id: p.proposal_id })).toMatchObject({
      kind: 'deny', reason: expect.stringContaining('card'),
    });
    const decided = await decideSpecProposal(h.proposals, h.decisions, {
      session: 'session-1', id: p.proposal_id, action: 'approve',
    });
    expect(decided).toMatchObject({
      status: 200,
      body: {
        baseline: true, action: 'approve', requestCompleted: false, revalidation: 'running',
        rollout: 'not-offered',
        approvalId: expect.stringMatching(/^baseline-spec-approval-/),
      },
    });
    await waitFor(async () => (await getTask(created.batch_id))?.metadata.status === 'complete');
    await waitFor(() => proposalsForRequest(h.proposals, created.batch_id).length === 0
      && h.decisions.has(p.proposal_id));
    const task = await getTask(created.batch_id);
    expect(task?.metadata.status).toBe('complete');
    expect(task?.metadata.spec_change_batch).toMatchObject({
      target: 'baseline', state: 'published', baselineApprovalId: (decided.body as any).approvalId,
      baselineRollout: 'not-offered',
    });
    expect(proposalsForRequest(h.proposals, created.batch_id)).toEqual([]);
    expect(h.decisions.get(p.proposal_id)).toMatchObject({
      action: 'approved', baseline: true, revision: (decided.body as any).approvalId,
      requestCompleted: true, rechecked: expect.any(Number),
    });
  });

  it('retries a recorded baseline approval when its post-publication finish was interrupted', async () => {
    const project = 'project-yapa';
    const installed = await installBaselineProjectSpec(project);
    setConfig(createConfig({
      YAPA_SYNC_HEALTH_FILE: join(dir, 'sync-health.json'),
      YAPA_SCOPE_FILE: join(dir, 'scope.json'),
      YAPA_LEASE_STATE_DIR: join(dir, 'leases'),
      YAPA_LOCAL_COORD_DIR: join(dir, 'coord'),
      YAPA_LOCAL_STORE_PATH: join(dir, 'store'),
      YAPA_USERNAME: 'tester',
      YAPA_SYNC_ENABLED: 'false',
      YAPA_UPDATE_CHECK: 'false',
      YAPA_DEVICE_ID: 'test-device',
      YAPA_TASK_DEPENDENCY_STRICT: 'true',
    }));
    const h = harness();
    const created = await h.tools.get(SPEC_REQUEST_TOOL).execute({
      collection: project, clauses: ['SCOPE-2'], title: 'Clarify baseline scope',
      reason: 'Make the baseline scope rule explicit.',
      clause_edits: [{ clause_id: 'SCOPE-2', action: 'replace', content: 'Clarified baseline scope rule.' }],
    }, { agent: { id: 'session-1' } });
    const content = setBody(installed.revision.content, 'SCOPE-2', 'Clarified baseline scope rule.');
    const p = await h.propose({ request_id: created.batch_id, content, evidence: 'Owner decided the baseline scope wording.' });
    const blocker = await createTaskWithMetadata('Temporary open dependency', {
      status: 'pending',
      value: 'Blocks the baseline batch completion for this test.',
      acceptance: 'Removed before retry.',
      size_hint: 'small',
    }, project);
    await addDependency(created.batch_id, blocker.id);

    const decided = await decideSpecProposal(h.proposals, h.decisions, {
      session: 'session-1', id: p.proposal_id, action: 'approve',
    });
    expect(decided).toMatchObject({ status: 200, body: { baseline: true, requestCompleted: false } });
    await waitFor(() => h.proposals.get(p.proposal_id)?.approval?.state === 'failed');
    expect((await getTask(created.batch_id))?.metadata).toMatchObject({
      status: 'verifying',
      spec_change_batch: { target: 'baseline', state: 'published' },
    });

    await removeDependency(created.batch_id, blocker.id);
    const retried = await decideSpecProposal(h.proposals, h.decisions, {
      session: 'session-1', id: p.proposal_id, action: 'approve',
    });
    expect(retried).toMatchObject({
      status: 200,
      body: { baseline: true, approvalId: (decided.body as any).approvalId, requestCompleted: false },
    });
    await waitFor(async () => (await getTask(created.batch_id))?.metadata.status === 'complete');
    await waitFor(() => proposalsForRequest(h.proposals, created.batch_id).length === 0);
    expect(proposalsForRequest(h.proposals, created.batch_id)).toEqual([]);
  });

  it('withdraws a change item with a reason through the exposed tool', async () => {
    const { project, requestId } = await openRequest();
    await addSpecChangeItem({
      project, clauses: ['YAPA-WITHDRAW-1'], goal: 'A withdrawable need', source: 'test:second-need',
    });
    const withSecond = await getTask(requestId);
    expect(withSecond?.metadata.spec_change_batch.brief.text).toContain('A withdrawable need');
    const second = withSecond!.metadata.spec_change_batch.items.find((item: any) => item.source === 'test:second-need');
    expect(second).toBeTruthy();
    const h = harness();
    const result = await h.tools.get(SPEC_WITHDRAW_TOOL).execute({
      batch_id: requestId, item_id: second.id, reason: 'No longer needed.',
    }, { agent: { id: 'session-1' } });
    expect(result).toMatchObject({ batch_id: requestId, item_id: second.id, changed: true });
    const after = await getTask(requestId);
    expect(after?.metadata.spec_change_batch.items.find((item: any) => item.id === second.id)).toMatchObject({
      disposition: 'withdrawn', closedReason: 'No longer needed.',
    });
    expect(after?.metadata.spec_change_batch.brief.text).not.toContain('A withdrawable need');
    const liveClauses = after!.metadata.spec_change_batch.items
      .filter((item: any) => item.disposition === 'open' || item.disposition === 'pending')
      .flatMap((item: any) => item.clauses);
    expect(liveClauses).not.toContain('YAPA-WITHDRAW-1');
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
