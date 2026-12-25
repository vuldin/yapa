/**
 * The session panel's two open-task lists: Needs a person and Ready for agent.
 *
 * Every session sees the same lists in the same order: nothing here depends
 * on which session created a task. The Host builds every entry and returns
 * one page per list, so the browser never receives the whole backlog.
 *
 * - Needs a person: a person must move the task (directly or through an open
 *   dependency or spec change they must approve).
 * - Ready for agent: every other visible open task; the agent is the next
 *   actor. A task it cannot claim yet stays here and names its agent-side
 *   wait (the caller supplies the queue's reason for it).
 *
 * A program (parent) task is a tracker, not work and is not counted toward a
 * list's task total. A parent that needs a person is listed alone under Needs
 * a person; otherwise, when at least one of its children is Ready for agent,
 * it is one entry in Ready for agent with those children indented under it.
 * With no agent-work children it follows its children's next actor or, when
 * it has no visible child, stands in Ready for agent itself. A program nested
 * under another program gets its own entry rather than becoming a child row.
 *
 * @module yapa/task-lists
 */
import { taskNeedsPerson, type PersonGateSubject } from '@yapa/core';
import type { YapaTaskEntry, YapaTaskListPage, YapaTaskView } from './status-types.js';

export const DEFAULT_TASK_PAGE_SIZE = 20;
export const MAX_TASK_PAGE_SIZE = 100;

const PRIORITY_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };

export type TaskListSection = 'needsHuman' | 'ready';
export type TaskListSections = Record<TaskListSection, YapaTaskEntry[]>;
export type TaskListPages = Record<TaskListSection, YapaTaskListPage>;

export interface TaskListInputs {
  /** Unclaimed open tasks this session may see (claims held elsewhere already removed). */
  tasks: readonly YapaTaskView[];
  /** Ids from `waits_on` that are still open decisions or questions. */
  openWaitIds: ReadonlySet<string>;
  /**
   * The shared queue's reason a task is not offered yet, keyed by task id.
   * It is shown only for agent-side waits in Ready for agent; malformed
   * program-parent skip reasons are ignored on the tracker row.
   */
  waitReasons?: ReadonlyMap<string, string>;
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

/** Split the open tasks into the two action sections (unpaged). */
export function buildTaskEntries(inputs: TaskListInputs): TaskListSections {
  const byId = new Map<string, YapaTaskView>();
  for (const task of inputs.allOpenTasks ?? []) byId.set(task.id, task);
  for (const task of inputs.tasks) byId.set(task.id, task);
  const sectionOf = (task: YapaTaskView): TaskListSection =>
    needsHuman(task, inputs.openWaitIds, byId) ? 'needsHuman' : 'ready';

  const sections: TaskListSections = { needsHuman: [], ready: [] };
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
    const agentChildren = children
      .filter(child => !needsHuman(child, inputs.openWaitIds, byId))
      .sort(compareTasks);
    const humanChildren = children.filter(child => needsHuman(child, inputs.openWaitIds, byId));
    let section: TaskListSection;
    if (parentNeedsHuman) section = 'needsHuman';
    else if (agentChildren.length) section = 'ready';
    else if (humanChildren.length) section = 'needsHuman';
    else section = 'ready';
    if (!parentNeedsHuman && section === 'ready' && agentChildren.length) {
      for (const child of agentChildren) grouped.add(child.id);
      sections.ready.push({ task: parent, children: agentChildren });
    } else {
      sections[section].push({ task: parent });
    }
  }

  // Pass 2: every other task stands alone in its next-actor section.
  for (const task of inputs.tasks) {
    if (task.program || grouped.has(task.id)) continue;
    sections[sectionOf(task)].push({ task });
  }

  const withWait = (task: YapaTaskView): YapaTaskView => {
    const reason = inputs.waitReasons?.get(task.id);
    return reason && !task.program ? { ...task, waitReason: reason } : task;
  };
  for (const section of Object.keys(sections) as TaskListSection[]) {
    const withSectionWait = section === 'ready' ? withWait : (task: YapaTaskView) => task;
    sections[section] = sections[section].map(entry => ({
      task: withSectionWait(entry.task),
      ...(entry.children ? { children: entry.children.map(withSectionWait) } : {}),
    })).sort((a, b) => compareTasks(a.task, b.task));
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

/** Both action-section lists, one page each. */
export function buildTaskLists(inputs: TaskListInputs, paging: TaskListPaging = {}): TaskListPages {
  const entries = buildTaskEntries(inputs);
  return {
    needsHuman: pageEntries(entries.needsHuman, paging.needsHumanPage, paging.pageSize),
    ready: pageEntries(entries.ready, paging.readyPage, paging.pageSize),
  };
}
