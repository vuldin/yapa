/**
 * Spec-change targets and clause-id rules that keep the baseline and a
 * project's own spec apart.
 *
 * A target is chosen when a spec-change request is created and recorded on
 * it; later steps read the recorded target rather than inferring it again.
 * Baseline-derived clauses are the clause ids of a project's revision 1
 * (origin `baseline`); a project revision may not add, change or remove them.
 * A project's own new clauses carry a project prefix instead of a
 * baseline-style `FAMILY-N` id.
 */

/** Where a spec change applies: a named project's own spec, or the built-in baseline. */
export type SpecChangeTarget = `project:${string}` | 'baseline';

/** The collection of YAPA itself; only this project may work a baseline-target change. */
export const YAPA_SELF_COLLECTION = 'project-yapa';

/** The reason a baseline target is refused outside project-yapa, or undefined when allowed. */
export function baselineTargetRefusal(project: string): string | undefined {
  if (project === YAPA_SELF_COLLECTION) return undefined;
  return `baseline spec changes (target: the default spec every new project copies) can only be created or worked from the ${YAPA_SELF_COLLECTION} session/collection, not ${project}; a baseline need raised elsewhere is recorded as a human-decision need`;
}

/** The target for a change to a named project's own spec. */
export function projectSpecChangeTarget(collection: string): SpecChangeTarget {
  return `project:${collection}`;
}

export function isSpecChangeTarget(value: unknown): value is SpecChangeTarget {
  if (value === 'baseline') return true;
  return typeof value === 'string'
    && value.startsWith('project:')
    && value.slice('project:'.length).trim().length > 0;
}

/** The project named by a `project:` target, or undefined for the baseline. */
export function targetProject(target: SpecChangeTarget): string | undefined {
  return target === 'baseline' ? undefined : target.slice('project:'.length);
}

/** Plain words for a target, used first in approval prompts, request titles and gate text. */
export function specChangeTargetPlainText(collection: string, target: SpecChangeTarget | string | undefined): string {
  if (target === 'baseline') return 'the default spec every new project copies';
  const named = typeof target === 'string' && target.startsWith('project:')
    ? target.slice('project:'.length)
    : collection;
  return named === 'project-yapa'
    ? "project-yapa's own spec (YAPA product contract)"
    : `${named}'s own spec`;
}

/** The target recorded on a request; legacy requests without one are treated as project targets. */
export function recordedSpecChangeTarget(request: unknown, collection: string): SpecChangeTarget {
  const target = request && typeof request === 'object' ? (request as { target?: unknown }).target : undefined;
  return isSpecChangeTarget(target) ? target : projectSpecChangeTarget(collection);
}

/** The first line of an approval prompt or change summary: the target in plain words. */
export function specChangeApprovalHeading(target: SpecChangeTarget, collection: string): string {
  const kind = target === 'baseline' ? 'YAPA baseline change' : 'YAPA spec approval';
  return `${kind} — target: ${specChangeTargetPlainText(collection, target)}`;
}

/** The request task title, target first. */
export function specChangeRequestTitle(collection: string, clauses: readonly string[], target: SpecChangeTarget): string {
  const list = clauses.join(', ');
  return target === 'baseline'
    ? `Change the baseline spec: ${list}`
    : `Revise ${collection}'s spec: ${list}`;
}

/**
 * Whether a new clause id carries a project prefix. Baseline clause ids are
 * one word plus a number (`SCOPE-2`); a project clause has an extra segment
 * (`YAPA-DATA-1`, `TEAM-SCOPE-1`) so its id alone shows it is not baseline.
 */
export function isPrefixedProjectClauseId(id: string): boolean {
  return /^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+){2,}$/.test(id);
}

/**
 * Whether a clause id is a baseline-style id (one word plus a number, e.g.
 * `SCOPE-3`), not a project-prefixed id (`YAPA-DATA-1`). Used for proposed new
 * clauses in a baseline-target spec-change batch.
 */
export function isBaselineStyleClauseId(id: string): boolean {
  return /^[A-Z][A-Z0-9]*-\d+$/.test(id) && !isPrefixedProjectClauseId(id);
}

/** The target a request gets when none is given: baseline only when every clause is baseline-derived. */
export function inferSpecChangeTarget(
  collection: string,
  clauses: readonly string[],
  baselineDerivedIds: readonly string[],
): SpecChangeTarget {
  if (clauses.length && clauses.every(id => baselineDerivedIds.includes(id))) return 'baseline';
  return projectSpecChangeTarget(collection);
}

/** Why a project-target request's clause list is not allowed, or undefined when it is fine. */
export function projectTargetClauseViolation(
  target: SpecChangeTarget,
  clauses: readonly string[],
  baselineDerivedIds: readonly string[],
): string | undefined {
  if (target === 'baseline') return undefined;
  const baseline = new Set(baselineDerivedIds);
  const touched = clauses.filter(id => baseline.has(id));
  if (!touched.length) return undefined;
  return `a project spec change request cannot revise baseline-derived clause(s) ${touched.join(', ')}: changing the baseline is a baseline change (use the baseline-change path), or a project may depart from it only through an explicit {overrides=<BASELINE-ID>} clause`;
}
