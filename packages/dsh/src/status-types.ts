/**
 * The JSON snapshot the DSH client half reads from the Host status route.
 *
 * This is deliberately display data, not a second store: sync health, scope
 * and tasks all come from @yapa/core. Times are epoch
 * milliseconds so the browser can format them with the active locale.
 */

/** The effective sync state shown in the Session panel. */
export type YapaSyncState = 'ok' | 'signed_out' | 'unreachable' | 'error' | 'disabled' | 'unknown';

export type YapaClaimKind = 'mine' | 'other' | 'unshared' | 'unknown' | 'none';

export interface YapaTaskClaim {
  kind: YapaClaimKind;
  /** False for an offline claim that has not reached the coordination service. */
  shared: boolean;
  /** The holder is this Session. */
  mine?: boolean;
  /** The holder belongs to this machine's YAPA user. */
  sameUser?: boolean;
  user?: string;
  session?: string;
  /** Epoch ms. */
  since?: number;
}

/** Recorded task spec check, bound to one project-spec revision. */
export interface YapaTaskSpecCheck {
  revision: string;
  outcome: string;
  clauses: string[];
  /** Clause ids the task would add, change or remove, separate from the cited `clauses`. */
  revise?: string[];
  /** Active-spec overrides that touch cited clauses: `clause` is overridden by `by`. */
  overrides?: Array<{ clause: string; by: string[] }>;
  rationale?: string;
  assessor?: string;
  /** Epoch ms. */
  assessedAt?: number;
}

export type YapaTaskSpecGateKind = 'spec-check' | 'spec-change' | 'human-decision' | 'spec-clarity' | 'definition-of-ready';

/** Why a task is deliberately outside the ready queue. */
export interface YapaTaskSpecGate {
  kind: YapaTaskSpecGateKind;
  reason: string;
  nextActor: 'agent' | 'human';
  target?: string;
}

export interface YapaTaskSpecAdmission {
  applicable: boolean;
  ready: boolean;
  /** A pending task created before the project's first spec copy. */
  legacy?: boolean;
  revision?: string;
  reason?: string;
}

/** A named project-spec read failure for a task's collection. */
export interface YapaTaskSpecUnavailable {
  source: 'spec-head' | 'active-spec';
  reason: string;
}

export interface YapaTaskSpecChangeRequest {
  revisionId: string;
  clauses: string[];
  /** Goal plus generation detail for the requested change; editable in the task pop-up. */
  proposedChange?: string;
  /** project:<collection> or baseline. */
  target?: string;
  /** The target in plain words, as shown on the task card. */
  targetText?: string;
  publishedRevisionId?: string;
  publishedAt?: number;
}

/** One change item collected in a single-batch spec-change task. */
export interface YapaTaskSpecChangeItem {
  id: string;
  clauses: string[];
  goal: string;
  details?: string;
  sourceRequestId?: string;
  waitingTaskIds?: string[];
  disposition?: string;
}

/** The single-batch spec-change state shown in the task card. */
export interface YapaTaskSpecChangeBatch {
  target: string;
  state: string;
  briefVersion: number;
  briefText: string;
  items: YapaTaskSpecChangeItem[];
  proposalId?: string;
  invalidatedProposalIds?: string[];
}

export interface YapaTaskView {
  id: string;
  title: string;
  status: string;
  /** Why the ready queue does not offer this task yet (agent-side wait). */
  waitReason?: string;
  /** The shared human-gate classification used by the panel and the agent queues. */
  needsPerson?: boolean;
  /** The task is paused/blocked at its lifecycle stage. */
  paused?: boolean;
  /** A parent (program/flow) task: selected as a session's scope, never claimed. */
  program?: boolean;
  priority?: string;
  /** Epoch ms. */
  dueDate?: number;
  claim?: YapaTaskClaim;
  /** Definition of ready / specification details shown in the task card. */
  value?: string;
  acceptance?: string;
  sizeHint?: string;
  nonGoals?: string;
  taskType?: string;
  hypothesis?: string;
  discardCriteria?: string;
  /** Required readiness fields still missing for this proposed task. */
  missingDefinitionOfReady?: string[];
  /** The spec check recorded for admission, when one exists. */
  specCheck?: YapaTaskSpecCheck;
  /** The open admission gate, when the task has one. */
  specGate?: YapaTaskSpecGate;
  /** Whether the active spec admits the check, and against which revision. */
  specAdmission?: YapaTaskSpecAdmission;
  /** The active spec or its head could not be read; this is not "no spec". */
  specUnavailable?: YapaTaskSpecUnavailable;
  /** Internal gate request metadata, for the human approval card. */
  specChangeRequest?: YapaTaskSpecChangeRequest;
  /** Single-batch spec-change metadata (change items and the versioned review brief). */
  specChangeBatch?: YapaTaskSpecChangeBatch;
  notes?: string;
  tags?: string[];
  dependsOn?: string[];
  blocks?: string[];
  waitsOn?: string[];
  createdBySession?: string;
  createdByActor?: string;
  closedBySession?: string;
  closedAt?: number;
  resolution?: string;
  blockedReason?: string;
  /** Who resumes the paused task next. */
  blockedNextActor?: 'agent' | 'human';
  /** Recurrence series details, when this task repeats. */
  recurrence?: { pattern: string; interval?: number; timezone?: string };
  reviewedAt?: number;
  verifiedCommit?: string;
  claimScope?: string[];
  /** Direct workstream parent, when this task is one of its children. */
  parentId?: string;
  durationMinutes?: number;
  createdAt?: number;
  updatedAt?: number;
  /** Memories the task links to or waits on, with their readable content. */
  linkedMemories?: YapaLinkedMemory[];
  /** Task dependencies/blockers/wait targets, with their readable titles. */
  linkedTasks?: YapaLinkedTask[];
}

export interface YapaLinkedMemory {
  id: string;
  kind?: string;
  status?: string;
  content: string;
}

export interface YapaLinkedTask {
  id: string;
  title: string;
  status?: string;
  paused?: boolean;
  relation: 'dependsOn' | 'blocks' | 'waitsOn';
}

/** One row of a panel task list: a task, or a parent with its children grouped under it. */
export interface YapaTaskEntry {
  task: YapaTaskView;
  /** A parent's Ready for agent children, in list order. */
  children?: YapaTaskView[];
}

/** One page of one of the panel's two action-based task lists. */
export interface YapaTaskListPage {
  /** Entries in the whole list (a parent with its children counts once). */
  total: number;
  /** Work tasks in the whole list, children included; program trackers are not counted. */
  taskCount: number;
  /** 1-based. */
  page: number;
  pageSize: number;
  pages: number;
  entries: YapaTaskEntry[];
}

/** The two unclaimed action-based task lists, one page each. */
export interface YapaStatusTaskLists {
  needsHuman: YapaTaskListPage;
  ready: YapaTaskListPage;
}

export type YapaTaskListKey = keyof YapaStatusTaskLists;

export interface YapaTaskGroup {
  /** Group count; the open group's rows may be capped below this. */
  total: number;
  tasks: YapaTaskView[];
}

/** The unclaimed open-task count; the rows themselves travel in `lists`. */
export interface YapaOpenTasks {
  /** Every unclaimed open task. */
  total: number;
  /** Always empty; kept so older clients that require an array still accept the snapshot. */
  tasks: [];
}

export interface YapaStatusSnapshot {
  version: string;
  /** The two open-task action lists, one page each; the same in every session. */
  lists?: YapaStatusTaskLists;
  /** A newer release known to the local update check, when there is one. */
  latest?: string;
  sync: {
    state: YapaSyncState;
    configured: boolean;
    at?: number;
    since?: number;
    lastOkAt?: number;
    intervalMs?: number;
    unpushed?: number;
    message?: string;
    /**
     * Every named remote with its own state (multi-remote design, vuldin-845), when the
     * folder rules define any; absent for the implicit single remote.
     */
    remotes?: Array<{ name: string; state: YapaSyncState; message?: string }>;
  };
  /** False when the session or its collection could not be resolved. */
  scopeKnown: boolean;
  /** False when tasks are disabled; the Host skips task reads and the panel hides their UI. */
  tasksEnabled: boolean;
  /** False when the collection's tasks could not be read. */
  tasksKnown: boolean;
  /**
   * False when the shared classification behind the open-task lists could not
   * be read. The panel then shows an unavailable notice and does not render
   * the lists; omitted means classified (older Host).
   */
  taskListsKnown?: boolean;
  scope?: {
    collection: string;
    localOnly: boolean;
    ambiguous: boolean;
  };
  /**
   * The collection's open project spec-change batch task, when it has live
   * change items. The Spec row links to it as "Changes: <id>"; the task view
   * is included so selecting the id can open its review card without another
   * task read. Baseline-target batches and batches with no live changes are
   * omitted.
   */
  specChangeBatch?: YapaTaskView;
  /** Only this Session's claims; claims held by other Sessions are omitted. */
  claimed: YapaTaskGroup;
  open: YapaOpenTasks;
  refreshedAt: number;
}
