/**
 * Claim before work (vuldin-780, decision gswq18 option D).
 *
 * Before a file-changing tool runs in a project with an active spec, the
 * session's admissible task is claimed through the normal path (intake,
 * definition of ready, claim-time spec check; no bypass). When no admissible
 * task can be claimed, the tool is denied by default and the reason says why;
 * `YAPA_CLAIM_GATE=warn` restores the non-blocking warning and `off` disables
 * the gate. This implements YAPA-FLOW-1's claimed-task guarantee, the explicit
 * exception to its warn-first rule for new constraints.
 *
 * Host-neutral: DSH (tools/pre-execute) and Claude Code (PreToolUse) both call
 * claimBeforeWork with the session's candidate task ids.
 *
 * @module yapa/tasks/claim-gate
 */
import { getConfig } from '../config.js';
import { getActiveProjectSpec } from '../specs/store.js';
import { getSpecRevalidation, specRevalidationHoldMessage } from '../specs/revalidation.js';
import { isProgramTask, isTaskClosed } from './status.js';
import { listTasks } from './list.js';
import { getTask, updateTask } from './update.js';
import { nextTasks } from './next.js';

/** Tools that change files. Shell tools are gated only for state-changing commands (isStateChangingCommand); a read-only command must not warn or be denied. */
export const FILE_CHANGING_TOOLS = new Set([
  'apply_patch', 'edit', 'write', 'write_file', 'create_file', 'multi_edit', 'multiedit',
  'notebook_edit', 'notebookedit', 'delete_file', 'str_replace',
]);

export function isFileChangingTool(name: string): boolean {
  return FILE_CHANGING_TOOLS.has(name.trim().toLowerCase().replace(/^mcp__[^_]+__/, ''));
}

/** Shell tools whose command can change project state. */
const SHELL_TOOLS = new Set(['bash', 'shell', 'exec', 'run_command', 'terminal', 'powershell', 'pwsh']);

/**
 * Commands that record or publish work: git commit/push/merge/rebase/
 * cherry-pick/tag/revert/am/apply/reset, and opening or merging a pull
 * request. Read-only commands (status, log, diff, tests, builds) are not
 * matched, so they are never gated (vuldin-872).
 */
const STATE_CHANGING_COMMAND = /(?:^|[;&|(\s"'`])(?:git\s+(?:-[^\s]+\s+(?:[^\s-][^\s]*\s+)?)*(?:commit|push|merge|rebase|cherry-pick|tag|revert|am|apply|reset|stash\s+(?:push|pop|apply|drop))\b|gh\s+pr\s+(?:create|merge)\b|gh\s+release\s+create\b|npm\s+publish\b)/;

/** The command a shell tool call runs, from its arguments (string or object form). */
export function commandOf(args: unknown): string {
  let a: unknown = args;
  if (typeof a === 'string') { try { a = JSON.parse(a); } catch { return a as string; } }
  if (!a || typeof a !== 'object') return '';
  const o = a as Record<string, unknown>;
  const c = o.command ?? o.cmd ?? o.script;
  return Array.isArray(c) ? c.join(' ') : typeof c === 'string' ? c : '';
}

/** A shell tool call whose command changes project state (see STATE_CHANGING_COMMAND). */
export function isStateChangingCommand(name: string, args: unknown): boolean {
  if (!SHELL_TOOLS.has(name.trim().toLowerCase().replace(/^mcp__[^_]+__/, ''))) return false;
  return STATE_CHANGING_COMMAND.test(commandOf(args));
}

/** A tool call that is work on the session's task: a file change, or a state-changing shell command. */
export function isWorkToolCall(name: string, args?: unknown): boolean {
  return isFileChangingTool(name) || isStateChangingCommand(name, args);
}

export interface ClaimGateInput {
  collection: string;
  sessionId: string;
  /** The session's task, in order of preference: primary, flow parent, goal and prompt-named ids. */
  candidateIds: readonly string[];
  /** Ready tasks the session created but did not claim; named in the warning, never claimed by guess. */
  createdIds?: readonly string[];
}

export type ClaimGateResult =
  | { action: 'allow'; holding: string; claimed?: false }
  | { action: 'allow'; claimed: true; holding: string }
  | { action: 'allow'; inactive: true }
  | { action: 'warn' | 'deny'; reason: string };

const isActive = (status: unknown) => status === 'in_progress' || status === 'verifying';

function heldBy(meta: Record<string, any>, sessionId: string): boolean {
  let claim = meta.claim as { session?: string } | string | undefined;
  if (typeof claim === 'string') { try { claim = JSON.parse(claim) as { session?: string }; } catch { claim = undefined; } }
  return claim?.session === sessionId || meta.claim_unshared === sessionId;
}

/**
 * Make sure the session holds a claim before a file-changing tool runs, or
 * say why it can't. Never throws: a store or spec read failure is reported as
 * the configured denial or warning, not swallowed.
 */
export async function claimBeforeWork(input: ClaimGateInput): Promise<ClaimGateResult> {
  const { collection, sessionId } = input;
  const hold = getSpecRevalidation(collection);
  if (hold) {
    return {
      action: 'deny',
      reason: specRevalidationHoldMessage(hold, 'file changes and state-changing git or gh commands'),
    };
  }
  if (getConfig().CLAIM_GATE === 'off') return { action: 'allow', inactive: true };
  // Without an active spec the session's task is still claimed when work
  // starts, but nothing warns or denies: the gate's enforcement is for
  // spec-governed projects.
  let governed = true;
  const blocked = (reason: string): ClaimGateResult => (governed
    ? { action: getConfig().CLAIM_GATE === 'warn' ? 'warn' : 'deny', reason }
    : { action: 'allow', inactive: true });
  try {
    governed = !!await getActiveProjectSpec(collection);

    // Already holding a claim in this project: nothing to do.
    for (const status of ['in_progress', 'verifying'] as const) {
      const held = (await listTasks({ collection, status })).find(t => heldBy(t.metadata, sessionId));
      if (held) return { action: 'allow', holding: held.id };
    }

    const reasons: string[] = [];
    for (const id of [...new Set(input.candidateIds)]) {
      const task = await getTask(id).catch(() => null);
      if (!task || task.collection !== collection || isTaskClosed(task.metadata)) continue;
      // A parent is the session's scope, never its claim: the work is one of
      // its children, so claim the next one nobody else holds.
      if (isProgramTask(task.metadata)) {
        try {
          const next = await nextTasks({ collection, parent: task.id, claim: true, session: sessionId });
          const claimed = next.claimed;
          if (claimed && claimed.kind !== 'refused') return { action: 'allow', claimed: true, holding: claimed.id };
          const held = next.skipped.filter(s => s.reason.startsWith('claimed by')).map(s => s.id);
          reasons.push(next.parent && next.parent.open === 0
            ? `parent ${task.id} has no open child tasks`
            : `parent ${task.id} has no child task ready for this session${held.length ? ` (${held.join(', ')} held by other sessions)` : ''}`);
        } catch (e) {
          reasons.push(`parent ${task.id}: no child could be claimed: ${e instanceof Error ? e.message : String(e)}`);
        }
        continue;
      }
      if (isActive(task.metadata.status)) {
        if (heldBy(task.metadata, sessionId)) return { action: 'allow', holding: task.id };
        reasons.push(`${task.id} is already in progress for another session`);
        continue;
      }
      try {
        // Proposed work is accepted through intake and spec admission first.
        if (task.metadata.status === 'proposed') await updateTask(task.id, { status: 'pending' }, { session: sessionId, actor: 'supervisor' });
        await updateTask(task.id, { status: 'in_progress' }, { session: sessionId, actor: 'supervisor' });
        return { action: 'allow', claimed: true, holding: task.id };
      } catch (e) {
        reasons.push(`${task.id} could not be claimed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    const created = [...new Set(input.createdIds ?? [])].filter(id => !input.candidateIds.includes(id));
    const why = reasons.length
      ? reasons.join('; ')
      : 'no task is bound to this session (no claimed task, goal, todo-list umbrella or task named in the prompt)';
    const hint = created.length
      ? ` If this work belongs to ${created.join(', ')} (created this session), claim it with yapa_task_update status in_progress.`
      : ' Claim the task this work belongs to (yapa_task_update status in_progress, or yapa_task_next claim: true), or create one for it.';
    return blocked(`YAPA: this file change in ${collection} is not covered by a task claim: ${why}.${hint}`);
  } catch (e) {
    return blocked(`YAPA: could not check this session's task claim in ${collection}: ${e instanceof Error ? e.message : String(e)}.`);
  }
}
