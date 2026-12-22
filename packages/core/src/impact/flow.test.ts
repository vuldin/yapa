import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import {
  createLocalStore, getDocumentsByIds, resetStore, setStore, updateDocument,
} from '../store/index.js';
import { createTask } from '../tasks/create.js';
import {
  buildFlowReport, formatFlowReport, recordImpact, setImpactContext,
} from './index.js';

let root: string;
let storeDir: string;
let impactDir: string;
const NOW = Date.UTC(2026, 0, 31, 12, 0, 0) / 1000;
const SINCE = Date.UTC(2026, 0, 1) / 1000;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-flow-'));
  storeDir = join(root, 'store');
  impactDir = join(root, 'impact');
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_IMPACT_ENABLED: 'true',
    YAPA_IMPACT_DIR: impactDir,
    YAPA_LOCAL_STORE_PATH: storeDir,
  }));
  setStore(createLocalStore(storeDir));
  setImpactContext({ host: 'test', version: '9.9.9' });
});

afterAll(() => {
  setImpactContext(undefined);
  resetStore();
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

describe('buildFlowReport', () => {
  it('combines the current WIP snapshot with task-event lead, throughput and rework metrics', async () => {
    const a = await createTask('wip one', {}, 'private-flow-a');
    const b = await createTask('wip two', {}, 'private-flow-b');
    const c = await createTask('blocked one', {}, 'private-flow-a');
    for (const [collection, id, status, at] of [
      ['private-flow-a', a, 'in_progress', NOW - 3_600],
      ['private-flow-b', b, 'in_progress', NOW - 2 * 86_400],
      ['private-flow-a', c, 'blocked', NOW - 7_200],
    ] as const) {
      const [doc] = await getDocumentsByIds(collection, [id]);
      await updateDocument(collection, id, {
        ...doc.metadata,
        status,
        updated_at: at,
        ...(status === 'blocked' ? { blocked_at: at } : { started_at: at }),
      });
    }

    const day = (m: number, d: number, h = 10) => Date.UTC(2026, m - 1, d, h) / 1000;
    recordImpact({ kind: 'task.closed', collection: 'private-flow-a', resolution: 'done', source: 'agent', age_seconds: 1000, cycle_seconds: 500 }, day(1, 5));
    recordImpact({ kind: 'task.closed', collection: 'private-flow-a', resolution: 'done', source: 'agent', age_seconds: 2000, cycle_seconds: 600 }, day(1, 19));
    recordImpact({ kind: 'task.closed', collection: 'private-flow-a', resolution: 'done', source: 'agent', age_seconds: 3000, cycle_seconds: 700 }, day(1, 20));
    recordImpact({ kind: 'task.closed', collection: 'private-flow-a', resolution: 'duplicate', source: 'agent' }, day(1, 12));
    recordImpact({ kind: 'task.reopened', collection: 'private-flow-a', source: 'agent' }, day(1, 10));
    recordImpact({ kind: 'task.started', collection: 'private-flow-a', source: 'agent', wait_seconds: 100 }, day(1, 4));
    recordImpact({ kind: 'task.started', collection: 'private-flow-a', source: 'agent', wait_seconds: 200 }, day(1, 6));
    recordImpact({ kind: 'task.started', collection: 'private-flow-a', source: 'agent', wait_seconds: 300 }, day(1, 8));
    recordImpact({ kind: 'task.accepted', collection: 'private-flow-a', source: 'agent', age_seconds: 100 }, day(1, 2));
    recordImpact({ kind: 'task.refused', collection: 'private-flow-a', source: 'agent', age_seconds: 200 }, day(1, 3));
    recordImpact({ kind: 'task.unblocked', collection: 'private-flow-a', to: 'in_progress', source: 'agent', blocked_seconds: 50 }, day(1, 7));
    recordImpact({ kind: 'task.unblocked', collection: 'private-flow-a', to: 'in_progress', source: 'agent', blocked_seconds: 150 }, day(1, 9));

    const report = await buildFlowReport({ dir: impactDir, since: SINCE, until: NOW, now: NOW });
    expect(report.window.since).toBe(SINCE);
    expect(report.window.until).toBe(NOW);
    expect(report.wip).toMatchObject({
      total: 2,
      by_collection: { 'private-flow-a': 1, 'private-flow-b': 1 },
      age_seconds: { p50: 88_200, p85: 147_420, count: 2 },
    });
    expect(report.blocked).toMatchObject({
      total: 1,
      by_collection: { 'private-flow-a': 1 },
      age_seconds: { p50: 7_200, p85: 7_200, count: 1 },
    });
    expect(report.throughput).toEqual({
      total: 3,
      by_week: { '2026-01-05': 1, '2026-01-19': 2 },
    });
    expect(report.lead_time_seconds).toEqual({ p50: 2_000, p85: 2_700, count: 3 });
    expect(report.cycle_time_seconds).toEqual({ p50: 600, p85: 670, count: 3 });
    expect(report.start_wait_seconds).toEqual({ p50: 200, p85: 270, count: 3 });
    expect(report.blocked_time_seconds).toEqual({ p50: 100, p85: 135, count: 2 });
    expect(report.intake).toEqual({ accepted: 1, refused: 1, acceptance_rate: 0.5 });
    expect(report.rework).toEqual({ done: 3, reopened: 1, duplicate: 1, superseded: 0, rate: 0.5 });
    expect(report.events.total).toBe(12);
    expect(report.events.by_kind['task.closed']).toBe(4);

    const text = formatFlowReport(report);
    expect(text).toContain('YAPA flow');
    expect(text).toContain('WIP: 2');
    expect(text).toContain('In progress: 2 ·');
    expect(text).toContain('Verification: 0 ·');
    expect(text).toContain('week of 2026-01-19: 2');
    expect(text).toContain('Lead time (done): p50 33m');
    expect(text).toContain('Rework: done 3');
    expect(text).toContain('Intake: accepted 1 · refused 1');
    const md = formatFlowReport(report, 'markdown');
    expect(md).toContain('# YAPA flow:');
    expect(md).toContain('## Rework');

    const scoped = await buildFlowReport({
      dir: impactDir, since: SINCE, until: NOW, now: NOW, collection: 'private-flow-b',
    });
    expect(scoped.collection).toBe('private-flow-b');
    expect(scoped.wip.total).toBe(1);
    expect(scoped.wip.by_collection).toEqual({ 'private-flow-b': 1 });
    expect(scoped.blocked.total).toBe(0);
    expect(scoped.throughput.total).toBe(0);
    expect(scoped.lead_time_seconds.count).toBe(0);
    expect(scoped.intake).toEqual({ accepted: 0, refused: 0, acceptance_rate: null });
    expect(scoped.events.total).toBe(0);
  });

  it('excludes paused tasks from WIP and counts them as blocked', async () => {
    const collection = 'private-flow-paused';
    const activeId = await createTask('active work', {}, collection);
    const pausedId = await createTask('paused work', {}, collection);
    for (const [id, extra] of [
      [activeId, {}],
      [pausedId, { paused: true, blocked_at: NOW - 1_800, blockedReason: 'waiting on a person' }],
    ] as const) {
      const [doc] = await getDocumentsByIds(collection, [id]);
      await updateDocument(collection, id, {
        ...doc.metadata,
        status: 'in_progress',
        started_at: NOW - 3_600,
        updated_at: NOW - 1_800,
        ...extra,
      });
    }
    const report = await buildFlowReport({
      dir: impactDir, since: SINCE, until: NOW, now: NOW, collection,
    });
    expect(report.wip).toMatchObject({ total: 1, by_collection: { [collection]: 1 } });
    expect(report.blocked).toMatchObject({ total: 1, by_collection: { [collection]: 1 } });
  });
});
