/**
 * Automatic goal arming for workstream flows.
 *
 * Choosing/working a workstream parent ensures one goal whose objective is a
 * stable pointer to that parent. Same-flow goals are reused/resumed; an
 * unrelated active goal is never replaced; a completed goal can be replaced.
 * The session also claims the flow parent through the normal task claim path,
 * whose dependency cascade to direct children is expected.
 *
 * DSH goals have no task field, so the pointer in the objective is the
 * durable association (parsed by the goal completion gate).
 *
 * @module yapa/flow-goal
 */
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import {
  getTask, isTaskClosed, isWorkstreamFlowParent, taskIdsInText, updateTask,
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
  return `Complete YAPA flow ${flowId}${clean ? ` (${clean})` : ''} according to its current required children and gates. Work ready flow children, record evidence, and complete the flow parent only when its gates pass.`;
}

function sameFlow(goal: GoalLike, flowId: string): boolean {
  // Only our stable-pointer format counts, and compare the exact task id so
  // `vuldin-1` never matches `vuldin-12`.
  return goal.objective.trimStart().startsWith('Complete YAPA flow ')
    && taskIdsInText(goal.objective).includes(flowId);
}

/** Claim the flow parent for this session; the normal cascade claims direct children too. */
export async function claimFlowParent(agentId: string, flowId: string): Promise<boolean> {
  const task = await getTask(flowId).catch(() => null);
  if (!task || isTaskClosed(task.metadata) || !isWorkstreamFlowParent(task.metadata)) return false;
  const holder = task.metadata.claim?.session ?? task.metadata.claim_unshared;
  if (task.metadata.status === 'in_progress') {
    if (holder === agentId) return true;
    if (holder && holder !== agentId) return false;
  } else if (task.metadata.status !== 'pending') {
    return false;
  }
  try {
    // claimDependencies defaults to true: claiming the parent claims its direct children, as expected.
    await updateTask(flowId, { status: 'in_progress' }, { session: agentId, actor: 'flow' });
    return true;
  } catch (e) {
    log(`could not claim flow parent ${flowId} for ${agentId}: ${e}`);
    return false;
  }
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
