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
}

export const FLOW_ROUTER_PROMPT_VERSION = 'v1';

export const FLOW_ROUTER_SYSTEM_PROMPT = `You route a direct human request in a working session into a standard flow. Return valid JSON only, no commentary and no markdown fences.

Choose exactly one kind:
- "answer": a question, explanation, discussion, acknowledgement, continuation/answer to an existing flow, or anything with no new deliverable work. Do not create tasks for these.
- "change": a bounded change, bug fix, small feature or focused investigation that one task (about a day or less) can complete.
- "workstream": a broad, multi-deliverable effort (for example simplify a project, overhaul or migrate a subsystem, rework several features), or an explicit request for a program/workstream. It will get a parent plus documentation, tests and verification children, so do not use it for a single small change.

If an ACTIVE FLOW is given, a prompt that answers or continues it is "answer" unless the person clearly asks for a new deliverable or a new workstream.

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
    `Request:\n${clip(input.prompt, 6000)}`,
  ].filter(Boolean);
  return parts.join('\n\n');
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
