import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  addDependency,
  createConfig,
  createLocalStore,
  createSpecChangeRequest,
  createTaskWithMetadata,
  beginSpecRevalidation,
  getSpecRevalidation,
  getTask,
  installBaselineProjectSpec,
  LOCK_HOST,
  publishHumanSpecEdit,
  removeDependency,
  resetConfig,
  resetStore,
  SPEC_REVALIDATION_UNREADABLE_BATCH,
  setConfig,
  setHostLLMCaller,
  setStore,
  specRevalidationStatePath,
  updateTask,
  type TaskSpecCheck,
} from '@yapa/core';
import { buildSpecProposal, decideSpecProposal, type SpecProposalDecisions, type SpecProposals } from './spec-publish.js';
import { SpecRecovery, specRecoveryJobDir } from './spec-recovery.js';

let dir: string;
const PROJECT = 'project-demo';
const SESSION = 'session-recovery';
const DEAD_PID = 2_147_483_646;
const DOR = { value: 'Why this matters', acceptance: 'A check that proves it is done', size_hint: '<= 1 day' };
const conforms = async () => JSON.stringify({ outcome: 'conforms', clauses: ['SCOPE-2'], rationale: 'Fits.' });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-dsh-spec-recovery-'));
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
  setStore(createLocalStore(join(dir, 'store')));
  setHostLLMCaller(conforms);
});

afterEach(() => {
  setHostLLMCaller(undefined);
  resetStore();
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

function check(revision: string, revise: string[] = ['SCOPE-2']): TaskSpecCheck {
  return {
    revision, outcome: 'needs-spec-change', clauses: ['SCOPE-2'], revise,
    rationale: 'Needs a project-specific rule first.', assessor: 'agent:test', assessed_at: 1_800_000_000,
  };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  if (!(await predicate())) throw new Error('timed out waiting for the expected state');
}

/** A real frozen batch proposal and an open waiting task for the approval sweep. */
async function openProposal() {
  const installed = await installBaselineProjectSpec(PROJECT);
  const seeded = await publishHumanSpecEdit({
    project: PROJECT,
    expectedRevision: installed.revision.id,
    content: `${installed.revision.content}\n### DEMO-RELEASE-1 — Release wording {authority=human-only}\nRelease notes use the project's own terms.\n`,
    approvedBy: 'owner',
    channel: 'test-human',
  });
  const base = seeded.revision;
  const waiting = await createTaskWithMetadata('Add a project-specific behavior', {
    status: 'pending', ...DOR, spec_check: check(base.id, ['DEMO-RELEASE-1']),
  }, PROJECT);
  const requestId = waiting.metadata.spec_gate?.target as string;
  const content = base.content.replace(
    "Release notes use the project's own terms.",
    "Release notes use the project's own approved terms.",
  );
  const built = await buildSpecProposal(
    { request_id: requestId, content, evidence: 'Owner decided the release wording rule.' },
    { freeze: true, owner: SESSION },
  );
  if (!built.ok) throw new Error(built.reason);
  const proposal = { ...built.proposal, sessionId: SESSION };
  const proposals: SpecProposals = new Map([[proposal.id, proposal]]);
  const decisions: SpecProposalDecisions = new Map();
  return { requestId, proposal, proposals, decisions };
}

function fakeRecovery(
  ownerAlive?: (job: any) => boolean,
  settings: { liveAgent?: boolean; deferAgentsService?: boolean } = {},
) {
  const followups: any[] = [];
  const agentMap = new Map<string, any>();
  const listeners = new Map<string, (payload: any) => void>();
  let provideAgents: (() => void) | undefined;
  const addAgent = () => {
    const agent = { id: SESSION, followup: (message: any) => { followups.push(message); } };
    agentMap.set(SESSION, agent);
    return agent;
  };
  if (settings.liveAgent !== false) addAgent();
  const agents = { get: (id: string) => agentMap.get(id) };
  const ctx = {
    inject: (deps: string[], callback: (child: any) => void) => {
      if (!deps.includes('agents')) return;
      if (settings.deferAgentsService) provideAgents = () => callback({ agents });
      else callback({ agents });
    },
    on: (name: string, fn: (payload: any) => void) => {
      listeners.set(name, fn);
      return () => listeners.delete(name);
    },
  };
  const recoveryOptions = { log: () => undefined, ...(ownerAlive ? { ownerAlive } : {}) };
  const recovery = new SpecRecovery(ctx as any, recoveryOptions);
  return { recovery, followups, addAgent, listeners, agents, provideAgents: () => provideAgents?.() };
}

function jobFile(id: string): string {
  return join(specRecoveryJobDir(), `${createHash('sha256').update(id).digest('hex')}.json`);
}

function jobFiles(): string[] {
  try { return readdirSync(specRecoveryJobDir()).filter(name => name.endsWith('.json')); } catch { return []; }
}

/** A durable job for a closed batch, owned by a dead host unless a test overrides it. */
function jobFixture(id: string, requestId: string, overrides: Record<string, unknown> = {}): Record<string, any> {
  const now = Math.floor(Date.now() / 1000);
  return {
    version: 1,
    id,
    sessionId: SESSION,
    collection: PROJECT,
    requestId,
    messageTarget: `project:${PROJECT}`,
    kind: 'project',
    batch: true,
    messageProposal: { id, requestId, collection: PROJECT, target: `project:${PROJECT}`, batch: true },
    inputs: { content: 'Approved spec content', evidence: 'Owner approved it.', approvedBy: 'tester', channel: 'dsh-approval-prompt' },
    published: {
      requestId, collection: PROJECT, target: 'project',
      revisionId: 'spec-rev-recovery', sequence: 2, approvalId: 'approval-recovery',
    },
    status: 'running',
    progress: { completed: 1, total: 1 },
    notification: 'pending',
    owner: { pid: DEAD_PID, host: LOCK_HOST },
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function writeJobFixture(id: string, requestId: string, overrides: Record<string, unknown> = {}): string {
  mkdirSync(specRecoveryJobDir(), { recursive: true });
  const file = jobFile(id);
  writeFileSync(file, JSON.stringify(jobFixture(id, requestId, overrides)));
  return file;
}

function markHoldOwnerDead(collection: string, batchId: string): void {
  const file = specRevalidationStatePath(collection);
  const hold = JSON.parse(readFileSync(file, 'utf8'));
  if (hold.batchId !== batchId) return;
  hold.ownerPid = DEAD_PID;
  writeFileSync(file, JSON.stringify(hold));
}

function setBody(content: string, id: string, body: string): string {
  const lines = content.split('\n');
  const start = lines.findIndex(line => new RegExp(`^#{2,6}\\s+${id}\\s+[—–-]`).test(line));
  if (start < 0) throw new Error(`clause ${id} not found`);
  let end = start + 1;
  while (end < lines.length && !/^#{2,6}\s+/.test(lines[end])) end++;
  return [...lines.slice(0, start + 1), body, '', ...lines.slice(end)].join('\n');
}

describe('DSH approval sweep restart recovery', () => {
  it('resumes a mid-sweep restart and delivers one completion notification', async () => {
    const { requestId, proposal, proposals, decisions } = await openProposal();
    const initial = fakeRecovery();
    let releaseGate!: () => void;
    const gate = new Promise<void>(resolve => { releaseGate = resolve; });
    let enteredGate!: () => void;
    const gateEntered = new Promise<void>(resolve => { enteredGate = resolve; });
    setHostLLMCaller(async () => {
      enteredGate();
      await gate;
      return JSON.stringify({ outcome: 'conforms', clauses: ['SCOPE-2'], rationale: 'Fits after the old call.' });
    });
    let testError: unknown;
    try {
      const decided = await decideSpecProposal(proposals, decisions, {
        session: SESSION, id: proposal.id, action: 'approve',
      }, undefined, initial.recovery);
      expect(decided.body).toMatchObject({ requestCompleted: false, revalidation: 'running' });
      await gateEntered;
      await waitFor(() => existsSync(jobFile(proposal.id)));
      expect(getSpecRevalidation(PROJECT)).toMatchObject({ batchId: requestId });

      // A fresh restart must not resume while the old process still owns the job.
      const ownerAlive = fakeRecovery();
      await ownerAlive.recovery.resumeOnStartup();
      expect(ownerAlive.followups).toHaveLength(0);
      expect(initial.followups).toHaveLength(0);

      // Simulate the old host's death: the job and publication marker owners are dead.
      const file = jobFile(proposal.id);
      const job = JSON.parse(readFileSync(file, 'utf8'));
      job.owner.pid = DEAD_PID;
      writeFileSync(file, JSON.stringify(job));
      const task = await getTask(requestId);
      await updateTask(requestId, {
        spec_change_request: {
          ...task!.metadata.spec_change_request,
          approvalOwnerPid: DEAD_PID,
        },
      }, { specChangeApprovalWrite: true });
      setHostLLMCaller(conforms);

      const recovered = fakeRecovery();
      await recovered.recovery.resumeOnStartup();
      expect(recovered.followups).toHaveLength(1);
      const message = recovered.followups[0];
      const text = message.content.filter((block: any) => block.type === 'text').map((block: any) => block.text).join('');
      expect(message.source).toMatchObject({ kind: 'yapa' });
      expect(text).toContain(`batch ${requestId} closed`);
      expect(text).toContain(' — proceed');
      expect((await getTask(requestId))?.metadata.status).toBe('complete');
      expect((await getTask(requestId))?.metadata.spec_change_batch).toMatchObject({ state: 'published' });
      expect(getSpecRevalidation(PROJECT)).toBeUndefined();
      expect(existsSync(file)).toBe(false);
      expect(jobFiles()).toEqual([]);

      // Re-running startup after the notification must not replay it.
      await recovered.recovery.resumeOnStartup();
      expect(recovered.followups).toHaveLength(1);
    } catch (error) {
      testError = error;
      throw error;
    } finally {
      releaseGate();
      try {
        await waitFor(() => proposal.approval?.state === 'failed', 5000);
      } catch (cleanupError) {
        if (!testError) throw cleanupError;
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  });

  it('uses the client notification path for a live completion and removes the durable job', async () => {
    const { requestId, proposal, proposals, decisions } = await openProposal();
    const live = fakeRecovery();
    const decided = await decideSpecProposal(proposals, decisions, {
      session: SESSION, id: proposal.id, action: 'approve',
    }, undefined, live.recovery);
    expect(decided.body).toMatchObject({ requestCompleted: false, revalidation: 'running' });
    await waitFor(async () => (await getTask(requestId))?.metadata.status === 'complete');
    expect((await getTask(requestId))?.metadata.spec_change_batch).toMatchObject({ state: 'published' });
    await waitFor(() => jobFiles().length === 0);
    expect(live.followups).toHaveLength(0);
    expect(getSpecRevalidation(PROJECT)).toBeUndefined();
  });

  it('clears a closed batch stale hold and delivers once after the agent appears', async () => {
    const closed = await createTaskWithMetadata('Already closed batch', {
      status: 'complete', spec_change_batch: { state: 'published' },
    }, PROJECT);
    const jobId = 'job-closed-batch';
    const file = jobFile(jobId);
    mkdirSync(specRecoveryJobDir(), { recursive: true });
    const now = Math.floor(Date.now() / 1000);
    writeFileSync(file, JSON.stringify({
      version: 1,
      id: jobId,
      sessionId: SESSION,
      collection: PROJECT,
      requestId: closed.id,
      messageTarget: `project:${PROJECT}`,
      kind: 'project',
      batch: true,
      messageProposal: { id: jobId, requestId: closed.id, collection: PROJECT, target: `project:${PROJECT}`, batch: true },
      inputs: { content: 'Closed batch input', evidence: 'Done.', approvedBy: 'tester', channel: 'dsh-approval-prompt' },
      published: {
        requestId: closed.id, collection: PROJECT, target: 'project',
        revisionId: 'spec-rev-closed', sequence: 2, approvalId: 'approval-closed',
      },
      status: 'running',
      progress: { completed: 3, total: 3 },
      notification: 'pending',
      owner: { pid: DEAD_PID, host: LOCK_HOST },
      createdAt: now,
      updatedAt: now,
    }));
    beginSpecRevalidation({ collection: PROJECT, batchId: closed.id });

    const delayed = fakeRecovery(undefined, { liveAgent: false });
    // The batch is already closed even while its hold file's owner is still
    // live. Leave that owner's hold alone, but still prepare and deliver the
    // completion notification once the session agent appears.
    await delayed.recovery.resumeOnStartup();
    expect(getSpecRevalidation(PROJECT)).toMatchObject({ batchId: closed.id });
    expect(delayed.followups).toHaveLength(0);
    expect(jobFiles()).toHaveLength(1);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ status: 'completed', notification: 'pending' });
    expect((await getTask(closed.id))?.metadata.status).toBe('complete');

    delayed.addAgent();
    const listener = delayed.listeners.get('agent/created');
    expect(listener).toBeTruthy();
    listener!({ agent: { id: SESSION } });
    expect(delayed.followups).toHaveLength(1);
    expect(jobFiles()).toEqual([]);
    const text = delayed.followups[0].content
      .filter((block: any) => block.type === 'text')
      .map((block: any) => block.text).join('');
    expect(text).toContain(`batch ${closed.id} closed`);
    expect(text).toContain('3 open tasks revalidated — proceed.');

    // The live hold's owner is gone; a later startup clears it without
    // replaying the notification.
    markHoldOwnerDead(PROJECT, closed.id);
    const cleanup = fakeRecovery();
    await cleanup.recovery.resumeOnStartup();
    expect(getSpecRevalidation(PROJECT)).toBeUndefined();
    expect(cleanup.followups).toHaveLength(0);
    await cleanup.recovery.resumeOnStartup();
    expect(cleanup.followups).toHaveLength(0);
    expect(delayed.followups).toHaveLength(1);
  });

  it('delivers once to a pre-restored agent and removes an already-sent job', async () => {
    const closed = await createTaskWithMetadata('Closed batch pre-restored', {
      status: 'complete', spec_change_batch: { state: 'published' },
    }, PROJECT);
    writeJobFixture('job-preloaded', closed.id, {
      status: 'completed',
      result: {
        requestCompleted: true, revision: 'spec-rev-recovery', approvalId: 'approval-recovery', sequence: 2, rechecked: 2,
      },
    });
    writeJobFixture('job-sent', closed.id, {
      status: 'completed',
      notification: 'sent',
      result: { requestCompleted: true, revision: 'spec-rev-recovery', rechecked: 2 },
    });

    // The session agent already exists at startup; no agent/created event.
    const recovery = fakeRecovery();
    await recovery.recovery.resumeOnStartup();
    expect(recovery.followups).toHaveLength(1);
    expect(jobFiles()).toEqual([]);
    const text = recovery.followups[0].content
      .filter((block: any) => block.type === 'text')
      .map((block: any) => block.text).join('');
    expect(text).toContain(`batch ${closed.id} closed`);

    const again = fakeRecovery();
    await again.recovery.resumeOnStartup();
    expect(again.followups).toHaveLength(0);
  });

  it('does not claim a completed job while its owner is live', async () => {
    const closed = await createTaskWithMetadata('Closed batch live owner', {
      status: 'complete', spec_change_batch: { state: 'published' },
    }, PROJECT);
    const file = writeJobFixture('job-live-owner', closed.id, {
      status: 'completed',
      result: {
        requestCompleted: true, revision: 'spec-rev-recovery', approvalId: 'approval-recovery', sequence: 2, rechecked: 1,
      },
      owner: { pid: process.pid, host: LOCK_HOST },
    });
    const before = readFileSync(file, 'utf8');
    const recovery = fakeRecovery();
    await recovery.recovery.resumeOnStartup();
    expect(recovery.followups).toHaveLength(0);
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('delivers a dead-owner job exactly once across two recovery instances', async () => {
    const closed = await createTaskWithMetadata('Closed batch two instances', {
      status: 'complete', spec_change_batch: { state: 'published' },
    }, PROJECT);
    writeJobFixture('job-two-instances', closed.id, {
      status: 'completed',
      result: {
        requestCompleted: true, revision: 'spec-rev-recovery', approvalId: 'approval-recovery', sequence: 2, rechecked: 1,
      },
    });
    const first = fakeRecovery();
    const second = fakeRecovery();
    await Promise.all([first.recovery.resumeOnStartup(), second.recovery.resumeOnStartup()]);
    expect(first.followups.length + second.followups.length).toBe(1);
    expect(jobFiles()).toEqual([]);
  });

  it('uses a directly exposed agent lookup for a completed job', async () => {
    const closed = await createTaskWithMetadata('Closed batch direct agent', {
      status: 'complete', spec_change_batch: { state: 'published' },
    }, PROJECT);
    writeJobFixture('job-direct-agent', closed.id, {
      status: 'completed',
      result: {
        requestCompleted: true, revision: 'spec-rev-recovery', approvalId: 'approval-recovery', sequence: 2, rechecked: 1,
      },
    });
    const followups: any[] = [];
    const agent = { id: SESSION, followup: (message: any) => { followups.push(message); } };
    const ctx = {
      agents: { get: (id: string) => (id === SESSION ? agent : undefined) },
      on: () => () => undefined,
    };
    const recovery = new SpecRecovery(ctx as any, { log: () => undefined, ownerAlive: () => false });
    await recovery.resumeOnStartup();
    expect(followups).toHaveLength(1);
    expect(jobFiles()).toEqual([]);
  });

  it('delivers a completed job when the agent service appears after startup', async () => {
    const closed = await createTaskWithMetadata('Closed batch late agent service', {
      status: 'complete', spec_change_batch: { state: 'published' },
    }, PROJECT);
    writeJobFixture('job-late-service', closed.id, {
      status: 'completed',
      result: {
        requestCompleted: true, revision: 'spec-rev-recovery', approvalId: 'approval-recovery', sequence: 2, rechecked: 1,
      },
    });
    const late = fakeRecovery(undefined, { deferAgentsService: true });
    await late.recovery.resumeOnStartup();
    expect(late.followups).toHaveLength(0);
    expect(jobFiles()).toHaveLength(1);
    late.provideAgents();
    expect(late.followups).toHaveLength(1);
    expect(jobFiles()).toEqual([]);
  });

  it('delivers a claimed completed job on a later startup call without a new event', async () => {
    const closed = await createTaskWithMetadata('Closed batch second startup', {
      status: 'complete', spec_change_batch: { state: 'published' },
    }, PROJECT);
    writeJobFixture('job-second-startup', closed.id, {
      status: 'completed',
      result: {
        requestCompleted: true, revision: 'spec-rev-recovery', approvalId: 'approval-recovery', sequence: 2, rechecked: 1,
      },
    });
    const recovery = fakeRecovery(undefined, { liveAgent: false });
    await recovery.recovery.resumeOnStartup();
    expect(recovery.followups).toHaveLength(0);
    expect(jobFiles()).toHaveLength(1);
    recovery.addAgent();
    await recovery.recovery.resumeOnStartup();
    expect(recovery.followups).toHaveLength(1);
    expect(jobFiles()).toEqual([]);
  });

  it('notifies for a closed batch even when its hold file is unreadable', async () => {
    const closed = await createTaskWithMetadata('Closed batch with unreadable hold', {
      status: 'complete', spec_change_batch: { state: 'published' },
    }, PROJECT);
    writeJobFixture('job-unreadable-hold', closed.id, { progress: { completed: 2, total: 2 } });
    beginSpecRevalidation({ collection: PROJECT, batchId: closed.id });
    writeFileSync(specRevalidationStatePath(PROJECT), '{not a revalidation state');

    const recovery = fakeRecovery();
    await recovery.recovery.resumeOnStartup();
    expect(recovery.followups).toHaveLength(1);
    expect(jobFiles()).toEqual([]);
    expect(getSpecRevalidation(PROJECT)).toMatchObject({
      collection: PROJECT, batchId: SPEC_REVALIDATION_UNREADABLE_BATCH, completed: 0, total: 0,
    });
    expect(existsSync(specRevalidationStatePath(PROJECT))).toBe(true);
  });

  it('does not announce success for a closed batch that never completed', async () => {
    const incomplete = await createTaskWithMetadata('Closed without a published batch', {
      status: 'complete', spec_change_batch: { state: 'revalidating' },
    }, PROJECT);
    const cancelled = await createTaskWithMetadata('Cancelled spec-change batch', {
      status: 'complete', resolution: 'cancelled', close_reason: 'test cancellation',
      spec_change_batch: { state: 'published' },
    }, PROJECT);
    writeJobFixture('job-incomplete', incomplete.id, { status: 'failed' });
    writeJobFixture('job-cancelled', cancelled.id, { status: 'failed' });

    const recovery = fakeRecovery();
    await recovery.recovery.resumeOnStartup();
    expect(recovery.followups).toHaveLength(0);
    expect(jobFiles()).toHaveLength(2);
    for (const id of ['job-incomplete', 'job-cancelled']) {
      expect(JSON.parse(readFileSync(jobFile(id), 'utf8')).owner).toEqual({ pid: DEAD_PID, host: LOCK_HOST });
    }

    const again = fakeRecovery();
    await again.recovery.resumeOnStartup();
    expect(again.followups).toHaveLength(0);
    expect(jobFiles()).toHaveLength(2);
  });

  it('clears a stale hold whose batch is already closed without a job', async () => {
    const closed = await createTaskWithMetadata('Orphan closed batch', {
      status: 'complete', spec_change_batch: { state: 'published' },
    }, PROJECT);
    beginSpecRevalidation({ collection: PROJECT, batchId: closed.id });
    // No publication/background sweep exists in this fixture: only orphan
    // reconciliation can clear this synthetic hold.
    expect(getSpecRevalidation(PROJECT)).toMatchObject({ batchId: closed.id });
    const recovery = fakeRecovery();
    await recovery.recovery.resumeOnStartup();
    expect(getSpecRevalidation(PROJECT)).toMatchObject({ batchId: closed.id });
    markHoldOwnerDead(PROJECT, closed.id);
    await recovery.recovery.resumeOnStartup();
    expect(getSpecRevalidation(PROJECT)).toBeUndefined();
    expect(recovery.followups).toHaveLength(0);
  });

  it('removes a completed job that has no session to notify', async () => {
    const closed = await createTaskWithMetadata('Closed batch without a session', {
      status: 'complete', spec_change_batch: { state: 'published' },
    }, PROJECT);
    const jobId = 'job-no-session';
    const file = jobFile(jobId);
    mkdirSync(specRecoveryJobDir(), { recursive: true });
    const now = Math.floor(Date.now() / 1000);
    writeFileSync(file, JSON.stringify({
      version: 1,
      id: jobId,
      sessionId: '',
      collection: PROJECT,
      requestId: closed.id,
      messageTarget: `project:${PROJECT}`,
      kind: 'project',
      batch: true,
      messageProposal: { id: jobId, requestId: closed.id, collection: PROJECT, target: `project:${PROJECT}`, batch: true },
      inputs: { content: 'Closed batch input', evidence: 'Done.', approvedBy: 'tester', channel: 'dsh-approval-prompt' },
      published: {
        requestId: closed.id, collection: PROJECT, target: 'project',
        revisionId: 'spec-rev-no-session', sequence: 2, approvalId: 'approval-no-session',
      },
      status: 'running',
      progress: { completed: 1, total: 1 },
      notification: 'pending',
      owner: { pid: DEAD_PID, host: LOCK_HOST },
      createdAt: now,
      updatedAt: now,
    }));
    const recovery = fakeRecovery();
    await recovery.recovery.resumeOnStartup();
    expect(recovery.followups).toHaveLength(0);
    expect(jobFiles()).toEqual([]);
    expect((await getTask(closed.id))?.metadata.status).toBe('complete');
  });

  it('retries an interrupted baseline approval and notifies once', async () => {
    const project = 'project-yapa';
    const installed = await installBaselineProjectSpec(project);
    const content = setBody(installed.revision.content, 'SCOPE-2', 'Clarified baseline scope rule.');
    const created = await createSpecChangeRequest({
      project,
      target: 'baseline',
      clauses: ['SCOPE-2'],
      title: 'Clarify baseline scope',
      reason: 'Make the baseline scope rule explicit.',
      source: 'test:baseline-recovery',
      generatedEdits: [{ clauseId: 'SCOPE-2', action: 'replace', content: 'Clarified baseline scope rule.' }],
    });
    const blocker = await createTaskWithMetadata('Temporary open dependency', {
      status: 'pending', ...DOR,
    }, project);
    await addDependency(created.batchId, blocker.id);
    const built = await buildSpecProposal(
      { request_id: created.batchId, content, evidence: 'Owner decided the baseline scope wording.' },
      { freeze: true, owner: SESSION },
    );
    if (!built.ok) throw new Error(built.reason);
    const proposal = { ...built.proposal, sessionId: SESSION };
    const proposals: SpecProposals = new Map([[proposal.id, proposal]]);
    const decisions: SpecProposalDecisions = new Map();
    const live = fakeRecovery();
    const decided = await decideSpecProposal(proposals, decisions, {
      session: SESSION, id: proposal.id, action: 'approve',
    }, undefined, live.recovery);
    expect(decided).toMatchObject({ status: 200, body: { baseline: true, requestCompleted: false } });
    await waitFor(() => proposal.approval?.state === 'failed');
    expect((await getTask(created.batchId))?.metadata).toMatchObject({
      status: 'verifying', spec_change_batch: { target: 'baseline', state: 'published' },
    });
    const file = jobFile(proposal.id);
    await waitFor(() => {
      try { return JSON.parse(readFileSync(file, 'utf8')).status === 'failed'; } catch { return false; }
    });
    await removeDependency(created.batchId, blocker.id);
    const job = JSON.parse(readFileSync(file, 'utf8'));
    job.owner.pid = DEAD_PID;
    writeFileSync(file, JSON.stringify(job));

    const recovered = fakeRecovery();
    await recovered.recovery.resumeOnStartup();
    expect(recovered.followups).toHaveLength(1);
    const text = recovered.followups[0].content
      .filter((block: any) => block.type === 'text')
      .map((block: any) => block.text).join('');
    expect(text).toContain('baseline spec proposal');
    expect(text).toContain(`batch ${created.batchId} closed`);
    expect((await getTask(created.batchId))?.metadata.status).toBe('complete');
    expect(existsSync(file)).toBe(false);
  });
});
