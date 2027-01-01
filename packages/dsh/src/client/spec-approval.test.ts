import { describe, expect, it, vi } from 'vitest';
import { fetchSpecProposalCompletion, requestSpecDecision } from './spec-approval.js';
import type { PendingSpecProposal } from './spec-diff.js';

function reply(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

const proposal: PendingSpecProposal = {
  id: 'spec-proposal-1',
  requestId: 'batch-1',
  collection: 'project-demo',
  target: 'project:project-demo',
  parentRevisionId: 'r1',
  changeLine: 'Changes: DEMO-1.',
  before: 'old',
  after: 'new',
  sessionId: 'session-1',
};

function proposalState(
  p: PendingSpecProposal,
  approval?: NonNullable<PendingSpecProposal['approval']>,
): PendingSpecProposal {
  return { ...p, ...(approval ? { approval } : {}) };
}

describe('browser spec approval', () => {
  it('returns the recorded approval response without waiting for revalidation', async () => {
    const fetchImpl = vi.fn(async (url: any, init?: any) => {
      if (String(url) === 'api/yapa.spec-proposals' && init?.method === 'POST') {
        return reply({
          ok: true, action: 'approve', revision: 'r2', sequence: 2,
          requestCompleted: false, revalidation: 'running',
        });
      }
      throw new Error(`unexpected ${String(url)}`);
    });
    const result = await requestSpecDecision({ sessionId: 'session-1', proposal, fetchImpl: fetchImpl as any });
    expect(result).toMatchObject({
      kind: 'response',
      body: { revision: 'r2', requestCompleted: false, revalidation: 'running' },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('reconciles a lost connection to a published, still-revalidating revision', async () => {
    const running = proposalState(proposal, {
      target: 'project:project-demo', state: 'revalidating', revisionId: 'r2', sequence: 2, approvalId: 'approval-2',
    });
    const fetchImpl = vi.fn(async (url: any, init?: any) => {
      if (String(url) === 'api/yapa.spec-proposals' && init?.method === 'POST') {
        throw new TypeError('Failed to fetch');
      }
      if (String(url).startsWith('api/yapa.spec-proposals?proposal=')) {
        return reply({ proposal: running, decision: null });
      }
      if (String(url).startsWith('api/yapa.spec?')) {
        return reply({ spec: { revision: 'r2', sequence: 2, requestId: 'batch-1' } });
      }
      throw new Error(`unexpected ${String(url)}`);
    });
    const times = [0, 12_000];
    const result = await requestSpecDecision({
      sessionId: 'session-1', proposal, fetchImpl: fetchImpl as any, now: () => times.shift() ?? 12_000,
    });
    expect(result.kind).toBe('revalidating');
    if (result.kind !== 'revalidating') return;
    expect(result.approval).toMatchObject({ state: 'revalidating', revisionId: 'r2', sequence: 2 });
    expect(result.message).toContain('Approving spec proposal spec-proposal-1 for project-demo failed after 12s: Failed to fetch.');
    expect(result.message).toContain('The revision was published: r2 (sequence 2) is active; post-publication revalidation is still running.');
    expect(result.message).toContain('do not approve again');
  });

  it('reports a completed approval even when the response was lost', async () => {
    const fetchImpl = vi.fn(async (url: any, init?: any) => {
      if (String(url) === 'api/yapa.spec-proposals' && init?.method === 'POST') {
        throw new TypeError('Failed to fetch');
      }
      if (String(url).startsWith('api/yapa.spec-proposals?proposal=')) {
        return reply({
          proposal: null,
          decision: {
            action: 'approved', revision: 'r2', sequence: 2,
            collection: 'project-demo', requestId: 'batch-1', sessionId: 'session-1',
            requestCompleted: true, rechecked: 4, batch: true,
          },
        });
      }
      if (String(url).startsWith('api/yapa.spec?')) {
        return reply({ spec: { revision: 'r2', sequence: 2, requestId: 'batch-1' } });
      }
      throw new Error(`unexpected ${String(url)}`);
    });
    const times = [0, 5_000];
    const result = await requestSpecDecision({
      sessionId: 'session-1', proposal, fetchImpl: fetchImpl as any, now: () => times.shift() ?? 5_000,
    });
    expect(result.kind).toBe('approved');
    if (result.kind !== 'approved') return;
    expect(result.completed).toBe(true);
    expect(result.body).toMatchObject({
      revision: 'r2', requestCompleted: true, revalidation: 'complete', rechecked: 4,
    });
    expect(result.message).toContain('Approving spec proposal spec-proposal-1 for project-demo failed after 5.0s: Failed to fetch.');
    expect(result.message).toContain('The revision was published: r2 (sequence 2) is active and the request is complete. No retry is needed.');
  });

  it('reads the final completed decision with its rechecked count', async () => {
    const fetchImpl = vi.fn(async (url: any) => {
      if (String(url).startsWith('api/yapa.spec-proposals?proposal=')) {
        return reply({
          proposal: null,
          decision: {
            action: 'approved', revision: 'r2', sequence: 2,
            collection: 'project-demo', requestId: 'batch-1', sessionId: 'session-1',
            requestCompleted: true, rechecked: 5, batch: true,
          },
        });
      }
      throw new Error(`unexpected ${String(url)}`);
    });
    const completion = await fetchSpecProposalCompletion({
      proposal, decisionSession: 'session-1', fetchImpl: fetchImpl as any,
    });
    expect(completion?.body).toMatchObject({
      action: 'approve', requestCompleted: true, revalidation: 'complete',
      revision: 'r2', sequence: 2, rechecked: 5,
    });
  });

  it('does not treat a decision that is still revalidating as the final outcome', async () => {
    const fetchImpl = vi.fn(async (url: any) => {
      if (String(url).startsWith('api/yapa.spec-proposals?proposal=')) {
        return reply({
          proposal: null,
          decision: {
            action: 'approved', revision: 'r2', sequence: 2,
            requestCompleted: false, rechecked: 0,
          },
        });
      }
      throw new Error(`unexpected ${String(url)}`);
    });
    const completion = await fetchSpecProposalCompletion({
      proposal, decisionSession: 'session-1', fetchImpl: fetchImpl as any,
    });
    expect(completion).toBeNull();
  });

  it('reconciles a lost connection to a failed approval', async () => {
    const failed = proposalState(proposal, {
      target: 'project:project-demo', state: 'failed', revisionId: 'r2', sequence: 2,
      approvalId: 'approval-2', error: 'Post-publication revalidation failed.',
    });
    const fetchImpl = vi.fn(async (url: any, init?: any) => {
      if (String(url) === 'api/yapa.spec-proposals' && init?.method === 'POST') {
        throw new TypeError('Failed to fetch');
      }
      if (String(url).startsWith('api/yapa.spec-proposals?proposal=')) {
        return reply({ proposal: failed, decision: null });
      }
      if (String(url).startsWith('api/yapa.spec?')) {
        return reply({ spec: { revision: 'r2', sequence: 2, requestId: 'batch-1' } });
      }
      throw new Error(`unexpected ${String(url)}`);
    });
    const times = [0, 6_000];
    const result = await requestSpecDecision({
      sessionId: 'session-1', proposal, fetchImpl: fetchImpl as any, now: () => times.shift() ?? 6_000,
    });
    expect(result.kind).toBe('failed');
    if (result.kind !== 'failed') return;
    expect(result.message).toContain('post-publication revalidation failed: Post-publication revalidation failed.');
    expect(result.approval.state).toBe('failed');
  });

  it('does not mistake another revision for approval of a stale proposal', async () => {
    const fetchImpl = vi.fn(async (url: any, init?: any) => {
      if (String(url) === 'api/yapa.spec-proposals' && init?.method === 'POST') {
        return reply({ error: 'Not published: the request is closed.' }, 409);
      }
      if (String(url).startsWith('api/yapa.spec-proposals?proposal=')) {
        return reply({ proposal, decision: null });
      }
      if (String(url).startsWith('api/yapa.spec?')) {
        return reply({ spec: { revision: 'r2', sequence: 2, requestId: 'batch-1', content: 'different spec content' } });
      }
      throw new Error(`unexpected ${String(url)}`);
    });
    const times = [0, 3_000];
    const result = await requestSpecDecision({
      sessionId: 'session-1', proposal, fetchImpl: fetchImpl as any, now: () => times.shift() ?? 3_000,
    });
    expect(result.kind).toBe('unknown');
    expect(result.message).toContain('was refused after 3.0s: Not published: the request is closed.');
    expect(result.message).not.toContain('The revision was published');
    expect(result.message).not.toContain('post-publication revalidation is still running');
  });

  it('reconciles instead of reporting success when a 200 body is unreadable', async () => {
    const fetchImpl = vi.fn(async (url: any, init?: any) => {
      if (String(url) === 'api/yapa.spec-proposals' && init?.method === 'POST') {
        return {
          ok: true,
          status: 200,
          json: async () => { throw new SyntaxError('Unexpected end of JSON input'); },
        } as unknown as Response;
      }
      if (String(url).startsWith('api/yapa.spec-proposals?proposal=')) {
        return reply({ proposal, decision: null });
      }
      if (String(url).startsWith('api/yapa.spec?')) {
        return reply({ spec: { revision: 'r1', sequence: 1, requestId: 'batch-0' } });
      }
      throw new Error(`unexpected ${String(url)}`);
    });
    const times = [0, 4_000];
    const result = await requestSpecDecision({
      sessionId: 'session-1', proposal, fetchImpl: fetchImpl as any, now: () => times.shift() ?? 4_000,
    });
    expect(result.kind).toBe('pending');
    expect(result.message).toContain('lost its response after 4.0s');
    expect(result.message).toContain('incomplete or unreadable approval response');
    expect(result.message).toContain('The revision was not published');
  });

  it('names an approval refusal and why the revision was not published', async () => {
    const fetchImpl = vi.fn(async (url: any, init?: any) => {
      if (String(url) === 'api/yapa.spec-proposals' && init?.method === 'POST') {
        return reply({ error: 'Not published: the spec moved.' }, 409);
      }
      if (String(url).startsWith('api/yapa.spec-proposals?proposal=')) {
        return reply({ proposal, decision: null });
      }
      if (String(url).startsWith('api/yapa.spec?')) {
        return reply({ spec: { revision: 'r1', sequence: 1, requestId: 'batch-0' } });
      }
      throw new Error(`unexpected ${String(url)}`);
    });
    const times = [0, 2_500];
    const result = await requestSpecDecision({
      sessionId: 'session-1', proposal, fetchImpl: fetchImpl as any, now: () => times.shift() ?? 2_500,
    });
    expect(result.kind).toBe('pending');
    if (result.kind !== 'pending') return;
    expect(result.message).toContain('was refused after 2.5s: Not published: the spec moved.');
    expect(result.message).toContain('The revision was not published; the active spec is still r1 (sequence 1).');
    expect(result.message).toContain('Retry the approval; it is safe.');
  });

  it('reports a timed-out approval and the state it could confirm', async () => {
    const fetchImpl = vi.fn(async (url: any, init?: any) => {
      if (String(url) === 'api/yapa.spec-proposals' && init?.method === 'POST') {
        return new Promise<Response>(() => {});
      }
      if (String(url).startsWith('api/yapa.spec-proposals?proposal=')) {
        return reply({ proposal, decision: null });
      }
      if (String(url).startsWith('api/yapa.spec?')) {
        return reply({ spec: { revision: 'r1', sequence: 1, requestId: 'batch-0' } });
      }
      throw new Error(`unexpected ${String(url)}`);
    });
    const times = [0, 25];
    const result = await requestSpecDecision({
      sessionId: 'session-1', proposal, fetchImpl: fetchImpl as any, timeoutMs: 25,
      reconcileTimeoutMs: 100, now: () => times.shift() ?? 25,
    });
    expect(result.kind).toBe('pending');
    if (result.kind !== 'pending') return;
    expect(result.message).toContain('timed out after 25 ms with no response.');
    expect(result.message).toContain('The revision was not published; the active spec is still r1 (sequence 1).');
  });

  it('reports a recovery after a lost response for a baseline approval', async () => {
    const baseline = { ...proposal, target: 'baseline' };
    const fetchImpl = vi.fn(async (url: any, init?: any) => {
      if (String(url) === 'api/yapa.spec-proposals' && init?.method === 'POST') {
        throw new TypeError('Failed to fetch');
      }
      if (String(url).startsWith('api/yapa.spec-proposals?proposal=')) {
        return reply({
          proposal: null,
          decision: {
            action: 'approved', baseline: true, revision: 'baseline-spec-approval-1',
            collection: 'project-demo', requestId: 'batch-1', sessionId: 'session-1',
          },
        });
      }
      throw new Error(`unexpected ${String(url)}`);
    });
    const times = [0, 1_500];
    const result = await requestSpecDecision({
      sessionId: 'session-1', proposal: baseline, fetchImpl: fetchImpl as any, now: () => times.shift() ?? 1_500,
    });
    expect(result.kind).toBe('approved');
    if (result.kind !== 'approved') return;
    expect(result.body).toMatchObject({
      baseline: true, approvalId: 'baseline-spec-approval-1', revision: 'baseline-spec-approval-1', requestCompleted: true,
    });
    expect(result.message).toContain('The baseline approval baseline-spec-approval-1 was recorded and the request is complete.');
  });
});
