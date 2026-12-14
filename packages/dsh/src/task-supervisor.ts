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
import {
  closeTask,
  createTaskWithMetadata,
  getTask,
  isTaskClosed,
  listTasks,
  localClaimsFor,
  matchOpenTask,
  TaskClaimedError,
  updateTask,
  type ExtractorWorkContext,
} from '@yapa/core';
import type { ResolvedConfig } from './config.js';
import { detectCollection, ensureSessionScope } from './scope.js';
import { whenCapturesIdle } from './response-capture.js';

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
  calls: Map<string, ToolActivity>;
  turn?: number;
  primaryTaskId?: string;
  primarySource?: 'agent' | 'supervisor' | 'prompt' | 'resume';
  workSignalSeen: boolean;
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

function clipTitle(s: string): string {
  const clean = s.replace(/\s+/g, ' ').trim();
  return clean.length > 140 ? `${clean.slice(0, 139)}…` : clean;
}

export class TaskSupervisor {
  private states = new Map<string, SessionState>();
  private pending = new Set<Promise<unknown>>();

  constructor(private ctx: Context, private getResolved: () => ResolvedConfig) {}

  /** Attach the session and tool-result listeners. Call before response capture registers. */
  register(): void {
    this.ctx.on('session/event', (session, event) => {
      try {
        if (!this.getResolved().taskSupervisor) return;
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
        if (!this.getResolved().taskSupervisor) return;
        this.onToolResult(exec as any, result as any);
      } catch (e) {
        log(`tool-result listener failed (non-fatal): ${e}`);
      }
    });

    this.ctx.on('session/disposed', session => {
      if (!this.getResolved().taskSupervisor) return;
      this.track(this.disposeSession(session.id));
    });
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
  async workContext(sessionId: string): Promise<ExtractorWorkContext | undefined> {
    const state = this.states.get(sessionId);
    if (!state || state.disposed) return undefined;
    if (!state.workSignalSeen && !state.primaryTaskId && !state.todos.length && !state.goal) return undefined;
    let collection: string;
    try {
      collection = (await this.collectionFor(state)).collection;
    } catch {
      return undefined;
    }
    const open = await listTasks({ collection, includeComplete: false, includeUpcoming: true }).catch(() => []);
    const relevant = new Map<string, (typeof open)[number]>();
    for (const t of open) if (t.metadata.created_by_session === sessionId) relevant.set(t.id, t);
    // A task matched from the prompt is part of this session's work even
    // though an earlier session created it.
    if (state.primaryTaskId) {
      const primary = open.find(t => t.id === state.primaryTaskId);
      if (primary) relevant.set(primary.id, primary);
    }
    const tasks = [...relevant.values()].slice(0, 25);
    const ctx: ExtractorWorkContext = {};
    if (state.goal?.objective) ctx.goal = state.goal;
    if (state.todos.length) ctx.todos = state.todos;
    if (state.tools.length) ctx.tools = state.tools.slice(-40);
    if (tasks.length) ctx.tasks = tasks.map(t => ({
      id: t.id,
      title: t.title,
      status: String(t.metadata.status ?? 'pending'),
      ...(t.id === state.primaryTaskId ? { primary: true } : {}),
    }));
    return Object.keys(ctx).length ? ctx : undefined;
  }

  private stateFor(sessionId: string, cwd?: string): SessionState {
    let state = this.states.get(sessionId);
    if (!state) {
      state = { sessionId, cwd, todos: [], tools: [], calls: new Map(), workSignalSeen: false };
      this.states.set(sessionId, state);
    } else if (cwd && !state.cwd) {
      state.cwd = cwd;
    }
    return state;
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
      state.calls.clear();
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
      if (typeof data.callId === 'string') state.calls.set(data.callId, activity);
      const args = parseArgs(data.arguments);
      if (name === 'todo_write' && Array.isArray(args.todos)) {
        const todos = normalizeTodos(args.todos);
        if (todos) {
          state.todos = todos;
          state.workSignalSeen = true;
          this.signal(state, 'todo');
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
        this.signal(state, 'todo');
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
    if (name === 'yapa_task_create') {
      const id = typeof value?.id === 'string' ? value.id : undefined;
      if (id && !state.primaryTaskId) {
        // Do not decide before a prompt match that is already in flight: the
        // prompt may belong to an existing task, and making the newly created
        // task primary would claim the wrong one.
        if (!state.pendingAgentTaskId) state.pendingAgentTaskId = id;
        this.signal(state, 'adopt');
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
      if (state.primaryTaskId === id && args.status === 'complete') {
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
      if (state.primaryTaskId) await this.claimPrimary(state);
      return;
    }

    if (kind === 'adopt') {
      const pending = state.pendingAgentTaskId;
      state.pendingAgentTaskId = undefined;
      if (!state.primaryTaskId && pending) {
        state.primaryTaskId = pending;
        state.primarySource = 'agent';
      }
      if (state.primaryTaskId && state.workSignalSeen) await this.claimPrimary(state);
      return;
    }

    // todo / goal: use an existing primary, or the agent's pending task, or
    // finally create the umbrella; a primary capture already closed clears
    // in claimPrimary so a fresh one can start.
    if (state.primaryTaskId) await this.claimPrimary(state);
    if (state.primaryTaskId) return;
    if (state.pendingAgentTaskId) {
      state.primaryTaskId = state.pendingAgentTaskId;
      state.pendingAgentTaskId = undefined;
      state.primarySource = 'agent';
      await this.claimPrimary(state);
      return;
    }
    await this.createUmbrella(state, kind === 'goal' ? state.goal?.objective : undefined);
    await this.claimPrimary(state);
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
    const match = await matchOpenTask(collection, text);
    if (!match || state.disposed || state.primaryTaskId) return;
    const task = await getTask(match.id).catch(() => null);
    if (!task || isTaskClosed(task.metadata)) return;
    if (task.metadata.status !== 'pending' && task.metadata.status !== 'in_progress') return;
    try {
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

  private async collectionFor(state: SessionState): Promise<{ collection: string }> {
    if (state.collection) return { collection: state.collection };
    const cwd = state.cwd;
    if (cwd) await ensureSessionScope(cwd).catch(e => log(`could not ensure scope for ${cwd}: ${e}`));
    const detection = await detectCollection(cwd);
    state.collection = detection.collection;
    return detection;
  }

  private umbrellaTitle(state: SessionState, objective?: string): string {
    const base = objective?.trim() || state.firstUserText?.trim() || state.userText?.trim() || `Session work in ${state.collection ?? 'this collection'}`;
    return clipTitle(base);
  }

  private async createUmbrella(state: SessionState, objective?: string): Promise<void> {
    const { collection } = await this.collectionFor(state);
    const title = this.umbrellaTitle(state, objective);
    const plan = state.todos.length
      ? `\n\nPlan:\n${state.todos.map(t => `- [${t.status}] ${t.content}`).join('\n')}`
      : '';
    const made = await createTaskWithMetadata(title, {
      priority: 'medium',
      tags: ['supervisor', 'auto'],
      notes: `Session work tracked by the YAPA task supervisor for session ${state.sessionId}.${objective ? `\n\nGoal: ${objective}` : ''}${plan}`,
      created_by_session: state.sessionId,
      created_by_actor: 'supervisor',
    }, collection);
    state.primaryTaskId = made.id;
    state.primarySource = 'supervisor';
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
    if (task.metadata.status !== 'pending') return;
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
      await closeTask(id, { resolution: 'done', reason }, { session: state.sessionId, actor: 'supervisor' });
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
        if (!ours || task.metadata.status !== 'in_progress') continue;
        const holder = task.metadata.claim?.session ?? task.metadata.claim_unshared;
        if (holder && holder !== sessionId) continue;
        const note = `${task.metadata.notes ? `${task.metadata.notes}\n\n` : ''}Session ${sessionId.slice(0, 8)} ended; the task supervisor released the claim and returned this task to pending.`;
        await updateTask(task.id, { status: 'pending', notes: note }, { session: sessionId, actor: 'supervisor' }).catch(e => log(`could not return ${task.id} to pending: ${e}`));
      }
    } catch (e) {
      log(`session-end cleanup failed for ${sessionId}: ${e}`);
    } finally {
      this.states.delete(sessionId);
    }
  }
}
