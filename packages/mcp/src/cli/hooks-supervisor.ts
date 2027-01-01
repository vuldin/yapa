/**
 * Claude Code hooks' task supervisor.
 *
 * Hook processes are short-lived, so the per-session picture lives in one JSON
 * file beside the hook state: the prompt, todo list, tool trace, turn's
 * created tasks, and the session's primary task. It mirrors the DSH task
 * supervisor's deterministic signals (agent-created/adopted task, todo list,
 * work tool) and lets the Stop hook pass that context to the shared core
 * captureTurn/extractWork pipeline (tasks/supervise.ts). Session end releases
 * the session's claims and returns unfinished supervisor-owned work to pending.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  claimBeforeWork,
  createTaskWithMetadata,
  detectCollection,
  getSpecRevalidation,
  getTask,
  getWorkstreamFlow,
  isBookkeepingToolName,
  isWorkToolCall,
  isTaskClosed,
  isWorkstreamFlowParent,
  isProgramTask,
  listCollections,
  listTasks,
  localClaimsFor,
  matchOpenTask,
  releaseActionBeforeWork,
  rulesBeforeWork,
  specRevalidationHoldMessage,
  taskIdsInText,
  TaskClaimedError,
  updateTask,
  workstreamParentsOfTask,
  type ExtractorWorkContext,
  type TaskResult,
} from '@yapa/core';

const log = (msg: string): void => { process.stderr.write(`[yapa-hook] Task supervisor: ${msg}\n`); };

export interface SupervisorTool {
  name: string;
  /** Raw host tool name when `name` has been normalized for supervisor logic. */
  sourceName?: string;
  summary?: string;
  ok?: boolean;
}

export interface SupervisorTodo {
  content: string;
  status: string;
}

export interface SupervisorState {
  sessionId: string;
  cwd?: string;
  collection?: string;
  firstUserText?: string;
  userText?: string;
  todos: SupervisorTodo[];
  tools: SupervisorTool[];
  /** Every tool seen in this turn so far was task bookkeeping/journaling. */
  bookkeepingOnlyTools?: boolean;
  turn?: number;
  /** Task ids created in each turn, so a same-turn task is not auto-closed from that turn's work items. */
  createdByTurn: Record<string, string[]>;
  primaryTaskId?: string;
  primarySource?: 'agent' | 'supervisor' | 'prompt' | 'resume';
  workSignalSeen: boolean;
  pendingAgentTaskId?: string;
  /** The task the claim gate last found this session holding (vuldin-780). */
  gateHolding?: string;
  /** Turn whose claim warning was already shown (one per turn). */
  gateWarnedTurn?: number;
  /** A claim warning waiting for the PostToolUse of the call that triggered it. */
  gateWarning?: string;
}

/** Tools whose use means the session is doing work (not just reading or bookkeeping). */
const WORK_TOOLS = new Set([
  'apply_patch', 'edit', 'write', 'write_file', 'create_file', 'multi_edit', 'multiedit', 'notebook_edit', 'notebookedit',
  'delete_file', 'str_replace', 'str_replace_editor', 'bash', 'shell', 'exec', 'run_command', 'terminal',
]);
const PROMPT_MATCH_MAX_DISTANCE = 0.35;
const PROMPT_MATCH_MARGIN = 0.20;
const TASK_CONTINUATION_CUE = /\b(?:continue|resume|work\s+on|pick\s+up|take\s+over|claim|proceed\s+with|finish|complete|handle|tackle|start)\b|\blet(?:'s|\s+us)\s+(?:do|work\s+on|continue|resume|start)\b/i;

function statePath(sessionId: string): string {
  const base = process.env.CLAUDE_PLUGIN_DATA || join(tmpdir(), `yapa-hooks-${process.getuid?.() ?? 'user'}`);
  const safe = sessionId.replace(/[^A-Za-z0-9_-]/g, '_');
  return join(base, 'sessions', `${safe}.supervisor`);
}

export function hasSupervisorState(sessionId: string): boolean {
  return existsSync(statePath(sessionId));
}

export function clearSupervisorState(sessionId: string): void {
  try { rmSync(statePath(sessionId), { force: true }); } catch { /* ignore */ }
}

export function readSupervisorState(sessionId: string): SupervisorState {
  const fresh: SupervisorState = {
    sessionId, todos: [], tools: [], createdByTurn: {}, workSignalSeen: false,
  };
  try {
    const raw = JSON.parse(readFileSync(statePath(sessionId), 'utf-8'));
    if (!raw || typeof raw !== 'object') return fresh;
    return {
      ...fresh,
      ...raw,
      sessionId,
      todos: Array.isArray(raw.todos) ? raw.todos : [],
      tools: Array.isArray(raw.tools) ? raw.tools : [],
      createdByTurn: raw.createdByTurn && typeof raw.createdByTurn === 'object' && !Array.isArray(raw.createdByTurn)
        ? raw.createdByTurn : {},
    };
  } catch {
    return fresh;
  }
}

function saveSupervisorState(state: SupervisorState): void {
  try {
    mkdirSync(dirname(statePath(state.sessionId)), { recursive: true });
    writeFileSync(statePath(state.sessionId), JSON.stringify(state));
  } catch (e) {
    log(`could not save session state: ${e}`);
  }
}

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

function normalizeTodos(raw: unknown): SupervisorTodo[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: SupervisorTodo[] = [];
  for (const t of raw.slice(0, 100)) {
    if (!t || typeof t !== 'object') continue;
    const content = String((t as any).content ?? '').trim();
    if (!content) continue;
    out.push({ content, status: String((t as any).status ?? 'pending') });
  }
  return out;
}

function summarizeTool(args: Record<string, any>): string | undefined {
  const one = (v: unknown) => typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '';
  let text = one(args.description) || one(args.path) || one(args.file_path) || one(args.filePath)
    || one(args.query) || one(args.command) || one(args.entry) || one(args.url);
  if (!text && typeof args.input === 'string') {
    text = args.input.split('\n').find(l => l.trim())?.trim() ?? '';
  }
  if (!text) {
    const keys = Object.keys(args).slice(0, 3);
    text = keys.length ? keys.join(', ') : '';
  }
  const clean = text.slice(0, 240);
  return clean || undefined;
}

function clipTitle(s: string): string {
  const clean = s.replace(/\s+/g, ' ').trim();
  return clean.length > 140 ? `${clean.slice(0, 139)}…` : clean;
}

function responseText(response: unknown): string {
  if (typeof response === 'string') return response;
  if (!response || typeof response !== 'object') return '';
  const r = response as Record<string, any>;
  if (typeof r.text === 'string') return r.text;
  if (typeof r.output === 'string') return r.output;
  if (Array.isArray(r.content)) {
    return r.content
      .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
      .map((b: any) => b.text)
      .join('\n');
  }
  return '';
}

function toolError(response: unknown): boolean {
  if (!response || typeof response !== 'object') return false;
  const r = response as Record<string, any>;
  return r.isError === true || r.is_error === true;
}

function taskCreateResult(response: unknown): { id: string; status?: string } | undefined {
  const r = response as Record<string, any> | undefined;
  if (r && typeof r === 'object') {
    if (typeof r.id === 'string' && r.created === true) {
      return { id: r.id, ...(typeof r.status === 'string' ? { status: r.status } : {}) };
    }
    const sc = r.structuredContent;
    if (sc && typeof sc.id === 'string' && sc.created === true) {
      return { id: sc.id, ...(typeof sc.status === 'string' ? { status: sc.status } : {}) };
    }
  }
  const text = responseText(response);
  const made = text.match(/Created task\s+([^\s:]+)\s*:\s*"[^"]*"\s*\[([a-z_]+)\]/);
  if (made) return { id: made[1], status: made[2] };
  const loose = text.match(/Created task\s+([^\s:]+)/);
  return loose ? { id: loose[1] } : undefined;
}

function normalizeToolName(name: string): string {
  const i = name.lastIndexOf('__');
  let base = i >= 0 ? name.slice(i + 2) : name;
  if (base.startsWith('yapa_')) base = base.slice(5);
  return base.toLowerCase();
}

async function collectionOf(state: SupervisorState, cwd?: string): Promise<string> {
  if (state.collection) return state.collection;
  const folder = cwd ?? state.cwd;
  if (!folder) return 'global';
  const detection = await detectCollection(folder);
  state.collection = detection.collection;
  return state.collection;
}

async function claimPrimary(state: SupervisorState): Promise<void> {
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
  // A parent is the session's scope, never its claim: the claim gate claims
  // its next child when work starts.
  if (isProgramTask(task.metadata)) return;
  if (task.metadata.status !== 'pending') return;
  try {
    await updateTask(id, { status: 'in_progress' }, { session: state.sessionId, actor: 'supervisor' });
  } catch (e) {
    if (e instanceof TaskClaimedError) log(`could not claim ${id}: ${e.message}`);
    else log(`could not claim ${id}: ${e}`);
  }
}

async function createUmbrella(state: SupervisorState): Promise<void> {
  const collection = await collectionOf(state);
  const base = state.firstUserText?.trim() || state.userText?.trim() || `Session work in ${collection}`;
  const title = clipTitle(base);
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
    value: request || title,
    acceptance: 'The session work recorded under this umbrella is complete with evidence, and its open tasks are closed.',
    non_goals: 'The umbrella is a tracker; its child tasks carry the concrete deliverables.',
    size_hint: 'session-scale umbrella (child work <= 1 day)',
    notes: `Session work tracked by the YAPA task supervisor for session ${state.sessionId}.${requestContext}${plan}`,
    created_by_session: state.sessionId,
    created_by_actor: 'supervisor',
  }, collection);
  state.primaryTaskId = made.id;
  state.primarySource = 'supervisor';
  if (state.turn !== undefined) {
    const key = String(state.turn);
    state.createdByTurn[key] = [...new Set([...(state.createdByTurn[key] ?? []), made.id])];
  }
}

async function adoptFlowParent(state: SupervisorState): Promise<boolean> {
  if (state.primaryTaskId) return false;
  const collection = await collectionOf(state);
  const acceptable = (t: TaskResult | null): t is TaskResult =>
    !!t && t.collection === collection && !isTaskClosed(t.metadata) && isWorkstreamFlowParent(t.metadata);
  for (const id of taskIdsInText(state.userText ?? '')) {
    const candidate = await getTask(id).catch(() => null);
    if (acceptable(candidate)) {
      state.primaryTaskId = candidate.id;
      state.primarySource = 'supervisor';
      state.collection = candidate.collection;
      return true;
    }
    for (const parent of await workstreamParentsOfTask(id).catch(() => [])) {
      if (acceptable(parent)) {
        state.primaryTaskId = parent.id;
        state.primarySource = 'supervisor';
        state.collection = parent.collection;
        return true;
      }
    }
  }
  return false;
}

async function todoSignal(state: SupervisorState): Promise<void> {
  if (state.primaryTaskId) await claimPrimary(state);
  if (state.primaryTaskId) return;
  if (state.pendingAgentTaskId) {
    state.primaryTaskId = state.pendingAgentTaskId;
    state.pendingAgentTaskId = undefined;
    state.primarySource = 'agent';
    await claimPrimary(state);
    return;
  }
  if (await adoptFlowParent(state)) {
    await claimPrimary(state);
    return;
  }
  const todoDone = state.todos.length > 0 && !state.todos.some(t => t.status !== 'completed');
  if (todoDone) return;
  await createUmbrella(state);
  await claimPrimary(state);
}

async function workSignal(state: SupervisorState): Promise<void> {
  if (state.primaryTaskId) {
    await claimPrimary(state);
    return;
  }
  if (await adoptFlowParent(state)) await claimPrimary(state);
}

async function adoptPromptTask(state: SupervisorState, task: TaskResult): Promise<void> {
  if (state.primaryTaskId || !task || isTaskClosed(task.metadata)) return;
  if (task.metadata.status !== 'pending' && task.metadata.status !== 'in_progress') return;
  // A parent is selected as the session's scope, not claimed.
  if (!isProgramTask(task.metadata)) try {
    await updateTask(task.id, { status: 'in_progress' }, { session: state.sessionId, actor: 'supervisor' });
  } catch (e) {
    if (e instanceof TaskClaimedError) log(`prompt matched ${task.id}, but it is held by someone else: ${e.message}`);
    else log(`prompt matched ${task.id}, but it could not be claimed: ${e}`);
    return;
  }
  state.primaryTaskId = task.id;
  state.primarySource = 'prompt';
  state.workSignalSeen = true;
  state.collection = task.collection;
}

async function matchPromptTask(state: SupervisorState): Promise<void> {
  const text = state.userText?.trim();
  if (!text || state.primaryTaskId) return;
  const collection = await collectionOf(state);
  let open: TaskResult[];
  try {
    open = await listTasks({ collection, includeComplete: false, includeUpcoming: true });
  } catch (e) {
    log(`could not read open tasks for prompt matching in ${collection}: ${e}`);
    return;
  }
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
      await adoptPromptTask(state, referenced[0]);
    }
    return;
  }
  const match = await matchOpenTask(collection, text, {
    maxDistance: PROMPT_MATCH_MAX_DISTANCE,
    margin: PROMPT_MATCH_MARGIN,
  });
  if (!match || state.primaryTaskId) return;
  const task = await getTask(match.id).catch(() => null);
  if (task) await adoptPromptTask(state, task);
}

/** Start a turn: reset the tool trace, keep todos, and try to adopt its existing task. */
export async function recordHookPrompt(
  sessionId: string,
  cwd: string | undefined,
  collection: string,
  prompt: string,
  turn: number,
): Promise<void> {
  const state = readSupervisorState(sessionId);
  state.cwd = cwd ?? state.cwd;
  state.collection = collection;
  state.userText = prompt;
  if (!state.firstUserText) state.firstUserText = prompt;
  state.turn = turn;
  state.tools = [];
  state.bookkeepingOnlyTools = undefined;
  // A task created in an earlier turn but never worked is backlog, not this
  // turn's work (vuldin-780).
  state.pendingAgentTaskId = undefined;
  const turns = Object.keys(state.createdByTurn).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
  while (turns.length > 20) {
    const old = turns.shift();
    if (old !== undefined) delete state.createdByTurn[String(old)];
  }
  saveSupervisorState(state);
  if (!state.primaryTaskId) {
    await matchPromptTask(state);
    saveSupervisorState(state);
  }
}

export async function supervisorActiveTask(sessionId: string, collection: string): Promise<TaskResult | null> {
  const state = readSupervisorState(sessionId);
  const id = state.primaryTaskId;
  if (!id) return null;
  const task = await getTask(id).catch(() => null);
  if (!task || task.collection !== collection || isTaskClosed(task.metadata)) return null;
  return task;
}

/** Observe one completed Claude Code tool call: tool trace, todos, task adoption/claim, work signal. */
export async function recordHookToolUse(
  sessionId: string,
  cwd: string | undefined,
  collection: string,
  toolName: string,
  toolInput: unknown,
  toolResponse: unknown,
): Promise<void> {
  const state = readSupervisorState(sessionId);
  state.cwd = cwd ?? state.cwd;
  state.collection = collection;
  const args = parseArgs(toolInput);
  const base = normalizeToolName(toolName);
  const failed = toolError(toolResponse);
  const activity: SupervisorTool = {
    name: base,
    sourceName: toolName,
    ...(summarizeTool(args) ? { summary: summarizeTool(args) } : {}),
    ok: !failed,
  };
  state.tools.push(activity);
  if (state.tools.length > 100) state.tools = state.tools.slice(-100);
  state.bookkeepingOnlyTools = (state.bookkeepingOnlyTools ?? true) && isBookkeepingToolName(toolName);

  let signal: 'todo' | 'work' | null = null;
  if ((base === 'todowrite' || base === 'todo_write') && !failed) {
    const todos = normalizeTodos(args.todos);
    if (todos) {
      state.todos = todos;
      if (todos.length) {
        state.workSignalSeen = true;
        if (todos.some(t => t.status !== 'completed')) signal = 'todo';
      }
    }
  }
  if (WORK_TOOLS.has(base) && !failed) {
    state.workSignalSeen = true;
    if (!signal) signal = 'work';
  }
  if (!failed && base === 'task_create') {
    const made = taskCreateResult(toolResponse);
    if (made) {
      if (state.turn !== undefined) {
        const key = String(state.turn);
        state.createdByTurn[key] = [...new Set([...(state.createdByTurn[key] ?? []), made.id])];
      }
      const task = await getTask(made.id).catch(() => null);
      const status = task?.metadata.status ?? made.status ?? 'pending';
      // Creating a task is not starting it (vuldin-780): the first ready task
      // created this turn is only the session's candidate, claimed when work
      // starts (a todo list, or a file-changing tool through the claim gate).
      // Several tasks filed in one turn are a plan or backlog, not the work at
      // hand: none of them is a candidate (vuldin-872).
      const filedThisTurn = state.turn !== undefined ? (state.createdByTurn[String(state.turn)] ?? []).length : 1;
      if (filedThisTurn > 1) {
        if (state.pendingAgentTaskId && (state.createdByTurn[String(state.turn)] ?? []).includes(state.pendingAgentTaskId)) state.pendingAgentTaskId = undefined;
      } else if (!state.primaryTaskId && !state.pendingAgentTaskId && status !== 'proposed' && (!task || task.collection === state.collection)) {
        state.pendingAgentTaskId = made.id;
      }
    }
  }
  if (!failed && base === 'task_update') {
    const id = typeof args.id === 'string' ? args.id : undefined;
    const status = typeof args.status === 'string' ? args.status : undefined;
    if (id && state.primaryTaskId === id && status && status !== 'in_progress' && status !== 'verifying') {
      state.primaryTaskId = undefined;
      state.primarySource = undefined;
    }
    if (id && !state.primaryTaskId && status === 'in_progress') {
      state.primaryTaskId = id;
      state.primarySource = 'agent';
      state.pendingAgentTaskId = undefined;
    }
  }
  if (!failed && (base === 'task_complete' || base === 'task_close' || base === 'task_delete')) {
    const id = typeof args.id === 'string' ? args.id : undefined;
    if (id && state.primaryTaskId === id) {
      state.primaryTaskId = undefined;
      state.primarySource = undefined;
    }
  }
  if (!failed && base === 'task_next') {
    const claimed = responseText(toolResponse).match(/\bClaimed\s+([A-Za-z0-9._:-]+?)(?::\s|\s|$)/)?.[1];
    if (claimed && !claimed.startsWith('cleanup:') && !state.primaryTaskId) {
      state.primaryTaskId = claimed;
      state.primarySource = 'agent';
      state.pendingAgentTaskId = undefined;
    }
  }
  saveSupervisorState(state);
  try {
    if (signal === 'todo') await todoSignal(state);
    else if (signal === 'work') await workSignal(state);
    saveSupervisorState(state);
  } catch (e) {
    log(`could not update the session task: ${e}`);
    saveSupervisorState(state);
  }
}

/**
 * PreToolUse claim gate (vuldin-780): before a file-changing tool, claim the
 * session's admissible task. Returns a deny reason by default; in explicit
 * YAPA_CLAIM_GATE=warn mode a warning is queued for the call's PostToolUse.
 */
export async function hookClaimGate(
  sessionId: string,
  cwd: string | undefined,
  collection: string,
  toolName: string,
  toolInput?: unknown,
): Promise<{ deny?: string }> {
  if (!isWorkToolCall(toolName, toolInput)) return {};
  const state = readSupervisorState(sessionId);
  state.cwd = cwd ?? state.cwd;
  state.collection = collection;

  if (state.gateHolding) {
    // Already-holding sessions bypass claimBeforeWork below, so apply the
    // revalidation hold here; non-holding sessions are checked there.
    const hold = getSpecRevalidation(collection);
    if (hold) {
      return {
        deny: specRevalidationHoldMessage(hold, 'file changes and state-changing git or gh commands'),
      };
    }
    const held = await getTask(state.gateHolding).catch(() => null);
    let claim = held?.metadata.claim as { session?: string } | string | undefined;
    if (typeof claim === 'string') { try { claim = JSON.parse(claim) as { session?: string }; } catch { claim = undefined; } }
    if (held && !isTaskClosed(held.metadata)
      && (held.metadata.status === 'in_progress' || held.metadata.status === 'verifying')
      && ((claim as { session?: string } | undefined)?.session === sessionId || held.metadata.claim_unshared === sessionId)) return {};
    state.gateHolding = undefined;
  }

  const candidates = [
    state.primaryTaskId,
    ...taskIdsInText(state.userText ?? ''),
    state.pendingAgentTaskId,
  ].filter((id): id is string => typeof id === 'string' && id.length > 0);
  const createdIds = Object.values(state.createdByTurn).flat();
  const result = await claimBeforeWork({ collection, sessionId, candidateIds: candidates, createdIds });
  if (result.action === 'allow') {
    if ('holding' in result) {
      state.gateHolding = result.holding;
      if (!state.primaryTaskId) {
        state.primaryTaskId = result.holding;
        state.primarySource = 'agent';
      }
      if (state.pendingAgentTaskId === result.holding) state.pendingAgentTaskId = undefined;
    }
    saveSupervisorState(state);
    return {};
  }
  if (result.action === 'deny') {
    saveSupervisorState(state);
    return { deny: result.reason };
  }
  log(result.reason);
  if (state.gateWarnedTurn !== state.turn || state.turn === undefined) {
    state.gateWarnedTurn = state.turn;
    state.gateWarning = result.reason;
  }
  saveSupervisorState(state);
  return {};
}

/** The queued claim warning for this session, cleared once taken. */
export function takeGateWarning(sessionId: string): string | undefined {
  const state = readSupervisorState(sessionId);
  const warning = state.gateWarning;
  if (warning === undefined) return undefined;
  state.gateWarning = undefined;
  saveSupervisorState(state);
  return warning;
}

/**
 * PreToolUse project-rule gate (vuldin-1146): apply the project's path rules
 * before file edits and git commit/push. Block-mode violations deny the call;
 * warn-mode violations queue a warning for the call's PostToolUse. Command and
 * pull-request rules stay at the integration gate.
 */
export async function hookRuleGate(
  sessionId: string,
  cwd: string | undefined,
  collection: string,
  toolName: string,
  toolInput?: unknown,
): Promise<{ deny?: string }> {
  if (!isWorkToolCall(toolName, toolInput)) return {};
  const state = readSupervisorState(sessionId);
  state.cwd = cwd ?? state.cwd;
  state.collection = collection;
  const taskId = state.gateHolding ?? state.primaryTaskId;
  const result = await rulesBeforeWork({
    collection,
    sessionId,
    toolName,
    args: toolInput,
    ...(state.cwd ? { cwd: state.cwd } : {}),
    ...(taskId ? { taskId } : {}),
  });
  if (result.action === 'allow') {
    saveSupervisorState(state);
    return {};
  }
  if (result.action === 'deny') {
    saveSupervisorState(state);
    return { deny: result.reason };
  }
  state.gateWarning = state.gateWarning ? `${state.gateWarning}\n${result.reason}` : result.reason;
  saveSupervisorState(state);
  return {};
}

/** PreToolUse public-release gate: ordered release steps, human completion, and checks. */
export async function hookReleaseGate(
  sessionId: string,
  cwd: string | undefined,
  collection: string,
  toolName: string,
  toolInput?: unknown,
): Promise<{ deny?: string }> {
  if (!isWorkToolCall(toolName, toolInput)) return {};
  const result = await releaseActionBeforeWork({
    collection,
    sessionId,
    toolName,
    args: toolInput,
    ...(cwd ? { cwd } : {}),
  });
  return result.action === 'deny' ? { deny: result.reason } : {};
}
async function findFlowParent(state: SupervisorState, collection: string): Promise<TaskResult | null> {
  const acceptable = (t: TaskResult | null): t is TaskResult =>
    !!t && t.collection === collection && !isTaskClosed(t.metadata) && isWorkstreamFlowParent(t.metadata);
  if (!state.primaryTaskId) return null;
  const primary = await getTask(state.primaryTaskId).catch(() => null);
  if (acceptable(primary)) return primary;
  for (const parent of await workstreamParentsOfTask(state.primaryTaskId).catch(() => [])) {
    if (acceptable(parent)) return parent;
  }
  return null;
}

/** The extractor's session context for the Stop hook. */
export async function supervisorWorkContext(
  sessionId: string,
  collection: string,
  turn?: number,
): Promise<ExtractorWorkContext | undefined> {
  const state = readSupervisorState(sessionId);
  if (!state.primaryTaskId && !state.todos.length && !state.workSignalSeen && !state.bookkeepingOnlyTools) return undefined;
  const all = await listTasks({ collection, includeComplete: true, includeUpcoming: true }).catch(() => []);
  const open = all.filter(t => !isTaskClosed(t.metadata));
  const relevant = new Map<string, (typeof open)[number]>();
  for (const t of open) if (t.metadata.created_by_session === sessionId) relevant.set(t.id, t);
  if (state.primaryTaskId) {
    const primary = all.find(t => t.id === state.primaryTaskId);
    if (primary) relevant.set(primary.id, primary);
  }
  const recentlyClosed = all
    .filter(t => isTaskClosed(t.metadata)
      && (t.metadata.created_by_session === sessionId || t.metadata.closed_by_session === sessionId))
    .sort((a, b) => Number(b.metadata.closed_at ?? b.metadata.completed_at ?? b.metadata.updated_at ?? 0)
      - Number(a.metadata.closed_at ?? a.metadata.completed_at ?? a.metadata.updated_at ?? 0))
    .slice(0, 25);
  for (const t of recentlyClosed) if (!relevant.has(t.id)) relevant.set(t.id, t);
  const tasks = [...relevant.values()].slice(0, 40);
  const ctx: ExtractorWorkContext = {};
  if (state.todos.length) ctx.todos = state.todos;
  if (state.tools.length) {
    // The prompt gets a bounded detail tail; bookkeepingOnly covers the whole
    // turn so earlier real work still prevents suppression.
    ctx.tools = state.tools.slice(-40);
    ctx.bookkeepingOnly = state.bookkeepingOnlyTools === true;
  }
  const flowParent = await findFlowParent(state, collection).catch(() => null);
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
  const fresh = contextTurn !== undefined ? new Set(state.createdByTurn[String(contextTurn)] ?? []) : undefined;
  if (tasks.length) {
    ctx.tasks = tasks.map(t => ({
      id: t.id,
      title: t.title,
      status: String(t.metadata.status ?? 'pending'),
      ...(t.id === state.primaryTaskId ? { primary: true } : {}),
      ...(isTaskClosed(t.metadata) ? { closed: true } : {}),
      ...(fresh?.has(t.id) ? { createdThisTurn: true } : {}),
    }));
  }
  return Object.keys(ctx).length ? ctx : undefined;
}

/** Clear the primary after the turn's capture closed it. */
export function noteClosedWork(sessionId: string, closedIds: string[]): void {
  if (!closedIds.length) return;
  const state = readSupervisorState(sessionId);
  if (state.primaryTaskId && closedIds.includes(state.primaryTaskId)) {
    state.primaryTaskId = undefined;
    state.primarySource = undefined;
    saveSupervisorState(state);
  }
}

/**
 * SessionEnd: return unfinished work this session owns or claimed to pending,
 * releasing the claims, then drop the supervisor state. Returns the written
 * collection/ids so the hook can push them immediately when sync is on.
 */
export async function releaseSessionWork(sessionId: string, folder?: string): Promise<{ written: Array<{ collection: string; id: string }> }> {
  const written: Array<{ collection: string; id: string }> = [];
  if (!hasSupervisorState(sessionId)) return { written };
  const state = readSupervisorState(sessionId);
  let collection = state.collection;
  if (!collection) {
    const where = folder ?? state.cwd;
    if (where) collection = await detectCollection(where).then(d => d.collection).catch(() => undefined);
  }
  const collections = collection
    ? [collection]
    : (await listCollections().catch(() => [])).map(c => c.name);
  for (const col of collections) {
    const open = await listTasks({ collection: col, includeComplete: false, includeUpcoming: true }).catch(() => []);
    for (const task of open) {
      const claimedByUs = task.metadata.claim?.session === sessionId || task.metadata.claim_unshared === sessionId;
      const ours = task.metadata.created_by_session === sessionId || task.id === state.primaryTaskId || claimedByUs;
      if (!ours || task.metadata.status !== 'in_progress') continue;
      const holder = task.metadata.claim?.session ?? task.metadata.claim_unshared;
      if (holder && holder !== sessionId) continue;
      const note = `${task.metadata.notes ? `${task.metadata.notes}\n\n` : ''}Session ${sessionId.slice(0, 8)} ended; the task supervisor released the claim and returned this task to pending.`;
      try {
        await updateTask(task.id, { status: 'pending', notes: note }, { session: sessionId, actor: 'supervisor' });
        written.push({ collection: col, id: task.id });
      } catch (e) {
        log(`could not return ${task.id} to pending: ${e}`);
      }
    }
  }
  clearSupervisorState(sessionId);
  return { written };
}
