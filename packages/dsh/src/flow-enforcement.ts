/**
 * DSH enforcement for active workstream flows:
 * - `tools/pre-execute`: deny file/shell mutations while the flow is still in
 *   the plan phase (no implementation child attached yet);
 * - `agent/turn-stopping`: steer an otherwise finished turn back to ready or
 *   still-open flow obligations, bounded so a flow cannot loop forever.
 *
 * Read-only tools and YAPA task tools stay available during planning.
 *
 * @module yapa/flow-enforcement
 */
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type {} from '@deepseek-ai/dsh-tools';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import {
  completeParentIfFinished, describeParentCompletion, ensureRequiredSteps, getTask, getWorkstreamFlow,
  incompleteRequiredSteps, isProgramTask, isTaskClosed, isTaskPaused, isWorkstreamFlowParent, metadataList,
  nextTasks, openWaits, taskIdsInText, type TaskResult,
} from '@yapa/core';
import type { ResolvedConfig } from './config.js';
import type { FlowStateViewer } from './flow-router.js';

const log = (msg: string): void => { process.stderr.write(`[yapa] Flow enforcement: ${msg}\n`); };

/** Maximum automatic steers per session turn; the flow then yields to the next turn/goal round. */
export const MAX_FLOW_STEERS_PER_TURN = 2;

/** Tools that can change files or run arbitrary commands; blocked while a workstream plan is missing. */
const PLAN_BLOCKED_TOOLS = new Set([
  'apply_patch', 'edit', 'write', 'write_file', 'create_file', 'multi_edit', 'notebook_edit', 'delete_file', 'str_replace',
  'bash', 'shell', 'exec', 'run_command', 'terminal',
]);

/** Read-only / task-bookkeeping tools that stay available while a flow is planning. */
const PLAN_ALLOWED_TOOLS = /^(?:yapa_|read|grep|glob|list|find|search|skill|todo_write|create_goal|get_goal|update_goal|schedule_|local_review|subagent|workflow|status)/i;
/** Recognizable mutation tool families, including common aliases not in the exact set above. */
const MUTATION_TOOL_NAME = /(?:write|edit|patch|replace|create|delete|remove|move|rename|mkdir|rmdir|bash|shell|exec|command|terminal|run)/i;

function isPlanBlockedTool(name: string): boolean {
  if (PLAN_BLOCKED_TOOLS.has(name)) return true;
  if (PLAN_ALLOWED_TOOLS.test(name)) return false;
  return MUTATION_TOOL_NAME.test(name);
}

interface GoalLike {
  id: string;
  revision: number;
  objective?: string;
  phase?: string;
  activation?: string;
}

interface GoalServiceLike {
  get?(agent: Agent): GoalLike | undefined;
  block?(agent: Agent, ref: { id: string; revision: number }, reason: { code: string; message: string }): unknown;
}

function goalService(ctx: Context): GoalServiceLike | undefined {
  const context = ctx as unknown as { get?: (name: string) => any; reflect?: { get?: (name: string) => any } };
  return context.get?.('goals') ?? context.reflect?.get?.('goals');
}

/** A task's stored spec gate, when it is present as an object or JSON text. */
function specGateOf(metadata: Record<string, any>): Record<string, any> | undefined {
  const raw = metadata?.spec_gate;
  if (!raw) return undefined;
  if (typeof raw === 'string') {
    try { return JSON.parse(raw) as Record<string, any>; } catch { return undefined; }
  }
  return typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, any> : undefined;
}

/**
 * Whether this task waits on a person, following the same conditions as the
 * session panel's needsHuman classification. Used here to keep an automatic
 * goal from pressuring an agent through a human gate.
 */
async function taskNeedsHuman(task: TaskResult, seen: Set<string>): Promise<boolean> {
  if (seen.has(task.id)) return false;
  seen.add(task.id);
  const metadata = task.metadata;
  // A pause with no recorded next actor defaults to a person, matching the
  // lifecycle and the session panel's needsHuman rule. Only an explicit
  // agent-next pause falls through to the other human-gate checks.
  if (isTaskPaused(metadata) && metadata.blockedNextActor !== 'agent') return true;
  const tags = metadataList(metadata.tags);
  if (tags.includes('needs-human') || tags.some(tag => tag.startsWith('needs:'))) return true;
  const gate = specGateOf(metadata);
  if (gate?.next_actor === 'human') return true;
  const request = metadata.spec_change_request;
  if (request && typeof request === 'object' && !Array.isArray(request) && !request.publishedRevisionId) return true;
  if (metadataList(metadata.waits_on).length
      && (await openWaits(metadata, task.collection).catch(() => [])).length) return true;
  for (const dependency of metadataList(metadata.depends_on)) {
    const dependencyTask = await getTask(dependency).catch(() => null);
    if (dependencyTask && !isTaskClosed(dependencyTask.metadata)
        && await taskNeedsHuman(dependencyTask, seen)) return true;
  }
  if (gate?.kind === 'spec-change' && typeof gate.target === 'string') {
    const target = await getTask(gate.target).catch(() => null);
    if (target && !isTaskClosed(target.metadata) && await taskNeedsHuman(target, seen)) return true;
  }
  return false;
}

export class FlowEnforcer {
  private steers = new Map<string, { turn: number; count: number }>();

  constructor(
    private ctx: Context,
    private getResolved: () => ResolvedConfig,
    private flowRouter: FlowStateViewer,
    private getPrimaryTaskId?: (sessionId: string) => string | undefined,
  ) {}

  register(): void {
    this.ctx.on('session/disposed', session => {
      this.steers.delete(session.id);
    });
    this.ctx.on('tools/pre-execute', async (exec, next) => {
      if (!this.getResolved().tasksEnabled) return next();
      const name = String(exec.name ?? '');
      if (!isPlanBlockedTool(name)) return next();
      const sessionId = exec.agent?.id;
      if (!sessionId) return next();
      const flow = this.flowRouter.flowForSession(sessionId);
      if (!flow || flow.kind !== 'workstream') return next();
      const view = await getWorkstreamFlow(flow.id).catch(() => null);
      if (view && view.phase === 'clarify') {
        return {
          kind: 'deny',
          reason: `YAPA workstream flow ${flow.id} needs clarification first. Ask the user the questions shown in the Active flow context; do not edit files or run commands until the brief is complete.`,
        };
      }
      if (view && view.phase === 'plan' && view.implementation.length === 0) {
        return {
          kind: 'deny',
          reason: `YAPA workstream flow ${flow.id} is still in plan. Create implementation child tasks under the parent and attach them with yapa_task_add_dependency before editing files or running commands.`,
        };
      }
      return next();
    });
    this.ctx.on('agent/turn-stopping', async ({ agent, turn }) => {
      if (!this.getResolved().tasksEnabled) return;
      try {
        await this.maybeSteer(agent, turn);
      } catch (e) {
        log(`turn-stopping check failed (non-fatal): ${e}`);
      }
    });
  }

  private async maybeSteer(agent: Agent, turn: number): Promise<void> {
    const flow = this.flowRouter.flowForSession(agent.id);
    const state = this.steers.get(agent.id);
    if (!state || state.turn !== turn) this.steers.set(agent.id, { turn, count: 0 });
    const counts = this.steers.get(agent.id)!;
    let reason: string | undefined;
    if (flow?.kind === 'workstream') {
      reason = await this.steeringReason(flow.id, flow.title, agent.id);
    } else {
      // Change flows and the session's primary task have completion steps
      // too; the workstream parent is not the only thing that must not be
      // abandoned at the end of a turn.
      const taskId = flow?.id ?? this.getPrimaryTaskId?.(agent.id);
      if (taskId) reason = await this.taskSteeringReason(taskId);
    }
    if (!reason) {
      // Do not let goal rounds or completion nudges keep running when every
      // remaining YAPA task in the session's work waits on a person. Blocking
      // the goal disarms automatic continuation until that gate is resolved.
      await this.blockGoalWithOnlyHumanWork(agent);
      return;
    }
    if (counts.count >= MAX_FLOW_STEERS_PER_TURN) return;
    if (typeof agent.steer !== 'function') return;
    try {
      agent.steer(createUserMessage({
        content: [{ type: 'text', text: reason }],
        source: { kind: 'yapa', form: 'recall' },
      }));
    } catch (e) {
      log(`could not steer the agent: ${e}`);
      return;
    }
    counts.count += 1;
  }

  /**
   * Block an active goal when the session's remaining work in it is entirely
   * human-gated. The work graph is the primary/flow task, tasks named by the
   * goal, parent children, and their open dependencies. A goal with no
   * associated YAPA work is left alone.
   */
  private async blockGoalWithOnlyHumanWork(agent: Agent): Promise<boolean> {
    const goals = goalService(this.ctx);
    if (!goals?.get || typeof goals.block !== 'function') return false;
    let goal: GoalLike | undefined;
    try {
      goal = goals.get(agent);
    } catch {
      return false;
    }
    if (!goal || goal.phase !== 'active') return false;
    if (goal.activation !== undefined && goal.activation !== 'armed') return false;
    const { work, unknown } = await this.remainingTaskGraph(agent, goal);
    if (unknown || !work.length) return false;
    for (const task of work) {
      if (!(await taskNeedsHuman(task, new Set()))) return false;
    }
    const taskIds = work.map(task => task.id).join(', ');
    try {
      goals.block(agent, { id: goal.id, revision: goal.revision }, {
        code: 'yapa-human-gated',
        message: `Only human-gated YAPA work remains (${taskIds}); the session goal is blocked until a person resolves the human gate.`,
      });
      log(`blocked goal ${goal.id}: only human-gated work remains (${taskIds})`);
      return true;
    } catch (e) {
      log(`could not block goal ${goal.id}: ${e}`);
      return false;
    }
  }

  /** The open non-parent tasks that remain for the agent's active goal. */
  private async remainingTaskGraph(agent: Agent, goal: GoalLike): Promise<{ work: TaskResult[]; unknown: boolean }> {
    const pending: string[] = [];
    const primary = this.getPrimaryTaskId?.(agent.id);
    if (primary) pending.push(primary);
    const flow = this.flowRouter.flowForSession(agent.id);
    if (flow) pending.push(flow.id);
    pending.push(...taskIdsInText(goal.objective ?? ''));

    const seen = new Set<string>();
    const work: TaskResult[] = [];
    const parents: TaskResult[] = [];
    let unknown = false;
    while (pending.length) {
      const id = pending.shift()!;
      if (!id || seen.has(id)) continue;
      seen.add(id);
      let task: TaskResult | null;
      try {
        task = await getTask(id);
      } catch {
        // An unknown task is not closed: do not turn a transient read failure
        // into a claim that only human-gated work remains.
        unknown = true;
        break;
      }
      if (!task || isTaskClosed(task.metadata)) continue;
      if (isProgramTask(task.metadata) || isWorkstreamFlowParent(task.metadata)) {
        parents.push(task);
        for (const child of metadataList(task.metadata.depends_on)) pending.push(child);
        continue;
      }
      work.push(task);
      for (const dependency of metadataList(task.metadata.depends_on)) pending.push(dependency);
      const gate = specGateOf(task.metadata);
      if (gate?.kind === 'spec-change' && typeof gate.target === 'string') pending.push(gate.target);
    }
    if (unknown) return { work: [], unknown: true };
    if (!work.length && parents.length) {
      // A parent tracker with no open child can itself be the remaining human
      // gate; only treat it as remaining work when every open tracker is
      // human-gated.
      for (const parent of parents) {
        if (!(await taskNeedsHuman(parent, new Set()))) return { work: [], unknown: false };
      }
      return { work: parents, unknown: false };
    }
    return { work, unknown: false };
  }

  private async taskSteeringReason(taskId: string): Promise<string | undefined> {
    const task = await getTask(taskId).catch(() => null);
    if (!task || isTaskClosed(task.metadata)) return undefined;
    if (await taskNeedsHuman(task, new Set())) return undefined;
    const steps = await ensureRequiredSteps(task.collection, task.metadata).catch(() => []);
    const missing = incompleteRequiredSteps(steps);
    if (!missing.length) return undefined;
    const listed = missing.slice(0, 5).map(step => `${step.label} (${step.id})`).join('; ');
    const more = missing.length > 5 ? `; and ${missing.length - 5} more` : '';
    const next = missing[0];
    const action = next.id === 'verification'
      ? 'record the acceptance evidence with yapa_task_update (status verifying), then complete the task with yapa_task_complete'
      : next.id === 'outcome'
        ? 'record the experiment outcome with yapa_task_complete'
        : next.id === 'review'
          ? 'run the independent review and record its evidence, then complete the task'
          : 'satisfy it through the change lifecycle (yapa_task_integrate records the gates, review, PR and merge), then complete the task';
    return `YAPA task ${task.id} (${task.title}) still has required completion steps pending: ${listed}${more}. Next: ${action}. Do not end the turn while the task is open unless you have explicitly blocked it with the missing step as the reason.`;
  }

  private async steeringReason(flowId: string, title: string, sessionId?: string): Promise<string | undefined> {
    const view = await getWorkstreamFlow(flowId).catch(() => null);
    if (!view) return undefined;
    // A closed parent has no remaining flow obligation. The session may still
    // hold this flow in memory until its next direct prompt clears it; do not
    // steer an agent to complete a flow that is already complete.
    let parent;
    let parentKnown = true;
    try {
      parent = await getTask(flowId);
    } catch {
      // Unknown is not closed: a transient store error must not look like a
      // missing parent and silently stop steering an open flow.
      parentKnown = false;
    }
    if (parentKnown && (!parent || isTaskClosed(parent.metadata))) return undefined;
    if (view.phase === 'clarify') return undefined;
    if (view.phase === 'plan' && view.implementation.length === 0) {
      return `YAPA workstream flow ${flowId} (${title}) is still in plan. Create implementation child tasks under the parent and attach them with yapa_task_add_dependency before editing code or ending the turn.`;
    }
    const children = (await Promise.all(view.children.map(id => getTask(id).catch(() => null))))
      .filter((t): t is NonNullable<typeof t> => !!t);
    if (!children.length) return undefined;
    if (children.every(t => isTaskClosed(t.metadata))) {
      // The parent completes by itself when its last child closes; if it is
      // still open here, try once more and steer with the reason it stays open.
      const r = await completeParentIfFinished(flowId, { session: sessionId, actor: 'flow' }).catch(() => undefined);
      if (!r || r.status === 'completed' || r.status === 'not-applicable') return undefined;
      const why = describeParentCompletion(r);
      return why ? `YAPA workstream flow ${flowId} (${title}): ${why}` : undefined;
    }
    const open = children.filter(t => !isTaskClosed(t.metadata));
    // Only this session's own active child is its obligation: several sessions
    // may work the same parent, and another session's child is not this one's.
    const heldHere = (t: { metadata: Record<string, any> }) => {
      let claim = t.metadata.claim as { session?: string } | string | undefined;
      if (typeof claim === 'string') { try { claim = JSON.parse(claim) as { session?: string }; } catch { claim = undefined; } }
      return !!sessionId && ((claim as { session?: string } | undefined)?.session === sessionId || t.metadata.claim_unshared === sessionId);
    };
    const active = open.find(t => (t.metadata.status === 'in_progress' || t.metadata.status === 'verifying') && heldHere(t));
    if (active && !(await taskNeedsHuman(active, new Set()))) {
      return `YAPA workstream flow ${flowId} has active child ${active.id} (${active.title}); finish or verify it with evidence before ending the turn.`;
    }
    const next = await nextTasks({ collection: view.collection, parent: flowId, session: sessionId }).catch(() => undefined);
    const ready = next?.ready ?? [];
    if (!ready.length) return undefined;
    return `YAPA workstream flow ${flowId} still has ready required work (${ready.map(t => t.id).join(', ')}) that no other session holds. Claim and complete the flow children one at a time before ending the turn.`;
  }
}
