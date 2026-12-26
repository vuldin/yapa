/**
 * Host pre-tool refusal for code-work completion/integration bypasses
 * (YAPA-SCOPE-1): finish is the only path for completing or integrating code
 * work. Direct task tools stay available for non-code work.
 */
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-tools';
import {
  taskRequiresFinishBeforeCompletion, taskRequiresFinishForIntegration, taskStageFromInput,
} from '@yapa/core';
import type { ResolvedConfig } from './config.js';

const log = (msg: string): void => { process.stderr.write(`[yapa] Action gate: ${msg}\n`); };

function parseArgs(value: unknown): Record<string, any> {
  if (value && typeof value === 'object') return value as Record<string, any>;
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function actionBypassMessage(verb: 'finish' | 'integrate', taskId: string): string {
  return `Direct ${verb === 'integrate' ? 'integration' : 'completion'} of code task ${taskId} is refused because code work must go through the finish action. `
    + `Call yapa_act({ action: "finish", task: "${taskId}" }) instead; it runs the required checks, integrates, records evidence, and completes the task.`;
}

export function registerActionGate(ctx: Context, getResolved: () => ResolvedConfig): void {
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (!getResolved().tasksEnabled) return next();
    const name = String(exec.name ?? '');
    const args = parseArgs((exec as any).arguments ?? (exec as any).args ?? (exec as any).input);
    let taskId: string | undefined;
    let check: (() => Promise<boolean>) | undefined;
    try {
      if (name === 'yapa_task_integrate' && typeof args.id === 'string') {
        taskId = args.id;
        check = () => taskRequiresFinishForIntegration(args.id);
      } else if (name === 'yapa_task_complete' && typeof args.id === 'string') {
        taskId = args.id;
        const sessionId = (exec as any).agent?.id as string | undefined;
        check = () => taskRequiresFinishBeforeCompletion(args.id, sessionId);
      } else if (name === 'yapa_task_update' && typeof args.id === 'string'
          && typeof args.status === 'string' && taskStageFromInput(args.status) === 'closed') {
        taskId = args.id;
        const sessionId = (exec as any).agent?.id as string | undefined;
        check = () => taskRequiresFinishBeforeCompletion(args.id, sessionId);
      }
      if (taskId && check && await check()) {
        return {
          kind: 'deny',
          reason: actionBypassMessage(name === 'yapa_task_integrate' ? 'integrate' : 'finish', taskId),
        };
      }
    } catch (e) {
      // Fail open: the claim/action handler itself still enforces the gates.
      log(`bypass check failed (non-fatal): ${e}`);
    }
    return next();
  });
}
