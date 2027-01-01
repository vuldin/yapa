import { describe, expect, it, vi } from 'vitest';
import {
  confirmSpecApprovalCompletion,
  notifySpecApprovalCompleted,
  notifySpecApprovalFailure,
} from './spec-approval-notify.js';
import type { PendingSpecProposal } from './spec-diff.js';

function proposalFor(id: string, sessionId: string, batch = true): PendingSpecProposal {
  return {
    id, requestId: `batch-${id}`, collection: 'project-demo',
    target: 'project:project-demo', parentRevisionId: 'r1',
    changeLine: 'Changes: DEMO-1.', before: 'old', after: 'new',
    ...(batch ? { batch: true } : {}), sessionId,
  };
}

function reply(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as unknown as Response;
}

describe('spec approval agent notifications', () => {
  it('sends one proceed message for a completed approval and suppresses a repeat', async () => {
    const proposal = proposalFor('spec-proposal-notify-once', 'session-notify-once');
    const notify = vi.fn(async () => {});
    const body = {
      ok: true, action: 'approve', requestCompleted: true,
      revision: 'r9', sequence: 3, rechecked: 2,
    };
    expect(await notifySpecApprovalCompleted(proposal, notify, body, proposal.sessionId)).toBe(true);
    expect(await notifySpecApprovalCompleted(proposal, notify, body, proposal.sessionId)).toBe(false);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][0]).toBe('session-notify-once');
    expect(notify.mock.calls[0][1]).toContain('batch batch-spec-proposal-notify-once closed');
    expect(notify.mock.calls[0][1]).toContain('2 open tasks revalidated — proceed.');
  });

  it('sends once when two surfaces finish the same approval together', async () => {
    const proposal = proposalFor('spec-proposal-notify-concurrent', 'session-notify-concurrent');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const notify = vi.fn(() => gate);
    const body = { requestCompleted: true, revision: 'r10', sequence: 4, rechecked: 1 };
    const first = notifySpecApprovalCompleted(proposal, notify, body, proposal.sessionId);
    const second = notifySpecApprovalCompleted(proposal, notify, body, proposal.sessionId);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(notify).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, second]);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('does not replay a proceed message after a throwing notify attempt', async () => {
    const proposal = proposalFor('spec-proposal-notify-throws', 'session-notify-throws');
    const notify = vi.fn(async () => {
      throw new Error('agent offline');
    });
    const body = { requestCompleted: true, revision: 'r10a', sequence: 4, rechecked: 1 };
    expect(await notifySpecApprovalCompleted(proposal, notify, body, proposal.sessionId)).toBe(false);
    expect(await notifySpecApprovalCompleted(proposal, notify, body, proposal.sessionId)).toBe(false);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('uses request wording when the proposal is not a batch', async () => {
    const proposal = proposalFor('spec-proposal-notify-request', 'session-notify-request', false);
    const notify = vi.fn(async () => {});
    expect(await notifySpecApprovalCompleted(proposal, notify, {
      requestCompleted: true, revision: 'r10b', sequence: 4, rechecked: 1,
    }, proposal.sessionId)).toBe(true);
    expect(notify.mock.calls[0][1]).toContain('request batch-spec-proposal-notify-request completed');
    expect(notify.mock.calls[0][1]).not.toContain('batch batch-spec-proposal-notify-request closed');
  });

  it('does not wake the agent for an approval response that is still revalidating', async () => {
    const proposal = proposalFor('spec-proposal-notify-incomplete', 'session-notify-incomplete');
    const notify = vi.fn(async () => {});
    expect(await notifySpecApprovalCompleted(proposal, notify, {
      revision: 'r11', sequence: 4, requestCompleted: false, revalidation: 'running',
    }, proposal.sessionId)).toBe(false);
    expect(notify).not.toHaveBeenCalled();
  });

  it('confirms the Host decision before sending the proceed message', async () => {
    const proposal = proposalFor('spec-proposal-notify-confirm', 'session-notify-confirm');
    const fetchImpl = vi.fn(async (url: any) => {
      if (String(url).startsWith('api/yapa.spec-proposals?proposal=')) {
        return reply({
          proposal: null,
          decision: {
            action: 'approved', revision: 'r12', sequence: 4,
            requestCompleted: true, rechecked: 7, batch: true,
          },
        });
      }
      throw new Error(`unexpected ${String(url)}`);
    });
    const notify = vi.fn(async () => {});
    const completion = await confirmSpecApprovalCompletion(
      proposal, notify, proposal.sessionId, { fetchImpl: fetchImpl as any },
    );
    expect(completion).toMatchObject({
      notified: true,
      body: { revision: 'r12', requestCompleted: true, rechecked: 7 },
    });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][1]).toContain('7 open tasks revalidated — proceed.');
  });

  it('sends nothing when no completed decision exists', async () => {
    const proposal = proposalFor('spec-proposal-notify-missing', 'session-notify-missing');
    const fetchImpl = vi.fn(async () => reply({ proposal: null, decision: null }));
    const notify = vi.fn(async () => {});
    const completion = await confirmSpecApprovalCompletion(
      proposal, notify, proposal.sessionId, { fetchImpl: fetchImpl as any },
    );
    expect(completion).toBeNull();
    expect(notify).not.toHaveBeenCalled();
  });

  it('sends a distinct failure notice without blocking a later successful approval', async () => {
    const proposal = proposalFor('spec-proposal-notify-failure', 'session-notify-failure');
    const notify = vi.fn(async () => {});
    expect(await notifySpecApprovalFailure(
      proposal, notify, 'The approval connection was lost and the revision was not published.', proposal.sessionId,
    )).toBe(true);
    expect(notify).toHaveBeenCalledTimes(1);
    const failure = notify.mock.calls[0][1];
    expect(failure).toContain('did not complete; the request remains gated.');
    expect(failure).toContain('The approval connection was lost and the revision was not published.');
    expect(failure).not.toContain('proceed');

    expect(await notifySpecApprovalCompleted(proposal, notify, {
      requestCompleted: true, revision: 'r13', sequence: 5, rechecked: 1,
    }, proposal.sessionId)).toBe(true);
    expect(notify).toHaveBeenCalledTimes(2);
  });
});
