import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  addDependency, beginSpecRevalidation, createConfig, createLocalStore, createTask, endSpecRevalidation,
  ensureWorkstreamFlow, getConfig, getTask, installBaselineProjectSpec, patchDocument, projectSpecHeadDocumentId,
  resetConfig, resetStore, setConfig, setStore, storeMemory, updateTask,
} from '@yapa/core';
import { registerTools } from './tools.js';

let dir: string;
const tools = new Map<string, any>();
const exec = { signal: new AbortController().signal } as any;
const run = async (name: string, args: Record<string, any>, ex: any = exec) => {
  const def = tools.get(name);
  const value = await def.execute(args, ex);
  return { value, text: def.output.render(args, value)[0].text as string };
};
const ready = { status: 'pending', value: 'test value', acceptance: 'test acceptance', size_hint: 'small' };
const createReady = (args: Record<string, any>, ex: any = exec) => run('yapa_task_create', { ...ready, ...args }, ex);

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-dsh-tasks-'));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester', YAPA_TASK_VERIFICATION_STRICT: 'false',
    YAPA_LOCAL_STORE_PATH: join(dir, 'store'), YAPA_LOCAL_COORD_DIR: join(dir, 'coord'),
  }));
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
    expect(tools.get('yapa_task_next').parameters.properties.queue.enum).toEqual(['ready', 'verification']);
    expect(create.status.description).toContain('intake');
    expect(create.status.description).toContain('ready');
    expect(create.value).toBeDefined();
    expect(create.acceptance).toBeDefined();
    expect(create.size_hint).toBeDefined();
    expect(update.status.description).toContain('intake');
    expect(update.status.description).toContain('ready');
    expect(update.acceptance).toBeDefined();
  });

  it('accepts live publication marker fields on a spec-change request result', () => {
    const request = tools.get('yapa_task_list').output.schema
      .properties.tasks.items.properties.spec_change_request.properties;
    expect(request).toMatchObject({
      approvalInProgressAt: { type: 'number' },
      approvalOwner: { type: 'string' },
      approvalOwnerPid: { type: 'number' },
      approvalOwnerHost: { type: 'string' },
    });
  });

  it('creates, lists (upcoming hidden unless asked), updates and completes a series', async () => {
    const open = await createReady({ title: 'water the plants', collection: C, recurrence_pattern: 'daily' });
    expect(open.text).toMatch(/\nRepeats daily, opens on the day it is due; this occurrence is due .*, open now\.$/);
    const later = await createReady({ title: 'renew the domain', collection: C, recurrence_pattern: 'yearly', due: 'in 90 days', notes: 'two-year term' });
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
    const id = (await createReady({ title: 'clean the filters', collection: C, recurrence_pattern: 'monthly', notes: 'v1' })).value.id;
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

describe('DSH flow child attachment', () => {
  it('routes a dependency from a workstream parent through flow attachment', async () => {
    const C = 'private-dsh-flow-attach';
    const flow = await ensureWorkstreamFlow({
      collection: C, title: 'Tool attachment', key: 'tool-attach',
      brief: { outcome: 'v', acceptance: 'a', non_goals: 'none', constraints: 'follow project rules', access: 'local repo', human_actions: 'none' },
    });
    const impl = await createTask('Implementation via tool', { status: 'pending', value: 'v', acceptance: 'a', size_hint: '<= 1 day' }, C);
    const r = await run('yapa_task_add_dependency', { task_id: flow.parentId, depends_on_id: impl });
    expect(r.text).toBe(`${flow.parentId} now depends on ${impl}`);
    expect((await getTask(flow.parentId))?.metadata.flow_phase).toBe('execute');
    for (const id of Object.values(flow.final)) {
      expect((await getTask(id!))?.metadata.depends_on).toContain(impl);
    }
  });

  it('rejects attaching a required final child as implementation through the tool', async () => {
    const C = 'private-dsh-flow-reject';
    const flow = await ensureWorkstreamFlow({
      collection: C, title: 'Tool rejection', key: 'tool-reject',
      brief: { outcome: 'v', acceptance: 'a', non_goals: 'none', constraints: 'follow project rules', access: 'local repo', human_actions: 'none' },
    });
    await expect(run('yapa_task_add_dependency', { task_id: flow.parentId, depends_on_id: flow.final.documentation }))
      .rejects.toThrow(/required documentation/);
  });

  it('treats a tag-only legacy program parent as a workstream in task tools', async () => {
    const C = 'private-dsh-legacy-program';
    const flow = await ensureWorkstreamFlow({
      collection: C, title: 'Legacy tool attachment', key: 'legacy-tool-attach',
      brief: { outcome: 'v', acceptance: 'a', non_goals: 'none', constraints: 'follow project rules', access: 'local repo', human_actions: 'none' },
    });
    await updateTask(flow.parentId, { program: false, flow_kind: undefined });
    const impl = await createTask('Legacy implementation', { status: 'pending', value: 'v', acceptance: 'a', size_hint: 'small' }, C);

    expect((await run('yapa_task_list', { id: flow.parentId })).text).toContain('Program: yes');
    const r = await run('yapa_task_add_dependency', { task_id: flow.parentId, depends_on_id: impl });
    expect(r.text).toBe(`${flow.parentId} now depends on ${impl}`);
    expect((await getTask(flow.parentId))?.metadata.flow_phase).toBe('execute');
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
    const created = await createReady({ title: 'claim smoke test', collection: C }, execA);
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
    const created = await createReady({ title: 'refusal smoke test', collection: C }, execA);
    await run('yapa_task_update', { id: created.value.id, status: 'in_progress', claim_scope: ['repo:infra'] }, execA);
    expect(String((await getTask(created.value.id))?.metadata.claim_scope)).toContain('repo:infra');
    await expect(run('yapa_task_update', { id: created.value.id, status: 'in_progress' }, execB))
      .rejects.toThrow(/another session, session-a/);
  });

  it('claims direct blocking tasks through task_update and reports them', async () => {
    const C = 'private-claim-blockers';
    const execA = ex('session-a');
    const prerequisite = await createReady({ title: 'prerequisite work', collection: C }, execA);
    const dependent = await createReady({ title: 'dependent work', collection: C }, execA);
    await addDependency(dependent.value.id, prerequisite.value.id);

    const r = await run('yapa_task_update', { id: dependent.value.id, status: 'in_progress' }, execA);

    expect(r.text).toContain(`Also claimed direct blocking task(s): ${prerequisite.value.id}`);
    expect((await getTask(prerequisite.value.id))?.metadata.status).toBe('in_progress');
  });

  it('reports a direct blocking task it could not claim as read-only', async () => {
    const C = 'private-claim-blockers-failed';
    const execA = ex('session-a');
    const prerequisite = await createReady({ title: 'read-only blocker', collection: C }, execA);
    const dependent = await createReady({ title: 'dependent on read-only blocker', collection: C, allow_duplicate: true }, execA);
    await addDependency(dependent.value.id, prerequisite.value.id);
    await patchDocument(C, prerequisite.value.id, { read_only: true });

    const r = await run('yapa_task_update', { id: dependent.value.id, status: 'in_progress' }, execA);

    expect(r.text).toContain(`Could not claim direct blocking task(s): ${prerequisite.value.id} (read-only:`);
  });

  it('limits the ready list and says how many were hidden', async () => {
    const C = 'private-next-limit';
    for (const title of ['one', 'two', 'three']) {
      await createReady({ title, collection: C }, ex('session-a'));
    }
    const r = await run('yapa_task_next', { collection: C, limit: 1 }, ex('session-a'));
    expect(r.text).toContain('…2 more');
  });

  it('reads and claims the verification queue without leaving verifying', async () => {
    const C = 'private-next-verifying';
    const id = await createTask('verify the change', { ...ready, status: 'verifying' }, C);
    const listed = await run('yapa_task_next', { collection: C, queue: 'verification' }, ex('session-v'));
    expect(listed.text).toContain('Verification queue');
    expect(listed.text).toContain(id);

    const claimed = await run('yapa_task_next', { collection: C, queue: 'verification', claim: true }, ex('session-v'));
    expect(claimed.value.claimed).toBe(id);
    expect((await getTask(id))?.metadata.status).toBe('verifying');
  });

  it('creates and completes an experiment only with an outcome', async () => {
    const C = 'private-experiment-dsh';
    const ex = (id: string) => ({ signal: new AbortController().signal, agent: { id, session: { header: { cwd: dir } } } });
    const created = await createReady({
      title: 'spike the faster path',
      collection: C,
      task_type: 'experiment',
      hypothesis: 'The faster path halves p95 latency',
      discard_criteria: 'Stop if there is no improvement after a day',
    }, ex('session-exp'));
    const id = created.value.id;
    expect((await run('yapa_task_list', { id }, ex('session-exp'))).text).toContain('Type: experiment');

    await run('yapa_task_update', { id, status: 'in_progress' }, ex('session-exp'));
    await run('yapa_task_update', { id, status: 'verifying' }, ex('session-exp'));
    await expect(run('yapa_task_complete', { id, evidence: 'benchmark ran' }, ex('session-exp'))).rejects.toThrow(/outcome/);
    const done = await run('yapa_task_complete', { id, evidence: 'benchmark ran', outcome: 'reject' }, ex('session-exp'));
    expect(done.value.summary).toContain('Completed');
    expect((await getTask(id))?.metadata).toMatchObject({ status: 'complete', outcome: 'reject' });
  });

  it('lists collections without leaking the internal collection id', async () => {
    await createReady({ title: 'list smoke test', collection: 'private-list-output' });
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
    const canonical = await createReady({ title: 'evaluate ad skipping', collection: C });
    const dup = await createReady({ title: 'test ad skipping on one feed', collection: C, allow_duplicate: true });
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
    const old = await createReady({ title: 'old approach', collection: C });
    const replacement = await createReady({ title: 'new approach', collection: C });
    const sup = await run('yapa_task_close', { id: old.value.id, resolution: 'superseded', superseded_by: replacement.value.id });
    expect(sup.text).toBe(`Closed task ${old.value.id} as superseded by ${replacement.value.id}`);
    const cancel = await createReady({ title: 'abandoned idea', collection: C });
    const can = await run('yapa_task_close', { id: cancel.value.id, resolution: 'cancelled', reason: 'no longer needed' });
    expect(can.text).toBe(`Closed task ${cancel.value.id} as cancelled: no longer needed`);
    expect((await getTask(cancel.value.id))?.metadata).toMatchObject({ status: 'complete', resolution: 'cancelled', close_reason: 'no longer needed' });
  });
});

describe('DSH task reconciliation metadata', () => {
  it('records a review without changing or claiming the task', async () => {
    const t = await createReady({ title: 'verify this task against the repo', collection: 'private-review-dsh' });
    await run('yapa_task_update', { id: t.value.id, reviewed: true, verified_commit: 'abc123' });
    const task = await getTask(t.value.id);
    expect(task?.metadata).toMatchObject({ status: 'pending', verified_commit: 'abc123' });
    expect(task?.metadata.reviewed_at).toEqual(expect.any(Number));
  });
});

describe('DSH task creation dedupe', () => {
  const C = 'private-dedupe-dsh';

  it('returns an existing open task instead of making a near-copy, unless allow_duplicate is set', async () => {
    const first = await createReady({ title: 'Repair the podcast feed timeout', collection: C });
    expect(first.value.created).toBe(true);
    const duplicate = await createReady({ title: 'repair the podcast feed timeout!', collection: C });
    expect(duplicate.value).toMatchObject({ id: first.value.id, created: false, existing: { id: first.value.id, title: 'Repair the podcast feed timeout', match: 'title' } });
    expect(duplicate.text).toContain(`Task ${first.value.id} already exists`);
    expect(duplicate.text).toContain('allow_duplicate: true');
    expect((await run('yapa_task_list', { collection: C })).value.tasks).toHaveLength(1);

    const separate = await createReady({ title: 'Repair the podcast feed timeout', collection: C, allow_duplicate: true });
    expect(separate.value.created).toBe(true);
    expect(separate.value.id).not.toBe(first.value.id);
    expect((await run('yapa_task_list', { collection: C })).value.tasks).toHaveLength(2);
  });
});

describe('DSH task intake', () => {
  it('starts tasks in intake and accepts only with the definition of ready', async () => {
    const C = 'private-intake-dsh';
    const made = await run('yapa_task_create', { title: 'unready idea', collection: C });
    expect(made.value.status).toBe('intake');
    expect(made.text).toContain('[intake]');
    expect(made.text).toContain('Intake:');
    const created = await getTask(made.value.id);
    expect(created?.metadata).toMatchObject({ status: 'proposed' });
    for (const key of ['value', 'acceptance', 'size_hint']) expect(String(created?.metadata[key])).toBeTruthy();
    const accepted = await run('yapa_task_update', { id: made.value.id, status: 'ready' });
    expect(accepted.text).toContain('Updated task');
    expect((await getTask(made.value.id))?.metadata.status).toBe('pending');

    const legacy = await run('yapa_task_create', { title: 'legacy unready idea', collection: C, allow_duplicate: true });
    await patchDocument(C, legacy.value.id, { value: null, acceptance: null, size_hint: null });
    await expect(run('yapa_task_update', { id: legacy.value.id, status: 'pending' })).rejects.toThrow(/definition of ready/);
    const acceptedLegacy = await run('yapa_task_update', {
      id: legacy.value.id, status: 'pending', value: 'worth doing', acceptance: 'the check passes', size_hint: 'small',
    });
    expect(acceptedLegacy.text).toContain('Updated task');
    expect((await getTask(legacy.value.id))?.metadata).toMatchObject({ status: 'pending', value: 'worth doing', size_hint: 'small' });
  });

  it('prints the definition-of-ready fields when fetching one task', async () => {
    const C = 'private-intake-fetch';
    const made = await createReady({
      title: 'reviewable task',
      collection: C,
      value: 'avoid a weak proposal',
      acceptance: 'the review flow completes',
      non_goals: 'no automatic acceptance',
      size_hint: 'one hour',
    });
    const fetched = await run('yapa_task_list', { id: made.value.id });
    expect(fetched.text).toContain('Value: avoid a weak proposal');
    expect(fetched.text).toContain('Acceptance: the review flow completes');
    expect(fetched.text).toContain('Non-goals: no automatic acceptance');
    expect(fetched.text).toContain('Size hint: one hour');
  });

  it('pauses at the current stage with a reason and next actor, then resumes', async () => {
    const C = 'private-stage-pause-dsh';
    const made = await createReady({ title: 'pause at ready', collection: C });
    const id = made.value.id;
    await run('yapa_task_update', {
      id, paused: true, blocked_reason: 'waiting on access', blocked_next_actor: 'agent',
    });
    expect((await getTask(id))?.metadata).toMatchObject({
      status: 'pending', paused: true, blockedReason: 'waiting on access', blockedNextActor: 'agent',
    });
    const detail = await run('yapa_task_list', { id });
    expect(detail.text).toContain('Status: ready (blocked, next agent)');
    expect(detail.text).toContain('Paused/blocked: waiting on access; next actor: agent');
    await expect(run('yapa_task_update', { id, status: 'in_progress' })).rejects.toThrow(/paused/i);
    await run('yapa_task_update', { id, paused: false });
    expect((await getTask(id))?.metadata).toMatchObject({ status: 'pending', blockedReason: '' });
    expect((await getTask(id))?.metadata.paused).toBeUndefined();
    expect((await getTask(id))?.metadata.blockedNextActor).toBeUndefined();
    expect((await run('yapa_task_list', { id })).text).toContain('Status: ready |');

    await expect(run('yapa_task_update', { id, status: 'blocked' })).rejects.toThrow(/status must be one of/);
    await expect(run('yapa_task_update', { id, status: '' })).rejects.toThrow(/status must be one of/);
    await expect(run('yapa_task_update', { id, status: 'closed', blocked_reason: 'not now' }))
      .rejects.toThrow(/closing task cannot be paused/);
    expect((await getTask(id))?.metadata.status).toBe('pending');

    await run('yapa_task_update', { id, blocked_next_actor: 'agent', blocked_reason: '  ' });
    expect((await getTask(id))?.metadata).toMatchObject({ paused: true, blockedNextActor: 'agent' });
    await run('yapa_task_update', { id, paused: false });

    await expect(run('yapa_task_update', {
      id, decision_needed: { question: 'Ship it?', options: ['yes', 'no'] }, paused: true,
    })).rejects.toThrow(/leave pause fields out/);
    const decision = await run('yapa_task_update', {
      id, decision_needed: { question: 'Ship it?', options: ['yes', 'no'] },
    });
    expect(decision.text).toContain('waits on it');
    expect((await getTask(id))?.metadata).toMatchObject({ status: 'pending' });
    expect((await getTask(id))?.metadata.depends_on?.length).toBe(1);
    expect((await getTask(id))?.metadata.waits_on).toBeUndefined();
  });
});

describe('DSH task creation during spec revalidation', () => {
  it('refuses to create an admitted task while its collection is revalidating', async () => {
    const C = 'private-revalidating-create';
    beginSpecRevalidation({ collection: C, batchId: 'vuldin-1653' });
    try {
      await expect(createReady({ title: 'blocked ready task', collection: C }))
        .rejects.toThrow(/vuldin-1653/);
      const intake = await run('yapa_task_create', { title: 'intake still allowed', collection: C });
      expect(intake.value.created).toBe(true);
      expect((await getTask(intake.value.id))?.metadata.status).toBe('proposed');
    } finally {
      endSpecRevalidation(C, 'vuldin-1653');
    }
  });

  it('returns the hold message when an explicit claim is refused', async () => {
    const C = 'private-revalidating-claim';
    const made = await createReady({ title: 'Claim held by revalidation', collection: C });
    beginSpecRevalidation({ collection: C, batchId: 'vuldin-1653' });
    try {
      await expect(run('yapa_task_update', { id: made.value.id, status: 'in_progress' }))
        .rejects.toThrow(/waiting for spec revalidation of batch vuldin-1653/);
    } finally {
      endSpecRevalidation(C, 'vuldin-1653');
    }
  });
});

describe('DSH task verification', () => {
  it('moves through verifying and records acceptance evidence on completion', async () => {
    const C = 'private-verification-dsh';
    const made = await createReady({ title: 'verify the dsh flow', collection: C });
    const id = made.value.id;
    await run('yapa_task_update', { id, status: 'in_progress' });
    const moved = await run('yapa_task_update', { id, status: 'verifying' });
    expect(moved.text).toContain(`Updated task ${id}`);
    expect((await getTask(id))?.metadata.status).toBe('verifying');
    const done = await run('yapa_task_complete', { id, evidence: 'npm test: 176 passed' });
    expect(done.text).toContain(`Completed task ${id}`);
    expect(done.text).not.toContain('Definition of done warning');
    expect((await getTask(id))?.metadata).toMatchObject({
      status: 'complete', evidence: 'npm test: 176 passed', verified_by_actor: 'agent',
    });
  });

  it('refuses completion that skips the verifying lane or evidence by default', async () => {
    const C = 'private-verification-dsh-default';
    const previous = getConfig();
    setConfig(createConfig({ YAPA_USERNAME: 'tester' }));
    try {
      const made = await createReady({ title: 'complete without evidence', collection: C });
      const id = made.value.id;
      await run('yapa_task_update', { id, status: 'in_progress' });
      await expect(run('yapa_task_complete', { id, evidence: 'tests pass' })).rejects.toThrow(/verification lane/);
      await run('yapa_task_update', { id, status: 'verifying' });
      const done = await run('yapa_task_complete', { id, evidence: 'tests pass' });
      expect(done.text).not.toContain('Definition of done warning');
      expect((await getTask(id))?.metadata).toMatchObject({ status: 'complete', evidence: 'tests pass' });
    } finally {
      setConfig(previous);
    }
  });

  it('warns when completion skips verifying or evidence with strict verification off', async () => {
    const C = 'private-verification-dsh-warn';
    const made = await createReady({ title: 'complete without evidence', collection: C });
    const id = made.value.id;
    await run('yapa_task_update', { id, status: 'in_progress' });
    await run('yapa_task_update', { id, status: 'verifying' });
    const done = await run('yapa_task_complete', { id });
    expect(done.text).toContain('Definition of done warning');
    expect((await getTask(id))?.metadata.verified_at).toBeUndefined();
  });
});

describe('DSH waiting with tasks disabled', () => {
  it('keeps memory-derived waiting and omits task-derived waiting', async () => {
    const C = 'private-waiting-tasks-off';
    const { ids: [decisionId] } = await storeMemory('Choose the tasks-off waiting path', {
      collection: C,
      typed: { kind: 'decision', status: 'needed', owner: 'tester', options: ['keep', 'drop'] },
    });
    const taskId = await createTask('A person must approve this', { tags: ['needs-human'] }, C);
    const disabled = new Map<string, any>();
    registerTools({ tools: { register: (def: any) => { disabled.set(def.name, def); return () => {}; } } } as any, false);
    const def = disabled.get('yapa_waiting');
    const value = await def.execute({ collection: C, user: 'tester' }, exec);
    expect(value.summary).toContain(decisionId);
    expect(value.summary).not.toContain(taskId);
  });
});

describe('DSH task accuracy audit', () => {
  it('reports drift and lists the task ids', async () => {
    const C = 'private-dsh-audit';
    const legacy = await createTask('legacy task without ready fields', {
      status: 'pending', value: 'v', acceptance: 'a', size_hint: 'small',
    }, C);
    // A legacy pending task written before the intake gate lacks its definition of ready.
    await patchDocument(C, legacy, { value: null, acceptance: null, size_hint: null });
    expect(tools.get('yapa_task_audit')).toBeDefined();
    const r = await run('yapa_task_audit', { collection: C });
    expect(r.value.needs_attention).toBe(true);
    expect(r.text).toContain('### Task accuracy audit');
    expect(r.text).toContain('Needs attention: yes');
    expect(r.text).toContain(legacy);
    expect(r.text).toContain('Definition of ready missing**: 1');
  });
});

describe('DSH parent task scopes', () => {
  const C = 'project-acme-parent-tools';
  const ex = (id: string) => ({ ...exec, agent: { id } });

  it('refuses a parent claim, scopes the queue to the selected parent, and reports the next child and the parent\'s completion', async () => {
    const { setSessionParent, clearSessionParent } = await import('./parent-scope.js');
    const parent = await createTask('parent tracker', { ...ready, status: 'pending', program: true }, C);
    const a = await createTask('child a', { ...ready, status: 'pending' } as any, C);
    const b = await createTask('child b', { ...ready, status: 'pending' } as any, C);
    const other = await createTask('unrelated', { ...ready, status: 'pending' } as any, C);
    await addDependency(parent, a);
    await addDependency(parent, b);

    await expect(run('yapa_task_update', { id: parent, status: 'in_progress' }, ex('tools-a'))).rejects.toThrow(/parent task/);
    expect(tools.get('yapa_task_next').parameters.properties.parent).toBeDefined();

    // The session's selected parent scopes its queue by default; "" opts out.
    setSessionParent('tools-a', parent, C);
    const scoped = await run('yapa_task_next', { collection: C }, ex('tools-a'));
    expect(scoped.text).toContain(`Scoped to parent ${parent}`);
    expect(scoped.text).not.toContain(other);
    const whole = await run('yapa_task_next', { collection: C, parent: '' }, ex('tools-a'));
    expect(whole.text).toContain(other);

    // Two sessions each claim a different child.
    const first = await run('yapa_task_next', { collection: C, parent, claim: true }, ex('tools-a'));
    const second = await run('yapa_task_next', { collection: C, parent, claim: true }, ex('tools-b'));
    expect([first.value.claimed, second.value.claimed].sort()).toEqual([a, b].sort());

    // Closing one child names what is left, held by the other session.
    await updateTask(first.value.claimed, { status: 'verifying', evidence: 'ok' }, { session: 'tools-a' });
    const done1 = await run('yapa_task_complete', { id: first.value.claimed, evidence: 'ok' }, ex('tools-a'));
    expect(done1.text).toMatch(new RegExp(`No child of ${parent} is ready for this session; the parent is not finished\\. Remaining children held by other sessions: ${second.value.claimed}`));

    // The other session closes the last child and the parent completes.
    await updateTask(second.value.claimed, { status: 'verifying', evidence: 'ok too' }, { session: 'tools-b' });
    const done2 = await run('yapa_task_complete', { id: second.value.claimed, evidence: 'ok too' }, ex('tools-b'));
    expect(done2.text).toContain(`Parent ${parent} completed`);
    expect((await getTask(parent))?.metadata.status).toBe('complete');
    clearSessionParent('tools-a');
  });
});

describe('DSH yapa_memory_update outdated (vuldin-879)', () => {
  it('marks a memory outdated by this agent session with its replacement, and restore clears it', async () => {
    const C = 'project-acme-outdated-dsh';
    const old = (await storeMemory('The plugin package is named yapa-dsh', { collection: C, salience: 2.5 })).ids[0];
    const now = (await storeMemory('The plugin package is named @vuldin/yapa', { collection: C })).ids[0];
    const ex = { ...exec, agent: { id: 'sess-dsh-outdated', session: { header: {} } } };
    const r = await run('yapa_memory_update', { id: old, outdated: 'renamed', replaced_by: now }, ex);
    expect(r.text).toBe(`Updated ${old} in ${C} [outdated]`);
    const { getDocumentsByIds } = await import('@yapa/core');
    expect((await getDocumentsByIds(C, [old]))[0].metadata).toMatchObject({
      outdated: true, outdated_by: 'agent:sess-dsh-outdated', outdated_replaced_by: now, salience: 0.05,
    });
    await expect(run('yapa_memory_update', { id: old, replaced_by: now }, ex)).rejects.toThrow(/goes with outdated/);
    const recalled = await run('yapa_memory_recall', { query: 'plugin package name', collection: C, n_results: 5 }, ex);
    expect(recalled.text).toContain(`**${old}** [outdated: renamed (see ${now})]`);
    expect(recalled.text.indexOf(`**${now}**`)).toBeLessThan(recalled.text.indexOf(`**${old}**`));
    await run('yapa_memory_update', { id: old, restore: true }, ex);
    expect((await getDocumentsByIds(C, [old]))[0].metadata).toMatchObject({ outdated: false, salience: 2.5 });
  });
});

describe('DSH task create possible-match candidates', () => {
  it('surfaces a reworded existing task without creating, unless allow_duplicate is passed', async () => {
    const C = 'private-dsh-create-candidates';
    const first = await createReady({ title: 'Verify laptop can connect and control the dsh harness on this network', collection: C });
    expect(first.value.created).toBe(true);

    const second = await createReady({ title: 'Enable built-in LAN HTTPS access and verify laptop control', collection: C });
    expect(second.value.created).toBe(false);
    expect(second.value.candidates?.map((c: any) => c.id)).toContain(first.value.id);
    expect(second.text).toContain('No task was created');
    expect(second.text).toContain(first.value.id);
    expect((await run('yapa_task_list', { collection: C })).value.tasks).toHaveLength(1);

    const forced = await createReady({
      title: 'Enable built-in LAN HTTPS access and verify laptop control', collection: C, allow_duplicate: true,
    });
    expect(forced.value.created).toBe(true);
    expect(forced.value.id).not.toBe(first.value.id);
  });
});

describe('DSH task spec views', () => {
  it('shows pre-spec legacy state and names spec-read failures', async () => {
    const C = 'private-dsh-spec-view';
    const id = await createTask('DSH spec view task', {
      status: 'pending', value: 'value', acceptance: 'acceptance', size_hint: 'small',
    }, C);
    const before = await run('yapa_task_list', { collection: C });
    expect(before.text).not.toContain('spec unavailable');
    expect(before.value.tasks[0].spec_admission).toMatchObject({ applicable: false, ready: true });
    expect(before.value.tasks[0].spec_unavailable).toBeUndefined();
    expect((await run('yapa_task_list', { id })).text).not.toContain('Spec unavailable');

    const installed = await installBaselineProjectSpec(C);
    await patchDocument(C, id, { created_at: installed.head.createdAt - 1 });
    const legacyList = await run('yapa_task_list', { collection: C });
    expect(legacyList.text).toContain('legacy pre-spec task');
    expect(legacyList.value.tasks[0].spec_admission?.legacy).toBe(true);
    const legacyDetail = await run('yapa_task_list', { id });
    expect(legacyDetail.text).toContain("Legacy: pending task created before the project's first spec copy");

    await patchDocument(C, projectSpecHeadDocumentId(C), { type: 'not_project_spec_head' });
    const headList = await run('yapa_task_list', { collection: C });
    expect(headList.text).toContain('spec unavailable (spec head)');
    expect(headList.value.tasks[0].spec_unavailable).toMatchObject({ source: 'spec-head' });
    const headDetail = await run('yapa_task_list', { id });
    expect(headDetail.text).toContain('Spec unavailable (project spec head could not be read)');
    expect(headDetail.text).not.toContain('Spec check: none');

    const activeFailure = 'private-dsh-spec-active-failure';
    const activeId = await createTask('DSH active spec failure', {
      status: 'pending', value: 'value', acceptance: 'acceptance', size_hint: 'small',
    }, activeFailure);
    await installBaselineProjectSpec(activeFailure);
    await patchDocument(activeFailure, projectSpecHeadDocumentId(activeFailure), { active_revision_id: 'spec-rev-missing' });
    const activeList = await run('yapa_task_list', { collection: activeFailure });
    expect(activeList.text).toContain('spec unavailable (active spec)');
    expect(activeList.value.tasks[0].spec_unavailable).toMatchObject({ source: 'active-spec' });
    const activeDetail = await run('yapa_task_list', { id: activeId });
    expect(activeDetail.text).toContain('Spec unavailable (active spec revision could not be read)');
  });
});
