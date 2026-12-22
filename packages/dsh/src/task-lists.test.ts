import { describe, expect, it } from 'vitest';
import type { YapaTaskView } from './status-types.js';
import { buildTaskEntries, buildTaskLists, compareTasks, needsHuman, pageEntries } from './task-lists.js';

const t = (id: string, extra: Partial<YapaTaskView> = {}): YapaTaskView => ({ id, title: id, status: 'ready', priority: 'medium', createdAt: 1, ...extra });
const inputs = (
  tasks: YapaTaskView[],
  extra: { allOpenTasks?: YapaTaskView[]; openWaitIds?: string[]; closed?: string[] } = {},
) => ({
  tasks,
  ...(extra.allOpenTasks ? { allOpenTasks: extra.allOpenTasks } : {}),
  openTaskIds: new Set([...tasks, ...(extra.allOpenTasks ?? [])]
    .map(x => x.id)
    .filter(id => !(extra.closed ?? []).includes(id))),
  openWaitIds: new Set(extra.openWaitIds ?? []),
});

describe('session panel task lists', () => {
  it('puts paused-for-a-person, needs-human/needs:<user>, open-decision and human-gated tasks under Needs Human', () => {
    const tasks = [
      t('paused-missing-actor', { paused: true }),
      t('paused-human', { paused: true, blockedNextActor: 'human' }),
      t('paused-agent', { paused: true, blockedNextActor: 'agent' }),
      t('tagged', { tags: ['needs-human'] }),
      t('for-josh', { tags: ['needs:josh'] }),
      t('decision', { waitsOn: ['mem-d'] }),
      t('settled', { waitsOn: ['mem-done'] }),
      t('spec-human', { status: 'intake', specGate: { kind: 'spec-change', reason: 'r', nextActor: 'human' } }),
      t('spec-agent', { status: 'intake', specGate: { kind: 'spec-check', reason: 'r', nextActor: 'agent' } }),
      t('spec-request', { specChangeRequest: { revisionId: 'spec-rev-1', clauses: ['SCOPE-2'] } }),
      t('spec-request-published', {
        specChangeRequest: { revisionId: 'spec-rev-1', clauses: ['SCOPE-2'], publishedRevisionId: 'spec-rev-2' },
      }),
      t('plain'),
    ];
    const { needsHuman: human, others } = buildTaskEntries(inputs(tasks, { openWaitIds: ['mem-d'] }));
    expect(human.map(e => e.task.id).sort()).toEqual([
      'decision', 'for-josh', 'paused-human', 'paused-missing-actor', 'spec-human', 'spec-request', 'tagged',
    ]);
    expect(others.map(e => e.task.id).sort()).toEqual([
      'paused-agent', 'plain', 'settled', 'spec-agent', 'spec-request-published',
    ]);
    expect(needsHuman(t('x', { tags: ['auto'] }), new Set())).toBe(false);
  });

  it('puts a task blocked by a hidden human task, directly or transitively, under Needs Human', () => {
    const visible = [
      t('blocked-direct', { dependsOn: ['hidden-human'] }),
      t('blocked-transitive', { dependsOn: ['hidden-middle'] }),
      t('agent-dependency', { dependsOn: ['hidden-agent'] }),
      t('paused-agent-with-tag', { paused: true, blockedNextActor: 'agent', tags: ['needs-human'] }),
    ];
    const allOpen = [
      ...visible,
      t('hidden-human', { tags: ['needs-human'] }),
      t('hidden-middle', { dependsOn: ['hidden-human'] }),
      t('hidden-agent', { paused: true, blockedNextActor: 'agent' }),
    ];
    const { needsHuman: human, others } = buildTaskEntries(inputs(visible, { allOpenTasks: allOpen }));
    expect(human.map(e => e.task.id).sort()).toEqual([
      'blocked-direct', 'blocked-transitive', 'paused-agent-with-tag',
    ]);
    expect(others.map(e => e.task.id).sort()).toEqual(['agent-dependency']);
    // The direct function also accepts the full map for its dependency walk.
    expect(needsHuman(visible[0], new Set(), new Map(allOpen.map(x => [x.id, x])))).toBe(true);
  });

  it('shows a parent as one entry with its agent children while one child is claimable, ranked by the parent priority', () => {
    const tasks = [
      t('parent', { program: true, priority: 'critical', status: 'ready' }),
      t('c1', { parentId: 'parent', priority: 'low' }),
      t('c2', { parentId: 'parent', priority: 'high', dependsOn: ['c1'] }),
      t('c3', { parentId: 'parent', paused: true }),
      t('solo-high', { priority: 'high' }),
    ];
    const { needsHuman: human, others } = buildTaskEntries(inputs(tasks));
    expect(others.map(e => e.task.id)).toEqual(['parent', 'solo-high']);
    expect(others[0].children!.map(c => c.id)).toEqual(['c2', 'c1']);
    expect(human.map(e => e.task.id)).toEqual(['c3']);
  });

  it('puts a task waiting on a human-gated spec-change batch under Needs Human even when its agent gate is stale', () => {
    const tasks = [
      t('batch', { status: 'ready', specChangeRequest: { revisionId: 'spec-rev-1', clauses: ['SCOPE-2'] } }),
      t('waiting', {
        status: 'intake',
        specGate: { kind: 'spec-change', reason: 'spec change required', nextActor: 'agent', target: 'batch' },
        dependsOn: ['batch'],
      }),
      t('published-batch', {
        status: 'ready',
        specChangeRequest: { revisionId: 'spec-rev-1', clauses: ['SCOPE-2'], publishedRevisionId: 'spec-rev-2' },
      }),
      t('waiting-published', {
        status: 'intake',
        specGate: { kind: 'spec-change', reason: 'spec change required', nextActor: 'agent', target: 'published-batch' },
      }),
      t('stale', {
        status: 'intake',
        specGate: { kind: 'spec-check', reason: 'stale check', nextActor: 'agent' },
      }),
    ];
    const { needsHuman: human, others } = buildTaskEntries(inputs(tasks));
    expect(human.map(e => e.task.id).sort()).toEqual(['batch', 'waiting']);
    expect(others.map(e => e.task.id).sort()).toEqual(['published-batch', 'stale', 'waiting-published']);
  });

  it('lets children stand alone when none is claimable, and leaves out a parent with no visible or claimable child', () => {
    const tasks = [
      t('parent', { program: true }),
      t('c1', { parentId: 'parent', dependsOn: ['other'] }),
      t('other', { status: 'in_progress', claim: { kind: 'none', shared: true } }),
      t('empty', { program: true }),
      t('blocked-parent', { program: true, paused: true }),
    ];
    const { needsHuman: human, others } = buildTaskEntries(inputs(tasks));
    expect(others.map(e => e.task.id).sort()).toEqual(['c1', 'other']);
    expect(human.map(e => e.task.id)).toEqual(['blocked-parent']);
  });

  it('gives a nested program its own entry, never a child row (no duplicates)', () => {
    const tasks = [
      t('p1', { program: true }), t('c1', { parentId: 'p1' }),
      t('p2', { program: true, parentId: 'p1' }), t('c2', { parentId: 'p2' }),
    ];
    const { others } = buildTaskEntries(inputs(tasks));
    expect(others.map(e => [e.task.id, (e.children ?? []).map(c => c.id)])).toEqual([['p1', ['c1']], ['p2', ['c2']]]);
    const ids = others.flatMap(e => [e.task.id, ...(e.children ?? []).map(c => c.id)]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('lists a parent that needs a person under Needs Human even when no child is claimable', () => {
    const tasks = [t('p', { program: true, paused: true }), t('k', { parentId: 'p', status: 'intake' })];
    const { needsHuman: human, others } = buildTaskEntries(inputs(tasks));
    expect(human.map(e => e.task.id)).toEqual(['p']);
    expect(others.map(e => e.task.id)).toEqual(['k']);
  });

  it('counts a dependency as met once its task is closed', () => {
    const tasks = [t('parent', { program: true }), t('c1', { parentId: 'parent', dependsOn: ['done-1'] })];
    expect(buildTaskEntries(inputs(tasks)).others.map(e => e.task.id)).toEqual(['parent']);
  });

  it('orders by priority, then due date, then age', () => {
    const order = [t('b', { priority: 'low' }), t('a', { priority: 'high', createdAt: 5 }), t('c', { priority: 'high', createdAt: 2 }), t('d', { priority: 'high', dueDate: 9, createdAt: 9 })]
      .sort(compareTasks).map(x => x.id);
    expect(order).toEqual(['d', 'c', 'a', 'b']);
  });

  it('pages each list without a cap and clamps the page', () => {
    const tasks = Array.from({ length: 45 }, (_, i) => t(`t${String(i).padStart(2, '0')}`, { createdAt: i }));
    const lists = buildTaskLists(inputs(tasks), { othersPage: 3, pageSize: 20 });
    expect(lists.others).toMatchObject({ total: 45, taskCount: 45, page: 3, pages: 3, pageSize: 20 });
    expect(lists.others.entries.map(e => e.task.id)).toEqual(['t40', 't41', 't42', 't43', 't44']);
    expect(pageEntries(lists.others.entries, 99, 2).page).toBe(3);
    expect(lists.needsHuman).toMatchObject({ total: 0, page: 1, pages: 1, entries: [] });
  });
});
