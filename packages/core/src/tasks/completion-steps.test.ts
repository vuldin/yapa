import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, resetStore, setStore } from '../store/index.js';
import { createTask } from './create.js';
import { getTask, updateTask } from './update.js';
import {
  deriveRequiredSteps, incompleteRequiredSteps, TaskCompletionStepsError,
} from './completion-steps.js';
import {
  installBaselineProjectSpec, publishProjectSpecRevision, recordHumanSpecApproval,
} from '../specs/store.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-completion-steps-'));
  setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_TASK_VERIFICATION_STRICT: 'true' }));
  setStore(createLocalStore(join(dir, 'store')));
});
afterEach(() => {
  resetStore();
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

const DOR = { status: 'pending' as const, value: 'v', acceptance: 'a', size_hint: '<= 1 day' };
const conform = async () => JSON.stringify({ outcome: 'conforms', clauses: ['SCOPE-2'], rationale: 'test' });

async function installWithCommandRule(project: string): Promise<string> {
  const base = (await installBaselineProjectSpec(project)).revision;
  const content = `${base.content}

\`\`\`yapa-rules
${JSON.stringify({
  rules: [{
    id: 'test-command', kind: 'command', mode: 'block', trigger: 'integration',
    command: 'node', args: ['-e', 'true'], timeoutMs: 1000,
  }],
})}
\`\`\`
`;
  const approval = await recordHumanSpecApproval({
    project, content, parentRevisionId: base.id, evidence: 'test rules', approvedBy: 'owner', channel: 'test',
  });
  await publishProjectSpecRevision({
    project, parentRevisionId: base.id, content,
    origin: 'human-approved', authorityBasis: `owner approved (${approval.id})`, evidence: 'test rules', approvalId: approval.id,
  });
  return project;
}

describe('per-task required completion steps', () => {
  it('derives lifecycle, review and block-rule steps from the active project spec', async () => {
    const project = 'private-completion-spec';
    await installWithCommandRule(project);
    const id = await createTask('Change the widget behavior', DOR, project, { specAssessmentCall: conform });
    const task = await getTask(id);
    const steps = task!.metadata.required_steps as Array<{ id: string; status: string }>;
    expect(steps.map(step => step.id)).toEqual(expect.arrayContaining([
      'verification', 'review', 'rule:test-command', 'lifecycle:commit', 'lifecycle:pull_request', 'lifecycle:merge', 'lifecycle:verify_merged',
    ]));
    expect(steps.every(step => step.status === 'pending')).toBe(true);
    expect(incompleteRequiredSteps(steps as any).length).toBe(steps.length);
  });

  it('refuses completion while required steps are pending and admits it after merged integration', async () => {
    const project = 'private-completion-gate';
    await installBaselineProjectSpec(project);
    const id = await createTask('Change the widget behavior', DOR, project, { specAssessmentCall: conform });
    await updateTask(id, { status: 'verifying', evidence: 'The acceptance check passed.' }, { actor: 'agent' });
    await expect(updateTask(id, { status: 'complete' }, { actor: 'agent' }))
      .rejects.toBeInstanceOf(TaskCompletionStepsError);
    const blocked = await getTask(id);
    expect(blocked?.metadata.status).toBe('verifying');
    expect(JSON.stringify(blocked?.metadata.required_steps)).toContain('lifecycle:merge');

    await updateTask(id, {
      integration: {
        status: 'merged',
        branch: 'test-branch',
        commit: 'abc123',
        mergeCommit: 'def456',
        pullRequest: 'https://example.test/pr/1',
        ruleResults: [],
        updatedAt: 1_800_000_000,
      },
    }, { actor: 'agent' });
    const merged = await getTask(id);
    const missing = incompleteRequiredSteps(merged!.metadata.required_steps as any);
    expect(missing).toEqual([]);
    await expect(updateTask(id, { status: 'complete' }, { actor: 'agent' })).resolves.toBeTruthy();
    expect((await getTask(id))?.metadata.status).toBe('complete');
  });

  it('keeps verification as the required step when the collection has no project spec', async () => {
    const steps = await deriveRequiredSteps('private-completion-nospec', { status: 'pending', tags: [] });
    expect(steps.map(step => step.id)).toEqual(['verification']);
  });

  it('does not mark a block rule done just because the change merged without its rule result', async () => {
    const project = 'private-completion-rule-result';
    await installWithCommandRule(project);
    const id = await createTask('Run the custom rule', DOR, project, { specAssessmentCall: conform });
    await updateTask(id, { status: 'verifying', evidence: 'checked' }, { actor: 'agent' });
    await updateTask(id, {
      integration: {
        status: 'merged', branch: 'b', commit: 'c', mergeCommit: 'm', pullRequest: 'p', ruleResults: [], updatedAt: 1,
      },
    }, { actor: 'agent' });
    await expect(updateTask(id, { status: 'complete' }, { actor: 'agent' }))
      .rejects.toBeInstanceOf(TaskCompletionStepsError);
    await updateTask(id, {
      integration: {
        status: 'merged', branch: 'b', commit: 'c', mergeCommit: 'm', pullRequest: 'p',
        ruleResults: [{ id: 'test-command', kind: 'command', mode: 'block', passed: true }], updatedAt: 2,
      },
    }, { actor: 'agent' });
    await expect(updateTask(id, { status: 'complete' }, { actor: 'agent' })).resolves.toBeTruthy();
  });

  it('warns instead of refusing missing required steps when strict verification is disabled', async () => {
    setConfig(createConfig({ YAPA_USERNAME: 'tester', YAPA_TASK_VERIFICATION_STRICT: 'false' }));
    const project = 'private-completion-nonstrict';
    await installBaselineProjectSpec(project);
    const id = await createTask('Non-strict completion', DOR, project, { specAssessmentCall: conform });
    await updateTask(id, { status: 'verifying', evidence: 'checked' }, { actor: 'agent' });
    await expect(updateTask(id, { status: 'complete' }, { actor: 'agent' })).resolves.toBeTruthy();
    const done = await getTask(id);
    expect(done?.metadata.status).toBe('complete');
    expect(JSON.stringify(done?.metadata.required_steps)).toContain('lifecycle:merge');
  });
});
