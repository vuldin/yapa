/**
 * Structured brief for a parent/workstream flow. The flow starts in the
 * `clarify` phase until these fields are present; YAPA asks the user only for
 * what is missing, and can extract the answers from the user's next message.
 */
import { callCurationLLM } from '../curation/provider.js';

export const FLOW_BRIEF_FIELDS = [
  'outcome',
  'acceptance',
  'non_goals',
  'constraints',
  'access',
  'human_actions',
] as const;
export type FlowBriefField = (typeof FLOW_BRIEF_FIELDS)[number];

export interface FlowBrief {
  /** The outcome the workstream should achieve. */
  outcome?: string;
  /** The check that proves the workstream is done. */
  acceptance?: string;
  /** Explicit scope exclusions. */
  non_goals?: string;
  /** Hard constraints/invariants (compatibility, dependencies, style). */
  constraints?: string;
  /** Access, credentials, services or test environment available/needed. */
  access?: string;
  /** Actions only a person may take (publish, deploy, spend, delete). */
  human_actions?: string;
}

export interface FlowBriefQuestion {
  field: FlowBriefField;
  question: string;
  /**
   * Optional multiple-choice answers for the question, with the recommended
   * answer first. The host's question card supplies the free-text answer
   * field; there is deliberately no "type my own answer" option here.
   */
  suggestions: FlowBriefSuggestedAnswer[];
}

export interface FlowBriefSuggestedAnswer {
  label: string;
  description?: string;
  recommended?: boolean;
}

/** Known plan details for the parent task a clarification question belongs to. */
export interface FlowBriefQuestionContext {
  /** The parent task being generated, when it already exists. */
  parentId?: string;
  /** Parent task title. */
  title?: string;
  /** Brief details already established for the parent. */
  brief?: FlowBrief;
}

const QUESTIONS: Record<FlowBriefField, string> = {
  outcome: 'What outcome should the workstream achieve?',
  acceptance: 'What check or evidence proves the workstream is done?',
  non_goals: 'What is explicitly out of scope?',
  constraints: 'What constraints or invariants must hold (compatibility, dependencies, style)?',
  access: 'What access, credentials, services or test environment is available or needed (or that none is needed)?',
  human_actions: 'What may only a person do (publish, deploy, spend, delete), and where should I stop and ask?',
};

const SUGGESTIONS: Record<FlowBriefField, FlowBriefSuggestedAnswer[]> = {
  outcome: [
    {
      label: 'Keep the requested outcome (Recommended)',
      description: 'Use the outcome already described for this workstream.',
      recommended: true,
    },
    {
      label: 'Narrow the outcome to the smallest useful result',
      description: 'Reduce to the smallest deliverable that still satisfies the request.',
    },
  ],
  acceptance: [
    {
      label: 'Verify the requested outcome with recorded evidence (Recommended)',
      description: 'Run the relevant checks and record the evidence on the workstream children.',
      recommended: true,
    },
    {
      label: 'Verify with the project tests and an independent review',
      description: 'Use the repository test suite and a review of the combined diff as the evidence.',
    },
  ],
  non_goals: [
    {
      label: 'Keep to the request; no unrelated scope (Recommended)',
      description: 'Exclude unrelated features and changes beyond the requested work.',
      recommended: true,
    },
    {
      label: 'Only the listed tasks and their direct follow-ups',
      description: 'Limit the workstream to the tasks named in the request and their direct follow-ups.',
    },
  ],
  constraints: [
    {
      label: 'Follow project conventions and rules (Recommended)',
      description: 'Use the repository instructions, build and test commands, and lifecycle rules.',
      recommended: true,
    },
    {
      label: 'Follow conventions and add no new dependencies',
      description: 'Keep to existing dependencies and tooling.',
    },
  ],
  access: [
    {
      label: 'Use the existing local workspace and tools (Recommended)',
      description: 'Use the current session checkout, local store, and installed tools.',
      recommended: true,
    },
    {
      label: 'Local only; stop before remote actions',
      description: 'Work locally and ask before pushes, pull requests, or remote service calls.',
    },
  ],
  human_actions: [
    {
      label: 'Stop for actions reserved to a person (Recommended)',
      description: 'Ask before spec changes, releases, protected-path merges, deleting shared data or dirty worktrees, spending money, or external commitments.',
      recommended: true,
    },
    {
      label: 'Ask before any publish, delete, spend, or spec change',
      description: 'Use a narrow human-only boundary for those actions.',
    },
  ],
};

const QUESTION_CONTEXT_LABELS: Record<FlowBriefField, string> = {
  outcome: 'outcome',
  acceptance: 'acceptance',
  non_goals: 'non-goals',
  constraints: 'constraints',
  access: 'access',
  human_actions: 'human actions',
};

const QUESTION_CONTEXT_MAX = 160;

function clipQuestionContext(value: string, max = QUESTION_CONTEXT_MAX): string {
  const clean = value.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** One sentence stating the question serves parent-task generation and naming the known plan details. */
function questionContextSentence(context: FlowBriefQuestionContext): string {
  const target = [
    context.parentId ? `parent task ${context.parentId}` : 'parent task',
    context.title ? `"${clipQuestionContext(context.title, 120)}"` : '',
  ].filter(Boolean).join(' ');
  const known = FLOW_BRIEF_FIELDS.filter(field => {
    const value = context.brief?.[field];
    return typeof value === 'string' && value.trim().length > 0;
  }).map(field => `${QUESTION_CONTEXT_LABELS[field]}: "${clipQuestionContext(context.brief![field]!)}"`);
  const plan = known.length ? ` Already known for the plan — ${known.join('; ')}.` : '';
  return `Part of generating the ${target}.${plan}`;
}

export function normalizeFlowBrief(input: unknown): FlowBrief {
  const out: FlowBrief = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  const obj = input as Record<string, unknown>;
  for (const field of FLOW_BRIEF_FIELDS) {
    const value = obj[field];
    if (typeof value === 'string' && value.trim()) out[field] = value.trim();
  }
  return out;
}

export function missingBriefFields(brief: FlowBrief | null | undefined): FlowBriefField[] {
  return FLOW_BRIEF_FIELDS.filter(field => {
    const value = brief?.[field];
    return typeof value !== 'string' || !value.trim();
  });
}

export function briefQuestionsFor(
  fields: readonly FlowBriefField[],
  context?: FlowBriefQuestionContext,
): FlowBriefQuestion[] {
  const prefix = context ? questionContextSentence(context) : '';
  return fields.map(field => ({
    field,
    question: prefix ? `${prefix} ${QUESTIONS[field]}` : QUESTIONS[field],
    suggestions: SUGGESTIONS[field].map(option => ({ ...option })),
  }));
}

function parseJsonObject(raw: string): Record<string, unknown> {
  const text = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '');
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      const parsed = JSON.parse(text.slice(start, end + 1));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    }
  }
  throw new Error('flow brief answer extraction returned no JSON object');
}

export function parseBriefAnswers(raw: string, fields: readonly FlowBriefField[]): Partial<FlowBrief> {
  const obj = parseJsonObject(raw);
  const out: Partial<FlowBrief> = {};
  for (const field of fields) {
    const value = obj[field];
    if (typeof value === 'string' && value.trim()) out[field] = value.trim();
  }
  return out;
}

export function buildBriefAnswerPrompt(input: {
  prompt: string;
  brief: FlowBrief;
  missing: readonly FlowBriefField[];
  collection?: string;
}): string {
  const questions = briefQuestionsFor(input.missing)
    .map(q => `- ${q.field}: ${q.question}`)
    .join('\n');
  return [
    input.collection ? `Collection: ${input.collection}` : '',
    `Current brief (already known):\n${JSON.stringify(input.brief)}`,
    `Open questions (extract answers for these only):\n${questions}`,
    `The user's latest message:\n${input.prompt.slice(0, 6000)}`,
  ].filter(Boolean).join('\n\n');
}

export const BRIEF_ANSWER_SYSTEM_PROMPT = `You extract answers to YAPA's clarification questions from a user's latest message. Return valid JSON only, with no commentary or markdown fences.

The JSON object may contain only fields the user actually answered, as concise strings using the field names from the open questions (outcome, acceptance, non_goals, constraints, access, human_actions). Omit every field the message does not answer. Do not invent or guess answers; if the user says to use defaults, choose only the safe defaults already implied by the current brief, otherwise omit the field.`;

/** Extract answers for only the still-missing brief fields. Throws on no route/bad output; callers fail open. */
export async function extractFlowBriefAnswers(input: {
  prompt: string;
  brief: FlowBrief;
  missing: readonly FlowBriefField[];
  collection?: string;
}): Promise<Partial<FlowBrief>> {
  if (!input.prompt.trim() || !input.missing.length) return {};
  const raw = await callCurationLLM({
    messages: [
      { role: 'system', content: BRIEF_ANSWER_SYSTEM_PROMPT },
      { role: 'user', content: buildBriefAnswerPrompt(input) },
    ],
    temperature: 0,
    max_tokens: 1024,
    json_mode: true,
    purpose: 'flow_brief',
  });
  return parseBriefAnswers(raw, input.missing);
}
