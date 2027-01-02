import { getActiveProjectSpec, type ProjectSpecRevision } from './store.js';
import { isSpecChangeTarget, type SpecChangeTarget } from './target.js';
import { metadataList } from '../metadata-adapter.js';
import { isRestartVerificationTask } from '../tasks/restart-contract.js';

/** What a spec check may conclude about a task. */
export const TASK_SPEC_CHECK_OUTCOMES = [
  'conforms',
  'defect-fix',
  'auto-amendable',
  'needs-spec-change',
  'conflict',
  'unclear',
] as const;
export type TaskSpecCheckOutcome = (typeof TASK_SPEC_CHECK_OUTCOMES)[number];

/** Outcomes that admit a task to ready without a spec gate. */
export function isAdmittingTaskSpecOutcome(outcome: TaskSpecCheckOutcome): boolean {
  return outcome === 'conforms' || outcome === 'defect-fix';
}

export const TASK_SPEC_GATES = ['spec-check', 'spec-change', 'human-decision', 'spec-clarity'] as const;
export type TaskSpecGate = (typeof TASK_SPEC_GATES)[number];

/** Why a task is waiting outside the ready queue: spec work, a person, or its definition of ready. */
export type TaskGateKind = TaskSpecGate | 'definition-of-ready';

/** The concrete gate recorded on a task that is deliberately not ready. */
export interface TaskAdmissionGate {
  kind: TaskGateKind;
  reason: string;
  /** Who or what must act before this task can be admitted. */
  next_actor: 'agent' | 'human';
  /** The linked spec-change task or decision memory carrying the gate, when there is one. */
  target?: string;
}

/**
 * An internal work item that asks for a project-spec revision. Such tasks are
 * the gate, not work judged by the gate, so spec admission does not apply to
 * them.
 */
export interface SpecChangeRequest {
  revisionId: string;
  clauses: string[];
  /** Where the change applies: project:<collection> or the baseline. */
  target?: SpecChangeTarget;
  /**
   * The requested change expressed as a goal plus enough detail for an agent to
   * generate the revision against the currently active spec. Never a spec body
   * or a precomputed diff.
   */
  proposedChange?: string;
  /** The active spec revision that resolved this request; set only by publication. */
  publishedRevisionId?: string;
  /** When that revision was published. */
  publishedAt?: number;
  /** Set while a publication for this request is publishing/finalizing; mutations wait for it. */
  approvalInProgressAt?: number;
  /** Token of the publication attempt that owns the marker. */
  approvalOwner?: string;
  /** Process of the owner; ready liveness lets a retry recover after a crash. */
  approvalOwnerPid?: number;
  approvalOwnerHost?: string;
  /** Human approval record for an approved baseline batch (baseline target only). */
  baselineApprovalId?: string;
  /** Rollout choice a person approved for the baseline change. */
  baselineRollout?: 'not-offered' | 'offered';
  /** When a person approved the baseline batch. */
  baselineApprovedAt?: number;
}

/** A spec check recorded on a task, bound to the exact project-spec revision it assessed. */
export interface TaskSpecCheck {
  revision: string;
  outcome: TaskSpecCheckOutcome;
  /** Clause ids the check cites as its basis; for defect-fix, the clauses it restores. */
  clauses: string[];
  /** Clause ids the task would add, change or remove; separate from the cited `clauses`. */
  revise?: string[];
  rationale: string;
  assessor: string;
  assessed_at: number;
}

export interface TaskSpecAdmission {
  /** False when the project has no spec yet (or the task is exempt from admission). */
  applicable: boolean;
  ready: boolean;
  outcome?: TaskSpecCheckOutcome;
  gate?: TaskSpecGate;
  reason?: string;
  revision?: string;
}

/** A proposed task asked to enter ready without a valid current spec check. */
export class TaskSpecAdmissionError extends Error {
  readonly code = 'task_spec_admission';
  constructor(readonly gate: TaskSpecGate, readonly reason: string) {
    super(`Spec admission is not satisfied (${gate}): ${reason}`);
    this.name = 'TaskSpecAdmissionError';
  }
}

/** Structural validity of a recorded check. Semantic checks against a revision happen in evaluate. */
export function isTaskSpecCheck(value: unknown): value is TaskSpecCheck {
  if (!value || typeof value !== 'object') return false;
  const c = value as Record<string, any>;
  return typeof c.revision === 'string' && c.revision.trim().length > 0
    && typeof c.outcome === 'string' && (TASK_SPEC_CHECK_OUTCOMES as readonly string[]).includes(c.outcome)
    && Array.isArray(c.clauses) && c.clauses.length > 0
    && c.clauses.every((id: unknown) => typeof id === 'string' && id.trim().length > 0)
    && (c.revise === undefined
      || (Array.isArray(c.revise) && c.revise.every((id: unknown) => typeof id === 'string' && id.trim().length > 0)))
    && typeof c.rationale === 'string' && c.rationale.trim().length > 0
    && typeof c.assessor === 'string' && c.assessor.trim().length > 0
    && typeof c.assessed_at === 'number' && Number.isFinite(c.assessed_at) && c.assessed_at > 0;
}

/** A completed session-work ledger entry records history, not work to admit. */
export function isSupervisorLedger(metadata: Record<string, any>): boolean {
  return metadata.created_by_actor === 'supervisor' && metadataList(metadata.tags).includes('ledger');
}

/** Internal gate records and completed work ledgers are not judged against the project spec. */
export function isSpecExemptTask(metadata: Record<string, any> | undefined | null): boolean {
  return !!metadata && (
    metadata.program === true
    || isDecisionTask(metadata)
    || typeof metadata.review_of === 'string'
    || isRestartVerificationTask(metadata)
    || isSpecChangeRequestTask(metadata)
    || isSupervisorLedger(metadata)
  );
}

/** A task that carries a person's decision (YAPA-FLOW-1): a gate, not delivery work. */
export function isDecisionTask(metadata: Record<string, any> | undefined | null): boolean {
  const d = metadata?.decision_needed;
  return !!d
    && typeof d === 'object'
    && typeof d.question === 'string'
    && d.question.trim().length > 0
    && Array.isArray(d.options)
    && d.options.length >= 2;
}

export function isSpecChangeRequestTask(metadata: Record<string, any> | undefined | null): boolean {
  const request = metadata?.spec_change_request;
  return !!request
    && typeof request === 'object'
    && typeof request.revisionId === 'string'
    && request.revisionId.trim().length > 0
    && Array.isArray(request.clauses)
    && request.clauses.length > 0
    && request.clauses.every((clause: unknown) => typeof clause === 'string' && clause.trim().length > 0)
    && (request.target === undefined || isSpecChangeTarget(request.target));
}

/**
 * Decide whether a task's recorded check admits it to ready under the active
 * project spec. Missing, malformed, stale, unknown-clause or non-conforming
 * checks all stay out of ready; only `conforms` and `defect-fix` admit. The
 * caller must separately enforce the definition of ready and unresolved
 * work/decision gates.
 */
export function evaluateTaskSpecAdmission(
  check: unknown,
  activeSpec: ProjectSpecRevision | null | undefined,
): TaskSpecAdmission {
  if (!activeSpec) return { applicable: false, ready: true };
  const revision = activeSpec.id;
  if (check === undefined || check === null) {
    return {
      applicable: true, ready: false, gate: 'spec-check', revision,
      reason: `no spec check against active revision ${revision}`,
    };
  }
  if (!isTaskSpecCheck(check)) {
    return {
      applicable: true, ready: false, gate: 'spec-check', revision,
      reason: 'spec check is malformed or missing revision, outcome, clauses, rationale, assessor or assessed_at',
    };
  }
  const valid = validateTaskSpecCheck(check, activeSpec);
  if (!valid.valid) {
    return {
      applicable: true, ready: false, gate: 'spec-check', revision,
      outcome: check.outcome,
      reason: valid.reason,
    };
  }
  switch (check.outcome) {
    case 'conforms':
    case 'defect-fix':
      return { applicable: true, ready: true, outcome: check.outcome, revision };
    case 'auto-amendable':
      return {
        applicable: true, ready: false, gate: 'spec-change', outcome: check.outcome, revision,
        reason: 'spec change is required inside a delegation; publish the revision, then re-check the task',
      };
    case 'needs-spec-change':
      return {
        applicable: true, ready: false, gate: 'spec-change', outcome: check.outcome, revision,
        reason: 'spec change is required before this task can be admitted',
      };
    case 'conflict':
      return {
        applicable: true, ready: false, gate: 'human-decision', outcome: check.outcome, revision,
        reason: 'spec check conflicts with the active spec; a person must decide how to proceed',
      };
    case 'unclear':
      return {
        applicable: true, ready: false, gate: 'spec-clarity', outcome: check.outcome, revision,
        reason: `spec check cannot decide conformance: ${check.rationale} Clarify the task scope (for example in value, notes or non_goals: is this verification of existing behavior or new behavior?) or revise the spec, then re-check.`,
      };
  }
}

/**
 * Validate that a candidate check is well-formed, names clauses that exist in
 * the active revision, and was made against that exact revision. Outcomes
 * other than `conforms` are valid checks too; they simply do not admit work.
 */
export function validateTaskSpecCheck(
  check: unknown,
  activeSpec: ProjectSpecRevision,
): { valid: true } | { valid: false; reason: string } {
  if (!isTaskSpecCheck(check)) {
    return { valid: false, reason: 'spec check is malformed or missing revision, outcome, clauses, rationale, assessor or assessed_at' };
  }
  if (check.revision !== activeSpec.id) {
    return { valid: false, reason: `spec check is for revision ${check.revision}, but active spec revision is ${activeSpec.id}` };
  }
  const known = new Set(activeSpec.clauses.map(c => c.id));
  const unknown = check.clauses.filter(id => !known.has(id));
  if (unknown.length) {
    return { valid: false, reason: `spec check cites unknown clause${unknown.length === 1 ? '' : 's'} ${unknown.join(', ')}` };
  }
  const revise = check.revise ?? [];
  const unknownRevise = revise.filter(id => !known.has(id));
  if (unknownRevise.length) {
    return { valid: false, reason: `spec check revise list names unknown clause${unknownRevise.length === 1 ? '' : 's'} ${unknownRevise.join(', ')}` };
  }
  if (check.outcome === 'defect-fix' && revise.length) {
    return { valid: false, reason: 'a defect-fix check cannot propose revising clauses (revise must be empty)' };
  }
  return { valid: true };
}

/** The task's admission decision against the project's active spec, if any. */
export async function taskSpecAdmission(collection: string, metadata: Record<string, any>): Promise<TaskSpecAdmission> {
  if (isSpecExemptTask(metadata)) return { applicable: false, ready: true };
  const activeSpec = await getActiveProjectSpec(collection);
  return evaluateTaskSpecAdmission(metadata.spec_check, activeSpec);
}

export async function assertTaskSpecAdmission(collection: string, metadata: Record<string, any>): Promise<void> {
  const admission = await taskSpecAdmission(collection, metadata);
  if (admission.applicable && !admission.ready) {
    throw new TaskSpecAdmissionError(admission.gate ?? 'spec-check', admission.reason ?? 'spec admission is not satisfied');
  }
}

/**
 * Enforce admission again when someone tries to start work on a task. Claiming
 * refreshes a missing, stale or non-conforming check; this guard closes the
 * bypass once that refresh has had its chance, both before and under the lock.
 */
export async function assertTaskSpecAdmissionForWork(collection: string, metadata: Record<string, any>): Promise<void> {
  const admission = await taskSpecAdmission(collection, metadata);
  if (!admission.applicable || admission.ready) return;
  throw new TaskSpecAdmissionError(admission.gate ?? 'spec-check', admission.reason ?? 'spec admission is not satisfied');
}
