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

/**
 * Whether a new clause id carries a project prefix. Baseline clause ids are
 * one word plus a number (`SCOPE-2`); a project clause has an extra segment
 * (`YAPA-DATA-1`, `TEAM-SCOPE-1`) so its id alone shows it is not baseline.
 */
export function isPrefixedProjectClauseId(id: string): boolean {
  return /^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+){2,}$/.test(id);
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
