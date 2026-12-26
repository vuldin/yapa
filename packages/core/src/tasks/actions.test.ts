import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, resetStore, setStore } from '../store/index.js';
import {
  createTask, createTaskWithMetadata, getTask, listTaskActions, runTaskAction, TaskActionError,
  taskRequiresFinishBeforeCompletion, taskRequiresFinishForIntegration, updateTask, listTasks,
} from '../index.js';
import { getWorkstreamFlow } from '../flows/workstream.js';

let root: string;
const C = 'private-action-surface';
const DOR = { status: 'pending' as const, value: 'v', acceptance: 'a', size_hint: 'small' };

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-actions-'));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_SYNC_ENABLED: 'false',
    YAPA_LOCAL_STORE_PATH: join(root, 'store'),
    YAPA_LOCAL_COORD_DIR: join(root, 'coord'),
    YAPA_LEASE_STATE_DIR: join(root, 'leases'),
    YAPA_TASK_VERIFICATION_STRICT: 'false',
  }));
  setStore(createLocalStore(join(root, 'store')));
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

describe('task action surface', () => {
  it('lists only the actions valid for the current state and rejects an invalid one', async () => {
    const plan = await listTaskActions(C);
    expect(plan.actions.map(action => action.name)).toEqual(['plan.workstream']);
    expect(plan.actions[0].input_schema).toMatchObject({ type: 'object' });

    const ready = await createTask('Ready task', DOR, C);
    expect((await listTaskActions(C, ready)).actions).toEqual([]);
    await expect(runTaskAction({
      collection: C, action: 'finish', taskId: ready,
    })).rejects.toThrow(/not valid/);

    const working = await createTask('Working task', DOR, C);
    await updateTask(working, { status: 'in_progress' }, { session: 'sess-action' });
    expect((await listTaskActions(C, working)).actions.map(action => action.name)).toEqual(['finish']);
    expect((await listTaskActions(C, undefined, 'sess-action')).actions.map(action => action.name))
      .toEqual(['plan.workstream', 'finish']);
    // It is claimed, but this session has no worktree yet.
    await expect(runTaskAction({
      collection: C, action: 'finish', taskId: working, sessionId: 'sess-action',
    })).rejects.toThrow(/worktree/);
    // A created-plan action is not valid for a task state.
    await expect(runTaskAction({
      collection: C, action: 'plan.workstream', taskId: working,
    })).rejects.toBeInstanceOf(TaskActionError);
  });

  it('creates a parented workstream with implementation and final children', async () => {
    const result = await runTaskAction({
      collection: C,
      action: 'plan.workstream',
      sessionId: 'sess-action',
      inputs: {
        title: 'Ship the action surface',
        outcome: 'Agents use YAPA actions instead of remembering procedures.',
        acceptance: 'The action listing, plan.workstream and finish are verified.',
        items: [
          { title: 'Implement action listing' },
          { title: 'Verify finish integration', blocked_by: [0] },
        ],
      },
    });
    expect(result.status).toBe('done');
    expect(result.parent_id).toBe(result.task_id);
    const view = await getWorkstreamFlow(result.parent_id!);
    expect(view.phase).toBe('execute');
    expect(view.implementation).toHaveLength(2);
    expect(Object.keys(view.final).sort()).toEqual(['documentation', 'tests', 'verification']);
    const parent = await getTask(result.parent_id!);
    expect(parent?.metadata.depends_on).toEqual(expect.arrayContaining([
      ...view.implementation,
      ...Object.values(view.final).filter((id): id is string => !!id),
    ]));
    const first = view.implementation.find(id => id);
    const second = view.implementation.find(id => id !== first)!;
    expect((await getTask(second))?.metadata.depends_on).toContain(first);
  });

  it('identifies code work that must go through finish', async () => {
    const plain = await createTask('Plain work', DOR, C);
    expect(await taskRequiresFinishBeforeCompletion(plain)).toBe(false);
    const merged = await createTaskWithMetadata('Integrated code work', {
      ...DOR,
      integration: { status: 'merged', branch: 'b', worktree: '/tmp/wt', commit: 'c', mergeCommit: 'm', updatedAt: 1 },
    }, C);
    expect(await taskRequiresFinishBeforeCompletion(merged.id)).toBe(true);
    expect(await taskRequiresFinishForIntegration(merged.id)).toBe(true);
    const disguised = await createTaskWithMetadata('Merged code work marked as a program', {
      ...DOR,
      program: true,
      integration: { status: 'merged', branch: 'b', worktree: '/tmp/wt', commit: 'c', mergeCommit: 'm', updatedAt: 1 },
    }, C);
    expect(await taskRequiresFinishBeforeCompletion(disguised.id)).toBe(true);
  });

  it('validates plan items before writing and reconciles a keyed retry', async () => {
    const retryCollection = 'private-action-retry';
    const first = await runTaskAction({
      collection: retryCollection,
      action: 'plan.workstream',
      sessionId: 'sess-retry',
      inputs: { title: 'Retry plan', items: [{ title: 'Retry A' }] },
    });
    const second = await runTaskAction({
      collection: retryCollection,
      action: 'plan.workstream',
      sessionId: 'sess-retry',
      inputs: {
        title: 'Retry plan',
        items: [{ title: 'Retry A' }, { title: 'Retry B', blocked_by: [0] }],
      },
    });
    expect(second.parent_id).toBe(first.parent_id);
    const view = await getWorkstreamFlow(second.parent_id!);
    expect(view.implementation).toHaveLength(2);
    const children = await Promise.all(view.implementation.map(id => getTask(id)));
    const a = children.find(task => task?.title === 'Retry A')!;
    const b = children.find(task => task?.title === 'Retry B')!;
    expect((await getTask(b.id))?.metadata.depends_on).toContain(a.id);

    const invalidCollection = 'private-action-invalid-plan';
    await expect(runTaskAction({
      collection: invalidCollection,
      action: 'plan.workstream',
      sessionId: 'sess-retry',
      inputs: { title: 'Malformed plan', items: [{ title: 'Valid step' }, { title: '' }] },
    })).rejects.toBeInstanceOf(TaskActionError);
    expect(await listTasks({ collection: invalidCollection })).toEqual([]);
  });
});
