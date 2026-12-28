/** Client-side orchestration for the session task card: open a card, approve to claim and prompt. */
import type { YapaTaskView } from '../status-types.js';
import type { Translate } from './format.js';
import { setTaskCard } from './task-card-store.js';
import type { PendingSpecProposal } from './spec-diff.js';

export interface TaskStartClaimInput {
  taskId: string;
  collection: string;
  sessionId: string;
}

export type TaskStartClaim = (input: TaskStartClaimInput) => Promise<unknown>;

export type TaskActionTarget = 'current' | 'new';

export interface TaskOpenRequest {
  task: YapaTaskView;
  collection: string;
  currentSessionId: string;
  workspaceId?: string;
}

export interface TaskSessionActionRequest {
  taskId: string;
  collection: string;
  currentSessionId: string;
  workspaceId?: string;
  target: TaskActionTarget;
  prompt: string;
}

export type TaskStartRequest = TaskSessionActionRequest;
export type TaskReviewRequest = TaskSessionActionRequest;

export type TaskReviewDecision = 'accept' | 'reject';

/** The active spec content the human approval card edits and previews. */
export interface ActiveSpecView {
  revision: string;
  sequence?: number;
  parentRevisionId?: string;
  requestId?: string;
  approvalId?: string;
  origin?: string;
  authorityBasis?: string;
  content: string;
  clauses?: Array<{ id: string; title: string; authority: string; body: string }>;
}

export interface TaskSpecApprovalRequest {
  taskId: string;
  collection: string;
  expectedRevision: string;
  content: string;
  evidence: string;
}

export interface TaskSpecChangeTextRequest {
  taskId: string;
  collection: string;
  proposedChange: string;
  /** Batch review-brief version the edit started from (refused when stale). */
  expectedVersion?: number;
}

export type TaskSpecChangeSave = (input: TaskSpecChangeTextRequest) => Promise<unknown>;

export interface TaskSpecDiffRequest {
  taskId: string;
  collection: string;
  currentSessionId: string;
  expectedVersion?: number;
}

export interface TaskSpecDiffView {
  proposal: PendingSpecProposal;
}

export type TaskSpecDiff = (input: TaskSpecDiffRequest) => Promise<TaskSpecDiffView>;

export interface TaskReviewDecisionRequest {
  taskId: string;
  collection: string;
  currentSessionId: string;
  decision: TaskReviewDecision;
}

export type TaskDecision = (input: TaskReviewDecisionRequest) => Promise<void>;

export interface TaskStartActions {
  /** Show the task card in this Session; the card chooses whether the action runs here or in a new Session. */
  open(request: TaskOpenRequest): Promise<void>;
  /** Claim the task for the chosen Session, then send the approved work prompt. */
  start(request: TaskStartRequest): Promise<void>;
  /** Let the user refine the task details in a session; never claims or moves it out of proposed. */
  review(request: TaskReviewRequest): Promise<void>;
  /** Accept a proposed task into ready, or reject and close it as cancelled. */
  decide(request: TaskReviewDecisionRequest): Promise<void>;
  /** Read the active spec revision/content for the human approval card. */
  loadSpec?(collection: string): Promise<ActiveSpecView | null>;
  /** Publish a human-approved spec revision for a spec-change request task. */
  approveSpec?(request: TaskSpecApprovalRequest): Promise<void>;
  /** Save the spec-change request's edited proposed-change text (goal + generation detail). */
  saveSpecChange?(request: TaskSpecChangeTextRequest): Promise<void>;
  /** Generate and show the batch's deterministic View Diff (no agent runs). */
  viewSpecDiff?(request: TaskSpecDiffRequest): Promise<TaskSpecDiffView>;
  /** Tell the session's agent what the person just decided (queued as their message, so an idle agent continues). */
  notify?(sessionId: string, text: string): Promise<void>;
}

export interface TaskStartServices {
  sessions?: any;
  uiWorkspace?: any;
  claim?: TaskStartClaim;
  decide?: TaskDecision;
  loadSpec?: (collection: string) => Promise<ActiveSpecView | null>;
  approveSpec?: (request: TaskSpecApprovalRequest) => Promise<void>;
  saveSpecChange?: TaskSpecChangeSave;
  viewSpecDiff?: TaskSpecDiff;
}

export interface SessionWorkspace {
  workspaceId: string;
  path?: string;
}

/** Resolve the workspace that owns a Session from the workspace snapshot. */
export function workspaceForSession(snapshot: any, sessionId: string | undefined): SessionWorkspace | undefined {
  if (!sessionId) return undefined;
  const item = snapshot?.items?.find((workspace: any) =>
    Array.isArray(workspace?.sessionIds) && workspace.sessionIds.includes(sessionId));
  if (!item || typeof item.workspaceId !== 'string' || !item.workspaceId) return undefined;
  return {
    workspaceId: item.workspaceId,
    ...(typeof item.path === 'string' && item.path ? { path: item.path } : {}),
  };
}

export type TaskCardAction = 'review' | 'start' | 'spec' | 'blocked' | 'none';

/** What the session task card can offer, from the task's state and claim. */
export function taskCardAction(task: Pick<YapaTaskView, 'status' | 'claim' | 'specChangeRequest' | 'specAdmission' | 'specGate' | 'paused' | 'needsPerson' | 'tags'>): TaskCardAction {
  if (task.status === 'closed') return 'none';
  if (task.paused) return 'blocked';
  if (task.specChangeRequest) return task.specChangeRequest.publishedRevisionId ? 'none' : 'spec';
  if (task.claim && task.claim.kind !== 'none') return 'none';
  if (task.status === 'intake') return 'review';
  // Starting hands the task to an agent session. The server's shared gate
  // classification (plus the older visible signals) must allow that.
  const personTagged = task.tags?.some(tag => tag === 'needs-human' || tag.startsWith('needs:'));
  if (task.needsPerson || personTagged
      || task.specGate?.kind === 'spec-change' || task.specGate?.nextActor === 'human') return 'blocked';
  if (task.status === 'ready' && task.specAdmission?.ready === false) {
    // Claiming runs a fresh spec check; only a human-side gate still blocks start.
    return task.specGate?.nextActor === 'agent' ? 'start' : 'blocked';
  }
  // Verification an agent may perform is agent-ready work; a person can hand
  // it to a session from the card. The start route claims it in place.
  if (task.status === 'verifying') return 'start';
  return 'start';
}

/** Only a ready task's Start claim path runs a fresh spec check. */
export function startRunsSpecCheck(
  task: Pick<YapaTaskView, 'status' | 'specAdmission' | 'specGate'>,
): boolean {
  return task.status === 'ready'
    && task.specAdmission?.ready === false
    && task.specGate?.nextActor === 'agent';
}

class TaskStartError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
    this.name = 'TaskStartError';
  }
}

async function claimTask(input: TaskStartClaimInput): Promise<void> {
  const response = await fetch('api/yapa.task-start', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(input),
  });
  if (response.ok) return;
  let body: any;
  try {
    body = await response.json();
  } catch {
    // A proxy or transport error may not have a JSON body.
  }
  const message = typeof body?.message === 'string' && body.message
    ? body.message
    : typeof body?.error === 'string' && body.error
      ? body.error
      : 'Could not claim this task';
  throw new TaskStartError(message, typeof body?.code === 'string' ? body.code : undefined);
}

async function decideTask(input: TaskReviewDecisionRequest): Promise<void> {
  const response = await fetch('api/yapa.task-review', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      taskId: input.taskId,
      collection: input.collection,
      decision: input.decision,
      sessionId: input.currentSessionId,
    }),
  });
  if (response.ok) return;
  let body: any;
  try {
    body = await response.json();
  } catch {
    // A proxy or transport error may not have a JSON body.
  }
  const message = typeof body?.message === 'string' && body.message
    ? body.message
    : typeof body?.error === 'string' && body.error
      ? body.error
      : 'Could not update this task';
  throw new TaskStartError(message, typeof body?.code === 'string' ? body.code : undefined);
}

async function saveSpecChangeText(input: TaskSpecChangeTextRequest): Promise<void> {
  const response = await fetch('api/yapa.task-spec-change', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      taskId: input.taskId,
      collection: input.collection,
      proposedChange: input.proposedChange,
      ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
    }),
  });
  if (response.ok) return;
  let body: any;
  try {
    body = await response.json();
  } catch {
    // A proxy or transport error may not have a JSON body.
  }
  const message = typeof body?.message === 'string' && body.message
    ? body.message
    : typeof body?.error === 'string' && body.error
      ? body.error
      : 'Could not update this spec-change request';
  throw new TaskStartError(message, typeof body?.code === 'string' ? body.code : undefined);
}

async function viewSpecDiffRequest(input: TaskSpecDiffRequest): Promise<TaskSpecDiffView> {
  const response = await fetch('api/yapa.task-spec-diff', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      taskId: input.taskId,
      collection: input.collection,
      session: input.currentSessionId,
      ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
    }),
  });
  const body = await response.json().catch(() => ({})) as { proposal?: PendingSpecProposal; message?: string; error?: string };
  if (response.ok && body.proposal) return { proposal: body.proposal };
  throw new TaskStartError(
    typeof body?.message === 'string' && body.message
      ? body.message
      : typeof body?.error === 'string' && body.error
        ? body.error
        : 'Could not generate this batch\'s diff',
  );
}

export async function loadActiveSpec(collection: string): Promise<ActiveSpecView | null> {
  const response = await fetch(`api/yapa.spec?collection=${encodeURIComponent(collection)}`, {
    headers: { accept: 'application/json' },
  });
  if (!response.ok) {
    let body: any;
    try { body = await response.json(); } catch { /* no JSON body */ }
    throw new TaskStartError(
      typeof body?.message === 'string' && body.message
        ? body.message
        : typeof body?.error === 'string' && body.error ? body.error : 'Could not read the active project spec',
      typeof body?.code === 'string' ? body.code : undefined,
    );
  }
  const body = await response.json() as { spec?: ActiveSpecView | null };
  return body.spec ?? null;
}

async function approveSpecRequest(input: TaskSpecApprovalRequest): Promise<void> {
  const response = await fetch('api/yapa.spec-approve', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(input),
  });
  if (response.ok) return;
  let body: any;
  try { body = await response.json(); } catch { /* no JSON body */ }
  const message = typeof body?.message === 'string' && body.message
    ? body.message
    : typeof body?.error === 'string' && body.error
      ? body.error
      : 'Could not approve this spec change';
  throw new TaskStartError(message, typeof body?.code === 'string' ? body.code : undefined);
}

async function targetSession(
  services: TaskStartServices,
  request: TaskSessionActionRequest,
): Promise<{ sessionId: string; created: boolean }> {
  if (request.target === 'current') return { sessionId: request.currentSessionId, created: false };
  const uiWorkspace = services.uiWorkspace;
  if (!request.workspaceId || typeof uiWorkspace?.connectWorkspace !== 'function') {
    throw new TaskStartError('No workspace is available for a new session', 'no_workspace');
  }
  const sessionId = await uiWorkspace.connectWorkspace(request.workspaceId);
  if (!sessionId) throw new Error('Could not create a new session');
  return { sessionId, created: true };
}

async function sendPrompt(
  services: TaskStartServices,
  sessionId: string,
  prompt: string,
  kind: 'task' | 'review' | 'decision',
): Promise<void> {
  const sessions = services.sessions;
  if (!sessions || typeof sessions.using !== 'function') {
    throw new Error('The Session API is unavailable');
  }
  await sessions.using(sessionId, { source: 'yapaTaskAction' }, async (reference: any) => {
    const result = await reference.binding.session.prompt(
      [{ type: 'text', text: prompt }],
      'queue',
    );
    if (!result || result.ok !== true) {
      const failure = result && result.ok === false ? result.error : undefined;
      const detail = typeof failure === 'object' && failure !== null
        ? [failure.code, failure.message].filter(Boolean).join(': ')
        : typeof failure === 'string' ? failure : '';
      throw new Error(detail
        ? `Could not send the ${kind} prompt: ${detail}`
        : `Could not send the ${kind} prompt`);
    }
  });
}

function openSession(services: TaskStartServices, sessionId: string): void {
  if (typeof services.uiWorkspace?.openSession === 'function') services.uiWorkspace.openSession(sessionId);
}

export function createTaskStartActions(services: TaskStartServices): TaskStartActions {
  const claim = services.claim ?? claimTask;
  const applyDecision = services.decide ?? decideTask;
  const readSpec = services.loadSpec ?? loadActiveSpec;
  const applySpecApproval = services.approveSpec ?? approveSpecRequest;
  const applySpecChange = services.saveSpecChange ?? saveSpecChangeText;
  const applySpecDiff = services.viewSpecDiff ?? viewSpecDiffRequest;
  return {
    async open(request: TaskOpenRequest): Promise<void> {
      const collection = request.collection.trim();
      if (!collection) throw new Error('The task collection is unavailable');
      if (!request.currentSessionId) throw new Error('The Session is unavailable');

      setTaskCard(request.currentSessionId, {
        task: request.task,
        collection,
        ...(request.workspaceId ? { workspaceId: request.workspaceId } : {}),
      });
    },

    async start(request: TaskStartRequest): Promise<void> {
      const collection = request.collection.trim();
      if (!collection) throw new Error('The task collection is unavailable');
      if (!request.prompt.trim()) throw new Error('The task has no work prompt');
      if (!request.currentSessionId) throw new Error('The Session is unavailable');

      const target = await targetSession(services, request);
      await claim({ taskId: request.taskId, collection, sessionId: target.sessionId });
      await sendPrompt(services, target.sessionId, request.prompt, 'task');
      if (target.created) openSession(services, target.sessionId);
    },

    async notify(sessionId: string, text: string): Promise<void> {
      if (!sessionId || !text.trim()) return;
      await sendPrompt(services, sessionId, text, 'decision');
    },

    async review(request: TaskReviewRequest): Promise<void> {
      const collection = request.collection.trim();
      if (!collection) throw new Error('The task collection is unavailable');
      if (!request.prompt.trim()) throw new Error('The review prompt is empty');
      if (!request.currentSessionId) throw new Error('The Session is unavailable');

      const target = await targetSession(services, request);
      await sendPrompt(services, target.sessionId, request.prompt, 'review');
      if (target.created) openSession(services, target.sessionId);
    },

    async decide(request: TaskReviewDecisionRequest): Promise<void> {
      const collection = request.collection.trim();
      if (!collection) throw new Error('The task collection is unavailable');
      if (!request.currentSessionId) throw new Error('The Session is unavailable');
      if (request.decision !== 'accept' && request.decision !== 'reject') {
        throw new Error('Unknown review decision');
      }
      await applyDecision({ ...request, collection });
    },

    async loadSpec(collection: string): Promise<ActiveSpecView | null> {
      const name = collection.trim();
      if (!name) throw new Error('The task collection is unavailable');
      return readSpec(name);
    },

    async approveSpec(request: TaskSpecApprovalRequest): Promise<void> {
      const collection = request.collection.trim();
      const content = request.content.trim();
      const evidence = request.evidence.trim();
      if (!collection) throw new Error('The task collection is unavailable');
      if (!request.taskId) throw new Error('The spec-change request is unavailable');
      const expectedRevision = request.expectedRevision.trim();
      if (!expectedRevision) throw new Error('Reload the task to read the active spec revision');
      if (!content) throw new Error('The spec content is empty');
      if (!evidence) throw new Error('Evidence is required to approve a spec change');
      await applySpecApproval({ ...request, collection, expectedRevision, content, evidence });
    },

    async saveSpecChange(request: TaskSpecChangeTextRequest): Promise<void> {
      const collection = request.collection.trim();
      const proposedChange = request.proposedChange.trim();
      if (!collection) throw new Error('The task collection is unavailable');
      if (!request.taskId) throw new Error('The spec-change request is unavailable');
      if (!proposedChange) throw new Error('The proposed change text is empty');
      await applySpecChange({ ...request, collection, proposedChange });
    },

    async viewSpecDiff(request: TaskSpecDiffRequest): Promise<TaskSpecDiffView> {
      const collection = request.collection.trim();
      if (!collection) throw new Error('The task collection is unavailable');
      if (!request.taskId) throw new Error('The spec-change batch is unavailable');
      if (!request.currentSessionId) throw new Error('The Session is unavailable');
      return applySpecDiff({ ...request, collection });
    },
  };
}

/** Turn a Host/client start failure into the message the card should show. */
export function taskStartErrorMessage(error: unknown, t: Translate): string {
  return taskActionErrorMessage(error, t, 'tasks.start.failed');
}

/** Turn a Host/client review failure into the message the card should show. */
export function taskReviewErrorMessage(error: unknown, t: Translate): string {
  return taskActionErrorMessage(error, t, 'tasks.review.failed');
}

/** Turn a Host/client proposed-task decision failure into the message the card should show. */
export function taskDecisionErrorMessage(error: unknown, t: Translate): string {
  return taskActionErrorMessage(error, t, 'tasks.decision.failed');
}

/** Turn a human spec-approval failure into the card's message. */
export function taskSpecApprovalErrorMessage(error: unknown, t: Translate): string {
  return taskActionErrorMessage(error, t, 'tasks.spec.failed');
}

function taskActionErrorMessage(error: unknown, t: Translate, fallbackKey: string): string {
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? (error as { code?: unknown }).code
    : undefined;
  if (code === 'task_intake') return t('tasks.start.proposed');
  if (code === 'no_workspace') return t('tasks.start.noWorkspace');
  const message = error instanceof Error ? error.message.trim() : '';
  return message || t(fallbackKey);
}
