import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dependencies = vi.hoisted(() => ({
  addDependency: vi.fn(),
  removeDependency: vi.fn(),
}));
vi.mock('./dependencies.js', () => dependencies);

import { createConfig, resetConfig, setConfig } from '../config.js';
import { addDocument, createLocalStore, resetStore, setStore } from '../store/index.js';
import { installBaselineProjectSpec, publishProjectSpecRevision, recordHumanSpecApproval } from '../specs/store.js';
import { setHostLLMCaller } from '../curation/provider.js';
import { createTaskWithMetadata } from './create.js';
import { updateTask } from './update.js';

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-task-spec-link-'));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_SYNC_ENABLED: 'false',
    YAPA_LOCAL_STORE_PATH: join(root, 'store'),
    YAPA_LOCAL_COORD_DIR: join(root, 'coord'),
  }));
  setStore(createLocalStore(join(root, 'store')));
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

afterEach(() => {
  setHostLLMCaller(undefined);
  dependencies.addDependency.mockReset();
  dependencies.removeDependency.mockReset();
});

const dor = {
  value: 'The task is worth doing',
  acceptance: 'The task outcome is checked',
  size_hint: '<= 1 day',
};

describe('spec-change dependency links', () => {
  it('reports an add failure instead of swallowing it', async () => {
    const project = 'private-spec-link-add';
    const installed = await installBaselineProjectSpec(project);
    const content = `${installed.revision.content}\n### DEMO-PROJECT-1 — Project rule {authority=human-only}\nA project-specific rule.\n`;
    const approval = await recordHumanSpecApproval({
      project, content, parentRevisionId: installed.revision.id,
      evidence: 'test project rule', approvedBy: 'tester', channel: 'spec-link-test',
    });
    await publishProjectSpecRevision({
      project, parentRevisionId: installed.revision.id, content,
      origin: 'human-approved', authorityBasis: 'test approval', evidence: 'test project rule',
      approvalId: approval.id,
    });
    await addDocument(project, 'task-link-add', 'Task needing a project spec change', {
      type: 'task', status: 'pending', priority: 'medium', tags: [], notes: '', ...dor,
    });
    setHostLLMCaller(async () => JSON.stringify({
      outcome: 'needs-spec-change',
      clauses: ['DEMO-PROJECT-1'],
      revise: ['DEMO-PROJECT-1'],
      edits: [{ clause_id: 'DEMO-PROJECT-1', action: 'replace', content: 'Revised DEMO-PROJECT-1.' }],
      rationale: 'Needs a spec change.',
    }));
    dependencies.addDependency.mockRejectedValue(new Error('dependency store offline'));
    dependencies.removeDependency.mockResolvedValue(undefined);

    await expect(updateTask('task-link-add', { status: 'in_progress' }, { session: 'link-add', actor: 'agent' }))
      .rejects.toThrow(/Spec-change dependency link update failed.*could not add the dependency/);
    expect(dependencies.addDependency).toHaveBeenCalledWith('task-link-add', expect.any(String));
  });

  it('reports a remove failure when a stale spec-change target is cleared', async () => {
    const project = 'private-spec-link-remove';
    const { revision } = await installBaselineProjectSpec(project);
    await addDocument(project, 'task-remove-link', 'Task with an old spec-change target', {
      type: 'task',
      status: 'pending',
      priority: 'medium',
      tags: [],
      notes: '',
      ...dor,
      spec_check: {
        revision: revision.id,
        outcome: 'conforms',
        clauses: ['SCOPE-2'],
        rationale: 'Inside the spec.',
        assessor: 'agent:test',
        assessed_at: 1_800_000_000,
      },
      spec_gate: {
        kind: 'spec-change',
        reason: 'waiting on a withdrawn request',
        next_actor: 'agent',
        target: 'old-missing-request',
      },
    });
    setHostLLMCaller(async () => JSON.stringify({
      outcome: 'conforms', clauses: ['SCOPE-2'], rationale: 'Inside the spec.',
    }));
    dependencies.removeDependency.mockRejectedValue(new Error('dependency store offline'));
    dependencies.addDependency.mockResolvedValue(undefined);

    await expect(updateTask('task-remove-link', { status: 'in_progress' }, { session: 'link-remove', actor: 'agent' }))
      .rejects.toThrow(/Spec-change dependency link update failed.*could not remove the dependency/);
    expect(dependencies.removeDependency).toHaveBeenCalledWith('task-remove-link', 'old-missing-request');
    expect(dependencies.addDependency).not.toHaveBeenCalled();
  });
});
