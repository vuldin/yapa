/** Browser half: the YAPA section in the DSH Session panel. */
import type { YapaStatusSnapshot, YapaTaskGroup, YapaTaskView } from '../status-types.js';
import {
  collectionView,
  flowProjectView,
  flowRows,
  flowStaleLine,
  formatSince,
  nestTasksByParent,
  priorityGlyph,
  showSyncRow,
  syncView,
  openGroupMore,
  taskMeta,
  taskIdColumnChars,
  taskParentReference,
  taskUiEnabled,
  visibleOpenGroups,
  visibleOpenStates,
  versionView,
  type Tone,
  type TaskTreeRow,
  type Translate,
} from './format.js';
import { en, NS, zh } from './locales.js';
import { YapaSettings } from './settings.js';
import {
  approvedTaskDetailLines,
  taskFieldLabel,
  taskDetailLines,
  taskReviewPrompt,
  taskStartPrompt,
} from './task-details.js';
import {
  createTaskStartActions,
  taskCardAction,
  taskDecisionErrorMessage,
  taskStartErrorMessage,
  taskReviewErrorMessage,
  taskSpecApprovalErrorMessage,
  workspaceForSession,
  type TaskStartActions,
  type TaskStartRequest,
} from './task-start.js';
import {
  clearTaskCard,
  getTaskCard,
  getTaskStatusRevision,
  notifyTaskStatusChanged,
  subscribeTaskStatus,
  subscribeTaskCard,
  type TaskCardState,
} from './task-card-store.js';
import { getTasksEnabled, setTasksEnabled, subscribeTasksEnabled } from './task-ui-state.js';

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
.yapa-subgroup { padding-top: 4px; }
.yapa-task { display: flex; flex-direction: column; gap: 0; min-width: 0; min-height: 28px; padding: 4px 0; }
.yapa-task-title { font: var(--dsw-font-xs-13); line-height: 17px; color: var(--dsw-alias-label-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.yapa-task-parent { font-size: 11px; line-height: 15px; color: var(--dsw-alias-label-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.yapa-task-children { margin-left: 10px; padding-left: 10px; border-left: 1px solid var(--dsw-alias-border-l2); }
.yapa-task-meta-line { display: grid; grid-template-columns: 16px auto minmax(0, 1fr); align-items: center; gap: 4px 8px; min-width: 0; min-height: 17px; }
.yapa-task-priority { display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 17px; font-size: 12px; line-height: 17px; font-weight: 600; color: var(--dsw-alias-label-secondary); }
.yapa-task-id { display: inline-block; min-width: 0; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; line-height: 17px; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.yapa-task-claim { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; line-height: 17px; color: var(--dsw-alias-label-secondary); }
.yapa-task-actions { display: inline-flex; align-items: center; justify-self: stretch; gap: 4px; width: 100%; min-width: 0; padding: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 17px; white-space: nowrap; }
.yapa-task-actions .yapa-task-claim { flex: 1 1 auto; }
.yapa-task-actions .yapa-task-action { flex: none; }
.yapa-task-action { padding: 0; border: 0; background: transparent; color: inherit; font: inherit; font-size: 12px; line-height: 17px; cursor: pointer; text-decoration: underline; }
.yapa-task-action:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; border-radius: 2px; }
.yapa-task-action:disabled { opacity: .5; cursor: default; }
.yapa-task-approval { display: flex; flex-direction: column; gap: 6px; margin: 2px 0 8px; padding: 10px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); }
.yapa-task-approval-dock { margin: 8px 0; max-height: min(60vh, 560px); overflow-y: auto; }
.yapa-task-approval-dock .yapa-task-approval-details { grid-template-columns: minmax(120px, 180px) 1fr; }
.yapa-task-approval-head { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 4px 8px; font-size: 12px; line-height: 17px; }
.yapa-task-approval-question { color: var(--dsw-alias-label-primary); font-weight: 600; }
.yapa-task-approval-task { font: var(--dsw-font-xs-13); line-height: 17px; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.yapa-task-approval-details { display: grid; grid-template-columns: minmax(80px, auto) 1fr; gap: 2px 8px; margin: 0; font-size: 12px; line-height: 17px; }
.yapa-task-approval-details dt { color: var(--dsw-alias-label-secondary); }
.yapa-task-approval-details dd { margin: 0; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; white-space: pre-wrap; }
.yapa-task-approval-note { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 17px; }
.yapa-task-approval-blocker { color: var(--dsw-alias-state-warn-primary); }
.yapa-task-approval-error { margin: 0; color: var(--dsw-alias-state-error-primary); font-size: 12px; line-height: 17px; overflow-wrap: anywhere; }
.yapa-task-approval-spec { display: flex; flex-direction: column; gap: 4px; font-size: 12px; line-height: 17px; }
.yapa-task-approval-spec label { color: var(--dsw-alias-label-secondary); }
.yapa-task-approval-spec textarea, .yapa-task-approval-spec input { width: 100%; box-sizing: border-box; padding: 6px 8px; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; }
.yapa-task-approval-spec textarea { min-height: 120px; resize: vertical; white-space: pre-wrap; }
.yapa-task-approval-actions { display: flex; flex-wrap: wrap; gap: 8px; }
.yapa-task-approval-begin, .yapa-task-approval-cancel { min-height: 28px; padding: 4px 9px; border-radius: var(--dsw-radius-sm); font: inherit; font-size: 12px; cursor: pointer; }
.yapa-task-approval-begin { border: 0; background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); }
.yapa-task-approval-cancel { border: 1px solid var(--dsw-alias-border-l2); background: transparent; color: var(--dsw-alias-label-secondary); }
.yapa-task-approval-begin:disabled, .yapa-task-approval-cancel:disabled { opacity: .5; cursor: default; }
.yapa-more { font-size: 12px; line-height: 17px; color: var(--dsw-alias-label-secondary); padding: 2px 0; }
.yapa-toggle { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 28px; padding: 0; margin: 0; border: 0; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-secondary); font: var(--dsw-font-xs-13); line-height: 17px; cursor: pointer; text-align: start; }
.yapa-toggle:hover { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.yapa-toggle:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary)); outline-offset: -2px; }
.yapa-state-toggle { padding: 8px 0 2px; font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.yapa-chevron { flex: none; width: 16px; height: 16px; display: block; }
.yapa-notice { display: flex; align-items: center; gap: 8px; min-height: 28px; font-size: 12px; line-height: 17px; color: var(--dsw-alias-state-warn-primary); }
.yapa-link { display: inline-flex; align-items: center; min-height: 28px; padding: 0; border: 0; background: transparent; color: var(--dsw-alias-brand-primary); font: inherit; cursor: pointer; text-decoration: underline; }
.yapa-link:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; border-radius: 2px; }
`;

interface YapaSectionProps {
  sessionId?: string;
  t?: Translate;
  useLocale?: (selector: (snapshot: { active?: string }) => string) => string;
  /** DSH slot standard props, mirrored from the Environment section. */
  useProjection?: (name: string) => any;
  useSessions?: (selector: (snapshot: any) => any) => any;
  useWorkspaces?: (selector: (snapshot: any) => any) => any;
  presentation?: 'docked' | 'overlay';
  dismissOverlay?: () => void;
  taskActions?: TaskStartActions;
}

function useYapaTranslation(props: any): { translate: Translate; locale: string } {
  const translate: Translate = typeof props.t === 'function'
    ? props.t
    : (key: string) => key;
  const useActiveLocale = typeof props.useLocale === 'function'
    ? props.useLocale
    : (_selector: (snapshot: { active?: string }) => string) => 'en';
  const locale = useActiveLocale((snapshot: { active?: string }) => snapshot?.active ?? 'en');
  return { translate, locale };
}

function useTaskCard(sessionId: string | undefined): TaskCardState | undefined {
  const [card, setCard] = React.useState(() => getTaskCard(sessionId));
  React.useEffect(() => {
    if (!sessionId) {
      setCard(undefined);
      return undefined;
    }
    setCard(getTaskCard(sessionId));
    return subscribeTaskCard(sessionId, () => setCard(getTaskCard(sessionId)));
  }, [sessionId]);
  return card;
}

function useTaskStatusRevision(): number {
  const [revision, setRevision] = React.useState(getTaskStatusRevision);
  React.useEffect(() => subscribeTaskStatus(() => setRevision(getTaskStatusRevision())), []);
  return revision;
}

function useTasksEnabled(): boolean {
  const [enabled, setEnabled] = React.useState(getTasksEnabled);
  React.useEffect(() => subscribeTasksEnabled(() => setEnabled(getTasksEnabled())), []);
  return enabled;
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
  const { translate, locale } = useYapaTranslation(props);
  const sessionId = props.sessionId;
  const useProjection = typeof props.useProjection === 'function'
    ? props.useProjection
    : (_name: string) => undefined;
  const useSessions = typeof props.useSessions === 'function'
    ? props.useSessions
    : (_selector: (snapshot: any) => any) => undefined;
  const useWorkspaces = typeof props.useWorkspaces === 'function'
    ? props.useWorkspaces
    : (_selector: (snapshot: any) => any) => undefined;
  // The Environment section reads the workspace from these same sources. Use
  // them so the first status request can resolve the collection before a new
  // Session is live in the Host's sessions registry.
  const projectedCwd = useProjection('workingDirectory');
  const sessionCwd = useSessions((snapshot: any) =>
    sessionId ? snapshot?.byId?.[sessionId]?.cwd : undefined);
  const workspace = workspaceForSession(
    useWorkspaces((snapshot: any) => snapshot),
    sessionId,
  );
  const workspaceCwd = workspace?.path;
  const workspaceId = workspace?.workspaceId;
  const cwd: string | undefined = [projectedCwd, sessionCwd, workspaceCwd].find(
    (value): value is string => typeof value === 'string' && value.length > 0,
  );

  const [snapshot, setSnapshot]: [YapaStatusSnapshot | null, any] = React.useState(null);
  const [failed, setFailed] = React.useState(false);
  const [showOpen, setShowOpen] = React.useState(readOpenPreference);
  const [collapsedTaskStates, setCollapsedTaskStates] = React.useState({ proposed: true } as Record<string, boolean>);
  const [showFlow, setShowFlow] = React.useState(false);
  const [showProjects, setShowProjects] = React.useState(false);
  const [showLineage, setShowLineage] = React.useState(false);
  const [opening, setOpening] = React.useState(false);
  const [taskError, setTaskError] = React.useState(null as string | null);
  const loadRef = React.useRef(null);
  const statusRevision = useTaskStatusRevision();
  const seenStatusRevision = React.useRef(statusRevision);
  React.useEffect(() => {
    writeOpenPreference(showOpen);
  }, [showOpen]);
  const toggleTaskState = (state: string): void => {
    setCollapsedTaskStates((current: Record<string, boolean>) => ({
      ...current,
      [state]: !current[state],
    }));
  };
  React.useEffect(() => {
    setOpening(false);
    setTaskError(null);
  }, [sessionId]);
  React.useEffect(() => {
    if (statusRevision === seenStatusRevision.current) return;
    seenStatusRevision.current = statusRevision;
    const load = loadRef.current;
    if (typeof load === 'function') load();
  }, [statusRevision]);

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
      const query = new URLSearchParams({ session: sessionId });
      if (cwd) query.set('cwd', cwd);
      fetch(`api/yapa.status?${query.toString()}`, {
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
            || !body.claimed
            || !Array.isArray(body.claimed.tasks)
            || !body.open
            || !Array.isArray(body.open.tasks)
            || body.error
          ) {
            throw new Error('invalid status');
          }
          setSnapshot(body as YapaStatusSnapshot);
          setTasksEnabled(body.tasksEnabled !== false);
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
  }, [sessionId, cwd]);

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
  const tasksEnabled = taskUiEnabled(snapshot);
  const sync = syncView(snapshot.sync, now, locale, translate);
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
  const canExpand = typeof props.taskActions?.open === 'function';
  const showTask = (task: YapaTaskView): void => {
    if (opening) return;
    const collection = snapshot.scope?.collection;
    if (!canExpand || !collection) {
      setTaskError(translate('tasks.start.unavailable'));
      return;
    }
    setTaskError(null);
    setOpening(true);
    props.taskActions!.open({
      task,
      collection,
      currentSessionId: sessionId!,
      workspaceId,
    }).catch(() => {
      setTaskError(translate('tasks.start.openFailed'));
    }).finally(() => {
      setOpening(false);
    });
  };
  const taskIdChars = taskIdColumnChars([
    ...snapshot.claimed.tasks,
    ...snapshot.open.tasks,
    ...(snapshot.open.openedBySession?.tasks ?? []),
    ...(snapshot.open.other?.tasks ?? []),
    ...(snapshot.lineage?.tasks ?? []),
  ]);
  const panelTasks = new Map<string, YapaTaskView>();
  const rememberTasks = (tasks: readonly YapaTaskView[] | undefined): void => {
    for (const task of tasks ?? []) panelTasks.set(task.id, task);
  };
  rememberTasks(snapshot.claimed.tasks);
  rememberTasks(snapshot.open.tasks);
  rememberTasks(snapshot.open.openedBySession?.tasks);
  rememberTasks(snapshot.open.other?.tasks);
  for (const state of snapshot.open.byState ?? []) {
    rememberTasks(state.openedBySession.tasks);
    rememberTasks(state.other.tasks);
  }
  rememberTasks(snapshot.lineage?.tasks);
  type TaskGroupKey = 'claimed' | 'open' | 'lineage' | 'parent';
  const renderTaskTrees = (group: TaskGroupKey, roots: readonly TaskTreeRow[]): any[] => {
    const renderNode = (node: TaskTreeRow, depth: number): any[] => {
      const task = node.task;
      const taskMetaText = group === 'claimed'
        ? taskMeta(task, group, now, locale, translate, { includePriority: false, includeId: false })
        : group === 'lineage'
          ? taskMeta(task, 'open', now, locale, translate, { includePriority: false, includeId: false })
          : group === 'parent'
            ? taskMeta(task, 'claimed', now, locale, translate, {
              includePriority: false,
              includeId: false,
              includePendingStatus: true,
            })
            : '';
      const parentRef = depth === 0
        ? taskParentReference(task, panelTasks)
        : undefined;
      const priorityLabel = task.priority
        ? translate('tasks.priorityAria', { label: translate(`priority.${task.priority}`) })
        : '';
      const priorityNode = task.priority
        ? h('span', {
          className: 'yapa-task-priority',
          key: 'priority',
          role: 'img',
          'aria-label': priorityLabel,
          title: priorityLabel,
        }, priorityGlyph(task.priority))
        : h('span', { className: 'yapa-task-priority', key: 'priority', 'aria-hidden': true });
      const tail = group === 'claimed' || group === 'lineage' || group === 'parent' || canExpand
        ? h('span', { className: 'yapa-task-actions', key: 'actions' }, [
          group === 'claimed' || group === 'lineage' || group === 'parent'
            ? h('span', { className: 'yapa-task-claim', key: 'claim', title: taskMetaText }, taskMetaText)
            : null,
          canExpand
            ? h('button', {
              type: 'button',
              key: 'expand',
              className: 'yapa-task-action',
              disabled: opening,
              title: translate('tasks.start.expandTitle'),
              'aria-label': translate('tasks.start.expandTitle'),
              onClick: () => showTask(task),
            }, translate('tasks.start.expand'))
            : null,
        ])
        : null;
      const row = h('div', { className: 'yapa-task', key: task.id, title: task.title }, [
        h('div', { className: 'yapa-task-title', key: 'title' }, task.title),
        parentRef
          ? h('div', {
            className: 'yapa-task-parent',
            key: 'parent',
            title: parentRef,
          }, translate('tasks.parentOf', { parent: parentRef }))
          : null,
        h('div', { className: 'yapa-task-meta-line', key: 'meta-line' }, [
          priorityNode,
          h('span', {
            className: 'yapa-task-id',
            key: 'id',
            style: { width: `${taskIdChars}ch` },
            title: task.id,
          }, task.id),
          tail,
        ]),
      ]);
      const children = node.children.length
        ? h('div', {
          className: 'yapa-task-children',
          key: `${task.id}-children`,
        }, node.children.flatMap(child => renderNode(child, depth + 1)))
        : null;
      return children ? [row, children] : [row];
    };
    return roots.flatMap(node => renderNode(node, 0));
  };
  const taskNodes = (group: Exclude<TaskGroupKey, 'parent'>, tasks: YapaStatusSnapshot['claimed']['tasks']): any[] =>
    renderTaskTrees(group, nestTasksByParent(tasks));

  const syncNode = h('div', { className: 'yapa-state', style: { color: toneColor(sync.tone) } }, [
    h('span', { className: 'yapa-dot', 'aria-hidden': true, key: 'dot' }),
    h('span', { className: 'yapa-line', title: sync.text, key: 'text' }, sync.text),
  ]);
  const nodes: any[] = [
    row('version', translate('status.version'), line(version)),
  ];
  if (showSyncRow(snapshot.sync)) nodes.push(row('sync', translate('status.sync'), syncNode, sync.detail));
  nodes.push(
    row('collection', translate('status.collection'), line(
      snapshot.scopeKnown === false
        ? translate('scope.unavailable')
        : collectionView(snapshot.scope, translate),
    )),
  );

  if (tasksEnabled && snapshot.flow) {
    nodes.push(h('button', {
      type: 'button',
      className: 'yapa-toggle',
      key: 'flow-toggle',
      'aria-expanded': String(showFlow),
      onClick: () => setShowFlow((open: boolean) => !open),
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
        d: showFlow ? 'M4 6l4 4 4-4' : 'M6 4l4 4-4 4',
        stroke: 'currentColor',
        strokeWidth: 1.5,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      })),
      h('span', { key: 'label' }, translate('flow.heading', { days: snapshot.flow.windowDays })),
    ]));
    const flowStale = flowStaleLine(snapshot.flow.generatedAt, now, locale, translate);
    if (flowStale) nodes.push(h('div', { className: 'yapa-more', key: 'flow-stale' }, flowStale));
    if (showFlow) {
      for (const item of flowRows(snapshot.flow, translate)) {
        nodes.push(row(`flow-${item.key}`, item.label, line(item.value), item.detail));
      }
    }
  }

  const portfolioEntries = tasksEnabled ? snapshot.portfolio?.collections ?? [] : [];
  if (portfolioEntries.length) {
    const portfolioTotal = snapshot.portfolio?.total ?? portfolioEntries.length;
    nodes.push(h('button', {
      type: 'button',
      className: 'yapa-toggle',
      key: 'projects-toggle',
      'aria-expanded': String(showProjects),
      onClick: () => setShowProjects((open: boolean) => !open),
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
        d: showProjects ? 'M4 6l4 4 4-4' : 'M6 4l4 4-4 4',
        stroke: 'currentColor',
        strokeWidth: 1.5,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      })),
      h('span', { key: 'label' }, translate('flow.projectsCount', { count: portfolioTotal })),
    ]));
    const projectsStale = flowStaleLine(snapshot.portfolio!.generatedAt, now, locale, translate);
    if (projectsStale) nodes.push(h('div', { className: 'yapa-more', key: 'projects-stale' }, projectsStale));
    if (showProjects) {
      for (const entry of portfolioEntries) {
        const view = flowProjectView(entry, translate);
        nodes.push(row(`project-${entry.collection}`, entry.collection, line(view.value), view.detail));
      }
    }
    const more = portfolioTotal - portfolioEntries.length;
    if (more > 0) {
      nodes.push(h('div', { className: 'yapa-more', key: 'projects-more' },
        translate('flow.projectsMore', { count: more })));
    }
  }

  if (tasksEnabled) {
    // Defensive filter: a stale Host may still include claims held by other
    // Sessions. The panel only ever shows the claims held by this Session.
    const claimedTasks = snapshot.claimed.tasks.filter(task =>
      task.claim?.mine === true || task.claim?.kind === 'mine');
    const claimedIds = new Set(claimedTasks.map(task => task.id));
    const openHierarchyGroups: YapaTaskGroup[] = [];
    if (snapshot.open.byState?.length) {
      for (const state of snapshot.open.byState) {
        openHierarchyGroups.push(state.openedBySession, state.other);
      }
    } else if (snapshot.open.openedBySession?.total || snapshot.open.other?.total) {
      openHierarchyGroups.push(snapshot.open.openedBySession, snapshot.open.other);
    } else {
      openHierarchyGroups.push({ total: snapshot.open.tasks.length, tasks: snapshot.open.tasks });
    }
    const openVisibleIds = new Set<string>();
    const openVisibleTasks: YapaTaskView[] = [];
    for (const group of openHierarchyGroups) {
      for (const task of group.tasks) {
        if (claimedIds.has(task.id) || openVisibleIds.has(task.id)) continue;
        openVisibleIds.add(task.id);
        openVisibleTasks.push(task);
      }
    }
    const hierarchyTasks = new Map<string, YapaTaskView>();
    for (const task of claimedTasks) hierarchyTasks.set(task.id, task);
    for (const task of openVisibleTasks) hierarchyTasks.set(task.id, task);
    const hierarchyRoots = nestTasksByParent([...hierarchyTasks.values()])
      .filter(root => root.children.length > 0);
    const hierarchyTaskIds = new Set<string>();
    const collectHierarchyIds = (nodes: readonly TaskTreeRow[]): void => {
      for (const node of nodes) {
        hierarchyTaskIds.add(node.task.id);
        collectHierarchyIds(node.children);
      }
    };
    collectHierarchyIds(hierarchyRoots);
    const treeOpenCount = openVisibleTasks.filter(task => hierarchyTaskIds.has(task.id)).length;
    const claimedTasksForPanel = claimedTasks.filter(task => !hierarchyTaskIds.has(task.id));
    const claimedCount = claimedTasksForPanel.length;
    const openCount = Math.max(0, snapshot.open.total - treeOpenCount);
    const withoutTreeTasks = (group: YapaTaskGroup): YapaTaskGroup => {
      const moved = group.tasks.reduce((count, task) => count + (hierarchyTaskIds.has(task.id) ? 1 : 0), 0);
      return {
        ...group,
        tasks: group.tasks.filter(task => !hierarchyTaskIds.has(task.id)),
        total: Math.max(0, group.total - moved),
      };
    };
    if (!snapshot.tasksKnown) {
      nodes.push(h('div', { className: 'yapa-group yapa-muted', key: 'tasks-unavailable' }, translate('tasks.unavailable')));
    } else if (claimedCount === 0 && openCount === 0 && hierarchyRoots.length === 0 && !(snapshot.lineage?.tasks?.length)) {
      nodes.push(h('div', { className: 'yapa-group yapa-muted', key: 'no-open' }, translate('tasks.noOpen')));
    } else {
      if (hierarchyRoots.length > 0) {
        nodes.push(h('div', { className: 'yapa-group', key: 'parent-heading' },
          translate('tasks.parentCount', { count: hierarchyRoots.length })));
        nodes.push(...renderTaskTrees('parent', hierarchyRoots));
      }

      if (claimedCount > 0) {
        nodes.push(h('div', { className: 'yapa-group', key: 'claimed-heading' },
          translate('tasks.claimedCount', { count: claimedCount })));
        nodes.push(...taskNodes('claimed', claimedTasksForPanel));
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
          const states = visibleOpenStates(snapshot.open);
          if (states) {
            for (const state of states.states) {
              const opened = withoutTreeTasks(state.openedBySession);
              const other = withoutTreeTasks(state.other);
              const stateTotal = opened.total + other.total;
              if (stateTotal <= 0) continue;
              const heading = state.headingKey
                ? translate(state.headingKey, { count: stateTotal })
                : `${state.key} (${stateTotal})`;
              const collapsed = collapsedTaskStates[state.key] === true;
              nodes.push(h('button', {
                type: 'button',
                className: 'yapa-toggle yapa-state-toggle',
                key: `${state.key}-state-heading`,
                'aria-expanded': String(!collapsed),
                onClick: () => toggleTaskState(state.key),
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
                  d: collapsed ? 'M6 4l4 4-4 4' : 'M4 6l4 4 4-4',
                  stroke: 'currentColor',
                  strokeWidth: 1.5,
                  strokeLinecap: 'round',
                  strokeLinejoin: 'round',
                })),
                h('span', { key: 'label' }, heading),
              ]));
              if (collapsed) continue;
              const groups = [
                { key: 'opened', heading: 'tasks.openedBySessionCount', moreKey: 'tasks.moreOpened', group: opened },
                { key: 'other', heading: 'tasks.otherOpenCount', moreKey: 'tasks.moreOtherOpen', group: other },
              ].filter(({ group }) => group.total > 0);
              for (const { key, heading: groupHeading, moreKey, group } of groups) {
                if (state.headings) {
                  nodes.push(h('div', {
                    className: 'yapa-group yapa-subgroup',
                    key: `${state.key}-${key}-heading`,
                  }, translate(groupHeading, { count: group.total })));
                }
                nodes.push(...taskNodes('open', group.tasks));
                const more = openGroupMore(group);
                if (more > 0) {
                  nodes.push(h('div', { className: 'yapa-more', key: `${state.key}-${key}-more` },
                    translate(moreKey, { count: more })));
                }
              }
            }
          } else {
            const visible = visibleOpenGroups(snapshot.open);
            if (visible) {
              const groups = visible.groups
                .map(item => ({ ...item, group: withoutTreeTasks(item.group) }))
                .filter(item => item.group.total > 0);
              const headings = groups.length > 1;
              for (const { key, heading, moreKey, group } of groups) {
                if (headings) {
                  nodes.push(h('div', { className: 'yapa-group', key: `${key}-heading` },
                    translate(heading, { count: group.total })));
                }
                nodes.push(...taskNodes('open', group.tasks));
                const more = openGroupMore(group);
                if (more > 0) {
                  nodes.push(h('div', { className: 'yapa-more', key: `${key}-more` },
                    translate(moreKey, { count: more })));
                }
              }
            } else {
              // Older Host: no creator or state split available; keep the flat list.
              const tasks = snapshot.open.tasks.filter(task => !hierarchyTaskIds.has(task.id));
              nodes.push(...taskNodes('open', tasks));
              const more = openGroupMore({ total: openCount, tasks });
              if (more > 0) {
                nodes.push(h('div', { className: 'yapa-more', key: 'open-more' },
                  translate('tasks.moreOpen', { count: more })));
              }
            }
          }
        }
      } else {
        nodes.push(h('div', { className: 'yapa-group yapa-muted', key: 'no-open' }, translate('tasks.noOpen')));
      }
    }

    const lineageTasks = snapshot.lineage?.tasks ?? [];
    if (lineageTasks.length > 0) {
      nodes.push(h('button', {
        type: 'button',
        className: 'yapa-toggle',
        key: 'lineage-toggle',
        'aria-expanded': String(showLineage),
        onClick: () => setShowLineage((open: boolean) => !open),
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
          d: showLineage ? 'M4 6l4 4 4-4' : 'M6 4l4 4-4 4',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        })),
        h('span', { key: 'label' }, translate('tasks.lineageCount', { count: snapshot.lineage?.total ?? lineageTasks.length })),
      ]));
      if (showLineage) nodes.push(...taskNodes('lineage', lineageTasks));
    }

  }

  if (failed) {
    nodes.unshift(h('div', { className: 'yapa-notice', key: 'stale' },
      h('span', null, translate('staleAt', { time: formatSince(snapshot.refreshedAt, now, locale) })),
      h('button', { type: 'button', className: 'yapa-link', onClick: retry }, translate('retry')),
    ));
  }
  if (taskError && tasksEnabled) {
    nodes.unshift(h('div', { className: 'yapa-notice', key: 'task-error' },
      h('span', null, taskError),
    ));
  }

  return panel(nodes);
}

/** The selected task's details, rendered above the composer in that Session. */
export function YapaTaskDock(props: any): any {
  const { translate, locale } = useYapaTranslation(props);
  const sessionId = typeof props.sessionId === 'string' ? props.sessionId : undefined;
  const card = useTaskCard(sessionId);
  const tasksEnabled = useTasksEnabled();
  const useSessions = typeof props.useSessions === 'function'
    ? props.useSessions
    : (_selector: (snapshot: any) => any) => undefined;
  const originSessionTitle = useSessions((snapshot: any) => {
    const originId = card?.task.createdBySession;
    const title = originId ? snapshot?.projectionsBySession?.[originId]?.values?.title : undefined;
    return typeof title === 'string' && title ? title : undefined;
  });
  const [busy, setBusy] = React.useState(null as string | null);
  const [error, setError] = React.useState(null as string | null);
  const [specContent, setSpecContent] = React.useState('');
  const [specEvidence, setSpecEvidence] = React.useState('');
  const [specRevision, setSpecRevision] = React.useState(undefined as string | undefined);
  const [specLoading, setSpecLoading] = React.useState(false);
  const specApprovalAvailable = !!card?.task.specChangeRequest
    && card.task.status !== 'complete'
    && !card.task.specChangeRequest.publishedRevisionId;

  React.useEffect(() => {
    setError(null);
  }, [sessionId, card?.task.id]);

  React.useEffect(() => {
    if (!specApprovalAvailable || !card || !sessionId) {
      setSpecContent('');
      setSpecEvidence('');
      setSpecRevision(undefined);
      setSpecLoading(false);
      return undefined;
    }
    const loadSpec = props.taskActions?.loadSpec;
    if (typeof loadSpec !== 'function') {
      setSpecLoading(false);
      setError(translate('tasks.spec.unavailable'));
      return undefined;
    }
    let alive = true;
    setSpecLoading(true);
    setError(null);
    setSpecRevision(undefined);
    setSpecEvidence(`Approved in DSH for spec-change request ${card.task.id}.`);
    loadSpec(card.collection).then((spec: any) => {
      if (!alive) return;
      if (!spec) {
        setSpecContent('');
        setError(translate('tasks.spec.noSpec'));
        return;
      }
      setSpecContent(typeof spec.content === 'string' ? spec.content : '');
      setSpecRevision(typeof spec.revision === 'string' ? spec.revision : undefined);
    }).catch(() => {
      if (alive) setError(translate('tasks.spec.loadFailed'));
    }).finally(() => {
      if (alive) setSpecLoading(false);
    });
    return () => { alive = false; };
  }, [sessionId, card?.task.id, card?.collection, specApprovalAvailable]);

  if (!sessionId || !card || !tasksEnabled) return null;

  const now = Date.now();
  const lines = taskDetailLines(card.task, card.collection, now, locale, translate, {
    originSessionTitle,
  });
  const action = taskCardAction(card.task);
  const specBlocked = (action === 'review' || action === 'blocked') && card.task.specAdmission?.ready === false;
  const specCheckOnStart = action === 'start'
    && card.task.specAdmission?.ready === false
    && card.task.specGate?.nextActor === 'agent';
  const missingReady = action === 'review' ? (card.task.missingDefinitionOfReady ?? []) : [];
  const missingReadyLabels = missingReady.map(field => taskFieldLabel(field, translate));
  const specBlockedText = specBlocked && card.task.specGate
    ? translate('tasks.review.specBlocked', {
      gate: card.task.specGate.kind,
      reason: card.task.specGate.reason,
      actor: card.task.specGate.nextActor,
    })
    : undefined;
  const runAction = (kind: 'start' | 'review', target: 'current' | 'new'): void => {
    if (busy) return;
    const actions = props.taskActions;
    if (!actions || typeof actions[kind] !== 'function') {
      setError(translate('tasks.start.unavailable'));
      return;
    }
    const prompt = kind === 'review'
      ? taskReviewPrompt(card.task.id)
      : taskStartPrompt(card.task, card.collection, approvedTaskDetailLines(lines, translate));
    const request: TaskStartRequest = {
      taskId: card.task.id,
      collection: card.collection,
      currentSessionId: sessionId,
      ...(card.workspaceId ? { workspaceId: card.workspaceId } : {}),
      target,
      prompt,
    };
    setBusy(`${kind}-${target}`);
    setError(null);
    const operation = kind === 'review' ? actions.review(request) : actions.start(request);
    operation.then(() => {
      clearTaskCard(sessionId);
      if (kind === 'start') notifyTaskStatusChanged();
    }).catch((actionError: unknown) => {
      setError(kind === 'review'
        ? taskReviewErrorMessage(actionError, translate)
        : taskStartErrorMessage(actionError, translate));
    }).finally(() => {
      setBusy(null);
    });
  };
  const runDecision = (decision: 'accept' | 'reject'): void => {
    if (busy) return;
    const actions = props.taskActions;
    if (!actions || typeof actions.decide !== 'function') {
      setError(translate('tasks.start.unavailable'));
      return;
    }
    setBusy(decision);
    setError(null);
    actions.decide({
      taskId: card.task.id,
      collection: card.collection,
      currentSessionId: sessionId,
      decision,
    }).then(() => {
      clearTaskCard(sessionId);
      notifyTaskStatusChanged();
    }).catch((actionError: unknown) => {
      setError(taskDecisionErrorMessage(actionError, translate));
    }).finally(() => {
      setBusy(null);
    });
  };
  const runSpecApproval = (): void => {
    if (busy) return;
    const actions = props.taskActions;
    if (!actions || typeof actions.approveSpec !== 'function') {
      setError(translate('tasks.spec.unavailable'));
      return;
    }
    if (!specRevision) {
      setError(translate('tasks.spec.loadFailed'));
      return;
    }
    if (!specContent.trim() || !specEvidence.trim()) {
      setError(translate('tasks.spec.required'));
      return;
    }
    setBusy('approve-spec');
    setError(null);
    actions.approveSpec({
      taskId: card.task.id,
      collection: card.collection,
      expectedRevision: specRevision,
      content: specContent,
      evidence: specEvidence.trim(),
    }).then(() => {
      clearTaskCard(sessionId);
      notifyTaskStatusChanged();
    }).catch((actionError: unknown) => {
      setError(taskSpecApprovalErrorMessage(actionError, translate));
    }).finally(() => {
      setBusy(null);
    });
  };
  const dismiss = (): void => {
    if (busy) return;
    clearTaskCard(sessionId);
  };

  const headingKey = action === 'spec'
    ? 'tasks.spec.heading'
    : action === 'review'
      ? 'tasks.review.question'
      : action === 'blocked'
        ? 'tasks.card.blockedHeading'
        : action === 'start'
          ? 'tasks.start.question'
          : card.task.status === 'verifying'
            ? 'tasks.start.notStartable'
            : 'tasks.card.heading';
  const noteKey = action === 'spec'
    ? 'tasks.spec.note'
    : action === 'review'
      ? 'tasks.review.note'
      : action === 'start'
        ? 'tasks.start.actionNote'
        : card.task.status === 'verifying'
          ? 'tasks.start.verifying'
          : undefined;
  const actionButtons: any[] = [];
  if (action === 'review') {
    if (!specBlocked) {
      actionButtons.push(h('button', {
        type: 'button',
        key: 'accept',
        className: 'yapa-task-approval-begin',
        disabled: busy !== null || missingReady.length > 0,
        title: missingReady.length > 0 ? translate('tasks.review.notReady') : undefined,
        onClick: () => runDecision('accept'),
      }, translate(busy === 'accept' ? 'tasks.review.accepting' : 'tasks.review.accept')));
    }
    actionButtons.push(
      h('button', {
        type: 'button',
        key: 'reject',
        className: 'yapa-task-approval-cancel',
        disabled: busy !== null,
        onClick: () => runDecision('reject'),
      }, translate(busy === 'reject' ? 'tasks.review.rejecting' : 'tasks.review.reject')),
      h('button', {
        type: 'button',
        key: 'review-here',
        className: 'yapa-task-approval-cancel',
        disabled: busy !== null,
        onClick: () => runAction('review', 'current'),
      }, translate(busy === 'review-current' ? 'tasks.review.starting' : 'tasks.review.here')),
      h('button', {
        type: 'button',
        key: 'review-new',
        className: 'yapa-task-approval-cancel',
        disabled: busy !== null,
        onClick: () => runAction('review', 'new'),
      }, translate(busy === 'review-new' ? 'tasks.review.starting' : 'tasks.review.new')),
    );
  } else if (action === 'spec') {
    actionButtons.push(
      h('button', {
        type: 'button',
        key: 'approve-spec',
        className: 'yapa-task-approval-begin',
        disabled: busy !== null || specLoading || !specRevision || !specContent.trim() || !specEvidence.trim(),
        onClick: runSpecApproval,
      }, translate(busy === 'approve-spec' ? 'tasks.spec.approving' : 'tasks.spec.approve')),
    );
  } else if (action === 'start') {
    actionButtons.push(
      h('button', {
        type: 'button',
        key: 'start-here',
        className: 'yapa-task-approval-begin',
        disabled: busy !== null,
        onClick: () => runAction('start', 'current'),
      }, translate(busy === 'start-current' ? 'tasks.start.starting' : 'tasks.start.hereAction')),
      h('button', {
        type: 'button',
        key: 'start-new',
        className: 'yapa-task-approval-cancel',
        disabled: busy !== null,
        onClick: () => runAction('start', 'new'),
      }, translate(busy === 'start-new' ? 'tasks.start.starting' : 'tasks.start.newAction')),
    );
  }
  actionButtons.push(h('button', {
    type: 'button',
    key: 'dismiss',
    className: 'yapa-task-approval-cancel',
    disabled: busy !== null,
    onClick: dismiss,
  }, translate(action === 'review'
    ? 'tasks.review.close'
    : action === 'spec'
      ? 'tasks.spec.close'
      : 'tasks.start.cancel')));

  const style = h('style', { key: 'style' }, CSS);
  const cardNode = h('section', {
    className: 'yapa-task-approval yapa-task-approval-dock',
    key: 'card',
    role: 'region',
    'aria-label': translate('tasks.card.aria'),
  }, [
    h('div', { className: 'yapa-task-approval-head', key: 'head' }, [
      h('span', { className: 'yapa-task-approval-question', key: 'question' },
        translate(headingKey)),
    ]),
    h('div', { className: 'yapa-task-approval-task', key: 'task' }, card.task.title),
    h('dl', { className: 'yapa-task-approval-details', key: 'details' },
      lines.flatMap(line => [
        h('dt', { key: `${line.key}-label` }, line.label),
        h('dd', { key: `${line.key}-value` }, line.value),
      ])),
    action === 'spec'
      ? h('div', { className: 'yapa-task-approval-spec', key: 'spec-form' }, [
        specLoading
          ? h('p', { className: 'yapa-task-approval-note', key: 'spec-loading' }, translate('tasks.spec.loading'))
          : null,
        specRevision
          ? h('p', { className: 'yapa-task-approval-note', key: 'spec-revision' }, `${translate('tasks.detail.specRevision')}: ${specRevision}`)
          : null,
        h('label', { key: 'content-label', htmlFor: `yapa-spec-content-${sessionId}` }, translate('tasks.spec.contentLabel')),
        h('textarea', {
          id: `yapa-spec-content-${sessionId}`,
          key: 'spec-content',
          value: specContent,
          rows: 8,
          disabled: busy !== null || specLoading,
          onChange: (event: any) => setSpecContent(String(event?.target?.value ?? '')),
        }),
        h('label', { key: 'evidence-label', htmlFor: `yapa-spec-evidence-${sessionId}` }, translate('tasks.spec.evidenceLabel')),
        h('input', {
          id: `yapa-spec-evidence-${sessionId}`,
          key: 'spec-evidence',
          type: 'text',
          value: specEvidence,
          maxLength: 2000,
          disabled: busy !== null || specLoading,
          onChange: (event: any) => setSpecEvidence(String(event?.target?.value ?? '')),
        }),
      ])
      : null,
    noteKey
      ? h('p', {
        className: action === 'none' && card.task.status === 'verifying'
          ? 'yapa-task-approval-note yapa-task-approval-blocker'
          : 'yapa-task-approval-note',
        key: 'note',
      }, translate(noteKey))
      : null,
    specBlockedText
      ? h('p', {
        className: 'yapa-task-approval-note yapa-task-approval-blocker',
        key: 'spec-blocked',
      }, specBlockedText)
      : null,
    specCheckOnStart
      ? h('p', {
        className: 'yapa-task-approval-note',
        key: 'spec-check-on-start',
      }, translate('tasks.start.specCheck'))
      : null,
    missingReady.length > 0
      ? h('p', {
        className: 'yapa-task-approval-note yapa-task-approval-blocker',
        key: 'missing-ready',
      }, translate('tasks.review.needsDor', { fields: missingReadyLabels.join(', ') }))
      : null,
    error
      ? h('p', { className: 'yapa-task-approval-error', key: 'error', role: 'alert' }, error)
      : null,
    h('div', { className: 'yapa-task-approval-actions', key: 'actions' }, actionButtons),
  ]);
  return h(React.Fragment, null, style, cardNode);
}

/** Register the section and its dictionaries. */
export function apply(ctx: any): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'yapa: dictionaries');
  const taskActions = createTaskStartActions({
    get sessions() {
      return (typeof ctx.get === 'function' ? ctx.get('sessions') : undefined) ?? ctx.sessions;
    },
    get uiWorkspace() {
      return (typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : undefined) ?? ctx.uiWorkspace;
    },
  });
  ctx.slots.inject('conversation.session.panel.section', () => ctx.slots.register({
    name: 'conversation.session.panel.section',
    id: 'yapa',
    order: 150,
    label: () => ctx.locale.bind(NS)('section.title'),
    locale: NS,
    inject: () => ({ hooks: { locale: ctx.locale }, taskActions }),
  }, YapaSection));
  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock',
    id: 'yapa-task-card',
    order: 30,
    locale: NS,
    inject: () => ({ taskActions }),
  }, YapaTaskDock));
  ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
    name: 'plugins.bundle.config',
    key: '@vuldin/yapa',
    locale: NS,
  }, YapaSettings));
}
