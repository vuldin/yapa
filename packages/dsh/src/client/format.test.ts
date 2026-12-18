import { describe, it, expect } from 'vitest';
import type { YapaFlowSummary, YapaTaskClaim, YapaTaskView } from '../status-types.js';
import {
  claimView,
  collectionView,
  formatAgo,
  formatDate,
  formatFlowDuration,
  formatSince,
  flowProjectView,
  flowRows,
  flowStaleLine,
  FLOW_STALE_MS,
  nestTasksByParent,
  openGroupMore,
  priorityGlyph,
  showSyncRow,
  syncView,
  taskMeta,
  taskIdColumnChars,
  taskParentReference,
  taskUiEnabled,
  visibleOpenGroups,
  visibleOpenStates,
  versionView,
} from './format.js';
import { en, zh } from './locales.js';

const t = (key: string, params?: Record<string, string | number>): string => {
  let value = (en as Record<string, string>)[key] ?? key;
  for (const [name, replacement] of Object.entries(params ?? {})) {
    value = value.replaceAll(`{${name}}`, String(replacement));
  }
  return value;
};

const zhT = (key: string, params?: Record<string, string | number>): string => {
  let value = (zh as Record<string, string>)[key] ?? key;
  for (const [name, replacement] of Object.entries(params ?? {})) {
    value = value.replaceAll(`{${name}}`, String(replacement));
  }
  return value;
};

const now = 2_000_000_000_000;
const claim = (over: Partial<YapaTaskClaim>): YapaTaskClaim => ({ kind: 'mine', shared: true, ...over });
const task = (over: Partial<YapaTaskView>): YapaTaskView => ({
  id: 'user-7', title: 'A task', status: 'pending', priority: 'medium', ...over,
});

describe('relative and absolute time', () => {
  it('formats compact ago strings', () => {
    expect(formatAgo(now, now, t)).toBe('just now');
    expect(formatAgo(now - 120_000, now, t)).toBe('2m ago');
    expect(formatAgo(now - 2 * 3_600_000, now, t)).toBe('2h ago');
    expect(formatAgo(now - 3 * 86_400_000, now, t)).toBe('3d ago');
  });

  it('formats a clock and date in another locale', () => {
    expect(formatSince(now - 60_000, now, 'en')).toMatch(/\d/);
    expect(formatDate(now + 86_400_000, now, 'zh')).toBeTruthy();
  });

  it('falls back to English for an invalid locale and catches a bad date format', () => {
    expect(formatSince(now - 60_000, now, 'not a locale')).toBe(formatSince(now - 60_000, now, 'en'));
    expect(formatDate(now - 400 * 86_400_000, now, 'not a locale'))
      .toBe(formatDate(now - 400 * 86_400_000, now, 'en'));
    // An out-of-range finite timestamp makes Intl formatting throw; the catch
    // returns the platform's own rendering instead of failing the panel.
    expect(formatSince(8_700_000_000_000_000, now, 'en')).toBe('Invalid Date');
  });
});

describe('flow panel formatting', () => {
  const flow: YapaFlowSummary = {
    windowDays: 7,
    generatedAt: now,
    wip: {
      total: 2,
      inProgress: 1,
      verifying: 1,
      age: { p50: 3600, p85: 7200, count: 2 },
    },
    blocked: { total: 1, age: { p50: 600, p85: 900, count: 1 } },
    throughput: { total: 3 },
    lead: { p50: 180, p85: 240, count: 3 },
    cycle: { p50: 300, p85: 360, count: 3 },
    rework: { done: 3, reopened: 1, duplicate: 0, superseded: 0, rate: 0.25 },
  };

  it('formats compact durations', () => {
    expect(formatFlowDuration(59)).toBe('59s');
    expect(formatFlowDuration(60)).toBe('1m');
    expect(formatFlowDuration(3600)).toBe('1.0h');
    expect(formatFlowDuration(90000)).toBe('1.0d');
    expect(formatFlowDuration(null)).toBe('');
  });

  it('renders the five-metric panel and cross-project row', () => {
    const rows = flowRows(flow, t);
    expect(rows.map(row => row.key)).toEqual(['wip', 'blocked', 'throughput', 'lead', 'cycle', 'rework']);
    expect(rows.find(row => row.key === 'wip')).toMatchObject({
      value: '2 (1 in progress · 1 verifying)',
      detail: 'age p50 1.0h · p85 2.0h (n=2)',
    });
    expect(rows.find(row => row.key === 'rework')?.value).toContain('25%');
    expect(flowProjectView(flow, t)).toEqual({
      value: 'WIP 2 · blocked 1 · 3 done in 7d',
      detail: 'age p50 1.0h · p85 2.0h (n=2) · lead p50 3m · p85 4m (n=3) · cycle p50 5m · p85 6m (n=3) · rework 25%',
    });
  });

  it('shows no data for an empty flow report', () => {
    const empty: YapaFlowSummary = {
      windowDays: 7,
      generatedAt: now,
      wip: { total: 0, inProgress: 0, verifying: 0, age: { p50: null, p85: null, count: 0 } },
      blocked: { total: 0, age: { p50: null, p85: null, count: 0 } },
      throughput: { total: 0 },
      lead: { p50: null, p85: null, count: 0 },
      cycle: { p50: null, p85: null, count: 0 },
      rework: { done: 0, reopened: 0, duplicate: 0, superseded: 0, rate: null },
    };
    const rows = flowRows(empty, t);
    expect(rows.find(row => row.key === 'wip')?.detail).toBe('age no data');
    expect(rows.find(row => row.key === 'blocked')?.detail).toBe('age no data');
    expect(rows.find(row => row.key === 'lead')?.value).toBe('no data');
    expect(rows.find(row => row.key === 'cycle')?.value).toBe('no data');
    expect(rows.find(row => row.key === 'rework')?.value).toContain('no data');
  });

  it('marks only stale flow or portfolio data', () => {
    expect(flowStaleLine(now, now, 'en', t)).toBeUndefined();
    expect(flowStaleLine(now - FLOW_STALE_MS, now, 'en', t)).toBeUndefined();
    expect(flowStaleLine(now - FLOW_STALE_MS - 1, now, 'en', t)).toMatch(/^Flow data not refreshed since /);
    expect(flowStaleLine(now - FLOW_STALE_MS - 1, now, 'zh', zhT)).toMatch(/^流程数据自 .+ 起未刷新$/);
  });
});

describe('task UI visibility', () => {
  it('hides task and flow UI only when tasksEnabled is false', () => {
    expect(taskUiEnabled({ tasksEnabled: true })).toBe(true);
    expect(taskUiEnabled({ tasksEnabled: false })).toBe(false);
  });
});

describe('task parent nesting', () => {
  it('nests children under a parent that is present, preserving order', () => {
    const parent = task({ id: 'parent', title: 'Parent' });
    const childOne = task({ id: 'child-1', title: 'Child one', parentId: 'parent' });
    const other = task({ id: 'other', title: 'Other' });
    const childTwo = task({ id: 'child-2', title: 'Child two', parentId: 'parent' });

    const roots = nestTasksByParent([childOne, other, parent, childTwo]);
    expect(roots.map(row => row.task.id)).toEqual(['other', 'parent']);
    expect(roots[1].children.map(row => row.task.id)).toEqual(['child-1', 'child-2']);
  });

  it('keeps a child whose parent is outside the list as a root and labels it', () => {
    const child = task({ id: 'child', parentId: 'parent' });
    const roots = nestTasksByParent([child]);
    expect(roots).toHaveLength(1);
    expect(roots[0].children).toEqual([]);

    const all = new Map([['parent', task({ id: 'parent', title: 'Parent across groups' })]]);
    expect(taskParentReference(child, all)).toBe('Parent across groups (parent)');
    expect(taskParentReference(task({ id: 'no-parent' }), all)).toBeUndefined();
  });

  it('falls back to linked parent context and then the parent id', () => {
    const linked = task({
      id: 'child',
      parentId: 'parent',
      linkedTasks: [{ id: 'parent', title: 'Linked parent', status: 'pending', relation: 'blocks' }],
    });
    expect(taskParentReference(linked, new Map())).toBe('Linked parent (parent)');
    expect(taskParentReference(task({ id: 'child', parentId: 'parent' }), new Map())).toBe('parent');
  });

  it('does not lose tasks in a malformed parent cycle', () => {
    const a = task({ id: 'a', parentId: 'b' });
    const b = task({ id: 'b', parentId: 'a' });
    const roots = nestTasksByParent([a, b]);
    const ids = roots.flatMap(root => [
      root.task.id,
      ...root.children.flatMap(child => [child.task.id, ...child.children.map(grandchild => grandchild.task.id)]),
    ]).sort();
    expect(ids).toEqual(['a', 'b']);
  });
});

describe('sync state', () => {
  it('shows a healthy sync, the last wall time and the to-push count', () => {
    expect(syncView({
      state: 'ok', configured: true, at: now - 120_000, lastOkAt: now - 120_000, unpushed: 3,
    }, now, 'en', t)).toEqual({ tone: 'success', text: 'Synced 2m ago · 3 to push' });
  });

  it('names every named remote before the state (vuldin-859)', () => {
    expect(syncView({
      state: 'ok', configured: true, at: now, lastOkAt: now, remotes: [{ name: 'home', state: 'ok' }],
    }, now, 'en', t).text).toBe('home · Synced just now');
    expect(syncView({
      state: 'error', configured: true, at: now, message: 'Sync is off', remotes: [{ name: 'home', state: 'error' }, { name: 'work', state: 'error' }],
    }, now, 'en', t)).toMatchObject({ tone: 'warn', text: 'home, work · Sync error', detail: 'Sync is off' });
  });

  it('renders a legacy signed-out record as the sync error state', () => {
    expect(syncView({
      state: 'signed_out', configured: true, at: now, message: 'token expired',
    }, now, 'en', t)).toEqual({ tone: 'warn', text: 'Sync error' });

    const since = formatSince(now - 60_000, now, 'en');
    expect(syncView({
      state: 'signed_out', configured: true, at: now, since: now - 60_000, unpushed: 2, message: 'token expired',
    }, now, 'en', t)).toEqual({ tone: 'warn', text: `Sync error since ${since} · 2 to push` });
  });

  it('shows local-only and unknown states without inventing a time', () => {
    expect(syncView({ state: 'disabled', configured: false }, now, 'en', t)).toEqual({
      tone: 'idle', text: 'Local only',
    });
    expect(syncView({ state: 'unknown', configured: true }, now, 'en', t)).toEqual({
      tone: 'idle', text: 'Status unknown',
    });
    expect(syncView({ state: 'unknown', configured: true, at: now - 300_000 }, now, 'en', t).text)
      .toBe('Status unknown (last checked 5m ago)');
  });
});

describe('claims and task metadata', () => {
  it('names this session, another session of the same user, and a teammate', () => {
    expect(claimView(claim({ kind: 'mine', mine: true }), now, 'en', t)).toBe('you (this session)');
    expect(claimView(claim({ kind: 'other', mine: false, sameUser: true, session: '12345678-abcd' }), now, 'en', t))
      .toBe('you (another session, 12345678)');
    expect(claimView(claim({ kind: 'other', mine: false, sameUser: false, user: 'alex', session: '87654321-abcd' }), now, 'en', t))
      .toBe('alex (session 87654321)');
  });

  it('marks offline claims, unclaimed in-progress work and unknown claim state', () => {
    expect(claimView(claim({ kind: 'unshared', shared: false, mine: true }), now, 'en', t))
      .toBe('you (this session) · claim not shared yet');
    expect(claimView(claim({ kind: 'none' }), now, 'en', t)).toBe('no live claim');
    expect(claimView(claim({ kind: 'unknown' }), now, 'en', t)).toBe('claim status unavailable');
    expect(claimView(undefined, now, 'en', t)).toBe('');
  });

  it('omits the holder when the claimed group already says whose claims they are', () => {
    expect(claimView(claim({ mine: true }), now, 'en', t, false)).toBe('');
    expect(claimView(claim({ mine: true, since: now - 60_000 }), now, 'en', t, false))
      .toMatch(/^since /);
    expect(claimView(claim({ kind: 'unshared', shared: false, mine: true, since: now - 60_000 }), now, 'en', t, false))
      .toMatch(/^claim not shared yet · since /);
  });

  it('builds a claimed task line and an open in-progress line', () => {
    const claimed = task({
      priority: 'high', dueDate: now + 86_400_000,
      claim: claim({ mine: true }),
    });
    expect(taskMeta(claimed, 'claimed', now, 'en', t)).toMatch(/^high · due .+ · user-7$/);
    const claimedSince = task({
      priority: 'high',
      claim: claim({ mine: true, since: now - 60_000 }),
    });
    const claimedSinceLine = taskMeta(claimedSince, 'claimed', now, 'en', t);
    expect(claimedSinceLine).toMatch(/^since .+ · high · user-7$/);
    expect(claimedSinceLine).not.toContain('you (this session)');
    const open = task({
      status: 'in_progress', priority: 'low', dueDate: now - 86_400_000,
      claim: claim({ kind: 'none' }),
    });
    expect(taskMeta(open, 'open', now, 'en', t)).toMatch(/^in progress · no live claim · low · overdue .+ · user-7$/);
    expect(taskMeta(claimed, 'claimed', now, 'en', t, {
      includePriority: false,
      includeId: false,
    })).toMatch(/^due /);
    const verifying = task({
      status: 'verifying',
      priority: 'high',
      claim: claim({ mine: true, since: now - 60_000 }),
    });
    expect(taskMeta(verifying, 'claimed', now, 'en', t, {
      includePriority: false,
      includeId: false,
    })).toMatch(/^verifying · since /);
    expect(taskMeta(task({ status: 'pending' }), 'claimed', now, 'en', t, {
      includePriority: false,
      includeId: false,
      includePendingStatus: true,
    })).toBe('pending');
  });
});

describe('priority glyphs', () => {
  it('uses one fixed-width glyph per priority and leaves an empty priority blank', () => {
    expect(priorityGlyph('critical')).toBe('⇑');
    expect(priorityGlyph('high')).toBe('↑');
    expect(priorityGlyph('medium')).toBe('–');
    expect(priorityGlyph('low')).toBe('↓');
    expect(priorityGlyph(undefined)).toBe('');
    expect(priorityGlyph('unknown')).toBe('·');
  });

  it('sizes the shared task-id column for the longest visible id', () => {
    expect(taskIdColumnChars([
      { id: 'vuldin-2' },
      { id: 'vuldin-291' },
      { id: 'other-user-12345' },
    ])).toBe('other-user-12345'.length);
    expect(taskIdColumnChars([])).toBe(1);
  });
});

describe('other panel rows', () => {
  it('formats collection and version', () => {
    expect(collectionView({ collection: 'project-acme', localOnly: true, ambiguous: true }, t))
      .toBe('project-acme (local only) (ambiguous)');
    expect(collectionView(undefined, t)).toBe('none');
    expect(versionView({ version: '1.2.3', latest: '1.4.0' }, t)).toBe('v1.2.3 (v1.4.0 available)');
    expect(versionView({ version: '1.2.3' }, t)).toBe('v1.2.3');
    expect(versionView({ version: '1.2.3', latest: '' }, t)).toBe('v1.2.3');
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
  });

  it('keeps placeholder names aligned between locales for settings keys', () => {
    const placeholders = (value: string): string[] =>
      [...value.matchAll(/\{([^}]+)\}/g)].map(match => match[1]).sort();
    for (const key of Object.keys(en).filter(name => name.startsWith('settings.'))) {
      expect(placeholders(en[key]), key).toEqual(placeholders(zh[key]));
    }
  });

  it('shows the Sync row only when sync is configured', () => {
    expect(showSyncRow({ configured: true })).toBe(true);
    expect(showSyncRow({ configured: false })).toBe(false);
  });
});

describe('open-task groups', () => {
  const group = (total: number) => ({ total, tasks: [] });

  it('shows subgroup headings only when both groups have tasks', () => {
    const onlyOther = visibleOpenGroups({
      total: 5, tasks: [], openedBySession: group(0), other: group(5),
    });
    expect(onlyOther).toMatchObject({ headings: false, groups: [{ key: 'other' }] });
    expect(onlyOther?.groups).toHaveLength(1);

    const both = visibleOpenGroups({
      total: 7, tasks: [], openedBySession: group(2), other: group(5),
    });
    expect(both).toMatchObject({ headings: true });
    expect(both?.groups.map(item => item.key)).toEqual(['opened', 'other']);

    const onlyOpened = visibleOpenGroups({
      total: 3, tasks: [], openedBySession: group(3), other: group(0),
    });
    expect(onlyOpened).toMatchObject({ headings: false, groups: [{ key: 'opened' }] });

    const partial = visibleOpenGroups({ total: 4, tasks: [], other: group(4) });
    expect(partial).toMatchObject({ headings: false, groups: [{ key: 'other' }] });
  });

  it('returns undefined for an older Host without the grouped shape', () => {
    expect(visibleOpenGroups({ total: 2, tasks: [] })).toBeUndefined();
  });

  it('renders both subgroup headings and their per-group more lines when both sides exist', () => {
    const groups = visibleOpenGroups({
      total: 9,
      tasks: [],
      openedBySession: { total: 5, tasks: [task({ id: 'opened-1' })] },
      other: { total: 4, tasks: [task({ id: 'other-1' }), task({ id: 'other-2' })] },
    });
    expect(groups).toMatchObject({ headings: true });
    expect(groups?.groups.map(group => ({
      key: group.key, heading: group.heading, moreKey: group.moreKey,
    }))).toEqual([
      { key: 'opened', heading: 'tasks.openedBySessionCount', moreKey: 'tasks.moreOpened' },
      { key: 'other', heading: 'tasks.otherOpenCount', moreKey: 'tasks.moreOtherOpen' },
    ]);
    expect(groups?.groups.map(group => openGroupMore(group.group))).toEqual([4, 2]);
    expect(en['tasks.moreOpened']).toContain('{count}');
    expect(en['tasks.moreOtherOpen']).toContain('{count}');
  });

  it('suppresses headings for an openedBySession-only group with truncated rows', () => {
    const groups = visibleOpenGroups({
      total: 5,
      tasks: [],
      openedBySession: {
        total: 5,
        tasks: [task({ id: 'opened-1' }), task({ id: 'opened-2' })],
      },
      other: { total: 0, tasks: [] },
    });
    expect(groups).toMatchObject({ headings: false });
    expect(groups?.groups.map(group => ({ key: group.key, moreKey: group.moreKey }))).toEqual([
      { key: 'opened', moreKey: 'tasks.moreOpened' },
    ]);
    expect(groups ? openGroupMore(groups.groups[0].group) : -1).toBe(3);
  });

  it('counts the rows hidden below each group cap', () => {
    const rows = [
      { id: 'a', title: 'A', status: 'pending' },
      { id: 'b', title: 'B', status: 'pending' },
    ];
    expect(openGroupMore({ total: 5, tasks: rows })).toBe(3);
    expect(openGroupMore({ total: 2, tasks: rows })).toBe(0);
  });
});

describe('open-task state sections', () => {
  it('returns lifecycle sections from byState and keeps opener headings only when both sides exist', () => {
    const open: any = {
      total: 3,
      tasks: [],
      openedBySession: { total: 1, tasks: [] },
      other: { total: 2, tasks: [] },
      byState: [
        {
          state: 'proposed', total: 1,
          openedBySession: { total: 1, tasks: [] },
          other: { total: 0, tasks: [] },
        },
        {
          state: 'pending', total: 2,
          openedBySession: { total: 1, tasks: [] },
          other: { total: 1, tasks: [] },
        },
        {
          state: 'blocked', total: 0,
          openedBySession: { total: 0, tasks: [] },
          other: { total: 0, tasks: [] },
        },
      ],
    };
    const view = visibleOpenStates(open);
    expect(view?.states.map(state => state.key)).toEqual(['proposed', 'pending']);
    expect(view?.states[0]).toMatchObject({
      headingKey: 'tasks.state.proposed',
      total: 1,
      headings: false,
    });
    expect(view?.states[1]).toMatchObject({
      headingKey: 'tasks.state.ready',
      total: 2,
      headings: true,
    });
    expect(visibleOpenStates({} as any)).toBeUndefined();
  });

  it('tolerates an older byState payload without opener group fields', () => {
    const view = visibleOpenStates({
      total: 2, tasks: [],
      byState: [{ state: 'pending', total: 2 }] as any,
    });
    expect(view?.states).toEqual([{
      key: 'pending',
      headingKey: 'tasks.state.ready',
      total: 2,
      openedBySession: { total: 0, tasks: [] },
      other: { total: 0, tasks: [] },
      headings: false,
    }]);
  });

  it('keeps state totals while suppressing headings for a truncated openedBySession-only state group', () => {
    const view = visibleOpenStates({
      total: 4, tasks: [],
      byState: [{
        state: 'pending', total: 4,
        openedBySession: {
          total: 4,
          tasks: [task({ id: 'opened-1' }), task({ id: 'opened-2' })],
        },
        other: { total: 0, tasks: [] },
      }],
    });
    expect(view?.states[0]).toMatchObject({
      key: 'pending',
      total: 4,
      headings: false,
      openedBySession: { total: 4, tasks: [{ id: 'opened-1' }, { id: 'opened-2' }] },
      other: { total: 0, tasks: [] },
    });
    expect(view ? openGroupMore(view.states[0].openedBySession) : -1).toBe(2);
  });
});
