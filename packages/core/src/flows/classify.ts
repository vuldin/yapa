/**
 * Ask classification for the system-enforced flow router. The host calls this
 * before the main model step so the system, not the agent, chooses whether a
 * prompt is a question, a single change or a workstream.
 */
import { callCurationLLM } from '../curation/provider.js';

export type FlowRouteKind = 'answer' | 'change' | 'workstream';

export interface FlowRoute {
  kind: FlowRouteKind;
  title?: string;
  value?: string;
  acceptance?: string;
  size_hint?: string;
  non_goals?: string;
  constraints?: string;
  access?: string;
  human_actions?: string;
}

export interface FlowRouterInput {
  prompt: string;
  collection?: string;
  /** A short description of an active flow in this session, when one exists. */
  activeFlow?: string;
  /** The active goal's objective, when one exists: rules for carrying it out are not new tasks. */
  activeGoal?: string;
}

export const FLOW_ROUTER_PROMPT_VERSION = 'v3';

export const FLOW_ROUTER_SYSTEM_PROMPT = `You route a direct human request in a working session into a standard flow. Return valid JSON only, no commentary and no markdown fences.

Choose exactly one kind:
- "answer": a question, explanation, discussion, acknowledgement, continuation/answer to an existing flow, or anything with no new deliverable work. Do not create tasks for these. A request to write, draft or produce text, instructions, a message or advice to hand off (for example instructions for a new session) is "answer": the assistant produces that text directly. It is not a "change" or "workstream" unless it explicitly asks to edit files or implement code or configuration.
- "change": a bounded change, bug fix, small feature or focused investigation that one task (about a day or less) can complete.
- "workstream": a broad, multi-deliverable effort (for example simplify a project, overhaul or migrate a subsystem, rework several features), or an explicit request for a program/workstream. It will get a parent plus documentation, tests and verification children, so do not use it for a single small change, a single documentation/text request, or a request that only asks for output in the conversation.

If an ACTIVE FLOW is given, a prompt that answers or continues it, or that adds an idea, candidate or scope detail to it, is "answer" unless the person clearly asks for a separate new deliverable or a new workstream; the addition belongs on the active task, not a new task.
If an ACTIVE GOAL is given, instructions about how to carry out that goal — for example task priorities, when to skip a blocked or needs-human task, how to update or release claims, or when to move to the next task — are workflow rules to follow, not new deliverables: return "answer". The same applies without an active goal to a session/about-how-to-work rule. Only create a flow when the person asks for a concrete code, documentation, configuration or behavior change to a named system, not when they tell you how to work.

For "change" and "workstream", return these string fields:
- title: a short imperative title (for a workstream, the broad outcome)
- value: the concrete problem or why the work is worth doing
- acceptance: the check that proves the work is done
- size_hint: e.g. "<= 1 day" for a change; "program tracker (children <= 1 day)" for a workstream
- non_goals (optional): explicit exclusions when useful
- constraints (workstream): hard constraints/invariants stated by the person (compatibility, dependencies, style)
- access (workstream): access, credentials, services or test environment stated by the person
- human_actions (workstream): actions only a person may take (publish, deploy, spend, delete) stated by the person
For a workstream, omit any brief field (non_goals, constraints, access, human_actions) the request does not state, so YAPA asks the user instead of inventing it.

For "answer", return only: {"kind":"answer"}.
Be conservative: information requests and ordinary conversation must be "answer".`;

function clip(value: string, max: number): string {
  const clean = value.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export function buildFlowRouterPrompt(input: FlowRouterInput): string {
  const parts = [
    input.collection ? `Collection: ${input.collection}` : '',
    input.activeFlow ? `ACTIVE FLOW: ${input.activeFlow}` : '',
    input.activeGoal ? `ACTIVE GOAL: ${clip(input.activeGoal, 2000)}` : '',
    `Request:\n${clip(input.prompt, 6000)}`,
  ].filter(Boolean);
  return parts.join('\n\n');
}

/**
 * A conservative deterministic guard for session/workflow rules (for example
 * "if any task is under-specified, mark it needs-human and continue" or
 * "work on tasks in priority order"). These tell the agent how to work; they
 * are not a request to create or modify a deliverable.
 */
export function isWorkflowInstruction(prompt: string): boolean {
  const text = prompt.replace(/\s+/g, ' ').trim().toLowerCase();
  if (!text || text.length > 2000) return false;
  const conditionalTaskRule = /\b(?:if|when|whenever)\s+(?:any\s+|a\s+|an\s+|the\s+)?(?:task|tasks|work item|work items|todo|todos|issue|issues|item|items)\b/.test(text)
    && /\b(?:mark|tag|add|update|skip|move|proceed|continue|remove|release|claim|ignore|leave|set|close|finish|complete|pick|choose|start|work on|open|ready|blocked|needs-human|next)\b/.test(text);
  const priorityWorkRule = /\b(?:work on|go through|process|pick|drain|handle|triage)\b[\s\S]{0,120}\b(?:tasks?|queue|backlog|work items?)\b/.test(text)
    && /\b(?:priority|in order|blocked|needs-human|claim|open and ready|next task|skip|remove the claim|update the task|proceed)\b/.test(text);
  if (!conditionalTaskRule && !priorityWorkRule) return false;
  // An explicit request to change the product/code is a real deliverable even
  // when it talks about task handling; let the classifier decide it.
  if (/\b(?:implement|fix|feature|bug|code|plugin|source|classifier|flow[- ]router|hook|tests?|test suite|spec|coverage|api|endpoint|schema|field|ui|screen|page|panel|button|settings|options?|flags?|toggles?|config(?:uration)?|docs?|documentation)\b/.test(text)) return false;
  return true;
}

/**
 * A direct request for text or instructions to hand off (for example
 * instructions for a new session) asks for a conversational deliverable, not
 * project work. It must stay an answer: creating a workstream parent and
 * documentation/tests/verification children loses the requested text.
 * Explicit file/code implementation wording still goes through classification.
 */
export function isDirectTextRequest(prompt: string): boolean {
  const text = prompt.replace(/\s+/g, ' ').trim().toLowerCase();
  if (!text) return false;
  const asksForText =
    /\b(?:write|draft|put\s+together|generate|compose|produce|prepare|give\s+me|show\s+me|create)\b[^.!?\n]{0,140}\b(?:text|instructions?|message|wording|prompt|handoff|hand-off|guidance|summary|answer|reply)\b/.test(text)
    || /\b(?:text|instructions?)\b[^.!?\n]{0,140}\b(?:for\s+(?:a\s+|the\s+)?(?:new\s+)?(?:yapa\s+)?(?:project\s+)?session|to\s+(?:hand\s+off|paste|give|send|follow|use)|that\s+(?:a|the)\s+(?:new\s+)?session)\b/.test(text);
  if (!asksForText) return false;
  const asksForFileOrCodeWork =
    /\b(?:implement|fix|refactor|code\s+change|edit\s+(?:the\s+|a\s+)?files?|modify\s+(?:the\s+|a\s+)?files?|write\s+(?:the\s+|a\s+)?(?:doc|docs|documentation|readme|file)|update\s+(?:the\s+|a\s+)?(?:doc|docs|documentation|readme|file)|add\s+(?:unit\s+|regression\s+)?tests?|test\s+suite|commit|pull\s+request|deploy|release|\.md\b|\.ts\b|docs?\/\S+)\b/.test(text);
  return !asksForFileOrCodeWork;
}

function parseJsonObject(raw: string): unknown {
  const text = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '');
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(text.slice(start, end + 1));
    throw new Error('flow router returned no JSON object');
  }
}

export function parseFlowRoute(raw: string): FlowRoute {
  const parsed = parseJsonObject(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('flow router returned a non-object');
  }
  const obj = parsed as Record<string, unknown>;
  const kind = obj.kind;
  if (kind !== 'answer' && kind !== 'change' && kind !== 'workstream') {
    throw new Error('flow router returned an unknown kind');
  }
  const out: FlowRoute = { kind };
  for (const key of ['title', 'value', 'acceptance', 'size_hint', 'non_goals', 'constraints', 'access', 'human_actions'] as const) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim()) out[key] = value.trim();
  }
  return out;
}

/** Classify a direct human prompt through the auxiliary LLM route. Throws on no route/bad output; callers fail open. */
export async function classifyFlowRequest(input: FlowRouterInput): Promise<FlowRoute> {
  if (!input.prompt.trim()) return { kind: 'answer' };
  if (isDirectTextRequest(input.prompt)) return { kind: 'answer' };
  if (input.activeGoal && isWorkflowInstruction(input.prompt)) return { kind: 'answer' };
  const raw = await callCurationLLM({
    messages: [
      { role: 'system', content: FLOW_ROUTER_SYSTEM_PROMPT },
      { role: 'user', content: buildFlowRouterPrompt(input) },
    ],
    temperature: 0,
    max_tokens: 1024,
    json_mode: true,
    purpose: 'flow_route',
  });
  return parseFlowRoute(raw);
}
