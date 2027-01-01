import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createConfig,
  createLocalStore,
  createTaskWithMetadata,
  getTask,
  getStore,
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
  setConfig(createConfig({
    YAPA_USERNAME: 'tester', YAPA_SYNC_ENABLED: 'false',
    YAPA_LOCAL_STORE_PATH: join(dir, 'store'), YAPA_LOCAL_COORD_DIR: join(dir, 'coord'),
  }));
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

  it('opens a spec-change request as a change item in the open batch', async () => {
    const own = 'private-spec-cli-request';
    const installed = await installBaselineProjectSpec(own);
    await publishHumanSpecEdit({
      project: own,
      expectedRevision: installed.revision.id,
      content: `${installed.revision.content}\n### DEMO-CLI-1 — CLI clause {authority=human-only}\nA CLI clause.\n`,
      approvedBy: 'owner',
      channel: 'test-human',
    });
    const result = await runSpec('request', [
      '--collection', own, '--clauses', 'DEMO-CLI-1', '--title', 'CLI improvement',
      '--reason', 'Clarify the category via CLI.', '--source', 'cli-test:1',
      '--clause-edits', JSON.stringify([{ clause_id: 'DEMO-CLI-1', action: 'replace', content: 'Revised CLI clause.' }]),
    ]);
    expect(result.exit).toBe(0);
    expect(result.json).toMatchObject({
      ok: true,
      collection: own,
      batch: { target: `project:${own}`, clauses: ['DEMO-CLI-1'] },
    });
    const batchId = (result.json as any).batch.id as string;
    const batch = await getTask(batchId);
    expect(batch?.metadata.spec_change_batch.items[0]).toMatchObject({
      clauses: ['DEMO-CLI-1'], goal: 'CLI improvement', details: 'Clarify the category via CLI.',
    });
    expect(result.text).toContain('spec-change batch');
    // Same source merges into the same item; the batch stays the single open one.
    const again = await runSpec('request', [
      '--collection', own, '--clauses', 'DEMO-CLI-1,YAPA-CLI-NEW-1', '--title', 'CLI improvement',
      '--reason', 'Clarify the category via CLI.', '--source', 'cli-test:1',
      '--clause-edits', JSON.stringify([
        { clause_id: 'DEMO-CLI-1', action: 'replace', content: 'Revised CLI clause.' },
        { clause_id: 'YAPA-CLI-NEW-1', action: 'add', content: '### YAPA-CLI-NEW-1 — New CLI rule {authority=human-only}\nAdded by CLI.' },
      ]),
    ]);
    expect(again.exit).toBe(0);
    expect((again.json as any).batch.id).toBe(batchId);
    expect((await getTask(batchId))?.metadata.spec_change_batch.items).toHaveLength(1);
    expect((await getTask(batchId))?.metadata.spec_change_batch.items[0].clauses)
      .toEqual(['DEMO-CLI-1', 'YAPA-CLI-NEW-1']);
    const missingReason = await runSpec('request', [
      '--collection', own, '--clauses', 'DEMO-CLI-1', '--title', 'CLI improvement',
      '--clause-edits', JSON.stringify([{ clause_id: 'DEMO-CLI-1', action: 'replace', content: 'Revised CLI clause.' }]),
    ]);
    expect(missingReason.exit).not.toBe(0);
    expect(missingReason.json).toMatchObject({ ok: false, error: 'reason required' });
    const blankReason = await runSpec('request', [
      '--collection', own, '--clauses', 'DEMO-CLI-1', '--title', 'CLI improvement', '--reason', '   ',
      '--clause-edits', JSON.stringify([{ clause_id: 'DEMO-CLI-1', action: 'replace', content: 'Revised CLI clause.' }]),
    ]);
    expect(blankReason.exit).not.toBe(0);
    expect(blankReason.json).toMatchObject({ ok: false, error: 'reason required' });
    const missingEdits = await runSpec('request', [
      '--collection', own, '--clauses', 'DEMO-CLI-1', '--title', 'CLI improvement', '--reason', 'Clarify via CLI.',
    ]);
    expect(missingEdits.exit).not.toBe(0);
    expect(missingEdits.json).toMatchObject({ ok: false, error: 'clause edits required' });
  });

  it('withdraws a change item with a reason and accepts baseline-only needs only from project-yapa', async () => {
    const own = 'private-spec-cli-withdraw';
    const installed = await installBaselineProjectSpec(own);
    await publishHumanSpecEdit({
      project: own,
      expectedRevision: installed.revision.id,
      content: `${installed.revision.content}\n### DEMO-CLI-W-1 — CLI withdraw clause {authority=human-only}\nA clause.\n`
        + '### DEMO-CLI-W-2 — CLI withdraw second clause {authority=human-only}\nA second clause.\n',
      approvedBy: 'owner',
      channel: 'test-human',
    });
    const first = await runSpec('request', [
      '--collection', own, '--clauses', 'DEMO-CLI-W-1', '--title', 'First need',
      '--reason', 'First need for the clause.', '--source', 'cli-test:withdraw-1',
      '--clause-edits', JSON.stringify([{ clause_id: 'DEMO-CLI-W-1', action: 'replace', content: 'Revised first withdraw clause.' }]),
    ]);
    expect(first.exit).toBe(0);
    const batchId = (first.json as any).batch.id as string;
    const second = await runSpec('request', [
      '--collection', own, '--clauses', 'DEMO-CLI-W-2', '--title', 'Second need',
      '--reason', 'Second need for the clause.', '--source', 'cli-test:withdraw-2',
      '--clause-edits', JSON.stringify([{ clause_id: 'DEMO-CLI-W-2', action: 'replace', content: 'Revised second withdraw clause.' }]),
    ]);
    expect(second.exit).toBe(0);
    const item = (await getTask(batchId))?.metadata.spec_change_batch.items
      .find((candidate: any) => candidate.source === 'cli-test:withdraw-2');
    expect(item).toBeTruthy();
    const withdrawn = await runSpec('withdraw', [
      '--batch', batchId, '--item', item.id, '--reason', 'Duplicate need.',
    ]);
    expect(withdrawn.exit).toBe(0);
    expect(withdrawn.json).toMatchObject({ ok: true, batch: batchId, item: item.id, changed: true });
    expect((await getTask(batchId))?.metadata.spec_change_batch.items.find((candidate: any) => candidate.id === item.id))
      .toMatchObject({ disposition: 'withdrawn', closedReason: 'Duplicate need.' });

    // A baseline-only need outside project-yapa is refused.
    const refused = await runSpec('request', [
      '--collection', own, '--clauses', 'SCOPE-2', '--title', 'Baseline need elsewhere',
      '--reason', 'Should not create a baseline batch here.',
      '--clause-edits', JSON.stringify([{ clause_id: 'SCOPE-2', action: 'replace', content: 'Clarified baseline scope.' }]),
    ]);
    expect(refused.exit).not.toBe(0);
    expect(refused.text).toContain('project-yapa');

    // The project-yapa collection can create its separate baseline batch.
    await installBaselineProjectSpec('project-yapa');
    const allowed = await runSpec('request', [
      '--collection', 'project-yapa', '--clauses', 'SCOPE-2', '--title', 'Clarify baseline scope',
      '--reason', 'Make the baseline scope rule explicit.', '--source', 'cli-test:baseline',
      '--clause-edits', JSON.stringify([{ clause_id: 'SCOPE-2', action: 'replace', content: 'Clarified baseline scope.' }]),
    ]);
    expect(allowed.exit).toBe(0);
    expect(allowed.json).toMatchObject({
      ok: true, collection: 'project-yapa',
      batch: { target: 'baseline', targetText: 'the default spec every new project copies' },
    });
  });

  it('plans and applies the single-batch migration from the CLI idempotently', async () => {
    const own = 'private-spec-cli-migrate';
    const installed = await installBaselineProjectSpec(own);
    const seeded = await publishHumanSpecEdit({
      project: own,
      expectedRevision: installed.revision.id,
      content: `${installed.revision.content}\n### DEMO-MIG-1 — Migration clause {authority=human-only}\nA clause.\n`,
      approvedBy: 'owner',
      channel: 'test-human',
    });
    await getStore().addDocument(own, 'legacy-cli-request', 'Revise project spec: DEMO-MIG-1', {
      type: 'task', status: 'pending', priority: 'high', tags: ['spec-change', 'spec'], notes: '',
      spec_change_request: {
        revisionId: seeded.revision.id, clauses: ['DEMO-MIG-1'], target: `project:${own}`,
        proposedChange: 'Change goal: migrate via CLI.',
      },
    });
    await getStore().addDocument(own, 'legacy-cli-wait', 'Waiting on legacy request', {
      type: 'task', status: 'proposed', priority: 'high', tags: [], notes: '',
      depends_on: ['legacy-cli-request'],
      spec_gate: { kind: 'spec-change', reason: 'Waiting', next_actor: 'agent', target: 'legacy-cli-request' },
    });
    const dry = await runSpec('migrate-batches', ['--collection', own]);
    expect(dry.exit).toBe(0);
    expect(dry.json).toMatchObject({
      ok: true, dryRun: true,
      counts: { fold: 1, closable: 0, baselineDecision: 0, alreadyFolded: 0, leave: 0 },
    });
    expect(dry.text).toContain('Dry run only');
    expect((await getTask('legacy-cli-request'))?.metadata.status).toBe('pending');
    const applied = await runSpec('migrate-batches', ['--collection', own, '--apply']);
    expect(applied.exit).toBe(0);
    expect(applied.json).toMatchObject({ ok: true, dryRun: false, changed: true });
    const batchId = (applied.json as any).batchId as string;
    expect(batchId).toBeTruthy();
    expect((await getTask('legacy-cli-request'))?.metadata).toMatchObject({
      status: 'complete', resolution: 'superseded', superseded_by: batchId,
    });
    expect((await getTask('legacy-cli-wait'))?.metadata.spec_gate.target).toBe(batchId);
    const again = await runSpec('migrate-batches', ['--collection', own, '--apply']);
    expect(again.exit).toBe(0);
    expect(again.json).toMatchObject({ ok: true, dryRun: false, changed: false });
    expect((again.json as any).batchId).toBe(batchId);
    expect((await getTask(batchId))?.metadata.spec_change_batch.items).toHaveLength(1);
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
