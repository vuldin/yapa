/**
 * Authorization policy for project-spec revisions.
 *
 * A human-approved revision is the only lane that can change protected
 * clauses, authority markers, scope/non-goals, the permission map, the
 * approval framework or delegation definitions. Agents may publish only
 * within an existing clause a human explicitly marked `agent-delegated`, or
 * maintain existing `generated`/`editorial` content. They cannot add,
 * remove or re-title clauses, change an authority marker, touch non-clause
 * prose, or touch a protected clause even when it is marked delegated.
 *
 * This module is pure content analysis. Human approval records and the
 * revision store enforce the human lane.
 */
import { parseSpecDocument, ProjectSpecFormatError } from './format.js';
import { isPrefixedProjectClauseId } from './target.js';

export const AGENT_SPEC_REVISION_ORIGINS = ['agent-delegated', 'generated', 'editorial'] as const;
export type AgentSpecRevisionOrigin = (typeof AGENT_SPEC_REVISION_ORIGINS)[number];

/**
 * Identity classes that cannot be delegated to an agent. They cover the
 * project purpose, scope/non-goals, the permission map, the approval and
 * admission framework, conflicts, and delegations themselves.
 */
export const PROTECTED_SPEC_CLAUSE_PREFIXES = [
  'PURPOSE', 'SCOPE', 'NONGOAL', 'NONGOALS', 'AUTHORITY', 'DELEGATION', 'CHANGE', 'PERMISSION', 'PERMISSIONS', 'APPROVAL', 'ADMISSION', 'CONFLICT', 'PROTECTED',
] as const;

export function isProtectedSpecClauseId(id: string): boolean {
  const prefix = id.split('-')[0]?.toUpperCase() ?? '';
  return (PROTECTED_SPEC_CLAUSE_PREFIXES as readonly string[]).includes(prefix);
}

export type SpecChangeDenialReason =
  | 'unknown-lane'
  | 'structural-change'
  | 'authority-change'
  | 'protected-clause'
  | 'not-delegated'
  | 'no-change';

export class SpecChangeAuthorizationError extends Error {
  readonly code = 'spec_change_denied';
  constructor(
    message: string,
    readonly reason: SpecChangeDenialReason,
    readonly clauseIds: string[] = [],
  ) {
    super(message);
    this.name = 'SpecChangeAuthorizationError';
  }
}

export interface SpecRevisionAnalysis {
  changedClauseIds: string[];
  addedClauseIds: string[];
  removedClauseIds: string[];
  authorityChangedClauseIds: string[];
  titleChangedClauseIds: string[];
  overridesChangedClauseIds: string[];
  nonClauseChanged: boolean;
}

/** Describe what a new revision changes relative to its parent content. */
export function analyzeSpecRevision(parentContent: string, nextContent: string): SpecRevisionAnalysis {
  const before = parseSpecDocument(parentContent);
  const after = parseSpecDocument(nextContent);
  const old = new Map(before.blocks.map(block => [block.id, block]));
  const fresh = new Map(after.blocks.map(block => [block.id, block]));

  const addedClauseIds = after.blocks.filter(block => !old.has(block.id)).map(block => block.id);
  const removedClauseIds = before.blocks.filter(block => !fresh.has(block.id)).map(block => block.id);
  const changedClauseIds: string[] = [];
  const authorityChangedClauseIds: string[] = [];
  const titleChangedClauseIds: string[] = [];
  const overridesChangedClauseIds: string[] = [];
  for (const block of after.blocks) {
    const prior = old.get(block.id);
    if (!prior) continue;
    const authorityChanged = prior.authority !== block.authority;
    const titleChanged = prior.title !== block.title;
    const overridesChanged = (prior.overrides ?? undefined) !== (block.overrides ?? undefined);
    if (authorityChanged || titleChanged || overridesChanged || prior.body !== block.body) changedClauseIds.push(block.id);
    if (authorityChanged) authorityChangedClauseIds.push(block.id);
    if (titleChanged) titleChangedClauseIds.push(block.id);
    if (overridesChanged) overridesChangedClauseIds.push(block.id);
  }
  return {
    changedClauseIds,
    addedClauseIds,
    removedClauseIds,
    authorityChangedClauseIds,
    titleChangedClauseIds,
    overridesChangedClauseIds,
    nonClauseChanged: before.nonClauseContent !== after.nonClauseContent,
  };
}

export type ProjectRevisionIssueReason = 'baseline-clause' | 'unprefixed-clause';

export interface ProjectRevisionIssue {
  reason: ProjectRevisionIssueReason;
  clauseIds: string[];
}

/** The message shown when a project revision touches a baseline clause or adds an unprefixed clause. */
export function projectRevisionIssueMessage(issue: ProjectRevisionIssue): string {
  const list = issue.clauseIds.join(', ');
  if (issue.reason === 'baseline-clause') {
    return `a project revision cannot add, change or remove baseline-derived clause(s) ${list}: the baseline is YAPA product code and changes through the baseline-change path (edit the baseline and bump its version on the owner's decision); a project may depart from a baseline clause only through an explicit {overrides=<BASELINE-ID>} clause`;
  }
  return `new clause id(s) ${list} in a project revision must carry a project prefix (for example YAPA-...); unprefixed clause ids belong to the baseline`;
}

/**
 * Check a candidate project revision against the project's baseline-derived
 * clauses and the project-prefix rule. Pure content analysis; the store calls
 * this for every project revision before publishing it.
 */
export function checkProjectRevisionContent(
  parentContent: string,
  nextContent: string,
  baselineDerivedClauseIds: readonly string[],
): ProjectRevisionIssue[] {
  const analysis = analyzeSpecRevision(parentContent, nextContent);
  const baseline = new Set(baselineDerivedClauseIds);
  const touched = [...new Set([
    ...analysis.addedClauseIds,
    ...analysis.changedClauseIds,
    ...analysis.removedClauseIds,
  ])].filter(id => baseline.has(id));
  const unprefixed = analysis.addedClauseIds.filter(id => !baseline.has(id) && !isPrefixedProjectClauseId(id));
  const issues: ProjectRevisionIssue[] = [];
  if (touched.length) issues.push({ reason: 'baseline-clause', clauseIds: touched });
  if (unprefixed.length) issues.push({ reason: 'unprefixed-clause', clauseIds: unprefixed });
  return issues;
}

export type SpecOverrideIssueReason =
  | 'override-unknown-baseline'
  | 'override-not-human-only'
  | 'override-not-human-approved';

export interface SpecOverrideIssue {
  reason: SpecOverrideIssueReason;
  clauseIds: string[];
  overrideIds: string[];
}

/** The message shown when a project clause's override marker is invalid. */
export function specOverrideIssueMessage(issue: SpecOverrideIssue): string {
  const clauses = issue.clauseIds.join(', ');
  if (issue.reason === 'override-unknown-baseline') {
    return `override clause(s) ${clauses} must name an existing baseline-derived clause; ${issue.overrideIds.join(', ') || '(none)'} is not one in this project's revision 1`;
  }
  if (issue.reason === 'override-not-human-only') {
    return `override clause(s) ${clauses} must be marked {authority=human-only}`;
  }
  return `only a human-approved project revision may add or change override clause(s) ${clauses}`;
}

/**
 * Check the override markers in a candidate project revision. Pure content
 * analysis; the store calls this for every project revision before publishing.
 * An override clause must be human-only and must name an existing
 * baseline-derived clause, and only a human-approved revision may add or
 * change an override marker.
 */
export function checkSpecOverrides(
  parentContent: string,
  nextContent: string,
  baselineDerivedClauseIds: readonly string[],
  origin: string,
): SpecOverrideIssue[] {
  const before = parseSpecDocument(parentContent);
  const after = parseSpecDocument(nextContent);
  const baseline = new Set(baselineDerivedClauseIds);
  const unknown: string[] = [];
  const unknownTargets: string[] = [];
  const notHumanOnly: string[] = [];
  for (const block of after.blocks) {
    if (!block.overrides) continue;
    if (!baseline.has(block.overrides)) {
      unknown.push(block.id);
      unknownTargets.push(block.overrides);
    }
    if (block.authority !== 'human-only') notHumanOnly.push(block.id);
  }
  const analysis = analyzeSpecRevision(parentContent, nextContent);
  const old = new Map(before.blocks.map(block => [block.id, block]));
  const fresh = new Map(after.blocks.map(block => [block.id, block]));
  const changed = new Set([
    ...analysis.addedClauseIds,
    ...analysis.changedClauseIds,
    ...analysis.removedClauseIds,
  ]);
  const overrideTouched = [...changed].filter(id => old.get(id)?.overrides || fresh.get(id)?.overrides);
  const issues: SpecOverrideIssue[] = [];
  if (unknown.length) issues.push({ reason: 'override-unknown-baseline', clauseIds: unknown, overrideIds: unknownTargets });
  if (notHumanOnly.length) issues.push({ reason: 'override-not-human-only', clauseIds: notHumanOnly, overrideIds: [] });
  if (overrideTouched.length && origin !== 'human-approved') {
    issues.push({ reason: 'override-not-human-approved', clauseIds: overrideTouched, overrideIds: [] });
  }
  return issues;
}

/** A baseline-upgrade offer: differing baseline clauses and any override conflicts. */
export interface BaselineUpgradeOffer {
  /** Baseline clauses that differ between the project's baseline copy and the new baseline. */
  clauses: string[];
  /** Overrides that touch an offered clause, shown as conflicts. */
  conflicts: Array<{ clause: string; overrides: string[] }>;
}

/**
 * Compare a project's baseline copy with a new baseline and list only the
 * baseline clauses that differ. A project clause overriding one of those
 * clauses is shown as a conflict for the offer.
 */
export function baselineUpgradeOffer(
  projectBaselineContent: string,
  newBaselineContent: string,
  projectActiveContent: string,
): BaselineUpgradeOffer {
  const beforeDoc = parseSpecDocument(projectBaselineContent);
  const afterDoc = parseSpecDocument(newBaselineContent);
  const activeDoc = parseSpecDocument(projectActiveContent);
  const before = new Map(beforeDoc.blocks.map(block => [block.id, block]));
  const after = new Map(afterDoc.blocks.map(block => [block.id, block]));
  const ids = [...new Set([...before.keys(), ...after.keys()])];
  const clauses = ids.filter(id => {
    const prior = before.get(id);
    const next = after.get(id);
    if (!prior || !next) return true;
    return prior.title !== next.title || prior.authority !== next.authority || prior.body !== next.body;
  });
  const overridesByClause = new Map<string, string[]>();
  for (const block of activeDoc.blocks) {
    if (!block.overrides) continue;
    const list = overridesByClause.get(block.overrides) ?? [];
    list.push(block.id);
    overridesByClause.set(block.overrides, list);
  }
  const conflicts = clauses
    .filter(clause => overridesByClause.has(clause))
    .map(clause => ({ clause, overrides: overridesByClause.get(clause)! }));
  return { clauses, conflicts };
}

/**
 * Validate an agent-authored revision and return the changed clause ids.
 * Throws `SpecChangeAuthorizationError` with the reason and clause ids.
 */
export function assertAgentSpecRevisionAllowed(
  parentContent: string,
  nextContent: string,
  origin: string,
): string[] {
  if (!(AGENT_SPEC_REVISION_ORIGINS as readonly string[]).includes(origin)) {
    throw new SpecChangeAuthorizationError(
      `agents may publish only agent-delegated, generated or editorial revisions, not origin "${origin}"`,
      'unknown-lane',
    );
  }
  let analysis: SpecRevisionAnalysis;
  try {
    analysis = analyzeSpecRevision(parentContent, nextContent);
  } catch (error) {
    if (error instanceof ProjectSpecFormatError) throw error;
    throw error;
  }
  if (analysis.authorityChangedClauseIds.length) {
    throw new SpecChangeAuthorizationError(
      `an agent may not change authority markers on clause(s) ${analysis.authorityChangedClauseIds.join(', ')}`,
      'authority-change',
      analysis.authorityChangedClauseIds,
    );
  }
  if (analysis.addedClauseIds.length || analysis.removedClauseIds.length) {
    throw new SpecChangeAuthorizationError(
      `an agent may not add or remove clauses (added: ${analysis.addedClauseIds.join(', ') || 'none'}; removed: ${analysis.removedClauseIds.join(', ') || 'none'})`,
      'structural-change',
      [...analysis.addedClauseIds, ...analysis.removedClauseIds],
    );
  }
  if (analysis.nonClauseChanged) {
    throw new SpecChangeAuthorizationError(
      'an agent may not change preamble or section text outside clauses',
      'structural-change',
    );
  }
  if (analysis.titleChangedClauseIds.length) {
    throw new SpecChangeAuthorizationError(
      `an agent may not retitle clause(s) ${analysis.titleChangedClauseIds.join(', ')}`,
      'structural-change',
      analysis.titleChangedClauseIds,
    );
  }
  if (!analysis.changedClauseIds.length) {
    throw new SpecChangeAuthorizationError('the revision does not change any clause', 'no-change');
  }
  const protectedClauses = analysis.changedClauseIds.filter(isProtectedSpecClauseId);
  if (protectedClauses.length) {
    throw new SpecChangeAuthorizationError(
      `clause(s) ${protectedClauses.join(', ')} are protected and require human approval`,
      'protected-clause',
      protectedClauses,
    );
  }
  const before = parseSpecDocument(parentContent);
  const after = parseSpecDocument(nextContent);
  const old = new Map(before.blocks.map(block => [block.id, block]));
  const wrong = analysis.changedClauseIds.filter(id => {
    const prior = old.get(id);
    const current = after.blocks.find(block => block.id === id);
    return prior?.authority !== origin || current?.authority !== origin;
  });
  if (wrong.length) {
    throw new SpecChangeAuthorizationError(
      `clause(s) ${wrong.join(', ')} are not marked ${origin}; this lane cannot change them`,
      'not-delegated',
      wrong,
    );
  }
  return analysis.changedClauseIds;
}
