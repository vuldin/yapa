/**
 * DSH prompt-time flow router. Before each model step it inspects the direct
 * human prompt and lets the system (classification through the auxiliary LLM)
 * choose a standard flow:
 *
 * - answer: no task is created;
 * - change: one durable task is created for the bounded request;
 * - workstream: a durable program parent with required documentation, tests
 *   and verification children is created.
 *
 * The flow key is tied to the prompt message id, so repeated pre-step calls
 * for the same prompt reuse the durable flow instead of creating duplicates,
 * and a process restart still finds the same task.
 *
 * @module yapa/flow-router
 */
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-agent';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { SessionEvent, UserMessage } from '@deepseek-ai/dsh-session';
import type {} from '@deepseek-ai/dsh-tools';
import {
  briefQuestionsFor, classifyFlowRequest, ensureChangeFlow, ensureWorkstreamFlow,
  extractFlowBriefAnswers, FLOW_BRIEF_FIELDS, describeParentCoverage, getTask, getWorkstreamFlow, isTaskClosed, isTaskDone, parentCoverage,
  isDirectTextRequest, isWorkflowInstruction, isWorkstreamFlowParent, listCollections, listTasks, routeTaskWorkspace, taskIdsInText, updateWorkstreamBrief, workstreamParentsOfTask,
  ensureProjectSpec,
} from '@yapa/core';
import type { FlowBrief, FlowBriefField } from '@yapa/core';
import type { ResolvedConfig } from './config.js';
import { detectCollection, ensureSessionScope } from './scope.js';
import { completeFlowGoal, ensureFlowGoal, selectFlowParent } from './flow-goal.js';
import { flowOpenWork } from './flow-obligations.js';
import { clearSessionParent, sessionParent, setSessionParent } from './parent-scope.js';

const log = (msg: string): void => { process.stderr.write(`[yapa] Flow router: ${msg}\n`); };
const CONTINUATION_CUE = /\b(?:continue|resume|work\s+on|pick\s+up|take\s+over|claim|proceed\s+with|finish|complete|handle|tackle|start)\b|\blet(?:'s|\s+us)\s+(?:do|work\s+on|continue|resume|start)\b/i;

/** Whether a prompt is essentially just a continuation of the named task(s), not a new request. */
function isTaskSelection(text: string, ids: string[]): boolean {
  if (!ids.length) return false;
  let rest = text;
  for (const id of ids) rest = rest.split(id).join(' ');
  rest = rest.replace(new RegExp(CONTINUATION_CUE.source, 'gi'), ' ');
  rest = rest.replace(/\b(?:please|the|a|an|task|tasks|flow|flows|parent|yapa|with|on|for|and|its|children|child|subtask|subtasks|step|steps|next|again|now|to|do|it|all|of|this|that|workflow|work)\b/gi, ' ');
  rest = rest.replace(/[^a-z0-9]+/gi, ' ').trim();
  return rest.split(/\s+/).filter(Boolean).length <= 2;
}

export interface ActiveFlow {
  kind: 'change' | 'workstream';
  id: string;
  title: string;
  /** Workspace collection the flow's task lives in (routed from the request, not just the session cwd). */
  collection?: string;
}

export interface FlowStateViewer {
  flowForSession(sessionId: string): ActiveFlow | undefined;
  takeNotice?(sessionId: string): string | undefined;
  /**
   * Make an existing YAPA parent this session's selected scope, activating it
   * and arming its goal when it still has non-human work. Returns whether the
   * parent is active for the session.
   */
  activateParent?(sessionId: string, parentId: string): Promise<boolean>;
}

function messageText(message: UserMessage): string {
  return message.content
    .filter((b): b is { type: 'text'; text: string } => (b as { type?: string }).type === 'text')
    .map(b => b.text)
    .join('\n');
}

function activeGoalObjective(ctx: Context, agent: Agent): string | undefined {
  const context = ctx as unknown as {
    get?: (name: string) => any;
    reflect?: { get?: (name: string) => any };
  };
  try {
    const goals = context.get?.('goals') ?? context.reflect?.get?.('goals');
    const goal = goals?.get?.(agent);
    return goal && goal.phase === 'active' && typeof goal.objective === 'string' && goal.objective.trim()
      ? goal.objective.trim()
      : undefined;
  } catch {
    log('could not read the active goal; routing without goal context');
    return undefined;
  }
}

function parseJsonValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const text = value.trim();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try { return JSON.parse(text.slice(start, end + 1)); } catch { return undefined; }
    }
    return undefined;
  }
}

function textFromBlocks(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
    .map((b: any) => b.text)
    .join('\n');
}

/** Normalize a seconds-or-milliseconds epoch value to milliseconds (metadata uses seconds; DSH event time is ms). */
function normalizeEpochMs(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return n < 1e12 ? n * 1000 : n;
}

function normalizeQuestionText(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function normalizeQuestionId(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

const BRIEF_QUESTION_TEXT = new Map<string, string>(
  briefQuestionsFor(FLOW_BRIEF_FIELDS).map(q => [q.field, normalizeQuestionText(q.question)]),
);

interface CardQuestion {
  id: string;
  question?: string;
  header?: string;
}

interface QuestionCardAnswerItem {
  id: string;
  selected: string[];
  custom?: string;
}

interface QuestionCardExchange {
  callId?: string;
  questions: Map<string, CardQuestion>;
  answers: QuestionCardAnswerItem[];
  time?: number;
}

function parseCardQuestions(raw: unknown): Map<string, CardQuestion> {
  const map = new Map<string, CardQuestion>();
  if (!Array.isArray(raw)) return map;
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const q = item as Record<string, unknown>;
    if (typeof q.id !== 'string' || !q.id.trim()) continue;
    const id = q.id.trim();
    map.set(id, {
      id,
      ...(typeof q.question === 'string' ? { question: q.question } : {}),
      ...(typeof q.header === 'string' ? { header: q.header } : {}),
    });
  }
  return map;
}

function parseCardAnswers(raw: unknown): QuestionCardAnswerItem[] {
  if (!Array.isArray(raw)) return [];
  const out: QuestionCardAnswerItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const a = item as Record<string, unknown>;
    if (typeof a.id !== 'string' || !a.id.trim()) continue;
    const selected = Array.isArray(a.selected)
      ? a.selected.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      : [];
    const custom = typeof a.custom === 'string' && a.custom.trim() ? a.custom.trim() : undefined;
    // Keep skipped questions (empty selection and no custom answer): the flow
    // router treats a skip as an explicit "no additional input" answer and
    // applies a safe default so a card cannot dead-end the session.
    out.push({ id: a.id.trim(), selected, ...(custom ? { custom } : {}) });
  }
  return out;
}

function isAnsweredQuestionReplySource(source: unknown): source is { kind: 'user-question-reply'; callId?: string; outcome: 'answered' } {
  const s = source as { kind?: unknown; outcome?: unknown } | undefined;
  return s?.kind === 'user-question-reply' && s?.outcome === 'answered';
}

/** Build a question-card exchange from ask_user_question call arguments and a result/answer payload. */
function questionCardFromTool(args: unknown, value: unknown, opts: { callId?: string; time?: number } = {}): QuestionCardExchange | undefined {
  const parsedArgs = parseJsonValue(args) as { questions?: unknown } | undefined;
  const payload = parseJsonValue(value) as { answers?: unknown } | undefined;
  const answers = parseCardAnswers(payload?.answers);
  if (!answers.length) return undefined;
  return {
    ...(opts.callId ? { callId: opts.callId } : {}),
    questions: parseCardQuestions(parsedArgs?.questions),
    answers,
    ...(opts.time !== undefined ? { time: opts.time } : {}),
  };
}

/** Build a question-card exchange from a timed-mode user-question-reply message (source + JSON content). */
function questionCardFromReply(
  source: unknown,
  content: unknown,
  time?: number,
  fallbackQuestions?: Map<string, CardQuestion>,
): QuestionCardExchange | undefined {
  const src = source as { callId?: unknown } | undefined;
  const payload = parseJsonValue(textFromBlocks(content)) as Record<string, unknown> | undefined;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  if (payload.kind !== undefined && payload.kind !== 'answer_to_pending_question') return undefined;
  if (payload.tool !== undefined && payload.tool !== 'ask_user_question') return undefined;
  const sourceCallId = typeof src?.callId === 'string' ? src.callId : undefined;
  const payloadCallId = typeof payload.callId === 'string' ? payload.callId : undefined;
  if (sourceCallId && payloadCallId && sourceCallId !== payloadCallId) return undefined;
  const callId = sourceCallId ?? payloadCallId;
  if (!callId) return undefined;
  const answers = parseCardAnswers(payload.answers);
  if (!answers.length) return undefined;
  const questions = parseCardQuestions(payload.questions);
  if (!questions.size && fallbackQuestions) {
    for (const [id, q] of fallbackQuestions) questions.set(id, q);
  }
  return {
    callId,
    questions,
    answers,
    ...(time !== undefined ? { time } : {}),
  };
}

function questionMatchesField(question: CardQuestion, field: FlowBriefField): boolean {
  const id = normalizeQuestionId(question.id);
  if (id === field || id === `brief_${field}`) return true;
  if (!question.question) return false;
  const canonical = BRIEF_QUESTION_TEXT.get(field);
  // Live questions prefix the canonical question with the parent-task purpose
  // and known plan details, so recognize the canonical question inside it.
  return !!canonical && normalizeQuestionText(question.question).includes(canonical);
}

/** Keep only answers to questions that match the currently missing brief fields. */
function matchedQuestionCard(
  exchange: QuestionCardExchange,
  missing: readonly FlowBriefField[],
): { prompt: string; missing: FlowBriefField[]; skipped: FlowBriefField[] } | undefined {
  const matched = new Set<FlowBriefField>();
  const answered = new Set<FlowBriefField>();
  const lines = ['The user answered a DSH question card (ask_user_question):'];
  for (const answer of exchange.answers) {
    // Fall back to the answer id when a timed reply omitted its questions; a
    // field-name id can still bind the card to the missing brief field.
    const question = exchange.questions.get(answer.id) ?? { id: answer.id };
    const fields = missing.filter(field => questionMatchesField(question, field));
    if (!fields.length) continue;
    for (const field of fields) matched.add(field);
    if (answer.selected.length || answer.custom) for (const field of fields) answered.add(field);
    const header = question.header && question.header.trim() ? ` (${question.header.trim()})` : '';
    lines.push(`- Question id: ${answer.id}${header}`);
    if (question.question && question.question.trim()) lines.push(`  Question: ${question.question.trim()}`);
    lines.push(`  Brief field(s): ${fields.join(', ')}`);
    if (answer.selected.length) lines.push(`  Selected option(s): ${answer.selected.join('; ')}`);
    if (answer.custom) lines.push(`  Custom answer: ${answer.custom}`);
  }
  if (!matched.size) return undefined;
  const matchedMissing = missing.filter(field => matched.has(field));
  return {
    prompt: lines.join('\n'),
    missing: matchedMissing,
    skipped: matchedMissing.filter(field => !answered.has(field)),
  };
}

/** Explicit safe defaults for a brief field the user skipped on the question card. */
const SKIPPED_BRIEF_DEFAULTS: Record<FlowBriefField, string> = {
  outcome: 'Not specified (question skipped): use the originally requested outcome.',
  acceptance: 'Not specified (question skipped): verify the requested outcome with recorded evidence.',
  non_goals: 'Not specified (question skipped): keep to the request and do not widen scope.',
  constraints: 'Not specified (question skipped): follow existing project conventions and rules.',
  access: 'Not specified (question skipped): use the existing local workspace and tools.',
  human_actions: 'Not specified (question skipped): stop for actions the project policy reserves to a person.',
};

/** Recover ask_user_question cards (tool results and timed-mode replies) from the session event log. */
function questionCardExchanges(events: readonly SessionEvent[]): QuestionCardExchange[] {
  const calls = new Map<string, unknown>();
  const out: QuestionCardExchange[] = [];
  for (const event of events) {
    if (event.type === 'tool/call') {
      const data = event.data as { callId?: unknown; name?: unknown; arguments?: unknown };
      if (data.name === 'ask_user_question' && typeof data.callId === 'string') calls.set(data.callId, data.arguments);
      continue;
    }
    if (event.type === 'tool/result') {
      // DSH SessionEventMap['tool/result']: { message: ToolResultMessage } with message.toolCallId/content/isError.
      const data = event.data as any;
      const message = data?.message ?? {};
      if (message.isError === true) continue;
      const callId = typeof message.toolCallId === 'string'
        ? message.toolCallId
        : typeof message.source?.callId === 'string' ? message.source.callId : undefined;
      if (!callId || !calls.has(callId)) continue;
      const exchange = questionCardFromTool(calls.get(callId), textFromBlocks(message.content), {
        callId,
        ...(typeof event.time === 'number' ? { time: event.time } : {}),
      });
      if (exchange) out.push(exchange);
      continue;
    }
    if (event.type === 'user/message') {
      const data = event.data as any;
      if (!isAnsweredQuestionReplySource(data?.source)) continue;
      const sourceCallId = typeof data.source?.callId === 'string' ? data.source.callId : undefined;
      const callArgs = sourceCallId ? calls.get(sourceCallId) : undefined;
      const parsedArgs = parseJsonValue(callArgs) as { questions?: unknown } | undefined;
      const exchange = questionCardFromReply(
        data.source,
        data.content,
        typeof event.time === 'number' ? event.time : undefined,
        parseCardQuestions(parsedArgs?.questions),
      );
      if (exchange) out.push(exchange);
    }
  }
  return out;
}

function clipTitle(s: string, max = 140): string {
  const clean = s.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export class FlowRouter implements FlowStateViewer {
  private active = new Map<string, ActiveFlow>();
  /** Message ids already examined per session (direct prompts and timed question replies). */
  private routed = new Map<string, Set<string>>();
  private notices = new Map<string, string>();
  /** Sessions whose durable active flow has already been checked (negative cache). */
  private hydrated = new Set<string>();
  /** Flow id already claimed/goal-checked for each session in this process. */
  private activated = new Map<string, string>();
  /** ask_user_question call ids already examined for a session's clarify flow. */
  private consumed = new Map<string, Set<string>>();
  /** In-flight tools/result handling per session, awaited before the next pre-step. */
  private pending = new Map<string, Promise<void>>();
  /** Clarify flow id whose session history has already been scanned for question-card answers. */
  private scanned = new Map<string, string>();

  constructor(private ctx: Context, private getResolved: () => ResolvedConfig) {}

  register(): void {
    this.ctx.on('session/disposed', session => {
      this.active.delete(session.id);
      this.routed.delete(session.id);
      this.notices.delete(session.id);
      this.hydrated.delete(session.id);
      this.activated.delete(session.id);
      this.consumed.delete(session.id);
      this.scanned.delete(session.id);
    });
    this.ctx.on('tools/result', (exec, result) => {
      try {
        if (!this.getResolved().tasksEnabled) return;
        if (exec.name !== 'ask_user_question' || result.isError === true) return;
        const agent = exec.agent as Agent | undefined;
        if (!agent?.id) return;
        const outcome = result as { value?: unknown; content?: unknown };
        const value = outcome.value !== undefined ? outcome.value : textFromBlocks(outcome.content);
        const callId = typeof exec.callId === 'string' ? exec.callId : undefined;
        const exchange = questionCardFromTool(exec.arguments, value, { ...(callId ? { callId } : {}) });
        if (!exchange) return;
        this.track(agent.id, this.consumeQuestionCardExchange(agent, exchange).then(() => undefined));
      } catch (e) {
        log(`question-card result listener failed (non-fatal): ${e}`);
      }
    });
    this.ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
      if (!this.getResolved().tasksEnabled) return next();
      try {
        await this.waitForPending(agent.id);
      } catch (e) {
        log(`pending question-card handling failed (non-fatal): ${e}`);
      }
      try {
        await this.hydrate(agent);
        await this.clearClosedActiveFlow(agent);
        await this.adoptSelectedParent(agent);
      } catch (e) {
        log(`could not restore the session's active flow (non-fatal): ${e}`);
      }
      try {
        await this.route(agent, messages);
      } catch (e) {
        // Fail open: classification or a task write must never block the step.
        log(`could not route the prompt flow (non-fatal): ${e}`);
        const cause = String(e instanceof Error ? e.message : e).replace(/\s+/g, ' ').trim().slice(0, 300);
        this.notices.set(agent.id, `Flow classification/task creation failed for this prompt; continuing without a flow. Cause: ${cause || 'unknown'}. \`yapa_capture_status\` shows whether other auxiliary-model work (capture, spec checks, maintenance) is failing too.`);
      }
      return next();
    });
  }

  flowForSession(sessionId: string): ActiveFlow | undefined {
    return this.active.get(sessionId);
  }

  /**
   * Select a YAPA workstream parent created or named outside prompt routing
   * (for example a parent the agent filed while planning). Selecting it is a
   * session scope, not a claim; the goal is armed only while it has non-human
   * children to work.
   */
  async activateParent(sessionId: string, parentId: string): Promise<boolean> {
    let agent: Agent | undefined;
    try {
      const context = this.ctx as unknown as {
        get?: (name: string) => any;
        agents?: { get?: (id: string) => Agent | undefined };
        reflect?: { get?: (name: string) => any };
      };
      const agents = context.get?.('agents') ?? context.agents ?? context.reflect?.get?.('agents');
      agent = agents?.get?.(sessionId);
    } catch {
      agent = undefined;
    }
    if (!agent) return false;
    const task = await getTask(parentId).catch(() => null);
    if (!task || isTaskClosed(task.metadata) || task.metadata.status === 'proposed'
        || !isWorkstreamFlowParent(task.metadata)) return false;
    const flow: ActiveFlow = {
      kind: 'workstream', id: task.id, title: task.title, collection: task.collection,
    };
    this.active.set(sessionId, flow);
    await this.activateFlow(agent, flow, { resumePaused: true });
    return this.active.get(sessionId)?.id === task.id;
  }

  takeNotice(sessionId: string): string | undefined {
    const notice = this.notices.get(sessionId);
    if (notice !== undefined) this.notices.delete(sessionId);
    return notice;
  }

  /** Wait for queued question-card result handling (used by tests and pre-step). */
  whenIdle(): Promise<void> {
    return Promise.allSettled([...this.pending.values()]).then(() => undefined);
  }

  private track(sessionId: string, work: Promise<void>): void {
    const previous = this.pending.get(sessionId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => work)
      .catch(e => log(`question-card answer handling failed (non-fatal): ${e}`))
      .finally(() => { if (this.pending.get(sessionId) === next) this.pending.delete(sessionId); });
    this.pending.set(sessionId, next);
  }

  private async waitForPending(sessionId: string): Promise<void> {
    let pending = this.pending.get(sessionId);
    while (pending) {
      await pending;
      const current = this.pending.get(sessionId);
      if (current === pending) break;
      pending = current;
    }
  }

  private isExamined(sessionId: string, messageId: string): boolean {
    return this.routed.get(sessionId)?.has(messageId) ?? false;
  }

  private markExamined(sessionId: string, messageId: string): void {
    let ids = this.routed.get(sessionId);
    if (!ids) {
      ids = new Set();
      this.routed.set(sessionId, ids);
    }
    ids.add(messageId);
  }

  private markConsumed(sessionId: string, callId: string): void {
    let ids = this.consumed.get(sessionId);
    if (!ids) {
      ids = new Set();
      this.consumed.set(sessionId, ids);
    }
    ids.add(callId);
  }

  /** Apply extracted answers only to the allowed (still-missing) brief fields. */
  private async applyBriefAnswers(
    agent: Agent,
    active: ActiveFlow,
    answers: Partial<FlowBrief>,
    fields: readonly FlowBriefField[],
  ): Promise<boolean> {
    const filtered: Partial<FlowBrief> = {};
    for (const field of fields) {
      const value = answers?.[field];
      if (typeof value === 'string' && value.trim()) filtered[field] = value.trim();
    }
    if (!Object.keys(filtered).length) return false;
    await updateWorkstreamBrief(active.id, filtered);
    await this.activateFlow(agent, active);
    return true;
  }

  /** Consume a live question-card exchange (tools/result or timed reply) for the active clarify flow. */
  private async consumeQuestionCardExchange(agent: Agent, exchange: QuestionCardExchange): Promise<boolean> {
    const collection = await this.collectionFor(agent);
    let active = this.active.get(agent.id);
    if (!active) {
      active = await this.activeFlowFromStore(collection, agent.id).catch(() => undefined);
      if (active) this.active.set(agent.id, active);
    }
    if (active?.kind !== 'workstream') return false;
    if (exchange.callId && this.consumed.get(agent.id)?.has(exchange.callId)) return false;
    let view;
    try {
      view = await getWorkstreamFlow(active.id);
    } catch {
      // Let the next pre-step's history scan recover this answer instead.
      this.scanned.delete(agent.id);
      return false;
    }
    if (!view) {
      this.scanned.delete(agent.id);
      return false;
    }
    if (view.phase !== 'clarify' || !view.missing_brief.length) return false;
    const matched = matchedQuestionCard(exchange, view.missing_brief);
    if (!matched) {
      if (exchange.callId) this.markConsumed(agent.id, exchange.callId);
      return false;
    }
    const skipped = new Set(matched.skipped);
    const answeredFields = matched.missing.filter(field => !skipped.has(field));
    const answers: Partial<FlowBrief> = {};
    if (answeredFields.length) {
      try {
        Object.assign(answers, await extractFlowBriefAnswers({
          prompt: matched.prompt,
          brief: view.brief,
          missing: answeredFields,
          collection: view.collection,
        }));
      } catch (e) {
        log(`could not extract live question-card answers (non-fatal): ${e}`);
        this.scanned.delete(agent.id);
        return false;
      }
    }
    for (const field of matched.skipped) answers[field] = SKIPPED_BRIEF_DEFAULTS[field];
    let applied = false;
    try {
      applied = await this.applyBriefAnswers(agent, active, answers, matched.missing);
    } catch (e) {
      log(`could not apply live question-card answers (non-fatal): ${e}`);
      this.scanned.delete(agent.id);
      return false;
    }
    if (exchange.callId) this.markConsumed(agent.id, exchange.callId);
    return applied;
  }

  /**
   * Recover unconsumed question-card answers already present in the session log
   * (for example a result recorded before a restart or before this listener
   * existed) so the user never has to answer twice. Only cards whose questions
   * match the currently missing brief fields are applied; unrelated cards are
   * skipped and older candidates are still tried.
   */
  private async recoverQuestionCardAnswer(agent: Agent, active: ActiveFlow): Promise<{ applied: boolean; leftClarify: boolean; transient: boolean }> {
    const session = (agent as unknown as { session?: { readEvents?: () => Promise<readonly SessionEvent[]> } }).session;
    if (!session || typeof session.readEvents !== 'function') return { applied: false, leftClarify: false, transient: false };
    let events: readonly SessionEvent[];
    try {
      events = await session.readEvents();
    } catch {
      return { applied: false, leftClarify: false, transient: true };
    }
    if (!events.length) return { applied: false, leftClarify: false, transient: false };
    const parent = await getTask(active.id).catch(() => null);
    const sinceMs = normalizeEpochMs(parent?.metadata.created_at);
    const candidates = questionCardExchanges(events)
      .map(exchange => ({ exchange, timeMs: normalizeEpochMs(exchange.time) }))
      .filter(({ timeMs }) => sinceMs === undefined || timeMs === undefined || timeMs >= sinceMs)
      .sort((a, b) => (b.timeMs ?? 0) - (a.timeMs ?? 0));
    let applied = false;
    let transient = false;
    for (const { exchange } of candidates) {
      if (exchange.callId && this.consumed.get(agent.id)?.has(exchange.callId)) continue;
      let current;
      try {
        current = await getWorkstreamFlow(active.id);
      } catch {
        transient = true;
        continue;
      }
      if (!current) {
        transient = true;
        continue;
      }
      if (current.phase !== 'clarify' || !current.missing_brief.length) {
        return { applied, leftClarify: true, transient };
      }
      const matched = matchedQuestionCard(exchange, current.missing_brief);
      if (!matched) {
        if (exchange.callId) this.markConsumed(agent.id, exchange.callId);
        continue;
      }
      const skipped = new Set(matched.skipped);
      const answeredFields = matched.missing.filter(field => !skipped.has(field));
      const answers: Partial<FlowBrief> = {};
      if (answeredFields.length) {
        try {
          Object.assign(answers, await extractFlowBriefAnswers({
            prompt: matched.prompt,
            brief: current.brief,
            missing: answeredFields,
            collection: current.collection,
          }));
        } catch (e) {
          log(`could not extract historical question-card answers (non-fatal): ${e}`);
          transient = true;
          continue;
        }
      }
      for (const field of matched.skipped) answers[field] = SKIPPED_BRIEF_DEFAULTS[field];
      let didApply = false;
      try {
        didApply = await this.applyBriefAnswers(agent, active, answers, matched.missing);
      } catch (e) {
        log(`could not apply historical question-card answers (non-fatal): ${e}`);
        transient = true;
        continue;
      }
      if (exchange.callId) this.markConsumed(agent.id, exchange.callId);
      if (didApply) applied = true;
      // Keep scanning: another historical card may cover the remaining fields.
    }
    return { applied, leftClarify: false, transient };
  }

  /** Restore the session's durable active flow after a process/session restart. */
  private async activeFlowFromStore(collection: string, sessionId: string): Promise<ActiveFlow | undefined> {
    const prefix = `dsh:${sessionId}:`;
    const findIn = async (name: string) => {
      const open = await listTasks({ collection: name, includeComplete: false, includeUpcoming: true }).catch(() => []);
      return open
        .filter(t => typeof t.metadata.flow_key === 'string' && t.metadata.flow_key.startsWith(prefix))
        .filter(t => (isWorkstreamFlowParent(t.metadata))
          || t.metadata.flow_kind === 'change')
        .sort((a, b) => Number(b.metadata.created_at ?? 0) - Number(a.metadata.created_at ?? 0))[0];
    };
    let task = await findIn(collection);
    if (!task) {
      // A flow may have been routed to another workspace; find it there too.
      for (const other of await listCollections().catch(() => [])) {
        if (other.name === collection) continue;
        task = await findIn(other.name);
        if (task) break;
      }
    }
    if (!task) return undefined;
    return isWorkstreamFlowParent(task.metadata)
      ? { kind: 'workstream', id: task.id, title: task.title, collection: task.collection }
      : { kind: 'change', id: task.id, title: task.title, collection: task.collection };
  }

  private async collectionFor(agent: Agent): Promise<string> {
    const folder = agent.session.header.cwd;
    await ensureSessionScope(folder).catch(e => log(`could not ensure session scope: ${e}`));
    return (await detectCollection(folder)).collection;
  }

  /** Reconstruct the active flow on every step, including goal rounds and after restart. */
  private async hydrate(agent: Agent): Promise<void> {
    if (this.active.has(agent.id) || this.hydrated.has(agent.id)) return;
    const collection = await this.collectionFor(agent);
    const active = await this.activeFlowFromStore(collection, agent.id).catch(() => undefined);
    this.hydrated.add(agent.id);
    if (active) this.active.set(agent.id, active);
    if (active?.kind === 'workstream') setSessionParent(agent.id, active.id, active.collection ?? collection);
  }

  /**
   * A parent selected outside a prompt (the Session panel's task card) becomes
   * the session's active flow, with its goal armed, on the next step: the
   * agent does not have to select it again (vuldin-872).
   */
  private async adoptSelectedParent(agent: Agent): Promise<void> {
    const selected = sessionParent(agent.id);
    if (!selected || this.active.get(agent.id)?.id === selected) return;
    const task = await getTask(selected).catch(() => null);
    if (!task || isTaskClosed(task.metadata) || !isWorkstreamFlowParent(task.metadata)) return;
    await this.activateFlow(agent, { kind: 'workstream', id: task.id, title: task.title, collection: task.collection }, { resumePaused: true });
  }

  /** Drop a completed/missing active flow from memory before the injector or enforcer sees it. */
  private async clearClosedActiveFlow(agent: Agent): Promise<void> {
    const active = this.active.get(agent.id);
    if (!active) return;
    let parent;
    try {
      parent = await getTask(active.id);
    } catch {
      // Unknown is not closed: a transient store error must not drop an
      // open flow and disarm its plan/enforcement gates.
      return;
    }
    if (parent && !isTaskClosed(parent.metadata)) return;
    // The parent completed (possibly by another session closing its last
    // child): every goal linked to it ends with it.
    if (parent && active.kind === 'workstream' && isTaskDone(parent.metadata) && completeFlowGoal(this.ctx, agent, active.id)) {
      this.notices.set(agent.id, `Parent ${active.id} is complete: every child task is closed. Its goal for this session was completed.`);
    }
    clearSessionParent(agent.id, active.id);
    this.active.delete(agent.id);
    this.activated.delete(agent.id);
  }

  private async route(agent: Agent, messages: readonly UserMessage[]): Promise<void> {
    const sessionId = agent.id;
    const human = messages.filter(m => (m.source as { kind?: string }).kind === 'user');
    const message = human.at(-1);
    const replies = messages.filter(m => isAnsweredQuestionReplySource(m.source));
    const unseenReplies = replies.filter(m => !!m.id && !this.isExamined(sessionId, m.id));
    const directUnseen = !!message?.id && !this.isExamined(sessionId, message.id);
    if (!directUnseen && unseenReplies.length === 0 && (message?.id || replies.length > 0)) return;
    // Mark every examined message id (including empty text and question
    // replies) first so repeated steps never re-extract or re-scan the log.
    if (message?.id) this.markExamined(sessionId, message.id);
    for (const reply of replies) if (reply.id) this.markExamined(sessionId, reply.id);
    const text = message ? messageText(message).trim() : '';
    const activeGoal = activeGoalObjective(this.ctx, agent);
    const workflowRule = !!activeGoal && isWorkflowInstruction(text);
    // A session rule without task ids cannot be a flow selection or a brief
    // answer: leave the active flow untouched and do not classify it as work.
    if (workflowRule && !taskIdsInText(text).length) return;

    // Timed-mode ask_user_question answers arrive as user messages with
    // source.kind user-question-reply; consume them as card answers and never
    // classify them as new work.
    if (unseenReplies.length) {
      for (const reply of unseenReplies) {
        const exchange = questionCardFromReply(reply.source, reply.content);
        if (exchange) await this.consumeQuestionCardExchange(agent, exchange);
      }
      if (!directUnseen) return;
    }

    const collection = await this.collectionFor(agent);
    let active = this.active.get(sessionId);
    if (!active) {
      active = await this.activeFlowFromStore(collection, sessionId).catch(() => undefined);
      if (active) this.active.set(sessionId, active);
    }
    if (active?.kind === 'workstream') {
      const view = await getWorkstreamFlow(active.id).catch(() => null);
      if (view && view.phase === 'clarify') {
        if (directUnseen && message?.id && text) {
          const answers = await extractFlowBriefAnswers({
            prompt: text,
            brief: view.brief,
            missing: view.missing_brief,
            collection: active.collection ?? collection,
          });
          if (await this.applyBriefAnswers(agent, active, answers, view.missing_brief)) return;
        }
        // Scan the session history once per clarify flow for an already-given
        // question-card answer; live results are handled by the tools/result
        // listener (and timed replies above) without waiting for this scan.
        if (this.scanned.get(sessionId) !== active.id) {
          const recovery = await this.recoverQuestionCardAnswer(agent, active);
          if (!recovery.transient) this.scanned.set(sessionId, active.id);
          if (recovery.applied) return;
        }
        // No brief answers: fall through so an unrelated new request can still
        // be classified instead of being swallowed while clarification pends.
      }
    }
    if (!directUnseen || !message?.id || !text) return;
    // Explicitly selecting an existing parent/flow (a task id plus a
    // continuation cue) starts that flow rather than classifying new work.
    if (CONTINUATION_CUE.test(text)) {
      const ids = taskIdsInText(text);
      let selected: { id: string; title: string; collection: string } | undefined;
      if (isTaskSelection(text, ids)) for (const id of ids) {
        const candidate = await getTask(id).catch(() => null);
        if (candidate && !isTaskClosed(candidate.metadata) && isWorkstreamFlowParent(candidate.metadata)) {
          selected = { id: candidate.id, title: candidate.title, collection: candidate.collection };
          break;
        }
        for (const parent of await workstreamParentsOfTask(id).catch(() => [])) {
          if (!isTaskClosed(parent.metadata) && isWorkstreamFlowParent(parent.metadata)) {
            selected = { id: parent.id, title: parent.title, collection: parent.collection };
            break;
          }
        }
        if (selected) break;
      }
      if (selected) {
        await this.activateFlow(agent, {
          kind: 'workstream', id: selected.id, title: selected.title, collection: selected.collection,
        }, { resumePaused: true });
        return;
      }
    }
    if (active) {
      await this.activateFlow(agent, active);
      active = this.active.get(sessionId);
    }
    // Even a rule that mentions a task id is not new work unless it selected
    // an existing flow above: keep the active flow and do not create a task.
    if (workflowRule) return;
    // A direct text/instructions handoff request is an answer: the assistant
    // produces the requested text, not a task or workstream.
    if (isDirectTextRequest(text)) return;
    const route = await classifyFlowRequest({
      prompt: text,
      collection,
      ...(active ? { activeFlow: `${active.kind} ${active.id}: ${active.title}` } : {}),
      ...(activeGoal ? { activeGoal } : {}),
    });
    if (route.kind === 'answer') return;

    const key = `dsh:${sessionId}:${message.id}`;
    const title = route.title?.trim() || clipTitle(text.split('\n')[0] ?? '');
    if (!title) return;
    // Route the new task to the workspace the request names or references,
    // not merely the session's folder (YAPA-SCOPE-1, YAPA-DATA-1). Ambiguous
    // requests create nothing and leave the question to the person.
    const workspaceRoute = await routeTaskWorkspace({
      text,
      sessionFolder: agent.session.header.cwd,
      sessionCollection: collection,
    });
    if (workspaceRoute.ambiguous?.length) {
      this.notices.set(agent.id, `The request could belong to more than one workspace (${workspaceRoute.ambiguous.map(c => `\`${c}\``).join(', ')}). Ask the user which workspace it belongs to, then continue with a message that names it; no task was created.`);
      return;
    }
    if (workspaceRoute.unresolved?.length) {
      this.notices.set(agent.id, `The project named in the request (${workspaceRoute.unresolved.map(c => `\`${c}\``).join(', ')}) matches no known workspace. Ask the user which workspace it belongs to (or confirm the project name), then continue with a message that names it; no task was created.`);
      return;
    }
    const targetCollection = workspaceRoute.collection;
    if (targetCollection !== collection) await ensureProjectSpec(targetCollection).catch(() => undefined);
    if (route.kind === 'workstream') {
      // A workstream already active in this session is the canonical flow;
      // a continuation prompt must not spawn a second program parent.
      if (active?.kind === 'workstream') {
        await this.activateFlow(agent, active);
        return;
      }
      const flow = await ensureWorkstreamFlow({
        collection: targetCollection,
        title,
        key,
        request: text,
        priority: 'high',
        tags: ['auto'],
        value: route.value,
        acceptance: route.acceptance,
        non_goals: route.non_goals,
        size_hint: route.size_hint,
        brief: {
          outcome: route.value,
          acceptance: route.acceptance,
          non_goals: route.non_goals,
          constraints: route.constraints,
          access: route.access,
          human_actions: route.human_actions,
        },
        createdBySession: sessionId,
        createdByActor: 'flow-router',
      });
      await this.activateFlow(agent, {
        kind: 'workstream', id: flow.parentId, title: flow.title, collection: targetCollection,
      });
      return;
    }
    const change = await ensureChangeFlow({
      collection: targetCollection,
      title,
      key,
      request: text,
      tags: ['auto'],
      value: route.value?.trim() || text,
      acceptance: route.acceptance?.trim() || 'The requested change is implemented and verified, with relevant tests and docs passing.',
      size_hint: route.size_hint?.trim() || '<= 1 day',
      non_goals: route.non_goals,
      createdBySession: sessionId,
      createdByActor: 'flow-router',
    });
    this.active.set(sessionId, { kind: 'change', id: change.taskId, title: change.title, collection: change.collection });
  }

  /**
   * Make a flow the session's active flow and arm its stable pointer goal
   * once the brief is complete. The parent is the session's scope, never its
   * claim (YAPA-FLOW-1): other sessions may select the same parent, and each
   * claims the parent's children one at a time.
   */
  private async activateFlow(agent: Agent, flow: ActiveFlow, opts: { resumePaused?: boolean } = {}): Promise<void> {
    let parentTask;
    let parentKnown = true;
    try {
      parentTask = await getTask(flow.id);
    } catch {
      // Unknown is not missing: a transient store error must not drop the
      // flow and its activation state.
      parentKnown = false;
    }
    if (parentKnown && (!parentTask || isTaskClosed(parentTask.metadata))) {
      clearSessionParent(agent.id, flow.id);
      this.active.delete(agent.id);
      this.activated.delete(agent.id);
      return;
    }
    if (!flow.collection && parentTask?.collection) flow = { ...flow, collection: parentTask.collection };
    this.active.set(agent.id, flow);
    if (flow.kind !== 'workstream') {
      this.activated.delete(agent.id);
      return;
    }
    if (!opts.resumePaused && this.activated.get(agent.id) === flow.id) return;
    const selectable = await selectFlowParent(flow.id);
    if (!selectable) {
      this.notices.set(agent.id, `Flow parent ${flow.id} cannot be selected as this session's scope (it is closed, proposed or not a parent).`);
    }
    const view = await getWorkstreamFlow(flow.id).catch(() => null);
    if (!view || view.phase === 'clarify') {
      if (view) this.activated.delete(agent.id);
      return;
    }
    if (!selectable) return;
    setSessionParent(agent.id, flow.id, parentTask?.collection ?? view.collection);
    const openWork = await flowOpenWork(flow.id).catch(() => undefined);
    if (!openWork || openWork.unknown || openWork.phase === 'clarify') {
      if (openWork?.phase === 'clarify') this.activated.delete(agent.id);
      return;
    }
    if (openWork.nonHuman.length === 0) {
      this.activated.delete(agent.id);
      if (openWork.open.length > 0) {
        this.notices.set(agent.id, `Selected parent ${flow.id} as this session's scope; only human-gated children remain, so no goal was armed.`);
      }
      return;
    }
    const result = await ensureFlowGoal(this.ctx, agent, flow.id, flow.title, opts);
    if (result === 'conflict') {
      this.notices.set(agent.id, 'A different goal is active; this flow goal was not armed. Complete or pause the current goal first.');
    } else if (result === 'failed') {
      this.notices.set(agent.id, `The goal for flow ${flow.id} could not be armed; check the goal state or retry.`);
    } else {
      // Selecting a parent surfaces whether its children cover its work.
      const coverage = await parentCoverage(flow.id).catch(() => null);
      if (coverage) {
        this.notices.set(agent.id, `Selected parent ${flow.id} as this session's scope: yapa_task_next offers only its children that no other session holds; claim them one at a time. ${describeParentCoverage(coverage)}`);
      }
    }
    if (result !== 'conflict' && result !== 'failed' && result !== 'unavailable') {
      this.activated.set(agent.id, flow.id);
    }
  }
}
