import { describe, expect, it } from 'vitest';
import {
  defaultLifecyclePolicy,
  getProjectLifecyclePolicy,
  lifecycleStepRequiresHuman,
  parseLifecyclePolicy,
  LifecyclePolicyError,
} from './lifecycle.js';
import { DEFAULT_PROJECT_SPEC_CONTENT } from './default-project-spec.generated.js';

const projectBlock = `
### YAPA-LIFECYCLE-1 — YAPA's code merge policy {authority=human-only}
Policy:

\`\`\`yapa-lifecycle
{"human":["merge:spec","merge:release","merge:protected_paths"],"agent":["merge:code"],"protected_paths":["package.json","scripts/**"]}
\`\`\`
`;

describe('lifecycle policy', () => {
  it('defaults to a human merge when a spec has no policy block', () => {
    const policy = defaultLifecyclePolicy();
    expect(policy.steps).toContain('merge');
    expect(lifecycleStepRequiresHuman(policy, 'merge', ['code'])).toBe(true);
    expect(lifecycleStepRequiresHuman(policy, 'merge', ['spec'])).toBe(true);
    expect(lifecycleStepRequiresHuman(policy, 'commit', ['code'])).toBe(false);
    expect(lifecycleStepRequiresHuman(policy, 'merge', ['protected_paths'])).toBe(true);
    expect(parseLifecyclePolicy('# no policy here')).toEqual(policy);
  });

  it('reads the baseline lifecycle block and keeps the default human merge', () => {
    const policy = parseLifecyclePolicy(DEFAULT_PROJECT_SPEC_CONTENT);
    expect(policy.steps).toEqual(['worktree', 'commit', 'push', 'pull_request', 'gates', 'merge', 'verify_merged', 'cleanup']);
    expect(policy.human).toContain('merge');
    expect(policy.alwaysHuman).toEqual(expect.arrayContaining(['spec', 'release', 'protected_paths']));
    expect(lifecycleStepRequiresHuman(policy, 'merge', ['code'])).toBe(true);
    expect(lifecycleStepRequiresHuman(policy, 'verify_merged', ['code'])).toBe(false);
  });

  it('delegates only code merge when the project adds an agent merge rule', () => {
    const policy = parseLifecyclePolicy(DEFAULT_PROJECT_SPEC_CONTENT + projectBlock);
    expect(policy.protectedPaths).toEqual(['package.json', 'scripts/**']);
    expect(lifecycleStepRequiresHuman(policy, 'merge', ['code'])).toBe(false);
    expect(lifecycleStepRequiresHuman(policy, 'merge', ['spec'])).toBe(true);
    expect(lifecycleStepRequiresHuman(policy, 'merge', ['release'])).toBe(true);
    expect(lifecycleStepRequiresHuman(policy, 'merge', ['protected_paths'])).toBe(true);
    expect(lifecycleStepRequiresHuman(policy, 'merge', ['code', 'protected_paths'])).toBe(true);
    expect(lifecycleStepRequiresHuman(policy, 'commit', ['code'])).toBe(false);
  });

  it('rejects malformed or unknown policy content instead of guessing', () => {
    expect(() => parseLifecyclePolicy('```yapa-lifecycle\n{not json\n```')).toThrow(LifecyclePolicyError);
    expect(() => parseLifecyclePolicy('```yapa-lifecycle\n{"human":["not-a-step"]}\n```')).toThrow(/unknown lifecycle step/);
    expect(() => parseLifecyclePolicy('```yapa-lifecycle\n{"agent":["merge:nope"]}\n```')).toThrow(/unknown lifecycle category/);
    expect(() => parseLifecyclePolicy('```yapa-lifecycle\n{"unknown":[]}\n```')).toThrow(/unknown lifecycle policy field/);
    expect(() => parseLifecyclePolicy('```yapa-lifecycle\n{"always_human":["code"]}\n```')).toThrow(/not an always-human category/);
    expect(() => parseLifecyclePolicy('```yapa-lifecycle\n{"protected_paths":["../secret"]}\n```')).toThrow(/relative path/);
    expect(() => parseLifecyclePolicy('```yapa-lifecycle\n{"steps":["merge"]}\n```\n```yapa-lifecycle\n{"steps":["commit"]}\n```')).toThrow(/do not agree/);
  });

  it('keeps a scoped human rule authoritative when an unscoped agent rule is present', () => {
    const policy = parseLifecyclePolicy('```yapa-lifecycle\n{"human":["merge"],"agent":["merge"],"human":["merge:spec"]}\n```');
    expect(lifecycleStepRequiresHuman(policy, 'merge', ['spec'])).toBe(true);
    expect(lifecycleStepRequiresHuman(policy, 'merge', ['code'])).toBe(false);
  });

  it('parses an opt-in pre-push local-branch requirement', () => {
    const policy = parseLifecyclePolicy('```yapa-lifecycle\n{"pre_push_local_branch":"main"}\n```');
    expect(policy.prePushLocalBranch).toBe('main');
    expect(defaultLifecyclePolicy().prePushLocalBranch).toBeUndefined();
    expect(parseLifecyclePolicy('# no policy here').prePushLocalBranch).toBeUndefined();
  });

  it('rejects malformed or conflicting pre-push local-branch values', () => {
    expect(() => parseLifecyclePolicy('```yapa-lifecycle\n{"pre_push_local_branch":""}\n```')).toThrow(/pre_push_local_branch/);
    expect(() => parseLifecyclePolicy('```yapa-lifecycle\n{"pre_push_local_branch":"two words"}\n```')).toThrow(/pre_push_local_branch/);
    expect(() => parseLifecyclePolicy('```yapa-lifecycle\n{"pre_push_local_branch":"main"}\n```\n```yapa-lifecycle\n{"pre_push_local_branch":"release"}\n```')).toThrow(/pre_push_local_branch/);
    expect(parseLifecyclePolicy('```yapa-lifecycle\n{"pre_push_local_branch":"main"}\n```\n```yapa-lifecycle\n{"pre_push_local_branch":"main"}\n```').prePushLocalBranch).toBe('main');
  });

  it('resolves a project with no active spec to the safe default', async () => {
    const policy = await getProjectLifecyclePolicy('project-without-a-spec-in-this-test');
    expect(policy).toEqual(defaultLifecyclePolicy());
  });
});
