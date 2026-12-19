import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, resetStore, setStore } from '../store/index.js';
import { DEFAULT_PROJECT_SPEC } from '../specs/baseline.js';
import { installBaselineProjectSpec, publishProjectSpecRevision, recordHumanSpecApproval } from '../specs/store.js';
import { rulesBeforeWork } from './rule-gate.js';
import { createTask } from './create.js';
import { getProjectRules, projectRulesContextLines } from '../specs/rules.js';

let root: string;
let storeDir: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-rule-gate-'));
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

async function publishRules(project: string, rules: unknown[], raw?: string, extra = '') {
  const installed = await installBaselineProjectSpec(project);
  const content = `${installed.revision.content}

${extra}

\`\`\`yapa-rules
${raw ?? JSON.stringify({ rules })}
\`\`\`
`;
  const approval = await recordHumanSpecApproval({
    project,
    content,
    parentRevisionId: installed.revision.id,
    evidence: 'rule gate test',
    approvedBy: 'tester',
    channel: 'rule-gate-test',
  });
  return publishProjectSpecRevision({
    project,
    parentRevisionId: installed.revision.id,
    content,
    origin: 'human-approved',
    authorityBasis: `human approval ${approval.id}`,
    evidence: 'rule gate test',
    approvalId: approval.id,
  });
}

const DOR = { status: 'pending' as const, value: 'v', acceptance: 'a', size_hint: '<= 1 day' };

describe('project rule gate before work', () => {
  const project = 'private-rule-gate';

  beforeAll(async () => {
    await publishRules(project, [
      { id: 'no-changelog', kind: 'paths', mode: 'block', forbid: ['CHANGELOG.md'] },
      { id: 'warn-readme', kind: 'paths', mode: 'warn', forbid: ['README.md'] },
    ]);
  });

  it('denies a block-mode path violation and warns on a warn-mode one', async () => {
    const cwd = join(root, 'work');
    mkdirSync(cwd, { recursive: true });
    const denied = await rulesBeforeWork({
      collection: project, sessionId: 'sess', toolName: 'Write', args: { file_path: join(cwd, 'CHANGELOG.md') }, cwd,
    });
    expect(denied).toMatchObject({ action: 'deny' });
    if (denied.action === 'deny') expect(denied.reason).toContain('no-changelog');
    const warned = await rulesBeforeWork({
      collection: project, sessionId: 'sess', toolName: 'Edit', args: { file_path: join(cwd, 'README.md') }, cwd,
    });
    expect(warned).toMatchObject({ action: 'warn' });
    if (warned.action === 'warn') expect(warned.reason).toContain('warn-readme');
    const allowed = await rulesBeforeWork({
      collection: project, sessionId: 'sess', toolName: 'Edit', args: { file_path: join(cwd, 'src/x.ts') }, cwd,
    });
    expect(allowed).toEqual({ action: 'allow' });
  });

  it('reads paths from apply_patch text and ignores read-only tools', async () => {
    const cwd = join(root, 'work');
    const patch = await rulesBeforeWork({
      collection: project, sessionId: 'sess', toolName: 'apply_patch',
      args: { patch: '*** Begin Patch\n*** Update File: CHANGELOG.md\n@@\n-a\n+b\n*** End Patch' }, cwd,
    });
    expect(patch).toMatchObject({ action: 'deny' });
    const read = await rulesBeforeWork({
      collection: project, sessionId: 'sess', toolName: 'Read', args: { file_path: join(cwd, 'CHANGELOG.md') }, cwd,
    });
    expect(read).toEqual({ action: 'allow' });
  });

  it('gates git commit and git push by the changed paths', async () => {
    const repo = join(root, 'repo');
    const origin = join(root, 'origin.git');
    mkdirSync(repo, { recursive: true });
    const git = (args: string[], cwd = repo) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    git(['init', '-q', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);
    writeFileSync(join(repo, 'README.md'), 'hello\n');
    git(['add', 'README.md']);
    git(['commit', '-q', '-m', 'initial']);
    git(['init', '--bare', '-q', origin]);
    git(['remote', 'add', 'origin', origin]);
    git(['push', '-q', '-u', 'origin', 'main']);
    git(['checkout', '-q', '-b', 'feature']);
    git(['push', '-q', '-u', 'origin', 'feature']);
    writeFileSync(join(repo, 'CHANGELOG.md'), 'change\n');
    git(['add', 'CHANGELOG.md']);
    git(['commit', '-q', '-m', 'changelog']);
    writeFileSync(join(repo, 'CHANGELOG.md'), 'more\n');

    const commit = await rulesBeforeWork({
      collection: project, sessionId: 'sess', toolName: 'Bash', args: { command: 'git commit -am "x"' }, cwd: repo,
    });
    expect(commit).toMatchObject({ action: 'deny' });
    const push = await rulesBeforeWork({
      collection: project, sessionId: 'sess', toolName: 'Bash', args: { command: 'git push' }, cwd: repo,
    });
    expect(push).toMatchObject({ action: 'deny' });
    const status = await rulesBeforeWork({
      collection: project, sessionId: 'sess', toolName: 'Bash', args: { command: 'git status' }, cwd: repo,
    });
    expect(status).toEqual({ action: 'allow' });
  });

  it('applies rules by task tags', async () => {
    const tagsProject = 'private-rule-gate-tags';
    await publishRules(tagsProject, [
      { id: 'release-only', kind: 'paths', mode: 'block', when: { tags: ['release'] }, forbid: ['CHANGELOG.md'] },
    ]);
    const active = await (await import('../specs/store.js')).getActiveProjectSpec(tagsProject);
    const specCheck = {
      revision: active!.id,
      outcome: 'conforms',
      clauses: ['SCOPE-2'],
      rationale: 'test',
      assessor: 'agent:test',
      assessed_at: 1_800_000_000,
    };
    const releaseId = await createTask('Release task', { ...DOR, tags: ['release'], spec_check: specCheck }, tagsProject);
    const plainId = await createTask('Plain task', { ...DOR, spec_check: specCheck }, tagsProject);
    const cwd = join(root, 'work');
    const release = await rulesBeforeWork({
      collection: tagsProject, sessionId: 'sess', toolName: 'Write', args: { file_path: join(cwd, 'CHANGELOG.md') }, cwd, taskId: releaseId,
    });
    expect(release).toMatchObject({ action: 'deny' });
    const plain = await rulesBeforeWork({
      collection: tagsProject, sessionId: 'sess', toolName: 'Write', args: { file_path: join(cwd, 'CHANGELOG.md') }, cwd, taskId: plainId,
    });
    expect(plain).toEqual({ action: 'allow' });
  });

  it('warns instead of blocking when the rules block cannot be read', async () => {
    const broken = 'private-rule-gate-broken';
    await publishRules(broken, [], '{not json');
    const result = await rulesBeforeWork({
      collection: broken, sessionId: 'sess', toolName: 'Write', args: { file_path: join(root, 'work/CHANGELOG.md') }, cwd: join(root, 'work'),
    });
    expect(result).toMatchObject({ action: 'warn' });
    if (result.action === 'warn') expect(result.reason).toContain('could not be read');
  });

  it('does not treat diff content lines as changed paths', async () => {
    const diffProject = 'private-rule-gate-diff';
    await publishRules(diffProject, [
      { id: 'no-docs', kind: 'paths', mode: 'block', forbid: ['docs/**'] },
    ]);
    const cwd = join(root, 'work');
    const contentOnly = await rulesBeforeWork({
      collection: diffProject, sessionId: 'sess', toolName: 'apply_patch',
      args: { patch: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n--- docs/guide.md\n+++ docs/guide.md\n*** End Patch' },
      cwd,
    });
    expect(contentOnly).toEqual({ action: 'allow' });
    const header = await rulesBeforeWork({
      collection: diffProject, sessionId: 'sess', toolName: 'apply_patch',
      args: { patch: '*** Begin Patch\n*** Update File: docs/guide.md\n@@\n-a\n+b\n*** End Patch' },
      cwd,
    });
    expect(header).toMatchObject({ action: 'deny' });
  });

  it('matches protected-path categories against the repository root, not the session cwd', async () => {
    const project = 'private-rule-gate-monorepo';
    const repo = join(root, 'monorepo');
    mkdirSync(join(repo, 'packages', 'widgets', 'src'), { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    await publishRules(project, [
      { id: 'protected-only', kind: 'paths', mode: 'block', when: { categories: ['protected_paths'] }, forbid: ['packages/widgets/src/**'] },
    ], undefined, '```yapa-lifecycle\n{"protected_paths":["packages/widgets/src/**"]}\n```');
    const cwd = join(repo, 'packages', 'widgets');
    const result = await rulesBeforeWork({
      collection: project, sessionId: 'sess', toolName: 'Edit',
      args: { file_path: join(cwd, 'src', 'x.ts') }, cwd,
    });
    expect(result).toMatchObject({ action: 'deny' });
    if (result.action === 'deny') expect(result.reason).toContain('protected-only');
  });

  it('warns when a push\'s changed paths cannot be determined', async () => {
    const repo = join(root, 'repo-no-upstream');
    mkdirSync(repo, { recursive: true });
    const git = (args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
    git(['init', '-q', '-b', 'master']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);
    writeFileSync(join(repo, 'README.md'), 'hello\n');
    git(['add', 'README.md']);
    git(['commit', '-q', '-m', 'initial']);
    const result = await rulesBeforeWork({
      collection: project, sessionId: 'sess', toolName: 'Bash', args: { command: 'git push' }, cwd: repo,
    });
    expect(result).toMatchObject({ action: 'warn' });
    if (result.action === 'warn') expect(result.reason).toContain('could not determine the changed paths');
  });

  it('skips tag-conditioned rules with a warning when the task cannot be read', async () => {
    const project = 'private-rule-gate-missing-task';
    await publishRules(project, [
      { id: 'unless-release', kind: 'paths', mode: 'block', unless: { tags: ['release'] }, forbid: ['CHANGELOG.md'] },
    ]);
    const cwd = join(root, 'work');
    const result = await rulesBeforeWork({
      collection: project, sessionId: 'sess', toolName: 'Edit',
      args: { file_path: join(cwd, 'CHANGELOG.md') }, cwd, taskId: 'tester-999999',
    });
    expect(result).toMatchObject({ action: 'warn' });
    if (result.action === 'warn') expect(result.reason).toContain('tag-conditioned project rule');
  });

  it('shows and enforces project rules in a checkout with no CLAUDE.md or AGENTS.md', async () => {
    const project = 'private-rule-gate-no-files';
    await publishRules(project, [
      { id: 'no-changelog', kind: 'paths', mode: 'block', forbid: ['CHANGELOG.md'] },
    ]);
    const cwd = join(root, 'checkout-without-instructions');
    mkdirSync(cwd, { recursive: true });
    expect(existsSync(join(cwd, 'CLAUDE.md'))).toBe(false);
    expect(existsSync(join(cwd, 'AGENTS.md'))).toBe(false);
    const lines = projectRulesContextLines(await getProjectRules(project));
    expect(lines.join('\n')).toContain('no-changelog');
    const result = await rulesBeforeWork({
      collection: project, sessionId: 'sess', toolName: 'Write',
      args: { file_path: join(cwd, 'CHANGELOG.md') }, cwd,
    });
    expect(result).toMatchObject({ action: 'deny' });
    if (result.action === 'deny') expect(result.reason).toContain('no-changelog');
  });
});
