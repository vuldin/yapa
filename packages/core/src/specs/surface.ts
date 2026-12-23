/**
 * Read-only views shared by the MCP/CLI, DSH tools and the DSH task panel.
 *
 * These functions present the active spec and a task's recorded spec state;
 * they never admit work or produce a check. Admission itself stays in
 * admission.ts (and is enforced by updateTask).
 */
import {
  evaluateTaskSpecAdmission,
  isSpecExemptTask,
  isTaskSpecCheck,
  type TaskAdmissionGate,
  type TaskGateKind,
  type TaskSpecCheck,
  type TaskSpecCheckOutcome,
} from './admission.js';
import { parseSpecDocument } from './format.js';
import { parseProjectRules, type ProjectRule } from './rules.js';
import {
  getActiveProjectSpec,
  getProjectSpecHead,
  type ProjectSpecHead,
  type ProjectSpecRevision,
} from './store.js';

const TASK_GATE_KINDS: readonly TaskGateKind[] = [
  'spec-check', 'spec-change', 'human-decision', 'spec-clarity', 'definition-of-ready',
];

/** How a check outcome is shown to people; a defect-fix admission is shown as a fix. */
export function taskSpecOutcomeLabel(outcome: TaskSpecCheckOutcome | string | undefined): string {
  return outcome === 'defect-fix' ? 'fix (defect-fix)' : (outcome ?? 'unknown');
}

/** A clause as shown to a reader: stable id, title, authority and its text. */
export interface ProjectSpecClauseView {
  id: string;
  title: string;
  authority: string;
  /** Baseline clause id this clause overrides, when the marker is present. */
  overrides?: string;
  body: string;
}

/** The active revision and its clause metadata, without the write controls. */
export interface ProjectSpecReadView {
  project: string;
  revision: string;
  sequence: number;
  parentRevisionId?: string;
  createdAt: number;
  origin: string;
  authorityBasis: string;
  evidence?: string;
  approvalId?: string;
  delegationClauses?: string[];
  requestId?: string;
  contentHash: string;
  clauses: ProjectSpecClauseView[];
  /** Parsed `yapa-rules` blocks from this revision; empty when the spec has none. */
  rules: ProjectRule[];
  /** Why the rules block could not be parsed, when malformed; never silently dropped. */
  rulesError?: string;
  content: string;
}

/** Project a stored revision onto the public read-only view. */
export function projectSpecReadView(project: string, revision: ProjectSpecRevision): ProjectSpecReadView {
  const bodies = new Map(parseSpecDocument(revision.content).blocks.map(block => [block.id, block.body]));
  let rules: ProjectRule[] = [];
  let rulesError: string | undefined;
  try {
    rules = parseProjectRules(revision.content).rules;
  } catch (error) {
    rulesError = error instanceof Error ? error.message : String(error);
  }
  return {
    project,
    revision: revision.id,
    sequence: revision.sequence,
    ...(revision.parentRevisionId ? { parentRevisionId: revision.parentRevisionId } : {}),
    createdAt: revision.createdAt,
    origin: revision.origin,
    authorityBasis: revision.authorityBasis,
    ...(revision.evidence ? { evidence: revision.evidence } : {}),
    ...(revision.approvalId ? { approvalId: revision.approvalId } : {}),
    ...(revision.delegationClauses?.length ? { delegationClauses: [...revision.delegationClauses] } : {}),
    ...(revision.requestId ? { requestId: revision.requestId } : {}),
    contentHash: revision.contentHash,
    clauses: revision.clauses.map(clause => ({
      id: clause.id,
      title: clause.title,
      authority: clause.authority,
      ...(clause.overrides ? { overrides: clause.overrides } : {}),
      body: bodies.get(clause.id) ?? '',
    })),
    rules,
    ...(rulesError ? { rulesError } : {}),
    content: revision.content,
  };
}

/** The task's current spec facts, computed from its stored check and gate. */
export interface TaskSpecSurfaceView {
  /** False when the project has no spec, or the task is exempt from admission. */
  applicable: boolean;
  ready: boolean;
  /** The active revision the admission decision was made against. */
  revision?: string;
  check?: TaskSpecCheck;
  gate?: TaskAdmissionGate;
  reason?: string;
  /** A pending task created before the project first got its spec copy. */
  legacy?: boolean;
  /** A spec read failed; this is not the same as a project that has no spec. */
  unavailable?: TaskSpecUnavailable;
  /** Overrides in the active spec that touch clauses this check cites. */
  overrides?: TaskSpecClauseOverride[];
}

/** Which project-spec read failed while building a task view. */
export type TaskSpecUnavailableSource = 'spec-head' | 'active-spec';

/** A named failure to read project-spec state for display. */
export interface TaskSpecUnavailable {
  source: TaskSpecUnavailableSource;
  reason: string;
}

/** The spec facts read for a display surface, including a named read failure. */
export interface ProjectSpecDisplayRead {
  activeSpec: ProjectSpecRevision | null;
  head: ProjectSpecHead | null;
  unavailable?: TaskSpecUnavailable;
}

/** A local project clause overriding a baseline clause, for display next to checks. */
export interface TaskSpecClauseOverride {
  clause: string;
  by: string[];
}

/** The active spec's override clauses, keyed by the baseline clause they override. */
export function specClauseOverrides(activeSpec: ProjectSpecRevision | null | undefined): Map<string, string[]> {
  const map = new Map<string, string[]>();
  if (!activeSpec) return map;
  for (const block of parseSpecDocument(activeSpec.content).blocks) {
    if (!block.overrides) continue;
    const list = map.get(block.overrides) ?? [];
    list.push(block.id);
    map.set(block.overrides, list);
  }
  return map;
}

/** One clause id for display, naming the overriding clause when one applies. */
export function taskSpecClauseText(clause: string, overrides?: readonly TaskSpecClauseOverride[]): string {
  const by = overrides?.find(entry => entry.clause === clause)?.by;
  return by?.length ? `${clause} (overridden by ${by.join(', ')})` : clause;
}

/** A clause list for display, with override annotations. */
export function taskSpecClausesText(
  clauses: readonly string[] | undefined,
  overrides?: readonly TaskSpecClauseOverride[],
): string {
  return (clauses ?? []).map(clause => taskSpecClauseText(clause, overrides)).join(', ');
}

export interface TaskSpecSurfaceOptions {
  /** When the spec head was created; identifies pre-spec pending tasks for display. */
  headCreatedAt?: number;
  /** A failed spec read to show instead of treating the project as having no spec. */
  unavailable?: TaskSpecUnavailable;
}

function specReadReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Read the active spec and its head for a read-only task view. A project with
 * no spec head is pre-spec; a head or active revision that cannot be read is
 * reported as a named unavailable state, never as "no spec".
 */
export async function readProjectSpecForDisplay(project: string): Promise<ProjectSpecDisplayRead> {
  let head: ProjectSpecHead | null;
  try {
    head = await getProjectSpecHead(project);
  } catch (e) {
    return { activeSpec: null, head: null, unavailable: { source: 'spec-head', reason: specReadReason(e) } };
  }
  if (!head) return { activeSpec: null, head: null };
  let activeSpec: ProjectSpecRevision | null;
  try {
    activeSpec = await getActiveProjectSpec(project);
  } catch (e) {
    return { activeSpec: null, head, unavailable: { source: 'active-spec', reason: specReadReason(e) } };
  }
  if (!activeSpec) {
    return {
      activeSpec: null,
      head,
      unavailable: { source: 'active-spec', reason: 'the active spec revision was not readable' },
    };
  }
  return { activeSpec, head };
}

function checkView(value: unknown): TaskSpecCheck | undefined {
  if (!isTaskSpecCheck(value)) return undefined;
  return {
    revision: value.revision,
    outcome: value.outcome,
    clauses: [...value.clauses],
    ...(value.revise?.length ? { revise: [...value.revise] } : {}),
    rationale: value.rationale,
    assessor: value.assessor,
    assessed_at: value.assessed_at,
  };
}

function gateView(value: unknown): TaskAdmissionGate | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const gate = value as Record<string, unknown>;
  if (typeof gate.kind !== 'string' || !(TASK_GATE_KINDS as readonly string[]).includes(gate.kind)) return undefined;
  if (typeof gate.reason !== 'string' || !gate.reason.trim()) return undefined;
  if (gate.next_actor !== 'agent' && gate.next_actor !== 'human') return undefined;
  if (gate.target !== undefined && (typeof gate.target !== 'string' || !gate.target.trim())) return undefined;
  return {
    kind: gate.kind as TaskGateKind,
    reason: gate.reason,
    next_actor: gate.next_actor,
    ...(typeof gate.target === 'string' ? { target: gate.target } : {}),
  };
}

function defaultNextActor(gate: string | undefined): 'agent' | 'human' {
  return gate === 'human-decision' ? 'human' : 'agent';
}

/**
 * Present a task's spec check and its open gate. When the task has no stored
 * gate but the current check does not admit it, the admission decision is
 * shown in the same shape.
 */
export function taskSpecSurfaceView(
  metadata: Record<string, any> | undefined | null,
  activeSpec: ProjectSpecRevision | null | undefined,
  options: TaskSpecSurfaceOptions = {},
): TaskSpecSurfaceView {
  const check = checkView(metadata?.spec_check);
  const legacy = !isSpecExemptTask(metadata)
    && metadata?.status === 'pending'
    && metadata?.spec_check == null
    && options.headCreatedAt !== undefined
    && Number(metadata?.created_at ?? 0) < options.headCreatedAt;
  let gate = gateView(metadata?.spec_gate);
  if (options.unavailable) {
    // A failed read cannot prove admission. Keep any stored check/gate for
    // context, but fail closed and name the failure instead of presenting the
    // project as one with no spec.
    const exempt = isSpecExemptTask(metadata);
    return {
      applicable: !exempt,
      ready: exempt,
      ...(check ? { check } : {}),
      ...(gate ? { gate } : {}),
      reason: `project spec is unavailable: ${options.unavailable.reason}`,
      ...(legacy ? { legacy: true } : {}),
      unavailable: options.unavailable,
    };
  }
  let admission = isSpecExemptTask(metadata)
    ? { applicable: false, ready: true }
    : evaluateTaskSpecAdmission(metadata?.spec_check, activeSpec);
  if (gate && admission.applicable) {
    if (admission.ready) {
      // Only a definition-of-ready gate can still be live once the spec check
      // itself admits the task; other stored spec gates are stale.
      if (gate.kind !== 'definition-of-ready') gate = undefined;
    } else if (gate.kind !== admission.gate) {
      // A stale spec check would otherwise hide the stored spec-change gate
      // and the open batch it points at (the task is still waiting for that
      // change, not for the stale check itself).
      const staleSpecChange = admission.gate === 'spec-check' && gate.kind === 'spec-change' && !!gate.target;
      if (!staleSpecChange) gate = undefined;
    }
  }
  if (!gate && admission.applicable && !admission.ready) {
    gate = {
      kind: admission.gate ?? 'spec-check',
      reason: admission.reason ?? 'spec admission is required',
      next_actor: defaultNextActor(admission.gate),
    };
  }
  let overrides: TaskSpecClauseOverride[] | undefined;
  if (check && activeSpec) {
    const map = specClauseOverrides(activeSpec);
    const found = [...new Set(check.clauses)]
      .map(clause => ({ clause, by: map.get(clause) ?? [] }))
      .filter(entry => entry.by.length);
    if (found.length) overrides = found;
  }
  return {
    applicable: admission.applicable,
    ready: admission.ready,
    ...(admission.revision ? { revision: admission.revision } : {}),
    ...(check ? { check } : {}),
    ...(gate ? { gate } : {}),
    ...(admission.reason ? { reason: admission.reason } : {}),
    ...(legacy ? { legacy: true } : {}),
    ...(overrides ? { overrides } : {}),
  };
}
