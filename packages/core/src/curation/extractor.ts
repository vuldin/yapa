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
 * Follows the classifier pattern: versioned prompt constant, single batched
 * LLM call, robust JSON parsing. Non-destructive — callers handle storage
 * (and dedup against existing memories).
 */

import { callCurationLLM } from './provider.js';

export const EXTRACTOR_PROMPT_VERSION = 'v4';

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
  - "finding": a result, a root cause, a retraction of something believed before, or a methodology trap, that stays true after the work moves on. Progress is never a finding.
  - "decision": a choice that WAS MADE in this turn (by the user, or agreed with them). A release, a merge or a deploy is an event, not a decision.
  - "limitation": something the system cannot do yet, and what would change that
  - "question": an open question that someone outside this conversation (a person or another team) has to answer
  - "idea": a proposed capability or change nobody has committed to
  Never mark a choice that is still open as a decision: an open choice is not stored by you.
- owner (only for a question): the person or team who has to answer, if named.

TASKS (separate from memories)
Return 0 to 5 concrete follow-up tasks when the turn identifies work that should be done later: a defect to fix, a check to add, a cleanup, or a decision that needs follow-up. Do not create a task for work the assistant already did in this turn, for status updates, for plans that were only discussed without becoming work, or for work already visible as done.
- title: imperative and specific ("Fix task_list wording when only completed tasks exist").
- notes: one or two sentences with enough context to act later.
- priority: "critical" | "high" | "medium" | "low" (default "medium").
- tags: 1-4 short lowercase tags.
- requested: true when the person asked for it or explicitly committed to it; false when the assistant merely surfaced an observed defect, idea, or risk.
The caller dedupes against existing open tasks; do not repeat a task already visible in the turn.

OUTPUT FORMAT
Return valid JSON only. No commentary. No markdown fences. An object with two arrays:
{
  "memories": [
    {
      "content": "<the self-contained memory text>",
      "tags": ["<tag>"],
      "sector": "semantic" | "episodic",
      "salience": <number 1.0-3.0>,
      "kind": "finding" | "decision" | "limitation" | "question" | "idea" (optional),
      "owner": "<name>" (optional, questions only),
      "rationale": "<one short sentence: why this is durable>"
    }
  ],
  "tasks": [
    {
      "title": "<imperative, specific>",
      "notes": "<context to act later>",
      "priority": "critical" | "high" | "medium" | "low" (optional),
      "tags": ["<tag>"],
      "requested": true | false
    }
  ]
}
If nothing qualifies, return exactly: {"memories":[],"tasks":[]}`;

export interface ExtractorInput {
  /** The scope/collection the turn belongs to (context for the judge). */
  collection: string;
  /** The human's message for this turn (may be empty for injected/goal turns). */
  userText: string;
  /** The assistant's visible response text for the turn, concatenated across steps. */
  assistantText: string;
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
  priority?: 'critical' | 'high' | 'medium' | 'low';
  tags: string[];
  /** The person asked for/committed to it; false for an observed defect or idea. */
  requested: boolean;
}

export interface ExtractTurnResult {
  memories: ExtractedMemory[];
  tasks: ExtractedTask[];
}

const EXTRACTED_KINDS = ['finding', 'decision', 'limitation', 'question', 'idea'] as const;
const TASK_PRIORITIES = ['critical', 'high', 'medium', 'low'] as const;

export interface ExtractOptions {
  /** Optional injected LLM call for testing. */
  call?: typeof callCurationLLM;
  /** Max candidates to keep (the prompt asks for <=3; this is a hard clamp). */
  maxMemories?: number;
  /** Max task candidates to keep (the prompt asks for <=5; this is a hard clamp). */
  maxTasks?: number;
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
  if (!input.assistantText.trim()) return { memories: [], tasks: [] };

  const caller = options.call ?? callCurationLLM;
  const raw = await caller({
    messages: [
      { role: 'system', content: EXTRACTOR_SYSTEM_PROMPT },
      { role: 'user', content: buildExtractorUserPrompt(input) },
    ],
    temperature: 0,
    max_tokens: 2048,
    json_mode: true,
  });

  return parseExtractorTurn(raw, { maxMemories: options.maxMemories, maxTasks: options.maxTasks });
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

export const SUMMARY_EXTRACTOR_PROMPT_VERSION = 'summary-v2';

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
  - "finding": a result, a root cause, a retraction of something believed before, or a methodology trap, that stays true after the work moves on. Progress is never a finding.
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
  options: { maxMemories?: number; maxTasks?: number } = {},
): ExtractTurnResult {
  const parsed = extractJsonValue(raw);
  let memoryEntries: unknown[];
  let taskEntries: unknown[] = [];
  if (Array.isArray(parsed)) {
    memoryEntries = parsed;
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    memoryEntries = Array.isArray(obj.memories) ? obj.memories : Array.isArray(obj.candidates) ? obj.candidates : [];
    taskEntries = Array.isArray(obj.tasks) ? obj.tasks : [];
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

    const kind = (EXTRACTED_KINDS as readonly string[]).includes((entry as any).kind) ? (entry as any).kind as ExtractedMemory['kind'] : undefined;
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
    tasks.push({
      title,
      tags,
      requested: (entry as any).requested === true,
      ...(priority ? { priority } : {}),
      ...(notes ? { notes } : {}),
    });
  }
  return {
    memories: results.slice(0, Math.max(0, options.maxMemories ?? 3)),
    tasks: tasks.slice(0, Math.max(0, options.maxTasks ?? 5)),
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
 * (Mirrors the classifier's parser — kept separate so the two prompts can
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
