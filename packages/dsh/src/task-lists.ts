/**
 * The session panel's two open-task lists: Needs Human and Others.
 *
 * Every session sees the same lists in the same order: nothing here depends
 * on which session created a task. The Host builds every entry and returns
 * one page per list, so the browser never receives the whole backlog.
 *
 * - Needs Human: tasks an agent cannot work because a person must act: paused
 *   tasks whose recorded next actor is a person (a missing next actor defaults
 *   to a person), tasks tagged `needs-human` or `needs:<user>`, tasks waiting
 *   on an open decision or question, tasks whose spec gate waits on a person,
 *   and open spec-change requests (a person must approve and publish the
 *   revision before the request can complete). A task that cannot proceed
 *   because an open dependency is itself in this list also belongs here,
 *   transitively.
 * - Others: every other open task this session may see; a task blocked only by
 *   agent work (including open dependencies on agent-workable tasks) stays
 *   here.
 *
 * A program (parent) task is not work: it appears as one entry in Others,
 * ranked by its own priority, while at least one of its children can be
 * claimed, with its children that do not need a person grouped under it.
 * Otherwise its children stand on their own and the parent is left out,
 * unless it itself needs a person (then it is listed alone under Needs
 * Human). A program with no visible or claimable child is left out. A
 * program nested under another program always gets its own entry.
 *
 * @module yapa/task-lists
 */
import type { YapaTaskEntry, YapaTaskListPage, YapaTaskView } from './status-types.js';

export const DEFAULT_TASK_PAGE_SIZE = 20;
export const MAX_TASK_PAGE_SIZE = 100;

const PRIORITY_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };

export interface TaskListInputs {
  /** Unclaimed open tasks this session may see (claims held elsewhere already removed). */
  tasks: readonly YapaTaskView[];
  /** Ids of every task that is not closed (for dependency checks). */
  openTaskIds: ReadonlySet<string>;
  /** Ids from `waits_on` that are still open decisions or questions. */
  openWaitIds: ReadonlySet<string>;
  /**
   * Every open task in the collection when known, including tasks hidden from
   * these lists by another session's claim. A dependency held elsewhere can
   * still make visible work wait on a person.
   */
  allOpenTasks?: readonly YapaTaskView[];
}

export interface TaskListPaging {
  needsHumanPage?: number;
  othersPage?: number;
  pageSize?: number;
}

/** Whether a task's next step belongs to a person. */
export function needsHuman(
  task: YapaTaskView,
  openWaitIds: ReadonlySet<string>,
  tasksById?: ReadonlyMap<string, YapaTaskView>,
  seen: Set<string> = new Set(),
): boolean {
  if (seen.has(task.id)) return false;
  seen.add(task.id);
  // A missing (or malformed) next actor defaults to a person. An agent-next
  // paused task is not automatically free of other human blocks: fall through
  // so its tags, gates, decisions and dependencies still count.
  if (task.paused && task.blockedNextActor !== 'agent') return true;
  const tags = task.tags ?? [];
  if (tags.includes('needs-human') || tags.some(tag => tag.startsWith('needs:'))) return true;
  if (task.specGate?.nextActor === 'human') return true;
  if (task.specChangeRequest && !task.specChangeRequest.publishedRevisionId) return true;
  if ((task.waitsOn ?? []).some(id => openWaitIds.has(id))) return true;
  for (const id of task.dependsOn ?? []) {
    const dependency = tasksById?.get(id);
    if (dependency && needsHuman(dependency, openWaitIds, tasksById, seen)) return true;
  }
  const target = task.specGate?.kind === 'spec-change' && task.specGate.target
    ? tasksById?.get(task.specGate.target)
    : undefined;
  return !!target && needsHuman(target, openWaitIds, tasksById, seen);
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

/** Split the open tasks into ordered Needs Human and Others entries (unpaged). */
export function buildTaskEntries(inputs: TaskListInputs): { needsHuman: YapaTaskEntry[]; others: YapaTaskEntry[] } {
  const human: YapaTaskEntry[] = [];
  const others: YapaTaskEntry[] = [];
  const byId = new Map<string, YapaTaskView>();
  for (const task of inputs.allOpenTasks ?? []) byId.set(task.id, task);
  for (const task of inputs.tasks) byId.set(task.id, task);
  // Work children (not programs) of each visible program parent. A program
  // nested under another program is never a child row: it gets its own entry.
  const childrenOf = new Map<string, YapaTaskView[]>();
  for (const task of inputs.tasks) {
    if (task.program || !task.parentId || !byId.get(task.parentId)?.program) continue;
    const list = childrenOf.get(task.parentId) ?? [];
    list.push(task);
    childrenOf.set(task.parentId, list);
  }
  // Pass 1: decide each program's entry, independent of list order.
  const grouped = new Set<string>();
  for (const parent of inputs.tasks) {
    if (!parent.program) continue;
    const children = childrenOf.get(parent.id) ?? [];
    const parentNeedsHuman = needsHuman(parent, inputs.openWaitIds, byId);
    if (children.some(child => claimable(child, inputs, byId))) {
      const agentChildren = children.filter(child => !needsHuman(child, inputs.openWaitIds, byId)).sort(compareTasks);
      for (const child of agentChildren) grouped.add(child.id);
      (parentNeedsHuman ? human : others).push({ task: parent, children: agentChildren });
    } else if (parentNeedsHuman) {
      // Waiting on a person: listed alone (children that need a person stand on their own too).
      (parentNeedsHuman ? human : others).push({ task: parent });
    }
    // Otherwise its children stand on their own and the parent is left out,
    // including a parent with no visible or claimable child.
  }
  // Pass 2: every other task stands alone.
  for (const task of inputs.tasks) {
    if (task.program || grouped.has(task.id)) continue;
    (needsHuman(task, inputs.openWaitIds, byId) ? human : others).push({ task });
  }
  const byPriority = (a: YapaTaskEntry, b: YapaTaskEntry) => compareTasks(a.task, b.task);
  return { needsHuman: human.sort(byPriority), others: others.sort(byPriority) };
}

/** One page of a list; page numbers are 1-based and clamped to the list. */
export function pageEntries(entries: readonly YapaTaskEntry[], page: number | undefined, pageSize: number | undefined): YapaTaskListPage {
  const size = Math.min(MAX_TASK_PAGE_SIZE, Math.max(1, Math.floor(pageSize ?? DEFAULT_TASK_PAGE_SIZE) || DEFAULT_TASK_PAGE_SIZE));
  const pages = Math.max(1, Math.ceil(entries.length / size));
  const current = Math.min(pages, Math.max(1, Math.floor(page ?? 1) || 1));
  const taskCount = entries.reduce((sum, entry) => sum + 1 + (entry.children?.length ?? 0), 0);
  return {
    total: entries.length,
    taskCount,
    page: current,
    pageSize: size,
    pages,
    entries: entries.slice((current - 1) * size, current * size),
  };
}

/** Both lists, one page each. */
export function buildTaskLists(inputs: TaskListInputs, paging: TaskListPaging = {}): { needsHuman: YapaTaskListPage; others: YapaTaskListPage } {
  const entries = buildTaskEntries(inputs);
  return {
    needsHuman: pageEntries(entries.needsHuman, paging.needsHumanPage, paging.pageSize),
    others: pageEntries(entries.others, paging.othersPage, paging.pageSize),
  };
}
