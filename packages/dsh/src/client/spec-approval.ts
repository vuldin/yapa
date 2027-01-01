/**
 * The browser-side spec approval request.
 *
 * The approval response is recorded on the Host before the post-publication
 * revalidation sweep finishes. A transport failure can still happen, so after
 * a failed or timed-out request this reconciles against the proposal/decision
 * record and the active spec, and reports what was attempted, how long it
 * took, whether the revision was published and what to do next.
 */
import type { PendingSpecProposal, SpecProposalApproval } from './spec-diff.js';

export const SPEC_DECISION_TIMEOUT_MS = 60_000;
const RECONCILE_TIMEOUT_MS = 10_000;

export interface ActiveSpecSummary {
  revision: string;
  sequence?: number;
  parentRevisionId?: string;
  requestId?: string;
  approvalId?: string;
  content?: string;
}

interface DecisionRecord {
  action?: string;
  revision?: string;
  baseline?: boolean;
  sequence?: number;
  collection?: string;
  requestId?: string;
  batch?: boolean;
  requestCompleted?: boolean;
  rechecked?: number;
}

export type SpecDecisionResult =
  | { kind: 'response'; body: any }
  | { kind: 'approved'; body: any; message: string; completed: boolean }
  | { kind: 'revalidating'; approval: SpecProposalApproval; message: string; body: any }
  | { kind: 'failed'; approval: SpecProposalApproval; message: string }
  | { kind: 'pending'; message: string }
  | { kind: 'unknown'; message: string };

export interface RequestSpecDecisionInput {
  sessionId: string;
  proposal: PendingSpecProposal;
  timeoutMs?: number;
  reconcileTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

interface DecisionFailure {
  kind: 'network' | 'timeout' | 'http' | 'invalid';
  detail: string;
  status?: number;
  serverMessage?: string;
}

interface ReconciledState {
  proposal: PendingSpecProposal | null;
  decision: DecisionRecord | null;
  activeSpec: ActiveSpecSummary | null;
  errors: string[];
}

class DecisionTimeoutError extends Error {}

function formatElapsed(ms: number): string {
  if (ms < 1000) return `${Math.max(1, Math.round(ms))} ms`;
  const seconds = Math.max(0, ms) / 1000;
  return seconds < 10 ? `${seconds.toFixed(1)}s` : `${Math.round(seconds)}s`;
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  return String(error);
}

function responseMessage(body: any): string | undefined {
  if (typeof body?.message === 'string' && body.message.trim()) return body.message.trim();
  if (typeof body?.error === 'string' && body.error.trim()) return body.error.trim();
  return undefined;
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch, url: string, init: RequestInit, timeoutMs: number,
): Promise<Response> {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller?.abort();
      reject(new DecisionTimeoutError('No response from the Host'));
    }, Math.max(1, timeoutMs));
  });
  try {
    return await Promise.race([
      fetchImpl(url, { ...init, ...(controller ? { signal: controller.signal } : {}) }),
      timeout,
    ]);
  } catch (error) {
    if (timedOut) throw new DecisionTimeoutError(`No response within ${formatElapsed(timeoutMs)}`);
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function readJsonWithTimeout(response: Response, timeoutMs: number): Promise<any> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DecisionTimeoutError('No complete response body')), Math.max(1, timeoutMs));
  });
  try {
    return await Promise.race([response.json(), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function reconcileState(
  input: RequestSpecDecisionInput,
  fetchImpl: typeof fetch,
  decisionSession: string,
  timeoutMs: number,
): Promise<ReconciledState> {
  const errors: string[] = [];
  let proposal: PendingSpecProposal | null = null;
  let decision: DecisionRecord | null = null;
  let activeSpec: ActiveSpecSummary | null = null;
  const query = new URLSearchParams({ proposal: input.proposal.id, session: decisionSession });
  try {
    const response = await fetchWithTimeout(
      fetchImpl,
      `api/yapa.spec-proposals?${query.toString()}`,
      { headers: { accept: 'application/json' } },
      timeoutMs,
    );
    if (!response.ok) {
      errors.push(`proposal lookup returned ${response.status}`);
    } else {
      const body = await response.json().catch(() => null) as { proposal?: PendingSpecProposal | null; decision?: DecisionRecord | null } | null;
      if (body && 'proposal' in body) proposal = body.proposal ?? null;
      if (body && 'decision' in body) decision = body.decision ?? null;
    }
  } catch (error) {
    errors.push(`proposal lookup failed: ${errorText(error)}`);
  }
  if (input.proposal.target !== 'baseline') {
    try {
      const response = await fetchWithTimeout(
        fetchImpl,
        `api/yapa.spec?collection=${encodeURIComponent(input.proposal.collection)}`,
        { headers: { accept: 'application/json' } },
        timeoutMs,
      );
      if (!response.ok) {
        errors.push(`spec lookup returned ${response.status}`);
      } else {
        const body = await response.json().catch(() => null) as { spec?: ActiveSpecSummary | null } | null;
        activeSpec = body?.spec ?? null;
      }
    } catch (error) {
      errors.push(`spec lookup failed: ${errorText(error)}`);
    }
  }
  return { proposal, decision, activeSpec, errors };
}

function decisionBody(proposal: PendingSpecProposal, decision: DecisionRecord, completed: boolean): any {
  const baseline = proposal.target === 'baseline' || decision.baseline === true;
  return {
    ok: true,
    action: 'approve',
    collection: proposal.collection,
    requestCompleted: completed,
    revalidation: completed ? 'complete' : 'running',
    ...(typeof decision.rechecked === 'number' ? { rechecked: decision.rechecked } : {}),
    ...(baseline
      ? { baseline: true, approvalId: decision.revision, revision: decision.revision }
      : {
        revision: decision.revision,
        ...(decision.sequence !== undefined ? { sequence: decision.sequence } : {}),
      }),
  };
}

/**
 * Read the final decision for a completed approval. Returns the notification
 * body only after the Host recorded the completed decision, so a caller cannot
 * mistake the earlier publish response for the end of revalidation.
 */
export async function fetchSpecProposalCompletion(input: {
  proposal: PendingSpecProposal;
  decisionSession: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<{ body: any } | null> {
  const fetchImpl = input.fetchImpl ?? (globalThis.fetch as typeof fetch);
  const timeoutMs = input.timeoutMs ?? RECONCILE_TIMEOUT_MS;
  const query = new URLSearchParams({ proposal: input.proposal.id, session: input.decisionSession });
  try {
    const response = await fetchWithTimeout(
      fetchImpl,
      `api/yapa.spec-proposals?${query.toString()}`,
      { headers: { accept: 'application/json' } },
      timeoutMs,
    );
    if (!response.ok) return null;
    const payload = await readJsonWithTimeout(response, timeoutMs) as { decision?: DecisionRecord | null } | null;
    const decision = payload?.decision;
    if (!decision || decision.action !== 'approved' || decision.requestCompleted === false) return null;
    return { body: decisionBody(input.proposal, decision, true) };
  } catch {
    return null;
  }
}

function approvalBody(proposal: PendingSpecProposal, approval: SpecProposalApproval, completed: boolean): any {
  const baseline = proposal.target === 'baseline' || approval.target === 'baseline';
  return {
    ok: true,
    action: 'approve',
    collection: proposal.collection,
    requestCompleted: completed,
    revalidation: completed ? 'complete' : 'running',
    ...(baseline
      ? { baseline: true, approvalId: approval.approvalId, revision: approval.approvalId }
      : {
        revision: approval.revisionId,
        ...(approval.sequence !== undefined ? { sequence: approval.sequence } : {}),
        ...(approval.approvalId ? { approvalId: approval.approvalId } : {}),
      }),
  };
}

function approvalFromActive(proposal: PendingSpecProposal, active: ActiveSpecSummary): SpecProposalApproval {
  return {
    target: proposal.target,
    state: 'revalidating',
    revisionId: active.revision,
    ...(active.sequence !== undefined ? { sequence: active.sequence } : {}),
    ...(active.approvalId ? { approvalId: active.approvalId } : {}),
  };
}

interface FailureMessageContext {
  proposal: PendingSpecProposal;
  elapsedMs: number;
  failure: DecisionFailure;
  state: ReconciledState;
  outcome: 'completed' | 'running' | 'failed' | 'pending' | 'rejected' | 'unknown';
  approval?: SpecProposalApproval;
  decision?: DecisionRecord;
  reason?: string;
}

function failureMessage(context: FailureMessageContext): string {
  const { proposal, elapsedMs, failure, outcome, approval, decision, state } = context;
  const attempted = `Approving spec proposal ${proposal.id} for ${proposal.collection}`;
  const elapsed = formatElapsed(elapsedMs);
  const header = failure.kind === 'timeout'
    ? `${attempted} timed out after ${elapsed} with no response.`
    : failure.kind === 'invalid'
      ? `${attempted} lost its response after ${elapsed}: ${failure.detail}.`
    : failure.kind === 'http'
      ? `${attempted} was refused after ${elapsed}: ${failure.serverMessage ?? failure.detail}.`
      : `${attempted} failed after ${elapsed}: ${failure.detail}.`;
  const baseline = proposal.target === 'baseline';
  const revision = approval?.revisionId ?? decision?.revision;
  const sequence = approval?.sequence ?? decision?.sequence;
  const label = `${revision ?? 'the new revision'}${sequence !== undefined ? ` (sequence ${sequence})` : ''}`;
  switch (outcome) {
    case 'completed': {
      if (baseline) {
        const id = approval?.approvalId ?? decision?.revision;
        return `${header} The baseline approval${id ? ` ${id}` : ''} was recorded and the request is complete. No retry is needed.`;
      }
      return `${header} The revision was published: ${label} is active and the request is complete. No retry is needed.`;
    }
    case 'running': {
      if (approval?.state === 'failed') {
        return baseline
          ? `${header} The baseline approval was recorded${approval.approvalId ? ` (${approval.approvalId})` : ''}, but post-publication checks failed: ${approval.error ?? 'unknown error'}. Retry on the card to finish the existing approval; it will not record a second approval.`
          : `${header} The revision was published: ${label} is active, but post-publication revalidation failed: ${approval.error ?? 'unknown error'}. Retry on the card to finish the existing approval; it will not publish a second revision.`;
      }
      return baseline
        ? `${header} The baseline approval was recorded${approval?.approvalId ? ` (${approval.approvalId})` : ''}; post-publication checks are still running. Wait for the card to finish and do not approve again.`
        : `${header} The revision was published: ${label} is active; post-publication revalidation is still running. Wait for the card to finish and do not approve again.`;
    }
    case 'failed':
      return baseline
        ? `${header} The baseline approval was recorded${approval?.approvalId ? ` (${approval.approvalId})` : ''}, but post-publication checks failed: ${approval?.error ?? 'unknown error'}. Retry on the card to finish the existing approval; it will not record a second approval.`
        : `${header} The revision was published: ${label} is active, but post-publication revalidation failed: ${approval?.error ?? 'unknown error'}. Retry on the card to finish the existing approval; it will not publish a second revision.`;
    case 'pending': {
      if (baseline) {
        return `${header} The baseline change was not approved; the proposal is still pending. Retry is safe.`;
      }
      const active = state.activeSpec;
      const activeLabel = active ? `${active.revision}${active.sequence !== undefined ? ` (sequence ${active.sequence})` : ''}` : 'unchanged';
      return `${header} The revision was not published; the active spec is still ${activeLabel}. Retry the approval; it is safe.`;
    }
    case 'rejected':
      return `${header} The proposal was rejected and nothing was published; there is no approval to retry.`;
    default: {
      const detail = state.errors.length ? ` (${state.errors.join('; ')})` : '';
      return `${header} I could not confirm whether the revision was published${detail}. Refresh the spec and the batch before retrying; a retry will not publish a second revision.`;
    }
  }
}

function reconciledResult(
  input: RequestSpecDecisionInput,
  elapsedMs: number,
  failure: DecisionFailure,
  state: ReconciledState,
): SpecDecisionResult {
  const proposal = input.proposal;
  const decision = state.decision;
  if (decision?.action === 'approved' && decision.requestCompleted !== false) {
    const body = decisionBody(proposal, decision, true);
    return {
      kind: 'approved',
      body,
      completed: true,
      message: failureMessage({
        proposal, elapsedMs, failure, state, outcome: 'completed', decision,
        approval: {
          target: proposal.target,
          state: 'completed',
          ...(proposal.target === 'baseline'
            ? { approvalId: decision.revision }
            : { revisionId: decision.revision, ...(decision.sequence !== undefined ? { sequence: decision.sequence } : {}) }),
        },
      }),
    };
  }
  if (decision?.action === 'rejected') {
    return {
      kind: 'unknown',
      message: failureMessage({ proposal, elapsedMs, failure, state, outcome: 'rejected' }),
    };
  }
  const proposalApproval = state.proposal?.approval;
  if (proposalApproval) {
    const outcome = proposalApproval.state === 'failed' ? 'failed' : proposalApproval.state === 'completed' ? 'completed' : 'running';
    if (outcome === 'completed') {
      const body = approvalBody(proposal, proposalApproval, true);
      return {
        kind: 'approved',
        body,
        completed: true,
        message: failureMessage({ proposal, elapsedMs, failure, state, outcome: 'completed', approval: proposalApproval }),
      };
    }
    const body = approvalBody(proposal, proposalApproval, false);
    if (outcome === 'failed') {
      return {
        kind: 'failed',
        approval: proposalApproval,
        message: failureMessage({ proposal, elapsedMs, failure, state, outcome: 'failed', approval: proposalApproval, reason: proposalApproval.error }),
      };
    }
    return {
      kind: 'revalidating',
      approval: proposalApproval,
      body,
      message: failureMessage({ proposal, elapsedMs, failure, state, outcome: 'running', approval: proposalApproval }),
    };
  }
  if (!state.proposal && proposal.target !== 'baseline') {
    const active = state.activeSpec;
    if (active) {
      if (
        active.revision !== proposal.parentRevisionId
        && active.requestId === proposal.requestId
        && active.content === proposal.after
      ) {
        const approval = approvalFromActive(proposal, active);
        const body = approvalBody(proposal, approval, false);
        return {
          kind: 'approved',
          body,
          completed: false,
          message: failureMessage({ proposal, elapsedMs, failure, state, outcome: 'running', approval }),
        };
      }
      if (active.revision === proposal.parentRevisionId) {
        return {
          kind: 'pending',
          message: failureMessage({ proposal, elapsedMs, failure, state, outcome: 'pending' }),
        };
      }
      return {
        kind: 'unknown',
        message: failureMessage({ proposal, elapsedMs, failure, state, outcome: 'unknown' }),
      };
    }
  }
  if (state.proposal && !state.proposal.approval) {
    const active = state.activeSpec;
    if (active && active.revision !== proposal.parentRevisionId) return {
      kind: 'unknown',
      message: failureMessage({ proposal, elapsedMs, failure, state, outcome: 'unknown' }),
    };
    return {
      kind: 'pending',
      message: failureMessage({ proposal, elapsedMs, failure, state, outcome: 'pending' }),
    };
  }
  return {
    kind: 'unknown',
    message: failureMessage({ proposal, elapsedMs, failure, state, outcome: 'unknown' }),
  };
}

/**
 * Send one human approval request and, if its HTTP response is lost, reconcile
 * the proposal/decision state and the published spec revision.
 */
export async function requestSpecDecision(input: RequestSpecDecisionInput): Promise<SpecDecisionResult> {
  const fetchImpl = input.fetchImpl ?? (globalThis.fetch as typeof fetch);
  const now = input.now ?? (() => Date.now());
  const started = now();
  const decisionSession = input.proposal.sessionId ?? input.sessionId;
  const timeoutMs = input.timeoutMs ?? SPEC_DECISION_TIMEOUT_MS;
  let response: Response | undefined;
  let body: any;
  let failure: DecisionFailure | undefined;
  let responseOk = false;
  try {
    response = await fetchWithTimeout(
      fetchImpl,
      'api/yapa.spec-proposals',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session: decisionSession, id: input.proposal.id, action: 'approve' }),
      },
      timeoutMs,
    );
    try {
      body = await readJsonWithTimeout(response, timeoutMs);
    } catch {
      body = undefined;
    }
    if (!response.ok) {
      failure = {
        kind: 'http',
        detail: `HTTP ${response.status}`,
        status: response.status,
        serverMessage: responseMessage(body) ?? `HTTP ${response.status}`,
      };
    } else if (!body || typeof body !== 'object' || body.ok !== true) {
      failure = {
        kind: 'invalid',
        detail: 'The Host returned an incomplete or unreadable approval response',
      };
    } else {
      responseOk = true;
    }
  } catch (error) {
    if (error instanceof DecisionTimeoutError) {
      failure = { kind: 'timeout', detail: error.message };
    } else {
      failure = { kind: 'network', detail: errorText(error) };
    }
  }
  if (responseOk) return { kind: 'response', body };
  const elapsedMs = Math.max(0, now() - started);
  const state = await reconcileState(
    input, fetchImpl, decisionSession,
    input.reconcileTimeoutMs ?? Math.min(timeoutMs, RECONCILE_TIMEOUT_MS),
  );
  return reconciledResult(input, elapsedMs, failure ?? { kind: 'network', detail: 'request failed' }, state);
}
