/**
 * Per-project integration lifecycle policy.
 *
 * The baseline spec declares the lifecycle: per-session worktree, commit,
 * push, pull request, gates, merge, verify merged, cleanup. Its machine-readable
 * `yapa-lifecycle` block defaults the merge step to a person. A project's own
 * spec adds a block (for example project-yapa delegating merge of gate-passing
 * code to an agent); this module merges the blocks and answers whether a step
 * requires a person for a given change category. Always-human categories
 * (spec, release, protected paths) cannot be delegated by a project block.
 */
import { getActiveProjectSpec } from './store.js';

export const LIFECYCLE_STEPS = [
  'worktree', 'commit', 'push', 'pull_request', 'gates', 'merge', 'verify_merged', 'cleanup',
] as const;
export type LifecycleStep = (typeof LIFECYCLE_STEPS)[number];

export const LIFECYCLE_CATEGORIES = ['code', 'spec', 'release', 'protected_paths'] as const;
export type LifecycleCategory = (typeof LIFECYCLE_CATEGORIES)[number];

export const ALWAYS_HUMAN_CATEGORIES = ['spec', 'release', 'protected_paths'] as const;

export interface LifecyclePolicy {
  /** Lifecycle steps in order. */
  steps: LifecycleStep[];
  /** Step rules that require a person; `step:category` restricts the rule to a category. */
  human: string[];
  /** Step rules delegated to agents; explicit scoped rules override an unscoped human step. */
  agent: string[];
  /** Change categories that always require a person; a project cannot widen this list beyond the known categories. */
  alwaysHuman: LifecycleCategory[];
  /** Repository-relative globs whose changes always require a person at merge. */
  protectedPaths: string[];
  /** Local branch that must be checked out clean at the session HEAD before a push. */
  prePushLocalBranch?: string;
}

export class LifecyclePolicyError extends Error {
  readonly code = 'lifecycle_policy';
  constructor(message: string) {
    super(message);
    this.name = 'LifecyclePolicyError';
  }
}

const DEFAULT_STEPS: LifecycleStep[] = [...LIFECYCLE_STEPS];
const DEFAULT_AGENT: string[] = LIFECYCLE_STEPS.filter(step => step !== 'merge');

/** The safe policy used when a spec has no lifecycle block: a person merges. */
export function defaultLifecyclePolicy(): LifecyclePolicy {
  return {
    steps: DEFAULT_STEPS,
    human: ['merge'],
    agent: [...DEFAULT_AGENT],
    alwaysHuman: [...ALWAYS_HUMAN_CATEGORIES],
    protectedPaths: [],
  };
}

function stringList(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string' && item.trim())) {
    throw new LifecyclePolicyError(`lifecycle policy field "${field}" must be an array of non-empty strings`);
  }
  return value.map(item => item.trim());
}

function localBranchName(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new LifecyclePolicyError('lifecycle policy field "pre_push_local_branch" must be a non-empty string');
  }
  const branch = value.trim();
  const invalid = /\s/.test(branch)
    || branch.startsWith('-')
    || branch.startsWith('/')
    || branch.endsWith('/')
    || branch.endsWith('.')
    || branch.includes('..')
    || branch.includes('@{')
    || ['~', '^', ':', '?', '*', '[', '\\'].some(char => branch.includes(char));
  if (invalid) {
    throw new LifecyclePolicyError(`lifecycle policy field "pre_push_local_branch" must be a valid branch name, got "${branch}"`);
  }
  return branch;
}

function validateStep(step: string, field: string): LifecycleStep {
  if (!(LIFECYCLE_STEPS as readonly string[]).includes(step)) {
    throw new LifecyclePolicyError(`unknown lifecycle step "${step}" in "${field}"`);
  }
  return step as LifecycleStep;
}

function validateRule(rule: string, field: string): string {
  const parts = rule.split(':');
  if (parts.length > 2 || parts.some(part => !part)) {
    throw new LifecyclePolicyError(`lifecycle rule "${rule}" in "${field}" must be step or step:category`);
  }
  validateStep(parts[0], field);
  if (parts[1] && !(LIFECYCLE_CATEGORIES as readonly string[]).includes(parts[1])) {
    throw new LifecyclePolicyError(`unknown lifecycle category "${parts[1]}" in "${field}"`);
  }
  return rule;
}

function category(value: string, field: string): LifecycleCategory {
  if (!(ALWAYS_HUMAN_CATEGORIES as readonly string[]).includes(value)) {
    throw new LifecyclePolicyError(`"${value}" in "${field}" is not an always-human category`);
  }
  return value as LifecycleCategory;
}

const POLICY_BLOCK = /(?:^|\n)```yapa-lifecycle[ \t]*\r?\n([\s\S]*?)\r?\n```/g;

/**
 * Read the lifecycle policy from a complete spec's `yapa-lifecycle` blocks.
 * Multiple blocks (the baseline clause and a project's own clause) combine:
 * steps come from the first block that names them, rules and protected paths
 * accumulate, and the always-human category list is always at least the
 * built-in safe set. Malformed policy blocks throw so callers can fail safe.
 */
export function parseLifecyclePolicy(content: string): LifecyclePolicy {
  const blocks = [...content.matchAll(POLICY_BLOCK)].map(match => match[1].trim()).filter(Boolean);
  if (!blocks.length) return defaultLifecyclePolicy();
  let steps: LifecycleStep[] = [...DEFAULT_STEPS];
  let sawSteps = false;
  const human: string[] = [];
  const agent: string[] = [];
  const alwaysHuman = new Set<LifecycleCategory>(ALWAYS_HUMAN_CATEGORIES);
  const protectedPaths = new Set<string>();
  let prePushLocalBranch: string | undefined;
  for (const raw of blocks) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new LifecyclePolicyError('a yapa-lifecycle block is not valid JSON');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new LifecyclePolicyError('a yapa-lifecycle block must be a JSON object');
    }
    const obj = parsed as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      if (!['steps', 'human', 'agent', 'always_human', 'protected_paths', 'pre_push_local_branch'].includes(key)) {
        throw new LifecyclePolicyError(`unknown lifecycle policy field "${key}"`);
      }
    }
    if (obj.steps !== undefined) {
      const named = stringList(obj.steps, 'steps').map(step => validateStep(step, 'steps'));
      if (named.length) {
        if (new Set(named).size !== named.length) throw new LifecyclePolicyError('lifecycle steps contain a duplicate');
        if (sawSteps) {
          if (JSON.stringify(named) !== JSON.stringify(steps)) {
            throw new LifecyclePolicyError('lifecycle steps in yapa-lifecycle blocks do not agree');
          }
        } else {
          steps = named;
          sawSteps = true;
        }
      }
    }
    human.push(...stringList(obj.human, 'human').map(rule => validateRule(rule, 'human')));
    agent.push(...stringList(obj.agent, 'agent').map(rule => validateRule(rule, 'agent')));
    for (const value of stringList(obj.always_human, 'always_human')) alwaysHuman.add(category(value, 'always_human'));
    for (const value of stringList(obj.protected_paths, 'protected_paths')) {
      if (value.includes('..') || value.startsWith('/') || value.startsWith('\\')) {
        throw new LifecyclePolicyError(`protected path "${value}" must be a relative path without ..`);
      }
      protectedPaths.add(value);
    }
    if (obj.pre_push_local_branch !== undefined) {
      const branch = localBranchName(obj.pre_push_local_branch);
      if (prePushLocalBranch !== undefined && prePushLocalBranch !== branch) {
        throw new LifecyclePolicyError('lifecycle policy field "pre_push_local_branch" has conflicting values');
      }
      prePushLocalBranch = branch;
    }
  }
  return {
    steps,
    human: [...new Set(human)],
    agent: [...new Set(agent)],
    alwaysHuman: [...alwaysHuman],
    protectedPaths: [...protectedPaths],
    ...(prePushLocalBranch !== undefined ? { prePushLocalBranch } : {}),
  };
}

function matchesRule(rule: string, step: LifecycleStep, categories: readonly LifecycleCategory[]): boolean {
  const [ruleStep, ruleCategory] = rule.split(':');
  if (ruleStep !== step) return false;
  return ruleCategory === undefined || categories.includes(ruleCategory as LifecycleCategory);
}

/**
 * Whether `step` requires a person for a change in `categories`.
 *
 * Precedence: always-human categories at merge, then explicit scoped human
 * rules, then scoped agent rules (which override an unscoped human step such
 * as the baseline's `human: ["merge"]`), then unscoped rules, then the safe
 * default that merge needs a person. Unknown steps require a person.
 */
export function lifecycleStepRequiresHuman(
  policy: LifecyclePolicy,
  step: LifecycleStep | string,
  categories: readonly LifecycleCategory[] = ['code'],
): boolean {
  if (!(policy.steps as readonly string[]).includes(step)) return true;
  if (step === 'merge' && categories.some(category => (policy.alwaysHuman as readonly string[]).includes(category))) {
    return true;
  }
  const scopedHuman = policy.human.some(rule => rule.includes(':') && matchesRule(rule, step as LifecycleStep, categories));
  if (scopedHuman) return true;
  const scopedAgent = policy.agent.some(rule => rule.includes(':') && matchesRule(rule, step as LifecycleStep, categories));
  if (scopedAgent) return false;
  if (policy.human.includes(step)) return true;
  if (policy.agent.includes(step)) return false;
  return step === 'merge';
}

/** Resolve the policy for a project from its active spec revision, or the safe default. */
export async function getProjectLifecyclePolicy(collection: string): Promise<LifecyclePolicy> {
  const spec = await getActiveProjectSpec(collection);
  if (!spec) return defaultLifecyclePolicy();
  return parseLifecyclePolicy(spec.content);
}
