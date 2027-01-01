import { describe, it, expect, beforeAll, afterAll } from 'vitest';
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
import { registerTools } from './tools.js';

let dir: string;
const tools = new Map<string, any>();
const exec = { signal: new AbortController().signal } as any;
const run = async (name: string, args: Record<string, any>) => {
  const def = tools.get(name);
  const value = await def.execute(args, exec);
  return { value, text: def.output.render(args, value)[0].text as string };
};

const DOR = {
  value: 'Why this matters',
  acceptance: 'A check that proves it is done',
  size_hint: '<= 1 day',
};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-dsh-spec-tools-'));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester', YAPA_SYNC_ENABLED: 'false',
    YAPA_LOCAL_STORE_PATH: join(dir, 'store'), YAPA_LOCAL_COORD_DIR: join(dir, 'coord'),
  }));
  setStore(createLocalStore(join(dir, 'store')));
  registerTools({ tools: { register: (def: any) => { tools.set(def.name, def); return () => {}; } } } as any);
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

describe('DSH project spec tools', () => {
  const project = 'private-spec-tools';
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

  const check = (outcome: string, clauses = ['SCOPE-2']) => ({
    revision,
    outcome,
    clauses,
    rationale: 'The task was assessed against the active project spec.',
    assessor: 'agent:test',
    assessed_at: 1_800_000_000,
  });

  it('reads the active spec and clause metadata through the DSH tool', async () => {
    expect(tools.has('yapa_project_spec')).toBe(true);
    expect([...tools.keys()].some(name => /approve/i.test(name))).toBe(false);
    const result = await run('yapa_project_spec', { collection: project });
    expect(result.value.spec).toMatchObject({
      revision,
      clauses: expect.arrayContaining([
        expect.objectContaining({ id: 'SCOPE-2', authority: 'human-only', body: expect.stringContaining('prohibition is not permission') }),
      ]),
    });
    expect(result.text).toContain(`Revision: ${revision}`);
    expect(result.text).toContain('**SCOPE-2**');
    expect(result.text).toContain('**Content:**');
  });

  it('shows parsed project rules and a rules error in the project spec text', async () => {
    const publishRules = async (name: string, rulesBlock: string) => {
      const installed = await installBaselineProjectSpec(name);
      const content = `${installed.revision.content}\n${rulesBlock}\n`;
      const approval = await recordHumanSpecApproval({
        project: name,
        content,
        parentRevisionId: installed.revision.id,
        evidence: 'rules render test',
        approvedBy: 'tester',
        channel: 'test-human',
      });
      await publishProjectSpecRevision({
        project: name,
        parentRevisionId: installed.revision.id,
        content,
        origin: 'human-approved',
        authorityBasis: `human approval ${approval.id}`,
        evidence: 'rules render test',
        approvalId: approval.id,
      });
    };

    const withRules = 'private-spec-tools-rules';
    await publishRules(withRules, '```yapa-rules\n{"rules":[{"id":"no-release-files","kind":"paths","mode":"block","forbid":["CHANGELOG.md"]}]}\n```');
    const result = await run('yapa_project_spec', { collection: withRules });
    expect(result.value.spec.rules).toEqual([{
      id: 'no-release-files', kind: 'paths', mode: 'block', forbid: ['CHANGELOG.md'],
    }]);
    expect(result.text).toContain('**Rules:**');
    expect(result.text).toContain('- no-release-files [block] paths: forbid CHANGELOG.md');

    const malformed = 'private-spec-tools-bad-rules';
    await publishRules(malformed, '```yapa-rules\n{not json\n```');
    const bad = await run('yapa_project_spec', { collection: malformed });
    expect(bad.value.spec.rules).toEqual([]);
    expect(bad.value.spec.rulesError).toContain('not valid JSON');
    expect(bad.text).toContain('- (none)');
    expect(bad.text).toContain('Rules error:');
  });

  it('shows ready, gated, and conflicting tasks consistently in list, detail and next', async () => {
    const ready = await createTaskWithMetadata('Ready task', {
      status: 'pending', ...DOR, spec_check: check('conforms'),
    }, project);
    const fix = await createTaskWithMetadata('Restore the existing behavior', {
      status: 'pending', ...DOR, spec_check: check('defect-fix'),
    }, project);
    const gated = await createTaskWithMetadata('Needs a spec change', {
      status: 'pending', ...DOR, spec_check: { ...check('needs-spec-change'), revise: ['DEMO-CATEGORY-1'] },
    }, project);
    const conflict = await createTaskWithMetadata('Conflicts with the spec', {
      status: 'pending', ...DOR, spec_check: check('conflict'),
    }, project);

    const detail = await run('yapa_task_list', { id: gated.id });
    expect(detail.value.tasks[0]).toMatchObject({
      id: gated.id,
      spec_check: { revision, outcome: 'needs-spec-change', clauses: ['SCOPE-2'] },
      spec_gate: { kind: 'spec-change', next_actor: 'agent' },
      spec_admission: { applicable: true, ready: false, revision },
    });
    expect(detail.text).toContain('Spec check: needs-spec-change');
    expect(detail.text).toContain('; revise: DEMO-CATEGORY-1');
    expect(detail.text).toContain('Spec gate: spec-change → agent');
    expect(detail.text).toContain(`target: ${project}'s own spec`);
    const requestDetail = await run('yapa_task_list', { id: gated.metadata.spec_gate.target });
    expect(requestDetail.text).toContain(
      `Spec change request — target: ${project}'s own spec; clauses DEMO-CATEGORY-1 against revision ${revision}`,
    );

    const fixDetail = await run('yapa_task_list', { id: fix.id });
    expect(fixDetail.value.tasks[0]).toMatchObject({
      spec_check: { revision, outcome: 'defect-fix' },
      spec_admission: { applicable: true, ready: true, revision },
    });
    expect(fixDetail.text).toContain(`Spec check: fix (defect-fix) @ ${revision}`);

    const list = await run('yapa_task_list', { collection: project });
    const listed = new Map(list.value.tasks.map((task: any) => [task.id, task]));
    expect(listed.get(ready.id)).toMatchObject({
      spec_check: { outcome: 'conforms' },
      spec_admission: { applicable: true, ready: true },
    });
    expect(listed.get(conflict.id)).toMatchObject({
      spec_gate: { kind: 'human-decision', next_actor: 'human' },
    });
    expect(list.text).toContain('[spec check needs-spec-change');
    expect(list.text).toContain('[spec check fix (defect-fix)');
    expect(list.text).toContain('[gate human-decision→human');

    const next = await run('yapa_task_next', { collection: project });
    expect(next.value.summary).toContain(`**${ready.id}**`);
    expect(next.value.summary).toContain(`spec check conforms @ ${revision}`);
    expect(next.value.summary).toContain(`**${fix.id}**`);
    expect(next.value.summary).toContain(`spec check fix (defect-fix) @ ${revision}`);
    expect(next.value.summary).toContain(`${gated.id}:`);
    expect(next.value.summary).toContain('gate spec-change→agent');
    expect(next.value.summary).toContain(`${conflict.id}:`);
    expect(next.value.summary).toContain('gate human-decision→human');
  });

  it('shows an override next to the overridden clause in task detail and list', async () => {
    const overrideProject = 'private-spec-tools-override';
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
    const detail = await run('yapa_task_list', { id: task.id });
    expect(detail.text).toContain('Spec check: conforms');
    expect(detail.text).toContain('SCOPE-2 (overridden by DEMO-SCOPE-1)');
    const list = await run('yapa_task_list', { collection: overrideProject });
    expect(list.text).toContain(`spec check conforms @ ${published.revision.id} (SCOPE-2 (overridden by DEMO-SCOPE-1))`);
    const specRead = await run('yapa_project_spec', { collection: overrideProject });
    expect(specRead.text).toContain('**DEMO-SCOPE-1** Local scope [human-only] overrides SCOPE-2');
  });
});
