/**
 * Shared judgment of what a workstream flow still owes the agent.
 *
 * Open flow children that wait on a person are not agent work: they keep the
 * parent open, but they must not keep a goal active or make the flow look like
 * available work. This module is the single place the flow goal gate, goal
 * lifecycle, and turn-end enforcement ask that question.
 */
import {
  getTask,
  getWorkstreamFlow,
  isTaskClosed,
  isTaskPaused,
  metadataList,
  openWaits,
  type TaskResult,
} from '@yapa/core';

/** A task's stored spec gate, when it is present as an object or JSON text. */
export function specGateOf(metadata: Record<string, any>): Record<string, any> | undefined {
  const raw = metadata?.spec_gate;
  if (!raw) return undefined;
  if (typeof raw === 'string') {
    try { return JSON.parse(raw) as Record<string, any>; } catch { return undefined; }
  }
  return typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, any> : undefined;
}

/**
 * Whether this task waits on a person, directly or through a dependency or a
 * spec-change target. This follows the same markers the session panel uses,
 * with extra lookup of open waits and spec-change targets.
 */
export async function taskNeedsHuman(task: TaskResult, seen: Set<string> = new Set()): Promise<boolean> {
  if (seen.has(task.id)) return false;
  seen.add(task.id);
  const metadata = task.metadata;
  if (isTaskPaused(metadata) && metadata.blockedNextActor !== 'agent') return true;
  const tags = metadataList(metadata.tags);
  if (tags.includes('needs-human') || tags.some(tag => tag.startsWith('needs:'))) return true;
  const gate = specGateOf(metadata);
  if (gate?.next_actor === 'human') return true;
  const request = metadata.spec_change_request;
  if (request && typeof request === 'object' && !Array.isArray(request) && !request.publishedRevisionId) return true;
  if (metadataList(metadata.waits_on).length
      && (await openWaits(metadata, task.collection).catch(() => [])).length) return true;
  for (const dependency of metadataList(metadata.depends_on)) {
    const dependencyTask = await getTask(dependency).catch(() => null);
    if (dependencyTask && !isTaskClosed(dependencyTask.metadata)
        && await taskNeedsHuman(dependencyTask, seen)) return true;
  }
  if (gate?.kind === 'spec-change' && typeof gate.target === 'string') {
    const target = await getTask(gate.target).catch(() => null);
    if (target && !isTaskClosed(target.metadata) && await taskNeedsHuman(target, seen)) return true;
  }
  return false;
}

export interface FlowOpenWork {
  /** The flow's current phase. */
  phase: string;
  /** Open required children of the flow parent. */
  open: TaskResult[];
  /** Open children that are agent work, not reserved to a person. */
  nonHuman: TaskResult[];
  /** A child could not be read; absence of agent work is not proven. */
  unknown: boolean;
}

/**
 * Classify the open required children of a workstream parent. Reading a child
 * can fail transiently, so callers must not treat `unknown` as "only human
 * work remains".
 */
export async function flowOpenWork(flowId: string): Promise<FlowOpenWork> {
  const view = await getWorkstreamFlow(flowId);
  const open: TaskResult[] = [];
  const nonHuman: TaskResult[] = [];
  let unknown = false;
  for (const id of view.children) {
    let task: TaskResult | null;
    try {
      task = await getTask(id);
    } catch {
      unknown = true;
      continue;
    }
    if (!task || isTaskClosed(task.metadata)) continue;
    open.push(task);
    if (!(await taskNeedsHuman(task, new Set()))) nonHuman.push(task);
  }
  return { phase: view.phase, open, nonHuman, unknown };
}
