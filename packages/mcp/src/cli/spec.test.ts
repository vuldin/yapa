import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createConfig,
  createLocalStore,
  createTaskWithMetadata,
  installBaselineProjectSpec,
  publishProjectSpecRevision,
  recordHumanSpecApproval,
  publishHumanSpecEdit,
  resetConfig,
  resetStore,
  setConfig,
  setStore,
} from '@yapa/core';
import { runSpec } from './spec.js';
import { runTask } from './task.js';

let dir: string;

const DOR = {
  value: 'Why this matters',
  acceptance: 'A check that proves it is done',
  size_hint: '<= 1 day',
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-cli-spec-'));
  setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_SYNC_ENABLED: 'false' }));
  setStore(createLocalStore(join(dir, 'store')));
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

describe('yapa spec', () => {
  const project = 'private-spec-cli';
  let revision: string;

  beforeAll(async () => {
    const installed = await installBaselineProjectSpec(project);
    const seeded = await publishHumanSpecEdit({
      project,
      expectedRevision: installed.revision.id,
      content: `${installed.revision.content}\n### DEMO-CATEGORY-1 — Category {authority=human-only}\nA project category.\n`,
      approvedBy: 'owner',
      channel: 'test-human',
    });
    revision = seeded.revision.id;
  });

  const check = (outcome: string) => ({
    revision,
    outcome,
    clauses: ['SCOPE-2'],
    ...(outcome === 'needs-spec-change' || outcome === 'auto-amendable' ? { revise: ['DEMO-CATEGORY-1'] } : {}),
    rationale: 'The task was assessed against the active project spec.',
    assessor: 'agent:test',
    assessed_at: 1_800_000_000,
  });

  it('shows the active spec revision, clauses and content', async () => {
    const result = await runSpec('show', ['--collection', project]);
    expect(result.exit).toBe(0);
    expect(result.json).toMatchObject({
      ok: true,
      collection: project,
      spec: {
        revision,
        clauses: expect.arrayContaining([
          expect.objectContaining({ id: 'SCOPE-2', authority: 'human-only', body: expect.any(String) }),
        ]),
        content: expect.any(String),
      },
    });
    expect(result.text).toContain(`Revision: ${revision}`);
    expect(result.text).toContain('- SCOPE-2 Spec silence is not permission [human-only]');
  });

  it('shows parsed project rules and a rules error in the readable output', async () => {
    const publishRules = async (name: string, rulesBlock: string) => {
      const installed = await installBaselineProjectSpec(name);
      const content = `${installed.revision.content}\n${rulesBlock}\n`;
      const approval = await recordHumanSpecApproval({
        project: name,
        content,
        parentRevisionId: installed.revision.id,
        evidence: 'rules CLI test',
        approvedBy: 'tester',
        channel: 'test-human',
      });
      await publishProjectSpecRevision({
        project: name,
        parentRevisionId: installed.revision.id,
        content,
        origin: 'human-approved',
        authorityBasis: `human approval ${approval.id}`,
        evidence: 'rules CLI test',
        approvalId: approval.id,
      });
    };

    const withRules = 'private-spec-cli-rules';
    await publishRules(withRules, '```yapa-rules\n{"rules":[{"id":"no-release-files","kind":"paths","mode":"block","forbid":["CHANGELOG.md"]}]}\n```');
    const result = await runSpec('show', ['--collection', withRules]);
    expect(result.exit).toBe(0);
    expect(result.json).toMatchObject({
      spec: { rules: [{ id: 'no-release-files', kind: 'paths', mode: 'block', forbid: ['CHANGELOG.md'] }] },
    });
    expect(result.text).toContain('Rules:');
    expect(result.text).toContain('- no-release-files [block] paths: forbid CHANGELOG.md');

    const malformed = 'private-spec-cli-bad-rules';
    await publishRules(malformed, '```yapa-rules\n{not json\n```');
    const bad = await runSpec('show', ['--collection', malformed]);
    expect(bad.exit).toBe(0);
    expect(bad.json).toMatchObject({ spec: { rules: [] } });
    expect((bad.json.spec as any).rulesError).toContain('not valid JSON');
    expect(bad.text).toContain('- (none)');
    expect(bad.text).toContain('Rules error:');
  });

  it('shows a gated task with the same spec facts in task show and list', async () => {
    const task = await createTaskWithMetadata('Needs a spec change', {
      status: 'pending', ...DOR, spec_check: check('needs-spec-change'),
    }, project);
    const shown = await runTask('show', [task.id]);
    expect(shown.exit).toBe(0);
    expect(shown.json).toMatchObject({
      ok: true,
      task: {
        id: task.id,
        spec_check: { revision, outcome: 'needs-spec-change', clauses: ['SCOPE-2'] },
        spec_gate: { kind: 'spec-change', next_actor: 'agent' },
        spec_admission: { applicable: true, ready: false, revision },
      },
    });
    expect(shown.text).toContain('Spec revision: ' + revision);
    expect(shown.text).toContain('Spec check: needs-spec-change @ ' + revision);
    expect(shown.text).toContain('Spec gate: spec-change → agent');
    expect(shown.text).toContain(`target: ${project}'s own spec`);
    const requestId = task.metadata.spec_gate?.target as string;
    const requestShown = await runTask('show', [requestId]);
    expect(requestShown.text).toContain(
      `Spec change request — target: ${project}'s own spec; clauses DEMO-CATEGORY-1 against revision ${revision}`,
    );
    const listed = await runTask('list', ['--collection', project]);
    const found = (listed.json.tasks as any[]).find(item => item.id === task.id);
    expect(found).toMatchObject({
      spec_check: { outcome: 'needs-spec-change' },
      spec_gate: { kind: 'spec-change', next_actor: 'agent' },
    });
  });

  it('labels a defect-fix admission as a fix and shows its revise list', async () => {
    const task = await createTaskWithMetadata('Restore the existing behavior', {
      status: 'pending', ...DOR, spec_check: check('defect-fix'),
    }, project);
    const shown = await runTask('show', [task.id]);
    expect(shown.exit).toBe(0);
    expect(shown.text).toContain('Spec check: fix (defect-fix) @ ' + revision);
    expect(shown.json).toMatchObject({
      ok: true,
      task: {
        spec_check: { outcome: 'defect-fix' },
        spec_admission: { applicable: true, ready: true, revision },
      },
    });
    const revising = await createTaskWithMetadata('Add a revised behavior', {
      status: 'pending', ...DOR, spec_check: { ...check('needs-spec-change'), revise: ['SCOPE-2'] },
    }, project);
    const revisingShown = await runTask('show', [revising.id]);
    expect(revisingShown.text).toContain('Spec check: needs-spec-change @ ' + revision);
    expect(revisingShown.text).toContain('; revise: SCOPE-2');
  });

  it('shows an override next to the overridden clause in task show and list', async () => {
    const overrideProject = 'private-spec-cli-override';
    const installed = await installBaselineProjectSpec(overrideProject);
    const published = await publishHumanSpecEdit({
      project: overrideProject,
      expectedRevision: installed.revision.id,
      content: `${installed.revision.content}\n### DEMO-SCOPE-1 — Local scope {authority=human-only} {overrides=SCOPE-2}\nLocal scope.\n`,
      approvedBy: 'owner',
      channel: 'test-human',
    });
    const task = await createTaskWithMetadata('Task citing an overridden clause', {
      status: 'pending', ...DOR,
      spec_check: {
        revision: published.revision.id,
        outcome: 'conforms',
        clauses: ['SCOPE-2'],
        rationale: 'The local override still permits this.',
        assessor: 'agent:test',
        assessed_at: 1_800_000_000,
      },
    }, overrideProject);
    const shown = await runTask('show', [task.id]);
    expect(shown.exit).toBe(0);
    expect(shown.text).toContain('SCOPE-2 (overridden by DEMO-SCOPE-1)');
    const listed = await runTask('list', ['--collection', overrideProject]);
    const found = (listed.json.tasks as any[]).find(item => item.id === task.id);
    expect(found).toMatchObject({
      spec_admission: {
        revision: published.revision.id,
        overrides: [{ clause: 'SCOPE-2', by: ['DEMO-SCOPE-1'] }],
      },
    });
    const specShown = await runSpec('show', ['--collection', overrideProject]);
    expect(specShown.text).toContain('- DEMO-SCOPE-1 Local scope [human-only] overrides SCOPE-2');
  });
});
