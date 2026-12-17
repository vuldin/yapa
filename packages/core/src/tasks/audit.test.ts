import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { addDocument, createLocalStore, patchDocument, resetStore, setStore } from '../store/index.js';
import { createTaskWithMetadata } from './create.js';
import { auditTaskBacklog, formatTaskAudit } from './audit.js';

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-task-audit-'));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_SYNC_ENABLED: 'false',
    YAPA_IMPACT_ENABLED: 'false',
    YAPA_LOCAL_STORE_PATH: join(root, 'store'),
    YAPA_LOCAL_COORD_DIR: join(root, 'coord'),
    YAPA_LEASE_STATE_DIR: join(root, 'leases'),
  }));
  setStore(createLocalStore(join(root, 'store')));
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

const DOR = {
  status: 'pending' as const,
  value: 'The audit keeps the backlog trustworthy',
  acceptance: 'The audit reports the drift class',
  size_hint: '<= 1 day',
};

describe('task accuracy audit', () => {
  it('reports each drift class and the proposed intake snapshot', async () => {
    const C = 'private-audit-drift';
    const now = Math.floor(Date.now() / 1000);

    const legacy = await createTaskWithMetadata('legacy pending task', { ...DOR }, C);
    // A legacy pending task written before the intake gate lacks its definition of ready.
    await patchDocument(C, legacy.id, { value: null, acceptance: null, size_hint: null });
    const clean = await createTaskWithMetadata('clean ready task', { ...DOR, reviewed_at: now }, C);
    const dupA = await createTaskWithMetadata('Duplicate Work', { ...DOR, reviewed_at: now }, C, { allowDuplicate: true });
    const dupB = await createTaskWithMetadata('duplicate   work', { ...DOR, reviewed_at: now }, C, { allowDuplicate: true });
    const decision = await createTaskWithMetadata('Decide whether to fold the flow', { ...DOR, reviewed_at: now }, C);
    const refs = await createTaskWithMetadata('has missing references', {
      ...DOR, reviewed_at: now, depends_on: ['ghost-a'], blocks: ['ghost-b'],
    }, C);
    const old = await createTaskWithMetadata('old unreviewed task', { ...DOR }, C, { allowDuplicate: true });
    await patchDocument(C, old.id, {
      created_at: now - 30 * 86400,
      updated_at: now - 30 * 86400,
      reviewed_at: null,
    });
    const proposal = await createTaskWithMetadata('new proposal', { status: 'proposed' }, C);

    const report = await auditTaskBacklog(C, { now });

    expect(report.open.total).toBe(8);
    expect(report.open.by_status).toMatchObject({ proposed: 1, pending: 7 });
    expect(report.drift.missing_definition_of_ready).toEqual({ count: 1, ids: [legacy.id] });
    expect(report.drift.review_overdue.ids).toContain(old.id);
    // Every other task was created and reviewed now, so only the aged one is overdue.
    expect(report.drift.review_overdue.ids).not.toContain(clean.id);
    expect(report.drift.duplicate_titles).toMatchObject({
      count: 1,
      groups: [{ ids: [dupA.id, dupB.id] }],
    });
    expect(report.drift.missing_task_refs).toEqual({
      count: 2,
      items: [
        { id: refs.id, field: 'depends_on', ref: 'ghost-a' },
        { id: refs.id, field: 'blocks', ref: 'ghost-b' },
      ],
    });
    expect(report.review_hints.decision_like).toEqual({ count: 1, ids: [decision.id] });
    expect(report.intake.proposed).toMatchObject({ count: 1, unreviewed: 1 });
    expect(report.intake.proposed.oldest_age_seconds).not.toBeNull();
    expect(report.needs_attention).toBe(true);

    const text = formatTaskAudit(report, 'markdown');
    expect(text).toContain('### Task accuracy audit — private-audit-drift');
    expect(text).toContain('Needs attention: yes');
    expect(text).toContain('Definition of ready missing**: 1');
    expect(text).toContain(legacy.id);
    expect(text).toContain(dupA.id);
    expect(text).toContain('Proposed awaiting acceptance**: 1');
  });

  it('is clean for a ready, recently reviewed collection', async () => {
    const C = 'private-audit-clean';
    const now = Math.floor(Date.now() / 1000);
    await createTaskWithMetadata('clean work', { ...DOR, reviewed_at: now }, C);

    const report = await auditTaskBacklog(C, { now });
    expect(report).toMatchObject({
      collection: C,
      review_age_days: 14,
      open: { total: 1, by_status: { pending: 1 } },
      needs_attention: false,
    });
    expect(report.drift.missing_definition_of_ready).toEqual({ count: 0, ids: [] });
    expect(report.drift.review_overdue).toEqual({ count: 0, ids: [] });
    expect(report.drift.duplicate_titles).toEqual({ count: 0, groups: [] });
    expect(report.drift.missing_task_refs).toEqual({ count: 0, items: [] });
    expect(report.review_hints.decision_like).toEqual({ count: 0, ids: [] });
    expect(report.intake.proposed).toEqual({ count: 0, oldest_age_seconds: null, unreviewed: 0 });
    expect(formatTaskAudit(report)).toContain('Needs attention: no');
  });

  it('does not flag a parked task that keeps its first-start timestamp', async () => {
    const C = 'private-audit-parked';
    const now = Math.floor(Date.now() / 1000);
    const id = await createTaskWithMetadata('returned to pending', { ...DOR, reviewed_at: now }, C);
    await patchDocument(C, id, { started_at: now - 3600 });

    const report = await auditTaskBacklog(C, { now });
    expect(report.open.total).toBe(1);
    expect(report.needs_attention).toBe(false);
    expect((report.drift as any).stale_started).toBeUndefined();
  });

  it('excludes recurring occurrences that have not opened yet', async () => {
    const C = 'private-audit-upcoming';
    const now = Math.floor(Date.now() / 1000);
    // The future occurrence lacks DoR and is old enough to be overdue; it must
    // still be excluded from the open set and drift. Keeping it in the global
    // task map lets another task reference it without a false dangling ref.
    await addDocument(C, 'future-renewal', 'renew the domain', {
      type: 'task', id: 'future-renewal', status: 'pending',
      is_recurring: true, recurrence_pattern: 'yearly', recurrence_tz: 'UTC', lead_days: 30,
      due_date: now + 90 * 86400, opens_at: now + 60 * 86400,
      created_at: now - 30 * 86400, updated_at: now - 30 * 86400,
    });
    const waiting = await createTaskWithMetadata('review the renewal', {
      ...DOR, reviewed_at: now, depends_on: ['future-renewal'],
    }, C, { allowDuplicate: true });

    const report = await auditTaskBacklog(C, { now });
    expect(report.open.total).toBe(1);
    expect(report.open.by_status).toEqual({ proposed: 0, pending: 1, in_progress: 0, verifying: 0, blocked: 0 });
    expect(report.drift.missing_definition_of_ready).toEqual({ count: 0, ids: [] });
    expect(report.drift.review_overdue).toEqual({ count: 0, ids: [] });
    expect(report.drift.missing_task_refs).toEqual({ count: 0, items: [] });
    expect(report.needs_attention).toBe(false);
    expect(waiting.metadata.depends_on).toEqual(['future-renewal']);
  });

  it('excludes a reviewed-but-stale upcoming recurring occurrence from open and drift', async () => {
    const C = 'private-audit-upcoming-reviewed';
    const now = Math.floor(Date.now() / 1000);
    await addDocument(C, 'future-reviewed', 'stale review but not open yet', {
      type: 'task', id: 'future-reviewed', status: 'pending',
      is_recurring: true, recurrence_pattern: 'yearly', recurrence_tz: 'UTC', lead_days: 30,
      due_date: now + 90 * 86400, opens_at: now + 60 * 86400,
      created_at: now - 30 * 86400, updated_at: now - 30 * 86400, reviewed_at: now - 30 * 86400,
      value: 'v', acceptance: 'a', size_hint: 'small',
    });

    const report = await auditTaskBacklog(C, { now });

    expect(report.open.total).toBe(0);
    expect(report.drift.review_overdue).toEqual({ count: 0, ids: [] });
    expect(report.drift.missing_definition_of_ready).toEqual({ count: 0, ids: [] });
    expect(report.needs_attention).toBe(false);
  });

  it('checks an upcoming occurrence\'s dangling reference only after it opens', async () => {
    const C = 'private-audit-upcoming-refs';
    const now = Math.floor(Date.now() / 1000);
    await addDocument(C, 'future-broken', 'future work with a dangling reference', {
      type: 'task', id: 'future-broken', status: 'pending',
      is_recurring: true, recurrence_pattern: 'yearly', recurrence_tz: 'UTC', lead_days: 30,
      due_date: now + 90 * 86400, opens_at: now + 60 * 86400,
      created_at: now, updated_at: now, reviewed_at: now,
      value: 'v', acceptance: 'a', size_hint: 'small',
      depends_on: ['ghost-upcoming'],
    });

    const before = await auditTaskBacklog(C, { now });
    expect(before.open.total).toBe(0);
    expect(before.drift.missing_task_refs).toEqual({ count: 0, items: [] });
    expect(before.needs_attention).toBe(false);

    const after = await auditTaskBacklog(C, { now: now + 61 * 86400 });
    expect(after.open.total).toBe(1);
    expect(after.drift.missing_task_refs).toEqual({
      count: 1,
      items: [{ id: 'future-broken', field: 'depends_on', ref: 'ghost-upcoming' }],
    });
  });

  it('counts a reviewed_at older than the cutoff even when the task was created recently', async () => {
    const C = 'private-audit-stale-review';
    const now = Math.floor(Date.now() / 1000);
    const { id } = await createTaskWithMetadata('legacy stale review', { ...DOR, reviewed_at: now - 30 * 86400 }, C);

    const report = await auditTaskBacklog(C, { now });
    expect(report.drift.review_overdue.ids).toContain(id);
  });

  it('uses reviewed_at before created/updated fallbacks and applies the fallback only when never reviewed', async () => {
    const C = 'private-audit-review-fallback';
    const now = Math.floor(Date.now() / 1000);
    const staleReviewed = await createTaskWithMetadata('stale review with no created_at', {
      ...DOR, reviewed_at: now - 30 * 86400,
    }, C, { allowDuplicate: true });
    await patchDocument(C, staleReviewed.id, { created_at: null, updated_at: now });

    const freshReviewed = await createTaskWithMetadata('fresh review on an old task', {
      ...DOR, reviewed_at: now,
    }, C, { allowDuplicate: true });
    await patchDocument(C, freshReviewed.id, {
      created_at: now - 30 * 86400, updated_at: now - 30 * 86400,
    });

    const neverReviewed = await createTaskWithMetadata('legacy never-reviewed task', { ...DOR }, C, { allowDuplicate: true });
    await patchDocument(C, neverReviewed.id, { created_at: null, updated_at: now - 30 * 86400, reviewed_at: null });

    const report = await auditTaskBacklog(C, { now });
    expect(report.drift.review_overdue.ids).toContain(staleReviewed.id);
    expect(report.drift.review_overdue.ids).not.toContain(freshReviewed.id);
    expect(report.drift.review_overdue.ids).toContain(neverReviewed.id);
  });

  it('surfaces a read failure in the audited collection', async () => {
    writeFileSync(join(root, 'store', 'broken-audit.json'), JSON.stringify({
      version: 999, name: 'broken-audit', created: new Date().toISOString(), docs: {},
    }));
    await expect(auditTaskBacklog('broken-audit')).rejects.toThrow(/unreadable|version/);
  });
});
