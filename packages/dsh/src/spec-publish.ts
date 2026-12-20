/**
 * Human spec approval through the harness approval prompt.
 *
 * Two steps. An agent first proposes a revision with `yapa_spec_propose`: YAPA
 * diffs it against the active revision it reads itself and shows that before
 * and after in the session (a diff card), so the person reviews the change
 * where they read everything else. Then `yapa_spec_publish` names that
 * proposal, and the person approves it in DSH's own approval prompt, the same
 * human-only channel that gates file access, deletes and sandbox escalations.
 * The prompt only asks for the approval and identifies the proposal; it does
 * not carry the diff. An agent can request that prompt but cannot answer it.
 * A proposal is bound to the exact parent revision, content and evidence it
 * showed: if the active revision moved since, publishing is refused.
 *
 * Three layers, so the tool fails closed:
 * 1. `tools/pre-execute` always returns `ask` for this tool (or `deny` when the
 *    request is invalid, or when the session's policy skips prompts: a spec
 *    approval always needs the person's answer).
 * 2. `approval/request` records the call id only when the prompt for this tool
 *    and this call is answered `allowed-once`.
 * 3. `execute` publishes only when its own call id was recorded; any other path
 *    to execution (a listener earlier in the waterfall allowing it, a missing
 *    approval service) publishes nothing.
 *
 * The published revision is human-approved with the local YAPA user as the
 * approver and the `dsh-approval-prompt` channel. Limit: the prompt result does
 * not say who answered it, so an automatic answerer the person configured
 * would count as the person.
 *
 * @module yapa/spec-publish
 */
import { createHash } from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { withSyncOnWrite } from './sync-on-write.js';
import type {} from '@deepseek-ai/dsh-user-approval';
import {
  analyzeSpecRevision,
  baselineDerivedClauseIds,
  checkProjectRevisionContent,
  getActiveProjectSpec,
  getConfig,
  getTask,
  isTaskClosed,
  parseSpecClauses,
  projectRevisionIssueMessage,
  publishHumanSpecChange,
  rebaseSpecChangeRequest,
  recordedSpecChangeTarget,
  specChangeApprovalHeading,
  specChangeTargetPlainText,
  type SpecChangeTarget,
} from '@yapa/core';
import { effectivePolicy } from './approval-gate.js';
import { SPEC_APPROVAL_CHANNEL } from './spec-route.js';

export const SPEC_PUBLISH_TOOL = 'yapa_spec_publish';
export const SPEC_PROPOSE_TOOL = 'yapa_spec_propose';
export const SPEC_PUBLISH_CHANNEL = 'dsh-approval-prompt';

const MAX_CONTENT_CHARS = 200_000;
const MAX_EVIDENCE_CHARS = 2000;
/** Proposals kept in this process; older ones are dropped and must be proposed again. */
const MAX_PROPOSALS = 50;

const text = (t: string): ContentBlock[] => [{ type: 'text', text: t }];

/** A revision the person was shown in the session, waiting for their approval. */
export interface SpecProposal {
  id: string;
  requestId: string;
  collection: string;
  target: SpecChangeTarget;
  parentRevisionId: string;
  parentSequence: number;
  before: string;
  content: string;
  evidence: string;
  /** One line naming what the revision adds, changes and removes. */
  changeLine: string;
  /** DSH session that proposed it; its composer shows the diff until it is published, rejected or dismissed. */
  sessionId?: string;
}

/**
 * Client route for the composer card: GET ?session= lists a session's pending
 * proposals; POST { session, id, action } approves ('approve'), rejects
 * ('reject') or dismisses ('dismiss') one. Like the task card's approval
 * route, it is a Web connection route only (no agent tool calls it), the
 * approver is the local YAPA user and the channel is fixed here.
 */
export const SPEC_PROPOSALS_PATH = '/api/yapa.spec-proposals';

/** What the session's composer card shows for one pending proposal. */
export interface SpecProposalView {
  id: string;
  requestId: string;
  collection: string;
  parentRevisionId: string;
  changeLine: string;
  before: string;
  after: string;
  /** The session that made the proposal; a task card can show and act on it from any session. */
  sessionId?: string;
}

function proposalView(p: SpecProposal): SpecProposalView {
  return {
    id: p.id, requestId: p.requestId, collection: p.collection, parentRevisionId: p.parentRevisionId,
    changeLine: p.changeLine, before: p.before, after: p.content,
    ...(p.sessionId ? { sessionId: p.sessionId } : {}),
  };
}

/** Pending proposals for one session, newest first. */
export function proposalsForSession(proposals: SpecProposals, sessionId: string): SpecProposalView[] {
  return [...proposals.values()].filter(p => p.sessionId === sessionId).reverse().map(proposalView);
}

/** Pending proposals for one spec-change request, whichever session made them, newest first. */
export function proposalsForRequest(proposals: SpecProposals, requestId: string): SpecProposalView[] {
  return [...proposals.values()].filter(p => p.requestId === requestId).reverse().map(proposalView);
}

/** Resolve a proposals listing query: request-scoped, session-scoped, or both narrowed to their intersection. */
export function proposalsForQuery(
  proposals: SpecProposals,
  query: { session?: string; request?: string },
): SpecProposalView[] {
  const session = query.session?.trim();
  const requestId = query.request?.trim();
  if (requestId && session) {
    return proposalsForRequest(proposals, requestId).filter(p => p.sessionId === session);
  }
  if (requestId) return proposalsForRequest(proposals, requestId);
  return session ? proposalsForSession(proposals, session) : [];
}

export type SpecProposals = Map<string, SpecProposal>;

/** What the person decided on the composer card, so a later publish call explains instead of asking again. */
export type SpecProposalDecisions = Map<string, { action: 'approved' | 'rejected'; revision?: string }>;

interface ProposeArgs {
  request_id?: unknown;
  content?: unknown;
  evidence?: unknown;
  expected_revision?: unknown;
}

function parseArgs<T extends object>(raw: unknown): Partial<T> {
  if (typeof raw === 'string') {
    try { return JSON.parse(raw) as Partial<T>; } catch { return {}; }
  }
  return raw && typeof raw === 'object' ? raw as Partial<T> : {};
}

/** Validate a proposed revision and diff it against the active one, or say why not. */
export async function buildSpecProposal(raw: unknown): Promise<{ ok: true; proposal: SpecProposal } | { ok: false; reason: string }> {
  const args = parseArgs<ProposeArgs>(raw);
  const requestId = typeof args.request_id === 'string' ? args.request_id.trim() : '';
  const content = typeof args.content === 'string' ? args.content : '';
  const evidence = typeof args.evidence === 'string' ? args.evidence.trim() : '';
  if (!requestId || !content.trim() || !evidence) {
    return { ok: false, reason: 'request_id, content and evidence are required' };
  }
  if (content.length > MAX_CONTENT_CHARS) return { ok: false, reason: 'the spec content is too large' };
  if (evidence.length > MAX_EVIDENCE_CHARS) return { ok: false, reason: `evidence must be at most ${MAX_EVIDENCE_CHARS} characters` };

  const task = await getTask(requestId);
  if (!task) return { ok: false, reason: `spec-change request ${requestId} was not found` };
  if (!task.metadata.spec_change_request) return { ok: false, reason: `${requestId} is not a spec-change request` };
  if (isTaskClosed(task.metadata) || task.metadata.resolution || task.metadata.closed_at) {
    return { ok: false, reason: `spec-change request ${requestId} is already closed` };
  }
  const active = await getActiveProjectSpec(task.collection);
  if (!active) return { ok: false, reason: `no project spec is installed for ${task.collection}` };
  const expected = typeof args.expected_revision === 'string' ? args.expected_revision.trim() : '';
  if (expected && expected !== active.id) {
    return { ok: false, reason: `the active revision is ${active.id}, not ${expected}; re-read the spec and propose again` };
  }
  const change = analyzeSpecRevision(active.content, content);
  const changed = change.addedClauseIds.length + change.changedClauseIds.length + change.removedClauseIds.length;
  if (!changed && !change.nonClauseChanged) return { ok: false, reason: 'the proposed content is the same as the active revision' };
  const baselineIds = await baselineDerivedClauseIds(task.collection);
  const issues = checkProjectRevisionContent(active.content, content, baselineIds);
  if (issues.length) return { ok: false, reason: projectRevisionIssueMessage(issues[0]) };
  // The request may predate the active revision. Spec-change tasks carry
  // generation instructions, so re-base the request rather than refusing a
  // proposal that was generated against the current spec.
  await rebaseSpecChangeRequest(requestId);
  const target = recordedSpecChangeTarget(task.metadata.spec_change_request, task.collection);
  const titles = new Map([...parseSpecClauses(active.content), ...parseSpecClauses(content)].map(c => [c.id, c.title]));
  const list = (ids: string[]) => ids.map(id => (titles.get(id) ? `${id} (${titles.get(id)})` : id)).join(', ') || 'none';
  const baselineSet = new Set(baselineIds);
  const baselineTouched = [...new Set([
    ...change.addedClauseIds,
    ...change.changedClauseIds,
    ...change.removedClauseIds,
  ])].filter(id => baselineSet.has(id));
  const changeLine = [
    `Changes: ${list(change.changedClauseIds)}.`,
    `Adds: ${list(change.addedClauseIds)}.`,
    `Removes: ${list(change.removedClauseIds)}.`,
    ...(change.authorityChangedClauseIds.length ? [`Authority markers change on: ${change.authorityChangedClauseIds.join(', ')}.`] : []),
    ...(change.nonClauseChanged ? ['Text outside clauses changes too.'] : []),
    `Baseline-derived clauses: ${baselineTouched.length ? baselineTouched.join(', ') : 'unchanged'}.`,
  ].join(' ');
  const id = `spec-proposal-${createHash('sha256').update([requestId, active.id, content, evidence].join('\u0000')).digest('hex').slice(0, 12)}`;
  return {
    ok: true,
    proposal: {
      id, requestId, collection: task.collection, target, parentRevisionId: active.id, parentSequence: active.sequence,
      before: active.content, content, evidence, changeLine,
    },
  };
}

/** The approval prompt for publishing a proposal, or why the call is refused before asking. */
export async function describeSpecPublish(
  raw: unknown, proposals: SpecProposals, decisions: SpecProposalDecisions = new Map(),
): Promise<{ ok: true; summary: string; proposal: SpecProposal } | { ok: false; reason: string }> {
  const args = parseArgs<{ proposal_id: unknown }>(raw);
  const proposalId = typeof args.proposal_id === 'string' ? args.proposal_id.trim() : '';
  if (!proposalId) return { ok: false, reason: `proposal_id is required: propose the revision with ${SPEC_PROPOSE_TOOL} first` };
  const decided = decisions.get(proposalId);
  if (decided?.action === 'approved') return { ok: false, reason: `the person already approved ${proposalId} on the card; revision ${decided.revision} is published` };
  if (decided?.action === 'rejected') return { ok: false, reason: `the person rejected ${proposalId} on the card` };
  const proposal = proposals.get(proposalId);
  if (!proposal) {
    return { ok: false, reason: `proposal ${proposalId} is not known in this DSH process (proposals end with a restart); propose it again with ${SPEC_PROPOSE_TOOL}` };
  }
  // Re-check against the store: the request may have closed or the spec moved since the person saw the diff.
  const fresh = await buildSpecProposal({
    request_id: proposal.requestId, content: proposal.content, evidence: proposal.evidence, expected_revision: proposal.parentRevisionId,
  });
  if (!fresh.ok) return { ok: false, reason: `${fresh.reason} (proposal ${proposalId} no longer matches; propose again)` };
  if (!getConfig().USERNAME.trim()) return { ok: false, reason: 'a YAPA user identity is required to approve a spec change' };
  const summary = [
    specChangeApprovalHeading(proposal.target, proposal.collection),
    `Approve publishing ${proposal.id} for ${proposal.collection} as ${getConfig().USERNAME}? Replacing revision ${proposal.parentRevisionId} (sequence ${proposal.parentSequence}). ${proposal.changeLine}`,
    'The before/after diff is shown above the message box in this session. Approve only if you have reviewed it there.',
  ].join('\n');
  return { ok: true, summary, proposal };
}

/**
 * Register the gate, the approval observer and both tools. Returns a disposer.
 * `approvals` and `proposals` are exposed for tests; production uses its own.
 */
export function registerSpecPublish(
  ctx: Context,
  onRegister?: (name: string) => void,
  approvals: Set<string> = new Set(),
  proposals: SpecProposals = new Map(),
  decisions: SpecProposalDecisions = new Map(),
): () => void {
  const disposers: Array<() => void> = [];
  /** Publish call id -> the proposal its approval prompt asks about. */
  const asking = new Map<string, string>();

  disposers.push(ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name !== SPEC_PUBLISH_TOOL) return next();
    const described = await describeSpecPublish((exec as { arguments?: unknown }).arguments, proposals, decisions);
    if (!described.ok) return { kind: 'deny', reason: `YAPA spec approval refused: ${described.reason}` };
    const callId = (exec as { callId?: unknown }).callId;
    if (callId) asking.set(String(callId), described.proposal.id);
    if (effectivePolicy(ctx, exec as never) !== 'ask') {
      return {
        kind: 'deny',
        reason: 'YAPA spec approval needs your answer in the approval prompt, and this session does not ask for approvals. '
          + 'Approve the revision from a session that asks, or from the spec-change request task card.',
      };
    }
    return { kind: 'ask', reason: described.summary, displayReason: { en: described.summary } };
  }) as unknown as () => void);

  disposers.push(ctx.on('approval/request', async (req, next) => {
    const outcome = await next();
    if (req.toolName === SPEC_PUBLISH_TOOL && req.callId) {
      const callId = String(req.callId);
      if (outcome === 'allowed-once') approvals.add(callId);
      else {
        // Rejected: the person has seen and declined it; drop it so the composer card goes away.
        const proposalId = asking.get(callId);
        if (proposalId) proposals.delete(proposalId);
      }
      asking.delete(callId);
    }
    return outcome;
  }) as unknown as () => void);

  const propose = defineTool({
    name: SPEC_PROPOSE_TOOL,
    description:
      'Propose a project spec revision for an open spec-change request. Changes nothing itself: YAPA diffs the complete revised '
      + 'content against the active revision and shows the before/after diff on a card above the message box, where the '
      + 'person approves or rejects it. Then stop and let them decide; do not call '
      + `${SPEC_PUBLISH_TOOL} unless they ask for the approval prompt instead. `
      + 'Read the active spec first (yapa_project_spec) and pass the complete revised content.',
    parameters: {
      request_id: { type: 'string', required: true, description: 'The open spec-change request task (e.g. vuldin-750)' },
      content: { type: 'string', required: true, description: 'The complete revised spec text (not a diff)' },
      evidence: { type: 'string', required: true, description: 'Why this revision is right: the owner decisions and sources it records' },
      expected_revision: { type: 'string', description: 'The active revision id the content was written against; refused if the spec changed since' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          proposal_id: { type: 'string', required: true },
          collection: { type: 'string', required: true },
          parent_revision: { type: 'string', required: true },
          summary: { type: 'string', required: true },
          before: { type: 'string', required: true },
          after: { type: 'string', required: true },
        },
      },
      // The model gets the summary; the full before/after is for the session's diff card.
      render: (_args, v) => text(v.summary),
      presentationMeta: (_args, v) => ({ collection: v.collection, parent: v.parent_revision, before: v.before, after: v.after, summary: v.summary }),
    },
    async execute(args, exec) {
      const built = await buildSpecProposal(args);
      if (!built.ok) throw new Error(`YAPA spec proposal refused: ${built.reason}`);
      const sessionId = (exec as { agent?: { id?: unknown } } | undefined)?.agent?.id;
      const p: SpecProposal = { ...built.proposal, ...(sessionId ? { sessionId: String(sessionId) } : {}) };
      proposals.delete(p.id);
      proposals.set(p.id, p);
      while (proposals.size > MAX_PROPOSALS) proposals.delete(proposals.keys().next().value as string);
      return {
        proposal_id: p.id,
        collection: p.collection,
        parent_revision: p.parentRevisionId,
        summary: `Proposed ${p.id} for request ${p.requestId} — target: ${specChangeTargetPlainText(p.collection, p.target)}; against revision ${p.parentRevisionId}. ${p.changeLine} `
          + 'The person reviews the before/after diff on the card above the message box and approves or rejects it there; '
          + `stop and let them decide. Only if they ask for the approval prompt instead, call ${SPEC_PUBLISH_TOOL} with proposal_id "${p.id}".`,
        before: p.before,
        after: p.content,
      };
    },
    presentCall: args => ({ card: 'generic', title: `Propose a spec revision for ${args.request_id}`, kind: 'read' }),
    presentResult: (_args, result) => {
      const m = result.meta as { collection?: string; parent?: string; before?: string; after?: string } | undefined;
      if (result.isError || !m || typeof m.before !== 'string' || typeof m.after !== 'string') return undefined;
      return {
        card: 'diff',
        title: `Proposed change to ${m.collection}'s spec (before: ${m.parent}, after: proposed)`,
        diffs: [{ path: `${m.collection} spec`, oldText: m.before, newText: m.after }],
      };
    },
  });
  onRegister?.(propose.name);
  disposers.push(ctx.tools.register(withSyncOnWrite(propose)));

  const publish = defineTool({
    name: SPEC_PUBLISH_TOOL,
    description:
      `Publish a spec revision proposed with ${SPEC_PROPOSE_TOOL}, as approved by the person. The person reviews the `
      + 'before/after diff in the session and approves in the harness approval prompt; an agent can request approval but never give it. '
      + 'Refused when the proposal is unknown (proposals end with a DSH restart) or the active spec moved since it was proposed.',
    parameters: {
      proposal_id: { type: 'string', required: true, description: `The proposal_id returned by ${SPEC_PROPOSE_TOOL}` },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          summary: { type: 'string', required: true },
          revision: { type: 'string' },
        },
      },
      render: (_args, v) => text(v.summary),
    },
    async execute(args, exec) {
      const callId = String((exec as { callId?: unknown }).callId ?? '');
      if (!callId || !approvals.delete(callId)) {
        throw new Error('This spec revision was not approved in the approval prompt for this call; nothing was published.');
      }
      const described = await describeSpecPublish(args, proposals, decisions);
      if (!described.ok) throw new Error(`YAPA spec approval refused: ${described.reason}`);
      const p = described.proposal;
      const result = await publishHumanSpecChange(p.requestId, {
        content: p.content,
        evidence: p.evidence,
        approvedBy: getConfig().USERNAME,
        channel: SPEC_PUBLISH_CHANNEL,
      });
      proposals.delete(p.id);
      const rechecked = Array.isArray(result.rechecked) ? result.rechecked.length : 0;
      return {
        summary: `Published revision ${result.revision.id} (sequence ${result.revision.sequence}) of ${p.collection}'s spec for request ${p.requestId}, approved by ${getConfig().USERNAME} in the approval prompt. `
          + `Request completed: ${result.requestCompleted ? 'yes' : 'no'}; waiting tasks re-checked: ${rechecked}.`,
        revision: result.revision.id,
      };
    },
    presentCall: args => ({ card: 'generic', title: `Publish spec change ${args.proposal_id}`, kind: 'edit' }),
  });
  onRegister?.(publish.name);
  disposers.push(ctx.tools.register(withSyncOnWrite(publish)));

  registerProposalsRoute(ctx, proposals, decisions);

  return () => { for (const d of disposers.reverse()) d(); };
}

/** Approve, reject or dismiss one proposal from the composer card. */
export async function decideSpecProposal(
  proposals: SpecProposals, decisions: SpecProposalDecisions,
  input: { session?: unknown; id?: unknown; action?: unknown },
): Promise<{ status: number; body: Record<string, unknown> }> {
  const id = typeof input.id === 'string' ? input.id : '';
  const p = id ? proposals.get(id) : undefined;
  if (!p || typeof input.session !== 'string' || p.sessionId !== input.session) {
    return { status: 404, body: { error: 'This spec proposal is no longer pending.' } };
  }
  const action = input.action === 'approve' || input.action === 'reject' ? input.action : 'dismiss';
  if (action !== 'approve') {
    proposals.delete(p.id);
    if (action === 'reject') decisions.set(p.id, { action: 'rejected' });
    return { status: 200, body: { ok: true, action } };
  }
  const fresh = await buildSpecProposal({ request_id: p.requestId, content: p.content, evidence: p.evidence, expected_revision: p.parentRevisionId });
  if (!fresh.ok) return { status: 409, body: { error: `Not published: ${fresh.reason}. Ask the agent to propose it again.` } };
  const approvedBy = getConfig().USERNAME;
  if (!approvedBy.trim()) return { status: 409, body: { error: 'A YAPA user identity is required to approve a spec change.' } };
  try {
    const result = await publishHumanSpecChange(p.requestId, { content: p.content, evidence: p.evidence, approvedBy, channel: SPEC_APPROVAL_CHANNEL });
    proposals.delete(p.id);
    decisions.set(p.id, { action: 'approved', revision: result.revision.id });
    return {
      status: 200,
      body: {
        ok: true, action, revision: result.revision.id, sequence: result.revision.sequence, collection: p.collection,
        requestCompleted: result.requestCompleted, rechecked: Array.isArray(result.rechecked) ? result.rechecked.length : 0,
      },
    };
  } catch (error) {
    return { status: 409, body: { error: error instanceof Error ? error.message : 'Could not publish the revision.' } };
  }
}

/** The composer card's route: list a session's pending proposals, or decide one. */
function registerProposalsRoute(ctx: Context, proposals: SpecProposals, decisions: SpecProposalDecisions): void {
  const inject = (ctx as unknown as { inject?: (deps: string[], fn: (c: unknown) => void) => void }).inject;
  if (typeof inject !== 'function') return;
  inject.call(ctx, ['connection'], (connectionCtx) => {
    const connection = (connectionCtx as {
      connection: { fetch: { register(route: { path: string; methods: string[]; requestBody: 'buffered'; fetch(request: Request): Promise<Response> }): unknown } };
    }).connection;
    connection.fetch.register({
      path: SPEC_PROPOSALS_PATH,
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: async (request: Request) => {
        const headers = { 'cache-control': 'no-store' };
        if (request.method === 'POST') {
          let body: { session?: unknown; id?: unknown; action?: unknown } = {};
          try { body = await request.json() as typeof body; } catch { /* empty */ }
          const decided = await decideSpecProposal(proposals, decisions, body);
          return Response.json(decided.body, { status: decided.status, headers });
        }
        const params = new URL(request.url, 'http://localhost').searchParams;
        const session = params.get('session')?.trim().slice(0, 256);
        const requestId = params.get('request')?.trim().slice(0, 256);
        return Response.json({
          proposals: proposalsForQuery(proposals, { ...(session ? { session } : {}), ...(requestId ? { request: requestId } : {}) }),
        }, { headers });
      },
    });
  });
}
