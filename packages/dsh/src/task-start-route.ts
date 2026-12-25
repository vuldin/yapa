/**
 * Authenticated task-start route for the Session panel's approval flow.
 *
 * The panel only offers this action for unclaimed open tasks. Once the user
 * approves, the client sends the target Session id here; `updateTask` claims
 * the task (in progress, or in place for a verifying task) and records the
 * claim, including the normal refusal when another session already holds it.
 * A parent task is not claimed: it becomes that Session's scope instead. The
 * client then sends the work prompt to that Session.
 */
import type { Context } from '@deepseek-ai/cordis';
import { setSessionParent } from './parent-scope.js';
import { detectCollection } from './scope.js';
import {
  assertTaskWorkspaceAccess, getTask, isProgramTask, isTaskClosed, personBlockedTaskIds, TaskClaimedError, TaskDefinitionOfReadyError, TaskIntakeError, TaskSpecAdmissionError, updateTask, WorkspaceAccessError,
} from '@yapa/core';

export const TASK_START_PATH = '/api/yapa.task-start';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundedText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim().slice(0, max);
  return text || undefined;
}

function headers(): { 'cache-control': string } {
  return { 'cache-control': 'no-store' };
}

/** Register POST /api/yapa.task-start on the authenticated Web connection. */
export function registerTaskStartRoute(ctx: Context): void {
  ctx.inject(['connection'], (connectionCtx) => {
    const connection = (connectionCtx as any).connection;
    if (!connection?.fetch || typeof connection.fetch.register !== 'function') return;
    connection.fetch.register({
      path: TASK_START_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request: Request) => {
        let body: unknown;
        try {
          body = await request.json();
        } catch {
          return Response.json({ error: 'Invalid JSON' }, { status: 400, headers: headers() });
        }
        if (!isRecord(body)) {
          return Response.json({ error: 'Invalid request' }, { status: 400, headers: headers() });
        }
        const taskId = boundedText(body.taskId, 128);
        const collection = boundedText(body.collection, 64);
        const sessionId = boundedText(body.sessionId, 256);
        if (!taskId || !collection || !sessionId) {
          return Response.json({ error: 'taskId, collection and sessionId are required' }, { status: 400, headers: headers() });
        }

        try {
          const task = await getTask(taskId);
          if (!task || task.collection !== collection || isTaskClosed(task.metadata)) {
            return Response.json({ error: 'Task is no longer open' }, { status: 409, headers: headers() });
          }
          if (task.metadata.status === 'proposed') {
            return Response.json({
              code: 'task_intake',
              error: 'Task is still proposed',
              message: new TaskIntakeError().message,
            }, { status: 409, headers: headers() });
          }
          // Workspace permission is the same rule the task tools use: the
          // session may start/claim only tasks its workspace permits.
          const liveSession = (ctx as any).sessions?.get?.(sessionId);
          const cwd = typeof liveSession?.header?.cwd === 'string' ? liveSession.header.cwd.trim() : '';
          if (cwd) {
            const detection = await detectCollection(cwd).catch(() => undefined);
            if (detection) assertTaskWorkspaceAccess(detection.collection, task.collection);
          }
          // Starting hands the task to an agent session; a task the shared
          // human-gate classification puts under Needs a person is refused,
          // including a verifying task (whose status transition has no
          // admission preflight of its own).
          let personBlocked: Set<string>;
          try {
            personBlocked = await personBlockedTaskIds(collection);
          } catch (error) {
            return Response.json({
              code: 'task_person_unavailable',
              error: 'Could not classify this task',
              message: `Could not check whether this task needs a person: ${error instanceof Error ? error.message : String(error)}`,
            }, { status: 503, headers: headers() });
          }
          if (personBlocked.has(taskId)) {
            return Response.json({
              code: 'task_needs_person',
              error: 'Task needs a person',
              message: 'This task needs a person before an agent can start it. Handle the person step or clear the block first.',
            }, { status: 409, headers: headers() });
          }
          // A parent is never claimed: starting it selects it as the
          // session's scope, and the session claims its children one at a
          // time (YAPA-FLOW-1, vuldin-786/872).
          if (isProgramTask(task.metadata)) {
            setSessionParent(sessionId, task.id, task.collection);
            return Response.json({ id: task.id, collection: task.collection, scope: 'parent' }, { headers: headers() });
          }
          // A verifying task is claimed in place (verification is agent-ready
          // work); any other open work starts in progress.
          const targetStatus = task.metadata.status === 'verifying' ? 'verifying' : 'in_progress';
          const updated = await updateTask(taskId, { status: targetStatus }, {
            session: sessionId,
            actor: 'user',
          });
          return Response.json({
            id: updated.id,
            collection: updated.collection ?? collection,
          }, { headers: headers() });
        } catch (error) {
          if (error instanceof WorkspaceAccessError) {
            return Response.json({
              code: 'workspace_access',
              error: 'Workspace access denied',
              message: error.message,
            }, { status: 409, headers: headers() });
          }
          if (error instanceof TaskIntakeError) {
            return Response.json({
              code: 'task_intake',
              error: 'Task is still proposed',
              message: error.message,
            }, { status: 409, headers: headers() });
          }
          if (error instanceof TaskClaimedError) {
            return Response.json({
              code: 'task_claimed',
              error: 'Task is already claimed',
              message: error.message,
            }, { status: 409, headers: headers() });
          }
          if (error instanceof TaskSpecAdmissionError) {
            return Response.json({
              code: 'task_spec_admission',
              error: 'Spec admission is not satisfied',
              message: error.message,
              gate: error.gate,
              reason: error.reason,
            }, { status: 409, headers: headers() });
          }
          if (error instanceof TaskDefinitionOfReadyError) {
            return Response.json({
              code: 'task_definition_of_ready',
              error: 'Definition of ready is incomplete',
              message: error.message,
              missing: error.missing,
            }, { status: 409, headers: headers() });
          }
          const message = error instanceof Error && error.message
            ? error.message
            : 'Could not start this task';
          return Response.json({
            code: 'task_start_failed',
            error: 'Could not start this task',
            message,
          }, { status: 400, headers: headers() });
        }
      },
    });
  });
}
