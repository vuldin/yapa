import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, createLocalStore, getTask, resetConfig, resetStore, setConfig, setStore } from '@yapa/core';
import { registerTools } from './tools.js';

let dir: string;
const tools = new Map<string, any>();
const exec = { signal: new AbortController().signal } as any;
const run = async (name: string, args: Record<string, any>, ex: any = exec) => {
  const def = tools.get(name);
  const value = await def.execute(args, ex);
  return { value, text: def.output.render(args, value)[0].text as string };
};

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-dsh-tasks-'));
  setConfig(createConfig({ YAPA_USERNAME: 'tester' }));
  setStore(createLocalStore(join(dir, 'store')));
  registerTools({ tools: { register: (def: any) => { tools.set(def.name, def); return () => {}; } } } as any);
});
afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(dir, { recursive: true, force: true });
});

describe('DSH recurring tasks', () => {
  const C = 'private-chores';

  it('declares the recurrence params', () => {
    const create = tools.get('yapa_task_create').parameters.properties;
    expect(create.recurrence_pattern.enum).toEqual(['daily', 'weekly', 'monthly', 'quarterly', 'yearly']);
    expect(create.recurrence_interval).toBeDefined();
    expect(create.lead_days).toBeDefined();
    const update = tools.get('yapa_task_update').parameters.properties;
    expect(update.recurrence_pattern.enum).toContain('none');
    expect(update.series_notes).toBeDefined();
    expect(update.reclaim).toBeDefined();
    expect(update.claim_scope).toBeDefined();
    expect(update.reviewed).toBeDefined();
    expect(update.verified_commit).toBeDefined();
    expect(tools.get('yapa_task_list').parameters.properties.include_upcoming).toBeDefined();
    expect(tools.get('yapa_task_next').parameters.properties.include_cleanup).toBeDefined();
    expect(tools.get('yapa_task_next').parameters.properties.cleanup_key).toBeDefined();
    expect(tools.get('yapa_task_next').parameters.properties.limit).toBeDefined();
  });

  it('creates, lists (upcoming hidden unless asked), updates and completes a series', async () => {
    const open = await run('yapa_task_create', { title: 'water the plants', collection: C, recurrence_pattern: 'daily' });
    expect(open.text).toMatch(/\nRepeats daily, opens on the day it is due; this occurrence is due .*, open now\.$/);
    const later = await run('yapa_task_create', { title: 'renew the domain', collection: C, recurrence_pattern: 'yearly', due: 'in 90 days', notes: 'two-year term' });
    expect(later.text).toMatch(/opens \w{3}, \w{3} \d+ \(hidden from task lists until then\)\.$/);

    const list = await run('yapa_task_list', { collection: C });
    expect(list.value.tasks.map((t: any) => t.id)).toEqual([open.value.id]);
    expect(list.value.upcoming_hidden).toBe(1);
    expect(list.text.split('\n').at(-1)).toBe('_1 upcoming recurring task(s) hidden (not open yet): pass include_upcoming: true to show them._');
    const all = await run('yapa_task_list', { collection: C, include_upcoming: true });
    expect(all.value.upcoming_hidden).toBeUndefined();
    expect(all.text).toMatch(new RegExp(`\\*\\*${later.value.id}\\*\\* .*\\(upcoming: due .*, opens \\w{3}, \\w{3} \\d+\\)`));
    expect((await run('yapa_task_list', { id: later.value.id })).text).toMatch(/Recurrence: repeats yearly, opens 30 day\(s\) before it is due; upcoming: due .*, opens /);

    const notesOnly = await run('yapa_task_update', { id: later.value.id, series_notes: 'two-year term, auto-renew' });
    expect(notesOnly.text).toMatch(/^Updated task tester-\d+\nRepeats yearly, opens 30 day\(s\) before it is due; /);
    const upd = await run('yapa_task_update', { id: later.value.id, lead_days: 120, series_notes: 'one-year term' });
    expect(upd.text).toMatch(/\nRepeats yearly, opens 120 day\(s\) before it is due; .*, open now\.$/);

    const done = await run('yapa_task_complete', { id: later.value.id });
    expect(done.text.split('\n')[0]).toMatch(/→ regenerated as tester-\d+ \(recurring\), due \w{3}, \w{3} \d+, opens \w{3}, \w{3} \d+$/);
    expect((await getTask(done.value.regenerated_id))?.metadata).toMatchObject({ notes: 'one-year term', previous_occurrence: later.value.id, lead_days: 120 });
    expect((await run('yapa_task_list', { id: later.value.id })).text).toContain(`Series: series ${later.value.id}, next ${done.value.regenerated_id}`);

    const stop = await run('yapa_task_update', { id: done.value.regenerated_id, recurrence_pattern: 'none' });
    expect(stop.text).toBe(`Updated task ${done.value.regenerated_id}\nNot recurring: completing it creates no next occurrence.`);
    expect((await run('yapa_task_complete', { id: done.value.regenerated_id })).value.regenerated_id).toBeUndefined();
  });

  it('task_update status complete continues a series, with the other fields written with it', async () => {
    const id = (await run('yapa_task_create', { title: 'clean the filters', collection: C, recurrence_pattern: 'monthly', notes: 'v1' })).value.id;
    const r = await run('yapa_task_update', { id, status: 'complete', series_notes: 'v2' });
    expect(r.value).toMatchObject({ id, completed: true, regenerated_id: expect.stringMatching(/^tester-\d+$/) });
    expect(r.text.split('\n')[0]).toMatch(new RegExp(`^Completed task ${id} → regenerated as tester-\\d+ \\(recurring\\), due .*, opens `));
    expect((await getTask(r.value.regenerated_id))?.metadata).toMatchObject({ notes: 'v2', previous_occurrence: id });
    await expect(run('yapa_task_update', { id: r.value.regenerated_id, status: 'complete', recurrence_pattern: 'none', lead_days: 2 })).rejects.toThrow(/stops the series/);
    expect((await getTask(r.value.regenerated_id))?.metadata.status).toBe('pending');
    const lead = await run('yapa_task_update', { id: r.value.regenerated_id, status: 'complete', lead_days: 4 });
    expect(lead.text.split('\n')[1]).toBe('Repeats monthly, opens 4 day(s) before it is due.');
    expect((await getTask(lead.value.regenerated_id))?.metadata.lead_days).toBe(4);
    expect((await run('yapa_task_list', { collection: C })).text).not.toContain(lead.value.regenerated_id);
  });
});

describe('DSH task claims and collection output', () => {
  const ex = (id: string) => ({
    signal: new AbortController().signal,
    agent: { id, session: { header: { cwd: dir } } },
  });

  it('claims under the DSH session id and names this session as the holder', async () => {
    const C = 'private-claim-session';
    const execA = ex('session-a');
    const execB = ex('session-b');
    const created = await run('yapa_task_create', { title: 'claim smoke test', collection: C }, execA);
    await run('yapa_task_update', { id: created.value.id, status: 'in_progress' }, execA);

    const mine = await run('yapa_task_next', { collection: C }, execA);
    expect(mine.text).toContain('claimed by you (this session)');

    const other = await run('yapa_task_next', { collection: C }, execB);
    expect(other.text).toContain('claimed by you (another session, session-a)');

    // reclaim is wired through: the same user's other session can take over.
    await run('yapa_task_update', { id: created.value.id, status: 'in_progress', reclaim: true }, execB);
    expect((await run('yapa_task_next', { collection: C }, execB)).text).toContain('claimed by you (this session)');
  });

  it('refuses another session without reclaim and stores claim_scope', async () => {
    const C = 'private-claim-refusal';
    const execA = ex('session-a');
    const execB = ex('session-b');
    const created = await run('yapa_task_create', { title: 'refusal smoke test', collection: C }, execA);
    await run('yapa_task_update', { id: created.value.id, status: 'in_progress', claim_scope: ['repo:infra'] }, execA);
    expect(String((await getTask(created.value.id))?.metadata.claim_scope)).toContain('repo:infra');
    await expect(run('yapa_task_update', { id: created.value.id, status: 'in_progress' }, execB))
      .rejects.toThrow(/another session, session-a/);
  });

  it('limits the ready list and says how many were hidden', async () => {
    const C = 'private-next-limit';
    for (const title of ['one', 'two', 'three']) {
      await run('yapa_task_create', { title, collection: C }, ex('session-a'));
    }
    const r = await run('yapa_task_next', { collection: C, limit: 1 }, ex('session-a'));
    expect(r.text).toContain('…2 more');
  });

  it('lists collections without leaking the internal collection id', async () => {
    await run('yapa_task_create', { title: 'list smoke test', collection: 'private-list-output' });
    const list = await run('yapa_collection_list', {});
    expect(list.value.collections.some((c: any) => c.name === 'private-list-output')).toBe(true);
    for (const c of list.value.collections) {
      expect(Object.keys(c).sort()).toEqual(['documentCount', 'name']);
    }
  });
});

describe('DSH closed outcomes', () => {
  const C = 'private-closed-dsh';

  it('closes a duplicate through yapa_task_close and shows it as closed in lists and detail', async () => {
    const canonical = await run('yapa_task_create', { title: 'evaluate ad skipping', collection: C });
    const dup = await run('yapa_task_create', { title: 'test ad skipping on one feed', collection: C });
    expect(tools.get('yapa_task_close').parameters.properties.resolution.enum).toEqual(['cancelled', 'duplicate', 'superseded']);

    const closed = await run('yapa_task_close', { id: dup.value.id, resolution: 'duplicate', duplicate_of: canonical.value.id, reason: 'same work' });
    expect(closed.text).toBe(`Closed task ${dup.value.id} as a duplicate of ${canonical.value.id}: same work`);
    expect(closed.value.resolution).toBe('duplicate');
    expect((await getTask(dup.value.id))?.metadata).toMatchObject({ status: 'complete', resolution: 'duplicate', duplicate_of: canonical.value.id, closed_by_actor: 'agent' });

    const open = await run('yapa_task_list', { collection: C });
    expect(open.value.tasks.map((t: any) => t.id)).not.toContain(dup.value.id);
    const all = await run('yapa_task_list', { collection: C, include_complete: true });
    expect(all.text).toContain(`[closed (duplicate)]`);
    const detail = await run('yapa_task_list', { id: dup.value.id });
    expect(detail.text).toContain('Status: closed (duplicate)');
    expect(detail.text).toContain(`Duplicate of: ${canonical.value.id}`);
    expect(detail.text).toContain('Close reason: same work');

    await expect(run('yapa_task_close', { id: dup.value.id, resolution: 'cancelled' })).rejects.toThrow(/needs a reason/);
    await run('yapa_task_update', { id: dup.value.id, status: 'pending' });
    expect((await getTask(dup.value.id))?.metadata).toMatchObject({ status: 'pending' });
    expect((await getTask(dup.value.id))?.metadata.resolution ?? undefined).toBeUndefined();
  });

  it('closes as superseded or cancelled with the required link or reason', async () => {
    const old = await run('yapa_task_create', { title: 'old approach', collection: C });
    const replacement = await run('yapa_task_create', { title: 'new approach', collection: C });
    const sup = await run('yapa_task_close', { id: old.value.id, resolution: 'superseded', superseded_by: replacement.value.id });
    expect(sup.text).toBe(`Closed task ${old.value.id} as superseded by ${replacement.value.id}`);
    const cancel = await run('yapa_task_create', { title: 'abandoned idea', collection: C });
    const can = await run('yapa_task_close', { id: cancel.value.id, resolution: 'cancelled', reason: 'no longer needed' });
    expect(can.text).toBe(`Closed task ${cancel.value.id} as cancelled: no longer needed`);
    expect((await getTask(cancel.value.id))?.metadata).toMatchObject({ status: 'complete', resolution: 'cancelled', close_reason: 'no longer needed' });
  });
});

describe('DSH task reconciliation metadata', () => {
  it('records a review without changing or claiming the task', async () => {
    const t = await run('yapa_task_create', { title: 'verify this task against the repo', collection: 'private-review-dsh' });
    await run('yapa_task_update', { id: t.value.id, reviewed: true, verified_commit: 'abc123' });
    const task = await getTask(t.value.id);
    expect(task?.metadata).toMatchObject({ status: 'pending', verified_commit: 'abc123' });
    expect(task?.metadata.reviewed_at).toEqual(expect.any(Number));
  });
});

describe('DSH task creation dedupe', () => {
  const C = 'private-dedupe-dsh';

  it('returns an existing open task instead of making a near-copy, unless allow_duplicate is set', async () => {
    const first = await run('yapa_task_create', { title: 'Repair the podcast feed timeout', collection: C });
    expect(first.value.created).toBe(true);
    const duplicate = await run('yapa_task_create', { title: 'repair the podcast feed timeout!', collection: C });
    expect(duplicate.value).toMatchObject({ id: first.value.id, created: false, existing: { id: first.value.id, title: 'Repair the podcast feed timeout', match: 'title' } });
    expect(duplicate.text).toContain(`Task ${first.value.id} already exists`);
    expect(duplicate.text).toContain('allow_duplicate: true');
    expect((await run('yapa_task_list', { collection: C })).value.tasks).toHaveLength(1);

    const separate = await run('yapa_task_create', { title: 'Repair the podcast feed timeout', collection: C, allow_duplicate: true });
    expect(separate.value.created).toBe(true);
    expect(separate.value.id).not.toBe(first.value.id);
    expect((await run('yapa_task_list', { collection: C })).value.tasks).toHaveLength(2);
  });
});
