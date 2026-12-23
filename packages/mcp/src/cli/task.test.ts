import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setConfig, getConfig, createConfig, resetConfig, setStore, resetStore, createLocalStore, createTask as createTaskRaw, getTask, installBaselineProjectSpec, patchDocument, projectSpecHeadDocumentId } from '@yapa/core';
import { runTask, taskOutputIsText } from './task.js';

let dir: string;

// These fixtures exercise the CLI task commands, not the intake gate; explicit statuses win.
const createTask = (
  title: string,
  options: Parameters<typeof createTaskRaw>[1] = {},
  requested?: string,
) => createTaskRaw(title, {
  status: 'pending', value: 'test value', acceptance: 'test acceptance', size_hint: 'small', ...options,
}, requested);

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'yapa-task-cli-'));
  // No remote database: claims are coordinated on this machine.
  setConfig(createConfig({ YAPA_USERNAME: 'josh', YAPA_SYNC_ENABLED: 'false', YAPA_LOCAL_COORD_DIR: join(dir, 'coord'), YAPA_LEASE_STATE_DIR: join(dir, 'leases'), YAPA_TASK_VERIFICATION_STRICT: 'false' }));
  setStore(createLocalStore(join(dir, 'store')));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  resetStore();
  resetConfig();
});

describe('yapa task', () => {
  it('next --queue verification lists and claims unclaimed verifying tasks', async () => {
    const C = 'project-cli-verify';
    const id = await createTask('verify the CLI queue', {
      status: 'verifying',
      value: 'The verification queue is available from the CLI',
      acceptance: 'The task is listed and claimed without leaving verifying',
      size_hint: 'small',
    }, C);
    const listed = await runTask('next', ['--collection', C, '--queue', 'verification']);
    expect(listed.exit).toBe(0);
    expect(listed.json.queue).toBe('verification');
    expect((listed.json.ready as any[]).map(t => t.id)).toEqual([id]);

    const claimed = await runTask('next', ['--collection', C, '--queue', 'verification', '--claim', '--session', 's1']);
    expect(claimed.exit).toBe(0);
    expect((claimed.json.claimed as any)?.id).toBe(id);
    expect((await getTask(id))?.metadata.status).toBe('verifying');
  });

  it('next --queue verification reports an empty queue and rejects an unknown queue', async () => {
    const C = 'project-cli-empty-verify';
    const empty = await runTask('next', ['--collection', C, '--queue', 'verification']);
    expect(empty.exit).toBe(0);
    expect(empty.text).toBe('nothing to verify');
    const emptyClaim = await runTask('next', ['--collection', C, '--queue', 'verification', '--claim']);
    expect(emptyClaim.exit).toBe(0);
    expect(emptyClaim.text).toBe('nothing to verify');

    const bad = await runTask('next', ['--collection', C, '--queue', 'bogus']);
    expect(bad.exit).not.toBe(0);
    expect(bad.text).toContain('--queue must be ready or verification');
  });

  it('next --queue ready reports the ready label', async () => {
    const C = 'project-cli-explicit-ready';
    const id = await createTask('explicit ready queue item', {}, C);
    const listed = await runTask('next', ['--collection', C, '--queue', 'ready']);
    expect(listed.exit).toBe(0);
    expect(listed.json.queue).toBe('ready');
    expect(listed.text).toBe(`next: ${id} explicit ready queue item (1 ready)`);
  });

  it('does not hand a verifying task to a second session when another holds its claim', async () => {
    const C = 'project-cli-verify-contended';
    const id = await createTask('verify contended task', {
      status: 'verifying',
      value: 'the verification claim is exclusive',
      acceptance: 'the second session is not given the task',
      size_hint: 'small',
    }, C);
    const first = await runTask('next', ['--collection', C, '--queue', 'verification', '--claim', '--session', 's1']);
    expect(first.exit).toBe(0);
    expect((first.json.claimed as any)?.id).toBe(id);

    const second = await runTask('next', ['--collection', C, '--queue', 'verification', '--claim', '--session', 's2']);
    expect(second.exit).toBe(0);
    expect(second.json.claimed).toBeNull();
    expect(second.text).toBe('nothing to verify');
    expect((second.json.skipped as any[]).find(item => item.id === id)?.reason)
      .toMatch(/^claimed by you \(another session, s1\)/);
    expect((await getTask(id))?.metadata.status).toBe('verifying');
  });

  it('refuses completion without evidence in strict verification mode', async () => {
    const previous = getConfig();
    setConfig({ ...previous, TASK_VERIFICATION_STRICT: true });
    try {
      const C = 'project-cli-strict';
      const id = await createTask('strict CLI completion', {
        value: 'strict mode refuses unverified completion',
        acceptance: 'the refusal names the verifying lane and evidence',
        size_hint: 'small',
      }, C);
      await runTask('claim', [id, '--session', 's-strict']);
      const refused = await runTask('release', [id, '--status', 'complete', '--session', 's-strict']);
      expect(refused.exit).not.toBe(0);
      expect(refused.text).toMatch(/definition of done is missing/);
      expect(refused.text).toMatch(/verifying with acceptance evidence/);
      expect(refused.text).toMatch(/YAPA_TASK_VERIFICATION_STRICT=false/);
      expect((await getTask(id))?.metadata.status).toBe('in_progress');
    } finally {
      setConfig(previous);
    }
  });

  it('shows experiment fields and records the outcome on completion', async () => {
    const C = 'project-cli-experiment';
    const id = await createTask('spike the CLI path', {
      status: 'pending',
      task_type: 'experiment',
      hypothesis: 'The CLI path halves p95',
      discard_criteria: 'Stop if p95 does not improve',
      value: 'Test the experiment task type through the CLI',
      acceptance: 'The task shows its hypothesis and records an outcome',
      size_hint: 'small',
    }, C);
    const shown = await runTask('show', [id]);
    expect(shown.json.task).toMatchObject({
      task_type: 'experiment',
      hypothesis: 'The CLI path halves p95',
      discard_criteria: 'Stop if p95 does not improve',
    });
    const done = await runTask('release', [id, '--status', 'complete', '--outcome', 'reject', '--evidence', 'benchmark ran', '--session', 's-exp']);
    expect(done.exit).toBe(0);
    expect((await getTask(id))?.metadata).toMatchObject({ status: 'complete', outcome: 'reject' });
  });

  it('next, claim and release round-trip with JSON and exit codes', async () => {
    const a = await createTask('first', { priority: 'high' }, 'project-cli');
    const b = await createTask('second', { tags: ['needs-human'] }, 'project-cli');

    const next = await runTask('next', ['--collection', 'project-cli', '--exclude-tag', 'needs-human']);
    expect(next.exit).toBe(0);
    expect((next.json.ready as any[]).map(t => t.id)).toEqual([a]);
    expect(next.json.skipped).toEqual([{ id: b, reason: 'tagged needs-human' }]);

    const claim = await runTask('claim', [a, '--session', 's1']);
    expect(claim).toMatchObject({ exit: 0, json: { ok: true, id: a, session: 's1', claim: { kind: 'granted' } } });
    expect((await getTask(a))?.metadata.status).toBe('in_progress');
    // Another session is refused (exit 3), and nothing changes.
    const second = await runTask('claim', [a, '--session', 's2']);
    expect(second).toMatchObject({ exit: 3, json: { ok: false, refused: true } });
    expect(second.text).toMatch(/is being worked on by you \(another session, s1\)/);
    const n2 = await runTask('next', ['--collection', 'project-cli', '--claim', '--session', 's2']);
    expect((n2.json.claimed as any)?.id).not.toBe(a);
    expect((n2.json.skipped as any[]).find(x => x.id === a).reason).toMatch(/^claimed by you \(another session, s1\)/);
    if ((n2.json.claimed as any)?.id) await runTask('release', [(n2.json.claimed as any).id, '--collection', 'project-cli', '--session', 's2']);

    const rel = await runTask('release', [a, '--status', 'pending', '--note', 'handing back', '--tag', 'spec:X', '--session', 's1']);
    expect(rel.exit).toBe(0);
    const t = await getTask(a);
    expect(t?.metadata.status).toBe('pending');
    expect(t?.metadata.notes).toBe('handing back');
    expect(t?.metadata.tags).toContain('spec:X');

    const done = await runTask('release', [a, '--status', 'complete', '--duration', '30']);
    expect(done.exit).toBe(0);
    expect((await getTask(a))?.metadata).toMatchObject({ status: 'complete', duration_minutes: 30 });

    const list = await runTask('list', ['--collection', 'project-cli', '--include-complete']);
    expect((list.json.tasks as any[]).map(x => x.id).sort()).toEqual([a, b].sort());
  });

  it('list hides upcoming recurring occurrences unless --include-upcoming; release closed reports the next one', async () => {
    const C = 'project-cli-recurring';
    const soon = await createTask('send the weekly digest', { recurrence_pattern: 'weekly' }, C);
    const later = await createTask('renew the certificate', { recurrence_pattern: 'yearly', due_date: Math.floor(Date.now() / 1000) + 200 * 86400 }, C);
    const open = await runTask('list', ['--collection', C]);
    expect((open.json.tasks as any[]).map(t => t.id)).toEqual([soon]);
    expect(open.json.upcoming_hidden).toBe(1);
    expect((await runTask('list', ['--collection', C, '--tag', 'nothing-has-this'])).json.upcoming_hidden).toBe(0);
    const all = (await runTask('list', ['--collection', C, '--include-upcoming'])).json.tasks as any[];
    expect(all.map(t => t.id).sort()).toEqual([soon, later].sort());
    expect(all.find(t => t.id === later).recurrence).toMatchObject({ pattern: 'yearly', interval: 1, lead_days: 30, series: later, previous: null, upcoming: true });
    expect(all.find(t => t.id === soon).recurrence.upcoming).toBe(false);

    const done = await runTask('release', [soon, '--status', 'closed']);
    const next = (done.json.regenerated as any);
    expect(next).toMatchObject({ id: expect.stringMatching(/^josh-\d+$/) });
    expect(next.due_date - (await getTask(soon))!.metadata.due_date).toBeGreaterThanOrEqual(7 * 86400 - 3600);
    expect(done.text.split('\n')[0]).toBe(`${soon} -> closed`);
    expect(done.text.split('\n')[1]).toMatch(new RegExp(`^regenerated as ${next.id} \\(recurring\\), due .*, opens `));
    expect((all.find(t => t.id === soon).recurrence)).toMatchObject({ series: soon, next: null });
    const after = ((await runTask('show', [soon])).json.task as any).recurrence;
    expect(after).toMatchObject({ series: soon, next: next.id });
    expect(done.json.existing_next).toBeNull();
    await runTask('release', [soon, '--status', 'ready']);
    const again = await runTask('release', [soon, '--status', 'closed']);
    expect(again.json).toMatchObject({ regenerated: null, existing_next: next.id });
    expect(again.text.split('\n')[1]).toBe(`next occurrence ${next.id} (already created)`);
  });

  it('bad arguments exit 2', async () => {
    expect((await runTask('release', ['josh-1'])).exit).toBe(2);
    expect((await runTask('next', [])).exit).toBe(2);
    expect((await runTask('bogus', [])).exit).toBe(2);
    expect((await runTask('close', ['josh-1'])).exit).toBe(2);
  });

  it('migrate-stages dry-runs and applies legacy blocked rows once', async () => {
    const C = 'project-cli-migrate';
    const id = await createTask('legacy blocked row', {}, C);
    await patchDocument(C, id, { status: 'blocked', blockedReason: 'vendor' });
    const dry = await runTask('migrate-stages', ['--collection', C]);
    expect(dry.exit).toBe(0);
    expect(dry.json).toMatchObject({ applied: false, scanned: 1 });
    expect((await getTask(id))?.metadata.status).toBe('blocked');
    const applied = await runTask('migrate-stages', ['--collection', C, '--apply']);
    expect(applied.exit).toBe(0);
    expect(applied.json).toMatchObject({ applied: true, scanned: 1 });
    expect((await getTask(id))?.metadata).toMatchObject({ status: 'pending', paused: true, blockedReason: 'vendor' });
    expect((await runTask('migrate-stages', ['--collection', C, '--apply'])).json).toMatchObject({ scanned: 0 });
  });

  it('task views show pre-spec legacy state and name spec-read failures', async () => {
    const C = 'project-cli-spec-view';
    const id = await createTask('pre-spec CLI task', {}, C);
    const before = await runTask('show', [id]);
    expect((before.json.task as any).spec_unavailable).toBeUndefined();
    expect((before.json.task as any).spec_admission).toBeUndefined();
    expect(before.text).not.toContain('Spec unavailable');

    const installed = await installBaselineProjectSpec(C);
    await patchDocument(C, id, { created_at: installed.head.createdAt - 1 });
    const legacy = await runTask('show', [id]);
    expect(legacy.text).toContain('Legacy: pending task created before the project\'s first spec copy');
    expect((legacy.json.task as any).spec_admission?.legacy).toBe(true);
    const legacyList = await runTask('list', ['--collection', C]);
    expect((legacyList.json.tasks[0] as any).spec_admission?.legacy).toBe(true);

    await patchDocument(C, projectSpecHeadDocumentId(C), { type: 'not_project_spec_head' });
    const head = await runTask('show', [id]);
    expect(head.text).toContain('Spec unavailable (project spec head could not be read)');
    expect((head.json.task as any).spec_unavailable?.source).toBe('spec-head');
    const headList = await runTask('list', ['--collection', C]);
    expect((headList.json.tasks[0] as any).spec_unavailable?.source).toBe('spec-head');

    const activeFailure = 'project-cli-spec-active-failure';
    const activeId = await createTask('active spec failure CLI task', {}, activeFailure);
    await installBaselineProjectSpec(activeFailure);
    await patchDocument(activeFailure, projectSpecHeadDocumentId(activeFailure), { active_revision_id: 'spec-rev-missing' });
    const active = await runTask('show', [activeId]);
    expect(active.text).toContain('Spec unavailable (active spec revision could not be read)');
    expect((active.json.task as any).spec_unavailable?.source).toBe('active-spec');
    expect((active.json.task as any).spec_admission).toMatchObject({ ready: false });
  });

  it('pauses with --blocked-next-actor alone and resumes with a stage', async () => {
    const C = 'project-cli-pause';
    const id = await createTask('pause via CLI', {}, C);
    const paused = await runTask('release', [id, '--blocked-next-actor', 'agent']);
    expect(paused.exit).toBe(0);
    expect(paused.json).toMatchObject({ status: 'ready', paused: true, blocked_next_actor: 'agent' });
    expect(paused.text).toContain(`${id} -> ready (paused)`);
    expect(paused.json).toMatchObject({ blocked_next_actor: 'agent' });
    expect((await getTask(id))?.metadata).toMatchObject({
      status: 'pending', paused: true, blockedNextActor: 'agent',
    });
    const shown = await runTask('show', [id]);
    expect(shown.text).toContain('[ready (blocked, next agent)]');
    expect(shown.text).toContain('next actor: agent');
    const resumed = await runTask('release', [id, '--status', 'ready']);
    expect(resumed.exit).toBe(0);
    expect(resumed.json).toMatchObject({ status: 'ready', paused: false });
    expect((await getTask(id))?.metadata.paused).toBeUndefined();
    expect((await getTask(id))?.metadata.blockedNextActor).toBeUndefined();
    expect((await runTask('release', [id, '--paused'])).json).toMatchObject({ paused: true });
    expect((await runTask('release', [id, '--status', 'ready'])).json).toMatchObject({ paused: false });
    expect((await runTask('release', [id, '--reason', 'needs review'])).json).toMatchObject({ paused: true });
    expect((await getTask(id))?.metadata.blockedReason).toBe('needs review');
    expect((await runTask('release', [id, '--status', 'ready'])).json).toMatchObject({ paused: false });
    expect((await runTask('release', [id, '--status', 'closed', '--paused'])).exit).toBe(2);
    expect((await getTask(id))?.metadata.status).toBe('pending');
  });

  it('close keeps a duplicate or cancelled task in history and reports its resolution', async () => {
    const C = 'project-cli-close';
    const canonical = await createTask('evaluate ad skipping', {}, C);
    const dup = await createTask('test ad skipping', {}, C);
    const closed = await runTask('close', [dup, '--resolution', 'duplicate', '--duplicate-of', canonical]);
    expect(closed).toMatchObject({ exit: 0, json: { ok: true, id: dup, resolution: 'duplicate' } });
    expect(closed.text).toMatch(new RegExp(`^Closed task ${dup} as a duplicate of ${canonical}$`));
    expect((await getTask(dup))?.metadata).toMatchObject({ status: 'complete', resolution: 'duplicate', duplicate_of: canonical });
    const open = (await runTask('list', ['--collection', C])).json.tasks as any[];
    expect(open.map(t => t.id)).toEqual([canonical]);
    const all = (await runTask('list', ['--collection', C, '--include-complete'])).json.tasks as any[];
    expect(all.map(t => t.id)).toContain(dup);
    expect(all.find(t => t.id === dup).resolution).toBe('duplicate');
    expect((await runTask('show', [dup])).text).toContain('[closed (duplicate)]');

    const cancel = await createTask('abandoned idea', {}, C);
    const cancelled = await runTask('close', [cancel, '--resolution', 'cancelled', '--reason', 'no longer needed']);
    expect(cancelled.exit).toBe(0);
    expect(cancelled.text).toBe(`Closed task ${cancel} as cancelled: no longer needed`);
  });
});

describe('yapa task capture at close', () => {
  it('release records a needed decision and the task waits on it; learned and follow-ups are stored with complete', async () => {
    const { writeFileSync } = await import('node:fs');
    const id = await createTask('choose the cache', { tags: ['auto'] }, 'project-cap');
    const dn = join(dir, 'dn.json');
    writeFileSync(dn, JSON.stringify({ question: 'Shared cache or per user?', options: ['shared', 'per user'], owner: 'alex' }));
    const rel = await runTask('release', [id, '--decision-needed-file', dn]);
    expect(rel.exit).toBe(0);
    const decision = rel.json.decision as string;
    expect((await getTask(decision))?.metadata).toMatchObject({
      decision_needed: { owner: 'alex', options: ['shared', 'per user'] },
      memory_ids: [expect.stringMatching(/^mem-/)],
    });
    expect((await getTask(id))?.metadata).toMatchObject({ status: 'pending', depends_on: [decision] });
    expect((await getTask(id))?.metadata.waits_on).toBeUndefined();

    const next = await runTask('next', ['--collection', 'project-cap', '--auto-only']);
    expect((next.json.skipped as any[]).find(s => s.id === id).reason).toBe(`waiting on decision ${decision} (needed, for alex)`);

    expect((await runTask('release', [id, '--status', 'ready', '--decision-needed-file', dn])).exit).toBe(2);
    expect((await runTask('release', [id, '--paused', '--decision-needed-file', dn])).exit).toBe(2);

    const learned = join(dir, 'learned.json');
    writeFileSync(learned, JSON.stringify([{ kind: 'finding', content: 'A shared cache halves the cold starts.' }]));
    const fu = join(dir, 'fu.json');
    writeFileSync(fu, JSON.stringify([{ title: 'Measure the cache hit rate', tags: ['auto'] }]));
    const done = await runTask('release', [id, '--status', 'complete', '--learned-file', learned, '--follow-ups-file', fu]);
    expect(done.exit).toBe(0);
    expect((done.json.recorded as any).memories).toHaveLength(1);
    expect((done.json.recorded as any).follow_ups).toHaveLength(1);
    expect(done.json.nudge).toBeNull();

    const bad = join(dir, 'bad.json');
    writeFileSync(bad, JSON.stringify([{ kind: 'finding', status: 'resolved', content: 'x' }]));
    const other = await createTask('another', {}, 'project-cap');
    expect((await runTask('release', [other, '--status', 'complete', '--learned-file', bad])).exit).toBe(2);
    expect((await getTask(other))?.metadata.status).toBe('pending');
  });

  it('claims and releases a cleanup key as a lease only', async () => {
    const c = await runTask('claim', ['cleanup:triage', '--collection', 'project-cap']);
    expect(c).toMatchObject({ exit: 0, json: { ok: true, id: 'cleanup:triage', claim: { kind: 'granted' } } });
    expect((await runTask('claim', ['cleanup:triage', '--collection', 'project-cap', '--session', 'other'])).exit).toBe(3);
    expect((await runTask('claim', ['cleanup:triage'])).exit).toBe(2);
    expect((await runTask('release', ['cleanup:triage', '--collection', 'project-cap'])).exit).toBe(0);
  });
});

describe('yapa task release from a folder outside every project root', () => {
  it('refuses a follow-up in a new shared collection (exit 3) before the task changes', async () => {
    const { writeFileSync } = await import('node:fs');
    const { listCollections } = await import('@yapa/core');
    const scope = join(dir, 'scope.json');
    writeFileSync(scope, JSON.stringify({ project_roots: [join(dir, 'projects')] }));
    const saved = process.env.CLAUDE_PROJECT_DIR;
    process.env.CLAUDE_PROJECT_DIR = join(dir, 'home');
    setConfig(createConfig({ YAPA_USERNAME: 'josh', YAPA_SYNC_ENABLED: 'false', YAPA_LOCAL_COORD_DIR: join(dir, 'coord'), YAPA_LEASE_STATE_DIR: join(dir, 'leases'), YAPA_SCOPE_FILE: scope }));
    try {
      const id = await createTask('close me', {}, 'project-cli');
      const f = join(dir, 'follow-ups.json');
      writeFileSync(f, JSON.stringify([{ title: 'next', collection: 'project-brandnew' }]));
      const r = await runTask('release', [id, '--status', 'complete', '--follow-ups-file', f]);
      expect(r).toMatchObject({ exit: 3, json: { ok: false, refused: true, code: 'shared_collection_not_allowed' } });
      expect((await getTask(id))?.metadata.status).not.toBe('done');
      expect((await listCollections()).map(c => c.name)).not.toContain('project-brandnew');
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_PROJECT_DIR;
      else process.env.CLAUDE_PROJECT_DIR = saved;
      setConfig(createConfig({ YAPA_USERNAME: 'josh', YAPA_SYNC_ENABLED: 'false', YAPA_LOCAL_COORD_DIR: join(dir, 'coord'), YAPA_LEASE_STATE_DIR: join(dir, 'leases') }));
    }
  });
});

describe('yapa task intake', () => {
  it('accepts a proposed task only with the definition-of-ready flags', async () => {
    const id = await createTask('intake via cli', { status: 'proposed' }, 'project-cli');
    expect((await getTask(id))?.metadata).toMatchObject({ status: 'proposed' });
    for (const key of ['value', 'acceptance', 'size_hint']) expect(String((await getTask(id))?.metadata[key])).toBeTruthy();
    const ready = await runTask('release', [id, '--status', 'pending']);
    expect(ready.exit).toBe(0);
    expect((await getTask(id))?.metadata.status).toBe('pending');

    const legacy = await createTask('legacy intake via cli', { status: 'proposed' }, 'project-cli');
    await patchDocument('project-cli', legacy, { value: null, acceptance: null, size_hint: null });
    const refused = await runTask('release', [legacy, '--status', 'pending']);
    expect(refused.exit).not.toBe(0);
    expect(refused.text).toMatch(/definition of ready/);
    const accepted = await runTask('release', [legacy, '--status', 'pending', '--value', 'worth doing', '--acceptance', 'the check passes', '--size-hint', 'small']);
    expect(accepted.exit).toBe(0);
    expect((await getTask(legacy))?.metadata).toMatchObject({ status: 'pending', value: 'worth doing', acceptance: 'the check passes', size_hint: 'small' });
  });
});

describe('yapa task verification', () => {
  it('moves a task through verifying and records evidence on completion', async () => {
    const id = await createTask('verify via cli', {
      status: 'pending', value: 'worth doing', acceptance: 'the check passes', size_hint: 'small',
    }, 'project-cli');
    expect((await runTask('claim', [id, '--session', 's-verify'])).exit).toBe(0);
    expect((await runTask('release', [id, '--status', 'verifying', '--session', 's-verify'])).exit).toBe(0);
    expect((await getTask(id))?.metadata.status).toBe('verifying');
    const done = await runTask('release', [id, '--status', 'complete', '--evidence', 'tests pass', '--session', 's-verify']);
    expect(done.exit).toBe(0);
    expect(done.text).not.toContain('Definition of done warning');
    expect((await getTask(id))?.metadata).toMatchObject({
      status: 'complete', evidence: 'tests pass', verified_by_actor: 'script',
    });
  });
});

describe('yapa task audit', () => {
  it('prints markdown for audit --md and JSON otherwise', () => {
    expect(taskOutputIsText('audit', ['--md'])).toBe(true);
    expect(taskOutputIsText('audit', [])).toBe(false);
    expect(taskOutputIsText('list', ['--md'])).toBe(false);
    expect(taskOutputIsText('list', ['--text'])).toBe(true);
    expect(taskOutputIsText('audit', ['--text'])).toBe(true);
  });

  it('reports drift as JSON and renders markdown', async () => {
    const C = 'project-cli-audit';
    const legacy = await createTask('legacy without ready fields', {}, C);
    await patchDocument(C, legacy, { value: null, acceptance: null, size_hint: null });

    const report = await runTask('audit', ['--collection', C]);
    expect(report.exit).toBe(0);
    expect(report.json).toMatchObject({ ok: true, collection: C, needs_attention: true });
    expect((report.json.drift as any).missing_definition_of_ready.ids).toContain(legacy);

    const md = await runTask('audit', ['--collection', C, '--md']);
    expect(md.text).toContain('### Task accuracy audit');
    expect(md.text).toContain(legacy);

    const missing = await runTask('audit', []);
    expect(missing.exit).not.toBe(0);
    expect(missing.text).toContain('--collection is required');
  });
});
