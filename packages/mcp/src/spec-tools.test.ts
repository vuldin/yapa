import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createConfig,
  createLocalStore,
  createTaskWithMetadata,
  getTask,
  installBaselineProjectSpec,
  listTasks,
  publishHumanSpecChange,
  publishHumanSpecEdit,
  resetConfig,
  resetStore,
  setConfig,
  setHostLLMCaller,
  setStore,
} from '@yapa/core';
import { registerTools } from './tools.js';

let dir: string;
const tools = new Map<string, { handler: (...a: any[]) => any }>();
const call = (name: string, args: Record<string, any>) => tools.get(name)!.handler(args);
const textOf = (result: any): string => result.content.map((block: any) => block.text).join('\n');

const DOR = {
  value: 'Why this matters',
  acceptance: 'A check that proves it is done',
  size_hint: '<= 1 day',
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-mcp-spec-tools-'));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester', YAPA_SYNC_ENABLED: 'false',
    YAPA_LOCAL_STORE_PATH: join(dir, 'store'), YAPA_LOCAL_COORD_DIR: join(dir, 'coord'),
  }));
  setStore(createLocalStore(join(dir, 'store')));
  const server: any = {
    tool: (name: string, ...rest: any[]) => { tools.set(name, { handler: rest[rest.length - 1] }); },
  };
  registerTools(server);
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

describe('MCP project spec tools', () => {
  const project = 'private-spec-mcp-tools';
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

  it('reads the active spec and clause metadata through the MCP tool', async () => {
    expect(tools.has('project_spec')).toBe(true);
    expect([...tools.keys()].some(name => /approve/i.test(name))).toBe(false);
    const text = textOf(await call('project_spec', { collection: project }));
    expect(text).toContain(`Revision: ${revision}`);
    expect(text).toContain('**SCOPE-2** Spec silence is not permission [human-only]');
    expect(text).toContain('The absence of a prohibition is not permission.');
    expect(text).toContain('**Content:**');
  });

  it('opens a spec-change need as a change item in the one open batch', async () => {
    const own = 'private-spec-mcp-batch-request';
    const installed = await installBaselineProjectSpec(own);
    await publishHumanSpecEdit({
      project: own,
      expectedRevision: installed.revision.id,
      content: `${installed.revision.content}\n### DEMO-REQ-1 — Request clause {authority=human-only}\nA request clause.\n`,
      approvedBy: 'owner',
      channel: 'test-human',
    });
    const first = textOf(await call('spec_request', {
      collection: own, clauses: ['DEMO-REQ-1'], title: 'Proactive improvement',
      reason: 'Clarify the category rule.', source: 'test:trigger-1',
      clause_edits: [{ clause_id: 'DEMO-REQ-1', action: 'replace', content: 'A clarified request clause.' }],
    }));
    expect(first).toContain('spec-change batch');
    const batchId = (first.match(/spec-change batch ([^\s(]+)/)?.[1] ?? '') as string;
    expect(batchId).toBeTruthy();
    const batch = await getTask(batchId);
    expect(batch?.metadata.spec_change_batch.items).toHaveLength(1);
    expect(batch?.metadata.spec_change_batch.items[0]).toMatchObject({
      clauses: ['DEMO-REQ-1'], goal: 'Proactive improvement', details: 'Clarify the category rule.',
    });
    // The same trigger merges into the same batch item.
    const again = textOf(await call('spec_request', {
      collection: own, clauses: ['DEMO-REQ-1'], title: 'Proactive improvement again',
      reason: 'second', source: 'test:trigger-1',
      clause_edits: [{ clause_id: 'DEMO-REQ-1', action: 'replace', content: 'A clarified request clause.' }],
    }));
    expect(again).toContain(batchId);
    expect((await getTask(batchId))?.metadata.spec_change_batch.items).toHaveLength(1);
    // A proposed new clause id with the project prefix is accepted.
    const added = textOf(await call('spec_request', {
      collection: own, clauses: ['YAPA-NEW-1'], title: 'Add a project rule',
      reason: 'Add a project-level rule for the new need.', source: 'test:trigger-2',
      clause_edits: [{
        clause_id: 'YAPA-NEW-1', action: 'add',
        content: '### YAPA-NEW-1 — New project rule {authority=human-only}\nNew rule body.',
      }],
    }));
    expect(added).toContain('YAPA-NEW-1');
    expect((await getTask(batchId))?.metadata.spec_change_batch.items).toHaveLength(2);
    await expect(call('spec_request', {
      collection: own, clauses: ['DEMO-REQ-1'], title: 'No generated edits',
      reason: 'This request has no clause edits.', source: 'test:no-edits',
    })).rejects.toThrow(/clause edits/i);
    expect((await getTask(batchId))?.metadata.spec_change_batch.items).toHaveLength(2);

    // A baseline-only need is refused outside project-yapa.
    const refused = await call('spec_request', {
      collection: own, clauses: ['SCOPE-2'], title: 'Baseline need elsewhere',
      reason: 'Should not open a baseline batch in this collection.',
      clause_edits: [{ clause_id: 'SCOPE-2', action: 'replace', content: 'Clarified baseline scope.' }],
    });
    expect(textOf(refused)).toContain('project-yapa');
  });

  it('opens a baseline-only need in the project-yapa collection in its own batch', async () => {
    await installBaselineProjectSpec('project-yapa');
    const added = textOf(await call('spec_request', {
      collection: 'project-yapa', clauses: ['SCOPE-2'], title: 'Clarify baseline scope',
      reason: 'Make the baseline scope rule explicit.', source: 'test:baseline-trigger',
      clause_edits: [{ clause_id: 'SCOPE-2', action: 'replace', content: 'Clarified baseline scope.' }],
    }));
    expect(added).toContain('the default spec every new project copies');
    const batchId = (added.match(/spec-change batch ([^\s(]+)/)?.[1] ?? '') as string;
    expect((await getTask(batchId))?.metadata.spec_change_batch).toMatchObject({ target: 'baseline' });
  });

  it('revalidates a task created through MCP after an approved revision; acceptance stays explicit', async () => {
    const project = 'private-spec-mcp-lifecycle';
    const installed = await installBaselineProjectSpec(project);
    const seeded = await publishHumanSpecEdit({
      project,
      expectedRevision: installed.revision.id,
      content: `${installed.revision.content}\n### DEMO-REPORT-1 — Project report format {authority=human-only}\nProject reports use the team format.\n`,
      approvedBy: 'owner',
      channel: 'test-human',
    });
    const base = seeded.revision;
    setHostLLMCaller(async (request) => {
      if (request.purpose === 'task_spec_check') {
        return JSON.stringify({
          outcome: 'needs-spec-change',
          clauses: ['SCOPE-2'],
          revise: ['DEMO-REPORT-1'],
          edits: [{ clause_id: 'DEMO-REPORT-1', action: 'replace', content: 'Project reports use the approved team format.' }],
          rationale: 'This report needs the project format clause updated.',
        });
      }
      return '';
    });
    try {
      const created = textOf(await call('task_create', {
        collection: project,
        title: 'Add a project report',
        status: 'pending',
        ...DOR,
      }));
      expect(created).toContain('Add a project report');
      const taskId = (await listTasks({ collection: project }))
        .find(task => task.title === 'Add a project report')?.id;
      expect(taskId).toBeTruthy();

      const gated = await getTask(taskId!);
      expect(gated?.metadata.status).toBe('proposed');
      expect(gated?.metadata).toMatchObject({
        spec_check: { revision: base.id, outcome: 'needs-spec-change' },
      });
      const requestId = gated?.metadata.spec_gate?.target as string;
      expect(requestId).toBeTruthy();
      expect(gated?.metadata.spec_gate).toMatchObject({ kind: 'spec-change', next_actor: 'agent' });

      expect(base.content).toContain('## Project-specific clauses');
      const content = base.content.replace(
        'Project reports use the team format.',
        'Project reports use the approved team format.',
      );
      expect(content).toContain('### DEMO-REPORT-1');
      setHostLLMCaller(undefined);
      const published = await publishHumanSpecChange(requestId, {
        content,
        evidence: 'Owner approved the report clause in a test surface.',
        approvedBy: 'owner',
        channel: 'test-human',
      }, {
        assessmentCall: async () => JSON.stringify({
          outcome: 'conforms',
          clauses: ['SCOPE-2'],
          rationale: 'The report is now covered by the approved clause.',
        }),
      });
      expect(published.requestCompleted).toBe(true);

      const admitted = await getTask(taskId!);
      expect(admitted?.metadata).toMatchObject({
        status: 'proposed',
        spec_check: { revision: published.revision.id, outcome: 'conforms' },
      });
      const detail = textOf(await call('task_list', { id: taskId! }));
      expect(detail).toContain(`Spec revision: ${published.revision.id}`);
      expect(detail).toContain('Spec check: conforms');
      // The ready queue offers the revalidated intake task; offering it does
      // not accept it, so its stage stays proposed until an explicit accept.
      expect(textOf(await call('task_next', { collection: project }))).toContain(`**${taskId}**`);
      expect((await getTask(taskId!))?.metadata.status).toBe('proposed');
      const accepted = await call('task_update', { id: taskId!, status: 'pending' });
      expect(accepted.isError).not.toBe(true);
      expect(textOf(await call('task_next', { collection: project }))).toContain(`**${taskId}**`);
    } finally {
      setHostLLMCaller(undefined);
    }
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

    const detail = textOf(await call('task_list', { id: gated.id }));
    expect(detail).toContain(`Spec revision: ${revision}`);
    expect(detail).toContain('Spec check: needs-spec-change @ ' + revision);
    expect(detail).toContain('; revise: DEMO-CATEGORY-1');
    expect(detail).toContain('Spec gate: spec-change → agent');
    expect(detail).toContain(`target: ${project}'s own spec`);
    const fixDetail = textOf(await call('task_list', { id: fix.id }));
    expect(fixDetail).toContain('Spec check: fix (defect-fix) @ ' + revision);
    const requestDetail = textOf(await call('task_list', { id: gated.metadata.spec_gate.target }));
    expect(requestDetail).toContain(`Spec change request — target: ${project}'s own spec; clauses DEMO-CATEGORY-1 against revision ${revision}`);

    const list = textOf(await call('task_list', { collection: project }));
    expect(list).toContain(`[spec check needs-spec-change @ ${revision} (SCOPE-2); gate spec-change→agent ${gated.metadata.spec_gate.target}:`);
    expect(list).toContain(`[spec check conforms @ ${revision} (SCOPE-2)]`);
    expect(list).toContain(`[spec check fix (defect-fix) @ ${revision} (SCOPE-2)]`);
    expect(list).toContain('gate human-decision→human');
    expect(list).toContain(conflict.id);
    expect(list).toContain(ready.id);

    const next = textOf(await call('task_next', { collection: project }));
    expect(next).toContain(`**${ready.id}**`);
    expect(next).toContain(`spec check conforms @ ${revision}`);
    expect(next).toContain(`**${fix.id}**`);
    expect(next).toContain(`spec check fix (defect-fix) @ ${revision}`);
    expect(next).toContain(`${gated.id}:`);
    expect(next).toContain('gate spec-change→agent');
    expect(next).toContain(`${conflict.id}:`);
    expect(next).toContain('gate human-decision→human');
  });

  it('shows an override next to the overridden clause in task detail and list', async () => {
    const overrideProject = 'private-spec-mcp-tools-override';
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
    const detail = textOf(await call('task_list', { id: task.id }));
    expect(detail).toContain('SCOPE-2 (overridden by DEMO-SCOPE-1)');
    const list = textOf(await call('task_list', { collection: overrideProject }));
    expect(list).toContain(`spec check conforms @ ${published.revision.id} (SCOPE-2 (overridden by DEMO-SCOPE-1))`);
    const specRead = textOf(await call('project_spec', { collection: overrideProject }));
    expect(specRead).toContain('**DEMO-SCOPE-1** Local scope [human-only] overrides SCOPE-2');
  });
});
