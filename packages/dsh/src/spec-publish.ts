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
  approveBaselineSpecChange,
  baselineDerivedClauseIds,
  checkProjectRevisionContent,
  createSpecChangeRequest,
  DEFAULT_PROJECT_SPEC_VERSION,
  getActiveProjectSpec,
  getConfig,
  getTask,
  isSpecChangeBatchTask,
  isSpecChangeProposalCurrent,
  isTaskClosed,
  materializeSpecChangeBatch,
  parseSpecClauses,
  prepareSpecChangeProposal,
  projectRevisionIssueMessage,
  publishHumanSpecChange,
  rebaseSpecChangeRequest,
  readSpecClauseEdits,
  recordedSpecChangeTarget,
  specChangeReference,
  specChangeApprovalHeading,
  specChangeTargetPlainText,
  withdrawSpecChangeItem,
  type SpecChangeTarget,
  type SpecRevalidationProgress,
  type SpecApprovalPublished,
} from '@yapa/core';
import { effectivePolicy } from './approval-gate.js';
import { SPEC_APPROVAL_CHANNEL } from './spec-route.js';
import type { SpecRecovery } from './spec-recovery.js';

export const SPEC_PUBLISH_TOOL = 'yapa_spec_publish';
export const SPEC_PROPOSE_TOOL = 'yapa_spec_propose';
export const SPEC_REQUEST_TOOL = 'yapa_spec_request';
export const SPEC_WITHDRAW_TOOL = 'yapa_spec_withdraw_item';
export const SPEC_PUBLISH_CHANNEL = 'dsh-approval-prompt';

const MAX_CONTENT_CHARS = 200_000;
const MAX_EVIDENCE_CHARS = 2000;
/** Proposals kept in this process; older ones are dropped and must be proposed again. */
const MAX_PROPOSALS = 50;

export interface SpecPublishRegistration {
  /** Durable approval-job owner and agent notifier; production passes one, tests may omit it. */
  recovery?: SpecRecovery;
}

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
  /** True when the proposal resolves a single-batch spec-change batch task. */
  batch?: boolean;
  /** Set once the person's approval is recorded; the proposal stays until revalidation finishes. */
  approval?: SpecProposalApproval;
}

export interface SpecProposalApproval {
  target: SpecChangeTarget;
  state: 'revalidating' | 'failed';
  revisionId?: string;
  approvalId?: string;
  sequence?: number;
  rollout?: 'not-offered' | 'offered';
  error?: string;
}

/**
 * Client route for the composer card: GET ?session= lists a session's pending
 * proposals; POST { session, id, action } approves ('approve'), rejects
 * ('reject') or dismisses ('dismiss') one. Like the task card's approval
 * route, it is a Web connection route only (no agent tool calls it), the
 * approver is the local YAPA user and the channel is fixed here.
 */
export const SPEC_PROPOSALS_PATH = '/api/yapa.spec-proposals';
export const SPEC_DIFF_PATH = '/api/yapa.task-spec-diff';

/** What the session's composer card shows for one pending proposal. */
export interface SpecProposalView {
  id: string;
  requestId: string;
  collection: string;
  target: SpecChangeTarget;
  /** True when the proposal resolves a single-batch spec-change batch task. */
  batch?: boolean;
  parentRevisionId: string;
  changeLine: string;
  before: string;
  after: string;
  /** The session that made the proposal; a task card can show and act on it from any session. */
  sessionId?: string;
  /** Live revalidation progress while this proposal is being approved. */
  progress?: SpecRevalidationProgress;
  /** Present after the approval is recorded, while post-publication revalidation continues. */
  approval?: SpecProposalApproval;
}

/** Live progress entries for approvals currently running, keyed by proposal id. */
export type SpecRevalidationProgressMap = Map<string, SpecRevalidationProgress>;

function proposalView(p: SpecProposal, progress?: SpecRevalidationProgress): SpecProposalView {
  return {
    id: p.id, requestId: p.requestId, collection: p.collection, target: p.target, parentRevisionId: p.parentRevisionId,
    ...(p.batch ? { batch: true } : {}),
    changeLine: p.changeLine, before: p.before, after: p.content,
    ...(p.sessionId ? { sessionId: p.sessionId } : {}),
    ...(progress ? { progress } : {}),
    ...(p.approval ? { approval: { ...p.approval } } : {}),
  };
}

/** Pending proposals for one session, newest first. */
export function proposalsForSession(proposals: SpecProposals, sessionId: string, progress?: SpecRevalidationProgressMap): SpecProposalView[] {
  return [...proposals.values()].filter(p => p.sessionId === sessionId).reverse()
    .map(p => proposalView(p, progress?.get(p.id)));
}

/** Pending proposals for one spec-change request, whichever session made them, newest first. */
export function proposalsForRequest(proposals: SpecProposals, requestId: string, progress?: SpecRevalidationProgressMap): SpecProposalView[] {
  return [...proposals.values()].filter(p => p.requestId === requestId).reverse()
    .map(p => proposalView(p, progress?.get(p.id)));
}

/** Resolve a proposals listing query: request-scoped, session-scoped, or both narrowed to their intersection. */
export function proposalsForQuery(
  proposals: SpecProposals,
  query: { session?: string; request?: string },
  progress?: SpecRevalidationProgressMap,
): SpecProposalView[] {
  const session = query.session?.trim();
  const requestId = query.request?.trim();
  if (requestId && session) {
    return proposalsForRequest(proposals, requestId, progress).filter(p => p.sessionId === session);
  }
  if (requestId) return proposalsForRequest(proposals, requestId, progress);
  return session ? proposalsForSession(proposals, session, progress) : [];
}

export type SpecProposals = Map<string, SpecProposal>;

/** What the person decided on the composer card, so a later publish call explains instead of asking again. */
export type SpecProposalDecisions = Map<string, {
  action: 'approved' | 'rejected';
  revision?: string;
  baseline?: boolean;
  sequence?: number;
  collection?: string;
  requestId?: string;
  sessionId?: string;
  batch?: boolean;
  requestCompleted?: boolean;
  rechecked?: number;
}>;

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
export async function buildSpecProposal(
  raw: unknown,
  options: { freeze?: boolean; owner?: string; proposedBy?: string } = {},
): Promise<{ ok: true; proposal: SpecProposal } | { ok: false; reason: string }> {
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
  const target = recordedSpecChangeTarget(task.metadata.spec_change_request, task.collection);
  const reference = await specChangeReference(task.collection, target);
  if (!reference) {
    return {
      ok: false,
      reason: target === 'baseline' ? 'the baseline spec is unavailable' : `no project spec is installed for ${task.collection}`,
    };
  }
  const expected = typeof args.expected_revision === 'string' ? args.expected_revision.trim() : '';
  if (expected && expected !== reference.revisionId) {
    return { ok: false, reason: `the active revision is ${reference.revisionId}, not ${expected}; re-read the spec and propose again` };
  }
  const change = analyzeSpecRevision(reference.content, content);
  const changed = change.addedClauseIds.length + change.changedClauseIds.length + change.removedClauseIds.length;
  if (!changed && !change.nonClauseChanged) return { ok: false, reason: 'the proposed content is the same as the active revision' };
  const baselineIds = target === 'baseline' ? reference.clauseIds : await baselineDerivedClauseIds(task.collection);
  if (target !== 'baseline') {
    const issues = checkProjectRevisionContent(reference.content, content, baselineIds);
    if (issues.length) return { ok: false, reason: projectRevisionIssueMessage(issues[0]) };
  }
  const isBatch = isSpecChangeBatchTask(task.metadata);
  const titles = new Map([...parseSpecClauses(reference.content), ...parseSpecClauses(content)].map(c => [c.id, c.title]));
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
  const id = `spec-proposal-${createHash('sha256').update([requestId, reference.revisionId, content, evidence].join('\u0000')).digest('hex').slice(0, 12)}`;
  if (isBatch) {
    if (options.freeze) {
      // Freeze the batch's change set for this proposal (one drafting owner; a
      // stale or partial proposal, or one whose batch changed, is refused).
      const prepared = await prepareSpecChangeProposal(requestId, {
        proposalId: id,
        content,
        evidence,
        parentRevisionId: reference.revisionId,
        proposedBy: options.proposedBy ?? 'agent',
        ...(options.owner ? { owner: options.owner } : {}),
      });
      if (!prepared.ok) return { ok: false, reason: prepared.reason ?? 'the proposal could not be frozen for the batch' };
    } else {
      // Re-validating (describe/publish/approve): the frozen pending proposal
      // must still be this exact one for the batch.
      const current = await isSpecChangeProposalCurrent(requestId, { id, parentRevisionId: reference.revisionId });
      if (!current.current) {
        return { ok: false, reason: `${current.reason ?? 'the proposal is no longer current for this batch'}; propose it again from the batch` };
      }
    }
  } else {
    // The request may predate the active revision. Spec-change tasks carry
    // generation instructions, so re-base the request rather than refusing a
    // proposal that was generated against the current spec.
    await rebaseSpecChangeRequest(requestId);
  }
  const parentSequence = target === 'baseline'
    ? DEFAULT_PROJECT_SPEC_VERSION
    : (await getActiveProjectSpec(task.collection))?.sequence ?? 0;
  return {
    ok: true,
    proposal: {
      id, requestId, collection: task.collection, target, parentRevisionId: reference.revisionId, parentSequence,
      before: reference.content, content, evidence, changeLine,
      ...(isBatch ? { batch: true } : {}),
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
  if (proposal.approval) {
    return {
      ok: false,
      reason: `the person already approved ${proposalId} on the card; ${
        proposal.approval.state === 'failed'
          ? 'post-publication revalidation failed and can be retried from the card'
          : 'post-publication revalidation is still running from the card'
      }`,
    };
  }
  if (proposal.target === 'baseline') {
    return {
      ok: false,
      reason: 'a baseline change is approved only by a person on the spec-change card; the project spec publish tool cannot publish it',
    };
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

const DETERMINISTIC_DIFF_EVIDENCE = 'View Diff generated deterministically from the batch\'s generated clause edits.';

export interface MaterializeBatchSpecProposalResult {
  ok: boolean;
  reason?: string;
  proposal?: SpecProposal;
}

/**
 * Build the pending proposal for a batch's View Diff without an agent: apply
 * the batch's generated clause edits to the active revision (or baseline) and
 * freeze that exact revision for the person's review.
 */
export async function materializeBatchSpecProposal(
  raw: unknown,
  options: { owner?: string } = {},
): Promise<MaterializeBatchSpecProposalResult> {
  const args = parseArgs<{ task_id?: unknown; request_id?: unknown; session?: unknown }>(raw);
  const taskId = typeof args.task_id === 'string'
    ? args.task_id.trim()
    : typeof args.request_id === 'string' ? args.request_id.trim() : '';
  const sessionId = options.owner?.trim()
    || (typeof args.session === 'string' ? args.session.trim() : '');
  if (!taskId) return { ok: false, reason: 'task_id is required' };
  if (!sessionId) return { ok: false, reason: 'session is required to show a batch diff' };
  const task = await getTask(taskId);
  if (!task) return { ok: false, reason: `spec-change batch ${taskId} was not found` };
  if (!isSpecChangeBatchTask(task.metadata)) {
    return { ok: false, reason: `${taskId} is not a spec-change batch; only a batch has generated clause edits` };
  }
  const materialized = await materializeSpecChangeBatch(taskId);
  if (!materialized.ok) return { ok: false, reason: materialized.reason };
  const m = materialized.materialization;
  const built = await buildSpecProposal({
    request_id: taskId,
    content: m.after,
    evidence: DETERMINISTIC_DIFF_EVIDENCE,
    expected_revision: m.parentRevisionId,
  }, { freeze: true, owner: sessionId, proposedBy: 'yapa' });
  if (!built.ok) return { ok: false, reason: built.reason };
  return { ok: true, proposal: { ...built.proposal, sessionId } };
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
  registration: SpecPublishRegistration = {},
): () => void {
  const recovery = registration.recovery;
  const disposers: Array<() => void> = [];
  /** Live progress while a proposal's revision is being published and tasks revalidated. */
  const revalidationProgress: SpecRevalidationProgressMap = new Map();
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
      'Propose a project or baseline spec revision for an open spec-change request. Changes nothing itself: YAPA diffs the complete revised '
      + 'content against the active revision (the active baseline for a baseline target) and shows the before/after diff on a card above the message box, where the '
      + 'person approves or rejects it. Then stop and let them decide; do not call '
      + `${SPEC_PUBLISH_TOOL} unless they ask for the approval prompt instead. `
      + 'Read the active spec first (yapa_project_spec for a project target; the baseline for a baseline target) and pass the complete revised content.',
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
      const sessionId = (exec as { agent?: { id?: unknown } } | undefined)?.agent?.id;
      const built = await buildSpecProposal(args, { freeze: true, ...(sessionId ? { owner: String(sessionId) } : {}) });
      if (!built.ok) throw new Error(`YAPA spec proposal refused: ${built.reason}`);
      const p: SpecProposal = { ...built.proposal, ...(sessionId ? { sessionId: String(sessionId) } : {}) };
      proposals.delete(p.id);
      proposals.set(p.id, p);
      while (proposals.size > MAX_PROPOSALS) proposals.delete(proposals.keys().next().value as string);
      return {
        proposal_id: p.id,
        collection: p.collection,
        parent_revision: p.parentRevisionId,
        summary: `Proposed ${p.id} for ${p.batch ? 'batch' : 'request'} ${p.requestId} — target: ${specChangeTargetPlainText(p.collection, p.target)}; against revision ${p.parentRevisionId}. ${p.changeLine} `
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
      const sessionId = typeof (exec as { agent?: { id?: unknown } } | undefined)?.agent?.id === 'string'
        ? String((exec as { agent: { id: string } }).agent.id)
        : undefined;
      revalidationProgress.set(p.id, { completed: 0, total: 0 });
      try {
        const result = await publishHumanSpecChange(p.requestId, {
          content: p.content,
          evidence: p.evidence,
          approvedBy: getConfig().USERNAME,
          channel: SPEC_PUBLISH_CHANNEL,
        }, {
          onRevalidationProgress: value => {
            revalidationProgress.set(p.id, { completed: value.completed, total: value.total });
            recovery?.recordProgress(p.id, value);
          },
          onApproved: published => recovery?.recordApproved({
            proposal: { ...p, ...(p.sessionId ? {} : sessionId ? { sessionId } : {}) },
            published,
            approvedBy: getConfig().USERNAME,
            channel: SPEC_PUBLISH_CHANNEL,
            ...(p.sessionId ? {} : sessionId ? { sessionId } : {}),
          }),
        });
        recovery?.discard(p.id);
        proposals.delete(p.id);
        const rechecked = Array.isArray(result.rechecked) ? result.rechecked.length : 0;
        return {
          summary: `Published revision ${result.revision.id} (sequence ${result.revision.sequence}) of ${p.collection}'s spec for ${p.batch ? 'batch' : 'request'} ${p.requestId}, approved by ${getConfig().USERNAME} in the approval prompt. `
            + `${p.batch ? 'Batch' : 'Request'} completed: ${result.requestCompleted ? 'yes' : 'no'}; open tasks revalidated: ${rechecked}.`,
          revision: result.revision.id,
        };
      } catch (error) {
        recovery?.markFailed(p.id, error);
        throw error;
      } finally {
        revalidationProgress.delete(p.id);
      }
    },
    presentCall: args => ({ card: 'generic', title: `Publish spec change ${args.proposal_id}`, kind: 'edit' }),
  });
  onRegister?.(publish.name);
  disposers.push(ctx.tools.register(withSyncOnWrite(publish)));

  const requestTool = defineTool({
    name: SPEC_REQUEST_TOOL,
    description:
      'Open a spec-change need for a project: appends a change item to the collection\'s single open spec-change batch '
      + '(creating the batch when none is open) instead of creating a separate spec-change request task. Use it to ask '
      + 'proactively for a change to the project\'s own spec — pass the target clause ids (existing clauses, or proposed '
      + 'new clause ids that carry the project prefix such as YAPA-NEW-1), the change goal, enough detail, and the exact '
      + 'generated clause edits for every target clause (clause_edits is required): a complete replacement body for an existing clause, a full '
      + 'clause definition for an added clause, or the id of a removed clause. View Diff later applies those edits to the '
      + 'active revision with no agent run. Baseline-only clause needs create or join the separate baseline batch, but only when '
      + 'the collection is project-yapa; any other collection is refused and must use its human-decision path. Duplicate '
      + 'needs from the same source merge into one change item.',
    parameters: {
      collection: { type: 'string', required: true, description: 'The collection (project) whose own spec should change' },
      clauses: { type: 'array', items: { type: 'string' }, required: true, description: 'Target clause ids incl. proposed new clause ids' },
      title: { type: 'string', required: true, description: 'The change goal (short)' },
      reason: { type: 'string', required: true, description: 'Why the change is needed and enough detail for an agent to generate it (required)' },
      proposed_change: { type: 'string', description: 'Optional review text for the batch review brief' },
      clause_edits: {
        type: 'array',
        required: true,
        description: 'Exact generated clause edits: one edit per target clause; replace carries its complete replacement body (no heading), add carries the full clause definition including heading, remove carries no content',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            clause_id: { type: 'string', required: true, description: 'Target clause id' },
            action: { type: 'string', required: true, enum: ['replace', 'add', 'remove'] },
            content: { type: 'string', description: 'Replacement body for replace; full clause definition for add' },
          },
        },
      },
      waiting_task_ids: { type: 'array', items: { type: 'string' }, description: 'Existing proposed/pending tasks that wait on this change' },
      source: { type: 'string', description: 'Dedupe key of the trigger (defaults to the goal and clauses)' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          batch_id: { type: 'string', required: true },
          clauses: { type: 'array', items: { type: 'string' }, required: true },
          target: { type: 'string', required: true },
          summary: { type: 'string', required: true },
        },
      },
      render: (_args, v) => text(v.summary),
    },
    async execute(args, exec) {
      const sessionId = (exec as { agent?: { id?: unknown } } | undefined)?.agent?.id;
      const clauses = Array.isArray(args.clauses) ? args.clauses.map(String) : [];
      if (!args.collection?.trim()) throw new Error('YAPA spec request refused: collection is required');
      if (!args.title?.trim()) throw new Error('YAPA spec request refused: title (the change goal) is required');
      if (!args.reason?.trim()) throw new Error('YAPA spec request refused: reason (why the change is needed and enough detail for an agent to generate it) is required');
      if (!clauses.length) throw new Error('YAPA spec request refused: at least one target clause id is required');
      const rawEdits = (args as any).clause_edits ?? (args as any).clauseEdits;
      if (rawEdits === undefined) {
        throw new Error('YAPA spec request refused: clause_edits is required; provide exactly one generated edit for every target clause');
      }
      const edits = readSpecClauseEdits(rawEdits);
      if (!edits.ok) throw new Error(`YAPA spec request refused: ${edits.reason}`);
      if (!edits.edits.length) {
        throw new Error('YAPA spec request refused: clause_edits must provide exactly one generated edit for every target clause');
      }
      try {
        const created = await createSpecChangeRequest({
          project: args.collection.trim(),
          clauses,
          title: args.title.trim(),
          reason: args.reason.trim(),
          generatedEdits: edits.edits,
          ...(args.proposed_change?.trim() ? { proposedChange: args.proposed_change.trim() } : {}),
          ...(Array.isArray(args.waiting_task_ids) && args.waiting_task_ids.length ? { waitingTaskIds: args.waiting_task_ids.map(String) } : {}),
          source: args.source?.trim() || `${sessionId ? `session:${sessionId}:` : ''}${args.title.trim()}:${clauses.join(',')}`,
        });
        return {
          batch_id: created.batchId,
          clauses: created.clauses,
          target: created.target,
          summary: `Added a change item for clauses ${created.clauses.join(', ')} to spec-change batch ${created.batchId} `
            + `(target: ${specChangeTargetPlainText(created.project, created.target)}). The batch is the one open spec-change task for this project; `
            + 'review its brief there or let a person approve its revision.',
        };
      } catch (error) {
        throw new Error(`YAPA spec request refused: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    presentCall: args => ({ card: 'generic', title: `Request a spec change for ${args.collection}`, kind: 'edit' }),
  });
  onRegister?.(requestTool.name);
  disposers.push(ctx.tools.register(withSyncOnWrite(requestTool)));

  const withdraw = defineTool({
    name: SPEC_WITHDRAW_TOOL,
    description:
      'Withdraw one live change item from an open spec-change batch with a reason. History is preserved: the item stays '
      + 'in the batch as withdrawn with its reason, leaves the active brief and clause scope, and any frozen proposal '
      + 'that included it is invalidated. Use it when a need is no longer valid or duplicated.',
    parameters: {
      batch_id: { type: 'string', required: true, description: 'The spec-change batch task id' },
      item_id: { type: 'string', required: true, description: 'The change item id inside the batch (item-1, ...)' },
      reason: { type: 'string', required: true, description: 'Why the item is withdrawn' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          batch_id: { type: 'string', required: true },
          item_id: { type: 'string', required: true },
          changed: { type: 'boolean', required: true },
          summary: { type: 'string', required: true },
        },
      },
      render: (_args, v) => text(v.summary),
    },
    async execute(args) {
      if (!args.batch_id?.trim()) throw new Error('YAPA spec item withdrawal refused: batch_id is required');
      if (!args.item_id?.trim()) throw new Error('YAPA spec item withdrawal refused: item_id is required');
      if (!args.reason?.trim()) throw new Error('YAPA spec item withdrawal refused: reason is required');
      try {
        const result = await withdrawSpecChangeItem(args.batch_id.trim(), args.item_id.trim(), args.reason.trim());
        return {
          batch_id: args.batch_id.trim(),
          item_id: args.item_id.trim(),
          changed: result.changed,
          summary: result.changed
            ? `Withdrew change item ${args.item_id.trim()} from batch ${args.batch_id.trim()}: ${args.reason.trim()}.`
            : `Change item ${args.item_id.trim()} was already withdrawn from batch ${args.batch_id.trim()}.`,
        };
      } catch (error) {
        throw new Error(`YAPA spec item withdrawal refused: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    presentCall: args => ({ card: 'generic', title: `Withdraw spec item ${args.item_id}`, kind: 'edit' }),
  });
  onRegister?.(withdraw.name);
  disposers.push(ctx.tools.register(withSyncOnWrite(withdraw)));

  registerProposalsRoute(ctx, proposals, decisions, revalidationProgress, recovery);
  registerSpecDiffRoute(ctx, proposals);

  return () => { for (const d of disposers.reverse()) d(); };
}

/** POST /api/yapa.task-spec-diff: the deterministic View Diff for a spec-change batch. */
function registerSpecDiffRoute(ctx: Context, proposals: SpecProposals): void {
  const inject = (ctx as unknown as { inject?: (deps: string[], fn: (c: unknown) => void) => void }).inject;
  if (typeof inject !== 'function') return;
  inject.call(ctx, ['connection'], (connectionCtx) => {
    const connection = (connectionCtx as {
      connection: { fetch: { register(route: { path: string; methods: string[]; requestBody: 'buffered'; fetch(request: Request): Promise<Response> }): unknown } };
    }).connection;
    if (!connection?.fetch || typeof connection.fetch.register !== 'function') return;
    connection.fetch.register({
      path: SPEC_DIFF_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request: Request) => {
        const headers = { 'cache-control': 'no-store' };
        let body: { taskId?: unknown; collection?: unknown; session?: unknown; expectedVersion?: unknown } = {};
        try { body = await request.json() as typeof body; } catch { /* empty */ }
        const taskId = typeof body.taskId === 'string' ? body.taskId.trim().slice(0, 256) : '';
        const collection = typeof body.collection === 'string' ? body.collection.trim() : '';
        const session = typeof body.session === 'string' ? body.session.trim().slice(0, 256) : '';
        if (!taskId || !session) {
          return Response.json({
            code: 'spec_diff_request_invalid',
            error: 'taskId and session are required',
            message: 'Could not generate the batch diff: taskId and session are required.',
          }, { status: 400, headers });
        }
        const task = await getTask(taskId);
        if (collection && task && task.collection !== collection) {
          return Response.json({
            code: 'spec_diff_request_invalid',
            error: 'the task is not in this collection',
            message: 'Could not generate the batch diff: the task is not in this collection.',
          }, { status: 400, headers });
        }
        const approving = [...proposals.values()].find(p => p.requestId === taskId && p.approval);
        if (approving) {
          return Response.json({
            code: 'spec_approval_in_progress',
            error: 'This spec-change request is already approved; its revision is published and revalidation is not finished.',
            message: 'This spec-change request is already approved; wait for its revalidation or retry the approval instead of generating a new diff.',
          }, { status: 409, headers });
        }
        const generated = await materializeBatchSpecProposal({ task_id: taskId, session }, { owner: session });
        if (!generated.ok || !generated.proposal) {
          return Response.json({
            code: 'spec_diff_unavailable',
            error: generated.reason ?? 'the batch diff could not be generated',
            message: generated.reason ?? 'The batch diff could not be generated.',
          }, { status: 409, headers });
        }
        // One pending view for a batch: a fresh deterministic application of
        // the generated edits replaces any older diff the person was shown.
        for (const [id, p] of proposals) {
          if (p.requestId === generated.proposal.requestId) proposals.delete(id);
        }
        proposals.set(generated.proposal.id, generated.proposal);
        while (proposals.size > MAX_PROPOSALS) proposals.delete(proposals.keys().next().value as string);
        return Response.json({ proposal: proposalView(generated.proposal) }, { headers });
      },
    });
  });
}

/** The approval response once the person's decision is recorded and revalidation is still running. */
function approvalResponse(p: SpecProposal, approval: SpecProposalApproval): Record<string, unknown> {
  const baseline = approval.target === 'baseline';
  return {
    ok: true,
    action: 'approve',
    collection: p.collection,
    requestCompleted: false,
    revalidation: 'running',
    ...(baseline
      ? {
        baseline: true, approvalId: approval.approvalId, revision: approval.approvalId,
        ...(approval.rollout ? { rollout: approval.rollout } : {}),
      }
      : {
        revision: approval.revisionId,
        ...(approval.sequence !== undefined ? { sequence: approval.sequence } : {}),
        ...(approval.approvalId ? { approvalId: approval.approvalId } : {}),
      }),
  };
}

/**
 * Approve, reject or dismiss one proposal from the composer card.
 *
 * Approval itself is recorded (and a project revision published) before this
 * resolves, but the post-publication revalidation sweep continues in the
 * background. The proposal remains visible with live progress until that
 * sweep finishes; a failed sweep leaves it in the failed state so the person
 * can reconcile/retry without publishing a second revision.
 */
export async function decideSpecProposal(
  proposals: SpecProposals, decisions: SpecProposalDecisions,
  input: { session?: unknown; id?: unknown; action?: unknown },
  progress?: SpecRevalidationProgressMap,
  recovery?: SpecRecovery,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const id = typeof input.id === 'string' ? input.id : '';
  const session = typeof input.session === 'string' ? input.session : '';
  const p = id ? proposals.get(id) : undefined;
  if (!p) {
    const decided = id && session ? decisions.get(id) : undefined;
    if (decided?.sessionId && decided.sessionId !== session) {
      return { status: 404, body: { error: 'This spec proposal is no longer pending.' } };
    }
    if (decided?.action === 'approved' && input.action === 'approve') {
      return {
        status: 200,
        body: {
          ok: true,
          action: 'approve',
          requestCompleted: true,
          revalidation: 'complete',
          idempotent: true,
          ...(decided.baseline
            ? { baseline: true, approvalId: decided.revision, revision: decided.revision }
            : { revision: decided.revision, ...(decided.sequence !== undefined ? { sequence: decided.sequence } : {}) }),
          ...(decided.collection ? { collection: decided.collection } : {}),
          ...(decided.batch ? { batch: true } : {}),
          ...(typeof decided.rechecked === 'number' ? { rechecked: decided.rechecked } : {}),
        },
      };
    }
    if (decided?.action === 'rejected' && input.action === 'reject') {
      return { status: 200, body: { ok: true, action: 'reject', idempotent: true } };
    }
    return { status: 404, body: { error: 'This spec proposal is no longer pending.' } };
  }
  if (!session || p.sessionId !== session) {
    return { status: 404, body: { error: 'This spec proposal is no longer pending.' } };
  }
  const action = input.action === 'approve' || input.action === 'reject' ? input.action : 'dismiss';
  if (p.approval) {
    if (action !== 'approve') {
      return {
        status: 409,
        body: { error: `This proposal was already approved; revision ${p.approval.revisionId ?? p.approval.approvalId ?? 'pending'} is being revalidated.` },
      };
    }
    if (p.approval.state === 'revalidating') {
      return { status: 200, body: { ...approvalResponse(p, p.approval), idempotent: true } };
    }
  }
  if (action !== 'approve') {
    proposals.delete(p.id);
    if (action === 'reject') decisions.set(p.id, { action: 'rejected', collection: p.collection, requestId: p.requestId, ...(p.sessionId ? { sessionId: p.sessionId } : {}) });
    return { status: 200, body: { ok: true, action } };
  }
  const approvedBy = getConfig().USERNAME;
  if (!approvedBy.trim()) return { status: 409, body: { error: 'A YAPA user identity is required to approve a spec change.' } };
  const retry = p.approval?.state === 'failed';
  if (!retry) {
    const fresh = await buildSpecProposal({ request_id: p.requestId, content: p.content, evidence: p.evidence, expected_revision: p.parentRevisionId });
    if (!fresh.ok) {
      return {
        status: 409,
        body: {
          error: `Not published: ${fresh.reason}. ${p.batch
            ? 'Generate a fresh View Diff from the batch.'
            : 'Ask the agent to propose it again.'}`,
        },
      };
    }
    if (p.approval?.state === 'revalidating') {
      return { status: 200, body: { ...approvalResponse(p, p.approval), idempotent: true } };
    }
  }
  if (retry && p.approval) {
    p.approval = { ...p.approval, state: 'revalidating' };
    delete p.approval.error;
  }
  const onRevalidationProgress = (value: SpecRevalidationProgress): void => {
    progress?.set(p.id, { completed: value.completed, total: value.total });
    recovery?.recordProgress(p.id, value);
  };
  let resolveApproval!: (approval: SpecProposalApproval) => void;
  let rejectApproval!: (error: unknown) => void;
  const approvedPromise = new Promise<SpecProposalApproval>((resolve, reject) => {
    resolveApproval = resolve;
    rejectApproval = reject;
  });
  void approvedPromise.catch(() => undefined);
  let recordedByThisAttempt = false;
  const markApproved = (published: SpecApprovalPublished): void => {
    const approval: SpecProposalApproval = {
      target: p.target,
      state: 'revalidating',
      ...(published.target === 'baseline'
        ? { approvalId: published.approvalId, ...(published.rollout ? { rollout: published.rollout } : {}) }
        : {
          revisionId: published.revisionId,
          ...(published.sequence !== undefined ? { sequence: published.sequence } : {}),
          ...(published.approvalId ? { approvalId: published.approvalId } : {}),
        }),
    };
    p.approval = approval;
    recordedByThisAttempt = true;
    recovery?.recordApproved({
      proposal: p,
      published,
      approvedBy,
      channel: SPEC_APPROVAL_CHANNEL,
    });
    resolveApproval(approval);
  };
  // Do not await this: the HTTP approval response must not stay open through
  // the full revalidation sweep. The publication lease and completion happen
  // inside the background call.
  const background = (async () => {
    try {
      if (p.target === 'baseline') {
        const result = await approveBaselineSpecChange(p.requestId, {
          content: p.content, evidence: p.evidence, approvedBy, channel: SPEC_APPROVAL_CHANNEL,
          rollout: 'not-offered',
        }, { onRevalidationProgress, onApproved: markApproved });
        proposals.delete(p.id);
        decisions.set(p.id, {
          action: 'approved',
          revision: result.approvalId,
          baseline: true,
          collection: p.collection,
          requestId: p.requestId,
          ...(p.sessionId ? { sessionId: p.sessionId } : {}),
          ...(p.batch ? { batch: true } : {}),
          requestCompleted: result.requestCompleted,
          rechecked: result.rechecked.length,
        });
        recovery?.discard(p.id);
      } else {
        const result = await publishHumanSpecChange(
          p.requestId,
          { content: p.content, evidence: p.evidence, approvedBy, channel: SPEC_APPROVAL_CHANNEL },
          { onRevalidationProgress, onApproved: markApproved },
        );
        proposals.delete(p.id);
        decisions.set(p.id, {
          action: 'approved',
          revision: result.revision.id,
          sequence: result.revision.sequence,
          collection: p.collection,
          requestId: p.requestId,
          ...(p.sessionId ? { sessionId: p.sessionId } : {}),
          ...(p.batch ? { batch: true } : {}),
          requestCompleted: result.requestCompleted,
          rechecked: result.rechecked.length,
        });
        recovery?.discard(p.id);
      }
    } catch (error) {
      recovery?.markFailed(p.id, error);
      if ((recordedByThisAttempt || retry) && p.approval) {
        p.approval = {
          ...p.approval,
          state: 'failed',
          error: error instanceof Error ? error.message : String(error),
        };
      } else {
        rejectApproval(error);
      }
    } finally {
      if (recordedByThisAttempt || retry) progress?.delete(p.id);
    }
  })();
  if (retry && p.approval) {
    return { status: 200, body: { ...approvalResponse(p, p.approval), idempotent: true } };
  }
  try {
    const approval = await Promise.race([
      approvedPromise,
      background.then(() => {
        throw new Error('The approval finished without recording an approval.');
      }),
    ]);
    return { status: 200, body: approvalResponse(p, approval) };
  } catch (error) {
    return { status: 409, body: { error: error instanceof Error ? error.message : 'Could not publish the revision.' } };
  }
}

/** The composer card's route: list a session's pending proposals, or decide one. */
function registerProposalsRoute(
  ctx: Context,
  proposals: SpecProposals,
  decisions: SpecProposalDecisions,
  progress: SpecRevalidationProgressMap,
  recovery?: SpecRecovery,
): void {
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
          const decided = await decideSpecProposal(proposals, decisions, body, progress, recovery);
          return Response.json(decided.body, { status: decided.status, headers });
        }
        const params = new URL(request.url, 'http://localhost').searchParams;
        const session = params.get('session')?.trim().slice(0, 256);
        const requestId = params.get('request')?.trim().slice(0, 256);
        const proposalId = params.get('proposal')?.trim().slice(0, 256);
        if (proposalId) {
          const proposal = proposals.get(proposalId);
          const decision = decisions.get(proposalId);
          const visibleProposal = proposal && session && proposal.sessionId === session ? proposal : undefined;
          const visibleDecision = decision && session && (!decision.sessionId || decision.sessionId === session) ? decision : undefined;
          return Response.json({
            proposal: visibleProposal ? proposalView(visibleProposal, progress?.get(visibleProposal.id)) : null,
            decision: visibleDecision ?? null,
          }, { headers });
        }
        return Response.json({
          proposals: proposalsForQuery(
            proposals,
            { ...(session ? { session } : {}), ...(requestId ? { request: requestId } : {}) },
            progress,
          ),
        }, { headers });
      },
    });
  });
}
