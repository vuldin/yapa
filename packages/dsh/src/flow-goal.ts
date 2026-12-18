/**
 * Automatic goal arming for workstream flows.
 *
 * Choosing/working a workstream parent ensures one goal whose objective is a
 * stable pointer to that parent. Same-flow goals are reused/resumed; an
 * unrelated active goal is never replaced; a completed goal can be replaced.
 * The parent itself is never claimed: it is the session's scope, shared with
 * any other session that selects it, and each session claims its children.
 *
 * DSH goals have no task field, so the pointer in the objective is the
 * durable association (parsed by the goal completion gate).
 *
 * @module yapa/flow-goal
 */
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import {
  getTask, isTaskClosed, isWorkstreamFlowParent, taskIdsInText,
} from '@yapa/core';

const log = (msg: string): void => { process.stderr.write(`[yapa] Flow goal: ${msg}\n`); };

export type FlowGoalResult = 'created' | 'reused' | 'resumed' | 'conflict' | 'failed' | 'unavailable' | 'inactive';

interface GoalLike {
  id: string;
  revision: number;
  objective: string;
  phase: string;
  activation?: string;
}

function goalService(ctx: Context): any {
  const context = ctx as unknown as {
    get?: (name: string) => any;
    reflect?: { get?: (name: string) => any };
  };
  return context.get?.('goals') ?? context.reflect?.get?.('goals');
}

export function flowGoalObjective(flowId: string, title: string): string {
  const clean = title.replace(/\s+/g, ' ').trim();
  return `Complete YAPA flow ${flowId}${clean ? ` (${clean})` : ''} according to its current required children and gates. Claim its ready children one at a time (other sessions may work other children), record evidence on each, and continue with the next; the parent completes when every child is closed.`;
}

function sameFlow(goal: GoalLike, flowId: string): boolean {
  // Only our stable-pointer format counts, and compare the exact task id so
  // `vuldin-1` never matches `vuldin-12`.
  return goal.objective.trimStart().startsWith('Complete YAPA flow ')
    && taskIdsInText(goal.objective).includes(flowId);
}

/**
 * Select a flow parent as this session's scope. A parent is never claimed
 * (YAPA-FLOW-1): selecting it is not exclusive, several sessions may select
 * the same parent, and each claims the parent's children one at a time.
 * True when the parent is open and selectable.
 */
export async function selectFlowParent(flowId: string): Promise<boolean> {
  const task = await getTask(flowId).catch(() => null);
  return !!task && !isTaskClosed(task.metadata) && isWorkstreamFlowParent(task.metadata) && task.metadata.status !== 'proposed';
}

export async function ensureFlowGoal(
  ctx: Context,
  agent: Agent,
  flowId: string,
  title: string,
  opts: { resumePaused?: boolean } = {},
): Promise<FlowGoalResult> {
  const goals = goalService(ctx);
  if (!goals?.get || typeof goals.create !== 'function') return 'unavailable';
  let current: GoalLike | undefined;
  try {
    current = goals.get(agent) as GoalLike | undefined;
  } catch {
    return 'unavailable';
  }
  const objective = flowGoalObjective(flowId, title);
  if (current) {
    if (sameFlow(current, flowId)) {
      if (current.phase === 'active' && current.activation === 'armed') return 'reused';
      if (current.phase === 'active' || current.phase === 'paused' || current.phase === 'blocked') {
        if (current.phase === 'active' || opts.resumePaused) {
          try {
            goals.resume(agent, { id: current.id, revision: current.revision });
            return 'resumed';
          } catch (e) {
            log(`could not resume same-flow goal ${current.id}: ${e}`);
            return 'failed';
          }
        }
        return 'inactive';
      }
      if (current.phase === 'complete') {
        try {
          goals.create(agent, { objective });
          return 'created';
        } catch (e) {
          log(`could not replace completed goal for flow ${flowId}: ${e}`);
          return 'failed';
        }
      }
      return 'inactive';
    }
    // An unrelated active/paused/blocked goal is never silently replaced.
    if (current.phase !== 'complete') return 'conflict';
  }
  try {
    goals.create(agent, { objective });
    return 'created';
  } catch (e) {
    log(`could not create goal for flow ${flowId}: ${e}`);
    return 'failed';
  }
}

/**
 * End this session's goal for a parent that completed: every goal linked to a
 * parent ends with it, whichever session closed its last child. Only a goal
 * whose objective is this flow's stable pointer is touched.
 */
export function completeFlowGoal(ctx: Context, agent: Agent, flowId: string): boolean {
  const goals = goalService(ctx);
  if (!goals?.get || typeof goals.complete !== 'function') return false;
  try {
    const current = goals.get(agent) as GoalLike | undefined;
    if (!current || current.phase === 'complete' || !sameFlow(current, flowId)) return false;
    goals.complete(agent, { id: current.id, revision: current.revision });
    return true;
  } catch (e) {
    log(`could not complete the goal for finished flow ${flowId}: ${e}`);
    return false;
  }
}
