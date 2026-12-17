import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { readImpactEvents } from '../impact/index.js';
import { createLocalStore, patchDocument, resetStore, setStore } from '../store/index.js';
import { createTask, createTaskWithMetadata } from './create.js';
import { nextTasks } from './next.js';
import { TaskDefinitionOfReadyError, TaskIntakeError } from './status.js';
import { closeTask, completeTask, getTask, updateTask } from './update.js';

let root: string;
let storeDir: string;
let impactDir: string;
const C = 'private-intake-gate';

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-intake-'));
  storeDir = join(root, 'store');
  impactDir = join(root, 'impact');
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_IMPACT_ENABLED: 'true',
    YAPA_IMPACT_DIR: impactDir,
    YAPA_LOCAL_STORE_PATH: storeDir,
  }));
  setStore(createLocalStore(storeDir));
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

describe('intake gate', () => {
  it('keeps proposed tasks out of the ready queue until accepted with the definition of ready', async () => {
    const id = await createTask('proposed intake item', { status: 'proposed' }, C);
    // A legacy/manual proposal without the creation-time definition of ready.
    await patchDocument(C, id, { value: null, acceptance: null, size_hint: null });
    const before = await nextTasks({ collection: C });
    expect(before.ready.map(t => t.id)).not.toContain(id);
    expect(before.skipped.find(s => s.id === id)?.reason).toContain('proposed');
    await expect(updateTask(id, { status: 'in_progress' }, { actor: 'agent' })).rejects.toThrow(TaskIntakeError);
    await expect(updateTask(id, { status: 'pending' }, { actor: 'agent' })).rejects.toThrow(TaskDefinitionOfReadyError);

    await updateTask(id, {
      status: 'pending',
      value: 'Users can triage unready work without it entering the queue',
      acceptance: 'A proposed task is absent from task_next until this update succeeds',
      size_hint: '<= 1 day',
    }, { actor: 'agent' });
    const accepted = await getTask(id);
    expect(accepted?.metadata).toMatchObject({
      status: 'pending',
      value: 'Users can triage unready work without it entering the queue',
      acceptance: 'A proposed task is absent from task_next until this update succeeds',
      size_hint: '<= 1 day',
    });
    expect((await nextTasks({ collection: C })).ready.map(t => t.id)).toContain(id);
    const acceptedEvent = readImpactEvents().find(e => e.kind === 'task.accepted' && e.collection === C);
    expect(acceptedEvent).toMatchObject({ kind: 'task.accepted', source: 'agent' });
    expect(typeof (acceptedEvent as any).age_seconds).toBe('number');
  });

  it('refuses a proposed task by closing it as cancelled with a reason', async () => {
    const id = await createTask('not worth doing', { status: 'proposed' }, C);
    await closeTask(id, { resolution: 'cancelled', reason: 'outside this quarter' }, { actor: 'agent' });
    const closed = await getTask(id);
    expect(closed?.metadata).toMatchObject({ status: 'complete', resolution: 'cancelled', close_reason: 'outside this quarter' });
    const refused = readImpactEvents().find(e => e.kind === 'task.refused' && e.collection === C);
    expect(refused).toMatchObject({ kind: 'task.refused', source: 'agent' });
    expect(typeof (refused as any).age_seconds).toBe('number');
  });

  it('does not let a proposed task be completed as done before it is ready', async () => {
    const id = await createTask('premature completion', { status: 'proposed' }, C);
    await expect(completeTask(id, undefined, { actor: 'agent' })).rejects.toThrow(TaskIntakeError);
    expect((await getTask(id))?.metadata.status).toBe('proposed');
  });

  it('lets the task supervisor claim or close a proposed task from recorded session work', async () => {
    const claimed = await createTask('supervisor claims a proposed task', { status: 'proposed' }, C);
    await updateTask(claimed, { status: 'in_progress' }, { actor: 'supervisor', session: 'sess-sup' });
    expect((await getTask(claimed))?.metadata.status).toBe('in_progress');

    const finished = await createTask('supervisor completes a proposed task', { status: 'proposed' }, C);
    await closeTask(finished, { resolution: 'done', reason: 'session work finished' }, { actor: 'supervisor', session: 'sess-sup' });
    expect((await getTask(finished))?.metadata).toMatchObject({
      status: 'complete', resolution: 'done', close_reason: 'session work finished',
    });
    expect(readImpactEvents().some(e =>
      e.kind === 'task.accepted' && e.collection === C && e.source === 'supervisor')).toBe(true);
  });

  it('still gates proposed tasks for non-supervisor actors', async () => {
    const id = await createTask('ordinary proposal stays gated', { status: 'proposed' }, C);
    await expect(updateTask(id, { status: 'in_progress' }, { actor: 'user' })).rejects.toThrow(TaskIntakeError);
    await expect(completeTask(id, undefined, { actor: 'script' })).rejects.toThrow(TaskIntakeError);
    expect((await getTask(id))?.metadata.status).toBe('proposed');
  });

  it('requires the definition of ready when a create explicitly asks for ready', async () => {
    await expect(createTask('ready without a specification', { status: 'pending' }, C)).rejects.toThrow(TaskDefinitionOfReadyError);
    const id = await createTask('ready with a specification', {
      status: 'pending',
      value: 'Show the intake gate',
      acceptance: 'The task is visible in task_next',
      size_hint: 'small',
    }, C);
    expect((await getTask(id))?.metadata.status).toBe('pending');
  });

  it('defaults an omitted status to proposed intake instead of pending', async () => {
    const made = await createTaskWithMetadata('status omitted intake item', {}, C);
    expect(made.created).toBe(true);
    expect(made.metadata.status).toBe('proposed');
    expect(made.metadata.value).toBeTruthy();
    expect(made.metadata.acceptance).toBeTruthy();
    expect(made.metadata.size_hint).toBeTruthy();
    expect((await getTask(made.id))?.metadata.status).toBe('proposed');
    expect((await nextTasks({ collection: C })).ready.map(t => t.id)).not.toContain(made.id);
    await expect(updateTask(made.id, { status: 'in_progress' }, { actor: 'agent' })).rejects.toThrow(TaskIntakeError);

    const specified = await createTaskWithMetadata('status omitted but specified', {
      value: 'A complete definition of ready still waits for acceptance',
      acceptance: 'The task stays proposed despite explicit ready fields',
      size_hint: 'small',
    }, C);
    expect(specified.metadata.status).toBe('proposed');

    const viaCreate = await createTask('status omitted via createTask', {}, C);
    expect((await getTask(viaCreate))?.metadata.status).toBe('proposed');
  });
});
