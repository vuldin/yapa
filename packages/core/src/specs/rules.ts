/**
 * Per-project enforced rules.
 *
 * A project spec may carry one or more `yapa-rules` fenced JSON blocks
 * alongside its normative clauses. The block is part of the human-approved
 * revision that carries it, so these rules go through the same review and
 * versioning as the rest of the project spec. This module parses and validates
 * the blocks and exposes the rules contained in them; the enforcement layers
 * (the integration gate and host checks) consume the parsed rules.
 *
 * Rules are declarative and fail safe: an unknown field, malformed value or
 * duplicate id is an error, never silently ignored, so YAPA cannot enforce
 * something different from what the approved spec says.
 */
import { getActiveProjectSpec } from './store.js';
import { LIFECYCLE_CATEGORIES, type LifecycleCategory } from './lifecycle.js';
import { matchesGlob } from '../globs.js';

export const PROJECT_RULE_MODES = ['warn', 'block'] as const;
export type ProjectRuleMode = (typeof PROJECT_RULE_MODES)[number];

export const PROJECT_RULE_KINDS = ['paths', 'command', 'pull_request'] as const;
export type ProjectRuleKind = (typeof PROJECT_RULE_KINDS)[number];

export const PROJECT_COMMAND_TRIGGERS = ['integration', 'post_merge'] as const;
export type ProjectCommandTrigger = (typeof PROJECT_COMMAND_TRIGGERS)[number];

/** Default and ceiling for a rule command check's run time. */
export const DEFAULT_COMMAND_TIMEOUT_MS = 600_000;
export const MAX_COMMAND_TIMEOUT_MS = 3_600_000;

export class ProjectRulesError extends Error {
  readonly code = 'project_rules';
  constructor(message: string) {
    super(message);
    this.name = 'ProjectRulesError';
  }
}

/**
 * When a rule applies, evaluated against the task and the change being gated.
 * All listed fields must hold: every tag in `tags` is on the task, at least
 * one tag in `anyTags` is on the task, and at least one of the change's
 * lifecycle categories is in `categories`.
 */
export interface ProjectRuleCondition {
  tags?: string[];
  anyTags?: string[];
  categories?: LifecycleCategory[];
}

export interface ProjectRuleBase {
  /** Stable id, unique across the project's rules. */
  id: string;
  mode: ProjectRuleMode;
  when?: ProjectRuleCondition;
  unless?: ProjectRuleCondition;
}

/**
 * A repository-path rule. Changed paths are matched against repository-
 * relative globs: `forbid` matches none, `require` has a match for every
 * listed glob, and `requireAny` has at least one match for the listed globs.
 */
export interface ProjectPathRule extends ProjectRuleBase {
  kind: 'paths';
  forbid?: string[];
  require?: string[];
  requireAny?: string[];
}

/** A command check run in the worktree at the named trigger. */
export interface ProjectCommandRule extends ProjectRuleBase {
  kind: 'command';
  trigger: ProjectCommandTrigger;
  command: string;
  args: string[];
  timeoutMs: number;
}

/** A pull-request body requirement. */
export interface ProjectPullRequestRule extends ProjectRuleBase {
  kind: 'pull_request';
  /** Literal text fragments the PR body must contain. */
  bodyIncludes?: string[];
  /** Markdown heading titles the PR body must contain (any heading level). */
  bodySections?: string[];
}

export type ProjectRule = ProjectPathRule | ProjectCommandRule | ProjectPullRequestRule;

export interface ProjectRules {
  rules: ProjectRule[];
}

const RULES_BLOCK = /(?:^|\n)```yapa-rules[ \t]*\r?\n([\s\S]*?)\r?\n```/g;

function fail(message: string): never {
  throw new ProjectRulesError(message);
}

function nonEmptyStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || !value.length
    || !value.every(item => typeof item === 'string' && item.trim())) {
    fail(`project rules field "${field}" must be a non-empty array of non-empty strings`);
  }
  return value.map(item => (item as string).trim());
}

function stringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) {
    fail(`project rules field "${field}" must be an array of strings`);
  }
  return [...value] as string[];
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    fail(`project rules field "${field}" must be a non-empty string`);
  }
  return value.trim();
}

function rejectUnknownFields(obj: Record<string, unknown>, allowed: readonly string[], what: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) fail(`unknown field "${key}" in ${what}`);
  }
}

function condition(value: unknown, field: string): ProjectRuleCondition {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail(`project rules field "${field}" must be an object`);
  }
  const obj = value as Record<string, unknown>;
  rejectUnknownFields(obj, ['tags', 'anyTags', 'categories'], field);
  const out: ProjectRuleCondition = {};
  if (obj.tags !== undefined) out.tags = nonEmptyStringArray(obj.tags, `${field}.tags`);
  if (obj.anyTags !== undefined) out.anyTags = nonEmptyStringArray(obj.anyTags, `${field}.anyTags`);
  if (obj.categories !== undefined) {
    const categories = nonEmptyStringArray(obj.categories, `${field}.categories`);
    const unknown = categories.filter(category => !(LIFECYCLE_CATEGORIES as readonly string[]).includes(category));
    if (unknown.length) fail(`unknown lifecycle category "${unknown[0]}" in ${field}.categories`);
    out.categories = [...new Set(categories)] as LifecycleCategory[];
  }
  if (!out.tags && !out.anyTags && !out.categories) {
    fail(`project rules field "${field}" must set at least one of tags, anyTags or categories`);
  }
  return out;
}

function pathPatterns(value: unknown, field: string): string[] {
  const patterns = nonEmptyStringArray(value, field);
  for (const pattern of patterns) {
    if (pattern.includes('..') || pattern.startsWith('/') || pattern.startsWith('\\') || /^[A-Za-z]:/.test(pattern)) {
      fail(`path rule "${field}" entry "${pattern}" must be a relative path without ..`);
    }
  }
  return patterns;
}

function parseRule(raw: unknown, index: number): ProjectRule {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    fail(`project rule ${index + 1} must be a JSON object`);
  }
  const obj = raw as Record<string, unknown>;
  const id = nonEmptyString(obj.id, `rule ${index + 1} id`);
  if (/\s/.test(id)) fail(`project rule id "${id}" must not contain whitespace`);
  const kind = nonEmptyString(obj.kind, `rule ${id} kind`);
  if (!(PROJECT_RULE_KINDS as readonly string[]).includes(kind)) {
    fail(`unknown project rule kind "${kind}" in rule ${id}; use ${PROJECT_RULE_KINDS.join(', ')}`);
  }
  const mode = nonEmptyString(obj.mode, `rule ${id} mode`);
  if (!(PROJECT_RULE_MODES as readonly string[]).includes(mode)) {
    fail(`project rule "${id}" mode must be one of ${PROJECT_RULE_MODES.join(', ')}`);
  }
  const base: ProjectRuleBase = { id, mode: mode as ProjectRuleMode };
  if (obj.when !== undefined) base.when = condition(obj.when, `${id}.when`);
  if (obj.unless !== undefined) base.unless = condition(obj.unless, `${id}.unless`);

  if (kind === 'paths') {
    rejectUnknownFields(obj, ['id', 'kind', 'mode', 'when', 'unless', 'forbid', 'require', 'requireAny'], `rule ${id}`);
    const forbid = obj.forbid !== undefined ? pathPatterns(obj.forbid, `${id}.forbid`) : undefined;
    const require = obj.require !== undefined ? pathPatterns(obj.require, `${id}.require`) : undefined;
    const requireAny = obj.requireAny !== undefined ? pathPatterns(obj.requireAny, `${id}.requireAny`) : undefined;
    if (!forbid && !require && !requireAny) {
      fail(`path rule "${id}" needs at least one of forbid, require or requireAny`);
    }
    return {
      ...base,
      kind: 'paths',
      ...(forbid ? { forbid } : {}),
      ...(require ? { require } : {}),
      ...(requireAny ? { requireAny } : {}),
    };
  }

  if (kind === 'command') {
    rejectUnknownFields(obj, ['id', 'kind', 'mode', 'when', 'unless', 'trigger', 'command', 'args', 'timeoutMs'], `rule ${id}`);
    const trigger = obj.trigger === undefined ? 'integration' : nonEmptyString(obj.trigger, `${id}.trigger`);
    if (!(PROJECT_COMMAND_TRIGGERS as readonly string[]).includes(trigger)) {
      fail(`unknown command trigger "${trigger}" in rule ${id}; use ${PROJECT_COMMAND_TRIGGERS.join(', ')}`);
    }
    if (trigger === 'post_merge' && base.mode !== 'warn') {
      fail(`command rule "${id}" with trigger post_merge must use warn mode; post-merge failures never block or unmerge`);
    }
    const command = nonEmptyString(obj.command, `${id}.command`);
    const args = obj.args === undefined ? [] : stringArray(obj.args, `${id}.args`);
    const timeoutMs = obj.timeoutMs === undefined ? DEFAULT_COMMAND_TIMEOUT_MS : obj.timeoutMs;
    if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_COMMAND_TIMEOUT_MS) {
      fail(`command rule "${id}" timeoutMs must be a whole number of milliseconds between 1 and ${MAX_COMMAND_TIMEOUT_MS}`);
    }
    return {
      ...base,
      kind: 'command',
      trigger: trigger as ProjectCommandTrigger,
      command,
      args,
      timeoutMs,
    };
  }

  rejectUnknownFields(obj, ['id', 'kind', 'mode', 'when', 'unless', 'bodyIncludes', 'bodySections'], `rule ${id}`);
  const bodyIncludes = obj.bodyIncludes !== undefined ? nonEmptyStringArray(obj.bodyIncludes, `${id}.bodyIncludes`) : undefined;
  const bodySections = obj.bodySections !== undefined ? nonEmptyStringArray(obj.bodySections, `${id}.bodySections`) : undefined;
  if (!bodyIncludes && !bodySections) {
    fail(`pull-request rule "${id}" needs bodyIncludes or bodySections`);
  }
  return {
    ...base,
    kind: 'pull_request',
    ...(bodyIncludes ? { bodyIncludes } : {}),
    ...(bodySections ? { bodySections } : {}),
  };
}

/**
 * Read the project rules from a complete spec's `yapa-rules` blocks.
 * Multiple blocks accumulate; ids must be unique across all of them. A spec
 * with no rules block returns an empty rule list.
 */
export function parseProjectRules(content: string): ProjectRules {
  const blocks = [...content.matchAll(RULES_BLOCK)].map(match => match[1].trim()).filter(Boolean);
  const rules: ProjectRule[] = [];
  const seen = new Set<string>();
  for (const raw of blocks) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      fail('a yapa-rules block is not valid JSON');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      fail('a yapa-rules block must be a JSON object');
    }
    const obj = parsed as Record<string, unknown>;
    rejectUnknownFields(obj, ['rules'], 'a yapa-rules block');
    if (!Array.isArray(obj.rules)) fail('a yapa-rules block must have a "rules" array');
    obj.rules.forEach((rawRule, index) => {
      const rule = parseRule(rawRule, index);
      if (seen.has(rule.id)) fail(`duplicate project rule id "${rule.id}"`);
      seen.add(rule.id);
      rules.push(rule);
    });
  }
  return { rules };
}

/** Resolve the active project's parsed rules; a project without a spec has none. */
export async function getProjectRules(collection: string): Promise<ProjectRules> {
  const spec = await getActiveProjectSpec(collection);
  if (!spec) return { rules: [] };
  return parseProjectRules(spec.content);
}

function describeCondition(value: ProjectRuleCondition): string {
  return [
    ...(value.tags?.length ? [`tags ${value.tags.join(', ')}`] : []),
    ...(value.anyTags?.length ? [`any tag ${value.anyTags.join(', ')}`] : []),
    ...(value.categories?.length ? [`categories ${value.categories.join(', ')}`] : []),
  ].join(', ');
}

/** One-line readable description of a parsed rule, for spec output. */
export function describeProjectRule(rule: ProjectRule): string {
  const conditions = [
    ...(rule.when ? [`when ${describeCondition(rule.when)}`] : []),
    ...(rule.unless ? [`unless ${describeCondition(rule.unless)}`] : []),
  ];
  let detail: string;
  if (rule.kind === 'paths') {
    const parts: string[] = [];
    if (rule.forbid?.length) parts.push(`forbid ${rule.forbid.join(', ')}`);
    if (rule.require?.length) parts.push(`require ${rule.require.join(', ')}`);
    if (rule.requireAny?.length) parts.push(`require any of ${rule.requireAny.join(', ')}`);
    detail = `paths: ${parts.join('; ')}`;
  } else if (rule.kind === 'command') {
    detail = `command: ${[rule.command, ...rule.args].join(' ')} (trigger ${rule.trigger}, timeout ${rule.timeoutMs}ms)`;
  } else {
    const parts: string[] = [];
    if (rule.bodyIncludes?.length) parts.push(`body includes ${rule.bodyIncludes.join(', ')}`);
    if (rule.bodySections?.length) parts.push(`body sections ${rule.bodySections.join(', ')}`);
    detail = `pull_request: ${parts.join('; ')}`;
  }
  return `${rule.id} [${rule.mode}] ${detail}${conditions.length ? ` (${conditions.join('; ')})` : ''}`;
}

/** What a rule is evaluated against: the task's tags and the change's categories. */
export interface ProjectRuleContext {
  tags: string[];
  categories: LifecycleCategory[];
}

function conditionMatches(condition: ProjectRuleCondition, context: ProjectRuleContext): boolean {
  if (condition.tags && !condition.tags.every(tag => context.tags.includes(tag))) return false;
  if (condition.anyTags && !condition.anyTags.some(tag => context.tags.includes(tag))) return false;
  if (condition.categories && !condition.categories.some(category => context.categories.includes(category))) return false;
  return true;
}

/** Whether a rule applies to a task/change: its `when` holds and no `unless` matches. */
export function projectRuleApplies(rule: ProjectRule, context: ProjectRuleContext): boolean {
  if (rule.when && !conditionMatches(rule.when, context)) return false;
  if (rule.unless && conditionMatches(rule.unless, context)) return false;
  return true;
}

export interface ProjectRuleCheck {
  passed: boolean;
  reason?: string;
}

/** Check a path rule against the branch's changed paths. */
export function checkProjectPathRule(rule: ProjectPathRule, changedPaths: readonly string[]): ProjectRuleCheck {
  const failures: string[] = [];
  if (rule.forbid?.length) {
    for (const path of changedPaths) {
      const pattern = rule.forbid.find(candidate => matchesGlob(candidate, path));
      if (pattern) failures.push(`changed path "${path}" matches forbidden "${pattern}"`);
    }
  }
  for (const pattern of rule.require ?? []) {
    if (!changedPaths.some(path => matchesGlob(pattern, path))) {
      failures.push(`no changed path matches required "${pattern}"`);
    }
  }
  if (rule.requireAny?.length && !changedPaths.some(path => rule.requireAny!.some(pattern => matchesGlob(pattern, path)))) {
    failures.push(`no changed path matches any of ${rule.requireAny.join(', ')}`);
  }
  return failures.length ? { passed: false, reason: failures.join('; ') } : { passed: true };
}

function markdownHeadingTitles(body: string): string[] {
  return body.split(/\r?\n/).flatMap(line => {
    const match = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    return match ? [match[1].trim().toLowerCase()] : [];
  });
}

/** Check a pull-request body rule against the body YAPA opens the PR with. */
export function checkProjectPullRequestRule(rule: ProjectPullRequestRule, body: string): ProjectRuleCheck {
  const failures: string[] = [];
  for (const text of rule.bodyIncludes ?? []) {
    if (!body.includes(text)) failures.push(`PR body must include "${text}"`);
  }
  if (rule.bodySections?.length) {
    const headings = new Set(markdownHeadingTitles(body));
    for (const section of rule.bodySections) {
      if (!headings.has(section.trim().toLowerCase())) failures.push(`PR body must have a heading "${section}"`);
    }
  }
  return failures.length ? { passed: false, reason: failures.join('; ') } : { passed: true };
}

/** One rule's recorded result, stored with the integration outcome and task evidence. */
export interface ProjectRuleResult {
  id: string;
  kind: ProjectRuleKind;
  mode: ProjectRuleMode;
  passed: boolean;
  reason?: string;
  /** For command rules: the point in the integration lifecycle when it ran. */
  trigger?: ProjectCommandTrigger;
  /** Captured command output (abbreviated) for a command rule. */
  output?: string;
}

/** Fixed upper bound for the project-rules summary injected into session context. */
export const PROJECT_RULES_CONTEXT_MAX_CHARS = 1200;

/**
 * Bounded, readable summary of a project's rules for session context. The
 * output stays under a fixed budget regardless of how many rules the spec
 * declares; omitted rules are counted and pointed at the project spec.
 */
export function projectRulesContextLines(rules: ProjectRules, maxChars = PROJECT_RULES_CONTEXT_MAX_CHARS): string[] {
  if (!rules.rules.length) return [];
  const lines: string[] = [];
  let used = 0;
  let omitted = 0;
  for (const rule of rules.rules) {
    const line = `- ${describeProjectRule(rule)}`;
    if (used + line.length + 1 > maxChars) {
      omitted += 1;
      continue;
    }
    lines.push(line);
    used += line.length + 1;
  }
  if (omitted) lines.push(`- _…${omitted} more project rule(s); read the project spec for all_`);
  return lines;
}
