import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { buildFlowReport } from '../impact/index.js';
import { createLocalStore, resetStore, setStore } from '../store/index.js';
import { createTask } from './create.js';
import { addDependency } from './dependencies.js';
import { nextTasks } from './next.js';
import { getTask, updateTask } from './update.js';
import { TaskDependencyError, TaskParentClaimError } from './status.js';
import { ensureWorkstreamFlow } from '../flows/workstream.js';

let root: string;
let storeDir: string;
let impactDir: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-program-'));
  storeDir = join(root, 'store');
  impactDir = join(root, 'impact');
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_IMPACT_ENABLED: 'true',
    YAPA_IMPACT_DIR: impactDir,
    YAPA_LOCAL_STORE_PATH: storeDir,
    YAPA_TASK_VERIFICATION_STRICT: 'false',
  }));
  setStore(createLocalStore(storeDir));
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

const DOR = {
  status: 'pending' as const,
  value: 'test value',
  acceptance: 'test acceptance',
  size_hint: '<= 1 day',
};

const BRIEF = {
  outcome: 'v', acceptance: 'a', non_goals: 'none',
  constraints: 'follow project rules', access: 'local repo', human_actions: 'none',
};

describe('program parents', () => {
  it('stays out of the ready queue while ordinary children remain pullable', async () => {
    const C = 'private-program-queue';
    const parent = await createTask('program parent', { ...DOR, program: true }, C);
    const child = await createTask('child work', DOR, C);

    const r = await nextTasks({ collection: C });
    expect(r.ready.map(t => t.id)).not.toContain(parent);
    expect(r.ready.map(t => t.id)).toContain(child);
    expect(r.skipped.find(s => s.id === parent)?.reason).toContain('program parent');
  });

  it('persists the marker and can be set by updateTask', async () => {
    const C = 'private-program-update';
    const id = await createTask('ordinary task', DOR, C);
    await updateTask(id, { program: true });
    expect((await getTask(id))?.metadata.program).toBe(true);
    expect((await nextTasks({ collection: C })).ready.map(t => t.id)).not.toContain(id);
  });

  it('excludes program parents from flow snapshot and event metrics', async () => {
    const C = 'private-program-flow';
    const id = await createTask('flow parent', { ...DOR, program: true }, C);
    // A parent is never started: the claim is refused and nothing is written.
    await expect(updateTask(id, { status: 'in_progress' }, { session: 'sess-program' })).rejects.toBeInstanceOf(TaskParentClaimError);
    expect((await getTask(id))?.metadata.status).toBe('pending');

    const report = await buildFlowReport({ collection: C, dir: impactDir });
    expect(report.wip.total).toBe(0);
    expect(report.blocked.total).toBe(0);
    expect(report.throughput.total).toBe(0);
    expect(report.lead_time_seconds.count).toBe(0);
    expect(report.cycle_time_seconds.count).toBe(0);
    expect(report.rework.done).toBe(0);
    expect(report.events.total).toBe(0);

    // Closing the tracker as done is also excluded from throughput/rework, not
    // just the WIP snapshot.
    await updateTask(id, { status: 'complete' }, { session: 'sess-program' });
    const closed = await buildFlowReport({ collection: C, dir: impactDir });
    expect(closed.wip.total).toBe(0);
    expect(closed.throughput.total).toBe(0);
    expect(closed.lead_time_seconds.count).toBe(0);
    expect(closed.cycle_time_seconds.count).toBe(0);
    expect(closed.rework.done).toBe(0);
    expect(closed.events.total).toBe(0);
  });

  it('treats legacy tasks tagged program as program parents for queues, metrics and completion gating', async () => {
    const C = 'private-program-legacy';
    const parent = await createTask('legacy program parent', { ...DOR, tags: ['program'] }, C);
    await expect(updateTask(parent, { status: 'in_progress' })).rejects.toBeInstanceOf(TaskParentClaimError);
    const r = await nextTasks({ collection: C });
    expect(r.ready.map(t => t.id)).not.toContain(parent);
    expect(r.skipped.find(s => s.id === parent)?.reason).toContain('program parent');
    const report = await buildFlowReport({ collection: C, dir: impactDir });
    expect(report.wip.total).toBe(0);
    expect(report.events.total).toBe(0);

    const child = await createTask('legacy child', DOR, C);
    await addDependency(parent, child);
    const failure = await updateTask(parent, { status: 'complete' }).catch(e => e);
    expect(failure).toBeInstanceOf(TaskDependencyError);
    expect(failure.message).toMatch(/Program parent/);
  });

  it('gates final flow children on a tag-only program parent in plan', async () => {
    const C = 'private-program-next-flow';
    const flow = await ensureWorkstreamFlow({
      brief: BRIEF, collection: C, title: 'Tag-only flow', key: 'program-next-flow',
    });
    await updateTask(flow.parentId, { program: false, flow_kind: undefined });
    expect((await getTask(flow.parentId))?.metadata.program).toBe(false);
    expect((await getTask(flow.parentId))?.metadata.flow_kind).toBeUndefined();

    const next = await nextTasks({ collection: C });
    for (const id of Object.values(flow.final).filter((value): value is string => !!value)) {
      expect(next.ready.map(t => t.id)).not.toContain(id);
      expect(next.skipped.find(s => s.id === id)?.reason).toContain('waiting on flow plan');
    }
  });
});
