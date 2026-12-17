import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createConfig,
  createLocalStore,
  createTaskWithMetadata,
  getActiveProjectSpec,
  getProjectSpecApproval,
  installBaselineProjectSpec,
  resetConfig,
  resetStore,
  setConfig,
  setHostLLMCaller,
  setStore,
  type TaskSpecCheck,
} from '@yapa/core';
import { SPEC_PUBLISH_CHANNEL, SPEC_PUBLISH_TOOL, registerSpecPublish } from './spec-publish.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-dsh-spec-publish-'));
  setConfig(createConfig({
    YAPA_SYNC_HEALTH_FILE: join(dir, 'sync-health.json'),
    YAPA_SCOPE_FILE: join(dir, 'scope.json'),
    YAPA_LEASE_STATE_DIR: join(dir, 'leases'),
    YAPA_LOCAL_COORD_DIR: join(dir, 'coord'),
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

function check(revision: string): TaskSpecCheck {
  return {
    revision, outcome: 'needs-spec-change', clauses: ['SCOPE-2'],
    rationale: 'Needs a project-specific rule first.', assessor: 'agent:test', assessed_at: 1_800_000_000,
  };
}

/** A harness stand-in: event listeners, the tool registry and a per-session approval policy. */
function harness(policy: 'ask' | 'never' = 'ask') {
  const listeners = new Map<string, (...args: any[]) => any>();
  const tools = new Map<string, any>();
  const ctx = {
    on: (name: string, fn: any) => { listeners.set(name, fn); return () => listeners.delete(name); },
    tools: { register: (def: any) => { tools.set(def.name, def); return () => tools.delete(def.name); } },
    approval: { overrideOf: () => policy },
  };
  registerSpecPublish(ctx as any);
  const agent = { id: 'session-1', session: {} };
  return {
    preExecute: (args: unknown) => listeners.get('tools/pre-execute')!(
      { name: SPEC_PUBLISH_TOOL, arguments: args, agent }, async () => ({ kind: 'allow' }),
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
  const waiting = await createTaskWithMetadata('Add a project-specific behavior', {
    status: 'pending', ...DOR, spec_check: check(installed.revision.id),
  }, project);
  const requestId = waiting.metadata.spec_gate?.target as string;
  const content = `${installed.revision.content}\n### PROJECT-1 — Release wording {authority=human-only}\nRelease notes use the project's own terms.\n`;
  return { project, installed, requestId, content, args: { request_id: requestId, content, evidence: 'Owner decided the release wording rule.' } };
}

describe('spec publication through the harness approval prompt', () => {
  it('always asks, and the prompt says what the revision adds and who approves it', async () => {
    const { args, requestId } = await openRequest();
    const decision = await harness().preExecute(args);
    expect(decision.kind).toBe('ask');
    expect(decision.displayReason.en).toContain(`Request: ${requestId}`);
    expect(decision.displayReason.en).toContain('Adds: PROJECT-1 (Release wording)');
    expect(decision.displayReason.en).toContain('approved by tester');
  });

  it('refuses before asking when the request is invalid or the spec moved', async () => {
    const { args, installed } = await openRequest();
    const h = harness();
    expect((await h.preExecute({ ...args, request_id: 'missing-1' })).kind).toBe('deny');
    expect((await h.preExecute({ ...args, evidence: '' })).kind).toBe('deny');
    const stale = await h.preExecute({ ...args, expected_revision: `${installed.revision.id}-old` });
    expect(stale).toMatchObject({ kind: 'deny', reason: expect.stringContaining('re-read the spec') });
  });

  it('denies instead of allowing when the session never asks for approval', async () => {
    const { args } = await openRequest();
    const decision = await harness('never').preExecute(args);
    expect(decision).toMatchObject({ kind: 'deny', reason: expect.stringContaining('approval prompt') });
  });

  it('publishes only after the prompt for this exact call was answered allowed-once', async () => {
    const { args, project, installed, requestId, content } = await openRequest();
    setHostLLMCaller(async () => JSON.stringify({ outcome: 'conforms', clauses: ['SCOPE-2'], rationale: 'Fits now.' }));
    const h = harness();
    await h.answer('call-1', 'allowed-once');
    const result = await h.execute(args, 'call-1');
    expect(result.summary).toContain('approved by tester in the approval prompt');

    const active = await getActiveProjectSpec(project);
    expect(active).toMatchObject({ content, origin: 'human-approved' });
    expect(await getProjectSpecApproval(project, active!.approvalId!)).toMatchObject({
      approvedBy: 'tester', channel: SPEC_PUBLISH_CHANNEL, parentRevisionId: installed.revision.id, requestId,
    });
  });

  it('fails closed without an approved answer: nothing is published', async () => {
    const { args, project, installed } = await openRequest();
    const h = harness();
    // Reached execution without any prompt (e.g. another listener allowed it).
    await expect(h.execute(args, 'call-none')).rejects.toThrow(/not approved in the approval prompt/);
    // The person rejected it.
    await h.answer('call-rejected', 'rejected');
    await expect(h.execute(args, 'call-rejected')).rejects.toThrow(/not approved/);
    // An approval for another tool, or another call, does not carry over.
    await h.answer('call-other-tool', 'allowed-once', 'yapa_task_delete');
    await expect(h.execute(args, 'call-other-tool')).rejects.toThrow(/not approved/);
    await h.answer('call-a', 'allowed-once');
    await expect(h.execute(args, 'call-b')).rejects.toThrow(/not approved/);
    expect((await getActiveProjectSpec(project))?.id).toBe(installed.revision.id);
  });

  it('uses one approval for one publication only', async () => {
    const { args } = await openRequest();
    setHostLLMCaller(async () => JSON.stringify({ outcome: 'conforms', clauses: ['SCOPE-2'], rationale: 'Fits now.' }));
    const h = harness();
    await h.answer('call-1', 'allowed-once');
    await h.execute(args, 'call-1');
    await expect(h.execute(args, 'call-1')).rejects.toThrow(/not approved/);
  });
});
