/**
 * Agent-targeted notifications for spec approvals.
 *
 * The approval response is UI-only and arrives before revalidation finishes.
 * A completion notification is sent only after the Host recorded the final
 * decision, and the shared dedupe keeps the task card and composer dock from
 * waking the same session twice for one published revision.
 */
import { fetchSpecProposalCompletion } from './spec-approval.js';
import { specApprovalFailureMessage, specDecisionMessage, type PendingSpecProposal } from './spec-diff.js';

export type SpecAgentNotifier = (sessionId: string, text: string) => Promise<void> | void;

const claimedCompletions = new Set<string>();

/** Send the one proceed message for a completed approval, at most once. */
export function notifySpecApprovalCompleted(
  proposal: PendingSpecProposal,
  notify: SpecAgentNotifier | undefined,
  body: any,
  fallbackSessionId?: string,
): Promise<boolean> {
  if (typeof notify !== 'function' || body?.requestCompleted !== true) return Promise.resolve(false);
  const sessionId = proposal.sessionId ?? fallbackSessionId;
  if (!sessionId) return Promise.resolve(false);
  const key = `${sessionId}\u0000${proposal.id}`;
  if (claimedCompletions.has(key)) return Promise.resolve(false);
  // Claim the completion before the notify call. The two surfaces and the
  // immediate and polled paths can race; a failed or partial notify must not
  // be replayed as a second proceed message for the same approval.
  claimedCompletions.add(key);
  return Promise.resolve()
    .then(() => notify(sessionId, specDecisionMessage(proposal, 'approve', body)))
    .then(() => true)
    .catch(() => false);
}

/**
 * Confirm the Host's completed decision, then send the one proceed message.
 * Returns the final body so a surface can update its notice with the
 * revalidation count. A missing decision means no success notification.
 */
export async function confirmSpecApprovalCompletion(
  proposal: PendingSpecProposal,
  notify: SpecAgentNotifier | undefined,
  fallbackSessionId?: string,
  options: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<{ body: any; notified: boolean } | null> {
  const decisionSession = proposal.sessionId ?? fallbackSessionId;
  if (!decisionSession) return null;
  const completion = await fetchSpecProposalCompletion({
    proposal,
    decisionSession,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
  if (!completion) return null;
  const notified = await notifySpecApprovalCompleted(
    proposal, notify, completion.body, fallbackSessionId,
  );
  return { body: completion.body, notified };
}

/** Tell the agent a lost approval response resolved to failure, not success. */
export function notifySpecApprovalFailure(
  proposal: PendingSpecProposal,
  notify: SpecAgentNotifier | undefined,
  detail: string,
  fallbackSessionId?: string,
): Promise<boolean> {
  if (typeof notify !== 'function') return Promise.resolve(false);
  const sessionId = proposal.sessionId ?? fallbackSessionId;
  if (!sessionId) return Promise.resolve(false);
  return Promise.resolve(notify(sessionId, specApprovalFailureMessage(proposal, detail)))
    .then(() => true)
    .catch(() => false);
}
