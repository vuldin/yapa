/** Client-side orchestration for the session task card: open a card, approve to claim and prompt. */
import type { YapaTaskView } from '../status-types.js';
import type { Translate } from './format.js';
import { setTaskCard } from './task-card-store.js';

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

export interface TaskStartActions {
  /** Show the task card in this Session; the card chooses whether the action runs here or in a new Session. */
  open(request: TaskOpenRequest): Promise<void>;
  /** Claim the task for the chosen Session, then send the approved work prompt. */
  start(request: TaskStartRequest): Promise<void>;
  /** Explain the task and guide acceptance; never claims or moves it out of proposed. */
  review(request: TaskReviewRequest): Promise<void>;
}

export interface TaskStartServices {
  sessions?: any;
  uiWorkspace?: any;
  claim?: TaskStartClaim;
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

export type TaskCardAction = 'review' | 'start' | 'none';

/** What the session task card can offer, from the task's state and claim. */
export function taskCardAction(task: Pick<YapaTaskView, 'status' | 'claim'>): TaskCardAction {
  if (task.status === 'proposed') return 'review';
  if (task.status === 'verifying') return 'none';
  if (task.claim && task.claim.kind !== 'none') return 'none';
  return 'start';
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
  kind: 'task' | 'review',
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

    async review(request: TaskReviewRequest): Promise<void> {
      const collection = request.collection.trim();
      if (!collection) throw new Error('The task collection is unavailable');
      if (!request.prompt.trim()) throw new Error('The review prompt is empty');
      if (!request.currentSessionId) throw new Error('The Session is unavailable');

      const target = await targetSession(services, request);
      await sendPrompt(services, target.sessionId, request.prompt, 'review');
      if (target.created) openSession(services, target.sessionId);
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

function taskActionErrorMessage(error: unknown, t: Translate, fallbackKey: string): string {
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? (error as { code?: unknown }).code
    : undefined;
  if (code === 'task_intake') return t('tasks.start.proposed');
  if (code === 'task_verifying') return t('tasks.start.verifying');
  if (code === 'no_workspace') return t('tasks.start.noWorkspace');
  const message = error instanceof Error ? error.message.trim() : '';
  return message || t(fallbackKey);
}
