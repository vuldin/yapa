/**
 * DSH runtime wiring for the task supervisor.
 *
 * It keeps a small per-session picture of the work: the human prompt, the
 * latest todo list, the current turn's tool activity, the goal (when one is
 * created), and the session's primary ("umbrella") task. Deterministic
 * signals (an adopted agent task, a non-empty todo list, a goal, a mutating
 * tool) claim that primary task; the turn capture's work items do the
 * richer ledger work in core (tasks/supervise.ts). Session end releases the
 * session's claims and returns unfinished supervisor-owned work to pending.
 *
 * @module yapa/task-supervisor
 */
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';
import type {} from '@deepseek-ai/dsh-tools';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import {
  claimBeforeWork,
  completeSupervisedTask,
  createTaskWithMetadata,
  ensureRequiredSteps,
  getTask,
  getProjectRules,
  getWorkstreamFlow,
  isBookkeepingToolName,
  isWorkToolCall,
  isTaskClosed,
  isTaskPaused,
  isWorkstreamFlowParent,
  isProgramTask,
  listTasks,
  metadataList,
  taskStageOf,
  localClaimsFor,
  matchOpenTask,
  releaseActionBeforeWork,
  recordCompletionStep,
  rulesBeforeWork,
  taskIdsInText,
  TaskClaimedError,
  updateTask,
  workstreamParentsOfTask,
  type ExtractorWorkContext,
  type TaskResult,
} from '@yapa/core';
import type { ResolvedConfig } from './config.js';
import { detectCollection, ensureSessionScope } from './scope.js';
import { whenCapturesIdle } from './response-capture.js';
import type { FlowStateViewer } from './flow-router.js';
import { setSessionParent } from './parent-scope.js';

const log = (msg: string): void => { process.stderr.write(`[yapa] Task supervisor: ${msg}\n`); };

interface ToolActivity {
  name: string;
  summary?: string;
  ok?: boolean;
}

interface SessionState {
  sessionId: string;
  cwd?: string;
  collection?: string;
  firstUserText?: string;
  userText?: string;
  todos: Array<{ content: string; status: string }>;
  goal?: { objective: string; status?: string };
  tools: ToolActivity[];
  /** Every tool seen in this turn so far was task bookkeeping/journaling. */
  toolsBookkeepingOnly?: boolean;
  calls: Map<string, ToolActivity>;
  turn?: number;
  /** Tasks created by this session, keyed by turn, so a late capture still knows which were fresh. */
  createdByTurn: Map<number, Set<string>>;
  /** Spec-change batch/request tasks this session created or proposed on. */
  trackedTaskIds: Set<string>;
  primaryTaskId?: string;
  primarySource?: 'agent' | 'supervisor' | 'prompt' | 'resume' | 'flow';
  workSignalSeen: boolean;
  /** The task the claim gate last found this session holding, re-checked cheaply before each file change. */
  gateHolding?: string;
  /** Turn whose claim warning was already shown, so one turn gets one warning, not one per edit. */
  gateWarnedTurn?: number;
  primaryBusy?: Promise<void>;
  /** A prompt-to-task match in flight; work signals wait for it. */
  promptMatch?: Promise<void>;
  /** The first task the agent created while a prompt match was still deciding. */
  pendingAgentTaskId?: string;
  disposed?: boolean;
}

const MUTATING_TOOLS = new Set([
  'apply_patch', 'edit', 'write', 'write_file', 'create_file', 'multi_edit', 'notebook_edit', 'delete_file', 'str_replace',
]);
/** Tools whose use means the session is doing work (not just reading or bookkeeping). */
const WORK_TOOLS = new Set([...MUTATING_TOOLS, 'bash', 'shell', 'exec', 'run_command', 'terminal']);
/** Prompt adoption is stricter than the core matcher default, so generic continuations cannot claim unrelated work. */
const PROMPT_MATCH_MAX_DISTANCE = 0.35;
const PROMPT_MATCH_MARGIN = 0.20;
const TASK_CONTINUATION_CUE = /\b(?:continue|resume|work\s+on|pick\s+up|take\s+over|claim|proceed\s+with|finish|complete|handle|tackle|start)\b|\blet(?:'s|\s+us)\s+(?:do|work\s+on|continue|resume|start)\b/i;

function parseArgs(args: unknown): Record<string, any> {
  if (args && typeof args === 'object') return args as Record<string, any>;
  if (typeof args !== 'string') return {};
  try {
    const v = JSON.parse(args);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
    .map((b: any) => b.text)
    .join('\n');
}

function normalizeTodos(raw: unknown): Array<{ content: string; status: string }> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: Array<{ content: string; status: string }> = [];
  for (const t of raw.slice(0, 100)) {
    if (!t || typeof t !== 'object') continue;
    const content = String((t as any).content ?? '').trim();
    if (!content) continue;
    const status = String((t as any).status ?? 'pending');
    out.push({ content, status });
  }
  return out;
}

function summarizeTool(name: string, args: unknown): string | undefined {
  const a = parseArgs(args);
  const one = (v: unknown) => typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
  let text = one(a.description) || one(a.path) || one(a.file_path) || one(a.filePath)
    || one(a.query) || one(a.command) || one(a.entry) || one(a.url);
  if (!text && typeof a.input === 'string') {
    text = a.input.split('\n').find(l => l.trim())?.trim() ?? '';
  }
  if (!text) {
    const keys = Object.keys(a).slice(0, 3);
    text = keys.length ? keys.join(', ') : '';
  }
  const clean = text.slice(0, 240);
  return clean || undefined;
}

/**
 * Whether a human message reads like a request worth naming a task after,
 * rather than a short status update or acknowledgement ("restarted DSH",
 * "proceed", "yes, go ahead"). Deterministic: no model call.
 */
export function looksLikeRequest(text: string): boolean {
  const clean = text.replace(/\s+/g, ' ').trim();
  const words = clean.split(' ').filter(Boolean);
  if (words.length < 4) return false;
  const lower = clean.toLowerCase().replace(/[.!?]+$/, '');
  const ack = /^(ok(ay)?|yes|yep|sure|thanks?|thank you|done|go( ahead)?|proceed|continue|resume|sounds good|lgtm|agreed)\b/;
  const status = /^(i('ve| have)?\s+)?(re)?(started|restarted|installed|updated|ran|rebuilt|reloaded|approved|merged|pushed|fixed|deployed)\b/;
  if (words.length < 8 && (ack.test(lower) || status.test(lower))) return false;
  return true;
}

function clipTitle(s: string): string {
  const clean = s.replace(/\s+/g, ' ').trim();
  return clean.length > 140 ? `${clean.slice(0, 139)}…` : clean;
}

export class TaskSupervisor {
  private states = new Map<string, SessionState>();
  private pending = new Set<Promise<unknown>>();
  /** Claim-gate warnings waiting for their tool call's result, keyed by the execution token. */
  private gateWarnings = new Map<unknown, string>();

  constructor(
    private ctx: Context,
    private getResolved: () => ResolvedConfig,
    private flowRouter?: FlowStateViewer,
  ) {}

  /** Attach the session and tool-result listeners. Call before response capture registers. */
  register(): void {
    this.ctx.on('session/event', (session, event) => {
      try {
        if (!this.getResolved().tasksEnabled) return;
        const state = this.stateFor(session.id, session.header?.cwd);
        const type = (event as { type: string }).type;
        const data = ((event as { data?: any }).data ?? {}) as Record<string, any>;
        this.onEvent(state, type, data);
      } catch (e) {
        log(`event listener failed (non-fatal): ${e}`);
      }
    });

    this.ctx.on('tools/result', (exec, result) => {
      try {
        if (!this.getResolved().tasksEnabled) return;
        this.onToolResult(exec as any, result as any);
      } catch (e) {
        log(`tool-result listener failed (non-fatal): ${e}`);
      }
    });

    this.ctx.on('session/disposed', session => {
      if (!this.getResolved().tasksEnabled) return;
      this.track(this.disposeSession(session.id));
    });

    // Claim before work (vuldin-780): claim the session's admissible task
    // before a file-changing tool runs; deny when none can be claimed, or warn
    // in the explicit YAPA_CLAIM_GATE=warn mode. A warning reaches the agent
    // with that tool's result, not a turn later.
    this.ctx.on('tools/pre-execute', async (exec, next) => {
      try {
        const decision = await this.claimGate(exec as any);
        if (decision) return decision;
        const ruleDecision = await this.ruleGate(exec as any);
        if (ruleDecision) return ruleDecision;
        const releaseDecision = await this.releaseGate(exec as any);
        if (releaseDecision) return releaseDecision;
      } catch (e) {
        log(`claim gate failed (non-fatal): ${e}`);
      }
      return next();
    });
    this.ctx.on('tools/post-execute', async (exec, _result, next) => {
      const key = (exec as any).token ?? (exec as any).callId;
      const warning = key !== undefined ? this.gateWarnings.get(key) : undefined;
      if (warning === undefined) return next();
      this.gateWarnings.delete(key);
      const decision = await next();
      if (decision.kind !== 'accept') return decision;
      const note = createUserMessage({ content: [{ type: 'text', text: warning }], source: { kind: 'yapa', form: 'recall' } as any });
      return { ...decision, additionalContexts: [...(decision.additionalContexts ?? []), note] };
    });
  }

  /**
   * Before a file-changing tool: make sure the session holds a claim. Returns a
   * deny decision by default when no claim can be made. In explicit warn mode
   * it returns undefined and queues a warning for the tool result.
   */
  private async claimGate(exec: { name?: string; agent?: any; token?: unknown; callId?: unknown; arguments?: unknown }): Promise<{ kind: 'deny'; reason: string } | undefined> {
    if (!this.getResolved().tasksEnabled || !isWorkToolCall(String(exec.name ?? ''), exec.arguments)) return undefined;
    const sessionId: string | undefined = exec.agent?.id;
    if (!sessionId) return undefined;
    const state = this.stateFor(sessionId, exec.agent?.session?.header?.cwd);
    if (state.disposed) return undefined;

    // Cheap path: the claim we found last time is still ours.
    if (state.gateHolding) {
      const held = await getTask(state.gateHolding).catch(() => null);
      let claim = held?.metadata.claim as { session?: string } | string | undefined;
      if (typeof claim === 'string') { try { claim = JSON.parse(claim) as { session?: string }; } catch { claim = undefined; } }
      if (held && !isTaskClosed(held.metadata)
        && (held.metadata.status === 'in_progress' || held.metadata.status === 'verifying')
        && ((claim as { session?: string } | undefined)?.session === sessionId || held.metadata.claim_unshared === sessionId)) return undefined;
      state.gateHolding = undefined;
    }

    // Let an in-flight prompt match or todo/goal umbrella settle first (bounded).
    await Promise.race([this.whenIdle(), new Promise(resolve => setTimeout(resolve, 5000))]);
    const { collection } = await this.collectionFor(state);
    const candidates = [
      state.primaryTaskId,
      this.flowRouter?.flowForSession(sessionId)?.id,
      ...taskIdsInText(state.goal?.objective ?? ''),
      ...taskIdsInText(state.userText ?? ''),
      // The task the agent created this turn, now that work starts on it.
      state.pendingAgentTaskId,
    ].filter((id): id is string => typeof id === 'string' && id.length > 0);
    const createdIds = [...state.createdByTurn.values()].flatMap(s => [...s]);
    const result = await claimBeforeWork({ collection, sessionId, candidateIds: candidates, createdIds });

    if (result.action === 'allow') {
      if ('holding' in result) {
        state.gateHolding = result.holding;
        if (!state.primaryTaskId) {
          state.primaryTaskId = result.holding;
          state.primarySource = 'agent';
        }
        if (state.pendingAgentTaskId === result.holding) state.pendingAgentTaskId = undefined;
        if ('claimed' in result && result.claimed) log(`claimed ${result.holding} before ${exec.name} in ${sessionId}`);
      }
      return undefined;
    }
    if (result.action === 'deny') return { kind: 'deny', reason: result.reason };
    log(result.reason);
    if (state.gateWarnedTurn !== state.turn || state.turn === undefined) {
      state.gateWarnedTurn = state.turn;
      const key = exec.token ?? exec.callId;
      if (key !== undefined) this.gateWarnings.set(key, result.reason);
    }
    return undefined;
  }

  /**
   * Before a file edit or git commit/push, apply the project's path rules:
   * block-mode violations deny the call; warn-mode violations queue a warning
   * for its result. Command and pull-request rules stay at integration.
   */
  private async ruleGate(exec: { name?: string; agent?: any; token?: unknown; callId?: unknown; arguments?: unknown }): Promise<{ kind: 'deny'; reason: string } | undefined> {
    const sessionId: string | undefined = exec.agent?.id;
    if (!sessionId) return undefined;
    const cwd = exec.agent?.session?.header?.cwd;
    const state = this.stateFor(sessionId, cwd);
    if (state.disposed) return undefined;
    const { collection } = await this.collectionFor(state);
    const taskId = state.gateHolding ?? state.primaryTaskId;
    const result = await rulesBeforeWork({
      collection,
      sessionId,
      toolName: String(exec.name ?? ''),
      args: exec.arguments,
      ...(cwd ?? state.cwd ? { cwd: (cwd ?? state.cwd) as string } : {}),
      ...(taskId ? { taskId } : {}),
    });
    if (result.action === 'allow') return undefined;
    if (result.action === 'deny') return { kind: 'deny', reason: result.reason };
    const key = exec.token ?? exec.callId;
    if (key !== undefined) {
      const existing = this.gateWarnings.get(key);
      this.gateWarnings.set(key, existing ? `${existing}\n${result.reason}` : result.reason);
    } else {
      log(result.reason);
    }
    return undefined;
  }

  /** Before a public release action, require its ordered release-flow steps and checks. */
  private async releaseGate(exec: { name?: string; agent?: any; arguments?: unknown }): Promise<{ kind: 'deny'; reason: string } | undefined> {
    const sessionId: string | undefined = exec.agent?.id;
    if (!sessionId) return undefined;
    const cwd = exec.agent?.session?.header?.cwd;
    const state = this.stateFor(sessionId, cwd);
    if (state.disposed) return undefined;
    const { collection } = await this.collectionFor(state);
    const result = await releaseActionBeforeWork({
      collection,
      sessionId,
      toolName: String(exec.name ?? ''),
      args: exec.arguments,
      ...(cwd ?? state.cwd ? { cwd: (cwd ?? state.cwd) as string } : {}),
    });
    return result.action === 'deny' ? { kind: 'deny', reason: result.reason } : undefined;
  }

  /** The primary task id for a session, if one was adopted or created. */
  activeTaskId(sessionId: string): string | undefined {
    return this.states.get(sessionId)?.primaryTaskId;
  }

  /** Wait for queued supervisor work (used by tests and disposal). */
  whenIdle(): Promise<void> {
    return Promise.allSettled([...this.pending]).then(() => undefined);
  }

  /** Context for the turn extractor: owned tasks plus the session's goal, todo and tool trace. */
  async workContext(sessionId: string, turn?: number): Promise<ExtractorWorkContext | undefined> {
    const state = this.states.get(sessionId);
    if (!state || state.disposed) return undefined;
    if (!state.workSignalSeen && !state.primaryTaskId && !state.todos.length && !state.goal
        && !state.createdByTurn.size && !state.trackedTaskIds.size && !state.toolsBookkeepingOnly) return undefined;
    let collection: string;
    try {
      collection = (await this.collectionFor(state)).collection;
    } catch {
      return undefined;
    }
    const all = await listTasks({ collection, includeComplete: true, includeUpcoming: true }).catch(() => []);
    const open = all.filter(t => !isTaskClosed(t.metadata));
    const relevant = new Map<string, (typeof open)[number]>();
    const claims = localClaimsFor(open);
    for (const t of open) {
      if (t.metadata.created_by_session === sessionId
        || state.trackedTaskIds.has(t.id)
        || claims.get(t.id)?.holder.session === sessionId) relevant.set(t.id, t);
    }
    // A task matched from the prompt is part of this session's work even
    // though an earlier session created it.
    if (state.primaryTaskId) {
      const primary = all.find(t => t.id === state.primaryTaskId);
      if (primary) relevant.set(primary.id, primary);
    }
    // Work already finished earlier in this session is history, not a fresh
    // ledger task. Show it to the extractor so it references/omits instead of
    // creating a duplicate closed task for the same turn work.
    const recentlyClosed = all
      .filter(t => isTaskClosed(t.metadata) && (t.metadata.created_by_session === sessionId || t.metadata.closed_by_session === sessionId))
      .sort((a, b) => Number(b.metadata.closed_at ?? b.metadata.completed_at ?? b.metadata.updated_at ?? 0)
        - Number(a.metadata.closed_at ?? a.metadata.completed_at ?? a.metadata.updated_at ?? 0))
      .slice(0, 25);
    for (const t of recentlyClosed) if (!relevant.has(t.id)) relevant.set(t.id, t);
    const tasks = [...relevant.values()].slice(0, 40);
    const ctx: ExtractorWorkContext = {};
    if (state.goal?.objective) ctx.goal = state.goal;
    if (state.todos.length) ctx.todos = state.todos;
    if (state.tools.length) {
      // The prompt gets a bounded detail tail; bookkeepingOnly covers the whole
      // turn so earlier real work still prevents suppression.
      ctx.tools = state.tools.slice(-40);
      ctx.bookkeepingOnly = state.toolsBookkeepingOnly === true;
    }
    const flowHint = this.flowRouter?.flowForSession(state.sessionId)?.kind === 'workstream'
      || !!state.primaryTaskId
      || taskIdsInText(state.goal?.objective ?? '').length > 0;
    const flowParent = flowHint ? await this.findFlowParent(state).catch(() => null) : null;
    if (flowParent) {
      const view = await getWorkstreamFlow(flowParent.id).catch(() => null);
      ctx.flow = {
        id: flowParent.id,
        title: flowParent.title,
        ...(view ? { phase: view.phase } : {}),
        ...(view?.brief.outcome ? { value: view.brief.outcome } : {}),
        ...(view?.brief.acceptance ? { acceptance: view.brief.acceptance } : {}),
        ...(view?.brief.non_goals ? { non_goals: view.brief.non_goals } : {}),
      };
    }
    const contextTurn = turn ?? state.turn;
    const freshIds = contextTurn !== undefined ? state.createdByTurn.get(contextTurn) : undefined;
    if (tasks.length) ctx.tasks = tasks.map(t => ({
      id: t.id,
      title: t.title,
      status: taskStageOf(t.metadata),
      ...(isTaskPaused(t.metadata) ? { paused: true } : {}),
      ...(typeof t.metadata.blockedReason === 'string' && t.metadata.blockedReason ? { blockedReason: t.metadata.blockedReason } : {}),
      ...(typeof t.metadata.blockedNextActor === 'string' ? { blockedNextActor: t.metadata.blockedNextActor } : {}),
      ...(t.id === state.primaryTaskId ? { primary: true } : {}),
      ...(isTaskClosed(t.metadata) ? { closed: true } : {}),
      ...(freshIds?.has(t.id) ? { createdThisTurn: true } : {}),
    }));
    return Object.keys(ctx).length ? ctx : undefined;
  }

  private stateFor(sessionId: string, cwd?: string): SessionState {
    let state = this.states.get(sessionId);
    if (!state) {
      state = {
        sessionId, cwd, todos: [], tools: [], calls: new Map(), createdByTurn: new Map(),
        trackedTaskIds: new Set(), workSignalSeen: false,
      };
      this.states.set(sessionId, state);
    } else if (cwd && !state.cwd) {
      state.cwd = cwd;
    }
    return state;
  }

  /** Remember a spec-change task this session worked on, bounded for long sessions. */
  private trackSpecTask(state: SessionState, id: string): void {
    state.trackedTaskIds.add(id);
    while (state.trackedTaskIds.size > 50) {
      const oldest = state.trackedTaskIds.values().next().value;
      if (oldest === undefined) break;
      state.trackedTaskIds.delete(oldest);
    }
    state.workSignalSeen = true;
  }

  private track(p: Promise<unknown>): void {
    const wrapped = p.catch(e => log(`background work failed (non-fatal): ${e}`));
    this.pending.add(wrapped);
    void wrapped.finally(() => this.pending.delete(wrapped));
  }

  private onEvent(state: SessionState, type: string, data: Record<string, any>): void {
    if (state.disposed) return;
    if (type === 'turn/start') {
      state.turn = typeof data.turn === 'number' ? data.turn : undefined;
      state.tools = [];
      state.toolsBookkeepingOnly = undefined;
      state.calls.clear();
      // A task created in an earlier turn but never worked is backlog, not
      // this turn's work (vuldin-780).
      state.pendingAgentTaskId = undefined;
      while (state.createdByTurn.size > 20) {
        const oldest = [...state.createdByTurn.keys()].sort((a, b) => a - b)[0];
        state.createdByTurn.delete(oldest);
      }
      return;
    }
    if (type === 'user/message') {
      if (data.source?.kind !== 'user') return;
      const text = contentText(data.content).trim();
      if (!text) return;
      state.userText = text;
      if (!state.firstUserText) state.firstUserText = text;
      // If the person is clearly continuing an existing open task, make it
      // this session's task instead of waiting for a new task to be created.
      if (!state.primaryTaskId && !state.promptMatch && !state.primaryBusy) {
        const wrapped = this.matchPromptTask(state)
          .catch(e => log(`prompt task match failed (non-fatal): ${e}`))
          .finally(() => { state.promptMatch = undefined; });
        state.promptMatch = wrapped;
        this.track(wrapped);
      }
      return;
    }
    if (type === 'tool/call') {
      const name = String(data.name ?? '');
      if (!name) return;
      const summary = summarizeTool(name, data.arguments);
      const activity: ToolActivity = { name, ...(summary ? { summary } : {}) };
      state.tools.push(activity);
      if (state.tools.length > 100) state.tools = state.tools.slice(-100);
      state.toolsBookkeepingOnly = (state.toolsBookkeepingOnly ?? true) && isBookkeepingToolName(name);
      if (typeof data.callId === 'string') state.calls.set(data.callId, activity);
      const args = parseArgs(data.arguments);
      if (state.primaryTaskId && this.releasesPrimaryTask(name, args, state.primaryTaskId)) {
        state.primaryTaskId = undefined;
        state.primarySource = undefined;
      }
      if (name === 'todo_write' && Array.isArray(args.todos)) {
        const todos = normalizeTodos(args.todos);
        if (todos) {
          state.todos = todos;
          state.workSignalSeen = true;
          if (todos.some(t => t.status !== 'completed')) this.signal(state, 'todo');
        }
      }
      if (WORK_TOOLS.has(name)) {
        state.workSignalSeen = true;
        this.signal(state, 'work');
      }
      return;
    }
    if (type === 'tool/result') {
      const message = data.message ?? {};
      const callId = message.toolCallId ?? data.callId;
      const activity = typeof callId === 'string' ? state.calls.get(callId) : undefined;
      if (activity) activity.ok = message.isError !== true;
      return;
    }
    if (type === 'todo/write') {
      const todos = normalizeTodos(data.todos);
      if (!todos) return;
      state.todos = todos;
      if (todos.length) {
        state.workSignalSeen = true;
        if (todos.some(t => t.status !== 'completed')) this.signal(state, 'todo');
      }
    }
  }

  private onToolResult(exec: any, result: any): void {
    if (result?.isError === true) return;
    const agent = exec.agent;
    const sessionId: string | undefined = agent?.id;
    if (!sessionId) return;
    const state = this.stateFor(sessionId, agent?.session?.header?.cwd);
    if (state.disposed) return;
    const name = String(exec.name ?? '');
    const value = result?.value;
    const args = parseArgs(exec.arguments);

    if (name === 'local_review') {
      this.track(this.recordObservedCompletionStep(state, 'review', 'independent local_review completed', state.gateHolding));
      return;
    }
    if (['bash', 'shell', 'exec', 'run_command', 'terminal'].includes(name)) {
      const command = typeof args.command === 'string' ? args.command
        : typeof args.cmd === 'string' ? args.cmd
          : typeof args.script === 'string' ? args.script : '';
      if (command) this.track(this.recordObservedCommand(state, command));
      return;
    }

    if (name === 'yapa_act') {
      const action = typeof args.action === 'string' ? args.action : '';
      if (action === 'plan.workstream' && typeof value?.parent_id === 'string') {
        const parentId = value.parent_id;
        state.primaryTaskId = parentId;
        state.primarySource = 'flow';
        state.workSignalSeen = true;
        state.pendingAgentTaskId = undefined;
        if (typeof value.collection === 'string') state.collection = value.collection;
        // Selecting the plan parent scopes the session and arms its goal;
        // claimPrimary never claims a parent.
        this.track(this.claimPrimary(state));
      } else if (action === 'finish' && value?.status === 'done' && typeof value?.task_id === 'string'
          && state.primaryTaskId === value.task_id) {
        state.primaryTaskId = undefined;
        state.primarySource = undefined;
        if (state.gateHolding === value.task_id) state.gateHolding = undefined;
      }
      return;
    }

    if (name === 'create_goal' && typeof args.objective === 'string' && args.objective.trim()) {
      state.goal = { objective: args.objective.trim(), status: 'active' };
      state.workSignalSeen = true;
      this.signal(state, 'goal');
      return;
    }
    if (name === 'update_goal') {
      const action = typeof args.action === 'string' ? args.action : undefined;
      if (state.goal && action) state.goal = { ...state.goal, status: action };
      if (args.objective && typeof args.objective === 'string') {
        state.goal = { ...(state.goal ?? { objective: args.objective.trim() }), objective: args.objective.trim() };
      }
      if (action === 'complete' && state.primaryTaskId) {
        this.track(this.closePrimary(state, 'Goal completed.'));
      }
      return;
    }
    if (name === 'yapa_spec_request' || name === 'yapa_spec_withdraw_item') {
      const id = typeof value?.batch_id === 'string'
        ? value.batch_id
        : (name === 'yapa_spec_withdraw_item' && typeof args.batch_id === 'string' ? args.batch_id : undefined);
      if (id) this.trackSpecTask(state, id);
      return;
    }
    if (name === 'yapa_spec_propose') {
      const id = typeof args.request_id === 'string' ? args.request_id.trim() : '';
      if (id) this.trackSpecTask(state, id);
      return;
    }
    if (name === 'yapa_task_create') {
      const id = typeof value?.id === 'string' ? value.id : undefined;
      if (id && value?.created === true && state.turn !== undefined) {
        const turn = state.turn;
        const fresh = state.createdByTurn.get(turn) ?? new Set<string>();
        fresh.add(id);
        state.createdByTurn.set(turn, fresh);
      }
      // Creating a task is not starting it (vuldin-780). The first ready task
      // the agent creates this turn is only the session's candidate: it is
      // claimed when work actually starts (a todo list or goal, or a
      // file-changing tool through the claim gate), never on creation, and
      // the candidate expires with the turn. Follow-ups created after the
      // work therefore never get claimed.
      // Several tasks filed in one turn are a plan or backlog, not the work at
      // hand: none of them is a candidate (vuldin-872).
      const filed = state.turn !== undefined ? state.createdByTurn.get(state.turn) : undefined;
      if (filed && filed.size > 1) {
        if (state.pendingAgentTaskId && filed.has(state.pendingAgentTaskId)) state.pendingAgentTaskId = undefined;
      } else if (id && !state.primaryTaskId && value?.status !== 'proposed' && value?.status !== 'intake' && !state.pendingAgentTaskId) {
        state.pendingAgentTaskId = id;
      }
      return;
    }
    if (name === 'yapa_task_update') {
      const id = args.id ?? value?.id;
      if (typeof id !== 'string') return;
      // A task update is a claim on the session's attention only when it
      // actually starts the task; notes or a status reset on some backlog
      // item should not become the session's primary task.
      if (!state.primaryTaskId && args.status === 'in_progress') {
        if (!state.pendingAgentTaskId) state.pendingAgentTaskId = id;
        this.signal(state, 'adopt');
      }
      if (state.primaryTaskId === id && (args.status === 'complete' || args.status === 'closed')) {
        state.primaryTaskId = undefined;
        state.primarySource = undefined;
      }
      return;
    }
    if (name === 'yapa_task_complete' || name === 'yapa_task_close' || name === 'yapa_task_delete') {
      const id = args.id ?? value?.id;
      if (typeof id === 'string' && state.primaryTaskId === id) {
        state.primaryTaskId = undefined;
        state.primarySource = undefined;
      }
      return;
    }
    if (name === 'yapa_task_next') {
      const id = typeof value?.claimed === 'string' ? value.claimed : undefined;
      if (id && !state.primaryTaskId) {
        if (!state.pendingAgentTaskId) state.pendingAgentTaskId = id;
        this.signal(state, 'adopt');
      }
    }
  }

  private async recordObservedCompletionStep(
    state: SessionState,
    stepId: string,
    evidence: string,
    taskIdOverride?: string,
  ): Promise<void> {
    const taskId = taskIdOverride ?? state.primaryTaskId ?? this.flowRouter?.flowForSession(state.sessionId)?.id;
    if (!taskId) return;
    const task = await getTask(taskId).catch(() => null);
    if (!task || isTaskClosed(task.metadata)) return;
    const steps = await ensureRequiredSteps(task.collection, task.metadata).catch(() => []);
    if (!steps.some(step => step.id === stepId)) return;
    const next = recordCompletionStep(steps, stepId, evidence, 'supervisor');
    if (JSON.stringify(next) === JSON.stringify(steps)) return;
    try {
      await updateTask(task.id, { required_steps: next }, { actor: 'supervisor', session: state.sessionId });
    } catch (e) {
      log(`could not record observed completion step ${stepId} on ${task.id}: ${e}`);
    }
  }

  private async recordObservedCommand(state: SessionState, command: string): Promise<void> {
    const taskId = state.primaryTaskId ?? this.flowRouter?.flowForSession(state.sessionId)?.id;
    if (!taskId) return;
    const task = await getTask(taskId).catch(() => null);
    if (!task || isTaskClosed(task.metadata)) return;
    const [rules, steps] = await Promise.all([
      getProjectRules(task.collection).catch(() => ({ rules: [] as any[] })),
      ensureRequiredSteps(task.collection, task.metadata).catch(() => []),
    ]);
    let next = steps;
    let changed = false;
    for (const rule of rules.rules as any[]) {
      if (rule.kind !== 'command') continue;
      const args: string[] = Array.isArray(rule.args) ? (rule.args as unknown[]).map(String) : [];
      const tokens = (command.match(/(?:"[^"]*"|'[^']*'|\S+)/g) ?? [])
        .map(token => token.replace(/^["']|["']$/g, ''));
      const expected = [String(rule.command), ...args];
      if (tokens.length < expected.length || !expected.every((token, index) => tokens[index] === token)) continue;
      const stepId = `rule:${rule.id}`;
      if (!next.some(step => step.id === stepId)) continue;
      const updated = recordCompletionStep(next, stepId, `observed successful command: ${command}`, 'supervisor');
      if (JSON.stringify(updated) !== JSON.stringify(next)) {
        next = updated;
        changed = true;
      }
    }
    if (!changed) return;
    try {
      await updateTask(task.id, { required_steps: next }, { actor: 'supervisor', session: state.sessionId });
    } catch (e) {
      log(`could not record observed command completion steps on ${task.id}: ${e}`);
    }
  }

  private signal(state: SessionState, kind: 'todo' | 'goal' | 'work' | 'adopt'): void {
    if (state.primaryBusy) return;
    state.primaryBusy = this.runSignal(state, kind)
      .catch(e => log(`could not start/claim the session task: ${e}`))
      .finally(() => { state.primaryBusy = undefined; });
    this.track(state.primaryBusy);
  }

  private async runSignal(state: SessionState, kind: 'todo' | 'goal' | 'work' | 'adopt'): Promise<void> {
    // Let a prompt-to-task match finish first: it may claim an existing task
    // (vuldin-131-style) instead of letting a new task or umbrella win.
    if (state.promptMatch) await state.promptMatch;
    if (state.disposed) return;

    if (kind === 'work') {
      if (!state.primaryTaskId) {
        if (!(await this.adoptFlowParent(state))) await this.adoptCreatedPlanParent(state);
      }
      await this.claimPrimary(state);
      return;
    }

    if (kind === 'adopt') {
      const pending = state.pendingAgentTaskId;
      state.pendingAgentTaskId = undefined;
      if (!state.primaryTaskId && pending) {
        state.primaryTaskId = pending;
        state.primarySource = 'agent';
      }
      if (!state.primaryTaskId) await this.adoptCreatedPlanParent(state);
      if (state.primaryTaskId && state.workSignalSeen) await this.claimPrimary(state);
      return;
    }

    // todo / goal: use an existing primary, or the agent's pending task, or
    // finally create the umbrella; a primary capture already closed clears
    // in claimPrimary so a fresh one can start.
    if (state.primaryTaskId) await this.claimPrimary(state);
    if (state.primaryTaskId) return;
    // A goal that names a task (or a parent) is about that task: it wins over
    // whatever was filed this turn (vuldin-872).
    if (kind === 'goal' && (await this.adoptFlowParent(state) || await this.adoptGoalTask(state))) {
      await this.claimPrimary(state);
      return;
    }
    if (state.pendingAgentTaskId) {
      state.primaryTaskId = state.pendingAgentTaskId;
      state.pendingAgentTaskId = undefined;
      state.primarySource = 'agent';
      await this.claimPrimary(state);
      return;
    }
    if (await this.adoptFlowParent(state)) {
      await this.claimPrimary(state);
      return;
    }
    const createdParent = await this.adoptCreatedPlanParent(state);
    if (createdParent === 'found') {
      await this.claimPrimary(state);
      return;
    }
    if (createdParent === 'uncertain') return;
    // A fully completed todo list is the end of work, not the start of a new
    // session objective. Do not create a fresh umbrella after the agent's
    // task has already been completed (the turn capture records any ledger).
    const todoDone = kind === 'todo' && state.todos.length > 0 && !state.todos.some(t => t.status !== 'completed');
    if (todoDone) return;
    await this.createUmbrella(state, kind === 'goal' ? state.goal?.objective : undefined);
    await this.claimPrimary(state);
  }

  /**
   * The first open task the goal names in this session's collection becomes
   * the session's task: a parent as its scope (claimPrimary never claims a
   * parent; the claim gate claims its next child), any other task as the
   * task to claim.
   */
  private async adoptGoalTask(state: SessionState): Promise<boolean> {
    if (state.primaryTaskId || !state.goal?.objective) return false;
    const { collection } = await this.collectionFor(state);
    for (const id of taskIdsInText(state.goal.objective)) {
      const task = await getTask(id).catch(() => null);
      if (!task || task.collection !== collection || isTaskClosed(task.metadata)) continue;
      if (!isProgramTask(task.metadata) && task.metadata.status !== 'pending' && task.metadata.status !== 'in_progress') continue;
      state.primaryTaskId = task.id;
      state.primarySource = isProgramTask(task.metadata) ? 'flow' : 'agent';
      state.collection = task.collection;
      if (state.pendingAgentTaskId === task.id) state.pendingAgentTaskId = undefined;
      return true;
    }
    return false;
  }

  /**
   * The session's active workstream parent, when one exists. It is the
   * canonical tracker, so the supervisor references/claims it instead of
   * creating a second session umbrella.
   */
  private async adoptFlowParent(state: SessionState): Promise<boolean> {
    if (state.primaryTaskId) return false;
    const task = await this.findFlowParent(state);
    if (!task) return false;
    state.primaryTaskId = task.id;
    state.primarySource = 'flow';
    state.collection = task.collection;
    return true;
  }

  /** The active workstream parent for this session, preferring router state, then the goal/primary task graph. */
  private async findFlowParent(state: SessionState): Promise<TaskResult | null> {
    const active = this.flowRouter?.flowForSession(state.sessionId);
    if (active?.kind === 'workstream') {
      const activeTask = await getTask(active.id).catch(() => null);
      if (activeTask && !isTaskClosed(activeTask.metadata) && isWorkstreamFlowParent(activeTask.metadata)) {
        // A routed flow may live in another workspace from the session folder.
        return activeTask;
      }
    }
    const { collection } = await this.collectionFor(state);
    const acceptable = (t: TaskResult | null): t is TaskResult =>
      !!t && t.collection === collection && !isTaskClosed(t.metadata) && isWorkstreamFlowParent(t.metadata);
    let task: TaskResult | null = null;
    if (!task && state.goal?.objective) {
      for (const id of taskIdsInText(state.goal.objective)) {
        const candidate = await getTask(id).catch(() => null);
        if (acceptable(candidate)) {
          task = candidate;
          break;
        }
        for (const parent of await workstreamParentsOfTask(id).catch(() => [])) {
          if (acceptable(parent)) {
            task = parent;
            break;
          }
        }
        if (task) break;
      }
    }
    if (!task && state.primaryTaskId) {
      const primary = await getTask(state.primaryTaskId).catch(() => null);
      if (acceptable(primary)) task = primary;
      else {
        for (const parent of await workstreamParentsOfTask(state.primaryTaskId).catch(() => [])) {
          if (acceptable(parent)) {
            task = parent;
            break;
          }
        }
      }
    }
    return acceptable(task) ? task : null;
  }

  /**
   * Adopt a plan parent the agent created in this session, including a parent
   * filed together with children in one multi-create turn. The parent becomes
   * the session's scope (never its claim) and no umbrella is created.
   */
  private async adoptCreatedPlanParent(state: SessionState): Promise<'found' | 'none' | 'uncertain'> {
    if (state.primaryTaskId) return 'none';
    const { task: parent, uncertain } = await this.findCreatedPlanParent(state);
    if (uncertain) return 'uncertain';
    if (!parent) return 'none';
    state.primaryTaskId = parent.id;
    state.primarySource = 'flow';
    state.collection = parent.collection;
    return 'found';
  }

  private async findCreatedPlanParent(state: SessionState): Promise<{ task: TaskResult | null; uncertain: boolean }> {
    const created = new Set<string>();
    for (const turn of [...state.createdByTurn.keys()].sort((a, b) => a - b)) {
      for (const id of state.createdByTurn.get(turn) ?? []) created.add(id);
    }
    if (!created.size) return { task: null, uncertain: false };
    const candidates: Array<{ task: TaskResult; children: number }> = [];
    let uncertain = false;
    for (const id of created) {
      let task: TaskResult | null;
      try {
        task = await getTask(id);
      } catch {
        uncertain = true;
        continue;
      }
      if (!task || isTaskClosed(task.metadata) || !isWorkstreamFlowParent(task.metadata)) continue;
      // A proposed parent is not admitted plan scope yet.
      if (task.metadata.status === 'proposed') continue;
      const parentKey = typeof task.metadata.flow_key === 'string' ? task.metadata.flow_key : '';
      if (parentKey && !parentKey.startsWith(`dsh:${state.sessionId}:`)) continue;
      if (task.metadata.created_by_session && task.metadata.created_by_session !== state.sessionId) continue;
      const children = metadataList(task.metadata.depends_on).filter(child => created.has(child)).length;
      candidates.push({ task, children });
    }
    if (!candidates.length) return { task: null, uncertain };
    const withChildren = candidates.filter(candidate => candidate.children > 0);
    if (withChildren.length === 1) return { task: withChildren[0].task, uncertain: false };
    // Multiple candidate parents, or no created child clearly belongs to one:
    // leave the choice to a person instead of hijacking another flow.
    if (withChildren.length > 1) return { task: null, uncertain: true };
    return candidates.length === 1
      ? { task: candidates[0].task, uncertain: false }
      : { task: null, uncertain: true };
  }

  private async activateParentScope(state: SessionState, task: TaskResult): Promise<void> {
    setSessionParent(state.sessionId, task.id, task.collection);
    if (this.flowRouter?.flowForSession(state.sessionId)?.id === task.id) return;
    const activate = this.flowRouter?.activateParent;
    if (!activate) return;
    try {
      await activate.call(this.flowRouter, state.sessionId, task.id);
    } catch (e) {
      log(`could not activate parent ${task.id} for ${state.sessionId}: ${e}`);
    }
  }

  private async matchPromptTask(state: SessionState): Promise<void> {
    const text = state.userText?.trim();
    if (!text || state.disposed || state.primaryTaskId) return;
    const { collection } = await this.collectionFor(state);
    // A restart loses the in-memory primary but not the session's live claim.
    // Resume that task first: it is stronger evidence of active work than any
    // prompt wording, and it keeps this session from starting a second task.
    if (!state.primaryTaskId && !state.disposed) {
      const open = await listTasks({ collection, includeComplete: false, includeUpcoming: true }).catch(() => []);
      const claims = localClaimsFor(open, Math.floor(Date.now() / 1000));
      const mine = open.filter(t => t.metadata.status === 'in_progress'
        && (claims.get(t.id)?.holder.session === state.sessionId || t.metadata.claim_unshared === state.sessionId));
      if (mine.length === 1) {
        state.primaryTaskId = mine[0].id;
        state.primarySource = 'resume';
        state.workSignalSeen = true;
        state.collection = collection;
        return;
      }
    }
    if (state.disposed || state.primaryTaskId) return;
    // A prompt that names task ids is handled only by the explicit-reference
    // path below. Otherwise a question mentioning one task could semantically
    // adopt a different open task.
    const referencedIds = taskIdsInText(text);
    if (referencedIds.length) {
      const referenced: TaskResult[] = [];
      for (const id of referencedIds) {
        const task = await getTask(id).catch(() => null);
        if (!task || task.collection !== collection || isTaskClosed(task.metadata)) continue;
        if (task.metadata.status !== 'pending' && task.metadata.status !== 'in_progress') continue;
        referenced.push(task);
      }
      if (TASK_CONTINUATION_CUE.test(text) && referenced.length === 1) {
        await this.adoptPromptTask(state, referenced[0]);
      }
      return;
    }
    const match = await matchOpenTask(collection, text, {
      maxDistance: PROMPT_MATCH_MAX_DISTANCE,
      margin: PROMPT_MATCH_MARGIN,
    });
    if (!match || state.disposed || state.primaryTaskId) return;
    const task = await getTask(match.id).catch(() => null);
    if (task) await this.adoptPromptTask(state, task);
  }

  private async adoptPromptTask(state: SessionState, task: TaskResult): Promise<void> {
    if (state.disposed || state.primaryTaskId || !task || isTaskClosed(task.metadata)) return;
    if (task.metadata.status !== 'pending' && task.metadata.status !== 'in_progress') return;
    // A parent is the session's scope, not a claim: its children are claimed
    // as work starts (the claim gate takes the next one nobody else holds).
    if (!isProgramTask(task.metadata)) try {
      await updateTask(task.id, { status: 'in_progress' }, { session: state.sessionId, actor: 'supervisor' });
    } catch (e) {
      if (e instanceof TaskClaimedError) {
        log(`prompt matched ${task.id}, but it is held by someone else: ${e.message}`);
        return;
      }
      log(`prompt matched ${task.id}, but it could not be claimed: ${e}`);
      return;
    }
    if (state.disposed || state.primaryTaskId) return;
    state.primaryTaskId = task.id;
    state.primarySource = 'prompt';
    state.workSignalSeen = true;
    state.collection = task.collection;
  }

  /** A direct release/closure of the primary task must stick without a host restart. */
  private releasesPrimaryTask(name: string, args: Record<string, any>, primaryId: string): boolean {
    const id = typeof args.id === 'string' ? args.id : typeof args.taskId === 'string' ? args.taskId : undefined;
    if (id !== primaryId) return false;
    if (name === 'yapa_task_complete' || name === 'yapa_task_close' || name === 'yapa_task_delete') return true;
    if (name !== 'yapa_task_update') return false;
    const status = typeof args.status === 'string' ? args.status : undefined;
    return status !== undefined && status !== 'in_progress' && status !== 'verifying';
  }

  private async collectionFor(state: SessionState): Promise<{ collection: string }> {
    // A task bound to the session decides its collection. Otherwise resolve the
    // folder's scope each time: caching the first answer kept writing to a
    // collection the person had since remapped (and even deleted), so the
    // supervisor's tasks landed somewhere nobody looks.
    if (state.collection && state.primaryTaskId) return { collection: state.collection };
    const cwd = state.cwd;
    if (cwd) await ensureSessionScope(cwd).catch(e => log(`could not ensure scope for ${cwd}: ${e}`));
    const detection = await detectCollection(cwd);
    state.collection = detection.collection;
    return detection;
  }

  private umbrellaTitle(state: SessionState, objective?: string): string {
    const activeTodo = state.todos.find(t => t.status === 'in_progress')?.content
      ?? state.todos.find(t => t.status === 'pending')?.content;
    const request = [state.firstUserText, state.userText].find(t => t && looksLikeRequest(t));
    // The goal, else the person's request (it names the whole session's work),
    // else the active todo; a short status message ("restarted DSH") never
    // names the task.
    const base = objective?.trim() || request?.trim() || activeTodo?.trim()
      || `Session work in ${state.collection ?? 'this collection'}`;
    return clipTitle(base);
  }

  private async createUmbrella(state: SessionState, objective?: string): Promise<void> {
    const { collection } = await this.collectionFor(state);
    const title = this.umbrellaTitle(state, objective);
    const plan = state.todos.length
      ? `\n\nPlan:\n${state.todos.map(t => `- [${t.status}] ${t.content}`).join('\n')}`
      : '';
    const request = state.firstUserText?.replace(/\s+/g, ' ').trim();
    const requestContext = request
      ? `\n\nStarted from:\n${request.length > 1200 ? `${request.slice(0, 1199)}…` : request}`
      : '';
    const made = await createTaskWithMetadata(title, {
      status: 'pending',
      priority: 'medium',
      tags: ['supervisor', 'auto'],
      value: objective?.trim() || request || title,
      acceptance: 'The session work recorded under this umbrella is complete with evidence, and its open tasks are closed.',
      non_goals: 'The umbrella is a tracker; its child tasks carry the concrete deliverables.',
      size_hint: 'session-scale umbrella (child work <= 1 day)',
      notes: `Session work tracked by the YAPA task supervisor for session ${state.sessionId}.${objective ? `\n\nGoal: ${objective}` : ''}${requestContext}${plan}`,
      created_by_session: state.sessionId,
      created_by_actor: 'supervisor',
    }, collection);
    state.primaryTaskId = made.id;
    state.primarySource = 'supervisor';
    if (state.turn !== undefined) {
      const fresh = state.createdByTurn.get(state.turn) ?? new Set<string>();
      fresh.add(made.id);
      state.createdByTurn.set(state.turn, fresh);
    }
  }

  private async claimPrimary(state: SessionState): Promise<void> {
    const id = state.primaryTaskId;
    if (!id) return;
    const task = await getTask(id).catch(() => null);
    if (!task || isTaskClosed(task.metadata)) {
      if (state.primaryTaskId === id) {
        state.primaryTaskId = undefined;
        state.primarySource = undefined;
      }
      return;
    }
    state.collection = task.collection;
    // A parent is never claimed: it scopes the session, and the claim gate
    // claims its next child when work starts.
    if (isWorkstreamFlowParent(task.metadata)) await this.activateParentScope(state, task);
    if (isProgramTask(task.metadata)) return;
    if (task.metadata.status !== 'pending') {
      // An in-progress primary is normally already this session's; any other
      // status means the session works without a claim, which must not pass
      // silently.
      if (task.metadata.status !== 'in_progress' && task.metadata.status !== 'verifying') {
        type Gate = { kind?: string; next_actor?: string };
        const raw = task.metadata.spec_gate as Gate | string | undefined;
        let gate: Gate | undefined;
        try { gate = typeof raw === 'string' ? JSON.parse(raw) as Gate : raw; } catch { gate = undefined; }
        log(`not claiming ${id}: it is ${String(task.metadata.status)}${gate?.kind ? ` behind a ${gate.kind} gate (next: ${gate.next_actor ?? 'unknown'})` : ''}; this session's work is unclaimed.`);
      }
      return;
    }
    try {
      await updateTask(id, { status: 'in_progress' }, { session: state.sessionId, actor: 'supervisor' });
    } catch (e) {
      if (!(e instanceof TaskClaimedError)) throw e;
      log(`could not claim ${id}: ${e.message}`);
    }
  }

  private async closePrimary(state: SessionState, reason: string): Promise<void> {
    const id = state.primaryTaskId;
    if (!id) return;
    const task = await getTask(id).catch(() => null);
    if (!task || isTaskClosed(task.metadata)) {
      if (state.primaryTaskId === id) {
        state.primaryTaskId = undefined;
        state.primarySource = undefined;
      }
      return;
    }
    try {
      const closed = await completeSupervisedTask(id, { reason, evidence: reason }, { session: state.sessionId, actor: 'supervisor' });
      if (closed.verificationWarning) log(`Task supervisor: ${closed.verificationWarning}`);
    } catch (e) {
      log(`could not close ${id} on goal completion: ${e}`);
      return;
    }
    if (state.primaryTaskId === id) {
      state.primaryTaskId = undefined;
      state.primarySource = undefined;
    }
  }

  private async disposeSession(sessionId: string): Promise<void> {
    const state = this.states.get(sessionId);
    if (!state || state.disposed) return;
    // A turn capture may still be applying work items (and creating/claiming
    // tasks) for this session. Let it finish before releasing its claims.
    await whenCapturesIdle();
    state.disposed = true;
    try {
      const collection = (await this.collectionFor(state)).collection;
      const open = await listTasks({ collection, includeComplete: false, includeUpcoming: true }).catch(() => []);
      for (const task of open) {
        const claimedByUs = task.metadata.claim?.session === sessionId || task.metadata.claim_unshared === sessionId;
        const ours = task.metadata.created_by_session === sessionId || task.id === state.primaryTaskId || claimedByUs;
        if (!ours || task.metadata.status !== 'in_progress' || isTaskPaused(task.metadata)) continue;
        const holder = task.metadata.claim?.session ?? task.metadata.claim_unshared;
        if (holder && holder !== sessionId) continue;
        const note = `${task.metadata.notes ? `${task.metadata.notes}\n\n` : ''}Session ${sessionId.slice(0, 8)} ended; the task supervisor released the claim and returned this task to ready.`;
        await updateTask(task.id, { status: 'pending', notes: note }, { session: sessionId, actor: 'supervisor' }).catch(e => log(`could not return ${task.id} to ready: ${e}`));
      }
    } catch (e) {
      log(`session-end cleanup failed for ${sessionId}: ${e}`);
    } finally {
      this.states.delete(sessionId);
    }
  }
}
