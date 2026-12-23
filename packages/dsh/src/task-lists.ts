/**
 * The session panel's action-based open-task lists.
 *
 * Every session sees the same lists in the same order: nothing here depends
 * on which session created a task. The Host builds every entry and returns
 * one page per list, so the browser never receives the whole backlog.
 *
 * The sections describe what happens next, not only the lifecycle stage:
 *
 * - Needs a person: a person must move the task: paused with a person (or a
 *   missing next actor), tagged `needs-human`/`needs:<user>`, waiting on an
 *   open decision or question, behind a human spec gate or an open
 *   spec-change request, or blocked through an open dependency or
 *   spec-change target that needs a person.
 * - Ready for agent: the task is offered by the shared ready queue now,
 *   including a lapsed in-progress task that a reclaim returns to the queue.
 * - Agent work needed: the task is not offered yet because only agent-side
 *   work or a non-human queue hold remains (for example an agent
 *   spec-change/spec-clarity gate, an agent-next pause, a dependency on
 *   another agent-workable task, a not-yet-due lapsed reclaim, an unshared
 *   local claim, or a WIP cap).
 * - Awaiting acceptance: an intake task not blocked on a person.
 * - Verifying: a verifying task not blocked on a person.
 *
 * A program (parent) task is a tracker, not work and is not counted toward a
 * section's task total. It is shown where its next action is: if it needs a
 * person it is listed alone under Needs a person; otherwise, when at least one
 * child is Ready for agent, it appears in that section with its ready children
 * grouped under it. Children in other sections stand on their own. A program
 * with no ready child follows its child actions, or its own stage when it has
 * no visible child, so no open task is silently left out. A program nested
 * under another program gets its own entry rather than becoming a child row.
 *
 * @module yapa/task-lists
 */
import { taskNeedsPerson, type PersonGateSubject } from '@yapa/core';
import type { YapaTaskEntry, YapaTaskListPage, YapaTaskView } from './status-types.js';

export const DEFAULT_TASK_PAGE_SIZE = 20;
export const MAX_TASK_PAGE_SIZE = 100;

const PRIORITY_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };

export type TaskListSection = 'needsHuman' | 'ready' | 'agentWork' | 'awaitingAcceptance' | 'verifying';
export type TaskListSections = Record<TaskListSection, YapaTaskEntry[]>;
export type TaskListPages = Record<TaskListSection, YapaTaskListPage>;

export interface TaskListInputs {
  /** Unclaimed open tasks this session may see (claims held elsewhere already removed). */
  tasks: readonly YapaTaskView[];
  /** Ids of every task that is not closed (for dependency checks). */
  openTaskIds: ReadonlySet<string>;
  /** Ids from `waits_on` that are still open decisions or questions. */
  openWaitIds: ReadonlySet<string>;
  /** The shared ready-queue result for this collection and session. */
  readyIds?: ReadonlySet<string>;
  /**
   * Every open task in the collection when known, including tasks hidden from
   * these lists by another session's claim. A dependency held elsewhere can
   * still make visible work wait on a person.
   */
  allOpenTasks?: readonly YapaTaskView[];
}

export interface TaskListPaging {
  needsHumanPage?: number;
  readyPage?: number;
  agentWorkPage?: number;
  awaitingAcceptancePage?: number;
  verifyingPage?: number;
  pageSize?: number;
}

/** Whether a task's next step belongs to a person. */
export function needsHuman(
  task: YapaTaskView,
  openWaitIds: ReadonlySet<string>,
  tasksById?: ReadonlyMap<string, YapaTaskView>,
  seen: Set<string> = new Set(),
): boolean {
  return taskNeedsPerson(
    task as PersonGateSubject,
    openWaitIds,
    tasksById as ReadonlyMap<string, PersonGateSubject> | undefined,
    seen,
  );
}

/** Whether an agent could claim the task now (the ready queue's own checks run again at claim). */
export function claimable(
  task: YapaTaskView,
  inputs: Pick<TaskListInputs, 'openTaskIds' | 'openWaitIds'>,
  byId?: ReadonlyMap<string, YapaTaskView>,
): boolean {
  if (task.program || task.status !== 'ready' || task.paused || task.claim?.kind === 'mine') return false;
  if (needsHuman(task, inputs.openWaitIds, byId)) return false;
  return !(task.dependsOn ?? []).some(id => inputs.openTaskIds.has(id));
}

/** Priority first (critical..low), then the earliest due date, then the oldest. */
export function compareTasks(a: YapaTaskView, b: YapaTaskView): number {
  const pa = PRIORITY_RANK[a.priority ?? 'medium'] ?? 2;
  const pb = PRIORITY_RANK[b.priority ?? 'medium'] ?? 2;
  if (pa !== pb) return pa - pb;
  const da = a.dueDate ?? Number.POSITIVE_INFINITY;
  const db = b.dueDate ?? Number.POSITIVE_INFINITY;
  if (da !== db) return da - db;
  const ca = a.createdAt ?? 0;
  const cb = b.createdAt ?? 0;
  if (ca !== cb) return ca - cb;
  return a.id.localeCompare(b.id);
}

function stageSection(task: YapaTaskView): TaskListSection {
  if (task.status === 'intake') return 'awaitingAcceptance';
  if (task.status === 'verifying') return 'verifying';
  return 'agentWork';
}

/** Split the open tasks into the five action sections (unpaged). */
export function buildTaskEntries(inputs: TaskListInputs): TaskListSections {
  const byId = new Map<string, YapaTaskView>();
  for (const task of inputs.allOpenTasks ?? []) byId.set(task.id, task);
  for (const task of inputs.tasks) byId.set(task.id, task);
  const sectionOf = (task: YapaTaskView): TaskListSection => {
    if (needsHuman(task, inputs.openWaitIds, byId)) return 'needsHuman';
    if (inputs.readyIds ? inputs.readyIds.has(task.id) : claimable(task, inputs, byId)) return 'ready';
    return stageSection(task);
  };

  const sections: TaskListSections = {
    needsHuman: [],
    ready: [],
    agentWork: [],
    awaitingAcceptance: [],
    verifying: [],
  };
  const childrenOf = new Map<string, YapaTaskView[]>();
  for (const task of inputs.tasks) {
    if (task.program || !task.parentId || !byId.get(task.parentId)?.program) continue;
    const list = childrenOf.get(task.parentId) ?? [];
    list.push(task);
    childrenOf.set(task.parentId, list);
  }

  // Pass 1: decide each program's entry. Programs are trackers, never work.
  const grouped = new Set<string>();
  for (const parent of inputs.tasks) {
    if (!parent.program) continue;
    const children = childrenOf.get(parent.id) ?? [];
    const parentNeedsHuman = needsHuman(parent, inputs.openWaitIds, byId);
    const childSections = children.map(sectionOf);
    const readyChildren = children
      .filter((_, index) => childSections[index] === 'ready')
      .sort(compareTasks);
    let section: TaskListSection;
    if (parentNeedsHuman) section = 'needsHuman';
    else if (readyChildren.length) section = 'ready';
    else section = childSections.includes('needsHuman') ? 'needsHuman'
      : childSections.includes('agentWork') ? 'agentWork'
        : childSections.includes('awaitingAcceptance') ? 'awaitingAcceptance'
          : childSections.includes('verifying') ? 'verifying'
            : stageSection(parent);
    if (section === 'ready' && readyChildren.length) {
      for (const child of readyChildren) grouped.add(child.id);
      sections.ready.push({ task: parent, children: readyChildren });
    } else {
      sections[section].push({ task: parent });
    }
  }

  // Pass 2: every other task stands alone in its action section.
  for (const task of inputs.tasks) {
    if (task.program || grouped.has(task.id)) continue;
    sections[sectionOf(task)].push({ task });
  }

  for (const section of Object.keys(sections) as TaskListSection[]) {
    sections[section].sort((a, b) => compareTasks(a.task, b.task));
  }
  return sections;
}

/** One page of a list; page numbers are 1-based and clamped to the list. */
export function pageEntries(entries: readonly YapaTaskEntry[], page: number | undefined, pageSize: number | undefined): YapaTaskListPage {
  const size = Math.min(MAX_TASK_PAGE_SIZE, Math.max(1, Math.floor(pageSize ?? DEFAULT_TASK_PAGE_SIZE) || DEFAULT_TASK_PAGE_SIZE));
  const pages = Math.max(1, Math.ceil(entries.length / size));
  const current = Math.min(pages, Math.max(1, Math.floor(page ?? 1) || 1));
  // Program trackers are shown as parent rows but are not work; taskCount
  // counts the work tasks only (children included, trackers not).
  const taskCount = entries.reduce((sum, entry) => sum + (entry.task.program ? 0 : 1) + (entry.children?.length ?? 0), 0);
  return {
    total: entries.length,
    taskCount,
    page: current,
    pageSize: size,
    pages,
    entries: entries.slice((current - 1) * size, current * size),
  };
}

/** All five action-section lists, one page each. */
export function buildTaskLists(inputs: TaskListInputs, paging: TaskListPaging = {}): TaskListPages {
  const entries = buildTaskEntries(inputs);
  return {
    needsHuman: pageEntries(entries.needsHuman, paging.needsHumanPage, paging.pageSize),
    ready: pageEntries(entries.ready, paging.readyPage, paging.pageSize),
    agentWork: pageEntries(entries.agentWork, paging.agentWorkPage, paging.pageSize),
    awaitingAcceptance: pageEntries(entries.awaitingAcceptance, paging.awaitingAcceptancePage, paging.pageSize),
    verifying: pageEntries(entries.verifying, paging.verifyingPage, paging.pageSize),
  };
}
