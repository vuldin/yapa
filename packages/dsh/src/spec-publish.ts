/**
 * Human spec approval through the harness approval prompt.
 *
 * An agent proposes a revision with `yapa_spec_publish`; the person approves it
 * in DSH's own approval prompt, the same human-only channel that gates file
 * access, deletes and sandbox escalations. An agent can request that prompt but
 * cannot answer it.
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
import type { Context } from '@deepseek-ai/cordis';
import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import { defineTool } from '@deepseek-ai/dsh-tools';
import type {} from '@deepseek-ai/dsh-user-approval';
import {
  analyzeSpecRevision,
  getActiveProjectSpec,
  getConfig,
  getTask,
  isTaskClosed,
  parseSpecClauses,
  publishHumanSpecChange,
} from '@yapa/core';
import { effectivePolicy } from './approval-gate.js';

export const SPEC_PUBLISH_TOOL = 'yapa_spec_publish';
export const SPEC_PUBLISH_CHANNEL = 'dsh-approval-prompt';

const MAX_CONTENT_CHARS = 200_000;
const MAX_EVIDENCE_CHARS = 2000;

const text = (t: string): ContentBlock[] => [{ type: 'text', text: t }];

interface PublishArgs {
  request_id?: unknown;
  content?: unknown;
  evidence?: unknown;
  expected_revision?: unknown;
}

function parseArgs(raw: unknown): PublishArgs {
  if (typeof raw === 'string') {
    try { return JSON.parse(raw) as PublishArgs; } catch { return {}; }
  }
  return raw && typeof raw === 'object' ? raw as PublishArgs : {};
}

/** What the person is asked to approve, or why the call is refused before asking. */
export async function describeSpecPublish(raw: unknown): Promise<{ ok: true; summary: string } | { ok: false; reason: string }> {
  const args = parseArgs(raw);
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
  if (!getConfig().USERNAME.trim()) return { ok: false, reason: 'a YAPA user identity is required to approve a spec change' };

  const change = analyzeSpecRevision(active.content, content);
  const titles = new Map(parseSpecClauses(content).map(c => [c.id, c.title]));
  const list = (ids: string[]) => ids.map(id => (titles.get(id) ? `${id} (${titles.get(id)})` : id)).join(', ') || 'none';
  const lines = [
    `YAPA spec approval: publish a new revision of the ${task.collection} spec as approved by ${getConfig().USERNAME}.`,
    `Request: ${requestId}. Replaces active revision ${active.id} (sequence ${active.sequence}).`,
    `Adds: ${list(change.addedClauseIds)}.`,
    `Changes: ${list(change.changedClauseIds)}.`,
    `Removes: ${list(change.removedClauseIds)}.`,
    ...(change.authorityChangedClauseIds.length ? [`Authority markers change on: ${change.authorityChangedClauseIds.join(', ')}.`] : []),
    ...(change.nonClauseChanged ? ['Text outside clauses changes too.'] : []),
    `Evidence: ${evidence.length > 300 ? `${evidence.slice(0, 297)}...` : evidence}`,
    'Approve only if you have reviewed this revision.',
  ];
  return { ok: true, summary: lines.join('\n') };
}

/**
 * Register the gate, the approval observer and the tool. Returns a disposer.
 * `approvals` is exposed for tests; production uses the module's own set.
 */
export function registerSpecPublish(
  ctx: Context,
  onRegister?: (name: string) => void,
  approvals: Set<string> = new Set(),
): () => void {
  const disposers: Array<() => void> = [];

  disposers.push(ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name !== SPEC_PUBLISH_TOOL) return next();
    const described = await describeSpecPublish((exec as { arguments?: unknown }).arguments);
    if (!described.ok) return { kind: 'deny', reason: `YAPA spec approval refused: ${described.reason}` };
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
    if (req.toolName === SPEC_PUBLISH_TOOL && req.callId && outcome === 'allowed-once') {
      approvals.add(String(req.callId));
    }
    return outcome;
  }) as unknown as () => void);

  const def = defineTool({
    name: SPEC_PUBLISH_TOOL,
    description:
      'Publish a project spec revision for an open spec-change request, as approved by the person. '
      + 'The person always approves it in the harness approval prompt, which shows what the revision adds, changes and removes; '
      + 'an agent can propose a revision but never approve one. Read the active spec first (yapa_project_spec) and pass the complete revised content.',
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
      const described = await describeSpecPublish(args);
      if (!described.ok) throw new Error(`YAPA spec approval refused: ${described.reason}`);
      const result = await publishHumanSpecChange(String(args.request_id), {
        content: String(args.content),
        evidence: String(args.evidence),
        approvedBy: getConfig().USERNAME,
        channel: SPEC_PUBLISH_CHANNEL,
      });
      const rechecked = Array.isArray(result.rechecked) ? result.rechecked.length : 0;
      return {
        summary: `Published revision ${result.revision.id} (sequence ${result.revision.sequence}) for request ${args.request_id}, approved by ${getConfig().USERNAME} in the approval prompt. `
          + `Request completed: ${result.requestCompleted ? 'yes' : 'no'}; waiting tasks re-checked: ${rechecked}.`,
        revision: result.revision.id,
      };
    },
    presentCall: args => ({ card: 'generic', title: `Publish spec revision for ${args.request_id}`, kind: 'edit' }),
  });
  onRegister?.(def.name);
  disposers.push(ctx.tools.register(def));

  return () => { for (const d of disposers.reverse()) d(); };
}
