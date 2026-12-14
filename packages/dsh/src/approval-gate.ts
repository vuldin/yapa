/**
 * Approval gate for destructive/costly yapa tools.
 *
 * A `tools/pre-execute` listener returns `ask` for gated tools **only when the
 * session is in `ask` policy** — under `never` (the danger-full-access preset)
 * the user has opted out of prompts, and the call proceeds. This layers on the
 * harness approval service (GUI prompt + audit events) instead of yapa's
 * `confirm: true` params, which remain as a second gate where money is spent.
 *
 * Disable with `approvalGate: false` in the plugin config / settings.
 *
 * @module yapa/approval-gate
 */
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-tools';
import type {} from '@deepseek-ai/dsh-user-approval';
import type { ResolvedConfig } from './config.js';

/** Irreversible or money-spending tools gated behind approval. */
const GATED = new Set([
  'yapa_memory_forget',
  'yapa_task_delete',
  'yapa_collection_delete',
  'yapa_trash', // only its purge (see below)
  'yapa_storage_import',
  'yapa_training_trigger',
  'yapa_training_cancel',
  'yapa_adapter_promote',
  'yapa_adapter_demote',
  'yapa_system_prompt_activate',
  'yapa_system_prompt_deactivate',
]);

/** Resolve the effective approval policy for the calling agent's session. */
function effectivePolicy(ctx: Context, exec: { agent?: { session: unknown } }): 'ask' | 'never' {
  const session = exec.agent?.session as Parameters<Context['approval']['overrideOf']>[0] | undefined;
  const override = session && ctx.approval ? ctx.approval.overrideOf(session) : undefined;
  // No session override → deployment default, derived from DSH_PERMISSION_MODE
  // exactly like the base profile's approval row.
  return override
    ?? (process.env.DSH_PERMISSION_MODE === 'danger-full-access' ? 'never' : 'ask');
}

export function registerApprovalGate(ctx: Context, getResolved: () => ResolvedConfig): void {
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (!getResolved().approvalGate) return next();
    if (!GATED.has(exec.name)) return next();
    // yapa_trash only asks for a purge; when its arguments can't be seen, it asks.
    if (exec.name === 'yapa_trash') {
      const args = (exec as { args?: { action?: unknown }; input?: { action?: unknown } }).args ?? (exec as { input?: { action?: unknown } }).input;
      if (args && args.action !== 'purge') return next();
    }
    if (effectivePolicy(ctx, exec as never) !== 'ask') return next();
    const reason = exec.name === 'yapa_task_delete'
      ? 'YAPA: "yapa_task_delete" permanently removes the task and its history. Close it as duplicate/cancelled with yapa_task_close instead unless you really need it gone.'
      : `YAPA: "${exec.name}" is destructive or incurs external cost.`;
    return {
      kind: 'ask',
      reason,
    };
  });
}
