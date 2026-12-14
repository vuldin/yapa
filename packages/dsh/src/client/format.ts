/** Pure display formatting for the YAPA Session panel section. */
import type {
  YapaStatusSnapshot,
  YapaTaskClaim,
  YapaTaskView,
} from '../status-types.js';

export type Translate = (key: string, params?: Record<string, string | number>) => string;
export type Tone = 'success' | 'warn' | 'error' | 'idle';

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
  const push = sync.unpushed ? t('sync.toPush', { count: sync.unpushed }) : undefined;
  const withPush = (text: string) => push ? `${text} · ${push}` : text;
  const since = sync.since ? formatSince(sync.since, now, locale) : '';

  switch (sync.state) {
    case 'ok':
      return {
        tone: 'success',
        text: withPush(t('sync.ok', { ago: formatAgo(sync.lastOkAt ?? sync.at ?? now, now, t) })),
      };
    case 'signed_out':
      return {
        tone: 'error',
        text: withPush(since ? t('sync.signedOutSince', { since }) : t('sync.signedOut')),
        ...(sync.signIn ? { detail: sync.signIn } : {}),
      };
    case 'unreachable':
      return {
        tone: 'warn',
        text: withPush(since ? t('sync.offlineSince', { since }) : t('sync.offline')),
      };
    case 'error':
      return {
        tone: 'warn',
        text: withPush(since ? t('sync.errorSince', { since }) : t('sync.error')),
        ...(sync.message ? { detail: sync.message } : {}),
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

export function remoteView(sync: YapaStatusSnapshot['sync'], t: Translate): string {
  if (sync.remote) return sync.state === 'disabled' ? `${sync.remote} ${t('remote.disabled')}` : sync.remote;
  return sync.configured ? t('remote.configured') : t('remote.none');
}

export function collectionView(scope: YapaStatusSnapshot['scope'], t: Translate): string {
  if (!scope) return t('scope.none');
  return [
    scope.collection,
    scope.localOnly ? t('scope.localOnly') : '',
    scope.ambiguous ? t('scope.ambiguous') : '',
  ].filter(Boolean).join(' ');
}

export function captureView(
  capture: YapaStatusSnapshot['capture'],
  t: Translate,
): { tone: Tone; text: string } {
  if (!capture.enabled) return { tone: 'idle', text: t('capture.off') };
  if (!capture.known) return { tone: 'idle', text: t('capture.unknown') };
  return capture.failing
    ? { tone: 'error', text: t('capture.failing') }
    : { tone: 'success', text: t('capture.ok') };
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
): string {
  const parts: string[] = [];
  if (group === 'open' && task.status && task.status !== 'pending') {
    parts.push(label(t, `taskStatus.${task.status}`, task.status));
  }
  // The claim is the part a glance most needs; keep it ahead of the id and
  // the date, which can consume a narrow line.
  if (task.claim) parts.push(claimView(task.claim, now, locale, t, group !== 'claimed'));
  if (task.priority) parts.push(label(t, `priority.${task.priority}`, task.priority));
  if (task.dueDate !== undefined) {
    const due = formatDate(task.dueDate, now, locale);
    parts.push(task.dueDate < now
      ? t('tasks.overdue', { date: due })
      : t('tasks.due', { date: due }));
  }
  parts.push(task.id);
  return parts.filter(Boolean).join(' · ');
}
