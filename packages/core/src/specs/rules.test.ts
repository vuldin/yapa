import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, resetStore, setStore } from '../store/index.js';
import { DEFAULT_PROJECT_SPEC } from './baseline.js';
import {
  DEFAULT_COMMAND_TIMEOUT_MS,
  ProjectRulesError,
  describeProjectRule,
  getProjectRules,
  parseProjectRules,
  projectRulesContextLines,
} from './rules.js';
import { installBaselineProjectSpec, publishProjectSpecRevision, recordHumanSpecApproval } from './store.js';
import { projectSpecReadView } from './surface.js';

let root: string;
let storeDir: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-spec-rules-'));
  storeDir = join(root, 'store');
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_SYNC_ENABLED: 'false',
    YAPA_LOCAL_STORE_PATH: storeDir,
    YAPA_LOCAL_COORD_DIR: join(root, 'coord'),
  }));
  setStore(createLocalStore(storeDir));
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

async function publishHuman(project: string, parentRevisionId: string, content: string) {
  const evidence = 'owner approved in rules test';
  const approval = await recordHumanSpecApproval({
    project,
    content,
    parentRevisionId,
    evidence,
    approvedBy: 'tester',
    channel: 'rules-test-human',
  });
  return publishProjectSpecRevision({
    project,
    parentRevisionId,
    content,
    origin: 'human-approved',
    authorityBasis: `human approval ${approval.id} via rules-test-human by tester`,
    evidence,
    approvalId: approval.id,
  });
}

const rulesBlock = (rules: string) => `
### YAPA-RULES-1 — Project rules {authority=human-only}
Rules:

\`\`\`yapa-rules
{"rules":[${rules}]}
\`\`\`
`;

describe('project rules parsing', () => {
  it('returns no rules when a spec has no rules block', () => {
    expect(parseProjectRules('# no rules here')).toEqual({ rules: [] });
    expect(parseProjectRules(DEFAULT_PROJECT_SPEC.content)).toEqual({ rules: [] });
  });

  it('parses path, command and pull-request rules with conditions and defaults', () => {
    const content = rulesBlock(`
      {
        "id": "feature-pr-leaves-release-files",
        "kind": "paths",
        "mode": "block",
        "unless": { "tags": ["release"] },
        "forbid": ["CHANGELOG.md", "plugin/dist/**"]
      },
      {
        "id": "release-requires-files",
        "kind": "paths",
        "mode": "block",
        "when": { "anyTags": ["release"], "categories": ["release"] },
        "require": ["CHANGELOG.md"],
        "requireAny": ["package.json", "packages/*/package.json"]
      },
      {
        "id": "build-and-test",
        "kind": "command",
        "mode": "block",
        "command": "npm",
        "args": ["test"]
      },
      {
        "id": "default-timeout",
        "kind": "command",
        "mode": "warn",
        "command": "npm",
        "timeoutMs": 900000
      },
      {
        "id": "release-note",
        "kind": "pull_request",
        "mode": "warn",
        "unless": { "tags": ["release"] },
        "bodySections": ["Release note"]
      },
      {
        "id": "pr-body-marker",
        "kind": "pull_request",
        "mode": "block",
        "bodyIncludes": ["Release note:"]
      }
    `);
    const { rules } = parseProjectRules(content);
    expect(rules).toHaveLength(6);
    expect(rules[0]).toEqual({
      id: 'feature-pr-leaves-release-files',
      kind: 'paths',
      mode: 'block',
      unless: { tags: ['release'] },
      forbid: ['CHANGELOG.md', 'plugin/dist/**'],
    });
    expect(rules[1]).toEqual({
      id: 'release-requires-files',
      kind: 'paths',
      mode: 'block',
      when: { anyTags: ['release'], categories: ['release'] },
      require: ['CHANGELOG.md'],
      requireAny: ['package.json', 'packages/*/package.json'],
    });
    expect(rules[2]).toEqual({
      id: 'build-and-test',
      kind: 'command',
      mode: 'block',
      trigger: 'integration',
      command: 'npm',
      args: ['test'],
      timeoutMs: DEFAULT_COMMAND_TIMEOUT_MS,
    });
    expect(rules[3]).toMatchObject({
      id: 'default-timeout',
      kind: 'command',
      mode: 'warn',
      args: [],
      timeoutMs: 900000,
    });
    expect(rules[4]).toEqual({
      id: 'release-note',
      kind: 'pull_request',
      mode: 'warn',
      unless: { tags: ['release'] },
      bodySections: ['Release note'],
    });
    expect(rules[5]).toEqual({
      id: 'pr-body-marker',
      kind: 'pull_request',
      mode: 'block',
      bodyIncludes: ['Release note:'],
    });
  });

  it('accumulates multiple blocks and describes a rule for spec output', () => {
    const content = `${rulesBlock('{"id":"one","kind":"paths","mode":"warn","forbid":["a.txt"]}')}
${rulesBlock('{"id":"two","kind":"command","mode":"block","command":"npm","args":["test"],"trigger":"integration"}')}`;
    const { rules } = parseProjectRules(content);
    expect(rules.map(rule => rule.id)).toEqual(['one', 'two']);
    expect(describeProjectRule(rules[0])).toBe('one [warn] paths: forbid a.txt');
    expect(describeProjectRule(rules[1])).toBe('two [block] command: npm test (trigger integration, timeout 600000ms)');
  });

  it('parses the post_merge command trigger in warn mode', () => {
    const { rules } = parseProjectRules(rulesBlock(
      '{"id":"refresh","kind":"command","mode":"warn","trigger":"post_merge","command":"npm","args":["run","build:all"]}',
    ));
    expect(rules[0]).toEqual({
      id: 'refresh',
      kind: 'command',
      mode: 'warn',
      trigger: 'post_merge',
      command: 'npm',
      args: ['run', 'build:all'],
      timeoutMs: DEFAULT_COMMAND_TIMEOUT_MS,
    });
    expect(describeProjectRule(rules[0])).toContain('trigger post_merge');
  });

  it('rejects malformed, unknown or duplicate rule content instead of guessing', () => {
    const parse = (body: string) => () => parseProjectRules(body);
    expect(parse('```yapa-rules\n{not json\n```')).toThrow(ProjectRulesError);
    expect(parse('```yapa-rules\n[]\n```')).toThrow(/must be a JSON object/);
    expect(parse('```yapa-rules\n{"rules":[],"extra":1}\n```')).toThrow(/unknown field/);
    expect(parse('```yapa-rules\n{"rules":{}}\n```')).toThrow(/must have a "rules" array/);
    expect(parse(rulesBlock('42'))).toThrow(/must be a JSON object/);
    expect(parse(rulesBlock('{"id":"no-mode","kind":"paths","forbid":["a"]}'))).toThrow(/mode/);
    expect(parse(rulesBlock('{"id":"bad-mode","kind":"paths","mode":"deny","forbid":["a"]}'))).toThrow(/mode must be one of/);
    expect(parse(rulesBlock('{"id":"bad-kind","kind":"nope","mode":"block"}'))).toThrow(/unknown project rule kind/);
    expect(parse(rulesBlock('{"id":"has space","kind":"paths","mode":"block","forbid":["a"]}'))).toThrow(/whitespace/);
    expect(parse(rulesBlock('{"id":"x","kind":"paths","mode":"block","forbid":["/abs"]}'))).toThrow(/relative path/);
    expect(parse(rulesBlock('{"id":"x","kind":"paths","mode":"block","forbid":["../up"]}'))).toThrow(/relative path/);
    expect(parse(rulesBlock('{"id":"x","kind":"paths","mode":"block"}'))).toThrow(/needs at least one/);
    expect(parse(rulesBlock('{"id":"x","kind":"paths","mode":"block","forbid":[]}'))).toThrow(/non-empty array/);
    expect(parse(rulesBlock('{"id":"x","kind":"paths","mode":"block","forbid":["a"],"unknown":1}'))).toThrow(/unknown field/);
    expect(parse(rulesBlock('{"id":"x","kind":"command","mode":"block"}'))).toThrow(/command/);
    expect(parse(rulesBlock('{"id":"x","kind":"command","mode":"block","command":"npm","trigger":"commit"}'))).toThrow(/unknown command trigger/);
    expect(parse(rulesBlock('{"id":"x","kind":"command","mode":"block","command":"npm","trigger":"post_merge"}'))).toThrow(/post_merge.*warn mode/);
    expect(parse(rulesBlock('{"id":"x","kind":"command","trigger":"post_merge","command":"npm"}'))).toThrow(/mode/);
    expect(parse(rulesBlock('{"id":"x","kind":"command","mode":"block","command":"npm","timeoutMs":0}'))).toThrow(/timeoutMs/);
    expect(parse(rulesBlock('{"id":"x","kind":"command","mode":"block","command":"npm","timeoutMs":3600001}'))).toThrow(/timeoutMs/);
    expect(parse(rulesBlock('{"id":"x","kind":"pull_request","mode":"block"}'))).toThrow(/bodyIncludes or bodySections/);
    expect(parse(rulesBlock('{"id":"x","kind":"pull_request","mode":"block","bodyIncludes":[""]}'))).toThrow(/non-empty/);
    expect(parse(rulesBlock('{"id":"x","kind":"paths","mode":"block","when":{},"forbid":["a"]}'))).toThrow(/at least one of tags/);
    expect(parse(rulesBlock('{"id":"x","kind":"paths","mode":"block","when":{"tags":["a"],"bogus":["b"]},"forbid":["a"]}'))).toThrow(/unknown field/);
    expect(parse(rulesBlock('{"id":"x","kind":"paths","mode":"block","when":{"categories":["nope"]},"forbid":["a"]}'))).toThrow(/unknown lifecycle category/);
    expect(parse(`${rulesBlock('{"id":"dup","kind":"paths","mode":"warn","forbid":["a"]}')}
${rulesBlock('{"id":"dup","kind":"paths","mode":"warn","forbid":["b"]}')}`)).toThrow(/duplicate project rule id/);
  });

  it('keeps the context summary within its fixed budget', () => {
    const raw = {
      rules: Array.from({ length: 50 }, (_, i) => ({
        id: `rule-${i}`, kind: 'paths', mode: 'warn', forbid: [`file-${i}.txt`],
      })),
    };
    const { rules } = parseProjectRules(`\`\`\`yapa-rules\n${JSON.stringify(raw)}\n\`\`\``);
    const lines = projectRulesContextLines({ rules }, 200);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join('\n').length).toBeLessThanOrEqual(260);
    expect(lines.at(-1)).toContain('more project rule(s)');
    expect(projectRulesContextLines({ rules: [] })).toEqual([]);
  });
});

describe('active project rules', () => {
  it('returns no rules for a project without a spec', async () => {
    expect(await getProjectRules('private-spec-rules-absent')).toEqual({ rules: [] });
  });

  it('reads the active revision rules and exposes them in the read view', async () => {
    const project = 'private-spec-rules-active';
    const installed = await installBaselineProjectSpec(project);
    const content = `${DEFAULT_PROJECT_SPEC.content}${rulesBlock('{"id":"no-release-files","kind":"paths","mode":"block","forbid":["CHANGELOG.md"]}')}`;
    const revision = await publishHuman(project, installed.revision.id, content);
    expect(await getProjectRules(project)).toEqual({
      rules: [{
        id: 'no-release-files',
        kind: 'paths',
        mode: 'block',
        forbid: ['CHANGELOG.md'],
      }],
    });
    const view = projectSpecReadView(project, revision);
    expect(view.rules).toHaveLength(1);
    expect(view.rules[0].id).toBe('no-release-files');
    expect(view.rulesError).toBeUndefined();
  });

  it('reports a malformed rules block in the read view and fails the accessor safe', async () => {
    const project = 'private-spec-rules-malformed';
    const installed = await installBaselineProjectSpec(project);
    const content = `${DEFAULT_PROJECT_SPEC.content}

\`\`\`yapa-rules
{not json
\`\`\`
`;
    const revision = await publishHuman(project, installed.revision.id, content);
    const view = projectSpecReadView(project, revision);
    expect(view.rules).toEqual([]);
    expect(view.rulesError).toContain('not valid JSON');
    await expect(getProjectRules(project)).rejects.toThrow(ProjectRulesError);
  });
});
