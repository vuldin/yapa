/**
 * Workstream flows: a durable program parent with required final child tasks
 * (documentation, tests, verification) and implementation children attached as
 * they are planned or discovered. The parent and children remain ordinary
 * tasks; this module owns the template, attachment and ordering edges.
 *
 * The final children wait for implementation children, and the verification
 * child waits for documentation and tests. While the parent is in the `plan`
 * phase, final children are not pullable (the task gates enforce that).
 */
import { withDocLock } from '../doc-lock.js';
import { metadataList } from '../metadata-adapter.js';
import { createTaskWithMetadata, type TaskPriority } from '../tasks/create.js';
import { addDependency } from '../tasks/dependencies.js';
import { listTasks } from '../tasks/list.js';
import { getTask, updateTask, type TaskResult } from '../tasks/update.js';
import {
  FINAL_FLOW_ROLES, TASK_FLOW_ROLES, isFinalFlowRole, isTaskClosed,
  TaskFlowError, isProgramTask, isTaskDone, type FinalFlowRole, type TaskFlowPhase, type TaskFlowRole,
} from '../tasks/status.js';
import {
  missingBriefFields, normalizeFlowBrief,
  type FlowBrief, type FlowBriefField,
} from './brief.js';

/** A flow operation was invalid (wrong task kind, a cycle, a final child as implementation, ...). */
export class FlowError extends TaskFlowError {}

export interface WorkstreamFlowOptions {
  collection: string;
  title: string;
  /** Idempotency key: one open workstream flow per key. */
  key?: string;
  /** Original request/context recorded on the parent notes. */
  request?: string;
  notes?: string;
  priority?: TaskPriority;
  tags?: string[];
  value?: string;
  acceptance?: string;
  non_goals?: string;
  size_hint?: string;
  /** Structured brief; missing fields keep the new flow in the clarify phase. */
  brief?: FlowBrief;
  createdBySession?: string;
  createdByActor?: string;
}

export interface WorkstreamFlowView {
  parentId: string;
  collection: string;
  title: string;
  phase: TaskFlowPhase;
  brief: FlowBrief;
  missing_brief: FlowBriefField[];
  /** Final child ids by role; absent only when the flow is malformed/partially created. */
  final: Partial<Record<FinalFlowRole, string>>;
  implementation: string[];
  /** All children in the parent's dependency graph. */
  children: string[];
  /**
   * A plain parent: a program parent made by hand (no flow_kind) that has no
   * documentation/tests/verification children. It is not a workstream flow,
   * so it needs no brief and no final children: its own children carry
   * their docs and tests, and it completes when they all close
   * (vuldin-884).
   */
  plain: boolean;
}

export interface EnsuredWorkstreamFlow extends WorkstreamFlowView {
  /** True when this call created the program parent. */
  created: boolean;
}

const clipTitle = (s: string, max = 140): string => {
  const clean = s.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};

/** A workstream parent, including legacy tasks tagged `program` before the explicit marker existed. */
export function isWorkstreamFlowParent(metadata: Record<string, any> | undefined | null): boolean {
  return isProgramTask(metadata) && (metadata?.flow_kind === 'workstream' || metadata?.flow_kind === undefined);
}

const roleTitle = (role: FinalFlowRole, title: string): string => {
  const short = clipTitle(title, 100);
  switch (role) {
    case 'documentation': return `Documentation update for ${short}`;
    case 'tests': return `Comprehensive tests for ${short}`;
    case 'verification': return `Final integration verification and review for ${short}`;
  }
};

function finalChildSpec(role: FinalFlowRole, title: string) {
  switch (role) {
    case 'documentation':
      return {
        title: roleTitle(role, title),
        value: 'The workstream changes behavior or interfaces that must be documented. A cross-cutting documentation pass ensures the final docs match the combined result.',
        acceptance: 'All documentation affected by the workstream is updated for the combined change, cross-document consistency is checked, and evidence is recorded.',
        non_goals: "Rewriting each implementation child's targeted documentation; unrelated documentation cleanup.",
        size_hint: '<= 1 day',
      };
    case 'tests':
      return {
        title: roleTitle(role, title),
        value: 'Final verification must cover cross-change interactions and coverage gaps, not only each implementation child\'s targeted tests.',
        acceptance: 'Coverage gaps and integration/regression tests for the workstream are added; the full relevant test suite passes; evidence is recorded.',
        non_goals: "Duplicating each implementation child's targeted tests; unrelated test cleanup.",
        size_hint: '<= 1 day',
      };
    case 'verification':
      return {
        title: roleTitle(role, title),
        value: 'The combined workstream needs final cross-cutting verification and review before the parent can close.',
        acceptance: 'All required children are complete with evidence; the combined diff builds and relevant tests pass; review findings are resolved; final acceptance evidence is recorded.',
        non_goals: 'No new implementation scope beyond fixes needed to pass verification; not a substitute for per-child verification.',
        size_hint: '<= 1 day',
      };
  }
}

function parentNotes(title: string, options: WorkstreamFlowOptions, children: Partial<Record<FinalFlowRole, string>>): string {
  const lines: string[] = [];
  if (options.notes?.trim()) lines.push(options.notes.trim());
  if (options.request?.trim()) lines.push(`Request:\n${options.request.trim().slice(0, 1200)}`);
  lines.push(
    `Workstream program parent (flow: workstream) for "${clipTitle(title, 100)}". This is a tracker, not pullable work.`,
    'Required final children (wired as blockers of this parent):\n'
      + FINAL_FLOW_ROLES.map(r => `- ${r}: ${children[r] ?? '(pending creation)'}`).join('\n'),
    'Attach every implementation child with attachImplementationChild so the final documentation, tests and verification children also wait for it. The flow stays in the plan phase until the first implementation child is attached.',
  );
  return lines.join('\n\n');
}

/** Flow role from explicit metadata, with tags `flow:<role>` as the legacy fallback. */
export function taskFlowRole(metadata: Record<string, any> | undefined | null): TaskFlowRole | undefined {
  const role = metadata?.flow_role;
  if (typeof role === 'string' && (TASK_FLOW_ROLES as readonly string[]).includes(role)) return role as TaskFlowRole;
  const tags = metadataList(metadata?.tags);
  for (const role of TASK_FLOW_ROLES) if (tags.includes(`flow:${role}`)) return role;
  return undefined;
}

function flowRoleOf(task: TaskResult): TaskFlowRole | undefined {
  return taskFlowRole(task.metadata);
}

async function collectionTasks(collection: string): Promise<TaskResult[]> {
  return listTasks({ collection, includeComplete: true, includeUpcoming: true });
}

/** Read a workstream flow's current children from the dependency graph. */
export async function getWorkstreamFlow(parentId: string): Promise<WorkstreamFlowView> {
  const parent = await getTask(parentId);
  if (!parent) throw new FlowError(`Task ${parentId} not found`);
  if (!isWorkstreamFlowParent(parent.metadata)) {
    throw new FlowError(`${parentId} is not a workstream program parent`);
  }
  const all = await collectionTasks(parent.collection);
  const byId = new Map(all.map(t => [t.id, t]));
  const childIds = metadataList(parent.metadata.depends_on);
  const children = childIds.map(id => byId.get(id)).filter((t): t is TaskResult => !!t);
  const final: Partial<Record<FinalFlowRole, string>> = {};
  for (const role of FINAL_FLOW_ROLES) {
    const match = children.find(t => flowRoleOf(t) === role);
    if (match) final[role] = match.id;
  }
  const implementation = children
    .filter(t => !isFinalFlowRole(flowRoleOf(t)))
    .map(t => t.id);
  const brief = normalizeFlowBrief(parent.metadata.flow_brief);
  const plain = parent.metadata.flow_kind !== 'workstream' && Object.keys(final).length === 0;
  const missing_brief = plain ? [] : missingBriefFields(brief);
  return {
    parentId: parent.id,
    collection: parent.collection,
    title: parent.title,
    phase: plain
      ? 'execute'
      : (parent.metadata.flow_phase as TaskFlowPhase | undefined) ?? (missing_brief.length ? 'clarify' : 'plan'),
    brief,
    missing_brief,
    plain,
    final,
    implementation,
    children: children.map(t => t.id),
  };
}

/** Program/workstream parents whose required-work graph includes `taskId` (the task itself when it is a parent). */
export async function workstreamParentsOfTask(taskId: string): Promise<TaskResult[]> {
  const task = await getTask(taskId);
  if (!task) return [];
  const candidates = new Set<string>();
  if (isWorkstreamFlowParent(task.metadata)) candidates.add(task.id);
  for (const id of metadataList(task.metadata.blocks)) candidates.add(id);
  const out: TaskResult[] = [];
  for (const id of candidates) {
    const t = id === task.id ? task : await getTask(id).catch(() => null);
    if (t && isWorkstreamFlowParent(t.metadata)) out.push(t);
  }
  return out;
}

function finalChildIds(parent: TaskResult, all: TaskResult[]): Partial<Record<FinalFlowRole, string>> {
  const byId = new Map(all.map(t => [t.id, t]));
  const out: Partial<Record<FinalFlowRole, string>> = {};
  for (const id of metadataList(parent.metadata.depends_on)) {
    const t = byId.get(id);
    const role = t ? flowRoleOf(t) : undefined;
    if (t && isFinalFlowRole(role)) out[role] = t.id;
  }
  return out;
}

/** All final-role children in the parent's graph (including any duplicate role entries). */
function allFinalChildIds(parent: TaskResult, all: TaskResult[]): string[] {
  const byId = new Map(all.map(t => [t.id, t]));
  return metadataList(parent.metadata.depends_on)
    .filter(id => {
      const t = byId.get(id);
      return !!t && isFinalFlowRole(flowRoleOf(t));
    });
}

/**
 * Create (or reuse, by key) a workstream program parent and ensure its
 * documentation, tests and verification children exist with blocking edges.
 * Implementation children are attached later with attachImplementationChild.
 */
export async function ensureWorkstreamFlow(options: WorkstreamFlowOptions): Promise<EnsuredWorkstreamFlow> {
  if (!options.title.trim()) throw new FlowError('a workstream flow needs a title');
  const brief: FlowBrief = normalizeFlowBrief({
    ...options.brief,
    outcome: options.brief?.outcome ?? options.value,
    acceptance: options.brief?.acceptance ?? options.acceptance,
    non_goals: options.brief?.non_goals ?? options.non_goals,
  });
  const initialPhase: TaskFlowPhase = missingBriefFields(brief).length ? 'clarify' : 'plan';
  const run = async (): Promise<EnsuredWorkstreamFlow> => {
    let parent: TaskResult | undefined;
    if (options.key) {
      const all = await listTasks({ collection: options.collection, includeComplete: true, includeUpcoming: true });
      const matches = all.filter(t =>
        isWorkstreamFlowParent(t.metadata)
        && t.metadata.flow_key === options.key);
      // A key identifies one durable flow: an open flow wins, but a completed
      // one is still returned instead of silently creating a second parent.
      parent = matches.find(t => !isTaskClosed(t.metadata))
        ?? matches.sort((a, b) => Number(b.metadata.created_at ?? 0) - Number(a.metadata.created_at ?? 0))[0];
    }
    if (parent && isTaskClosed(parent.metadata)) {
      return { ...(await getWorkstreamFlow(parent.id)), created: false };
    }
    const created = !parent;
    if (!parent) {
      const made = await createTaskWithMetadata(clipTitle(options.title), {
        status: 'pending',
        priority: options.priority ?? 'medium',
        program: true,
        flow_kind: 'workstream',
        ...(options.key ? { flow_key: options.key } : {}),
        flow_phase: initialPhase,
        flow_brief: brief,
        value: options.value ?? brief.outcome ?? `Complete the workstream "${clipTitle(options.title, 100)}" through its required child tasks.`,
        acceptance: options.acceptance ?? brief.acceptance ?? 'All required flow children (implementation, documentation, tests and verification) are complete with evidence and the workstream outcome is verified.',
        non_goals: options.non_goals ?? brief.non_goals,
        size_hint: options.size_hint ?? 'program tracker (children <= 1 day)',
        tags: ['program', 'flow', ...(options.tags ?? [])],
        notes: options.notes ?? '',
        created_by_session: options.createdBySession,
        created_by_actor: options.createdByActor ?? 'flow',
      }, options.collection, { allowDuplicate: true });
      const madeParent = await getTask(made.id);
      if (!madeParent) throw new FlowError(`created flow parent ${made.id} could not be read back`);
      parent = madeParent;
    }

    let all = await collectionTasks(parent.collection);
    const finals = finalChildIds(parent, all);
    let changed = false;
    for (const role of FINAL_FLOW_ROLES) {
      if (finals[role]) continue;
      const spec = finalChildSpec(role, parent.title);
      const made = await createTaskWithMetadata(spec.title, {
        status: 'pending',
        priority: options.priority ?? parent.metadata.priority ?? 'medium',
        flow_kind: 'workstream',
        flow_role: role,
        ...(options.key ? { flow_key: options.key } : {}),
        value: spec.value,
        acceptance: spec.acceptance,
        non_goals: spec.non_goals,
        size_hint: spec.size_hint,
        tags: ['flow', `flow:${role}`, ...(options.tags ?? [])],
        created_by_session: options.createdBySession,
        created_by_actor: options.createdByActor ?? 'flow',
      }, parent.collection, { allowDuplicate: true });
      finals[role] = made.id;
      changed = true;
    }
    if (changed) all = await collectionTasks(parent.collection);

    // Required edges: every final child blocks the parent; verification also
    // waits for documentation and tests. addDependency is idempotent.
    for (const role of FINAL_FLOW_ROLES) {
      const id = finals[role];
      if (id) await addDependency(parent.id, id);
    }
    if (finals.verification) {
      if (finals.documentation) await addDependency(finals.verification, finals.documentation);
      if (finals.tests) await addDependency(finals.verification, finals.tests);
    }

    const impl = metadataList((await getTask(parent.id))?.metadata.depends_on)
      .map(id => all.find(t => t.id === id))
      .filter((t): t is TaskResult => !!t && !isFinalFlowRole(flowRoleOf(t)));
    const existingBrief = normalizeFlowBrief(parent.metadata.flow_brief);
    // Existing answers win; a re-ensure may fill only fields that are still missing.
    const mergedBrief = normalizeFlowBrief({ ...brief, ...existingBrief });
    const briefMissing = missingBriefFields(mergedBrief);
    const currentPhase = (parent.metadata.flow_phase as TaskFlowPhase | undefined) ?? 'plan';
    const phaseBase: TaskFlowPhase = currentPhase === 'clarify' && briefMissing.length === 0 ? 'plan' : currentPhase;
    const phase: TaskFlowPhase = impl.length && phaseBase === 'plan'
      ? 'execute'
      : phaseBase;
    const updates: Record<string, any> = {};
    // Normalize a legacy tag-only parent to the explicit marker; whether it
    // is a program parent is already decided by the helpers above.
    if (parent.metadata.program !== true) updates.program = true;
    if (parent.metadata.flow_kind !== 'workstream') updates.flow_kind = 'workstream';
    if (JSON.stringify(mergedBrief) !== JSON.stringify(existingBrief)) updates.flow_brief = mergedBrief;
    if (mergedBrief.outcome && parent.metadata.value !== mergedBrief.outcome) updates.value = mergedBrief.outcome;
    if (mergedBrief.acceptance && parent.metadata.acceptance !== mergedBrief.acceptance) updates.acceptance = mergedBrief.acceptance;
    if (mergedBrief.non_goals && parent.metadata.non_goals !== mergedBrief.non_goals) updates.non_goals = mergedBrief.non_goals;
    if (phase !== parent.metadata.flow_phase) updates.flow_phase = phase;
    if (created || !String(parent.metadata.notes ?? '').trim()) {
      updates.notes = parentNotes(parent.title, options, finals);
    }
    if (Object.keys(updates).length) await updateTask(parent.id, updates);

    const view = await getWorkstreamFlow(parent.id);
    return { ...view, created };
  };
  return options.key
    ? withDocLock(options.collection, `__flow_key__:${options.key}`, run)
    : run();
}

/**
 * Merge collected brief answers into a workstream parent and advance it from
 * `clarify` to `plan` once every required brief field is present.
 */
export async function updateWorkstreamBrief(parentId: string, answers: Partial<FlowBrief>): Promise<WorkstreamFlowView> {
  const parent = await getTask(parentId);
  if (!parent) throw new FlowError(`Task ${parentId} not found`);
  if (!isWorkstreamFlowParent(parent.metadata)) {
    throw new FlowError(`${parentId} is not a workstream program parent`);
  }
  return withDocLock(parent.collection, parentId, async () => {
    const fresh = await getTask(parentId);
    if (!fresh) throw new FlowError(`Task ${parentId} not found`);
    if (isTaskClosed(fresh.metadata)) return getWorkstreamFlow(parentId);
    const current = normalizeFlowBrief(fresh.metadata.flow_brief);
    const merged = normalizeFlowBrief({ ...current, ...normalizeFlowBrief(answers) });
    const missing = missingBriefFields(merged);
    const currentPhase = (fresh.metadata.flow_phase as TaskFlowPhase | undefined)
      ?? (missingBriefFields(current).length ? 'clarify' : 'plan');
    const phase: TaskFlowPhase = currentPhase === 'clarify' && missing.length === 0 ? 'plan' : currentPhase;
    const updates: Record<string, any> = { flow_brief: merged };
    if (phase !== fresh.metadata.flow_phase) updates.flow_phase = phase;
    if (merged.outcome) updates.value = merged.outcome;
    if (merged.acceptance) updates.acceptance = merged.acceptance;
    if (merged.non_goals) updates.non_goals = merged.non_goals;
    await updateTask(parentId, updates);
    return getWorkstreamFlow(parentId);
  });
}

async function dependsTransitively(fromId: string, targetId: string, seen = new Set<string>()): Promise<boolean> {
  if (fromId === targetId) return true;
  if (seen.has(fromId)) return false;
  seen.add(fromId);
  const task = await getTask(fromId).catch(() => null);
  if (!task) return false;
  for (const dep of metadataList(task.metadata.depends_on)) {
    if (await dependsTransitively(dep, targetId, seen)) return true;
  }
  return false;
}

/**
 * Attach an implementation child to a workstream flow. The child becomes a
 * blocker of the parent and of every required final child (documentation,
 * tests, verification); the parent leaves the `plan` phase on the first
 * implementation child. Repeating the call is a no-op; a cycle or a final
 * child used as implementation is refused.
 */
export async function attachImplementationChild(parentId: string, childId: string): Promise<WorkstreamFlowView> {
  const parent = await getTask(parentId);
  if (!parent) throw new FlowError(`Task ${parentId} not found`);
  if (!isWorkstreamFlowParent(parent.metadata)) {
    throw new FlowError(`${parentId} is not a workstream program parent`);
  }
  if (parentId === childId) throw new FlowError('a workstream parent cannot be its own implementation child');
  return withDocLock(parent.collection, parentId, async () => {
    const fresh = await getTask(parentId);
    if (!fresh) throw new FlowError(`Task ${parentId} not found`);
    if (isTaskClosed(fresh.metadata)) {
      throw new FlowError(`workstream ${parentId} is closed; reopen it or start a new flow`);
    }
    if ((fresh.metadata.flow_phase as TaskFlowPhase | undefined) === 'clarify') {
      throw new FlowError(`workstream ${parentId} needs clarification before implementation children can be attached`);
    }
    const child = await getTask(childId);
    if (!child) throw new FlowError(`Task ${childId} not found`);
    if (isProgramTask(child.metadata)) throw new FlowError(`${childId} is a program parent, not an implementation child`);
    const existingRole = flowRoleOf(child);
    if (isFinalFlowRole(existingRole)) {
      throw new FlowError(`${childId} is a required ${existingRole} child and cannot be attached as implementation`);
    }
    if (await dependsTransitively(childId, parentId)) {
      throw new FlowError(`attaching ${childId} under ${parentId} would create a dependency cycle`);
    }
    const all = await collectionTasks(fresh.collection);
    const byId = new Map(all.map(t => [t.id, t]));
    const alreadyChild = metadataList(fresh.metadata.depends_on).includes(childId);
    const finals = finalChildIds(fresh, all);
    const finalIds = allFinalChildIds(fresh, all);
    const existingParents = await workstreamParentsOfTask(childId);
    const otherParent = existingParents.find(p => p.id !== parentId);
    if (otherParent) {
      throw new FlowError(`${childId} already belongs to workstream ${otherParent.id}; detach it there first`);
    }
    // An existing open task may have been created under another flow (for
    // example a change flow). Adopting it as an implementation child ends that
    // old flow identity; the task stays the same task, not a duplicate child.
    const fromOtherFlow = !!child.metadata.flow_key && !!fresh.metadata.flow_key
      && child.metadata.flow_key !== fresh.metadata.flow_key;
    const childUpdates: Record<string, any> = {};
    if (child.metadata.flow_role !== 'implementation' || child.metadata.flow_kind !== 'workstream') {
      childUpdates.flow_role = 'implementation';
      childUpdates.flow_kind = 'workstream';
    }
    if (fromOtherFlow) {
      childUpdates.flow_key = undefined;
      if (child.metadata.flow_phase !== undefined) childUpdates.flow_phase = undefined;
    }
    if (Object.keys(childUpdates).length) await updateTask(childId, childUpdates);
    await addDependency(parentId, childId);
    for (const id of finalIds) {
      if (id === childId) continue;
      await addDependency(id, childId);
      // The final pass certified the earlier implementation; a newly
      // required child invalidates it and the pass must run again.
      const finalTask = byId.get(id);
      if (!alreadyChild && finalTask && isTaskDone(finalTask.metadata)) await updateTask(id, { status: 'pending' });
    }
    // A partially linked duplicate final child must also block the parent;
    // this is a repair, not a new role.
    for (const role of FINAL_FLOW_ROLES) {
      const id = finals[role];
      if (id && id !== childId) await addDependency(parentId, id);
    }
    if ((fresh.metadata.flow_phase ?? 'plan') === 'plan') {
      await updateTask(parentId, { flow_phase: 'execute' });
    }
    return getWorkstreamFlow(parentId);
  });
}

/** Whether all required flow children of a workstream parent are closed. */
export async function workstreamOpenChildren(parentId: string): Promise<string[]> {
  const view = await getWorkstreamFlow(parentId);
  const open: string[] = [];
  for (const id of view.children) {
    const t = await getTask(id).catch(() => null);
    if (!t || !isTaskClosed(t.metadata)) open.push(id);
  }
  return open;
}
