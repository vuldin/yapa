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
import { getTask, getWorkstreamFlow, isTaskClosed, nextTasks } from '@yapa/core';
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

export class FlowEnforcer {
  private steers = new Map<string, { turn: number; count: number }>();

  constructor(
    private ctx: Context,
    private getResolved: () => ResolvedConfig,
    private flowRouter: FlowStateViewer,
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
    if (!flow || flow.kind !== 'workstream') return;
    const state = this.steers.get(agent.id);
    if (!state || state.turn !== turn) this.steers.set(agent.id, { turn, count: 0 });
    const counts = this.steers.get(agent.id)!;
    if (counts.count >= MAX_FLOW_STEERS_PER_TURN) return;
    const reason = await this.steeringReason(flow.id, flow.title);
    if (!reason) return;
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

  private async steeringReason(flowId: string, title: string): Promise<string | undefined> {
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
      return `All required children of YAPA workstream flow ${flowId} (${title}) are complete. Move the flow parent ${flowId} through verifying with acceptance evidence and complete it before ending the turn; if completion is refused, record the reason and any required fix.`;
    }
    const open = children.filter(t => !isTaskClosed(t.metadata));
    const active = open.find(t => t.metadata.status === 'in_progress' || t.metadata.status === 'verifying');
    if (active) {
      return `YAPA workstream flow ${flowId} has active child ${active.id} (${active.title}); finish or verify it with evidence before ending the turn.`;
    }
    const next = await nextTasks({ collection: view.collection }).catch(() => undefined);
    const childIds = new Set(view.children);
    const ready = next?.ready.filter(t => childIds.has(t.id)) ?? [];
    if (!ready.length) return undefined;
    return `YAPA workstream flow ${flowId} still has ready required work (${ready.map(t => t.id).join(', ')}). Claim and complete the flow children before ending the turn.`;
  }
}
