/**
 * Pure text for the agent-targeted spec approval messages. Shared by the
 * browser notification path and the host recovery path so a completion
 * delivered after a DSH restart says the same thing.
 */
export interface SpecMessageProposal {
  id: string;
  requestId: string;
  collection: string;
  target?: string;
  batch?: boolean;
}

/** The message the session's agent receives after the person decides. */
export function specDecisionMessage(p: SpecMessageProposal, action: 'approve' | 'reject', body: any): string {
  if (action === 'reject') {
    return p.target === 'baseline'
      ? `[YAPA spec card] I rejected baseline spec proposal ${p.id} for request ${p.requestId}. Nothing was approved or published.`
      : `[YAPA spec card] I rejected spec proposal ${p.id} for request ${p.requestId} (${p.collection}'s own spec). Nothing was published.`;
  }
  const rechecked = typeof body?.rechecked === 'number'
    ? (p.target === 'baseline' || body?.baseline === true
      ? `; ${body.rechecked} waiting task${body.rechecked === 1 ? '' : 's'} re-checked`
      : `; ${body.rechecked} open task${body.rechecked === 1 ? '' : 's'} revalidated`)
    : '';
  const completed = body?.requestCompleted === true
    ? `; ${p.batch ? `batch ${p.requestId} closed` : `request ${p.requestId} completed`}`
    : '';
  const revalidating = body?.requestCompleted === false ? '; post-publication revalidation is still running' : '';
  const proceed = body?.requestCompleted === true ? ' — proceed' : '';
  if (p.target === 'baseline' || body?.baseline === true) {
    return `[YAPA spec card] I approved baseline spec proposal ${p.id}: approval ${body?.approvalId ?? body?.revision ?? '?'} recorded for ${p.collection}'s baseline spec change${completed}${rechecked}${revalidating}${proceed}.`;
  }
  return `[YAPA spec card] I approved spec proposal ${p.id}: published revision ${body?.revision ?? '?'}`
    + `${body?.sequence ? ` (sequence ${body.sequence})` : ''} of ${p.collection}'s own spec${completed}${rechecked}${revalidating}${proceed}.`;
}

/** The agent-targeted notice for a lost approval response that reconciled to a failed outcome. */
export function specApprovalFailureMessage(p: SpecMessageProposal, detail?: string): string {
  const explanation = typeof detail === 'string' && detail.trim() ? ` ${detail.trim()}` : '';
  const proposalLabel = p.target === 'baseline' ? 'baseline spec proposal' : 'spec proposal';
  return `[YAPA spec card] Approval of ${proposalLabel} ${p.id} for request ${p.requestId} did not complete; the request remains gated.${explanation}`;
}
