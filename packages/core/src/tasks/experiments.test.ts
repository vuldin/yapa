import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { buildFlowReport } from '../impact/index.js';
import { createLocalStore, resetStore, setStore } from '../store/index.js';
import { createTask } from './create.js';
import { TaskExperimentError } from './status.js';
import { completeTask, getTask, updateTask } from './update.js';

let root: string;
let storeDir: string;
let impactDir: string;

const ready = {
  value: 'A timeboxed spike can test the assumption cheaply',
  acceptance: 'The hypothesis is tested and an outcome is recorded',
  size_hint: '<= 1 day',
};
const experiment = {
  ...ready,
  task_type: 'experiment' as const,
  hypothesis: 'A local index cuts feed latency in half',
  discard_criteria: 'Stop if p95 latency does not improve after one day',
};

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-experiments-'));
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

describe('experiment tasks', () => {
  it('requires a hypothesis and discard criteria for a ready experiment', async () => {
    const C = 'private-experiments-ready';
    await expect(createTask('spike without a plan', {
      ...ready,
      task_type: 'experiment',
      status: 'pending',
    }, C)).rejects.toThrow(TaskExperimentError);

    const id = await createTask('spike with a plan', {
      ...experiment,
      status: 'pending',
    }, C);
    expect((await getTask(id))?.metadata).toMatchObject({
      task_type: 'experiment',
      hypothesis: experiment.hypothesis,
      discard_criteria: experiment.discard_criteria,
    });
  });

  it('requires a valid outcome to complete and records it', async () => {
    const C = 'private-experiments-outcome';
    const id = await createTask('spike with an outcome', { ...experiment, status: 'pending' }, C);
    await updateTask(id, { status: 'in_progress' }, { session: 'sess-exp', actor: 'agent' });
    await updateTask(id, { status: 'verifying' }, { session: 'sess-exp', actor: 'agent' });
    await expect(updateTask(id, { outcome: 'maybe' as any })).rejects.toThrow(TaskExperimentError);
    await expect(completeTask(id, undefined, { session: 'sess-exp', actor: 'agent' }, {}, { evidence: 'benchmark ran' }))
      .rejects.toThrow(TaskExperimentError);

    await completeTask(id, undefined, { session: 'sess-exp', actor: 'agent' }, {}, { evidence: 'benchmark ran', outcome: 'reject' });
    expect((await getTask(id))?.metadata).toMatchObject({ status: 'complete', outcome: 'reject' });
  });

  it('counts experiments as WIP but excludes their closure from throughput and rework', async () => {
    const C = 'private-experiments-flow';
    const id = await createTask('spike in progress', { ...experiment, status: 'pending' }, C);
    await updateTask(id, { status: 'in_progress' }, { session: 'sess-exp', actor: 'agent' });
    let report = await buildFlowReport({ dir: impactDir, collection: C });
    expect(report.wip.total).toBe(1);
    expect(report.wip.by_stage.in_progress.total).toBe(1);

    await updateTask(id, { status: 'verifying' }, { session: 'sess-exp', actor: 'agent' });
    await completeTask(id, undefined, { session: 'sess-exp', actor: 'agent' }, {}, { evidence: 'benchmark ran', outcome: 'learned' });
    report = await buildFlowReport({ dir: impactDir, collection: C });
    expect(report.throughput.total).toBe(0);
    expect(report.rework.done).toBe(0);
    expect(report.rework.rate).toBeNull();
    expect(report.events.by_kind['task.closed']).toBe(1);

    await updateTask(id, { status: 'pending' }, { session: 'sess-exp', actor: 'agent' });
    report = await buildFlowReport({ dir: impactDir, collection: C });
    expect(report.rework.reopened).toBe(0);
    expect(report.events.by_kind['task.reopened']).toBe(1);
  });
});
