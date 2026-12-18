/**
 * Authenticated Web routes for the human-only project-spec surface.
 *
 * GET  /api/yapa.spec          reads the active spec revision for a collection.
 * POST /api/yapa.spec-approve  publishes a human-approved revision for an open
 *                               spec-change request task.
 * POST /api/yapa.spec-edit     publishes a person's direct edit of the active
 *                               spec as a new human-approved revision
 *                               (YAPA-SPECS-2); refused when it is stale.
 *
 * The approval route is deliberately only a Web connection route: YAPA's agent
 * tools and MCP server do not register it. The runner (person) comes from the
 * local YAPA identity and the channel is fixed here, never supplied by an
 * agent caller.
 */
import type { Context } from '@deepseek-ai/cordis';
import {
  getActiveProjectSpec,
  getConfig,
  getTask,
  isTaskClosed,
  projectSpecReadView,
  publishHumanSpecChange,
  publishHumanSpecEdit,
} from '@yapa/core';

export const SPEC_PATH = '/api/yapa.spec';
export const SPEC_APPROVAL_PATH = '/api/yapa.spec-approve';
export const SPEC_EDIT_PATH = '/api/yapa.spec-edit';
export const SPEC_APPROVAL_CHANNEL = 'dsh-web';

const MAX_CONTENT_CHARS = 200_000;
const MAX_EVIDENCE_CHARS = 2000;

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

function errorResponse(error: unknown, status = 400): Response {
  const code = typeof error === 'object' && error !== null && 'code' in error
    && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : 'spec_error';
  const message = error instanceof Error && error.message ? error.message : 'Could not complete the spec operation';
  return Response.json({ code, error: message, message }, { status, headers: headers() });
}

/** Register the authenticated spec read and human approval routes. */
export function registerSpecRoute(ctx: Context): void {
  ctx.inject(['connection'], (connectionCtx) => {
    const connection = (connectionCtx as any).connection;
    if (!connection?.fetch || typeof connection.fetch.register !== 'function') return;

    connection.fetch.register({
      path: SPEC_PATH,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request: Request) => {
        const collection = boundedText(new URL(request.url, 'http://localhost').searchParams.get('collection'), 64);
        if (!collection) {
          return Response.json({ error: 'collection is required' }, { status: 400, headers: headers() });
        }
        try {
          const active = await getActiveProjectSpec(collection);
          return Response.json({
            spec: active ? projectSpecReadView(collection, active) : null,
          }, { headers: headers() });
        } catch (error) {
          return errorResponse(error, 409);
        }
      },
    });

    connection.fetch.register({
      path: SPEC_EDIT_PATH,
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
        const collection = boundedText(body.collection, 64);
        const expectedRevision = typeof body.expectedRevision === 'string' ? body.expectedRevision.trim() : '';
        const content = typeof body.content === 'string' ? body.content : '';
        const note = typeof body.note === 'string' ? body.note.trim() : '';
        if (!collection || !expectedRevision || !content.trim()) {
          return Response.json({
            error: 'collection, expectedRevision and content are required',
          }, { status: 400, headers: headers() });
        }
        if (content.length > MAX_CONTENT_CHARS) {
          return Response.json({ error: 'The spec content is too large' }, { status: 400, headers: headers() });
        }
        if (note.length > MAX_EVIDENCE_CHARS) {
          return Response.json({
            error: `note must be at most ${MAX_EVIDENCE_CHARS} characters`,
          }, { status: 400, headers: headers() });
        }
        const approvedBy = getConfig().USERNAME;
        if (!approvedBy.trim()) {
          return Response.json({ error: 'A YAPA user identity is required to save a spec edit' }, { status: 409, headers: headers() });
        }
        try {
          const result = await publishHumanSpecEdit({
            project: collection,
            expectedRevision,
            content,
            approvedBy,
            channel: SPEC_APPROVAL_CHANNEL,
            ...(note ? { note } : {}),
          });
          return Response.json({
            revision: result.revision.id,
            sequence: result.revision.sequence,
            requestId: result.requestId,
            rechecked: result.rechecked.length,
            changes: result.changes,
            spec: projectSpecReadView(collection, result.revision),
          }, { headers: headers() });
        } catch (error) {
          if ((error as { code?: unknown })?.code === 'spec_revision_stale') {
            return Response.json({
              code: 'spec_revision_stale',
              error: 'The active spec revision changed',
              message: 'The spec changed after you started editing. Your edit is kept; copy it, reopen the spec and apply it to the current revision.',
              activeRevision: (error as { activeRevisionId?: string }).activeRevisionId,
            }, { status: 409, headers: headers() });
          }
          return errorResponse(error, 409);
        }
      },
    });

    connection.fetch.register({
      path: SPEC_APPROVAL_PATH,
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
        const expectedRevision = typeof body.expectedRevision === 'string' ? body.expectedRevision.trim() : '';
        const content = typeof body.content === 'string' ? body.content : '';
        const evidence = typeof body.evidence === 'string' ? body.evidence.trim() : '';
        if (!taskId || !collection || !expectedRevision || !content.trim() || !evidence) {
          return Response.json({
            error: 'taskId, collection, expectedRevision, content and evidence are required',
          }, { status: 400, headers: headers() });
        }
        if (content.length > MAX_CONTENT_CHARS) {
          return Response.json({ error: 'The spec content is too large' }, { status: 400, headers: headers() });
        }
        if (evidence.length > MAX_EVIDENCE_CHARS) {
          return Response.json({
            error: `evidence must be at most ${MAX_EVIDENCE_CHARS} characters`,
          }, { status: 400, headers: headers() });
        }

        try {
          const active = await getActiveProjectSpec(collection);
          if (!active) {
            return Response.json({ error: 'No project spec is installed for this collection' }, { status: 409, headers: headers() });
          }
          if (active.id !== expectedRevision) {
            return Response.json({
              code: 'spec_revision_stale',
              error: 'The active spec revision changed',
              message: 'The active spec revision changed since this form loaded. Close and reopen the task to approve against the current revision.',
            }, { status: 409, headers: headers() });
          }
          const task = await getTask(taskId);
          if (!task || task.collection !== collection) {
            return Response.json({ error: 'Spec-change request not found' }, { status: 404, headers: headers() });
          }
          if (!task.metadata.spec_change_request) {
            return Response.json({ error: 'This task is not a spec-change request' }, { status: 409, headers: headers() });
          }
          if (isTaskClosed(task.metadata) || task.metadata.resolution || task.metadata.closed_at) {
            return Response.json({ error: 'This spec-change request is already closed' }, { status: 409, headers: headers() });
          }

          const approvedBy = getConfig().USERNAME;
          if (!approvedBy.trim()) {
            return Response.json({ error: 'A YAPA user identity is required to approve a spec change' }, { status: 409, headers: headers() });
          }
          const result = await publishHumanSpecChange(taskId, {
            content,
            evidence,
            approvedBy,
            channel: SPEC_APPROVAL_CHANNEL,
          });
          return Response.json({
            revision: result.revision.id,
            requestCompleted: result.requestCompleted,
            rechecked: result.rechecked,
          }, { headers: headers() });
        } catch (error) {
          return errorResponse(error, 409);
        }
      },
    });
  });
}
