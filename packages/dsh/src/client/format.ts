/** Pure display formatting for the YAPA Session panel section. */
import type {
  YapaFlowPercentiles,
  YapaFlowSummary,
  YapaOpenTasks,
  YapaStatusSnapshot,
  YapaTaskClaim,
  YapaTaskGroup,
  YapaTaskView,
} from '../status-types.js';

export type Translate = (key: string, params?: Record<string, string | number>) => string;
export type Tone = 'success' | 'warn' | 'error' | 'idle';

const PRIORITY_GLYPHS: Record<string, string> = {
  critical: '⇑',
  high: '↑',
  medium: '–',
  low: '↓',
};

/** Compact duration for a flow metric; the report measures these in seconds. */
export function formatFlowDuration(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds)) return '';
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3_600) return `${Math.round(s / 60)}m`;
  if (s < 86_400) return `${(s / 3_600).toFixed(1)}h`;
  return `${(s / 86_400).toFixed(1)}d`;
}

function flowPercentiles(p: YapaFlowPercentiles, t: Translate): string {
  if (!p.count || p.p50 === null || p.p85 === null) return t('flow.noData');
  return t('flow.percentiles', {
    p50: formatFlowDuration(p.p50),
    p85: formatFlowDuration(p.p85),
    count: p.count,
  });
}

export interface FlowRowView {
  key: 'wip' | 'blocked' | 'throughput' | 'lead' | 'cycle' | 'rework';
  label: string;
  value: string;
  detail?: string;
}

/** The per-project flow rows shown in the Session panel. */
export function flowRows(flow: YapaFlowSummary, t: Translate): FlowRowView[] {
  const rate = flow.rework.rate === null
    ? t('flow.noData')
    : `${Math.round(flow.rework.rate * 100)}%`;
  return [
    {
      key: 'wip',
      label: t('flow.wip'),
      value: t('flow.wipValue', {
        total: flow.wip.total,
        inProgress: flow.wip.inProgress,
        verifying: flow.wip.verifying,
      }),
      detail: t('flow.age', { value: flowPercentiles(flow.wip.age, t) }),
    },
    {
      key: 'blocked',
      label: t('flow.blocked'),
      value: t('flow.blockedValue', { total: flow.blocked.total }),
      detail: t('flow.age', { value: flowPercentiles(flow.blocked.age, t) }),
    },
    {
      key: 'throughput',
      label: t('flow.throughput'),
      value: t('flow.throughputValue', { count: flow.throughput.total, days: flow.windowDays }),
    },
    { key: 'lead', label: t('flow.lead'), value: flowPercentiles(flow.lead, t) },
    { key: 'cycle', label: t('flow.cycle'), value: flowPercentiles(flow.cycle, t) },
    {
      key: 'rework',
      label: t('flow.rework'),
      value: t('flow.reworkValue', {
        rate,
        done: flow.rework.done,
        reopened: flow.rework.reopened,
        duplicate: flow.rework.duplicate,
        superseded: flow.rework.superseded,
      }),
    },
  ];
}

/** One compact cross-project row. */
export function flowProjectView(flow: YapaFlowSummary, t: Translate): { value: string; detail: string } {
  const age = flowPercentiles(flow.wip.age, t);
  const lead = flowPercentiles(flow.lead, t);
  const cycle = flowPercentiles(flow.cycle, t);
  const rate = flow.rework.rate === null
    ? t('flow.noData')
    : `${Math.round(flow.rework.rate * 100)}%`;
  return {
    value: t('flow.projectValue', {
      wip: flow.wip.total,
      blocked: flow.blocked.total,
      done: flow.throughput.total,
      days: flow.windowDays,
    }),
    detail: t('flow.projectDetail', { age, lead, cycle, rework: rate }),
  };
}

/** A flow report older than this is called stale in the panel. */
export const FLOW_STALE_MS = 5 * 60_000;

/** Localized staleness line for flow or portfolio data, or undefined while fresh. */
export function flowStaleLine(
  generatedAt: number,
  now: number,
  locale: string,
  t: Translate,
): string | undefined {
  if (!Number.isFinite(generatedAt) || now - generatedAt <= FLOW_STALE_MS) return undefined;
  return t('flow.staleAt', { time: formatSince(generatedAt, now, locale) });
}

/** Single fixed-width glyph for a task priority; empty when none is recorded. */
export function priorityGlyph(priority: string | undefined): string {
  return priority ? PRIORITY_GLYPHS[priority] ?? '·' : '';
}

/** Width in monospace characters for the ID column shared by a task list. */
export function taskIdColumnChars(tasks: readonly Pick<YapaTaskView, 'id'>[]): number {
  return Math.max(1, ...tasks.map(task => task.id.length));
}

export interface TaskTreeRow {
  task: YapaTaskView;
  children: TaskTreeRow[];
}

/**
 * Nest children under their direct parent within this list, preserving order.
 * A child whose parent is outside the list stays a root; the panel can still
 * show that parent as a reference.
 */
export function nestTasksByParent(tasks: readonly YapaTaskView[]): TaskTreeRow[] {
  const nodes = new Map(tasks.map(task => [task.id, { task, children: [] } as TaskTreeRow]));
  const roots: TaskTreeRow[] = [];
  for (const task of tasks) {
    const node = nodes.get(task.id)!;
    const parent = task.parentId && task.parentId !== task.id ? nodes.get(task.parentId) : undefined;
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  const reached = new Set<string>();
  const visit = (node: TaskTreeRow): void => {
    if (reached.has(node.task.id)) return;
    reached.add(node.task.id);
    for (const child of node.children) visit(child);
  };
  for (const root of roots) visit(root);
  // Break a malformed parent cycle instead of losing its tasks.
  for (const task of tasks) {
    if (reached.has(task.id)) continue;
    const node = nodes.get(task.id)!;
    const parent = task.parentId ? nodes.get(task.parentId) : undefined;
    if (parent) parent.children = parent.children.filter(child => child !== node);
    roots.push(node);
    visit(node);
  }
  return roots;
}

/** A readable label for the parent of a child that is rendered outside its parent's group. */
export function taskParentReference(
  task: YapaTaskView,
  allTasks: ReadonlyMap<string, YapaTaskView>,
): string | undefined {
  if (!task.parentId) return undefined;
  const parent = allTasks.get(task.parentId);
  const linked = task.linkedTasks?.find(link => link.id === task.parentId);
  const title = parent?.title ?? linked?.title;
  return title ? `${title} (${task.parentId})` : task.parentId;
}

function label(t: Translate, key: string, fallback: string): string {
  const value = t(key);
  return value === key ? fallback : value;
}

/** "just now", "2m ago", "3h ago", "2d ago". */
export function formatAgo(then: number, now: number, t: Translate): string {
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 60) return t('ago.justNow');
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return t('ago.minutes', { n: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 48) return t('ago.hours', { n: hours });
  return t('ago.days', { n: Math.round(hours / 24) });
}

function dateFormat(locale: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  try {
    return new Intl.DateTimeFormat(locale || undefined, options);
  } catch {
    return new Intl.DateTimeFormat('en', options);
  }
}

/** "09:12" today, "Oct 30 09:12" before that. */
export function formatSince(then: number, now: number, locale: string): string {
  if (!Number.isFinite(then)) return '';
  const sameDay = new Date(then).toDateString() === new Date(now).toDateString();
  const fmt = dateFormat(locale, sameDay
    ? { hour: '2-digit', minute: '2-digit' }
    : { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  try {
    return fmt.format(new Date(then));
  } catch {
    return new Date(then).toLocaleString();
  }
}

/** "Dec 15", with the year when it is not the current one. */
export function formatDate(then: number, now: number, locale: string): string {
  if (!Number.isFinite(then)) return '';
  const sameYear = new Date(then).getFullYear() === new Date(now).getFullYear();
  const fmt = dateFormat(locale, sameYear
    ? { month: 'short', day: 'numeric' }
    : { year: 'numeric', month: 'short', day: 'numeric' });
  try {
    return fmt.format(new Date(then));
  } catch {
    return new Date(then).toLocaleDateString();
  }
}

export interface SyncView {
  tone: Tone;
  text: string;
  detail?: string;
}

/** The sync state, with the same stale-ok rule as the Claude Code status line. */
export function syncView(
  sync: YapaStatusSnapshot['sync'],
  now: number,
  locale: string,
  t: Translate,
): SyncView {
  const view = syncStateView(sync, now, locale, t);
  // Named remotes (multi-remote design, vuldin-845): every one is listed by name.
  const names = Array.isArray(sync.remotes) ? sync.remotes.map(r => r.name).filter(Boolean) : [];
  return names.length ? { ...view, text: `${names.join(', ')} · ${view.text}` } : view;
}

function syncStateView(
  sync: YapaStatusSnapshot['sync'],
  now: number,
  locale: string,
  t: Translate,
): SyncView {
  const push = sync.unpushed ? t('sync.toPush', { count: sync.unpushed }) : undefined;
  const withPush = (text: string) => push ? `${text} · ${push}` : text;
  const since = sync.since ? formatSince(sync.since, now, locale) : '';

  switch (sync.state) {
    case 'ok':
      return {
        tone: 'success',
        text: withPush(t('sync.ok', { ago: formatAgo(sync.lastOkAt ?? sync.at ?? now, now, t) })),
      };
    case 'unreachable':
      return {
        tone: 'warn',
        text: withPush(since ? t('sync.offlineSince', { since }) : t('sync.offline')),
      };
    case 'signed_out':
    case 'error':
      return {
        tone: 'warn',
        text: withPush(since ? t('sync.errorSince', { since }) : t('sync.error')),
        ...(sync.state === 'error' && sync.message ? { detail: sync.message } : {}),
      };
    case 'disabled':
      return { tone: 'idle', text: t('sync.disabled') };
    default:
      return {
        tone: 'idle',
        text: sync.at
          ? t('sync.unknownLast', { ago: formatAgo(sync.at, now, t) })
          : t('sync.unknown'),
      };
  }
}

/** The panel shows a Sync row only when a sync remote is configured. */
export function showSyncRow(sync: Pick<YapaStatusSnapshot['sync'], 'configured'>): boolean {
  return sync.configured;
}

export function collectionView(scope: YapaStatusSnapshot['scope'], t: Translate): string {
  if (!scope) return t('scope.none');
  return [
    scope.collection,
    scope.localOnly ? t('scope.localOnly') : '',
    scope.ambiguous ? t('scope.ambiguous') : '',
  ].filter(Boolean).join(' ');
}

/** Task and flow UI in the Session panel follows the Host's tasksEnabled flag (default true for older Hosts). */
export function taskUiEnabled(snapshot: Pick<YapaStatusSnapshot, 'tasksEnabled'>): boolean {
  return snapshot.tasksEnabled !== false;
}

export function versionView(snapshot: Pick<YapaStatusSnapshot, 'version' | 'latest'>, t: Translate): string {
  const current = `v${snapshot.version}`;
  return snapshot.latest
    ? `${current} (${t('version.updateAvailable', { latest: snapshot.latest })})`
    : current;
}

/**
 * "you (this session) since 09:12", "alex (session 1234abcd)", or a claim
 * caveat. `showHolder` false is for the panel's claimed group, where every
 * row is already this session; there only the time/state matters.
 */
export function claimView(
  claim: YapaTaskClaim | undefined,
  now: number,
  locale: string,
  t: Translate,
  showHolder = true,
): string {
  if (!claim) return '';
  if (claim.kind === 'none') return t('tasks.claim.none');
  if (claim.kind === 'unknown') return t('tasks.claim.unknown');

  const session = (claim.session ?? '').slice(0, 8) || '?';
  const who = claim.mine
    ? t('tasks.claim.youThis')
    : claim.sameUser
      ? t('tasks.claim.youOther', { session })
      : t('tasks.claim.other', { user: claim.user ?? '?', session });
  const unshared = claim.kind === 'unshared' ? t('tasks.claim.unshared') : '';
  const base = [showHolder ? who : '', unshared].filter(Boolean).join(' · ');
  const since = claim.since
    ? t('tasks.claim.since', { time: formatSince(claim.since, now, locale) })
    : '';
  return [base, since].filter(Boolean).join(' · ');
}

export function taskMeta(
  task: YapaTaskView,
  group: 'claimed' | 'open',
  now: number,
  locale: string,
  t: Translate,
  options: { includePriority?: boolean; includeId?: boolean; includePendingStatus?: boolean } = {},
): string {
  const parts: string[] = [];
  if (task.status && (task.status !== 'pending' || options.includePendingStatus)) {
    parts.push(label(t, `taskStatus.${task.status}`, task.status));
  }
  // The claim is the part a glance most needs; keep it ahead of the id and
  // the date, which can consume a narrow line.
  if (task.claim) parts.push(claimView(task.claim, now, locale, t, group !== 'claimed'));
  if (options.includePriority !== false && task.priority) {
    parts.push(label(t, `priority.${task.priority}`, task.priority));
  }
  if (task.dueDate !== undefined) {
    const due = formatDate(task.dueDate, now, locale);
    parts.push(task.dueDate < now
      ? t('tasks.overdue', { date: due })
      : t('tasks.due', { date: due }));
  }
  if (options.includeId !== false) parts.push(task.id);
  return parts.filter(Boolean).join(' · ');
}

export interface OpenTaskGroupView {
  key: 'opened' | 'other';
  heading: string;
  moreKey: string;
  group: YapaTaskGroup;
}

const OPEN_STATE_HEADINGS: Record<string, string> = {
  proposed: 'tasks.state.proposed',
  pending: 'tasks.state.ready',
  in_progress: 'tasks.state.inProgress',
  blocked: 'tasks.state.blocked',
  verifying: 'tasks.state.verifying',
};

export interface OpenTaskStateView {
  key: string;
  headingKey?: string;
  total: number;
  openedBySession: YapaTaskGroup;
  other: YapaTaskGroup;
  headings: boolean;
}

/**
 * Lifecycle sections for the unclaimed tasks. Returns undefined for an older
 * Host that does not provide the by-state breakdown so the caller can keep the
 * flat/opener-only grouping.
 */
export function visibleOpenStates(
  open: Partial<YapaOpenTasks> | undefined,
): { states: OpenTaskStateView[] } | undefined {
  if (!open?.byState?.length) return undefined;
  return {
    states: open.byState
      .filter(group => group.total > 0)
      .map(group => ({
        key: group.state,
        ...(OPEN_STATE_HEADINGS[group.state] ? { headingKey: OPEN_STATE_HEADINGS[group.state] } : {}),
        total: group.total,
        openedBySession: group.openedBySession ?? { total: 0, tasks: [] },
        other: group.other ?? { total: 0, tasks: [] },
        headings: (group.openedBySession?.total ?? 0) > 0 && (group.other?.total ?? 0) > 0,
      })),
  };
}

/**
 * The open-task groups to render. Both heading keys are used only when both
 * groups have tasks: with a single group, the "Open tasks" toggle is already
 * the complete label and a subgroup title would be noise. Older Hosts without
 * the split return undefined so the caller keeps the flat list.
 */
export function visibleOpenGroups(open: Partial<YapaOpenTasks> | undefined): {
  groups: OpenTaskGroupView[];
  headings: boolean;
} | undefined {
  const opened = open?.openedBySession;
  const other = open?.other;
  if (!opened && !other) return undefined;
  const all: OpenTaskGroupView[] = [
    { key: 'opened', heading: 'tasks.openedBySessionCount', moreKey: 'tasks.moreOpened', group: opened ?? { total: 0, tasks: [] } },
    { key: 'other', heading: 'tasks.otherOpenCount', moreKey: 'tasks.moreOtherOpen', group: other ?? { total: 0, tasks: [] } },
  ];
  const groups = all.filter(item => item.group.total > 0);
  return { groups, headings: groups.length > 1 };
}

/** Rows still hidden under a group's cap; its total can exceed the task array. */
export function openGroupMore(group: YapaTaskGroup): number {
  return Math.max(0, group.total - group.tasks.length);
}
