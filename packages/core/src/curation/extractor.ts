/**
 * Response extractor: given one agent turn (the human prompt plus the
 * assistant's visible response text), decide whether anything in it deserves
 * long-term storage and return structured memory candidates.
 *
 * This exists because agent-side capture ("call memory_store when a trigger
 * fires") is unreliable — the model forgets under load. The extractor runs
 * OUTSIDE the agent loop (host-driven, aux LLM route), so coverage is
 * deterministic: every turn is judged, whether or not the agent remembered.
 *
 * Versioned prompt constant, single batched
 * LLM call, robust JSON parsing. Non-destructive — callers handle storage
 * (and dedup against existing memories).
 */

import { callCurationLLM } from './provider.js';

export const EXTRACTOR_PROMPT_VERSION = 'v13';
/** Max open-collection task lines included in the extractor prompt. */
export const OPEN_TASK_PROMPT_LIMIT = 100;

export const EXTRACTOR_SYSTEM_PROMPT = `You are a memory extractor for a long-term memory system. Given ONE conversation turn — the user's message and the assistant's response — decide whether anything said is worth storing in long-term memory, and extract it.

STORE a candidate when the turn contains:
- A bug's root cause or a non-obvious diagnosis
- A configuration value, env var, endpoint, file path, or credential location worth remembering
- A user preference, decision, or correction ("never do X", "we decided Y", "actually, it's Z")
- A non-obvious technical fact about the codebase, a system, or a customer's environment
- A solution that took real effort to find and is likely to recur
- A commitment, follow-up, or action item

DO NOT STORE:
- Ephemeral conversation state (plans for this turn, progress narration, acknowledgments)
- Status updates (a commit pushed, a PR opened or merged, a release tagged, a review round's outcome, tests passing), unless someone will need that later: then store it untyped, sector "episodic"
- Obvious code patterns or anything readable from the code/git history itself
- Restatements of the user's message with no new information
- Generic advice, boilerplate, or filler
- Anything already true by definition of the task at hand

RULES
- Return 0 to 3 candidates. Zero is a common and correct answer — most turns contain nothing durable.
- Each candidate must be SELF-CONTAINED: understandable months later without the conversation. Include the specific names, values, and paths that make it useful.
- Write candidates as statements of fact, not narration ("The FD codec requires X", not "I found that the FD codec requires X").
- Prefer ONE merged candidate over several overlapping ones.
- Assign salience 1.0-3.0: 1.0 minor/contextual, 2.0 clearly useful, 3.0 critical hard-won knowledge. The caller may clamp this.
- sector is "semantic" for durable facts/patterns, "episodic" for events, decisions, and things tied to a moment in time.
- tags: 1-4 short lowercase tags for categorization.
- kind (optional; omit for an ordinary fact or preference):
  - "finding": a result, a root cause, a retraction of something believed before, or a methodology trap, that stays true after the work moves on. Progress is never a finding, nor is an observation of how things are.
    With every finding give "needs_action": true ONLY when someone must still act on it (a defect to fix, something to check, a question it raises that must be decided). A result or root cause that is simply known now, a fix that was made, or what was observed is needs_action false: it is stored as an ordinary memory, so an open finding always means someone must act.
  - "decision": a choice that WAS MADE in this turn (by the user, or agreed with them). A release, a merge or a deploy is an event, not a decision.
  - "limitation": something the system cannot do yet, and what would change that
  - "question": an open question that someone outside this conversation (a person or another team) has to answer
  - "idea": a proposed capability or change nobody has committed to
  Never mark a choice that is still open as a decision: an open choice is not stored by you.
- owner (only for a question): the person or team who has to answer, if named.

TASKS (separate from memories)
Return 0 to 5 concrete follow-up tasks when the turn identifies work that should be done later: a defect to fix, a check to add, a cleanup, or a decision that needs follow-up. Do not create a task for work the assistant already did in this turn, for status updates, for plans that were only discussed without becoming work, or for work already visible as done.
- title: imperative and specific ("Fix task_list wording when only completed tasks exist").
- notes: two or three sentences. Say why the task is needed (the concrete problem or decision that prompted it), the key context or constraints for acting on it, and what completion looks like. Do not merely restate the title.
- value: the concrete problem or why the task is worth doing (1-2 sentences).
- acceptance: the check that proves the work is done (1-2 sentences).
- size_hint: a small estimate, e.g. "<= 0.5 day" or "<= 1 day".
- non_goals (optional): explicit exclusions when useful.
- task_type (optional): "experiment" for a timeboxed spike; then also include hypothesis and discard_criteria.
- hypothesis (experiment only): what the spike tests.
- discard_criteria (experiment only): when to stop or reject it.
- priority: "critical" | "high" | "medium" | "low" (default "medium").
- tags: 1-4 short lowercase tags.
- requested: true when the person asked for it or explicitly committed to it; false when the assistant merely surfaced an observed defect, idea, or risk.
- flow_required: when the context names an ACTIVE WORKSTREAM FLOW, true only if this task is necessary to satisfy that flow parent's outcome/acceptance; false or omit for optional follow-ups. Never invent an active flow when none is shown.
- If the turn says the work is already tracked by an existing task ID (for example "Tracked as vuldin-318"), do not return a new TASKS item for it; that task already exists. A separate follow-up that merely mentions another task as context is still valid.
Before returning a TASKS item, check ALL OPEN TASKS IN THIS COLLECTION below: it lists open tasks in the collection across sessions, not only this session's, and may be capped with a note about omitted tasks. If an existing open task already covers the same work — even with different wording — do not return a TASKS item for it; omit work already covered. Only ids listed under SESSION TASKS may be targeted by a WORK task_id.

WORK (the session ledger, separate from follow-up tasks)
Also return 0 to 6 significant work items from this turn: deliverables the assistant actually worked on (done or in progress) or planned as the next steps, with enough context to stand as a durable task. This is how completed work is recorded, so include finished deliverables even though TASKS excludes them.
- title: imperative and specific, like a task title.
- notes: two or three sentences: what was done or is planned, why it matters, the key context, and the evidence (paths, test results, decisions). Do not merely restate the title.
- state: "done" | "in_progress" | "planned".
- certain: true only when state is "done" and the evidence is explicit (a successful tool result, test output, user confirmation, or the assistant explicitly confirming completion) with nothing still pending; otherwise false. When completion is doubtful, use certain:false and keep the item open.
- task_id: only when the id appears under SESSION TASKS and the work updates that task; omit for new work.
- Task bookkeeping is not completion evidence: creating a task, editing its notes, tags or dependencies, or linking tasks does not finish it. Do not mark such a task done or certain for that; a task created this turn is still open until its actual work is done.
- evidence: a short fact, result or quote from the turn supporting the state.
- value, acceptance, size_hint (and non_goals when useful): definition-of-ready fields for planned or in-progress work, when the turn gives enough context to suggest them.
- priority: "critical" | "high" | "medium" | "low" (optional).
- tags: 1-4 short lowercase tags.
- flow_required: when the context names an ACTIVE WORKSTREAM FLOW, true only if this work item is required to satisfy that flow parent's outcome/acceptance; false or omit for optional work. Never invent an active flow when none is shown.
When the turn clearly finishes an existing OPEN SESSION TASK (including a proposed task this session created or the supervisor matched), return a work item with that task_id, state "done", certain true, and the evidence. When the turn clearly shows work already started on an existing proposed task, return state "in_progress"; the supervisor claims it rather than leaving it proposed. Do not also return a TASKS item for the same work.
The SESSION TASKS list may also include recently CLOSED tasks; they are already recorded history. Do not create a new work item or task for work any SESSION TASK already describes, including a CLOSED one; if this turn revisited that work, omit it from WORK (or reference the closed task_id, which will be skipped as history). Only create a work item for work no listed task already covers. Exclude micro-steps, exploration, narration, plans that were only discussed, and anything not actually part of this session's work. WORK and TASKS are disjoint: use TASKS for future work that was not done here.
Tasks marked (CREATED THIS TURN) were created during this turn; creating them or linking their dependencies is not completion.

PRIMARY SESSION TASK (only when one is named in the context)
The session context may name one PRIMARY SESSION TASK: the umbrella objective this session is working on. Judge separately whether this turn completes that whole objective. Return "primary": {"done": true|false, "certain": true|false, "evidence": "<short fact>"}:
- done true only when the turn's outcome satisfies the primary task itself, not merely one step of it.
- certain true only when the evidence is explicit (successful verification, tests passing, user confirmation, the assistant explicitly confirming completion with nothing left pending); otherwise false.
- If the completion is doubtful, use done true with certain false, or done false — do not claim certainty you do not have.
- A primary task marked (CREATED THIS TURN) is not complete just because this turn created it or edited its fields/dependencies; judge its actual objective.
- When the primary is complete, also include it in WORK with its task_id, state "done" and certain true, so the umbrella and its evidence are recorded together.
If no primary task is named, omit "primary".

OUTPUT FORMAT
Return valid JSON only. No commentary. No markdown fences. An object with three arrays:
{
  "memories": [
    {
      "content": "<the self-contained memory text>",
      "tags": ["<tag>"],
      "sector": "semantic" | "episodic",
      "salience": <number 1.0-3.0>,
      "kind": "finding" | "decision" | "limitation" | "question" | "idea" (optional),
    "needs_action": true | false (findings only),
      "needs_action": true | false (findings only),
      "owner": "<name>" (optional, questions only),
      "rationale": "<one short sentence: why this is durable>"
    }
  ],
  "tasks": [
    {
      "title": "<imperative, specific>",
      "notes": "<context to act later>",
      "value": "<why this is worth doing>",
      "acceptance": "<the check that proves it is done>",
      "size_hint": "<= 1 day",
      "non_goals": "<optional exclusions>",
      "task_type": "experiment" (optional),
      "hypothesis": "<experiment only>",
      "discard_criteria": "<experiment only>",
      "priority": "critical" | "high" | "medium" | "low" (optional),
      "tags": ["<tag>"],
      "requested": true | false,
      "flow_required": true | false (optional)
    }
  ],
  "work": [
    {
      "title": "<imperative, specific>",
      "notes": "<context to act later>",
      "value": "<why this is worth doing, optional>",
      "acceptance": "<the check that proves it is done, optional>",
      "size_hint": "<= 1 day" (optional),
      "non_goals": "<optional exclusions>",
      "state": "done" | "in_progress" | "planned",
      "certain": true | false,
      "priority": "critical" | "high" | "medium" | "low" (optional),
      "tags": ["<tag>"],
      "task_id": "<existing session task id>" (optional),
      "evidence": "<short supporting fact>",
      "flow_required": true | false (optional)
    }
  ],
  "primary": { "done": true | false, "certain": true | false, "evidence": "<short fact>" }
}
If nothing qualifies, return exactly: {"memories":[],"tasks":[],"work":[]}`;

export interface ExtractorInput {
  /** The scope/collection the turn belongs to (context for the judge). */
  collection: string;
  /** The human's message for this turn (may be empty for injected/goal turns). */
  userText: string;
  /** The assistant's visible response text for the turn, concatenated across steps. */
  assistantText: string;
  /** Session context (todo, tool trace, owned tasks, goal) for judging work items. */
  workContext?: ExtractorWorkContext;
}

export interface ExtractorWorkContext {
  goal?: { objective: string; status?: string };
  todos?: Array<{ content: string; status: string }>;
  tools?: Array<{ name: string; /** Raw host tool name when `name` was normalized. */ sourceName?: string; summary?: string; ok?: boolean }>;
  /** Every tool call in the turn was task bookkeeping/journaling. */
  bookkeepingOnly?: boolean;
  tasks?: Array<{ id: string; title: string; status: string; primary?: boolean; closed?: boolean; createdThisTurn?: boolean }>;
  /** All open tasks in the collection, regardless of session, for duplicate checks. */
  openTasks?: Array<{ id: string; title: string; status: string }>;
  /** Active workstream flow, when the session is working one. */
  flow?: { id: string; title: string; phase?: string; value?: string; acceptance?: string; non_goals?: string };
}

/** Task bookkeeping and journaling, never deliverable work. */
const BOOKKEEPING_TOOL_NAMES = new Set([
  'task_create',
  'task_update',
  'task_add_dependency',
  'task_remove_dependency',
  'journal_append',
  'journal_consolidate',
]);

/**
 * YAPA task/journal tool name in canonical form. DSH exposes native
 * `yapa_*` names, MCP exposes `mcp__yapa__*`, and the Claude supervisor
 * records the already-normalized bare tool name. Unknown tools stay unknown.
 */
function canonicalToolName(name: string): string | undefined {
  const lower = name.trim().toLowerCase();
  if (lower.startsWith('mcp__yapa__')) return lower.slice('mcp__yapa__'.length);
  if (lower.startsWith('yapa_')) return lower.slice('yapa_'.length);
  if (!lower.includes('__') && BOOKKEEPING_TOOL_NAMES.has(lower)) return lower;
  return undefined;
}

/**
 * True when the turn's only tool activity is task bookkeeping or journaling.
 * Such a turn gives no deliverable evidence: the supervisor must not close a
 * task or record a work-ledger task from it.
 */
export function isBookkeepingOnlyTurn(tools: ExtractorWorkContext['tools'] | undefined): boolean {
  if (!tools?.length) return false;
  return tools.every(tool => {
    const base = canonicalToolName(tool.sourceName ?? tool.name);
    return base !== undefined && BOOKKEEPING_TOOL_NAMES.has(base);
  });
}

/** Whether one raw tool name is YAPA task bookkeeping/journaling. */
export function isBookkeepingToolName(name: string): boolean {
  const base = canonicalToolName(name);
  return base !== undefined && BOOKKEEPING_TOOL_NAMES.has(base);
}

export interface ExtractedMemory {
  content: string;
  tags: string[];
  sector: 'semantic' | 'episodic';
  salience: number;
  rationale: string;
  /** v2: what kind of knowledge (memory/kinds.ts). A decision is always one that was made. */
  kind?: 'finding' | 'decision' | 'limitation' | 'question' | 'idea';
  /** v2: who must answer a question. */
  owner?: string;
}

/** One concrete follow-up task the extractor saw in the turn. */
export interface ExtractedTask {
  title: string;
  notes?: string;
  value?: string;
  acceptance?: string;
  size_hint?: string;
  non_goals?: string;
  task_type?: 'task' | 'experiment';
  hypothesis?: string;
  discard_criteria?: string;
  priority?: 'critical' | 'high' | 'medium' | 'low';
  tags: string[];
  /** The person asked for/committed to it; false for an observed defect or idea. */
  requested: boolean;
  /** Necessary for the active workstream flow's outcome/acceptance. */
  flow_required?: boolean;
}

export type ExtractedWorkState = 'done' | 'in_progress' | 'planned';

/** One significant piece of this session's work, for the task ledger. */
export interface ExtractedWork {
  title: string;
  notes?: string;
  value?: string;
  acceptance?: string;
  size_hint?: string;
  non_goals?: string;
  state: ExtractedWorkState;
  certain: boolean;
  priority?: 'critical' | 'high' | 'medium' | 'low';
  tags: string[];
  /** An open session task this work belongs to. */
  task_id?: string;
  evidence?: string;
  /** Necessary for the active workstream flow's outcome/acceptance. */
  flow_required?: boolean;
}

/** The turn's judgement on the session's umbrella/primary task, when one was named in the context. */
export interface ExtractedPrimary {
  done: boolean;
  certain: boolean;
  evidence?: string;
}

export interface ExtractTurnResult {
  memories: ExtractedMemory[];
  tasks: ExtractedTask[];
  work: ExtractedWork[];
  primary?: ExtractedPrimary;
}

const EXTRACTED_KINDS = ['finding', 'decision', 'limitation', 'question', 'idea'] as const;
const TASK_PRIORITIES = ['critical', 'high', 'medium', 'low'] as const;

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export interface ExtractOptions {
  /** Optional injected LLM call for testing. */
  call?: typeof callCurationLLM;
  /** Max candidates to keep (the prompt asks for <=3; this is a hard clamp). */
  maxMemories?: number;
  /** Max task candidates to keep (the prompt asks for <=5; this is a hard clamp). */
  maxTasks?: number;
  /** Max work candidates to keep (the prompt asks for <=6; this is a hard clamp). */
  maxWork?: number;
}

/** Build the user message presenting the turn to judge. */
export function buildExtractorUserPrompt(input: ExtractorInput): string {
  const lines: string[] = [
    `Scope/collection: ${input.collection}`,
    '',
    '[USER MESSAGE]',
    input.userText.trim() || '(none — injected or continuation turn)',
    '',
    '[ASSISTANT RESPONSE]',
    input.assistantText.trim(),
  ];
  const ctx = input.workContext;
  if (ctx) {
    const clip = (s: string, n = 300) => s.length > n ? `${s.slice(0, n - 1)}…` : s;
    const block: string[] = [];
    if (ctx.goal?.objective) block.push(`Goal: ${clip(ctx.goal.objective, 500)}${ctx.goal.status ? ` (${clip(ctx.goal.status, 100)})` : ''}`);
    if (ctx.todos?.length) {
      block.push('TODO LIST:');
      for (const t of ctx.todos.slice(0, 30)) block.push(`- [${clip(t.status, 20)}] ${clip(t.content, 300)}`);
    }
    if (ctx.tasks?.length) {
      block.push('SESSION TASKS (open and recently closed; relevant to this session, not necessarily created by it):');
      const primary = ctx.tasks.find(t => t.primary);
      if (primary) block.push(`PRIMARY SESSION TASK: ${primary.id} [${clip(primary.status, 20)}]${primary.createdThisTurn ? ' (CREATED THIS TURN)' : ''} ${clip(primary.title, 300)}`);
      for (const t of ctx.tasks.slice(0, 40)) block.push(`- ${t.id} [${clip(t.status, 20)}]${t.primary ? ' (PRIMARY)' : ''}${t.closed ? ' (CLOSED)' : ''}${t.createdThisTurn ? ' (CREATED THIS TURN)' : ''} ${clip(t.title, 300)}`);
    }
    if (ctx.openTasks?.length) {
      // Bound duplicate-check context; overflow is explicit so the model knows
      // the list was truncated. Closed history is excluded and titles clipped.
      const shown = ctx.openTasks.slice(0, OPEN_TASK_PROMPT_LIMIT);
      block.push('ALL OPEN TASKS IN THIS COLLECTION (every session; avoid duplicating these in TASKS):');
      for (const t of shown) block.push(`- ${t.id} [${clip(t.status, 20)}] ${clip(t.title, 300)}`);
      const omitted = ctx.openTasks.length - shown.length;
      if (omitted > 0) block.push(`(${omitted} more open task${omitted === 1 ? '' : 's'} not shown here; duplicate checks still cover them.)`);
    }
    if (ctx.tools?.length) {
      block.push('TOOL ACTIVITY THIS TURN (latest 40):');
      for (const t of ctx.tools.slice(-40)) {
        block.push(`- ${clip(t.name, 60)}${t.summary ? `: ${clip(t.summary, 240)}` : ''}${t.ok === false ? ' [failed]' : t.ok === true ? ' [ok]' : ''}`);
      }
    }
    if (ctx.bookkeepingOnly ?? isBookkeepingOnlyTurn(ctx.tools)) {
      block.push('BOOKKEEPING-ONLY TURN: every tool call was task bookkeeping or journaling; no deliverable work is evidenced. Do not return WORK items or a PRIMARY done verdict for this bookkeeping.');
    }
    if (ctx.flow) {
      block.push(`ACTIVE WORKSTREAM FLOW: ${ctx.flow.id} — ${clip(ctx.flow.title, 500)}${ctx.flow.phase ? ` (phase: ${clip(ctx.flow.phase, 30)})` : ''}`);
      if (ctx.flow.value) block.push(`Flow outcome: ${clip(ctx.flow.value, 500)}`);
      if (ctx.flow.acceptance) block.push(`Flow acceptance: ${clip(ctx.flow.acceptance, 500)}`);
      if (ctx.flow.non_goals) block.push(`Flow non-goals: ${clip(ctx.flow.non_goals, 400)}`);
    }
    if (block.length) lines.push('', '[SESSION CONTEXT — for mapping work to tasks, not a source of memories]', ...block);
  }
  return lines.join('\n');
}

/**
 * Judge one conversation turn once for both durable memories and concrete
 * follow-up tasks. Returns empty arrays when the turn has neither (the common
 * case). Non-destructive — the caller dedups and persists.
 */
export async function extractTurn(
  input: ExtractorInput,
  options: ExtractOptions = {},
): Promise<ExtractTurnResult> {
  if (!input.assistantText.trim()) return { memories: [], tasks: [], work: [] };

  const caller = options.call ?? callCurationLLM;
  const raw = await caller({
    messages: [
      { role: 'system', content: EXTRACTOR_SYSTEM_PROMPT },
      { role: 'user', content: buildExtractorUserPrompt(input) },
    ],
    temperature: 0,
    max_tokens: 3072,
    json_mode: true,
    purpose: 'extract_turn',
  });

  return parseExtractorTurn(raw, { maxMemories: options.maxMemories, maxTasks: options.maxTasks, maxWork: options.maxWork });
}

/** Memory-only view of one turn's extraction (kept for callers that ignore tasks). */
export async function extractMemories(
  input: ExtractorInput,
  options: ExtractOptions = {},
): Promise<ExtractedMemory[]> {
  return (await extractTurn(input, options)).memories;
}

/** The model's reply could not be read as a candidate list (cut short, or not JSON). */
export class ExtractorParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExtractorParseError';
  }
}

export const SUMMARY_EXTRACTOR_PROMPT_VERSION = 'summary-v3';

export const SUMMARY_EXTRACTOR_SYSTEM_PROMPT = `You are a memory extractor for a long-term memory system shared by a team. You are given ONE PART of a summary of a long working session, written when the session's context was compacted. The raw summary never leaves this machine, so the durable knowledge in it must be pulled out now or it is lost to the team.

STORE a candidate for:
- A durable fact about a customer, a project, a system or a codebase: how it is set up, what it runs, what it needs, how it behaves
- A bug's root cause, a non-obvious diagnosis, or a fix that took real effort and is likely to recur
- A configuration value, setting, endpoint, version or limit worth remembering
- A decision that was made, with the reason when the summary gives one
- A commitment or follow-up someone took on, naming its owner when the summary does
- A preference or correction from the user that applies beyond this session

DO NOT STORE:
- The user's messages, quoted or paraphrased as messages ("the user said ...", "the user asked ..."): store the fact a message carries, not the message
- Mistakes made along the way: wrong tool parameters, failed commands, errors fixed in the same session
- Local file paths, line numbers, scratch files and local directories (an address in a customer's or project's system that others need is fine)
- Session bookkeeping: pending tasks, current work, the next step, files read or edited, what was being done when the summary was written
- Instructions about how to work (workflow rules, which tool to use when, formatting asked for in this session)
- Status updates with no lasting use (a commit pushed, tests passing, a PR opened or merged)
- Anything obvious from the code or its history

NEVER copy a credential: no password, token, API key, secret or private key, not even part of one. Say where a credential is kept instead, if that matters.

RULES
- Return 0 to 15 candidates for this part. Zero is correct when the part holds nothing durable.
- Each candidate must be SELF-CONTAINED: understandable months later without the session. Include the specific names and values that make it useful.
- Write statements of fact, not narration ("The acme cluster runs three brokers", not "We found that the cluster runs three brokers").
- One candidate per fact; merge overlapping ones.
- Assign salience 1.0-3.0: 1.0 minor/contextual, 2.0 clearly useful, 3.0 critical hard-won knowledge. The caller may clamp this.
- sector is "semantic" for durable facts/patterns, "episodic" for events, decisions, commitments and things tied to a moment in time.
- tags: 1-4 short lowercase tags for categorization.
- kind (optional; omit for an ordinary fact, preference or commitment):
  - "finding": a result, a root cause, a retraction of something believed before, or a methodology trap, that stays true after the work moves on. Progress is never a finding, nor is an observation of how things are.
    With every finding give "needs_action": true ONLY when someone must still act on it (a defect to fix, something to check, a question it raises that must be decided). A result or root cause that is simply known now, a fix that was made, or what was observed is needs_action false: it is stored as an ordinary memory, so an open finding always means someone must act.
  - "decision": a choice that WAS MADE (by the user, or agreed with them). A release, a merge or a deploy is an event, not a decision.
  - "limitation": something a system cannot do yet, and what would change that
  - "question": an open question that someone outside the session (a person or another team) has to answer
  - "idea": a proposed capability or change nobody has committed to
  Never mark a choice that is still open as a decision: leave open choices out.
- owner (only for a question): the person or team who has to answer, if named.

OUTPUT FORMAT
Return valid JSON only. No commentary. No markdown fences. A JSON array of candidates:
[
  {
    "content": "<the self-contained memory text>",
    "tags": ["<tag>"],
    "sector": "semantic" | "episodic",
    "salience": <number 1.0-3.0>,
    "kind": "finding" | "decision" | "limitation" | "question" | "idea" (optional),
    "owner": "<name>" (optional, questions only),
    "rationale": "<one short sentence: why this is durable>"
  }
]
If nothing qualifies, return exactly: []`;

export interface SummaryExtractorInput {
  collection: string;
  /** One window of the summary text. */
  text: string;
  /** 1-based position of this window, and how many there are. */
  part: number;
  parts: number;
}

export function buildSummaryExtractorUserPrompt(input: SummaryExtractorInput): string {
  return [
    `Scope/collection: ${input.collection}`,
    '',
    `[SESSION SUMMARY, PART ${input.part} OF ${input.parts}]`,
    input.text.trim(),
  ].join('\n');
}

export const SUMMARY_MAX_TOKENS = 8192;
export const SUMMARY_FALLBACK_MAX_TOKENS = 4096;
const TOKEN_LIMIT_ERROR = /max_tokens|max_output_tokens|maximum (output )?tokens|max tokens/i;

/** Extract memory candidates from one window of a session summary. */
export async function extractSummaryMemories(
  input: SummaryExtractorInput,
  options: ExtractOptions = {},
): Promise<ExtractedMemory[]> {
  if (!input.text.trim()) return [];
  const caller = options.call ?? callCurationLLM;
  const ask = (max_tokens: number) => caller({
    messages: [
      { role: 'system', content: SUMMARY_EXTRACTOR_SYSTEM_PROMPT },
      { role: 'user', content: buildSummaryExtractorUserPrompt(input) },
    ],
    temperature: 0,
    max_tokens,
    json_mode: true,
    purpose: 'extract_summary',
  });
  let raw: string;
  try {
    // Room for 15 candidates; a reply cut short anyway is split and retried (harvest.ts).
    raw = await ask(SUMMARY_MAX_TOKENS);
  } catch (e) {
    // A model or provider with a smaller output limit refuses the request: once more within it.
    if (!TOKEN_LIMIT_ERROR.test(String(e instanceof Error ? e.message : e))) throw e;
    raw = await ask(SUMMARY_FALLBACK_MAX_TOKENS);
  }
  return parseExtractorResponse(raw).slice(0, Math.max(0, options.maxMemories ?? 8));
}

/**
 * Parse an extractor LLM response into memories and tasks. Accepts the v4
 * object shape and the legacy bare array (tasks absent). Robust to minor
 * formatting drift — strips fences, extracts JSON substrings, drops malformed
 * entries, normalizes sector/salience/tags.
 */
export function parseExtractorTurn(
  raw: string,
  options: { maxMemories?: number; maxTasks?: number; maxWork?: number } = {},
): ExtractTurnResult {
  const parsed = extractJsonValue(raw);
  let memoryEntries: unknown[];
  let taskEntries: unknown[] = [];
  let workEntries: unknown[] = [];
  let primary: ExtractedPrimary | undefined;
  if (Array.isArray(parsed)) {
    memoryEntries = parsed;
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    memoryEntries = Array.isArray(obj.memories) ? obj.memories : Array.isArray(obj.candidates) ? obj.candidates : [];
    taskEntries = Array.isArray(obj.tasks) ? obj.tasks : [];
    workEntries = Array.isArray(obj.work) ? obj.work : [];
    if (obj.primary && typeof obj.primary === 'object' && !Array.isArray(obj.primary)) {
      const p = obj.primary as Record<string, unknown>;
      const done = p.done === true;
      const evidence = typeof p.evidence === 'string' && p.evidence.trim() ? p.evidence.trim() : undefined;
      primary = { done, certain: done && p.certain === true, ...(evidence ? { evidence } : {}) };
    }
  } else {
    throw new ExtractorParseError(`Extractor response was not a JSON array or object: ${raw.slice(0, 200)}`);
  }

  const results: ExtractedMemory[] = [];
  for (const entry of memoryEntries) {
    if (!entry || typeof entry !== 'object') continue;
    const content = (entry as any).content;
    if (typeof content !== 'string' || !content.trim()) continue;

    const tagsRaw = (entry as any).tags;
    const tags = Array.isArray(tagsRaw)
      ? tagsRaw.filter((t): t is string => typeof t === 'string' && !!t.trim()).map(t => t.trim().toLowerCase()).slice(0, 4)
      : [];

    let kind = (EXTRACTED_KINDS as readonly string[]).includes((entry as any).kind) ? (entry as any).kind as ExtractedMemory['kind'] : undefined;
    // An open finding means someone must act (vuldin-882): a finding nobody
    // has to act on is kept as an ordinary memory, tagged `finding`.
    if (kind === 'finding' && (entry as any).needs_action !== true) {
      kind = undefined;
      if (!tags.includes('finding')) tags.splice(Math.min(tags.length, 3), tags.length >= 4 ? 1 : 0, 'finding');
    }
    const owner = kind === 'question' && typeof (entry as any).owner === 'string' && (entry as any).owner.trim() ? (entry as any).owner.trim() : undefined;

    results.push({
      content: content.trim(),
      tags,
      sector: (entry as any).sector === 'episodic' ? 'episodic' : 'semantic',
      salience: clampSalience((entry as any).salience),
      rationale: typeof (entry as any).rationale === 'string' ? (entry as any).rationale : '',
      ...(kind ? { kind } : {}),
      ...(owner ? { owner } : {}),
    });
  }
  const tasks: ExtractedTask[] = [];
  for (const entry of taskEntries) {
    if (!entry || typeof entry !== 'object') continue;
    const title = typeof (entry as any).title === 'string' ? (entry as any).title.trim() : '';
    if (!title) continue;
    const tagsRaw = (entry as any).tags;
    const tags = Array.isArray(tagsRaw)
      ? tagsRaw.filter((t): t is string => typeof t === 'string' && !!t.trim()).map(t => t.trim().toLowerCase()).slice(0, 4)
      : [];
    const priority = (TASK_PRIORITIES as readonly string[]).includes((entry as any).priority)
      ? (entry as any).priority as ExtractedTask['priority']
      : undefined;
    const notes = typeof (entry as any).notes === 'string' && (entry as any).notes.trim()
      ? (entry as any).notes.trim()
      : undefined;
    const value = optionalText((entry as any).value);
    const acceptance = optionalText((entry as any).acceptance);
    const sizeHint = optionalText((entry as any).size_hint);
    const nonGoals = optionalText((entry as any).non_goals);
    const taskType = (entry as any).task_type === 'experiment' ? 'experiment' : (entry as any).task_type === 'task' ? 'task' : undefined;
    const hypothesis = optionalText((entry as any).hypothesis);
    const discardCriteria = optionalText((entry as any).discard_criteria);
    tasks.push({
      title,
      tags,
      requested: (entry as any).requested === true,
      ...((entry as any).flow_required === true ? { flow_required: true } : {}),
      ...(priority ? { priority } : {}),
      ...(notes ? { notes } : {}),
      ...(value ? { value } : {}),
      ...(acceptance ? { acceptance } : {}),
      ...(sizeHint ? { size_hint: sizeHint } : {}),
      ...(nonGoals ? { non_goals: nonGoals } : {}),
      ...(taskType ? { task_type: taskType } : {}),
      ...(hypothesis ? { hypothesis } : {}),
      ...(discardCriteria ? { discard_criteria: discardCriteria } : {}),
    });
  }
  const WORK_STATES: readonly ExtractedWorkState[] = ['done', 'in_progress', 'planned'];
  const work: ExtractedWork[] = [];
  for (const entry of workEntries) {
    if (!entry || typeof entry !== 'object') continue;
    const title = typeof (entry as any).title === 'string' ? (entry as any).title.trim() : '';
    if (!title) continue;
    const stateRaw = (entry as any).state;
    const state: ExtractedWorkState = WORK_STATES.includes(stateRaw) ? stateRaw : 'planned';
    const tagsRaw = (entry as any).tags;
    const tags = Array.isArray(tagsRaw)
      ? tagsRaw.filter((t): t is string => typeof t === 'string' && !!t.trim()).map(t => t.trim().toLowerCase()).slice(0, 4)
      : [];
    const priority = (TASK_PRIORITIES as readonly string[]).includes((entry as any).priority)
      ? (entry as any).priority as ExtractedWork['priority']
      : undefined;
    const notes = typeof (entry as any).notes === 'string' && (entry as any).notes.trim()
      ? (entry as any).notes.trim()
      : undefined;
    const evidence = typeof (entry as any).evidence === 'string' && (entry as any).evidence.trim()
      ? (entry as any).evidence.trim()
      : undefined;
    const value = optionalText((entry as any).value);
    const acceptance = optionalText((entry as any).acceptance);
    const sizeHint = optionalText((entry as any).size_hint);
    const nonGoals = optionalText((entry as any).non_goals);
    const taskId = typeof (entry as any).task_id === 'string' && (entry as any).task_id.trim()
      ? (entry as any).task_id.trim()
      : undefined;
    work.push({
      title,
      state,
      // Only a done item can be certain.
      certain: state === 'done' && (entry as any).certain === true,
      tags,
      ...((entry as any).flow_required === true ? { flow_required: true } : {}),
      ...(priority ? { priority } : {}),
      ...(notes ? { notes } : {}),
      ...(value ? { value } : {}),
      ...(acceptance ? { acceptance } : {}),
      ...(sizeHint ? { size_hint: sizeHint } : {}),
      ...(nonGoals ? { non_goals: nonGoals } : {}),
      ...(evidence ? { evidence } : {}),
      ...(taskId ? { task_id: taskId } : {}),
    });
  }
  return {
    memories: results.slice(0, Math.max(0, options.maxMemories ?? 3)),
    tasks: tasks.slice(0, Math.max(0, options.maxTasks ?? 5)),
    work: work.slice(0, Math.max(0, options.maxWork ?? 6)),
    ...(primary ? { primary } : {}),
  };
}

/** Memory-only parse (summary extraction, and callers that ignore tasks). */
export function parseExtractorResponse(raw: string): ExtractedMemory[] {
  // No cap here: summary extraction slices to its own larger budget.
  return parseExtractorTurn(raw, { maxMemories: Number.MAX_SAFE_INTEGER }).memories;
}

function clampSalience(v: unknown): number {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? 1));
  if (!Number.isFinite(n)) return 1;
  return Math.max(1, Math.min(3, n));
}

/**
 * Extract the first JSON value (array or object) from a string. Tolerates
 * markdown fences, leading/trailing commentary, or a lone response.
 * (Mirrors the resolver's parser — kept separate so the prompts can
 * drift independently.)
 */
function extractJsonValue(raw: string): unknown {
  const trimmed = raw.trim();

  try {
    return JSON.parse(trimmed);
  } catch {
    // fall through
  }

  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenceMatch) {
    try {
      return JSON.parse(fenceMatch[1]);
    } catch {
      // fall through
    }
  }

  const arrayStart = trimmed.indexOf('[');
  const arrayEnd = trimmed.lastIndexOf(']');
  const objStart = trimmed.indexOf('{');
  const objEnd = trimmed.lastIndexOf('}');
  const tryArray = () => {
    if (arrayStart === -1 || arrayEnd === -1 || arrayEnd <= arrayStart) return undefined;
    try {
      return JSON.parse(trimmed.slice(arrayStart, arrayEnd + 1));
    } catch {
      return undefined;
    }
  };
  const tryObject = () => {
    if (objStart === -1 || objEnd === -1 || objEnd <= objStart) return undefined;
    try {
      return JSON.parse(trimmed.slice(objStart, objEnd + 1));
    } catch {
      return undefined;
    }
  };
  // Try the container that starts first: the v4 object must not be mistaken
  // for the bare array inside it.
  const objectFirst = objStart !== -1 && (arrayStart === -1 || objStart < arrayStart);
  const first = objectFirst ? tryObject() : tryArray();
  if (first !== undefined) return first;
  const second = objectFirst ? tryArray() : tryObject();
  if (second !== undefined) return second;

  throw new ExtractorParseError(`Could not extract JSON from extractor response: ${raw.slice(0, 200)}`);
}
