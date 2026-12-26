/**
 * Parent tasks as session scopes (YAPA-FLOW-1, spec revision 8).
 *
 * A parent task (a program or flow parent) is a tracker, not a work item: it
 * is never claimed. A session selects a parent as its scope, its ready queue
 * offers only the parent's open, workable children that no other session
 * holds, and it claims those children one at a time. Selecting a parent is
 * not exclusive: several sessions may work the same parent's children at once.
 *
 * The parent's children are its direct `depends_on` tasks, and they must
 * cover all of its acceptance. When the last child closes, whichever session
 * closes it, the parent completes as done with its children's evidence as
 * its record, provided every child completed as done was verified with
 * recorded evidence.
 *
 * @module yapa/tasks/parent
 */
import { metadataList } from '../metadata-adapter.js';
import { isProgramTask, isTaskClosed, isTaskDone, taskResolution } from './status.js';
import { restartVerificationMarker } from './restart-contract.js';
import { getTask, completeTask, type TaskResult, type TaskUpdateContext } from './update.js';

/** A parent task: a program or flow parent tracker. */
export function isParentTask(metadata: Record<string, any> | undefined | null): boolean {
  return isProgramTask(metadata);
}

/** The parent's direct children (its `depends_on` tasks), as found in the store. */
export async function parentChildren(parent: TaskResult): Promise<TaskResult[]> {
  const out: TaskResult[] = [];
  for (const id of metadataList(parent.metadata.depends_on)) {
    if (!id || id === parent.id) continue;
    const child = await getTask(id).catch(() => null);
    if (child) out.push(child);
  }
  return out;
}

/** Open parents of a task: the program parents it blocks directly. */
export async function parentsOfTask(task: TaskResult): Promise<TaskResult[]> {
  const out: TaskResult[] = [];
  for (const id of metadataList(task.metadata.blocks)) {
    if (!id || id === task.id) continue;
    const parent = await getTask(id).catch(() => null);
    if (parent && isParentTask(parent.metadata) && !isTaskClosed(parent.metadata)) out.push(parent);
  }
  return out;
}

const evidenceOf = (m: Record<string, any>): string => (typeof m.evidence === 'string' ? m.evidence.trim() : '');
const clip = (s: string, max = 300): string => {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

export type ParentCompletion =
  /** The parent is complete: this call completed it, with its children's evidence. */
  | { status: 'completed'; parentId: string; evidence: string }
  /** Children are still open (held by any session, or not started). */
  | { status: 'open'; parentId: string; open: string[] }
  /** The parent has no children: nothing proves its work, so its missing children must be added. */
  | { status: 'no-children'; parentId: string }
  /** Every child closed, but none as done (all cancelled, duplicate or superseded). */
  | { status: 'nothing-done'; parentId: string }
  /** Children completed as done without recorded evidence: the parent cannot be completed on them. */
  | { status: 'missing-evidence'; parentId: string; children: string[] }
  /** Not an open parent (already closed, missing, or not a parent). */
  | { status: 'not-applicable'; parentId: string }
  /** The parent's completion was refused (for example by another gate); the reason is reported. */
  | { status: 'refused'; parentId: string; reason: string };

/** The record of a parent's children, used as the parent's acceptance evidence. */
export function parentEvidence(children: TaskResult[]): string {
  const lines = children.map(c => {
    const resolution = taskResolution(c.metadata) ?? 'done';
    const detail = resolution === 'done'
      ? evidenceOf(c.metadata)
      : String(c.metadata.close_reason ?? c.metadata.duplicate_of ?? c.metadata.superseded_by ?? '');
    return `- ${c.id} (${resolution}): ${clip(detail) || '(no detail)'}`;
  });
  return `All ${children.length} child task${children.length === 1 ? '' : 's'} closed:\n${lines.join('\n')}`;
}

/**
 * Complete the parent when every child is closed and each child completed as
 * done carries recorded evidence. Safe to call repeatedly and from any
 * session; it never throws for an ordinary refusal and reports why the parent
 * stays open instead.
 */
export async function completeParentIfFinished(parentId: string, ctx: TaskUpdateContext = {}): Promise<ParentCompletion> {
  const parent = await getTask(parentId).catch(() => null);
  if (!parent || !isParentTask(parent.metadata) || isTaskClosed(parent.metadata)) return { status: 'not-applicable', parentId };
  const children = await parentChildren(parent);
  if (!children.length) return { status: 'no-children', parentId };
  // A closed restart/verification gate without the host-verification marker
  // is still unresolved: non-done closure must not satisfy the handoff.
  const unresolved = children
    .filter(c => !isTaskClosed(c.metadata)
      || (!!restartVerificationMarker(c.metadata) && !restartVerificationMarker(c.metadata)!.verified_at))
    .map(c => c.id);
  if (unresolved.length) return { status: 'open', parentId, open: unresolved };
  const done = children.filter(c => isTaskDone(c.metadata));
  if (!done.length) return { status: 'nothing-done', parentId };
  const unevidenced = done.filter(c => !evidenceOf(c.metadata)).map(c => c.id);
  if (unevidenced.length) return { status: 'missing-evidence', parentId, children: unevidenced };
  const evidence = parentEvidence(children);
  try {
    await completeTask(parentId, undefined, { ...ctx, actor: ctx.actor ?? 'flow', claimDependencies: false }, {}, { evidence });
  } catch (e) {
    return { status: 'refused', parentId, reason: e instanceof Error ? e.message : String(e) };
  }
  const after = await getTask(parentId).catch(() => null);
  if (after && !isTaskClosed(after.metadata)) return { status: 'refused', parentId, reason: 'the parent stayed open after completion' };
  return { status: 'completed', parentId, evidence };
}

/** One line for a tool reply about a parent whose child just closed. Empty when there is nothing to say. */
export function describeParentCompletion(r: ParentCompletion): string {
  switch (r.status) {
    case 'completed': return `Parent ${r.parentId} completed: every child task is closed, and its children's evidence is recorded as its evidence.`;
    case 'missing-evidence': return `Parent ${r.parentId} stays open: ${r.children.join(', ')} completed as done without recorded evidence. Record their evidence (yapa_task_update evidence) so the parent can complete.`;
    case 'nothing-done': return `Parent ${r.parentId} stays open: every child closed, but none as done. Add the child tasks its work still needs, or close the parent with a reason.`;
    case 'no-children': return `Parent ${r.parentId} has no child tasks: add children that cover all of its acceptance.`;
    case 'refused': return `Parent ${r.parentId} could not be completed: ${r.reason}`;
    case 'open':
    case 'not-applicable': return '';
  }
}

/**
 * Coverage surfacing for a parent being selected: a parent with no children,
 * or whose acceptance is not covered by its children, needs the missing
 * children added. Whether acceptance is covered is a judgment, so this
 * returns the material for it (the parent's acceptance and its children)
 * plus the one deterministic finding: no children at all.
 */
export interface ParentCoverage {
  parentId: string;
  title: string;
  acceptance: string;
  children: Array<{ id: string; title: string; status: string; closed: boolean }>;
  /** True when the parent has no children: nothing can prove its work. */
  noChildren: boolean;
}

export async function parentCoverage(parentId: string): Promise<ParentCoverage | null> {
  const parent = await getTask(parentId).catch(() => null);
  if (!parent || !isParentTask(parent.metadata)) return null;
  const children = await parentChildren(parent);
  return {
    parentId: parent.id,
    title: parent.title,
    acceptance: String(parent.metadata.acceptance ?? '').trim(),
    children: children.map(c => ({
      id: c.id,
      title: c.title,
      status: String(c.metadata.status ?? 'pending'),
      closed: isTaskClosed(c.metadata),
    })),
    noChildren: children.length === 0,
  };
}

/** Text that asks the agent to check (and fix) a selected parent's child coverage. */
export function describeParentCoverage(c: ParentCoverage): string {
  if (c.noChildren) {
    return `Parent ${c.parentId} has no child tasks. Create child tasks that together cover all of its acceptance${c.acceptance ? ` ("${clip(c.acceptance, 400)}")` : ''} and link each one (yapa_task_add_dependency task_id ${c.parentId}, depends_on_id <child>) before working it.`;
  }
  const open = c.children.filter(x => !x.closed);
  return `Parent ${c.parentId} has ${c.children.length} child task${c.children.length === 1 ? '' : 's'} (${open.length} open). Its children must cover all of its acceptance${c.acceptance ? ` ("${clip(c.acceptance, 400)}")` : ''}; add a child for any part no child covers.`;
}

/**
 * What a session does next under a parent whose child it just closed: the
 * next open, workable child nobody else holds; else which children other
 * sessions hold and which it cannot take, so it neither skips them silently
 * nor treats the parent as finished.
 */
export async function parentNextStep(parentId: string, session?: string): Promise<string> {
  const parent = await getTask(parentId).catch(() => null);
  if (!parent || !isParentTask(parent.metadata) || isTaskClosed(parent.metadata)) return '';
  const { nextTasks } = await import('./next.js');
  const r = await nextTasks({ collection: parent.collection, parent: parentId, session });
  if (r.ready.length) {
    const next = r.ready[0];
    return `Next child of ${parentId}: ${next.id} (${next.title}). Claim it (yapa_task_update status in_progress) and continue.`;
  }
  const held = r.skipped.filter(s => s.reason.startsWith('claimed by'));
  const cannot = r.skipped.filter(s => !s.reason.startsWith('claimed by'));
  const parts: string[] = [];
  if (held.length) parts.push(`held by other sessions: ${held.map(s => `${s.id} (${s.reason})`).join('; ')}`);
  if (cannot.length) parts.push(`not workable by this session: ${cannot.map(s => `${s.id} (${s.reason})`).join('; ')}`);
  if (!parts.length) return '';
  return `No child of ${parentId} is ready for this session; the parent is not finished. Remaining children ${parts.join('; ')}.`;
}

/**
 * Lines for a tool reply after a child closed: per parent, either what
 * happened to it (completed, or why it stays open) or this session's next step.
 */
export async function describeChildClosure(completions: ParentCompletion[] | undefined, session?: string): Promise<string[]> {
  const lines: string[] = [];
  for (const c of completions ?? []) {
    const line = c.status === 'open'
      ? await parentNextStep(c.parentId, session).catch(() => '')
      : describeParentCompletion(c);
    if (line) lines.push(line);
  }
  return lines;
}
