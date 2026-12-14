/** Browser half: the YAPA section in the DSH Session panel. */
import type { YapaStatusSnapshot } from '../status-types.js';
import {
  captureView,
  collectionView,
  formatSince,
  remoteView,
  syncView,
  taskMeta,
  versionView,
  type Tone,
  type Translate,
} from './format.js';
import { en, NS, zh } from './locales.js';

// The module loader provides the baseline React through this factory require.
// Keeping it as a runtime require avoids a Harness Client package import.
const React: any = require('react');
const h = React.createElement;

export const inject = ['slots', 'locale'];

const POLL_MS = 30_000;
const OPEN_KEY = 'dsh.yapa.openTasks';

const TONE_COLOR: Record<Tone, string> = {
  success: 'var(--dsw-alias-state-success-primary)',
  warn: 'var(--dsw-alias-state-warn-primary)',
  error: 'var(--dsw-alias-state-error-primary)',
  idle: 'var(--dsw-alias-state-idle-primary)',
};

const CSS = `
.yapa-panel { display: flex; flex-direction: column; min-width: 0; padding: 0 6px 4px; }
.yapa-row { display: flex; align-items: center; gap: 8px; min-width: 0; min-height: 28px; font: var(--dsw-font-xs-13); line-height: 17px; }
.yapa-row-detail { align-items: flex-start; min-height: 0; padding: 4px 0; }
.yapa-label { flex: 0 0 auto; min-width: 72px; color: var(--dsw-alias-label-secondary); }
.yapa-panel-overlay .yapa-label { min-width: 60px; }
.yapa-value { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 auto; }
.yapa-line { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.yapa-state { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }
.yapa-dot { width: 6px; height: 6px; border-radius: 999px; flex: none; background: currentColor; }
.yapa-detail { font-size: 12px; line-height: 17px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.yapa-muted { color: var(--dsw-alias-label-secondary); }
.yapa-empty { display: flex; align-items: center; gap: 8px; min-height: 28px; color: var(--dsw-alias-label-secondary); font: var(--dsw-font-xs-13); }
.yapa-group { font-size: 12px; font-weight: 500; line-height: 17px; color: var(--dsw-alias-label-secondary); padding: 8px 0 2px; }
.yapa-task { display: flex; flex-direction: column; gap: 0; min-width: 0; min-height: 28px; padding: 4px 0; }
.yapa-task-title { font: var(--dsw-font-xs-13); line-height: 17px; color: var(--dsw-alias-label-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.yapa-task-meta { font-size: 12px; line-height: 17px; color: var(--dsw-alias-label-secondary); white-space: normal; overflow-wrap: anywhere; }
.yapa-more { font-size: 12px; line-height: 17px; color: var(--dsw-alias-label-secondary); padding: 2px 0; }
.yapa-toggle { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 28px; padding: 0; margin: 0; border: 0; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-secondary); font: var(--dsw-font-xs-13); line-height: 17px; cursor: pointer; text-align: start; }
.yapa-toggle:hover { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.yapa-toggle:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary)); outline-offset: -2px; }
.yapa-chevron { flex: none; width: 16px; height: 16px; display: block; }
.yapa-notice { display: flex; align-items: center; gap: 8px; min-height: 28px; font-size: 12px; line-height: 17px; color: var(--dsw-alias-state-warn-primary); }
.yapa-link { display: inline-flex; align-items: center; min-height: 28px; padding: 0; border: 0; background: transparent; color: var(--dsw-alias-brand-primary); font: inherit; cursor: pointer; text-decoration: underline; }
.yapa-link:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; border-radius: 2px; }
`;

interface YapaSectionProps {
  sessionId?: string;
  t?: Translate;
  useLocale?: (selector: (snapshot: { active?: string }) => string) => string;
  presentation?: 'docked' | 'overlay';
  dismissOverlay?: () => void;
}

function readOpenPreference(): boolean {
  try {
    return window.localStorage.getItem(OPEN_KEY) === '1';
  } catch {
    return false;
  }
}

function writeOpenPreference(open: boolean): void {
  try {
    window.localStorage.setItem(OPEN_KEY, open ? '1' : '0');
  } catch {
    // The toggle still works for this render even when storage is unavailable.
  }
}

/** The YAPA section registered in `conversation.session.panel.section`. */
export function YapaSection(props: YapaSectionProps): any {
  const translate: Translate = typeof props.t === 'function'
    ? props.t
    : (key: string) => key;
  const useActiveLocale = typeof props.useLocale === 'function'
    ? props.useLocale
    : (_selector: (snapshot: { active?: string }) => string) => 'en';
  const locale = useActiveLocale((snapshot: { active?: string }) => snapshot?.active ?? 'en');
  const sessionId = props.sessionId;

  const [snapshot, setSnapshot]: [YapaStatusSnapshot | null, any] = React.useState(null);
  const [failed, setFailed] = React.useState(false);
  const [showOpen, setShowOpen] = React.useState(readOpenPreference);
  const loadRef = React.useRef(null);
  React.useEffect(() => {
    writeOpenPreference(showOpen);
  }, [showOpen]);

  React.useEffect(() => {
    if (!sessionId) return undefined;
    let stopped = false;
    let abort: AbortController | undefined;
    setSnapshot(null);
    setFailed(false);

    const load = (): void => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      try { abort?.abort(); } catch { /* already settled */ }
      const controller = new AbortController();
      abort = controller;
      fetch(`api/yapa.status?session=${encodeURIComponent(sessionId)}`, {
        headers: { accept: 'application/json' },
        cache: 'no-store',
        signal: controller.signal,
      })
        .then(async response => {
          if (!response.ok) throw new Error('status request failed');
          return response.json();
        })
        .then((body: any) => {
          if (stopped || controller.signal.aborted) return;
          if (
            !body
            || typeof body.version !== 'string'
            || !body.sync
            || !body.capture
            || !body.claimed
            || !Array.isArray(body.claimed.tasks)
            || !body.open
            || !Array.isArray(body.open.tasks)
            || body.error
          ) {
            throw new Error('invalid status');
          }
          setSnapshot(body as YapaStatusSnapshot);
          setFailed(false);
        })
        .catch(() => {
          if (stopped || controller.signal.aborted) return;
          setFailed(true);
        });
    };
    loadRef.current = load;

    const timer = window.setInterval(load, POLL_MS);
    const onFocus = (): void => load();
    const onVisibility = (): void => {
      if (document.visibilityState === 'visible') load();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    load();

    return () => {
      stopped = true;
      loadRef.current = null;
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
      try { abort?.abort(); } catch { /* already settled */ }
    };
  }, [sessionId]);

  const retry = (): void => {
    const load = loadRef.current;
    if (typeof load === 'function') load();
  };

  if (!sessionId) return null;

  const style = h('style', null, CSS);
  const panel = (children: any[]) => h('div', {
    className: props.presentation === 'overlay' ? 'yapa-panel yapa-panel-overlay' : 'yapa-panel',
  }, style, ...children);

  if (!snapshot) {
    return panel([
      h('div', { className: 'yapa-empty', key: 'state' },
        h('span', null, translate(failed ? 'unavailable' : 'loading')),
        failed ? h('button', { type: 'button', className: 'yapa-link', onClick: retry }, translate('retry')) : null,
      ),
    ]);
  }

  const now = Date.now();
  const sync = syncView(snapshot.sync, now, locale, translate);
  const capture = captureView(snapshot.capture, translate);
  const version = versionView(snapshot, translate);
  const toneColor = (tone: Tone): string => TONE_COLOR[tone] ?? TONE_COLOR.idle;
  const line = (text: string) => h('span', { className: 'yapa-line', title: text }, text);
  const row = (key: string, label: string, value: any, detail?: string) =>
    h('div', { className: detail ? 'yapa-row yapa-row-detail' : 'yapa-row', key },
      h('div', { className: 'yapa-label' }, label),
      h('div', { className: 'yapa-value' },
        value,
        detail ? h('div', { className: 'yapa-detail', title: detail }, detail) : null,
      ),
    );
  const taskNodes = (group: 'claimed' | 'open', tasks: YapaStatusSnapshot['claimed']['tasks']) =>
    tasks.map(task => {
      const meta = taskMeta(task, group, now, locale, translate);
      return h('div', { className: 'yapa-task', key: task.id, title: task.title }, [
        h('div', { className: 'yapa-task-title', key: 'title' }, task.title),
        h('div', { className: 'yapa-task-meta', key: 'meta', title: meta }, meta),
      ]);
    });

  const syncNode = h('div', { className: 'yapa-state', style: { color: toneColor(sync.tone) } }, [
    h('span', { className: 'yapa-dot', 'aria-hidden': true, key: 'dot' }),
    h('span', { className: 'yapa-line', title: sync.text, key: 'text' }, sync.text),
  ]);
  const captureNode = h('span', {
    className: 'yapa-line',
    style: { color: toneColor(capture.tone) },
    title: capture.text,
  }, capture.text);

  const nodes: any[] = [
    row('version', translate('status.version'), line(version)),
    row('sync', translate('status.sync'), syncNode, sync.detail),
    row('remote', translate('status.remote'), line(remoteView(snapshot.sync, translate))),
    row('collection', translate('status.collection'), line(
      snapshot.scopeKnown === false
        ? translate('scope.unavailable')
        : collectionView(snapshot.scope, translate),
    )),
    row('capture', translate('status.capture'), captureNode),
  ];

  // Defensive filter: a stale Host may still include claims held by other
  // Sessions. The panel only ever shows the claims held by this Session.
  const claimedTasks = snapshot.claimed.tasks.filter(task =>
    task.claim?.mine === true || task.claim?.kind === 'mine');
  const claimedCount = claimedTasks.length;
  const openCount = snapshot.open.total;
  if (!snapshot.tasksKnown) {
    nodes.push(h('div', { className: 'yapa-group yapa-muted', key: 'tasks-unavailable' }, translate('tasks.unavailable')));
  } else if (claimedCount === 0 && openCount === 0) {
    nodes.push(h('div', { className: 'yapa-group yapa-muted', key: 'no-open' }, translate('tasks.noOpen')));
  } else {
    if (claimedCount > 0) {
      nodes.push(h('div', { className: 'yapa-group', key: 'claimed-heading' },
        translate('tasks.claimedCount', { count: claimedCount })));
      nodes.push(...taskNodes('claimed', claimedTasks));
    }

    if (openCount > 0) {
      nodes.push(h('button', {
        type: 'button',
        className: 'yapa-toggle',
        key: 'open-toggle',
        'aria-expanded': String(showOpen),
        onClick: () => setShowOpen((open: boolean) => !open),
      }, [
        h('svg', {
          className: 'yapa-chevron',
          width: 16,
          height: 16,
          viewBox: '0 0 16 16',
          fill: 'none',
          'aria-hidden': true,
          key: 'chevron',
        }, h('path', {
          d: showOpen ? 'M4 6l4 4 4-4' : 'M6 4l4 4-4 4',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        })),
        h('span', { key: 'label' }, translate('tasks.openCount', { count: openCount })),
      ]));
      if (showOpen) {
        nodes.push(...taskNodes('open', snapshot.open.tasks));
        const more = openCount - snapshot.open.tasks.length;
        if (more > 0) {
          nodes.push(h('div', { className: 'yapa-more', key: 'open-more' },
            translate('tasks.moreOpen', { count: more })));
        }
      }
    } else {
      nodes.push(h('div', { className: 'yapa-group yapa-muted', key: 'no-open' }, translate('tasks.noOpen')));
    }
  }

  if (failed) {
    nodes.unshift(h('div', { className: 'yapa-notice', key: 'stale' },
      h('span', null, translate('staleAt', { time: formatSince(snapshot.refreshedAt, now, locale) })),
      h('button', { type: 'button', className: 'yapa-link', onClick: retry }, translate('retry')),
    ));
  }

  return panel(nodes);
}

/** Register the section and its dictionaries. */
export function apply(ctx: any): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'yapa: dictionaries');
  ctx.slots.inject('conversation.session.panel.section', () => ctx.slots.register({
    name: 'conversation.session.panel.section',
    id: 'yapa',
    order: 150,
    label: () => ctx.locale.bind(NS)('section.title'),
    locale: NS,
    inject: () => ({ hooks: { locale: ctx.locale } }),
  }, YapaSection));
}
