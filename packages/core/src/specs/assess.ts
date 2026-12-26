import { callCurationLLM } from '../curation/provider.js';
import {
  TASK_SPEC_CHECK_OUTCOMES,
  validateTaskSpecCheck,
  type TaskSpecCheck,
  type TaskSpecCheckOutcome,
  type TaskSpecGate,
} from './admission.js';
import { getActiveProjectSpec, type ProjectSpecRevision } from './store.js';
import { applySpecClauseEdits, generatedClauseEditsChange, readSpecClauseEdits, type SpecClauseEdit } from './edit.js';

/**
 * A safety net against a hung call, not a latency target: a large gateway
 * model writing the JSON rationale took ~10 s (2026-12-17, adp/claude-opus-5-5),
 * and a timeout records an unavailable check that blocks the task.
 */
export const SPEC_ASSESSMENT_TIMEOUT_MS = 45_000;
/** A structurally invalid or unknown-clause answer is retried once with the rejection as feedback. */
export const SPEC_ASSESSMENT_MAX_ATTEMPTS = 2;
/** Delay before a retried assessment; transient provider failures must not strand a task immediately. */
export const SPEC_ASSESSMENT_RETRY_BASE_MS = 250;

export const SPEC_ASSESSMENT_SYSTEM_PROMPT = `You perform YAPA's spec check for one proposed task. You do not approve the work or edit the spec; you report whether it fits the project's active specification revision. Return valid JSON only, no commentary or markdown fences.

Return exactly these keys:
- outcome: one of "conforms", "defect-fix", "auto-amendable", "needs-spec-change", "conflict", "unclear"
- clauses: array of one or more clause IDs copied exactly from the spec that support the decision; for "defect-fix", the clause(s) the fix restores
- revise: array of clause IDs copied exactly from the spec that the task would add, change or remove; use [] when none, and never list a clause only because it is cited as the basis of the decision
- edits: when outcome is "needs-spec-change" or "auto-amendable", the generated clause edits for the revise list; an array of objects with clause_id, action ("replace", "add" or "remove") and, except for remove, content. Carry exactly one edit for every clause in revise: "replace" supplies the complete replacement body (no clause heading), "add" supplies the full clause definition including its heading and authority marker, and "remove" supplies the clause id alone. Use [] when there is no revise list. These are proposed clause text, not a diff, and must not cover clauses outside revise. Every edit must actually change the spec: a replace body must differ from the clause's current body and must carry the new behavior the task needs; never copy the current clause unchanged. Applying the edits to the active revision must produce a different spec.
- rationale: one or two sentences explaining the decision and naming what the task would add, change, or preserve; for "defect-fix", name the current behavior that contradicts the restored clause(s)

Outcome meanings:
- conforms: the active spec permits or clearly delegates this work, and its externally visible behavior is already covered.
- defect-fix: the task only restores or enforces behavior that existing clauses already require and adds no new externally visible behavior; it needs no spec change.
- auto-amendable: the work needs a spec change, but an explicit spec clause pre-delegates that exact class of change to agents within stated limits; the task still waits for the revision.
- needs-spec-change: the work would add or change behavior, scope, interfaces, data categories or commitments not covered by the spec and not delegated; a human-approved revision is needed first.
- conflict: the work contradicts a protected clause or a stated non-goal; a person must decide whether to reject, reshape or revise the spec.
- unclear: the spec does not let you decide, or the task is too ambiguous to classify; do not guess.

Routing rule — ask these in order:
1. Does the task only restore what an existing clause already intends, or fix behavior that contradicts it? Then it is a defect fix: outcome "defect-fix", no spec change.
2. Is it a rule every managed project should follow about its own governance (how work is admitted, approved, evidenced or delegated)? Then it is a baseline change: outcome "needs-spec-change" (or "auto-amendable" only inside an explicit delegation), and "revise" names the baseline clause(s) that would change.
3. Is it new or changed behavior of YAPA the product (what YAPA does to, for or with projects)? Then it changes the project's own YAPA clauses: outcome "needs-spec-change" (or "auto-amendable"), and "revise" names those clause(s).
4. Is it about one project's own purpose, scope or commitments? Then it changes that project's spec the same way.
When the task could be read either as a defect fix or as new or changed product behavior and you cannot tell 1 from 3, choose "unclear" and state the question in the rationale; never guess "needs-spec-change".

Rules:
- Only cite clause IDs that literally appear in the spec. Never invent IDs.
- A markdown heading or section title is not a clause ID; use only the valid clause IDs listed in the user message.
- Keep clauses (the basis of the decision) and revise (the clauses the task would change) separate: citing a clause as the reason does not ask to revise it.
- A task that changes a documented interface, default or data-sharing scope beyond restoring an existing clause is "needs-spec-change" or "unclear", not "defect-fix".
- A "defect-fix" check must cite the clause or clauses whose intent the fix restores.
- A "defect-fix" check has an empty revise list; it asks for no spec change.
- Silence is not permission for new externally visible behavior.
- Internal implementation choices that preserve specified behavior conform (see IMPLEMENTATION-1 where present).
- Do not classify something as conforms merely because it is small, useful or uncontroversial.
- If the spec does not contain the clauses needed to judge, choose unclear or needs-spec-change rather than assuming.`;

export interface SpecAssessmentInput {
  collection: string;
  title: string;
  notes?: string;
  value?: string;
  acceptance?: string;
  non_goals?: string;
  tags?: string[];
  priority?: string;
  task_type?: string;
  /** A check already computed by the caller; validated against the active revision instead of calling a model. */
  check?: unknown;
}

export interface SpecAssessmentOptions {
  /** Injectable LLM caller for tests or a host override. */
  call?: typeof callCurationLLM;
  /** Upper bound for the assessment call; timeout means "no check", never "conforms". */
  timeoutMs?: number;
  /** Recorded as the check's assessor when the model produces it. */
  assessor?: string;
  /** Fixed time for deterministic tests. */
  now?: number;
  /** Override the retry backoff base (tests use 0). */
  retryDelayMs?: number;
}

export interface SpecAssessmentResult {
  /** False when the project has no active spec, so no check is needed. */
  applicable: boolean;
  revisionId?: string;
  check?: TaskSpecCheck;
  /** Exact clause edits generated with a spec-change check, when the model supplied valid ones. */
  generatedEdits?: SpecClauseEdit[];
  /** Named gate when no trustworthy check could be produced. */
  gate?: TaskSpecGate;
  reason?: string;
}

function clean(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function clip(text: string, max: number): string {
  const value = text.replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function parseObject(raw: string): Record<string, unknown> | undefined {
  const text = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  for (const candidate of [text, text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)]) {
    if (!candidate) continue;
    try {
      const value = JSON.parse(candidate);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch {
      // try the substring, then report that no trustworthy check was produced
    }
  }
  return undefined;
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

function taskPrompt(input: SpecAssessmentInput, spec: ProjectSpecRevision): string {
  const fields = [
    input.value ? `- value: ${clip(clean(input.value), 800)}` : '',
    input.acceptance ? `- acceptance: ${clip(clean(input.acceptance), 800)}` : '',
    input.non_goals ? `- non_goals: ${clip(clean(input.non_goals), 500)}` : '',
    input.task_type ? `- task_type: ${clean(input.task_type)}` : '',
    input.priority ? `- priority: ${clean(input.priority)}` : '',
    input.tags?.length ? `- tags: ${input.tags.join(', ')}` : '',
    clean(input.notes) ? `- notes: ${clip(clean(input.notes), 2500)}` : '',
  ].filter(Boolean).join('\n');
  return [
    `Active spec revision: ${spec.id}`,
    `Valid clause IDs (copy exactly; headings and section titles are not IDs): ${spec.clauses.map(c => c.id).join(', ')}`,
    `Spec content:\n${spec.content}`,
    `Proposed task title: ${clip(clean(input.title), 400)}`,
    fields ? `Task details:\n${fields}` : '',
    `Assess this task against the active spec. Return JSON with outcome, clauses, revise, edits and rationale only. `
      + 'When outcome is needs-spec-change or auto-amendable, edits must contain exactly one complete generated edit for every clause in revise; '
      + 'use an empty array when there is no revise list.',
  ].filter(Boolean).join('\n\n');
}

function unavailable(spec: ProjectSpecRevision, reason: string): SpecAssessmentResult {
  return { applicable: true, revisionId: spec.id, gate: 'spec-check', reason };
}

/**
 * Produce (but never persist) a spec check for a task candidate. Callers can
 * supply their own check; otherwise the auxiliary model is asked. Any
 * malformed, unverifiable or unavailable answer becomes an explicit
 * spec-check gate rather than a default `conforms`. This function does not
 * change task status and never publishes a spec revision.
 */
export async function assessTaskSpec(
  input: SpecAssessmentInput,
  options: SpecAssessmentOptions = {},
): Promise<SpecAssessmentResult> {
  const spec = await getActiveProjectSpec(input.collection);
  if (!spec) return { applicable: false };

  if (input.check != null) {
    const valid = validateTaskSpecCheck(input.check, spec);
    if (!valid.valid) return unavailable(spec, `supplied spec check is not valid for the active revision: ${valid.reason}`);
    return { applicable: true, revisionId: spec.id, check: input.check as TaskSpecCheck };
  }

  const call = options.call ?? callCurationLLM;
  const timeoutMs = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : SPEC_ASSESSMENT_TIMEOUT_MS;
  const clauseIds = spec.clauses.map(c => c.id).join(', ');
  let lastReason = 'automatic spec assessment returned no valid result';
  const retryDelayMs = options.retryDelayMs ?? SPEC_ASSESSMENT_RETRY_BASE_MS;
  for (let attempt = 0; attempt < SPEC_ASSESSMENT_MAX_ATTEMPTS; attempt++) {
    if (attempt > 0 && retryDelayMs > 0) {
      await new Promise<void>(resolve => setTimeout(resolve, retryDelayMs * 2 ** (attempt - 1)));
    }
    const retry = attempt === 0
      ? ''
      : `\n\nYour previous answer was rejected: ${clip(lastReason, 400)}. Return JSON again. Use only these clause IDs: ${clauseIds}. A markdown heading or section title is not a clause ID.`;
    try {
      const raw = await withTimeout(call({
        messages: [
          { role: 'system', content: SPEC_ASSESSMENT_SYSTEM_PROMPT },
          { role: 'user', content: `${taskPrompt(input, spec)}${retry}` },
        ],
        temperature: 0,
        max_tokens: 4096,
        json_mode: true,
        purpose: 'task_spec_check',
      }), timeoutMs);
      if (typeof raw !== 'string' || !raw.trim()) {
        lastReason = 'automatic spec assessment timed out or returned no text';
        continue;
      }

      const obj = parseObject(raw);
      if (!obj) {
        lastReason = 'automatic spec assessment returned no valid JSON object';
        continue;
      }
      const outcome = clean(obj.outcome);
      const rationale = clean(obj.rationale);
      const clauses = Array.isArray(obj.clauses) ? obj.clauses.map(clean).filter(Boolean) : [];
      const reviseRaw = obj.revise;
      if (reviseRaw !== undefined
        && (!Array.isArray(reviseRaw) || !reviseRaw.every(value => typeof value === 'string' && clean(value)))) {
        lastReason = 'automatic spec assessment was missing a valid revise list';
        continue;
      }
      const revise = Array.isArray(reviseRaw) ? [...new Set(reviseRaw.map(clean))] : [];
      if (!(TASK_SPEC_CHECK_OUTCOMES as readonly string[]).includes(outcome)
        || clauses.length === 0 || !rationale) {
        lastReason = 'automatic spec assessment was missing a valid outcome, clause IDs or rationale';
        continue;
      }
      const check: TaskSpecCheck = {
        revision: spec.id,
        outcome: outcome as TaskSpecCheckOutcome,
        clauses,
        ...(revise.length ? { revise } : {}),
        rationale,
        assessor: options.assessor?.trim() || 'aux-llm',
        assessed_at: options.now ?? Math.floor(Date.now() / 1000),
      };
      const valid = validateTaskSpecCheck(check, spec);
      if (!valid.valid) {
        lastReason = `automatic spec assessment was rejected: ${valid.reason}`;
        continue;
      }
      const editsRequired = (outcome === 'needs-spec-change' || outcome === 'auto-amendable') && revise.length > 0;
      let generatedEdits: SpecClauseEdit[] | undefined;
      let editFailure: string | undefined;
      if (editsRequired && obj.edits === undefined) {
        lastReason = `automatic spec assessment needs generated clause edits for ${revise.join(', ')}`;
        continue;
      }
      if (revise.length && obj.edits !== undefined) {
        const read = readSpecClauseEdits(obj.edits);
        if (read.ok) {
          const targets = new Set(revise);
          const covered = new Set(read.edits.map(edit => edit.clauseId));
          if (read.edits.length === targets.size && covered.size === targets.size && [...targets].every(id => covered.has(id))) {
            const applied = applySpecClauseEdits(spec.content, read.edits);
            if (applied.ok && generatedClauseEditsChange(spec.content, applied.content, read.edits)) {
              generatedEdits = read.edits;
            } else if (applied.ok) {
              editFailure = `automatic spec assessment returned generated clause edits that do not change the active spec for ${revise.join(', ')}`;
            }
          }
        }
        if (editsRequired && !generatedEdits) {
          lastReason = editFailure ?? `automatic spec assessment returned invalid generated clause edits for ${revise.join(', ')}`;
          continue;
        }
      }
      return {
        applicable: true,
        revisionId: spec.id,
        check,
        ...(generatedEdits ? { generatedEdits } : {}),
      };
    } catch (e) {
      // Treat a thrown provider error as transient for one retry: timeouts,
      // network failures and 429/5xx responses all arrive here, and the caller
      // may not have exposed a status code.
      lastReason = `automatic spec assessment unavailable: ${clip(e instanceof Error ? e.message : String(e), 240)}`;
      continue;
    }
  }
  return unavailable(spec, `${lastReason} (after ${SPEC_ASSESSMENT_MAX_ATTEMPTS} attempts; the task was left unchanged and admission can be retried)`);
}
