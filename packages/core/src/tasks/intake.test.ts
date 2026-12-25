import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { readImpactEvents } from '../impact/index.js';
import { createLocalStore, patchDocument, resetStore, setStore } from '../store/index.js';
import { createTask, createTaskWithMetadata } from './create.js';
import { nextTasks } from './next.js';
import { TaskDefinitionOfReadyError, TaskIntakeError, TaskPausedError } from './status.js';
import { closeTask, completeTask, getTask, TaskStatusMismatchError, updateTask } from './update.js';
import { applyWorkItems } from './supervise.js';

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
  it('keeps proposed tasks without a definition of ready out of the ready queue', async () => {
    const id = await createTask('proposed intake item', { status: 'proposed' }, C);
    // A legacy/manual proposal without the creation-time definition of ready.
    await patchDocument(C, id, { value: null, acceptance: null, size_hint: null });
    const before = await nextTasks({ collection: C });
    expect(before.ready.map(t => t.id)).not.toContain(id);
    expect(before.skipped.find(s => s.id === id)?.reason).toMatch(/^definition of ready is incomplete/);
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

  it('offers an unblocked intake task with complete ready fields and accepts it on claim', async () => {
    const C2 = 'private-intake-agent-claim';
    const id = await createTask('agent-acceptable intake item', { status: 'proposed' }, C2);
    const human = await createTask('human-only intake item', { status: 'proposed', tags: ['needs-human'] }, C2);
    const before = await nextTasks({ collection: C2 });
    expect(before.ready.map(t => t.id)).toContain(id);
    expect(before.ready.map(t => t.id)).not.toContain(human);

    const claimed = await nextTasks({ collection: C2, claim: true, session: 'sess-intake-claim' });
    expect(claimed.claimed).toMatchObject({ kind: 'granted', id });
    expect((await getTask(id))?.metadata.status).toBe('in_progress');
    expect((await getTask(human))?.metadata.status).toBe('proposed');
  });

  it('does not accept an intake task that moved on from a stale snapshot', async () => {
    const C2 = 'private-intake-stale-accept';
    const claimed = await createTask('intake claimed elsewhere', { status: 'proposed' }, C2);
    await updateTask(claimed, { status: 'pending' }, { actor: 'agent' });
    await updateTask(claimed, { status: 'in_progress' }, { session: 'sess-other', actor: 'agent' });
    await expect(updateTask(claimed, { status: 'pending' }, {
      actor: 'agent', expectedStatus: 'proposed',
    })).rejects.toThrow(TaskStatusMismatchError);
    expect((await getTask(claimed))?.metadata).toMatchObject({
      status: 'in_progress',
      claim: { session: 'sess-other' },
    });

    const refused = await createTask('intake refused by a person', { status: 'proposed' }, C2);
    await closeTask(refused, { resolution: 'cancelled', reason: 'not worth doing' }, { actor: 'agent' });
    await expect(updateTask(refused, { status: 'pending' }, {
      actor: 'agent', expectedStatus: 'proposed',
    })).rejects.toThrow(TaskStatusMismatchError);
    expect((await getTask(refused))?.metadata).toMatchObject({
      status: 'complete',
      resolution: 'cancelled',
    });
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

  it('gates the task supervisor like every other actor (YAPA-FLOW-1, vuldin-766)', async () => {
    const claimed = await createTask('supervisor cannot start a proposed task', { status: 'proposed' }, C);
    await expect(updateTask(claimed, { status: 'in_progress' }, { actor: 'supervisor', session: 'sess-sup' }))
      .rejects.toThrow(TaskIntakeError);
    const finished = await createTask('supervisor cannot complete a proposed task', { status: 'proposed' }, C);
    await expect(closeTask(finished, { resolution: 'done', reason: 'session work finished' }, { actor: 'supervisor', session: 'sess-sup' }))
      .rejects.toThrow(TaskIntakeError);
    expect((await getTask(claimed))?.metadata.status).toBe('proposed');
    expect((await getTask(finished))?.metadata.status).toBe('proposed');
  });

  it('lets the supervisor accept then claim recorded session work, and leaves a refused task proposed', async () => {
    const ready = await createTask('supervisor accepts and claims session work', {
      status: 'proposed', value: 'v', acceptance: 'a', size_hint: '<= 1 day', created_by_session: 'sess-sup',
    }, C);
    const noDor = await createTask('supervisor cannot accept work without a definition of ready', {
      status: 'proposed', created_by_session: 'sess-sup',
    }, C);
    // Proposals get suggested ready fields at creation; clear them so admission refuses.
    await patchDocument(C, noDor, { value: '', acceptance: '', size_hint: '' });
    const r = await applyWorkItems(C, 'sess-sup', [
      { title: 'supervisor accepts and claims session work', state: 'in_progress', certain: false, tags: [], task_id: ready },
      { title: 'supervisor cannot accept work without a definition of ready', state: 'in_progress', certain: false, tags: [], task_id: noDor },
    ] as any);
    expect(r.claimed).toEqual([ready]);
    expect((await getTask(ready))?.metadata.status).toBe('in_progress');
    expect((await getTask(noDor))?.metadata.status).toBe('proposed');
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
    // The ready queue offers unblocked intake so an agent can accept and
    // claim it; an explicit proposed -> in_progress update still cannot skip
    // acceptance.
    expect((await nextTasks({ collection: C })).ready.map(t => t.id)).toContain(made.id);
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

  it('keeps pause as an attribute and still gates intake with the definition of ready', async () => {
    const C = 'private-intake-blocked-gate';
    const paused = await createTaskWithMetadata('paused without ready fields', { status: 'proposed', paused: true, blockedReason: 'waiting' }, C);
    expect(paused.metadata).toMatchObject({ status: 'proposed', paused: true });
    await patchDocument(C, paused.id, { value: null, acceptance: null, size_hint: null });
    await expect(updateTask(paused.id, { status: 'pending' }, { actor: 'agent' }))
      .rejects.toBeInstanceOf(TaskPausedError);
    await updateTask(paused.id, { paused: false }, { actor: 'agent' });
    await expect(updateTask(paused.id, { status: 'pending' }, { actor: 'agent' }))
      .rejects.toBeInstanceOf(TaskDefinitionOfReadyError);
    expect((await getTask(paused.id))?.metadata.status).toBe('proposed');
    await expect(updateTask(paused.id, { status: 'in_progress' }, { actor: 'agent' }))
      .rejects.toBeInstanceOf(TaskIntakeError);
    expect((await getTask(paused.id))?.metadata.status).toBe('proposed');

    const proposed = await createTask('proposed then paused', { status: 'proposed' }, C, { allowDuplicate: true });
    await patchDocument(C, proposed, { value: null, acceptance: null, size_hint: null });
    await updateTask(proposed, { paused: true, blockedReason: 'waiting' }, { actor: 'agent' });
    await expect(updateTask(proposed, { status: 'pending' }, { actor: 'agent' }))
      .rejects.toBeInstanceOf(TaskPausedError);
    expect((await getTask(proposed))?.metadata).toMatchObject({ status: 'proposed', paused: true });
    await updateTask(proposed, { paused: false }, { actor: 'agent' });
    await expect(updateTask(proposed, { status: 'pending' }, { actor: 'agent' }))
      .rejects.toBeInstanceOf(TaskDefinitionOfReadyError);
  });
});
