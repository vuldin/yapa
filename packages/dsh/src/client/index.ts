/** Browser half: the YAPA section in the DSH Session panel. */
import type { YapaStatusSnapshot, YapaTaskListKey, YapaTaskListPage, YapaTaskView } from '../status-types.js';
import {
  collectionView,
  formatSince,
  nestTasksByParent,
  priorityGlyph,
  showSyncRow,
  syncView,
  taskMeta,
  taskIdColumnChars,
  taskParentReference,
  taskUiEnabled,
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
  loadActiveSpec,
  startRunsSpecCheck,
  taskCardAction,
  taskDecisionErrorMessage,
  taskStartErrorMessage,
  taskReviewErrorMessage,
  taskSpecApprovalErrorMessage,
  workspaceForSession,
  type ActiveSpecView,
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
import {
  getTaskCardProposalIds,
  notifyProposalRemoved,
  setTaskCardProposalIds,
  subscribeProposalRemoved,
  subscribeTaskCardProposals,
} from './spec-proposal-store.js';
import {
  anySpecViewDirty,
  clearSpecView,
  getSpecView,
  saveSpecEdit,
  setSpecView,
  specViewDirty,
  specRevisionLine,
  subscribeSpecView,
  updateSpecView,
  type SpecViewState,
} from './spec-view-store.js';
import { parseMarkdown, type MdInline } from './markdown.js';
import { changedHunks, diffLines, diffStats, readProposalMeta, specDecisionMessage, wordSpansFor, type DiffLine, type DiffSpan, type PendingSpecProposal } from './spec-diff.js';
import { requestSpecDecision } from './spec-approval.js';
import {
  confirmSpecApprovalCompletion,
  notifySpecApprovalCompleted,
  notifySpecApprovalFailure,
  type SpecAgentNotifier,
} from './spec-approval-notify.js';
import { specSectionViews, type SpecSectionView } from './spec-sections.js';

// The module loader provides the baseline React through this factory require.
// Keeping it as a runtime require avoids a Harness Client package import.
const React: any = require('react');
const h = React.createElement;

export const inject = ['slots', 'locale'];

const POLL_MS = 30_000;
/** Entries per page in each open-task action list. */
const TASK_PAGE_SIZE = 15;
const TASK_LIST_KEYS: readonly YapaTaskListKey[] = [
  'needsHuman', 'ready',
];
const TASK_LIST_HEADINGS: Record<YapaTaskListKey, string> = {
  needsHuman: 'tasks.needsHumanCount',
  ready: 'tasks.readyCount',
};
const TASK_LIST_PAGE_PARAM: Record<YapaTaskListKey, string> = {
  needsHuman: 'needsPage',
  ready: 'readyPage',
};
const emptyTaskPages = (): Record<YapaTaskListKey, number> => ({
  needsHuman: 1, ready: 1,
});
/** The four open lifecycle stages a task row marks; closed is never listed. */
const OPEN_TASK_STAGES: readonly string[] = ['intake', 'ready', 'in_progress', 'verifying'];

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
.yapa-task-wait { font-size: 11px; line-height: 15px; color: var(--dsw-alias-label-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.yapa-task-children { margin-left: 10px; padding-left: 10px; border-left: 1px solid var(--dsw-alias-border-l2); }
.yapa-task-meta-line { display: grid; grid-template-columns: 16px auto minmax(0, 1fr); align-items: center; gap: 4px 8px; min-width: 0; min-height: 17px; }
.yapa-task-priority { display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 17px; font-size: 12px; line-height: 17px; font-weight: 600; color: var(--dsw-alias-label-secondary); }
.yapa-task-id { display: inline-block; min-width: 0; padding: 0; border: 0; background: transparent; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; line-height: 17px; color: var(--dsw-alias-label-secondary); white-space: nowrap; text-align: start; }
.yapa-task-id-button { cursor: pointer; text-decoration: underline; text-underline-offset: 2px; }
.yapa-task-id-button:hover { color: var(--dsw-alias-brand-primary); }
.yapa-task-id-button:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; border-radius: 2px; }
.yapa-task-id-button:disabled { opacity: .5; cursor: default; }
.yapa-task-id-cell { display: inline-flex; align-items: center; gap: 4px; min-width: 0; }
.yapa-task-stages { display: inline-flex; align-items: center; gap: 1px; color: var(--dsw-alias-label-secondary); font-family: ui-sans-serif, system-ui, sans-serif; font-size: 10px; line-height: 15px; white-space: nowrap; }
.yapa-task-stage { opacity: .5; }
.yapa-task-stage-current { opacity: 1; }
.yapa-task-stage-filled { opacity: 1; }
.yapa-task-auto { padding: 0 4px; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); color: var(--dsw-alias-label-secondary); font-size: 10px; line-height: 15px; letter-spacing: .04em; text-transform: uppercase; white-space: nowrap; }
.yapa-task-claim { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; line-height: 17px; color: var(--dsw-alias-label-secondary); }
.yapa-task-actions { display: inline-flex; align-items: center; justify-self: stretch; gap: 4px; width: 100%; min-width: 0; padding: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 17px; white-space: nowrap; }
.yapa-task-actions .yapa-task-claim { flex: 1 1 auto; }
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
.yapa-pager { display: flex; gap: 10px; align-items: center; font-size: 12px; line-height: 17px; color: var(--dsw-alias-label-secondary); padding: 2px 0 4px; }
.yapa-pager .yapa-link:disabled { opacity: .45; cursor: default; }
.yapa-more { font-size: 12px; line-height: 17px; color: var(--dsw-alias-label-secondary); padding: 2px 0; }
.yapa-toggle { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 28px; padding: 0; margin: 0; border: 0; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-secondary); font: var(--dsw-font-xs-13); line-height: 17px; cursor: pointer; text-align: start; }
.yapa-toggle:hover { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.yapa-toggle:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-brand-primary)); outline-offset: -2px; }
.yapa-state-toggle { padding: 8px 0 2px; font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.yapa-chevron { flex: none; width: 16px; height: 16px; display: block; }
.yapa-notice { display: flex; align-items: center; gap: 8px; min-height: 28px; font-size: 12px; line-height: 17px; color: var(--dsw-alias-state-warn-primary); }
.yapa-link { display: inline-flex; align-items: center; min-height: 28px; padding: 0; border: 0; background: transparent; color: var(--dsw-alias-brand-primary); font: inherit; cursor: pointer; text-decoration: underline; }
.yapa-link:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; border-radius: 2px; }
.yapa-link:disabled { opacity: .6; cursor: default; }
.yapa-spec-row-value { display: flex; align-items: center; gap: 8px; min-width: 0; }
.yapa-spec-changes { display: inline-flex; align-items: center; gap: 4px; min-width: 0; }
.yapa-spec-changes-label { color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.yapa-spec-changes-id { min-height: 0; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }
.yapa-spec-view { display: flex; flex-direction: column; gap: 6px; margin: 2px 0 8px; padding: 10px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); }
.yapa-spec-view-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.yapa-spec-view-title { font: var(--dsw-font-xs-13); font-weight: 600; color: var(--dsw-alias-label-primary); }
.yapa-spec-view-meta { font-size: 12px; line-height: 17px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.yapa-spec-view-body { margin: 0; max-height: min(420px, 45vh); overflow: auto; padding: 8px; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; line-height: 18px; white-space: pre-wrap; word-break: break-word; }
.yapa-spec-view-body.yapa-md { padding: 4px 14px; font: var(--dsw-font-xs-13); line-height: 20px; white-space: normal; }
.yapa-md h1, .yapa-md h2, .yapa-md h3, .yapa-md h4, .yapa-md h5, .yapa-md h6 { margin: 14px 0 6px; line-height: 1.3; color: var(--dsw-alias-label-primary); }
.yapa-md h1 { font-size: 18px; } .yapa-md h2 { font-size: 16px; } .yapa-md h3 { font-size: 14px; } .yapa-md h4, .yapa-md h5, .yapa-md h6 { font-size: 13px; }
.yapa-md p, .yapa-md ul, .yapa-md ol, .yapa-md blockquote { margin: 0 0 8px; }
.yapa-md ul, .yapa-md ol { padding-left: 20px; }
.yapa-md blockquote { padding-left: 10px; border-left: 3px solid var(--dsw-alias-border-l2); color: var(--dsw-alias-label-secondary); }
.yapa-md code { padding: 0 3px; border-radius: 3px; background: var(--dsw-alias-bg-layer-2); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
.yapa-md pre { margin: 0 0 8px; padding: 8px; overflow: auto; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-2); }
.yapa-md pre code { padding: 0; background: transparent; }
.yapa-md hr { border: 0; border-top: 1px solid var(--dsw-alias-border-l2); margin: 12px 0; }
.yapa-md a { color: var(--dsw-alias-brand-primary); }
.yapa-md-authority { margin-left: 8px; padding: 0 6px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 999px; font-size: 11px; font-weight: 400; color: var(--dsw-alias-label-secondary); vertical-align: middle; }
.yapa-spec-view-tools { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; justify-content: flex-end; }
.yapa-spec-tabs { display: inline-flex; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); overflow: hidden; }
.yapa-spec-tab { min-height: 26px; padding: 2px 10px; border: 0; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; cursor: pointer; }
.yapa-spec-tab + .yapa-spec-tab { border-left: 1px solid var(--dsw-alias-border-l2); }
.yapa-spec-tab-active { background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font-weight: 600; }
.yapa-spec-tab:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -2px; }
.yapa-spec-dirty { font-size: 12px; color: var(--dsw-alias-state-warn-primary); }
.yapa-spec-view-editor { width: 100%; box-sizing: border-box; min-height: min(420px, 45vh); padding: 8px; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; line-height: 18px; resize: vertical; }
.yapa-spec-view-foot { display: flex; justify-content: flex-end; gap: 8px; }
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

function useSpecView(sessionId: string | undefined): SpecViewState | undefined {
  const [view, setView] = React.useState(() => getSpecView(sessionId));
  React.useEffect(() => {
    if (!sessionId) {
      setView(undefined);
      return undefined;
    }
    setView(getSpecView(sessionId));
    return subscribeSpecView(sessionId, () => setView(getSpecView(sessionId)));
  }, [sessionId]);
  return view;
}

function useTaskCardProposalIds(sessionId: string | undefined): ReadonlySet<string> {
  const [ids, setIds] = React.useState(() => getTaskCardProposalIds(sessionId));
  React.useEffect(() => {
    setIds(getTaskCardProposalIds(sessionId));
    if (!sessionId) return undefined;
    return subscribeTaskCardProposals(sessionId, () => setIds(getTaskCardProposalIds(sessionId)));
  }, [sessionId]);
  return ids;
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
  // The open-task lists start collapsed in every session.
  const [openLists, setOpenLists] = React.useState({} as Partial<Record<YapaTaskListKey, boolean>>);
  const [pages, setPages] = React.useState(emptyTaskPages);
  const pagesRef = React.useRef(pages);
  pagesRef.current = pages;
  const [opening, setOpening] = React.useState(false);
  const [taskError, setTaskError] = React.useState(null as string | null);
  const [specLoading, setSpecLoading] = React.useState(false);
  const [specNotice, setSpecNotice] = React.useState(null as string | null);
  const shownSpec = useSpecView(sessionId);
  const currentSession = React.useRef(sessionId);
  currentSession.current = sessionId;
  const loadRef = React.useRef(null);
  const statusRevision = useTaskStatusRevision();
  const seenStatusRevision = React.useRef(statusRevision);
  const goToPage = (list: YapaTaskListKey, page: number): void => {
    const next = { ...pagesRef.current, [list]: Math.max(1, page) };
    pagesRef.current = next;
    setPages(next);
    const load = loadRef.current;
    if (typeof load === 'function') load();
  };
  React.useEffect(() => {
    setOpening(false);
    setTaskError(null);
    setSpecLoading(false);
    setSpecNotice(null);
    pagesRef.current = emptyTaskPages();
    setPages(pagesRef.current);
    setOpenLists({});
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
      for (const key of TASK_LIST_KEYS) query.set(TASK_LIST_PAGE_PARAM[key], String(pagesRef.current[key]));
      query.set('pageSize', String(TASK_PAGE_SIZE));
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
          // The Host clamps a page past the end of a shrunken list; follow it.
          const served = emptyTaskPages();
          for (const key of TASK_LIST_KEYS) served[key] = Number(body.lists?.[key]?.page) || 1;
          if (body.lists && TASK_LIST_KEYS.some(key => served[key] !== pagesRef.current[key])) {
            pagesRef.current = served;
            setPages(served);
          }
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
  const listEntries = TASK_LIST_KEYS.flatMap(key => snapshot.lists?.[key]?.entries ?? []);
  const taskIdChars = taskIdColumnChars([
    ...snapshot.claimed.tasks,
    ...listEntries.flatMap(entry => [entry.task, ...(entry.children ?? [])]),
  ]);
  const panelTasks = new Map<string, YapaTaskView>();
  const rememberTasks = (tasks: readonly YapaTaskView[] | undefined): void => {
    for (const task of tasks ?? []) panelTasks.set(task.id, task);
  };
  rememberTasks(snapshot.claimed.tasks);
  for (const entry of listEntries) {
    rememberTasks([entry.task]);
    rememberTasks(entry.children);
  }
  type TaskGroupKey = 'claimed' | 'open' | 'parent';
  const renderTaskTrees = (group: TaskGroupKey, roots: readonly TaskTreeRow[], autoBadge = false): any[] => {
    const renderNode = (node: TaskTreeRow, depth: number): any[] => {
      const task = node.task;
      const taskMetaText = group === 'claimed'
        ? taskMeta(task, group, now, locale, translate, { includePriority: false, includeId: false })
        : group === 'parent'
          // In the tree, a claimed row names its holder ("you (this
          // session)"), so the session's claimed child stands out.
          ? taskMeta(task, 'open', now, locale, translate, {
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
      const taskIdNode = canExpand
        ? h('button', {
          type: 'button',
          key: 'id',
          className: 'yapa-task-id yapa-task-id-button',
          style: { width: `${taskIdChars}ch` },
          disabled: opening,
          title: translate('tasks.start.openTitle', { id: task.id }),
          'aria-label': translate('tasks.start.openTitle', { id: task.id }),
          onClick: () => showTask(task),
        }, task.id)
        : h('span', {
          className: 'yapa-task-id',
          key: 'id',
          style: { width: `${taskIdChars}ch` },
          title: task.id,
        }, task.id);
      const autoMark = autoBadge && task.tags?.includes('auto')
        ? h('span', {
          className: 'yapa-task-auto',
          key: 'auto',
          title: translate('tasks.autoHint'),
        }, translate('tasks.autoBadge'))
        : null;
      const openStageIndex = OPEN_TASK_STAGES.indexOf(task.status);
      const stageLabel = translate(`taskStatus.${task.status}`);
      const stageAria = translate('tasks.stageAria', { stage: stageLabel, position: openStageIndex + 1 });
      const stageMarks = openStageIndex >= 0
        ? h('span', {
          className: 'yapa-task-stages',
          key: 'stages',
          role: 'img',
          'aria-label': stageAria,
          title: stageAria,
        }, OPEN_TASK_STAGES.map((stage, index) => h('span', {
          className: index === openStageIndex
            ? 'yapa-task-stage yapa-task-stage-current'
            : index < openStageIndex
              ? 'yapa-task-stage yapa-task-stage-filled'
              : 'yapa-task-stage',
          key: stage,
          'aria-hidden': true,
        }, index <= openStageIndex ? '◼' : '□')))
        : null;
      const idCell = h('span', { className: 'yapa-task-id-cell', key: 'id-cell' }, [taskIdNode, stageMarks, autoMark]);
      const tail = group === 'claimed' || group === 'parent'
        ? h('span', { className: 'yapa-task-actions', key: 'actions' },
          h('span', { className: 'yapa-task-claim', key: 'claim', title: taskMetaText }, taskMetaText))
        : null;
      const waitNode = task.waitReason && !task.program
        ? h('div', { className: 'yapa-task-wait', key: 'wait', title: task.waitReason },
          translate('tasks.waiting', { reason: task.waitReason }))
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
        waitNode,
        h('div', { className: 'yapa-task-meta-line', key: 'meta-line' }, [
          priorityNode,
          idCell,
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

  // Open the collection's active project spec, read-only, above the composer.
  const specCollection = snapshot.scopeKnown !== false && snapshot.scope?.collection && !snapshot.scope.ambiguous
    ? snapshot.scope.collection
    : undefined;
  if (specCollection) {
    const specShown = shownSpec?.collection === specCollection;
    const toggleSpec = (): void => {
      if (specLoading) return;
      const requestedSession = sessionId!;
      if (specShown) {
        if (specViewDirty(shownSpec)
          && !confirmDiscardSpecEdit(translate('spec.discardConfirm', { collection: specCollection }))) return;
        clearSpecView(requestedSession);
        setSpecNotice(null);
        return;
      }
      if (specViewDirty(shownSpec)
        && !confirmDiscardSpecEdit(translate('spec.discardConfirm', { collection: shownSpec!.collection }))) return;
      setSpecNotice(null);
      setSpecLoading(true);
      const read = props.taskActions?.loadSpec ?? loadActiveSpec;
      read(specCollection).then(spec => {
        if (currentSession.current !== requestedSession) return;
        if (!spec) {
          clearSpecView(requestedSession);
          setSpecNotice(translate('spec.none', { collection: specCollection }));
          return;
        }
        setSpecView(requestedSession, { collection: specCollection, spec });
      }).catch((error: unknown) => {
        if (currentSession.current !== requestedSession) return;
        setSpecNotice(translate('spec.failed', {
          collection: specCollection,
          error: error instanceof Error && error.message ? error.message : String(error),
        }));
      }).finally(() => {
        if (currentSession.current === requestedSession) setSpecLoading(false);
      });
    };
    const specLabel = translate(specLoading ? 'spec.opening' : specShown ? 'spec.hide' : 'spec.open');
    const specChanges = tasksEnabled && typeof snapshot.specChangeBatch?.id === 'string'
      && snapshot.specChangeBatch.specChangeBatch?.target === `project:${specCollection}`
      ? snapshot.specChangeBatch
      : undefined;
    nodes.push(row('spec', translate('status.spec'), h('span', { className: 'yapa-spec-row-value' },
      h('button', {
        type: 'button',
        className: 'yapa-link',
        key: 'spec-open',
        disabled: specLoading,
        'aria-pressed': String(specShown),
        title: translate('spec.openTitle', { collection: specCollection }),
        onClick: toggleSpec,
      }, specLabel),
      specChanges
        ? h('span', { className: 'yapa-spec-changes', key: 'spec-changes' },
          h('span', { className: 'yapa-spec-changes-label', key: 'label' }, translate('spec.changesLabel')),
          h('button', {
            type: 'button',
            className: 'yapa-link yapa-spec-changes-id',
            key: 'id',
            disabled: opening,
            title: translate('spec.changesTitle', { id: specChanges.id }),
            'aria-label': translate('spec.changesTitle', { id: specChanges.id }),
            onClick: () => showTask(specChanges),
          }, specChanges.id))
        : null,
    ), specNotice ?? undefined));
  }

  if (tasksEnabled) {
    // Defensive filter: a stale Host may still include claims held by other
    // Sessions. The panel only ever shows the claims held by this Session.
    const claimedTasks = snapshot.claimed.tasks.filter(task =>
      task.claim?.mine === true || task.claim?.kind === 'mine');
    const claimedIds = new Set(claimedTasks.map(task => task.id));
    const claimedCount = claimedTasks.length;
    const lists = snapshot.lists;
    const chevron = (open: boolean) => h('svg', {
      className: 'yapa-chevron', width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true, key: 'chevron',
    }, h('path', {
      d: open ? 'M4 6l4 4 4-4' : 'M6 4l4 4-4 4',
      stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round',
    }));
    const renderList = (key: YapaTaskListKey, page: YapaTaskListPage): void => {
      const open = !!openLists[key];
      const toggle = (): void => {
        setOpenLists((prev: Partial<Record<YapaTaskListKey, boolean>>) => ({ ...prev, [key]: !prev[key] }));
      };
      nodes.push(h('button', {
        type: 'button', className: 'yapa-toggle', key: `${key}-toggle`, 'aria-expanded': String(open), onClick: toggle,
      }, [chevron(open), h('span', { key: 'label' }, translate(TASK_LIST_HEADINGS[key], { count: page.taskCount }))]));
      if (!open) return;
      for (const entry of page.entries) {
        const tree: TaskTreeRow = { task: entry.task, children: (entry.children ?? []).map(child => ({ task: child, children: [] })) };
        nodes.push(...renderTaskTrees(entry.children?.length ? 'parent' : 'open', [tree], key === 'ready').map((node: any, i: number) =>
          h(React.Fragment, { key: `${key}-${entry.task.id}-${i}` }, node)));
      }
      if (page.pages > 1) {
        nodes.push(h('div', { className: 'yapa-pager', key: `${key}-pager` }, [
          h('button', {
            type: 'button', className: 'yapa-link', key: 'prev', disabled: page.page <= 1,
            onClick: () => goToPage(key, page.page - 1),
          }, translate('tasks.prevPage')),
          h('span', { key: 'where' }, translate('tasks.pageOf', { page: page.page, pages: page.pages })),
          h('button', {
            type: 'button', className: 'yapa-link', key: 'next', disabled: page.page >= page.pages,
            onClick: () => goToPage(key, page.page + 1),
          }, translate('tasks.nextPage')),
        ]));
      }
    };
    if (!snapshot.tasksKnown) {
      nodes.push(h('div', { className: 'yapa-group yapa-muted', key: 'tasks-unavailable' }, translate('tasks.unavailable')));
    } else {
      // Order: Claimed by this session, then the two action-based lists.
      if (claimedCount > 0) {
        nodes.push(h('div', { className: 'yapa-group', key: 'claimed-heading' },
          translate('tasks.claimedCount', { count: claimedCount })));
        nodes.push(...taskNodes('claimed', claimedTasks));
      }
      if (snapshot.taskListsKnown === false) {
        nodes.push(h('div', { className: 'yapa-group yapa-muted', key: 'lists-unavailable' },
          translate('tasks.listsUnavailable')));
      } else {
        for (const key of TASK_LIST_KEYS) {
          const page = lists?.[key];
          if (page && page.total > 0) renderList(key, page);
        }
        if (claimedCount === 0 && TASK_LIST_KEYS.every(key => !(lists?.[key]?.total))) {
          nodes.push(h('div', { className: 'yapa-group yapa-muted', key: 'no-open' }, translate('tasks.noOpen')));
        }
      }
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
  const notify = typeof props.taskActions?.notify === 'function'
    ? props.taskActions.notify as SpecAgentNotifier
    : undefined;
  const card = useTaskCard(sessionId);
  const tasksEnabled = useTasksEnabled();
  const cardAction = card ? taskCardAction(card.task) : undefined;
  const specTask = cardAction === 'spec';
  const [pendingProposals, dropPendingProposal, refreshPendingProposals] = usePendingSpecProposals(
    specTask ? sessionId : undefined,
    specTask ? card?.task.id : undefined,
  );
  const specDecisionInFlight = React.useRef(false);
  const observedApprovals = React.useRef(new Map<string, {
    proposal: PendingSpecProposal;
    approval: NonNullable<PendingSpecProposal['approval']>;
  }>());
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
  const [activeSpec, setActiveSpec] = React.useState(null as ActiveSpecView | null);
  const [manualSpecForm, setManualSpecForm] = React.useState(false);
  const specApprovalAvailable = !!card?.task.specChangeRequest
    && card.task.status !== 'closed'
    && !card.task.specChangeRequest.publishedRevisionId;
  const savedSpecChangeText = card?.task.specChangeRequest?.proposedChange?.trim()
    || card?.task.specChangeBatch?.briefText?.trim()
    || card?.task.notes?.trim()
    || card?.task.title?.trim()
    || '';
  const [specChangeText, setSpecChangeText] = React.useState(savedSpecChangeText);
  const [showSpecDiff, setShowSpecDiff] = React.useState(false);
  const [generatedProposal, setGeneratedProposal] = React.useState(null as PendingSpecProposal | null);
  const [awaitingSpecDiff, setAwaitingSpecDiff] = React.useState(null as string[] | null);
  const matchingGenerated = generatedProposal
    && cardAction === 'spec' && card
    && generatedProposal.requestId === card.task.id
    && generatedProposal.collection === card.collection
    ? generatedProposal
    : undefined;
  const specProposal = cardAction === 'spec' && card
    ? (matchingGenerated
      ? pendingProposals.find(p => p.id === matchingGenerated.id) ?? matchingGenerated
      : pendingProposals.find(p => p.requestId === card.task.id && p.collection === card.collection))
    : undefined;
  // The task card claims a proposal only while its View Diff is open here.
  // Pending and approved proposals otherwise belong to the composer dock; the
  // card never reads the dock's ownership, so neither surface can claim and
  // release the same proposal in a loop.
  const ownSpecProposalId = specProposal && showSpecDiff ? specProposal.id : undefined;

  React.useEffect(() => {
    setError(null);
    setManualSpecForm(false);
    setActiveSpec(null);
    setShowSpecDiff(false);
    setGeneratedProposal(null);
    setAwaitingSpecDiff(null);
    setSpecChangeText(card?.task.specChangeRequest?.proposedChange?.trim()
      || card?.task.specChangeBatch?.briefText?.trim()
      || card?.task.notes?.trim()
      || card?.task.title?.trim()
      || '');
  }, [sessionId, card?.task.id]);

  React.useEffect(() => {
    if (!awaitingSpecDiff || !card) return;
    const fresh = pendingProposals.find(p => p.requestId === card.task.id
      && p.collection === card.collection
      && !awaitingSpecDiff.includes(p.id));
    if (fresh) {
      setAwaitingSpecDiff(null);
      setShowSpecDiff(true);
    }
  }, [pendingProposals, awaitingSpecDiff, card?.task.id, card?.collection]);

  React.useEffect(() => {
    if (!sessionId || !card) return undefined;
    return subscribeProposalRemoved(sessionId, (id: string) => {
      dropPendingProposal(id);
      if (generatedProposal?.id === id) {
        setGeneratedProposal(null);
        setShowSpecDiff(false);
      } else if (pendingProposals.some(p => p.id === id)) {
        setShowSpecDiff(false);
      }
    });
  }, [sessionId, card?.task.id, generatedProposal, pendingProposals]);

  React.useEffect(() => {
    const present = new Set(pendingProposals.map(p => p.id));
    for (const [id, record] of [...observedApprovals.current]) {
      if (present.has(id)) continue;
      observedApprovals.current.delete(id);
      if (!sessionId) continue;
      // The agent learns about completion here, or in the action handler if
      // the proposal vanished before a poll observed the approval. Both paths
      // share the one-notification guard.
      void confirmSpecApprovalCompletion(record.proposal, notify, sessionId);
      if (specDecisionInFlight.current) continue;
      if (card?.task.id !== record.proposal.requestId) continue;
      if (generatedProposal?.id === id) setGeneratedProposal(null);
      setShowSpecDiff(false);
      clearTaskCard(sessionId);
      const decisionSession = record.proposal.sessionId ?? sessionId;
      notifyProposalRemoved(decisionSession, id);
      if (decisionSession !== sessionId) notifyProposalRemoved(sessionId, id);
      notifyTaskStatusChanged();
    }
    for (const p of pendingProposals) {
      if (p.approval) observedApprovals.current.set(p.id, { proposal: p, approval: p.approval });
    }
  }, [pendingProposals, card?.task.id, generatedProposal?.id, sessionId, notify]);

  React.useEffect(() => {
    if (!sessionId) return undefined;
    setTaskCardProposalIds(sessionId, ownSpecProposalId ? [ownSpecProposalId] : []);
    return () => setTaskCardProposalIds(sessionId, []);
  }, [sessionId, ownSpecProposalId]);

  React.useEffect(() => {
    if (!specApprovalAvailable || !card || !sessionId) {
      setSpecContent('');
      setSpecEvidence('');
      setSpecRevision(undefined);
      setActiveSpec(null);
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
    setActiveSpec(null);
    setSpecEvidence(`Approved in DSH for spec-change request ${card.task.id}.`);
    loadSpec(card.collection).then((spec: any) => {
      if (!alive) return;
      if (!spec) {
        setSpecContent('');
        setActiveSpec(null);
        setError(translate('tasks.spec.noSpec'));
        return;
      }
      setActiveSpec(spec);
      setSpecContent(typeof spec.content === 'string' ? spec.content : '');
      setSpecRevision(typeof spec.revision === 'string' ? spec.revision : undefined);
    }).catch(() => {
      if (alive) {
        setActiveSpec(null);
        setError(translate('tasks.spec.loadFailed'));
      }
    }).finally(() => {
      if (alive) setSpecLoading(false);
    });
    return () => { alive = false; };
  }, [sessionId, card?.task.id, card?.collection, specApprovalAvailable]);

  if (!sessionId || !card || !tasksEnabled) return null;

  const now = Date.now();
  const action = taskCardAction(card.task);
  const lines = taskDetailLines(card.task, card.collection, now, locale, translate, {
    originSessionTitle,
  });
  const specBlocked = (action === 'review' || action === 'blocked') && card.task.specAdmission?.ready === false;
  const specCheckOnStart = action === 'start' && startRunsSpecCheck(card.task);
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
      : taskStartPrompt(card.task, card.collection, approvedTaskDetailLines(lines, translate, {
        program: card.task.program,
        status: card.task.status === 'verifying' ? 'verifying' : 'in_progress',
      }));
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
    if (card.task.specChangeRequest?.target === 'baseline') {
      setError(translate('tasks.spec.baselineManualUnsupported'));
      return;
    }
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
      setManualSpecForm(false);
      clearTaskCard(sessionId);
      notifyTaskStatusChanged();
    }).catch((actionError: unknown) => {
      setError(taskSpecApprovalErrorMessage(actionError, translate));
    }).finally(() => {
      setBusy(null);
    });
  };
  const runViewDiff = (): void => {
    if (busy || awaitingSpecDiff) return;
    const text = specChangeText.trim();
    if (!text) {
      setError(translate('tasks.spec.proposedChangeRequired'));
      return;
    }
    const save = props.taskActions?.saveSpecChange;
    if (typeof save !== 'function') {
      setError(translate('tasks.spec.saveUnavailable'));
      return;
    }
    const validProposal = !!specProposal
      && (specProposal.target === 'baseline' || !activeSpec || activeSpec.revision === specProposal.parentRevisionId)
      && text === savedSpecChangeText;
    setBusy('view-diff');
    setError(null);
    Promise.resolve(save({
      taskId: card.task.id,
      collection: card.collection,
      proposedChange: text,
      ...(card.task.specChangeBatch ? { expectedVersion: card.task.specChangeBatch.briefVersion } : {}),
    })).then(() => {
      notifyTaskStatusChanged();
      if (card.task.specChangeBatch) {
        // Batch View Diff applies the batch's generated clause edits on the
        // host and freezes that exact revision. No session agent is asked to
        // generate it, and an older agent proposal is never reused.
        const viewSpecDiff = props.taskActions?.viewSpecDiff;
        if (typeof viewSpecDiff !== 'function' || !sessionId) {
          throw new Error(translate('tasks.spec.proposeUnavailable'));
        }
        return Promise.resolve(viewSpecDiff({
          taskId: card.task.id,
          collection: card.collection,
          currentSessionId: sessionId,
        })).then((view) => {
          setGeneratedProposal(view.proposal);
          setShowSpecDiff(true);
        });
      }
      if (validProposal) {
        setShowSpecDiff(true);
        return;
      }
      const notify = props.taskActions?.notify;
      if (typeof notify !== 'function' || !sessionId) {
        throw new Error(translate('tasks.spec.proposeUnavailable'));
      }
      setAwaitingSpecDiff(pendingProposals.map(p => p.id));
      const generateAgainst = card.task.specChangeRequest?.target === 'baseline'
        ? 'the active baseline spec'
        : 'the currently active spec revision';
      const prompt = card.task.specChangeBatch
        ? `[YAPA task card] Draft a spec revision for spec-change batch ${card.task.id} (${card.task.title}) and call yapa_spec_propose with request_id "${card.task.id}"; stop after proposing so I can review the diff. Generate it against ${generateAgainst} from this review brief, changing only the clauses listed in the batch's change items:\n\n${text}`
        : `[YAPA task card] Draft a spec revision for spec-change request ${card.task.id} (${card.task.title}) and call yapa_spec_propose with request_id "${card.task.id}"; stop after proposing so I can review the diff. Generate it against ${generateAgainst} from this proposed change:\n\n${text}`;
      return Promise.resolve(notify(sessionId, prompt));
    }).catch((actionError: unknown) => {
      setAwaitingSpecDiff(null);
      setError(actionError instanceof Error && actionError.message.trim()
        ? actionError.message.trim()
        : translate('tasks.spec.proposeFailed'));
    }).finally(() => {
      setBusy(null);
    });
  };
  const runSpecProposalDecision = (decision: 'approve' | 'reject'): void => {
    if (busy || specDecisionInFlight.current || !sessionId || !specProposal) return;
    specDecisionInFlight.current = true;
    setBusy(decision);
    setError(null);
    const proposal = specProposal;
    const decisionSession = proposal.sessionId ?? sessionId;
    const notifyRejected = (body: any): void => {
      if (typeof notify !== 'function') return;
      void Promise.resolve(notify(decisionSession, specDecisionMessage(proposal, 'reject', body))).catch(() => undefined);
    };
    const releaseProposal = (): void => {
      setGeneratedProposal((prev: PendingSpecProposal | null) => (prev?.id === proposal.id ? null : prev));
      dropPendingProposal(proposal.id);
      notifyProposalRemoved(decisionSession, proposal.id);
      if (decisionSession !== sessionId) notifyProposalRemoved(sessionId, proposal.id);
    };
    const finish = (body?: any): void => {
      releaseProposal();
      clearTaskCard(sessionId);
      if (body) {
        if (decision === 'reject') notifyRejected(body);
        else void notifySpecApprovalCompleted(proposal, notify, body, sessionId);
      }
      notifyTaskStatusChanged();
    };
    const showRecovered = (body: any, message: string, notifyNow: boolean): void => {
      // Keep the task card open on its overview so the detailed transport
      // report remains visible after the approval completed anyway.
      observedApprovals.current.delete(proposal.id);
      releaseProposal();
      setShowSpecDiff(false);
      setError(message);
      if (notifyNow) void notifySpecApprovalCompleted(proposal, notify, body, sessionId);
      notifyTaskStatusChanged();
    };
    const confirmIfGone = async (): Promise<boolean> => {
      const remaining = await refreshPendingProposals();
      if (!remaining || remaining.some(item => item.id === proposal.id)) return false;
      await confirmSpecApprovalCompletion(proposal, notify, sessionId);
      return true;
    };
    if (decision === 'reject') {
      decideProposal(decisionSession, proposal.id, 'reject')
        .then((body: any) => finish(body))
        .catch((rejectError: unknown) => {
          setError(rejectError instanceof Error && rejectError.message ? rejectError.message : String(rejectError));
        })
        .finally(() => {
          specDecisionInFlight.current = false;
          setBusy(null);
        });
      return;
    }
    void requestSpecDecision({ sessionId, proposal })
      .then(async (result) => {
        switch (result.kind) {
          case 'response': {
            const body = result.body ?? {};
            if (body.requestCompleted === false) {
              if (await confirmIfGone()) {
                // Revalidation finished before the follow-up poll; the card can close.
                releaseProposal();
                clearTaskCard(sessionId);
                notifyTaskStatusChanged();
              }
              break;
            }
            finish(body);
            break;
          }
          case 'approved': {
            showRecovered(result.body, result.message, result.completed);
            break;
          }
          case 'revalidating': {
            setError(result.message);
            if (await confirmIfGone()) {
              showRecovered(result.body, result.message, false);
            }
            break;
          }
          // requestSpecDecision produces 'failed' only after a lost or invalid
          // approval response is reconciled to a failed approval.
          case 'failed': {
            setError(result.message);
            await notifySpecApprovalFailure(proposal, notify, result.message, sessionId);
            await refreshPendingProposals();
            break;
          }
          case 'pending':
          case 'unknown': {
            setError(result.message);
            await confirmIfGone();
            break;
          }
        }
      })
      .catch((decisionError: unknown) => {
        setError(decisionError instanceof Error && decisionError.message ? decisionError.message : String(decisionError));
      })
      .finally(() => {
        specDecisionInFlight.current = false;
        setBusy(null);
      });
  };
  const runSpecProposalClose = (): void => {
    if (busy || specDecisionInFlight.current || !sessionId || !specProposal) return;
    specDecisionInFlight.current = true;
    setBusy('close');
    setError(null);
    const target = specProposal;
    const decisionSession = target.sessionId ?? sessionId;
    decideProposal(decisionSession, target.id, 'dismiss')
      .catch(() => undefined)
      .finally(() => {
        setGeneratedProposal((prev: PendingSpecProposal | null) => (prev?.id === target.id ? null : prev));
        setShowSpecDiff(false);
        setError(null);
        clearTaskCard(sessionId);
        // The task card has released the proposal view; tell any other surface.
        notifyProposalRemoved(decisionSession, target.id);
        if (decisionSession !== sessionId) notifyProposalRemoved(sessionId, target.id);
        specDecisionInFlight.current = false;
        setBusy(null);
      });
  };
  const requestedClauses = card.task.specChangeRequest?.clauses ?? [];
  if (specProposal && showSpecDiff) {
    const approval = specProposal.approval;
    const cardError = error ?? (approval?.state === 'failed' ? approval.error : undefined);
    const footer = h(React.Fragment, null,
      specProgressNode(specProposal.progress),
      cardError ? h('span', { className: 'yapa-spec-diff-error yapa-spec-foot-error', role: 'alert' }, cardError) : null,
      approval
        ? (approval.state === 'failed'
          ? h('button', {
            type: 'button', className: 'yapa-spec-btn yapa-spec-btn-primary', disabled: !!busy,
            onClick: () => runSpecProposalDecision('approve'),
          }, busy === 'approve' ? 'Retrying…' : 'Retry')
          : h('span', { className: 'yapa-spec-hint', role: 'status' },
            approval.target === 'baseline' || specProposal.target === 'baseline'
              ? 'Approval recorded; revalidating baseline tasks…'
              : 'Approval recorded; revalidating open tasks…'))
        : h(React.Fragment, null,
          h('button', {
            type: 'button', className: 'yapa-spec-btn', disabled: !!busy, onClick: runSpecProposalClose,
          }, busy === 'close' ? 'Closing…' : translate('tasks.spec.close')),
          h('button', {
            type: 'button', className: 'yapa-spec-btn', disabled: !!busy, onClick: () => runSpecProposalDecision('reject'),
          }, busy === 'reject' ? 'Rejecting…' : 'Reject'),
          h('button', {
            type: 'button', className: 'yapa-spec-btn yapa-spec-btn-primary', disabled: !!busy, onClick: () => runSpecProposalDecision('approve'),
          }, busy === 'approve' ? (specProposal.target === 'baseline' ? 'Approving…' : 'Publishing…') : 'Approve')));
    const staleProposal = !specProposal.approval && specProposal.target !== 'baseline' && activeSpec?.revision && specProposal.parentRevisionId !== activeSpec.revision
      ? translate('tasks.spec.staleProposal', {
        proposal: specProposal.parentRevisionId,
        active: activeSpec.revision,
      })
      : undefined;
    const baselineProposal = specProposal.target === 'baseline';
    const proposalTitle = specProposal.approval
      ? (baselineProposal
        ? translate('tasks.spec.baselineApprovalRecordedTitle')
        : translate('tasks.spec.approvalRecordedTitle', { collection: specProposal.collection }))
      : translate(baselineProposal ? 'tasks.spec.waitingBaselineTitle' : 'tasks.spec.waitingTitle', {
        collection: specProposal.collection,
      });
    const proposalMeta = baselineProposal
      ? translate('tasks.spec.baselineProposalMeta', { revision: specProposal.parentRevisionId })
      : `before: ${specProposal.parentRevisionId} · after: proposed`;
    const summary = (specProposal.approval
      ? `${specProposal.id} for request ${specProposal.requestId}. ${specProposal.changeLine} Approval recorded; post-publication revalidation is still running.`
      : translate(baselineProposal ? 'tasks.spec.proposalBaselineSummary' : 'tasks.spec.proposalSummary', {
        id: specProposal.id,
        request: specProposal.requestId,
        changeLine: specProposal.changeLine,
      })) + (staleProposal ? ` ${staleProposal}` : '');
    const changedSections = specSectionViews({
      requested: requestedClauses,
      before: specProposal.before,
      after: specProposal.after,
    }).filter(section => section.status === 'changed' || section.status === 'added' || section.status === 'removed');
    if (changedSections.length && !specProposal.changeLine.includes('Text outside clauses')) {
      return specReviewStateNode({
        title: proposalTitle,
        meta: proposalMeta,
        summary,
        sections: changedSections.map(section => specSectionCardNode(section, translate)),
        footer,
      });
    }
    return specDiffCardNode({
      title: proposalTitle,
      parent: specProposal.parentRevisionId,
      summary,
      model: buildSpecDiffModel(specProposal.before, specProposal.after),
      footer,
    });
  }
  if (specProposal && specProposal.approval) {
    const approval = specProposal.approval;
    return specReviewStateNode({
      title: approval.state === 'failed'
        ? translate('tasks.spec.approvalDidNotCompleteTitle')
        : specProposal.target === 'baseline' || approval.target === 'baseline'
          ? translate('tasks.spec.baselineApprovalRecordedTitle')
          : translate('tasks.spec.approvalRecordedTitle', { collection: specProposal.collection }),
      meta: specProposal.target === 'baseline'
        ? translate('tasks.spec.baselineProposalMeta', { revision: specProposal.parentRevisionId })
        : `before: ${specProposal.parentRevisionId} · after: proposed`,
      summary: translate(approval.state === 'failed' ? 'tasks.spec.approvalDidNotCompleteInDock' : 'tasks.spec.approvalShownInDock', {
        id: specProposal.id,
        request: specProposal.requestId,
      }),
      footer: h('button', {
        type: 'button', className: 'yapa-spec-btn', disabled: !!busy, onClick: () => clearTaskCard(sessionId),
      }, translate('tasks.spec.close')),
    });
  }
  if (action === 'spec' && !manualSpecForm) {
    const request = card.task.specChangeRequest;
    const batch = card.task.specChangeBatch;
    const liveBatchItems = (batch?.items ?? []).filter(item =>
      item.disposition === 'open' || item.disposition === 'pending');
    const batchClauses = liveBatchItems.length
      ? [...new Set(liveBatchItems.flatMap(item => item.clauses ?? []))]
      : requestedClauses;
    const clauses = batchClauses.length ? batchClauses.join(', ') : '—';
    const target = request?.targetText
      ?? (request?.target === 'baseline'
        ? 'the default spec every new project copies'
        : request?.target?.startsWith('project:')
          ? `${request.target.slice('project:'.length)}'s own spec`
          : 'this project');
    const revision = request?.target === 'baseline'
      ? (request?.revisionId ?? '—')
      : (activeSpec?.revision ?? specRevision ?? request?.revisionId ?? '—');
    const staleRequest = request?.target !== 'baseline' && request?.revisionId && activeSpec?.revision && request.revisionId !== activeSpec.revision
      ? translate('tasks.spec.staleRequest', { request: request.revisionId, active: activeSpec.revision })
      : undefined;
    const awaiting = awaitingSpecDiff !== null;
    const batchItems = batch && liveBatchItems.length
      ? h('div', { className: 'yapa-spec-batch-items' },
        h('div', { className: 'yapa-spec-batch-heading' }, translate('tasks.spec.batchItemsHeading')),
        ...liveBatchItems.map(item => h('div', { key: item.id, className: 'yapa-spec-batch-item' },
          h('div', { className: 'yapa-spec-batch-meta' },
            `${item.id} · ${(item.clauses ?? []).join(', ') || '—'}${item.disposition && item.disposition !== 'open' ? ` · ${item.disposition}` : ''}`),
          h('div', { className: 'yapa-spec-batch-goal' }, item.goal),
          item.details ? h('div', { className: 'yapa-spec-batch-details' }, item.details) : null,
          item.waitingTaskIds?.length
            ? h('div', { className: 'yapa-spec-batch-waiting' },
              `${translate('tasks.spec.batchWaiting')}: ${item.waitingTaskIds.join(', ')}`)
            : null)))
      : null;
    const footer = h(React.Fragment, null,
      error ? h('span', { className: 'yapa-spec-diff-error yapa-spec-foot-error', role: 'alert' }, error) : null,
      h('button', {
        type: 'button', className: 'yapa-spec-btn yapa-spec-btn-primary', disabled: !!busy || awaiting || !specChangeText.trim(), onClick: runViewDiff,
      }, translate(awaiting ? 'tasks.spec.generatingDiffButton' : busy === 'view-diff' ? 'tasks.spec.viewDiffBusy' : 'tasks.spec.viewDiff')),
      request?.target === 'baseline'
        ? null
        : h('button', {
          type: 'button', className: 'yapa-spec-btn', disabled: !!busy || awaiting, onClick: () => setManualSpecForm(true),
        }, translate('tasks.spec.editManually')),
      h('button', {
        type: 'button', className: 'yapa-spec-btn', disabled: !!busy, onClick: () => clearTaskCard(sessionId),
      }, translate('tasks.spec.dismiss')));
    const body = h('div', { className: 'yapa-spec-change-editor' },
      batchItems,
      staleRequest ? h('div', { className: 'yapa-spec-warning' }, staleRequest) : null,
      h('label', { htmlFor: `yapa-spec-change-${sessionId}` }, translate(batch ? 'tasks.spec.briefLabel' : 'tasks.spec.proposedChangeLabel')),
      h('textarea', {
        id: `yapa-spec-change-${sessionId}`,
        value: specChangeText,
        rows: 10,
        disabled: !!busy || awaiting,
        onChange: (event: any) => setSpecChangeText(String(event?.target?.value ?? '')),
      }),
      h('div', { className: 'yapa-spec-hint' }, translate('tasks.spec.proposedChangeHint')),
      awaiting ? h('div', { className: 'yapa-spec-hint' }, translate('tasks.spec.generatingDiff')) : null);
    return specReviewStateNode({
      title: translate('tasks.spec.requestTitle', { collection: card.collection }),
      meta: `before: ${revision} · diff generated on View Diff`,
      summary: batch
        ? translate('tasks.spec.batchSummary', { id: card.task.id, clauses, target, count: String(liveBatchItems.length) })
        : translate('tasks.spec.proposedChangeSummary', { id: card.task.id, clauses, target }),
      body,
      footer,
    });
  }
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
          : 'tasks.card.heading';
  const noteKey = action === 'spec'
    ? 'tasks.spec.note'
    : action === 'review'
      ? 'tasks.review.note'
      : action === 'start'
        ? 'tasks.start.actionNote'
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
        key: 'back-to-overview',
        className: 'yapa-task-approval-cancel',
        disabled: busy !== null,
        onClick: () => setManualSpecForm(false),
      }, translate('tasks.spec.backToDiff')),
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
        activeSpec && specContent !== activeSpec.content
          ? h('div', { className: 'yapa-task-approval-diff', key: 'spec-diff-preview' },
            specDiffCardNode({
              title: translate('tasks.spec.diffPreviewTitle'),
              parent: activeSpec.revision,
              summary: translate('tasks.spec.diffPreviewSummary', { revision: activeSpec.revision }),
              model: buildSpecDiffModel(activeSpec.content, specContent),
            }))
          : null,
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
        className: 'yapa-task-approval-note',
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

const SPEC_DIFF_CSS = `
.yapa-spec-diff { margin: 4px 0 8px; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); overflow-x: hidden; overflow-y: auto; max-height: min(70vh, 680px); overscroll-behavior: contain; font: var(--dsw-font-xs-13); }
.yapa-spec-diff-head { display: flex; flex-wrap: wrap; gap: 4px 10px; align-items: baseline; padding: 6px 10px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.yapa-spec-diff-title { font-weight: 600; }
.yapa-spec-diff-stat-add { color: var(--dsw-alias-state-success-primary); }
.yapa-spec-diff-stat-del { color: var(--dsw-alias-state-error-primary); }
.yapa-spec-diff-summary { padding: 4px 10px 6px; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-2); border-bottom: 1px solid var(--dsw-alias-border-l2); }
.yapa-spec-diff-note { padding: 8px 10px; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-1); font-size: 12px; line-height: 18px; white-space: pre-wrap; }
.yapa-spec-sections { display: flex; flex-direction: column; gap: 8px; padding: 8px 10px; background: var(--dsw-alias-bg-layer-1); }
.yapa-spec-section { border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); overflow: hidden; background: var(--dsw-alias-bg-layer-1); }
.yapa-spec-section-targeted { border-color: var(--dsw-alias-brand-primary); }
.yapa-spec-section-head { display: flex; flex-wrap: wrap; gap: 4px 8px; align-items: baseline; padding: 6px 8px; background: var(--dsw-alias-bg-layer-2); border-bottom: 1px solid var(--dsw-alias-border-l2); }
.yapa-spec-section-id { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.yapa-spec-section-title { font-size: 12px; color: var(--dsw-alias-label-primary); }
.yapa-spec-section-state { margin-left: auto; color: var(--dsw-alias-label-secondary); font-size: 11px; }
.yapa-spec-section-body { padding: 6px 8px; }
.yapa-spec-section-text { margin: 0; color: var(--dsw-alias-label-primary); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; line-height: 18px; white-space: pre-wrap; word-break: break-word; }
.yapa-spec-section-note { padding: 0 10px 8px; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-1); font-size: 12px; line-height: 18px; }
.yapa-spec-diff-body { background: var(--dsw-alias-bg-layer-1); }
.yapa-spec-diff-row { display: grid; grid-template-columns: 3.2em 3.2em 1.4em 1fr; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; line-height: 18px; }
.yapa-spec-diff-no { color: var(--dsw-alias-label-secondary); text-align: right; padding-right: 6px; user-select: none; opacity: .7; }
.yapa-spec-diff-sign { text-align: center; user-select: none; color: var(--dsw-alias-label-secondary); }
.yapa-spec-diff-text { white-space: pre-wrap; word-break: break-word; padding-right: 10px; color: var(--dsw-alias-label-primary); }
.yapa-spec-diff-row.add { background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 12%, transparent); }
.yapa-spec-diff-row.del { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent); }
.yapa-spec-diff-row.add .yapa-spec-diff-sign { color: var(--dsw-alias-state-success-primary); }
.yapa-spec-diff-row.del .yapa-spec-diff-sign { color: var(--dsw-alias-state-error-primary); }
.yapa-spec-diff-row.add mark { background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 35%, transparent); color: inherit; border-radius: 2px; }
.yapa-spec-diff-row.del mark { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 35%, transparent); color: inherit; border-radius: 2px; text-decoration: line-through; }
.yapa-spec-diff-fold { display: block; width: 100%; text-align: left; padding: 2px 10px 2px 7.8em; border: 0; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; cursor: pointer; }
.yapa-spec-diff-fold:hover { color: var(--dsw-alias-label-primary); }
.yapa-spec-diff-meta { color: var(--dsw-alias-label-secondary); font-size: 12px; }
.yapa-spec-diff-foot { display: flex; justify-content: flex-end; padding: 6px 10px; background: var(--dsw-alias-bg-layer-2); border-top: 1px solid var(--dsw-alias-border-l2); }
.yapa-spec-diff-foot { gap: 8px; align-items: center; }
.yapa-spec-progress { display: inline-flex; align-items: center; gap: 8px; margin-right: auto; color: var(--dsw-alias-label-secondary); font-size: 12px; white-space: nowrap; }
.yapa-spec-progress-track { display: inline-block; width: 120px; height: 6px; overflow: hidden; border-radius: 999px; background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l2); }
.yapa-spec-progress-fill { display: block; height: 100%; background: var(--dsw-alias-brand-primary); transition: width 240ms ease; }
.yapa-spec-btn { border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-primary); padding: 3px 14px; font: inherit; cursor: pointer; }
.yapa-spec-btn:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-1); }
.yapa-spec-btn:disabled { opacity: .6; cursor: default; }
.yapa-spec-btn-primary { background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); border-color: transparent; }
.yapa-spec-btn-primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-fill); filter: brightness(1.08); }
.yapa-spec-btn:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color); outline-offset: 1px; }
.yapa-spec-foot-error { margin-right: auto; }
.yapa-spec-done { display: flex; gap: 10px; align-items: center; justify-content: space-between; padding: 8px 10px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2); }
.yapa-spec-dock { margin: 0 0 8px; }
.yapa-spec-diff-pending, .yapa-spec-diff-error { padding: 4px 0; color: var(--dsw-alias-label-secondary); font: var(--dsw-font-xs-13); }
.yapa-spec-diff-error { color: var(--dsw-alias-state-error-primary); }
.yapa-spec-change-editor { display: flex; flex-direction: column; gap: 6px; }
.yapa-spec-change-editor label { color: var(--dsw-alias-label-primary); font-weight: 600; }
.yapa-spec-change-editor textarea { width: 100%; box-sizing: border-box; min-height: 120px; resize: vertical; padding: 6px 8px; border: 1px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font: inherit; white-space: pre-wrap; }
.yapa-spec-change-editor textarea:disabled { opacity: .7; }
.yapa-spec-hint { color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; }
.yapa-spec-warning { color: var(--dsw-alias-state-warning-primary, var(--dsw-alias-label-secondary)); }
`;

interface SpecDiffModel {
  lines: DiffLine[];
  spans: Map<number, DiffSpan[]>;
  stats: { added: number; removed: number };
}

/** The changed hunks, word spans and overall counts of one before/after pair. */
function buildSpecDiffModel(before: string, after: string): SpecDiffModel {
  const all = diffLines(before, after);
  const lines = changedHunks(all, 2);
  return {
    lines,
    spans: wordSpansFor(lines),
    stats: diffStats(all),
  };
}

/**
 * The before/after diff view shared by the proposal card, the transcript tool
 * view and the task card for a spec-change request: same layout, CSS and
 * rendering for every surface that shows a spec revision.
 */
function specDiffCardNode(props: {
  title: string; parent: string; summary?: string; footer?: any;
  model: SpecDiffModel;
}): any {
  const model = props.model;
  const renderText = (index: number, text: string) => {
    const spans: DiffSpan[] | undefined = model.spans.get(index);
    if (!spans) return text || ' ';
    return spans.map((sp, k) => (sp.changed ? h('mark', { key: k }, sp.text) : sp.text));
  };
  const lineRow = (i: number, line: any) => h('div', { key: `l${i}`, className: `yapa-spec-diff-row ${line.kind}` },
    h('span', { className: 'yapa-spec-diff-no' }, line.oldNo ?? ''),
    h('span', { className: 'yapa-spec-diff-no' }, line.newNo ?? ''),
    h('span', { className: 'yapa-spec-diff-sign' }, line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ''),
    h('span', { className: 'yapa-spec-diff-text' }, renderText(i, line.text)));
  const body = model.lines.map((line, index) => lineRow(index, line));
  return h('div', { className: 'yapa-spec-diff' },
    h('style', { key: 'style' }, SPEC_DIFF_CSS),
    h('div', { className: 'yapa-spec-diff-head' },
      h('span', { className: 'yapa-spec-diff-title' }, props.title),
      h('span', { className: 'yapa-spec-diff-stat-add' }, `+${model.stats.added}`),
      h('span', { className: 'yapa-spec-diff-stat-del' }, `−${model.stats.removed}`),
      props.parent ? h('span', { className: 'yapa-spec-diff-meta' }, `before: ${props.parent} · after: proposed`) : null),
    props.summary ? h('div', { className: 'yapa-spec-diff-summary' }, props.summary) : null,
    h('div', { className: 'yapa-spec-diff-body' }, ...body),
    props.footer ? h('div', { className: 'yapa-spec-diff-foot' }, props.footer) : null);
}

/** The shared spec-diff card frame for a request with no diff yet, or a diff already shown in the dock. */
function specReviewStateNode(props: {
  title: string; meta?: string; summary?: string; body?: any; sections?: any; footer?: any;
}): any {
  return h('div', { className: 'yapa-spec-diff' },
    h('style', { key: 'style' }, SPEC_DIFF_CSS),
    h('div', { className: 'yapa-spec-diff-head' },
      h('span', { className: 'yapa-spec-diff-title' }, props.title),
      props.meta ? h('span', { className: 'yapa-spec-diff-meta' }, props.meta) : null),
    props.summary ? h('div', { className: 'yapa-spec-diff-summary' }, props.summary) : null,
    props.body ? h('div', { className: 'yapa-spec-diff-note' }, props.body) : null,
    props.sections ? h('div', { className: 'yapa-spec-sections' }, props.sections) : null,
    props.footer ? h('div', { className: 'yapa-spec-diff-foot' }, props.footer) : null);
}

function specSectionDiffBody(before: string, after: string): any {
  const lines = diffLines(before, after);
  const spans = wordSpansFor(lines);
  return h('div', { className: 'yapa-spec-diff-body' },
    ...lines.map((line, index) => {
      const lineSpans = spans.get(index);
      const content = lineSpans
        ? lineSpans.map((span, k) => (span.changed ? h('mark', { key: k }, span.text) : span.text))
        : (line.text || ' ');
      return h('div', { key: index, className: `yapa-spec-diff-row ${line.kind}` },
        h('span', { className: 'yapa-spec-diff-no' }, line.oldNo ?? ''),
        h('span', { className: 'yapa-spec-diff-no' }, line.newNo ?? ''),
        h('span', { className: 'yapa-spec-diff-sign' }, line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ''),
        h('span', { className: 'yapa-spec-diff-text' }, content));
    }));
}

/** One affected clause: current wording, or its clause-local before/after diff. */
function specSectionCardNode(section: SpecSectionView, translate: Translate): any {
  const status = translate(
    section.targeted && section.status === 'current'
      ? 'tasks.spec.sectionStatus.requested'
      : `tasks.spec.sectionStatus.${section.status}`,
  );
  const changed = section.status === 'changed' || section.status === 'added' || section.status === 'removed';
  const body = changed
    ? specSectionDiffBody(section.before ?? '', section.after ?? '')
    : section.before !== undefined
      ? h('div', { className: 'yapa-spec-section-body' },
        h('pre', { className: 'yapa-spec-section-text' }, section.before))
      : h('div', { className: 'yapa-spec-section-body yapa-spec-muted' },
        translate('tasks.spec.sectionNotInSpec'));
  return h('div', { key: section.id, className: `yapa-spec-section${section.targeted ? ' yapa-spec-section-targeted' : ''}` },
    h('div', { className: 'yapa-spec-section-head' },
      h('span', { className: 'yapa-spec-section-id' }, section.id),
      h('span', { className: 'yapa-spec-section-title' }, section.title),
      h('span', { className: 'yapa-spec-section-state' }, status)),
    body);
}

/** The changed hunks of one proposed spec revision. */
function SpecDiffCard(props: { title: string; collection: string; parent: string; before: string; after: string; summary?: string; footer?: any }): any {
  const model = React.useMemo(() => buildSpecDiffModel(props.before, props.after), [props.before, props.after]);
  return specDiffCardNode({
    title: props.title, parent: props.parent, summary: props.summary, footer: props.footer,
    model,
  });
}

/** Keyed tool view for `yapa_spec_propose`: the proposed revision's diff, kept in the transcript. */
function YapaSpecProposalView(props: any): any {
  const block = props.block;
  const meta = props.phase === 'result' && !block?.isError ? readProposalMeta(block?.meta) : undefined;
  if (props.phase !== 'result') {
    return h('div', { className: 'yapa-spec-diff-pending' }, h('style', null, SPEC_DIFF_CSS), 'Proposing a spec revision…');
  }
  if (!meta) {
    const text = (block?.content ?? []).map((c: any) => (c?.type === 'text' ? c.text : '')).join('\n').trim();
    return h('div', { className: block?.isError ? 'yapa-spec-diff-error' : 'yapa-spec-diff-pending' },
      h('style', null, SPEC_DIFF_CSS), text || 'Spec proposal (no diff recorded).');
  }
  return h(SpecDiffCard, {
    title: `Proposed change to ${meta.collection || 'the project'}'s spec`,
    collection: meta.collection, parent: meta.parent, before: meta.before, after: meta.after, summary: meta.summary,
  });
}


/** Live task-revalidation progress shown while an approval is publishing. */
function specProgressNode(progress?: { completed?: number; total?: number } | null): any {
  const total = Number(progress?.total ?? 0);
  if (!Number.isFinite(total) || total <= 0) return null;
  const completed = Math.max(0, Math.min(total, Number(progress?.completed ?? 0)));
  const percent = Math.round((completed / total) * 100);
  return h('span', { className: 'yapa-spec-progress', role: 'status', 'aria-live': 'polite' },
    h('span', null, `Revalidating open tasks ${completed}/${total}`),
    h('span', { className: 'yapa-spec-progress-track', 'aria-hidden': 'true' },
      h('span', { className: 'yapa-spec-progress-fill', style: { width: `${percent}%` } })));
}

/** Poll this session's pending spec proposals (cheap: an in-memory lookup on the Host). */
function usePendingSpecProposals(
  sessionId: string | undefined, requestId?: string,
): [PendingSpecProposal[], (id: string) => void, () => Promise<PendingSpecProposal[] | undefined>] {
  const [items, setItems] = React.useState([] as PendingSpecProposal[]);
  const sig = React.useRef('');
  const refreshRef = React.useRef(async (): Promise<PendingSpecProposal[] | undefined> => undefined);
  const query = requestId
    ? `request=${encodeURIComponent(requestId)}`
    : sessionId ? `session=${encodeURIComponent(sessionId)}` : '';
  React.useEffect(() => {
    sig.current = '';
    if (!query) {
      setItems([]);
      refreshRef.current = async () => undefined;
      return undefined;
    }
    let stopped = false;
    const load = async (): Promise<PendingSpecProposal[] | undefined> => {
      try {
        const response = await fetch(`api/yapa.spec-proposals?${query}`, { headers: { accept: 'application/json' } });
        if (!response.ok) return undefined;
        const body: any = await response.json();
        if (stopped || !body) return undefined;
        const list: PendingSpecProposal[] = Array.isArray(body?.proposals) ? body.proposals : [];
        const next = list.map(p =>
          `${p.id}:${p.progress?.completed ?? ''}/${p.progress?.total ?? ''}:${p.approval?.state ?? ''}:${p.approval?.revisionId ?? p.approval?.approvalId ?? ''}:${p.approval?.error ?? ''}`,
        ).join(',');
        if (next !== sig.current) { sig.current = next; setItems(list); }
        return list;
      } catch {
        // The next poll retries; a transient read failure keeps the last view.
        return undefined;
      }
    };
    refreshRef.current = load;
    void load();
    const timer = setInterval(load, 2500);
    return () => {
      stopped = true;
      clearInterval(timer);
      refreshRef.current = async () => undefined;
    };
  }, [query]);
  const drop = (id: string) => {
    sig.current = '';
    setItems((prev: PendingSpecProposal[]) => prev.filter(p => p.id !== id));
  };
  const refresh = (): Promise<PendingSpecProposal[] | undefined> => refreshRef.current();
  return [items, drop, refresh];
}

/** Ask the Host to approve, reject or dismiss one proposal; resolves to the route's JSON body or throws its error. */
async function decideProposal(sessionId: string, id: string, action: 'approve' | 'reject' | 'dismiss'): Promise<any> {
  const response = await fetch('api/yapa.spec-proposals', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session: sessionId, id, action }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof body?.error === 'string' ? body.error : `Request failed (${response.status})`);
  return body;
}

/** One pending proposal: its diff and the person's Approve / Reject decision. */
interface PublishedNotice {
  id: string;
  collection: string;
  revision: string;
  sequence?: number;
  rechecked?: number;
  baseline?: boolean;
  /** The failure/reconciliation explanation when a lost approval response was recovered. */
  detail?: string;
}

function noticeFromResponse(p: PendingSpecProposal, body: any, detail?: string): PublishedNotice {
  return {
    id: p.id,
    collection: p.collection,
    revision: String(body?.revision ?? body?.approvalId ?? ''),
    sequence: body?.sequence,
    rechecked: body?.rechecked,
    ...(p.target === 'baseline' || body?.baseline === true ? { baseline: true } : {}),
    ...(detail ? { detail } : {}),
  };
}

function noticeFromApproval(
  p: PendingSpecProposal,
  approval: NonNullable<PendingSpecProposal['approval']>,
): PublishedNotice {
  return {
    id: p.id,
    collection: p.collection,
    revision: approval.revisionId ?? approval.approvalId ?? '',
    sequence: approval.sequence,
    ...(p.target === 'baseline' || approval.target === 'baseline' ? { baseline: true } : {}),
  };
}

/** Composer card: proposed spec changes waiting for the person's decision, each with its full diff. */
export function YapaSpecProposalDock(props: any): any {
  const sessionId = typeof props.sessionId === 'string' ? props.sessionId : undefined;
  const notify = typeof props.taskActions?.notify === 'function'
    ? props.taskActions.notify as SpecAgentNotifier
    : undefined;
  const [items, drop, refresh] = usePendingSpecProposals(sessionId);
  const taskCardProposalIds = useTaskCardProposalIds(sessionId);
  const visibleItems = items.filter(p => !taskCardProposalIds.has(p.id));
  const [notices, setNotices] = React.useState([] as PublishedNotice[]);
  const [busy, setBusy] = React.useState({} as Record<string, 'approve' | 'reject' | 'dismiss'>);
  const [errors, setErrors] = React.useState({} as Record<string, string>);
  const observedApprovals = React.useRef(new Map<string, {
    proposal: PendingSpecProposal;
    approval: NonNullable<PendingSpecProposal['approval']>;
  }>());
  React.useEffect(() => {
    setNotices([]);
    setBusy({});
    setErrors({});
    observedApprovals.current.clear();
  }, [sessionId]);
  React.useEffect(() => {
    const present = new Set(items.map(p => p.id));
    for (const [id, record] of [...observedApprovals.current]) {
      if (present.has(id)) continue;
      observedApprovals.current.delete(id);
      setNotices((prev: PublishedNotice[]) => [
        ...prev.filter((notice: PublishedNotice) => notice.id !== id),
        noticeFromApproval(record.proposal, record.approval),
      ]);
      if (sessionId) void confirmSpecApprovalCompletion(record.proposal, notify, sessionId);
    }
    for (const p of items) {
      if (p.approval) observedApprovals.current.set(p.id, { proposal: p, approval: p.approval });
    }
  }, [items, notify, sessionId]);
  React.useEffect(() => {
    if (!sessionId) return undefined;
    return subscribeProposalRemoved(sessionId, (id: string) => drop(id));
  }, [sessionId]);
  if ((!visibleItems.length && !notices.length) || !sessionId) return null;

  const remove = (id: string): void => {
    observedApprovals.current.delete(id);
    notifyProposalRemoved(sessionId, id);
    drop(id);
  };
  const setCardBusy = (id: string, action: 'approve' | 'reject' | 'dismiss' | null): void => {
    setBusy((prev: Record<string, 'approve' | 'reject' | 'dismiss'>) => {
      const next = { ...prev };
      if (action) next[id] = action;
      else delete next[id];
      return next;
    });
  };
  const setCardError = (id: string, message: string | null): void => {
    setErrors((prev: Record<string, string>) => {
      const next = { ...prev };
      if (message) next[id] = message;
      else delete next[id];
      return next;
    });
  };
  const addNotice = (p: PendingSpecProposal, body: any, detail?: string): void => {
    const notice = noticeFromResponse(p, body, detail);
    setNotices((prev: PublishedNotice[]) => [
      ...prev.filter((existing: PublishedNotice) => existing.id !== p.id),
      notice,
    ]);
  };
  const notifyRejected = (p: PendingSpecProposal, body: any): void => {
    if (typeof notify !== 'function') return;
    void Promise.resolve(notify(p.sessionId ?? sessionId, specDecisionMessage(p, 'reject', body))).catch(() => undefined);
  };
  const act = (p: PendingSpecProposal, action: 'approve' | 'reject'): void => {
    if (busy[p.id]) return;
    if (p.approval && p.approval.state !== 'failed') return;
    setCardBusy(p.id, action);
    setCardError(p.id, null);
    if (action === 'reject') {
      decideProposal(sessionId, p.id, 'reject')
        .then((body: any) => {
          remove(p.id);
          notifyRejected(p, body);
        })
        .catch((e: unknown) => {
          setCardError(p.id, e instanceof Error ? e.message : String(e));
        })
        .finally(() => setCardBusy(p.id, null));
      return;
    }
    void requestSpecDecision({ sessionId, proposal: p })
      .then(async (result) => {
        switch (result.kind) {
          case 'response': {
            const body = result.body ?? {};
            if (body.requestCompleted === false) {
              const remaining = await refresh();
              if (remaining && !remaining.some(item => item.id === p.id)) {
                const completion = await confirmSpecApprovalCompletion(p, notify, sessionId);
                addNotice(p, completion?.body ?? body);
              }
              break;
            }
            addNotice(p, body);
            remove(p.id);
            void notifySpecApprovalCompleted(p, notify, body, sessionId);
            break;
          }
          case 'approved': {
            addNotice(p, result.body, result.message);
            remove(p.id);
            void notifySpecApprovalCompleted(p, notify, result.body, sessionId);
            break;
          }
          case 'revalidating': {
            setCardError(p.id, result.message);
            const remaining = await refresh();
            if (remaining && !remaining.some(item => item.id === p.id)) {
              const completion = await confirmSpecApprovalCompletion(p, notify, sessionId);
              addNotice(p, completion?.body ?? result.body, result.message);
            }
            break;
          }
          // requestSpecDecision produces 'failed' only after a lost or invalid
          // approval response is reconciled to a failed approval.
          case 'failed': {
            setCardError(p.id, result.message);
            await notifySpecApprovalFailure(p, notify, result.message, sessionId);
            await refresh();
            break;
          }
          case 'pending':
          case 'unknown': {
            setCardError(p.id, result.message);
            const remaining = await refresh();
            if (remaining && !remaining.some(item => item.id === p.id)) {
              const completion = await confirmSpecApprovalCompletion(p, notify, sessionId);
              if (completion) addNotice(p, completion.body);
            }
            break;
          }
        }
      })
      .catch((e: unknown) => {
        setCardError(p.id, e instanceof Error ? e.message : String(e));
      })
      .finally(() => setCardBusy(p.id, null));
  };
  const close = (p: PendingSpecProposal): void => {
    if (busy[p.id] || p.approval) return;
    setCardBusy(p.id, 'dismiss');
    setCardError(p.id, null);
    decideProposal(sessionId, p.id, 'dismiss')
      .catch(() => undefined)
      .finally(() => {
        remove(p.id);
        setCardBusy(p.id, null);
      });
  };
  const noticeRows = (notices as PublishedNotice[]).map((n: PublishedNotice) => h('div', { key: `n-${n.id}`, className: 'yapa-spec-diff yapa-spec-done', role: 'status' },
    h('style', null, SPEC_DIFF_CSS),
    h('span', null, n.baseline
      ? `Approved: baseline change approval ${n.revision} recorded for ${n.collection}'s baseline spec`
        + `${typeof n.rechecked === 'number' ? `; ${n.rechecked} waiting task${n.rechecked === 1 ? '' : 's'} re-checked` : ''}.`
      : `Approved: published revision ${n.revision}${n.sequence ? ` (sequence ${n.sequence})` : ''} of ${n.collection}'s spec`
        + `${typeof n.rechecked === 'number' ? `; ${n.rechecked} open task${n.rechecked === 1 ? '' : 's'} revalidated` : ''}.`,
    n.detail ? ` ${n.detail}` : null),
    h('button', {
      type: 'button', className: 'yapa-spec-btn',
      onClick: () => setNotices((prev: PublishedNotice[]) => prev.filter(x => x.id !== n.id)),
    }, 'Close')));
  const proposalRows = visibleItems.map((p: PendingSpecProposal) => {
    const cardBusy = busy[p.id];
    const approval = p.approval;
    const cardError = errors[p.id] ?? (approval?.state === 'failed' ? approval.error : undefined);
    const footer = h(React.Fragment, null,
      specProgressNode(p.progress),
      cardError ? h('span', { className: 'yapa-spec-diff-error yapa-spec-foot-error', role: 'alert' }, cardError) : null,
      approval
        ? (approval.state === 'failed'
          ? h('button', {
            type: 'button', className: 'yapa-spec-btn yapa-spec-btn-primary', disabled: !!cardBusy,
            onClick: () => act(p, 'approve'),
          }, cardBusy === 'approve' ? 'Retrying…' : 'Retry')
          : h('span', { className: 'yapa-spec-hint', role: 'status' },
            approval.target === 'baseline' || p.target === 'baseline'
              ? 'Approval recorded; revalidating baseline tasks…'
              : 'Approval recorded; revalidating open tasks…'))
        : h(React.Fragment, null,
          h('button', {
            type: 'button', className: 'yapa-spec-btn', disabled: !!cardBusy, onClick: () => close(p),
          }, cardBusy === 'dismiss' ? 'Closing…' : 'Close'),
          h('button', {
            type: 'button', className: 'yapa-spec-btn', disabled: !!cardBusy, onClick: () => act(p, 'reject'),
          }, cardBusy === 'reject' ? 'Rejecting…' : 'Reject'),
          h('button', {
            type: 'button', className: 'yapa-spec-btn yapa-spec-btn-primary', disabled: !!cardBusy, onClick: () => act(p, 'approve'),
          }, cardBusy === 'approve' ? (p.target === 'baseline' ? 'Approving…' : 'Publishing…') : 'Approve')));
    return h(React.Fragment, { key: p.id }, specDiffCardNode({
      title: p.approval
        ? (p.target === 'baseline'
          ? 'Baseline approval recorded; revalidating'
          : `Approval recorded; revalidating ${p.collection}'s spec`)
        : (p.target === 'baseline'
          ? 'Baseline spec change waiting for your approval'
          : `Spec change waiting for your approval: ${p.collection}'s own spec`),
      parent: p.parentRevisionId,
      summary: p.approval
        ? `${p.id} for request ${p.requestId}. ${p.changeLine} Approval recorded; post-publication revalidation is still running.`
        : (p.target === 'baseline'
          ? `${p.id} for request ${p.requestId}. ${p.changeLine} Approve records the baseline change and its rollout, approved by you; Reject discards it.`
          : `${p.id} for request ${p.requestId}. ${p.changeLine} Approve publishes it as a new revision, approved by you; Reject discards it.`),
      model: buildSpecDiffModel(p.before, p.after),
      footer,
    }));
  });
  return h('div', { className: 'yapa-spec-dock' }, ...noticeRows, ...proposalRows);
}

function renderMdInline(nodes: MdInline[], keyPrefix: string): any[] {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}-${index}`;
    switch (node.kind) {
      case 'text': return node.text;
      case 'code': return h('code', { key }, node.text);
      case 'strong': return h('strong', { key }, ...renderMdInline(node.children, key));
      case 'em': return h('em', { key }, ...renderMdInline(node.children, key));
      case 'link': return h('a', { key, href: node.href, target: '_blank', rel: 'noopener noreferrer' }, ...renderMdInline(node.children, key));
      default: return null;
    }
  });
}

function renderMarkdown(source: string): any[] {
  return parseMarkdown(source).map((block, index) => {
    const key = `b${index}`;
    switch (block.kind) {
      case 'heading':
        return h(`h${Math.min(6, Math.max(1, block.level))}`, { key },
          ...renderMdInline(block.children, key),
          block.authority ? h('span', { className: 'yapa-md-authority', key: 'authority' }, block.authority) : null);
      case 'paragraph': return h('p', { key }, ...renderMdInline(block.children, key));
      case 'quote': return h('blockquote', { key }, ...renderMdInline(block.children, key));
      case 'code': return h('pre', { key }, h('code', null, block.text));
      case 'rule': return h('hr', { key });
      case 'list':
        return h(block.ordered ? 'ol' : 'ul', { key },
          ...block.items.map((item, itemIndex) => h('li', { key: `${key}-${itemIndex}` }, ...renderMdInline(item, `${key}-${itemIndex}`))));
      default: return null;
    }
  });
}

/** Ask before throwing away an unsaved spec edit; without a confirm dialog, keep the edit. */
function confirmDiscardSpecEdit(message: string): boolean {
  try {
    return typeof window !== 'undefined' && typeof window.confirm === 'function' ? window.confirm(message) : false;
  } catch {
    return false;
  }
}

/**
 * The project spec opened from the Session panel, above the composer: a
 * rendered view and a Markdown editor. Saving publishes a new human-approved
 * revision through the Host's human-only edit route (YAPA-SPECS-2); the
 * revision the edit started from is kept, and a stale save is refused with
 * the edit intact.
 */
export function YapaSpecViewDock(props: any): any {
  const { translate } = useYapaTranslation(props);
  const sessionId = typeof props.sessionId === 'string' ? props.sessionId : undefined;
  const view = useSpecView(sessionId);
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState(null as string | null);
  const [notice, setNotice] = React.useState(null as string | null);
  const dirty = specViewDirty(view);
  React.useEffect(() => {
    setSaving(false);
    setError(null);
    setNotice(null);
  }, [sessionId, view?.collection]);
  React.useEffect(() => {
    if (!dirty || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined;
    const warn = (event: any): void => {
      if (!anySpecViewDirty()) return;
      event.preventDefault?.();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  if (!sessionId || !view) return null;
  const spec = view.spec;
  const mode = view.mode ?? 'view';
  const text = typeof view.draft === 'string' ? view.draft : spec.content || '';
  const collection = view.collection;
  const discardMessage = translate('spec.discardConfirm', { collection });

  const setMode = (next: 'view' | 'edit'): void => {
    setNotice(null);
    updateSpecView(sessionId, next === 'edit' && view.draft === undefined
      ? { mode: next, draft: spec.content || '' }
      : { mode: next });
  };
  const close = (): void => {
    if (saving) return;
    if (dirty && !confirmDiscardSpecEdit(discardMessage)) return;
    clearSpecView(sessionId);
  };
  const discard = (): void => {
    if (saving) return;
    if (dirty && !confirmDiscardSpecEdit(discardMessage)) return;
    setError(null);
    updateSpecView(sessionId, { draft: undefined, mode: 'view' });
  };
  const save = (): void => {
    if (saving || !dirty) return;
    const content = text;
    setSaving(true);
    setError(null);
    setNotice(null);
    saveSpecEdit({ collection, expectedRevision: spec.revision, content })
      .then(async (result) => {
        const next = result.spec ?? await loadActiveSpec(collection).catch(() => null);
        if (getSpecView(sessionId)?.collection !== collection) return;
        if (next) setSpecView(sessionId, { collection, spec: next, mode: 'view' });
        else updateSpecView(sessionId, { draft: undefined, mode: 'view' });
        setNotice(translate(typeof result.sequence === 'number' ? 'spec.savedSequence' : 'spec.saved', {
          sequence: result.sequence ?? '',
          revision: result.revision,
          rechecked: result.rechecked ?? 0,
        }));
      })
      .catch((cause: unknown) => {
        const message = cause instanceof Error && cause.message ? cause.message : String(cause);
        setError(translate('spec.saveFailed', { error: message }));
      })
      .finally(() => setSaving(false));
  };

  const tab = (key: 'view' | 'edit') => h('button', {
    type: 'button',
    key: `tab-${key}`,
    className: mode === key ? 'yapa-spec-tab yapa-spec-tab-active' : 'yapa-spec-tab',
    'aria-pressed': String(mode === key),
    disabled: saving,
    onClick: () => setMode(key),
  }, translate(key === 'view' ? 'spec.viewMode' : 'spec.editMode'));
  const meta = [
    specRevisionLine(spec, translate),
    translate(mode === 'edit' || dirty ? 'spec.editNote' : 'spec.readOnly', { collection }),
  ].join(' · ');

  return h('div', { className: 'yapa-spec-view', role: 'region', 'aria-label': translate('spec.title', { collection }) },
    h('style', { key: 'style' }, CSS),
    h('div', { className: 'yapa-spec-view-head', key: 'head' },
      h('span', { className: 'yapa-spec-view-title', key: 'title' }, translate('spec.title', { collection })),
      h('span', { className: 'yapa-spec-view-tools', key: 'tools' },
        dirty ? h('span', { className: 'yapa-spec-dirty', key: 'dirty' }, translate('spec.unsaved')) : null,
        h('span', { className: 'yapa-spec-tabs', role: 'group', key: 'tabs' }, tab('view'), tab('edit')),
        h('button', {
          type: 'button',
          key: 'close',
          className: 'yapa-task-approval-cancel',
          disabled: saving,
          onClick: close,
        }, translate('spec.close')),
      ),
    ),
    h('div', { className: 'yapa-spec-view-meta', key: 'meta', title: spec.revision }, meta),
    mode === 'edit'
      ? h('textarea', {
        key: 'editor',
        className: 'yapa-spec-view-editor',
        'aria-label': translate('spec.editorLabel', { collection }),
        spellCheck: false,
        value: text,
        disabled: saving,
        onChange: (event: any) => updateSpecView(sessionId, { draft: String(event?.target?.value ?? '') }),
      })
      : h('div', { className: 'yapa-spec-view-body yapa-md', key: 'body', tabIndex: 0 }, ...renderMarkdown(text)),
    error ? h('div', { className: 'yapa-notice', key: 'error', role: 'alert' }, error) : null,
    notice ? h('div', { className: 'yapa-spec-view-meta', key: 'notice', role: 'status' }, notice) : null,
    dirty
      ? h('div', { className: 'yapa-spec-view-foot', key: 'foot' },
        h('button', {
          type: 'button',
          key: 'discard',
          className: 'yapa-task-approval-cancel',
          disabled: saving,
          onClick: discard,
        }, translate('spec.discard')),
        h('button', {
          type: 'button',
          key: 'save',
          className: 'yapa-task-approval-begin',
          disabled: saving,
          onClick: save,
        }, translate(saving ? 'spec.saving' : 'spec.save')),
      )
      : null,
  );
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
  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock',
    id: 'yapa-spec-view',
    order: 40,
    locale: NS,
  }, YapaSpecViewDock));
  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock',
    id: 'yapa-spec-proposal',
    order: 20,
    inject: () => ({ taskActions }),
  }, YapaSpecProposalDock));
  ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
    name: 'tool.call.toolview',
    key: 'yapa_spec_propose',
  }, YapaSpecProposalView));
  ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
    name: 'plugins.bundle.config',
    key: '@vuldin/yapa',
    locale: NS,
  }, YapaSettings));
}
