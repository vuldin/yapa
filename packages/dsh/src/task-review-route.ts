/**
 * Authenticated task-review route for the Session panel's proposed-task card.
 *
 * Accepting moves a proposed task into ready (`pending`), enforcing the
 * definition of ready through `updateTask`. Rejecting closes it in place as
 * cancelled with the standard review reason. Any task that is no longer
 * proposed is refused so a stale card cannot change it.
 */
import type { Context } from '@deepseek-ai/cordis';
import {
  closeTask, getTask, isTaskClosed, TaskDefinitionOfReadyError, TaskExperimentError, TaskSpecAdmissionError, updateTask,
} from '@yapa/core';

export const TASK_REVIEW_PATH = '/api/yapa.task-review';
export const TASK_REJECTION_REASON = 'Rejected at task review';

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

/** Register POST /api/yapa.task-review on the authenticated Web connection. */
export function registerTaskReviewRoute(ctx: Context): void {
  ctx.inject(['connection'], (connectionCtx) => {
    const connection = (connectionCtx as any).connection;
    if (!connection?.fetch || typeof connection.fetch.register !== 'function') return;
    connection.fetch.register({
      path: TASK_REVIEW_PATH,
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
        const decision = body.decision;
        if (!taskId || !collection || (decision !== 'accept' && decision !== 'reject')) {
          return Response.json({ error: 'taskId, collection and decision (accept or reject) are required' }, { status: 400, headers: headers() });
        }
        const sessionId = boundedText(body.sessionId, 256);
        const context = { actor: 'user' as const, ...(sessionId ? { session: sessionId } : {}) };

        try {
          const task = await getTask(taskId);
          if (!task || task.collection !== collection || isTaskClosed(task.metadata) || task.metadata.status !== 'proposed') {
            return Response.json({
              code: 'task_not_proposed',
              error: 'Task is no longer proposed',
              message: 'This task is no longer proposed; refresh the task list.',
            }, { status: 409, headers: headers() });
          }
          if (decision === 'accept') {
            const updated = await updateTask(taskId, { status: 'pending' }, context);
            return Response.json({
              id: updated.id,
              collection: updated.collection ?? collection,
              status: 'pending',
            }, { headers: headers() });
          }
          const closed = await closeTask(taskId, {
            resolution: 'cancelled',
            reason: TASK_REJECTION_REASON,
          }, context);
          return Response.json({
            id: taskId,
            collection: closed.collection,
            status: 'complete',
            resolution: 'cancelled',
          }, { headers: headers() });
        } catch (error) {
          if (error instanceof TaskDefinitionOfReadyError) {
            return Response.json({
              code: 'task_definition_of_ready',
              error: 'Task is missing its definition of ready',
              message: error.message,
              missing: error.missing,
            }, { status: 409, headers: headers() });
          }
          if (error instanceof TaskExperimentError) {
            return Response.json({
              code: 'task_experiment',
              error: 'Task is missing experiment details',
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
          const message = error instanceof Error && error.message
            ? error.message
            : 'Could not update this task';
          return Response.json({
            code: 'task_review_failed',
            error: 'Could not update this task',
            message,
          }, { status: 400, headers: headers() });
        }
      },
    });
  });
}
