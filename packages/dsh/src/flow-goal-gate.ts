/**
 * Gate DSH goal completion on its linked YAPA workstream flow. A goal whose
 * current objective names a workstream parent (or one of its children) cannot
 * be completed while that flow parent or any required child is still open.
 *
 * DSH goals have no task link, so the association is the stable flow-parent
 * pointer in the goal objective (for example "Complete YAPA flow vuldin-411").
 *
 * @module yapa/flow-goal-gate
 */
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-tools';
import {
  ensureRequiredSteps, getTask, incompleteRequiredSteps, isTaskClosed, isWorkstreamFlowParent, taskIdsInText,
  workstreamParentsOfTask, type TaskResult,
} from '@yapa/core';
import type { ResolvedConfig } from './config.js';
import { detectCollection } from './scope.js';
import { flowOpenWork } from './flow-obligations.js';

const log = (msg: string): void => { process.stderr.write(`[yapa] Flow goal gate: ${msg}\n`); };

function parseArgs(value: unknown): Record<string, any> {
  if (value && typeof value === 'object') return value as Record<string, any>;
  if (typeof value !== 'string') return {};
  try {
    const v = JSON.parse(value);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

function currentGoalObjective(ctx: Context, agent: unknown): string | undefined {
  try {
    const context = ctx as unknown as {
      get?: (name: string) => any;
      reflect?: { get?: (name: string) => any };
    };
    const goals = context.get?.('goals') ?? context.reflect?.get?.('goals');
    const goal = goals?.get?.(agent);
    return typeof goal?.objective === 'string' ? goal.objective : undefined;
  } catch {
    return undefined;
  }
}

export function registerFlowGoalGate(ctx: Context, getResolved: () => ResolvedConfig): void {
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (!getResolved().tasksEnabled) return next();
    if (String(exec.name ?? '') !== 'update_goal') return next();
    const args = parseArgs((exec as any).arguments ?? (exec as any).args ?? (exec as any).input);
    if (args.action !== 'complete') return next();
    const agent = (exec as any).agent;
    const objective = currentGoalObjective(ctx, agent);
    if (!objective) return next();
    const stablePointer = objective.trimStart().startsWith('Complete YAPA flow ');
    try {
      let sessionCollection: string | undefined;
      const folder = agent?.session?.header?.cwd;
      if (folder) {
        try {
          sessionCollection = (await detectCollection(folder)).collection;
        } catch {
          sessionCollection = undefined;
        }
      }
      const flowParents = new Set<string>();
      const linkedTasks = new Map<string, TaskResult>();
      for (const id of taskIdsInText(objective)) {
        const task = await getTask(id).catch(() => null);
        if (!task) continue;
        if (sessionCollection && task.collection !== sessionCollection && !stablePointer) continue;
        if (isWorkstreamFlowParent(task.metadata)) flowParents.add(task.id);
        const parents = await workstreamParentsOfTask(id);
        for (const parent of parents) {
          if (!sessionCollection || parent.collection === sessionCollection || stablePointer) flowParents.add(parent.id);
        }
        if (!isWorkstreamFlowParent(task.metadata) && parents.length === 0) linkedTasks.set(task.id, task);
      }
      if (stablePointer && flowParents.size === 0) {
        return {
          kind: 'deny',
          reason: 'Goal names a YAPA flow pointer, but its flow parent could not be resolved. Verify the task id and collection before completing the goal.',
        };
      }
      for (const parentId of flowParents) {
        const parent = await getTask(parentId).catch(() => null);
        // Let a failure to read the flow itself reach the outer fail-open
        // handler, as before; a failed child read is still reported as open.
        const openWork = await flowOpenWork(parentId);
        const openChildren = openWork.open.map(task => task.id);
        const nonHumanChildren = openWork.nonHuman.map(task => task.id);
        const unknown = openWork.unknown;
        // Human-gated children keep the parent open, but they are not the
        // agent's work and no longer keep the goal active. A parent with no
        // children at all, or with unreadable children, still waits.
        if (unknown || (parent && !isTaskClosed(parent.metadata) && openChildren.length === 0) || nonHumanChildren.length) {
          const title = parent ? ` (${parent.title})` : '';
          const open = nonHumanChildren.length
            ? ` with required non-human children still open: ${nonHumanChildren.join(', ')}`
            : openChildren.length
              ? ` with required children still open: ${openChildren.join(', ')}`
            : ' and its flow parent is still open';
          return {
            kind: 'deny',
            reason: `Goal is tied to YAPA workstream flow ${parentId}${title}${open}. Close its remaining children with evidence; the parent completes when its last child closes, and the goal can complete then.`,
          };
        }
      }
      for (const task of linkedTasks.values()) {
        if (isTaskClosed(task.metadata)) continue;
        const steps = await ensureRequiredSteps(task.collection, task.metadata).catch(() => []);
        const missing = incompleteRequiredSteps(steps);
        if (missing.length) {
          return {
            kind: 'deny',
            reason: `Goal is tied to YAPA task ${task.id} (${task.title}) whose required completion steps are still pending: ${missing.map(step => `${step.label} (${step.id})`).join('; ')}. Satisfy them with evidence and complete the task before completing the goal.`,
          };
        }
        return {
          kind: 'deny',
          reason: `Goal is tied to open YAPA task ${task.id} (${task.title}). Complete the task with evidence before completing the goal.`,
        };
      }
      return next();
    } catch (e) {
      // Fail open: this gate must never make an unrelated goal impossible to finish.
      log(`could not check the flow for this goal (non-fatal): ${e}`);
      return next();
    }
  });
}
