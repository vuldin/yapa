/**
 * Authenticated route for editing a spec-change request's proposed-change text
 * from the Session panel pop-up. The text is the request's goal and generation
 * detail; View Diff generates a revision against the currently active spec,
 * so no spec body or diff is stored here.
 */
import type { Context } from '@deepseek-ai/cordis';
import {
  getConfig,
  getTask,
  isSpecChangeBatchTask,
  isSpecChangeRequestTask,
  isTaskClosed,
  SpecChangeBatchOwnerError,
  SpecChangeBriefStaleError,
  updateSpecChangeBrief,
  updateTask,
} from '@yapa/core';

export const TASK_SPEC_CHANGE_PATH = '/api/yapa.task-spec-change';
const MAX_PROPOSED_CHANGE_CHARS = 8000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundedText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text && text.length <= max ? text : undefined;
}

function headers(): { 'cache-control': string } {
  return { 'cache-control': 'no-store' };
}

/** Register POST /api/yapa.task-spec-change on the authenticated Web connection. */
export function registerTaskSpecChangeRoute(ctx: Context): void {
  ctx.inject(['connection'], (connectionCtx) => {
    const connection = (connectionCtx as any).connection;
    if (!connection?.fetch || typeof connection.fetch.register !== 'function') return;
    connection.fetch.register({
      path: TASK_SPEC_CHANGE_PATH,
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
        const proposedChange = boundedText(body.proposedChange, MAX_PROPOSED_CHANGE_CHARS);
        const expectedVersion = typeof body.expectedVersion === 'number' && Number.isInteger(body.expectedVersion)
          ? body.expectedVersion : undefined;
        if (!taskId || !collection || !proposedChange) {
          return Response.json({
            error: `taskId, collection and proposedChange (at most ${MAX_PROPOSED_CHANGE_CHARS} characters) are required`,
          }, { status: 400, headers: headers() });
        }
        try {
          const task = await getTask(taskId);
          if (!task || task.collection !== collection || isTaskClosed(task.metadata)
            || !isSpecChangeRequestTask(task.metadata) || task.metadata.spec_change_request.publishedRevisionId) {
            return Response.json({
              code: 'task_spec_change_closed',
              error: 'Spec-change request is no longer open',
              message: 'This spec-change request is no longer open; refresh the task list.',
            }, { status: 409, headers: headers() });
          }
          if (isSpecChangeBatchTask(task.metadata)) {
            if (expectedVersion === undefined) {
              return Response.json({
                code: 'spec_brief_version_required',
                error: 'This review-brief write needs expectedVersion: the brief version it started from',
                message: 'Reload the batch task and save the review brief again.',
              }, { status: 409, headers: headers() });
            }
            const username = getConfig().USERNAME.trim();
            if (!username) {
              return Response.json({
                code: 'spec_user_required',
                error: 'A YAPA user identity is required to edit a spec-change batch brief',
              }, { status: 409, headers: headers() });
            }
            const saved = await updateSpecChangeBrief(taskId, {
              text: proposedChange,
              expectedVersion,
              owner: `user:${username}`,
              updatedBy: username,
            });
            return Response.json({
              id: taskId,
              collection,
              proposedChange: saved.text,
              briefVersion: saved.version,
              changed: saved.changed,
              ...(saved.invalidatedProposal ? { invalidatedProposal: saved.invalidatedProposal } : {}),
            }, { headers: headers() });
          }
          const request = task.metadata.spec_change_request;
          await updateTask(taskId, {
            spec_change_request: { ...request, proposedChange },
          }, { actor: 'user' });
          return Response.json({
            id: taskId,
            collection,
            proposedChange,
          }, { headers: headers() });
        } catch (error) {
          if (error instanceof SpecChangeBriefStaleError) {
            return Response.json({
              code: 'spec_brief_stale',
              error: 'The review brief changed',
              message: 'The review brief was changed by someone else after you started editing. Your edit is kept; reload the brief to merge it.',
              currentVersion: error.currentVersion,
              currentText: error.currentText,
            }, { status: 409, headers: headers() });
          }
          if (error instanceof SpecChangeBatchOwnerError) {
            return Response.json({
              code: 'spec_batch_owner',
              error: 'Another session is drafting this spec-change batch',
              message: error.message,
              holder: error.holder,
            }, { status: 409, headers: headers() });
          }
          const message = error instanceof Error && error.message ? error.message : 'Could not update this spec-change request';
          return Response.json({
            code: 'task_spec_change_failed',
            error: 'Could not update this spec-change request',
            message,
          }, { status: 400, headers: headers() });
        }
      },
    });
  });
}
