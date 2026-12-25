import { describe, expect, it } from 'vitest';
import type { YapaTaskView } from './status-types.js';
import { buildTaskEntries, buildTaskLists, compareTasks, needsHuman, pageEntries } from './task-lists.js';

const t = (id: string, extra: Partial<YapaTaskView> = {}): YapaTaskView => ({ id, title: id, status: 'ready', priority: 'medium', createdAt: 1, ...extra });
const inputs = (
  tasks: YapaTaskView[],
  extra: { allOpenTasks?: YapaTaskView[]; openWaitIds?: string[]; waitReasons?: Record<string, string> } = {},
) => ({
  tasks,
  ...(extra.allOpenTasks ? { allOpenTasks: extra.allOpenTasks } : {}),
  ...(extra.waitReasons ? { waitReasons: new Map(Object.entries(extra.waitReasons)) } : {}),
  openWaitIds: new Set(extra.openWaitIds ?? []),
});

describe('session panel action sections', () => {
  it('splits tasks by who acts next and keeps agent-side waits in Ready for agent', () => {
    const tasks = [
      t('human-tag', { tags: ['needs-human'] }),
      t('human-gate', { specGate: { kind: 'spec-change', reason: 'r', nextActor: 'human' } }),
      t('human-intake', { status: 'intake', tags: ['needs:josh'] }),
      t('ready', { priority: 'high' }),
      t('lapsed', { status: 'in_progress' }),
      t('agent-gated'),
      t('paused-agent', { paused: true, blockedNextActor: 'agent' }),
      t('intake', { status: 'intake' }),
      t('verifying', { status: 'verifying' }),
    ];
    const sections = buildTaskEntries(inputs(tasks, {
      waitReasons: {
        'agent-gated': 'agent spec gate',
        verifying: 'claimed by another session',
      },
      openWaitIds: [],
    }));
    expect(sections.needsHuman.map(e => e.task.id).sort()).toEqual(['human-gate', 'human-intake', 'human-tag']);
    expect(sections.ready.map(e => e.task.id).sort()).toEqual(['agent-gated', 'intake', 'lapsed', 'paused-agent', 'ready', 'verifying']);
    expect(sections.ready.find(e => e.task.id === 'agent-gated')?.task.waitReason).toBe('agent spec gate');
    expect(sections.ready.find(e => e.task.id === 'verifying')?.task.waitReason).toBe('claimed by another session');
  });

  it('uses the shared human gate for pauses, tags, decisions, spec work and dependency chains', () => {
    const tasks = [
      t('paused-missing', { paused: true }),
      t('paused-human', { paused: true, blockedNextActor: 'human' }),
      t('paused-agent', { paused: true, blockedNextActor: 'agent' }),
      t('tagged', { tags: ['needs-human'] }),
      t('for-josh', { tags: ['needs:josh'] }),
      t('decision', { waitsOn: ['mem-d'] }),
      t('settled', { waitsOn: ['mem-done'] }),
      t('spec-human', { status: 'intake', specGate: { kind: 'spec-change', reason: 'r', nextActor: 'human' } }),
      t('spec-agent', { status: 'intake', specGate: { kind: 'spec-check', reason: 'r', nextActor: 'agent' } }),
      t('spec-change-agent', { specGate: { kind: 'spec-change', reason: 'r', nextActor: 'agent' } }),
      t('spec-request', { specChangeRequest: { revisionId: 'spec-rev-1', clauses: ['SCOPE-2'] } }),
      t('spec-request-published', {
        specChangeRequest: { revisionId: 'spec-rev-1', clauses: ['SCOPE-2'], publishedRevisionId: 'spec-rev-2' },
      }),
      t('blocked-direct', { dependsOn: ['hidden-human'] }),
      t('blocked-transitive', { dependsOn: ['hidden-middle'] }),
      t('blocked-target', { specGate: { kind: 'spec-change', reason: 'r', nextActor: 'agent', target: 'hidden-middle' } }),
      t('agent-dependency', { dependsOn: ['hidden-agent'] }),
    ];
    const allOpen = [
      ...tasks,
      t('hidden-human', { tags: ['needs-human'] }),
      t('hidden-middle', { dependsOn: ['hidden-human'] }),
      t('hidden-agent', { paused: true, blockedNextActor: 'agent' }),
    ];
    const byId = new Map(allOpen.map(task => [task.id, task]));
    const openWaitIds = new Set(['mem-d']);
    const isHuman = (id: string) => needsHuman(byId.get(id)!, openWaitIds, byId);
    expect(isHuman('paused-missing')).toBe(true);
    expect(isHuman('paused-human')).toBe(true);
    expect(isHuman('paused-agent')).toBe(false);
    expect(isHuman('tagged')).toBe(true);
    expect(isHuman('for-josh')).toBe(true);
    expect(isHuman('decision')).toBe(true);
    expect(isHuman('settled')).toBe(false);
    expect(isHuman('spec-human')).toBe(true);
    expect(isHuman('spec-agent')).toBe(false);
    expect(isHuman('spec-change-agent')).toBe(true);
    expect(isHuman('spec-request')).toBe(true);
    expect(isHuman('spec-request-published')).toBe(false);
    expect(isHuman('blocked-direct')).toBe(true);
    expect(isHuman('blocked-transitive')).toBe(true);
    expect(isHuman('blocked-target')).toBe(true);
    expect(isHuman('agent-dependency')).toBe(false);
    const sections = buildTaskEntries(inputs(tasks, { allOpenTasks: allOpen, openWaitIds: ['mem-d'] }));
    for (const id of ['paused-missing', 'paused-human', 'tagged', 'for-josh', 'decision', 'spec-human', 'spec-change-agent', 'spec-request', 'blocked-direct', 'blocked-transitive', 'blocked-target']) {
      expect(sections.needsHuman.map(e => e.task.id)).toContain(id);
    }
    expect(sections.needsHuman.map(e => e.task.id)).not.toContain('paused-agent');
    expect(sections.needsHuman.map(e => e.task.id)).not.toContain('spec-request-published');
    expect(sections.needsHuman.map(e => e.task.id)).not.toContain('agent-dependency');
  });

  it('lists a program parent by its next action and counts only work tasks', () => {
    const tasks = [
      t('parent', { program: true, priority: 'critical' }),
      t('c1', { parentId: 'parent', priority: 'low' }),
      t('c2', { parentId: 'parent', priority: 'high' }),
      t('human-child', { parentId: 'parent', tags: ['needs-human'] }),
      t('agent-child', { parentId: 'parent' }),
      t('human-parent', { program: true, paused: true }),
      t('hc', { parentId: 'human-parent' }),
      t('tracker', { program: true }),
    ];
    const sections = buildTaskEntries(inputs(tasks));
    expect(sections.ready.map(e => e.task.id)).toEqual(['parent', 'hc', 'tracker']);
    expect(sections.ready[0].children!.map(c => c.id)).toEqual(['c2', 'agent-child', 'c1']);
    expect(sections.needsHuman.map(e => e.task.id).sort()).toEqual(['human-child', 'human-parent']);
    // Every open task is in the entries exactly once; parents do not count as work.
    const seen = Object.values(sections).flatMap(entries => entries.flatMap(e => [e.task.id, ...(e.children ?? []).map(c => c.id)]));
    expect(seen.sort()).toEqual(tasks.map(task => task.id).sort());
    const lists = buildTaskLists(inputs(tasks), { pageSize: 100 });
    expect(lists.ready.total).toBe(3);
    expect(lists.ready.taskCount).toBe(4);
    expect(lists.needsHuman.taskCount).toBe(1);
  });

  it('keeps a parent in Needs a person alone when it is human-blocked, without grouping ready children under it', () => {
    const tasks = [
      t('parent', { program: true, paused: true }),
      t('child', { parentId: 'parent' }),
      t('other-child', { parentId: 'parent', tags: ['needs-human'] }),
    ];
    const sections = buildTaskEntries(inputs(tasks));
    expect(sections.needsHuman.map(e => [e.task.id, e.children?.map(c => c.id) ?? []]).sort()).toEqual([
      ['other-child', []], ['parent', []],
    ]);
    expect(sections.ready.map(e => e.task.id)).toEqual(['child']);
  });

  it('gives a nested program its own entry, never a child row (no duplicates)', () => {
    const tasks = [
      t('p1', { program: true }), t('c1', { parentId: 'p1' }),
      t('p2', { program: true, parentId: 'p1' }), t('c2', { parentId: 'p2' }),
    ];
    const sections = buildTaskEntries(inputs(tasks));
    expect(sections.ready.map(e => [e.task.id, (e.children ?? []).map(c => c.id)])).toEqual([['p1', ['c1']], ['p2', ['c2']]]);
    const ids = sections.ready.flatMap(e => [e.task.id, ...(e.children ?? []).map(c => c.id)]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('names agent-side waits on work rows and children, not on a program tracker', () => {
    const tasks = [
      t('human', { tags: ['needs-human'] }),
      t('waiting', { status: 'verifying' }),
      t('parent', { program: true }),
      t('child', { parentId: 'parent' }),
    ];
    const sections = buildTaskEntries(inputs(tasks, {
      waitReasons: {
        human: 'needs a person (needs-human)',
        waiting: 'claimed by another session awaiting release',
        parent: 'program parent (tracker, not work)',
        child: 'definition of ready is incomplete (value)',
      },
    }));
    const parent = sections.ready.find(e => e.task.id === 'parent')!;
    expect(parent.task.waitReason).toBeUndefined();
    expect(parent.children!.map(c => c.id)).toEqual(['child']);
    expect(parent.children![0].waitReason).toBe('definition of ready is incomplete (value)');
    expect(sections.ready.find(e => e.task.id === 'waiting')!.task.waitReason).toBe('claimed by another session awaiting release');
    expect(sections.needsHuman.find(e => e.task.id === 'human')!.task.waitReason).toBeUndefined();
  });

  it('orders by priority, then due date, then age', () => {
    const order = [t('b', { priority: 'low' }), t('a', { priority: 'high', createdAt: 5 }), t('c', { priority: 'high', createdAt: 2 }), t('d', { priority: 'high', dueDate: 9, createdAt: 9 })]
      .sort(compareTasks).map(x => x.id);
    expect(order).toEqual(['d', 'c', 'a', 'b']);
  });

  it('pages each section independently and clamps the page', () => {
    const tasks = Array.from({ length: 45 }, (_, i) => t(`t${String(i).padStart(2, '0')}`, { createdAt: i }));
    const lists = buildTaskLists(inputs(tasks), { readyPage: 3, pageSize: 20 });
    expect(lists.ready).toMatchObject({ total: 45, taskCount: 45, page: 3, pages: 3, pageSize: 20 });
    expect(lists.ready.entries.map(e => e.task.id)).toEqual(['t40', 't41', 't42', 't43', 't44']);
    expect(pageEntries(lists.ready.entries, 99, 2).page).toBe(3);
    expect(lists.needsHuman).toMatchObject({ total: 0, page: 1, pages: 1, entries: [] });
  });
});
