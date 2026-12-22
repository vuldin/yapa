/** Pure display formatting for the YAPA Session panel section. */
import type {
  YapaStatusSnapshot,
  YapaTaskClaim,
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
  // The parent id leads so truncation of a long title never hides which
  // parent task the child belongs to.
  return title ? `${task.parentId}: ${title}` : task.parentId;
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
  // Named remotes (vuldin-845): the host sends only the remote the Session's
  // collection syncs to once the collection is known (vuldin-1048).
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

/** Task UI in the Session panel follows the Host's tasksEnabled flag (default true for older Hosts). */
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
  if (task.status && (task.status !== 'ready' || options.includePendingStatus || task.paused)) {
    parts.push(`${label(t, `taskStatus.${task.status}`, task.status)}${task.paused ? label(t, 'tasks.detail.pausedSuffix', ' (blocked)') : ''}`);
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
