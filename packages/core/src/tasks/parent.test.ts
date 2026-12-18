import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, resetStore, setStore } from '../store/index.js';
import { createTask } from './create.js';
import { addDependency } from './dependencies.js';
import { nextTasks } from './next.js';
import { claimBeforeWork } from './claim-gate.js';
import { closeTask, completeTask, getTask, updateTask } from './update.js';
import { TaskParentClaimError } from './status.js';
import { completeParentIfFinished, describeParentCoverage, parentCoverage } from './parent.js';

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-parent-'));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_LOCAL_STORE_PATH: join(root, 'store'),
    YAPA_IMPACT_ENABLED: 'false',
    YAPA_TASK_VERIFICATION_STRICT: 'false',
  }));
  setStore(createLocalStore(join(root, 'store')));
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

const DOR = { status: 'pending' as const, value: 'v', acceptance: 'a', size_hint: '<= 1 day' };

/** A parent with `n` children in `collection` (a collection other than YAPA's own). */
async function family(collection: string, n: number) {
  const parent = await createTask('parent tracker', { ...DOR, program: true, acceptance: 'every part is done' }, collection);
  const children: string[] = [];
  for (let i = 0; i < n; i++) {
    const child = await createTask(`child ${i}`, DOR, collection);
    await addDependency(parent, child);
    children.push(child);
  }
  return { parent, children };
}

/** Work a child through verifying and complete it with evidence, as `session`. */
async function finish(id: string, session: string, evidence = `tests pass for ${id}`) {
  await updateTask(id, { status: 'verifying', evidence }, { session });
  return completeTask(id, undefined, { session, actor: 'agent' }, {}, { evidence });
}

describe('parent tasks are scopes, not work items', () => {
  it('refuses a claim on a parent and never cascades to its children', async () => {
    const C = 'project-acme-parent-claim';
    const { parent, children } = await family(C, 2);
    const err = await updateTask(parent, { status: 'in_progress' }, { session: 's1' }).catch(e => e);
    expect(err).toBeInstanceOf(TaskParentClaimError);
    expect(err.message).toMatch(/select it as the session's scope/i);
    await expect(updateTask(parent, { status: 'verifying' }, { session: 's1' })).rejects.toBeInstanceOf(TaskParentClaimError);
    expect((await getTask(parent))?.metadata.status).toBe('pending');
    for (const id of children) expect((await getTask(id))?.metadata.status).toBe('pending');
  });

  it('a task that depends on a parent does not claim the parent through the dependency cascade', async () => {
    const C = 'project-acme-parent-cascade';
    const { parent } = await family(C, 1);
    const other = await createTask('needs the parent', DOR, C);
    await addDependency(other, parent);
    // The parent is still open, so `other` waits; claim it directly anyway.
    const r = await updateTask(other, { status: 'in_progress' }, { session: 's1' });
    expect(r.claimedDependencies ?? []).not.toContain(parent);
    expect((await getTask(parent))?.metadata.status).toBe('pending');
  });

  it('scopes the ready queue to the selected parent\'s children', async () => {
    const C = 'project-acme-parent-scope';
    const { parent, children } = await family(C, 2);
    const unrelated = await createTask('unrelated work', DOR, C);
    const scoped = await nextTasks({ collection: C, parent, session: 's1' });
    expect(scoped.parent).toMatchObject({ id: parent, children: 2, open: 2 });
    expect(scoped.ready.map(t => t.id).sort()).toEqual([...children].sort());
    expect(scoped.ready.map(t => t.id)).not.toContain(unrelated);
    expect(scoped.cleanup).toEqual([]);
    // Unscoped, the parent is still a tracker and the unrelated task is offered.
    const all = await nextTasks({ collection: C, session: 's1' });
    expect(all.ready.map(t => t.id)).toContain(unrelated);
    expect(all.ready.map(t => t.id)).not.toContain(parent);
    await expect(nextTasks({ collection: C, parent: unrelated })).rejects.toThrow(/not a parent task/);
  });

  it('lets two sessions work children of the same parent at once, one session per child', async () => {
    const C = 'project-acme-parent-shared';
    const { parent, children } = await family(C, 3);
    const a = await nextTasks({ collection: C, parent, claim: true, session: 'sess-a' });
    const b = await nextTasks({ collection: C, parent, claim: true, session: 'sess-b' });
    expect(a.claimed?.kind).not.toBe('refused');
    expect(b.claimed?.kind).not.toBe('refused');
    const aId = a.claimed!.id;
    const bId = b.claimed!.id;
    expect(aId).not.toBe(bId);
    expect(children).toContain(aId);
    expect(children).toContain(bId);
    // Each session's queue offers only children nobody else holds.
    const again = await nextTasks({ collection: C, parent, session: 'sess-a' });
    expect(again.ready.map(t => t.id)).not.toContain(bId);
    expect(again.skipped.find(s => s.id === bId)?.reason).toMatch(/claimed by/);
    // The parent was never claimed by either session.
    expect((await getTask(parent))?.metadata.status).toBe('pending');
  });

  it('reports remaining children as a child closes, then completes the parent when the last one closes, whichever session closes it', async () => {
    const C = 'project-acme-parent-complete';
    const { parent, children } = await family(C, 3);
    await updateTask(children[0], { status: 'in_progress' }, { session: 'sess-a' });
    await updateTask(children[1], { status: 'in_progress' }, { session: 'sess-b' });

    const first = await finish(children[0], 'sess-a');
    expect(first.parentCompletions).toEqual([{ status: 'open', parentId: parent, open: [children[1], children[2]] }]);
    expect((await getTask(parent))?.metadata.status).toBe('pending');

    // A cancelled child counts as closed, but contributes no evidence.
    const cancelled = await closeTask(children[2], { resolution: 'cancelled', reason: 'not needed after all' }, { session: 'sess-a' });
    expect(cancelled.parentCompletions?.[0]).toMatchObject({ status: 'open', open: [children[1]] });

    // The other session closes the last child: the parent completes.
    const last = await finish(children[1], 'sess-b');
    expect(last.parentCompletions?.[0]).toMatchObject({ status: 'completed', parentId: parent });
    const done = await getTask(parent);
    expect(done?.metadata).toMatchObject({ status: 'complete', resolution: 'done' });
    expect(done?.metadata.evidence).toContain(`${children[0]} (done): tests pass for ${children[0]}`);
    expect(done?.metadata.evidence).toContain(`${children[1]} (done)`);
    expect(done?.metadata.evidence).toContain(`${children[2]} (cancelled): not needed after all`);
  });

  it('keeps the parent open when a done child has no recorded evidence, or no child was done', async () => {
    const C = 'project-acme-parent-evidence';
    const { parent, children } = await family(C, 1);
    await updateTask(children[0], { status: 'in_progress' }, { session: 's1' });
    const r = await completeTask(children[0], undefined, { session: 's1' });
    expect(r.parentCompletions?.[0]).toEqual({ status: 'missing-evidence', parentId: parent, children: [children[0]] });
    expect((await getTask(parent))?.metadata.status).toBe('pending');
    // Recording the evidence afterwards lets the parent complete.
    await updateTask(children[0], { evidence: 'verified later' });
    expect((await completeParentIfFinished(parent)).status).toBe('completed');

    const other = await family(C, 1);
    const closed = await closeTask(other.children[0], { resolution: 'cancelled', reason: 'dropped' });
    expect(closed.parentCompletions?.[0]).toEqual({ status: 'nothing-done', parentId: other.parent });
    expect((await getTask(other.parent))?.metadata.status).toBe('pending');
  });

  it('surfaces a parent with no children, and its acceptance for a coverage check', async () => {
    const C = 'project-acme-parent-coverage';
    const empty = await createTask('empty parent', { ...DOR, program: true, acceptance: 'ship the widget' }, C);
    const coverage = await parentCoverage(empty);
    expect(coverage).toMatchObject({ noChildren: true, acceptance: 'ship the widget' });
    expect(describeParentCoverage(coverage!)).toMatch(/has no child tasks.*ship the widget/);
    expect((await completeParentIfFinished(empty)).status).toBe('no-children');

    const { parent } = await family(C, 2);
    const full = await parentCoverage(parent);
    expect(full?.noChildren).toBe(false);
    expect(full?.children).toHaveLength(2);
    expect(describeParentCoverage(full!)).toMatch(/2 child tasks \(2 open\).*must cover all of its acceptance/);
  });

  it('claims the next child, not the parent, when work starts under a parent scope', async () => {
    const C = 'project-acme-parent-gate';
    const { parent, children } = await family(C, 2);
    const first = await claimBeforeWork({ collection: C, sessionId: 'gate-a', candidateIds: [parent] });
    expect(first).toMatchObject({ action: 'allow', claimed: true });
    const heldA = (first as { holding: string }).holding;
    expect(children).toContain(heldA);
    const second = await claimBeforeWork({ collection: C, sessionId: 'gate-b', candidateIds: [parent] });
    const heldB = (second as { holding: string }).holding;
    expect(children).toContain(heldB);
    expect(heldB).not.toBe(heldA);
    expect((await getTask(parent))?.metadata.status).toBe('pending');
  });
});
