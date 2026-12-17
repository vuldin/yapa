/**
 * Complete a proposed task's definition of ready at creation time so the task
 * card can be reviewed and accepted without a separate editing round trip.
 *
 * Recommendations come from the existing auxiliary LLM infrastructure when it
 * is available, but creation never depends on it: every path falls back to a
 * deterministic, reviewable value for missing required fields.
 */
import { callCurationLLM } from '../curation/provider.js';
import {
  missingDefinitionOfReady, missingExperimentDefinition,
} from './status.js';

export interface ReadyFieldInput {
  title: string;
  notes?: string;
  priority?: string;
  tags?: string[];
  task_type?: string;
  value?: string;
  acceptance?: string;
  size_hint?: string;
  non_goals?: string;
  hypothesis?: string;
  discard_criteria?: string;
}

export interface ReadyFields {
  value: string;
  acceptance: string;
  size_hint: string;
  non_goals?: string;
  hypothesis?: string;
  discard_criteria?: string;
}

export interface ReadyFieldsOptions {
  /** Injectable LLM caller, for tests or a host override. */
  call?: typeof callCurationLLM;
  /** Upper bound on the auxiliary call; failure/timeout uses the deterministic fallback. */
  timeoutMs?: number;
}

/**
 * Upper bound on one suggestion call so task creation never waits
 * indefinitely. Sized for large gateway models, not fast local ones; on
 * timeout the deterministic fallback is used.
 */
export const READY_FIELDS_TIMEOUT_MS = 30_000;

export const READY_FIELDS_SYSTEM_PROMPT = `You fill in the definition of ready for a newly proposed YAPA task so a person can verify it in the task card. Return valid JSON only, no commentary or markdown fences.

Given the task title, notes, priority, tags and existing fields, return a JSON object containing only the requested missing fields. Each value is a non-empty string specific to this task:
- value: the concrete problem or why the work is worth doing (1-2 sentences)
- acceptance: the check that proves the work is done (1-2 sentences)
- size_hint: a small estimate, e.g. "<= 0.5 day" or "<= 1 day"
- hypothesis: for an experiment, what the spike tests
- discard_criteria: for an experiment, when to stop or reject it

Do not invent unrelated scope, do not claim the work is already done, and do not return fields that were not requested.`;

function clean(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function clip(text: string, max: number): string {
  const value = text.replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function missingFields(input: ReadyFieldInput): string[] {
  const meta = {
    value: input.value,
    acceptance: input.acceptance,
    size_hint: input.size_hint,
    task_type: input.task_type,
    hypothesis: input.hypothesis,
    discard_criteria: input.discard_criteria,
  };
  return [...new Set([...missingDefinitionOfReady(meta), ...missingExperimentDefinition(meta)])];
}

function noteSummary(notes: string | undefined): string | undefined {
  const text = clean(notes);
  if (!text) return undefined;
  const paragraphs = text.split(/\n{2,}/).map(paragraph => paragraph.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const useful = paragraphs.find(paragraph =>
    !/^(\(|Discovered by capture|Source memory:|Tracked by the task supervisor|Session work tracked)/i.test(paragraph));
  return useful ? clip(useful, 400) : undefined;
}

/** Deterministic, reviewable values for any missing definition-of-ready fields. */
export function fillReadyFieldsDeterministic(input: ReadyFieldInput): ReadyFields {
  const title = clip(clean(input.title), 160) || 'this task';
  const summary = noteSummary(input.notes);
  const value = clean(input.value) || summary || `Complete the work described by "${title}".`;
  const acceptance = clean(input.acceptance)
    || `The work described by "${title}" is complete and verified, with the relevant checks passing.`;
  const size_hint = clean(input.size_hint) || '<= 1 day';
  const non_goals = clean(input.non_goals);
  const experiment = clean(input.task_type) === 'experiment';
  const hypothesis = clean(input.hypothesis)
    || (experiment ? `Test whether the approach described by "${title}" achieves its intended outcome.` : '');
  const discard_criteria = clean(input.discard_criteria)
    || (experiment ? 'Stop or reject the spike if the evidence does not support the hypothesis or it exceeds its size hint.' : '');
  return {
    value,
    acceptance,
    size_hint,
    ...(non_goals ? { non_goals } : {}),
    ...(hypothesis ? { hypothesis } : {}),
    ...(discard_criteria ? { discard_criteria } : {}),
  };
}

function parseObject(raw: string): Record<string, unknown> | undefined {
  const text = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  for (const candidate of [text, text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)]) {
    if (!candidate) continue;
    try {
      const value = JSON.parse(candidate);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch {
      // try the substring or fall through to the deterministic fallback
    }
  }
  return undefined;
}

function parsedSuggestions(raw: string, missing: readonly string[]): Partial<ReadyFieldInput> {
  const obj = parseObject(raw);
  if (!obj) return {};
  const out: Partial<ReadyFieldInput> = {};
  for (const key of ['value', 'acceptance', 'size_hint', 'hypothesis', 'discard_criteria'] as const) {
    if (!missing.includes(key)) continue;
    const value = clean(obj[key]);
    if (value) out[key] = clip(value, key === 'size_hint' ? 120 : 800);
  }
  return out;
}

async function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
        if (typeof (timer as any).unref === 'function') (timer as any).unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function readyFieldsPrompt(input: ReadyFieldInput, missing: readonly string[]): string {
  const present = [
    input.value ? `- value: ${clip(clean(input.value), 600)}` : '',
    input.acceptance ? `- acceptance: ${clip(clean(input.acceptance), 600)}` : '',
    input.size_hint ? `- size_hint: ${clip(clean(input.size_hint), 120)}` : '',
    input.non_goals ? `- non_goals: ${clip(clean(input.non_goals), 400)}` : '',
    input.hypothesis ? `- hypothesis: ${clip(clean(input.hypothesis), 400)}` : '',
    input.discard_criteria ? `- discard_criteria: ${clip(clean(input.discard_criteria), 400)}` : '',
  ].filter(Boolean).join('\n');
  return [
    `Task title: ${clip(clean(input.title), 300)}`,
    input.task_type ? `Task type: ${clean(input.task_type)}` : '',
    input.priority ? `Priority: ${clean(input.priority)}` : '',
    input.tags?.length ? `Tags: ${input.tags.join(', ')}` : '',
    present ? `Existing fields:\n${present}` : '',
    clean(input.notes) ? `Notes:\n${clip(clean(input.notes), 1800)}` : '',
    `Missing fields to fill: ${missing.join(', ')}`,
    `Return JSON with only these keys: ${missing.join(', ')}.`,
  ].filter(Boolean).join('\n\n');
}

/**
 * Fill missing definition-of-ready fields, preferring auxiliary-LLM
 * suggestions and falling back deterministically on any failure or timeout.
 * Explicit caller-provided fields are never overwritten.
 */
export async function completeProposedReadyFields(
  input: ReadyFieldInput,
  options: ReadyFieldsOptions = {},
): Promise<ReadyFields> {
  const missing = missingFields(input);
  if (!missing.length) return fillReadyFieldsDeterministic(input);
  let suggestion: Partial<ReadyFieldInput> = {};
  try {
    const call = options.call ?? callCurationLLM;
    const raw = await withTimeout(call({
      messages: [
        { role: 'system', content: READY_FIELDS_SYSTEM_PROMPT },
        { role: 'user', content: readyFieldsPrompt(input, missing) },
      ],
      temperature: 0,
      max_tokens: 700,
      json_mode: true,
      purpose: 'proposed_task_ready_fields',
    }), options.timeoutMs ?? READY_FIELDS_TIMEOUT_MS);
    if (typeof raw === 'string') suggestion = parsedSuggestions(raw, missing);
  } catch {
    // No aux route/credentials or a failed call: use the deterministic fallback.
  }
  return fillReadyFieldsDeterministic({ ...input, ...suggestion });
}
