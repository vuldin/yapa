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
  revision?: string;
  reason?: string;
}

export interface YapaTaskSpecChangeRequest {
  revisionId: string;
  clauses: string[];
  publishedRevisionId?: string;
  publishedAt?: number;
}

export interface YapaTaskView {
  id: string;
  title: string;
  status: string;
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
  /** Internal gate request metadata, for the human approval card. */
  specChangeRequest?: YapaTaskSpecChangeRequest;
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
  relation: 'dependsOn' | 'blocks' | 'waitsOn';
}

export interface YapaTaskGroup {
  /** Group count; the open group's rows may be capped below this. */
  total: number;
  tasks: YapaTaskView[];
}

export interface YapaFlowPercentiles {
  p50: number | null;
  p85: number | null;
  count: number;
}

/** A compact rendering of the core flow report; durations are seconds. */
export interface YapaFlowSummary {
  windowDays: number;
  /** Epoch ms. */
  generatedAt: number;
  wip: {
    total: number;
    inProgress: number;
    verifying: number;
    age: YapaFlowPercentiles;
  };
  blocked: {
    total: number;
    age: YapaFlowPercentiles;
  };
  throughput: {
    total: number;
  };
  lead: YapaFlowPercentiles;
  cycle: YapaFlowPercentiles;
  rework: {
    done: number;
    reopened: number;
    duplicate: number;
    superseded: number;
    rate: number | null;
  };
}

export interface YapaFlowPortfolioEntry extends YapaFlowSummary {
  collection: string;
}

export interface YapaFlowPortfolio {
  windowDays: number;
  /** Epoch ms. */
  generatedAt: number;
  total: number;
  collections: YapaFlowPortfolioEntry[];
  /** Collections whose flow report could not be read in this snapshot. */
  failedCollections?: string[];
  /** True when the collection list itself could not be read. */
  unavailable?: boolean;
}

export interface YapaOpenTasks extends YapaTaskGroup {
  /** Open tasks whose `created_by_session` is this Session or one of its known lineage sessions. */
  openedBySession: YapaTaskGroup;
  /** Every other open task (including tasks without creator metadata). */
  other: YapaTaskGroup;
  /** Unclaimed tasks grouped by lifecycle state; omitted by older Hosts. */
  byState?: YapaTaskStateGroup[];
}

export interface YapaSessionLineage {
  /** Session ids in this Session's known ancestry: itself, parents, and subagent descendants. */
  sessions: string[];
  /** Tasks created or closed by any session in the lineage, open and closed. */
  total: number;
  tasks: YapaTaskView[];
}

export interface YapaTaskStateGroup {
  /** Task status: proposed, pending, in_progress, blocked, verifying. */
  state: string;
  /** All unclaimed tasks in this state. */
  total: number;
  /** This Session's own task creations in this state. */
  openedBySession: YapaTaskGroup;
  /** Other unclaimed tasks in this state. */
  other: YapaTaskGroup;
}

export interface YapaStatusSnapshot {
  version: string;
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
  /** False when tasks are disabled; the Host skips task/flow reads and the panel hides their UI. */
  tasksEnabled: boolean;
  /** False when the collection's tasks could not be read. */
  tasksKnown: boolean;
  scope?: {
    collection: string;
    localOnly: boolean;
    ambiguous: boolean;
  };
  /** Only this Session's claims; claims held by other Sessions are omitted. */
  claimed: YapaTaskGroup;
  open: YapaOpenTasks;
  /** Tasks created/closed by this Session's parent/subagent lineage (when known). */
  lineage?: YapaSessionLineage;
  /** The current collection's flow metrics (last seven days). */
  flow?: YapaFlowSummary;
  /** Read-only flow rows across local collections. */
  portfolio?: YapaFlowPortfolio;
  refreshedAt: number;
}
