/**
 * Single-batch spec-change model (YAPA-SPECS-1).
 *
 * A project target keeps at most one open spec-change batch task. Every need
 * for a change — from a task's spec check, an agent-opened request, or an
 * explicit caller — adds a deduplicated change item to that batch instead of
 * creating another open spec-change request task. The batch's proposed-change
 * text is the review brief for the changes it collects.
 *
 * Baseline changes are not part of a project batch; callers route them to the
 * baseline-decision path (or, for legacy baseline requests, the per-request
 * path), and this module refuses to fold them in.
 *
 * The batch task keeps the shared `spec_change_request` marker so every
 * existing surface (admission exemption, publication, completion guard,
 * gates) treats it as the internal spec-change task. Its extra
 * `spec_change_batch` metadata carries the change items, the versioned review
 * brief, the freeze state and the pending proposal record.
 */
import { getDocumentsByFilter } from '../store/index.js';
import { withDocLock } from '../doc-lock.js';
import { metadataList } from '../metadata-adapter.js';
import { isTaskClosed } from '../tasks/status.js';
import { createHash } from 'node:crypto';
import { getActiveProjectSpec, baselineDerivedClauseIds } from './store.js';
import { analyzeSpecRevision } from './change-policy.js';
import { isSpecChangeRequestTask, type SpecChangeRequest } from './admission.js';
import {
  isPrefixedProjectClauseId,
  isSpecChangeTarget,
  projectSpecChangeTarget,
  projectTargetClauseViolation,
  specChangeTargetPlainText,
  type SpecChangeTarget,
} from './target.js';

// Loaded lazily: the task modules import this module for spec-change gating,
// and a static cycle would hide task-creation seams from tests that mock them.
const taskCreate = () => import('../tasks/create.js');
const taskUpdate = () => import('../tasks/update.js');
const taskDeps = () => import('../tasks/dependencies.js');

export class SpecChangeBatchError extends Error {
  readonly code: string = 'spec_change';
  constructor(message: string) {
    super(message);
    this.name = 'SpecChangeBatchError';
  }
}

/** How one change item ended up: open, published, or closed without a revision. */
export type SpecChangeItemDisposition = 'open' | 'pending' | 'published' | 'withdrawn' | 'rejected' | 'baseline';

/** One need collected in a batch: what to change, why, and which tasks wait on it. */
export interface SpecChangeItem {
  /** Stable id inside the batch (`item-1`, `item-2`, ...). */
  id: string;
  /** Dedupe key of the source that raised the need (trigger task id, request id, or caller source). */
  source: string;
  /** Legacy per-request task this item was migrated from, when any. */
  sourceRequestId?: string;
  /** Tasks whose checks or requests raised this item. */
  sourceTaskIds: string[];
  /** Target clauses, including proposed new clause ids a revision would add. */
  clauses: string[];
  /** The change goal: what the change should achieve. */
  goal: string;
  /** Enough detail for an agent to generate the change. */
  details?: string;
  /** Tasks blocked by this batch because of this item. */
  waitingTaskIds: string[];
  /** Revision the need was recorded against (history; the batch re-bases when the spec moves). */
  originalRevisionId: string;
  disposition: SpecChangeItemDisposition;
  addedAt: number;
  addedBy?: string;
}

/** The batch's review brief (its proposed-change text), versioned for stale-write refusal. */
export interface SpecChangeBrief {
  text: string;
  /** Incremented whenever the text changes (manual or generated). */
  version: number;
  /** True once a person/agent explicitly wrote the text, so generated updates leave it alone. */
  edited?: boolean;
  updatedAt?: number;
  updatedBy?: string;
}

export type SpecChangeBatchState = 'collecting' | 'frozen' | 'published';

/** The frozen proposal record while a proposal is pending. */
export interface SpecChangeProposalRecord {
  id: string;
  contentHash: string;
  evidence?: string;
  parentRevisionId: string;
  /** The brief version the proposal was generated from. */
  briefVersion: number;
  proposedAt: number;
  proposedBy?: string;
  sessionId?: string;
}

export interface SpecChangeBatch {
  target: SpecChangeTarget;
  /** Active revision the batch is open against; updated when the spec is re-based for a proposal. */
  revisionId: string;
  items: SpecChangeItem[];
  brief: SpecChangeBrief;
  state: SpecChangeBatchState;
  proposal?: SpecChangeProposalRecord;
  /** Proposal ids invalidated because the batch's change set changed after they were shown. */
  invalidatedProposalIds?: string[];
  nextItemNumber: number;
  publishedRevisionId?: string;
  publishedAt?: number;
}

/** Whether a task carries the single-batch metadata (as opposed to a legacy per-request task). */
export function isSpecChangeBatchTask(metadata: Record<string, any> | undefined | null): boolean {
  const batch = metadata?.spec_change_batch;
  return !!batch && typeof batch === 'object'
    && isSpecChangeTarget(batch.target)
    && Array.isArray(batch.items)
    && !!batch.brief && typeof batch.brief === 'object';
}

/** Descriptions for the batch's change items, used in prompts, cards and reports. */
export function specChangeItemLines(item: SpecChangeItem): string[] {
  const lines = [
    `- ${item.id}: ${item.goal}`,
    `  clauses: ${item.clauses.join(', ') || '(none)'}${item.sourceRequestId ? `; from request ${item.sourceRequestId}` : ''}`,
  ];
  if (item.details) lines.push(`  details: ${item.details}`);
  if (item.waitingTaskIds.length) lines.push(`  waiting tasks: ${item.waitingTaskIds.join(', ')}`);
  lines.push(`  disposition: ${item.disposition}`);
  return lines;
}

/** The one open batch task title for a project target. */
export function specChangeBatchTitle(collection: string, target: SpecChangeTarget): string {
  return `Spec-change batch: ${specChangeTargetPlainText(collection, target)}`;
}

export function specChangeBatchClauses(batch: Pick<SpecChangeBatch, 'items'>): string[] {
  return [...new Set(batch.items.flatMap(item => item.clauses))].sort();
}

/** Deterministic review-brief text generated from the change items (used until someone edits it). */
export function defaultSpecChangeBrief(items: SpecChangeItem[]): string {
  if (!items.length) return '';
  return items.map(item => [
    `Change goal: ${item.goal}`,
    ...(item.details ? [`Details: ${item.details}`] : []),
    `Target clauses: ${item.clauses.join(', ')}.`,
    `Generate the revised spec against the currently active revision; this need was recorded against ${item.originalRevisionId}, which may no longer be active.`,
  ].join('\n')).join('\n\n');
}

/** The current review brief text, generating it from items when it was never edited. */
export function specChangeBriefText(batch: Pick<SpecChangeBatch, 'items' | 'brief'>): string {
  if (batch.brief.edited && batch.brief.text.trim()) return batch.brief.text;
  return batch.brief.text.trim() ? batch.brief.text : defaultSpecChangeBrief(batch.items);
}

export interface OpenSpecChangeBatch {
  id: string;
  collection: string;
  title: string;
  metadata: Record<string, any>;
  batch: SpecChangeBatch;
  request: SpecChangeRequest;
}

function batchOf(doc: { id: string; content?: string; metadata: Record<string, any> }, collection: string): OpenSpecChangeBatch {
  return {
    id: doc.id,
    collection,
    title: String(doc.metadata.title ?? doc.content ?? ''),
    metadata: doc.metadata,
    batch: doc.metadata.spec_change_batch as SpecChangeBatch,
    request: doc.metadata.spec_change_request as SpecChangeRequest,
  };
}

/** Every open spec-change batch for a collection, optionally narrowed to one target. */
export async function listOpenSpecChangeBatches(collection: string, target?: SpecChangeTarget): Promise<OpenSpecChangeBatch[]> {
  const docs = (await getDocumentsByFilter(collection, { type: 'task' }, 5000))
    .filter(doc => doc.metadata.archived !== true
      && !isTaskClosed(doc.metadata)
      && isSpecChangeBatchTask(doc.metadata)
      && (target === undefined || doc.metadata.spec_change_batch.target === target));
  return docs.map(doc => batchOf(doc, collection));
}

/** Find the single open batch task for a target; throws when more than one exists. */
export async function findOpenSpecChangeBatch(collection: string, target: SpecChangeTarget): Promise<OpenSpecChangeBatch | undefined> {
  const open = await listOpenSpecChangeBatches(collection, target);
  if (open.length > 1) {
    throw new SpecChangeBatchError(
      `more than one open spec-change batch for target ${target} (${open.map(o => o.id).join(', ')}): stop and report instead of choosing one`,
    );
  }
  return open[0];
}

function normalizeClauseList(clauses: readonly string[]): string[] {
  return [...new Set(clauses.map(value => String(value ?? '').trim()).filter(Boolean))].sort();
}

/** Validate the target clauses of a project change item. Baseline-derived and malformed ids are refused. */
export async function validateSpecChangeItemClauses(
  project: string,
  clauses: readonly string[],
  target: SpecChangeTarget,
  activeClauseIds?: readonly string[],
): Promise<string[]> {
  const normalized = normalizeClauseList(clauses);
  if (!normalized.length) throw new SpecChangeBatchError('a change item needs at least one target clause id');
  if (target === 'baseline') {
    throw new SpecChangeBatchError('baseline changes are not part of a project spec-change batch; use the baseline-change path');
  }
  if (target !== projectSpecChangeTarget(project)) {
    throw new SpecChangeBatchError(`a spec-change batch for ${project} cannot target ${target}`);
  }
  const baselineIds = await baselineDerivedClauseIds(project);
  const violation = projectTargetClauseViolation(target, normalized, baselineIds);
  if (violation) throw new SpecChangeBatchError(violation);
  const active = await getActiveProjectSpec(project);
  const known = new Set(activeClauseIds ?? active?.clauses.map(clause => clause.id) ?? []);
  const unknown = normalized.filter(id => !known.has(id));
  const bad = unknown.filter(id => !isPrefixedProjectClauseId(id) || baselineIds.includes(id));
  if (bad.length) {
    throw new SpecChangeBatchError(
      `spec-change item cites unknown clause${bad.length === 1 ? '' : 's'} ${bad.join(', ')}: a new clause id must carry the project prefix (for example YAPA-...)`,
    );
  }
  return normalized;
}

export interface AddSpecChangeItemInput {
  project: string;
  /** Defaults to the project's own spec target. Baseline targets are refused. */
  target?: SpecChangeTarget;
  /** Dedupe key of the trigger. Defaults to `trigger:<goal>`. */
  source?: string;
  /** Legacy per-request task this need came from (migration). */
  sourceRequestId?: string;
  /** Tasks whose checks/requests raised this need. */
  sourceTaskIds?: string[];
  clauses: string[];
  /** The change goal. */
  goal: string;
  /** Enough detail for an agent to generate the change. */
  details?: string;
  /** Tasks blocked by the batch because of this item. */
  waitingTaskIds?: string[];
  /** Seed text for the review brief when the batch is created. */
  briefText?: string;
  originalRevisionId?: string;
  addedBy?: string;
  /** Internal: keep waiting-task dependencies out of this call (the caller links them itself). */
  skipWaitingTaskLinks?: boolean;
}

export interface AddSpecChangeItemResult {
  batchId: string;
  createdBatch: boolean;
  /** The item the need landed in (new or merged). */
  item: SpecChangeItem;
  /** True when an existing item for the same source absorbed this need. */
  merged: boolean;
  /** True when adding this need invalidated a frozen pending proposal. */
  invalidatedProposal: boolean;
  batch: SpecChangeBatch;
  clauses: string[];
  target: SpecChangeTarget;
  waitingTaskIds: string[];
}

const SPEC_CHANGE_BATCH_LOCK = '__spec_change_batch__';

function mergeUnique(existing: readonly string[], incoming: readonly string[] | undefined): string[] {
  return [...new Set([...existing, ...(incoming ?? [])].map(v => String(v ?? '').trim()).filter(Boolean))].sort();
}

function sameItemSource(item: SpecChangeItem, input: Pick<AddSpecChangeItemInput, 'source' | 'sourceRequestId'>): boolean {
  if (input.sourceRequestId && item.sourceRequestId === input.sourceRequestId) return true;
  return !!input.source && item.source === input.source;
}

function nextItemDisposition(): SpecChangeItemDisposition {
  return 'open';
}

/**
 * Add a need to the project target's single open batch — creating that batch
 * when none is open — and merge it into an existing item for the same source.
 * Serialized across processes by the per-collection batch lock, so concurrent
 * contributions never create a second open batch.
 */
export async function addSpecChangeItem(input: AddSpecChangeItemInput): Promise<AddSpecChangeItemResult> {
  const project = input.project.trim();
  if (!project) throw new SpecChangeBatchError('a spec-change batch needs a project/collection');
  const active = await getActiveProjectSpec(project);
  if (!active) throw new SpecChangeBatchError(`project ${project} has no active project spec`);
  const target = input.target ?? projectSpecChangeTarget(project);
  if (!isSpecChangeTarget(target)) throw new SpecChangeBatchError(`unknown spec-change target: ${String(input.target)}`);
  if (target === 'baseline') {
    throw new SpecChangeBatchError('baseline changes are not part of a project spec-change batch; use the baseline-change path');
  }
  if (target !== projectSpecChangeTarget(project)) {
    throw new SpecChangeBatchError(`a spec-change batch for ${project} cannot target ${target}`);
  }
  const clauses = await validateSpecChangeItemClauses(project, input.clauses, target);
  const activeClauseIds = active.clauses.map(clause => clause.id);
  const originalRevisionId = input.originalRevisionId?.trim() || active.id;
  const source = input.source?.trim() || `trigger:${input.goal.trim() || 'spec change'}`;
  const goal = input.goal.trim() || 'Revise the project spec';
  const details = input.details?.trim() || undefined;
  const sourceTaskIds = mergeUnique([], input.sourceTaskIds);
  const waitingTaskIds = mergeUnique([], input.waitingTaskIds);
  const addedBy = input.addedBy?.trim() || undefined;

  return withDocLock(project, SPEC_CHANGE_BATCH_LOCK, async () => {
    const existing = await findOpenSpecChangeBatch(project, target);
    const now = Math.floor(Date.now() / 1000);

    if (!existing) {
      const item: SpecChangeItem = {
        id: 'item-1',
        source,
        ...(input.sourceRequestId ? { sourceRequestId: input.sourceRequestId } : {}),
        sourceTaskIds,
        clauses,
        goal,
        ...(details ? { details } : {}),
        waitingTaskIds,
        originalRevisionId,
        disposition: nextItemDisposition(),
        addedAt: now,
        ...(addedBy ? { addedBy } : {}),
      };
      const items = [item];
      const briefText = input.briefText?.trim() || defaultSpecChangeBrief(items);
      const brief: SpecChangeBrief = {
        text: briefText,
        version: 1,
        ...(input.briefText?.trim() ? { edited: true } : {}),
        updatedAt: now,
      };
      const batch: SpecChangeBatch = {
        target,
        revisionId: active.id,
        items,
        brief,
        state: 'collecting',
        nextItemNumber: 2,
      };
      const request: SpecChangeRequest = {
        revisionId: active.id,
        clauses: specChangeBatchClauses(batch),
        target,
        proposedChange: brief.text,
      };
      const created = await (await taskCreate()).createTaskWithMetadata(
        specChangeBatchTitle(project, target),
        {
          status: 'pending',
          priority: 'high',
          tags: ['spec-change', 'spec', 'spec-change-batch'],
          value: `The active spec (${active.id}) needs a revision for: ${items.map(i => i.goal).join('; ')}.`,
          acceptance: 'One approved spec revision addresses every open change item, and the batch\'s waiting tasks are re-checked.',
          non_goals: 'Do not implement the waiting delivery work as part of the spec change.',
          size_hint: '<= 1 day',
          notes: [
            `Spec-change batch for ${specChangeTargetPlainText(project, target)}.`,
            ...items.flatMap(specChangeItemLines),
          ].join('\n'),
          spec_change_request: request,
          spec_change_batch: batch,
          created_by_actor: input.addedBy ?? 'spec-admission',
        },
        project,
        { allowDuplicate: true, exactCollection: true },
      );
      if (!input.skipWaitingTaskLinks && waitingTaskIds.length) {
        await linkTasksToBatch(project, created.id, waitingTaskIds);
      }
      return {
        batchId: created.id,
        createdBatch: true,
        item,
        merged: false,
        invalidatedProposal: false,
        batch,
        clauses,
        target,
        waitingTaskIds,
      };
    }

    // Re-read under this lock, then merge into what is there now.
    const currentTask = await (await taskUpdate()).getTask(existing.id);
    if (!currentTask || !isSpecChangeBatchTask(currentTask.metadata)) {
      throw new SpecChangeBatchError(`spec-change batch ${existing.id} disappeared while adding a change item`);
    }
    const currentBatch = currentTask.metadata.spec_change_batch as SpecChangeBatch;
    const request = currentTask.metadata.spec_change_request as SpecChangeRequest;
    const items = currentBatch.items.map(item => ({ ...item, clauses: [...item.clauses], sourceTaskIds: [...item.sourceTaskIds], waitingTaskIds: [...item.waitingTaskIds] }));
    // Only live items absorb a need: a closed item (published, withdrawn,
    // rejected) must not be silently resurrected by a later need.
    const match = items.find(item => (item.disposition === 'open' || item.disposition === 'pending')
      && sameItemSource(item, { source, sourceRequestId: input.sourceRequestId }));
    let item: SpecChangeItem;
    let merged = false;
    if (match) {
      // Same source: merge the clause sets and links instead of making a second item.
      const mergedClauses = await validateSpecChangeItemClauses(
        project,
        mergeUnique(match.clauses, clauses),
        target,
        activeClauseIds,
      );
      match.clauses = mergedClauses;
      match.sourceTaskIds = mergeUnique(match.sourceTaskIds, sourceTaskIds);
      match.waitingTaskIds = mergeUnique(match.waitingTaskIds, waitingTaskIds);
      match.originalRevisionId = match.originalRevisionId || originalRevisionId;
      if (!match.goal) match.goal = goal;
      if (!match.details && details) match.details = details;
      if (!match.sourceRequestId && input.sourceRequestId) match.sourceRequestId = input.sourceRequestId;
      item = match;
      merged = true;
    } else {
      item = {
        id: `item-${currentBatch.nextItemNumber}`,
        source,
        ...(input.sourceRequestId ? { sourceRequestId: input.sourceRequestId } : {}),
        sourceTaskIds,
        clauses,
        goal,
        ...(details ? { details } : {}),
        waitingTaskIds,
        originalRevisionId,
        disposition: nextItemDisposition(),
        addedAt: now,
        ...(addedBy ? { addedBy } : {}),
      };
      items.push(item);
    }
    const nextNumber = currentBatch.nextItemNumber + (merged ? 0 : 1);
    const allClauses = [...new Set(items.flatMap(i => i.clauses))].sort();
    let brief = { ...currentBatch.brief };
    if (!brief.edited) {
      const text = input.briefText?.trim() || defaultSpecChangeBrief(items);
      if (text !== brief.text) {
        brief = { ...brief, text, version: brief.version + 1, updatedAt: now };
      }
    }
    const invalidatedProposal = currentBatch.state === 'frozen' && !!currentBatch.proposal;
    const nextBatch: SpecChangeBatch = {
      ...currentBatch,
      items,
      brief,
      nextItemNumber: nextNumber,
      ...(invalidatedProposal ? { state: 'collecting' as const } : {}),
      ...(invalidatedProposal
        ? {
          invalidatedProposalIds: [...new Set([
            ...(currentBatch.invalidatedProposalIds ?? []),
            currentBatch.proposal!.id,
          ])],
        }
        : {}),
    };
    if (invalidatedProposal) delete nextBatch.proposal;
    await (await taskUpdate()).updateTask(existing.id, {
      spec_change_batch: nextBatch,
      spec_change_request: {
        ...request,
        clauses: allClauses,
        proposedChange: brief.text,
      },
    }, { actor: 'agent' });
    if (!input.skipWaitingTaskLinks && waitingTaskIds.length) {
      await linkTasksToBatch(project, existing.id, waitingTaskIds);
    }
    return {
      batchId: existing.id,
      createdBatch: false,
      item,
      merged,
      invalidatedProposal,
      batch: nextBatch,
      clauses,
      target,
      waitingTaskIds,
    };
  });
}

/** Link waiting tasks to a batch: dependency is the durable link. */
async function linkTasksToBatch(project: string, batchId: string, taskIds: string[]): Promise<void> {
  for (const id of taskIds) {
    if (id === batchId) throw new SpecChangeBatchError('a spec-change batch cannot wait on itself');
    const task = await (await taskUpdate()).getTask(id);
    if (!task) throw new SpecChangeBatchError(`waiting task ${id} was not found`);
    if (task.collection !== project) throw new SpecChangeBatchError(`waiting task ${id} is in a different collection`);
    if (isTaskClosed(task.metadata)) throw new SpecChangeBatchError(`waiting task ${id} is already closed`);
    if (task.metadata.status !== 'proposed' && task.metadata.status !== 'pending') {
      throw new SpecChangeBatchError(`waiting task ${id} is already ${String(task.metadata.status ?? 'in an unknown state')}, not waiting for a spec change`);
    }
    await (await taskDeps()).addDependency(id, batchId).catch(() => undefined);
  }
}

/**
 * Re-point a waiting task's spec-change gate and dependency from an old
 * request/batch to this batch, keeping its status and definition of ready.
 */
export async function repointWaitingTaskToBatch(
  taskId: string,
  batchId: string,
  options: { previousTarget?: string; ctx?: Record<string, unknown> } = {},
): Promise<boolean> {
  const task = await (await taskUpdate()).getTask(taskId);
  if (!task) throw new SpecChangeBatchError(`waiting task ${taskId} was not found`);
  if (isTaskClosed(task.metadata)) return false;
  if (options.previousTarget && options.previousTarget !== batchId) {
    await (await taskDeps()).removeDependency(taskId, options.previousTarget).catch(() => undefined);
  }
  const gate = task.metadata.spec_gate;
  if (gate && typeof gate === 'object' && gate.kind === 'spec-change') {
    await (await taskUpdate()).updateTask(taskId, {
      spec_gate: { ...gate, target: batchId },
    }, { actor: 'agent', ...(options.ctx ?? {}) });
  }
  await (await taskDeps()).addDependency(taskId, batchId).catch(() => undefined);
  return true;
}

/**
 * Record a freshly created waiting task on the batch's item (appends its id to
 * the matching source item, or the newest open item when no source matches).
 */
export async function attachWaitingTaskToBatch(
  collection: string,
  batchId: string,
  taskId: string,
  sourceKey?: string,
): Promise<void> {
  await withDocLock(collection, batchId, async () => {
    const task = await (await taskUpdate()).getTask(batchId);
    if (!task || !isSpecChangeBatchTask(task.metadata)) return;
    const batch = task.metadata.spec_change_batch as SpecChangeBatch;
    const items = batch.items.map(item => ({
      ...item,
      clauses: [...item.clauses],
      sourceTaskIds: [...item.sourceTaskIds],
      waitingTaskIds: [...item.waitingTaskIds],
    }));
    const live = items.filter(item => item.disposition === 'open' || item.disposition === 'pending');
    const target = (sourceKey && live.find(item => item.source === sourceKey && item.disposition === 'open'))
      ?? [...live].reverse().find(item => item.disposition === 'open' && !item.waitingTaskIds.includes(taskId))
      ?? undefined;
    if (!target) return;
    let changed = false;
    if (!target.waitingTaskIds.includes(taskId)) { target.waitingTaskIds.push(taskId); changed = true; }
    if (!target.sourceTaskIds.includes(taskId)) { target.sourceTaskIds.push(taskId); changed = true; }
    if (!changed) return;
    await (await taskUpdate()).updateTask(batchId, { spec_change_batch: { ...batch, items } }, { actor: 'agent' });
  });
}

/** Whether a task's spec-change gate/dependency links it to this batch. */
export function taskWaitsOnBatch(metadata: Record<string, any>, batchId: string): boolean {
  return metadata.spec_gate?.target === batchId || metadataList(metadata.depends_on).includes(batchId);
}

/**
 * Open tasks waiting on a batch: tasks whose spec-change gate points at it or
 * that depend on it, plus the waiting tasks recorded on its change items.
 */
export async function waitingTasksForBatch(collection: string, batchId: string): Promise<Array<{ id: string; metadata: Record<string, any> }>> {
  const batchTask = await (await taskUpdate()).getTask(batchId);
  const recorded = new Set<string>(
    isSpecChangeBatchTask(batchTask?.metadata)
      ? ((batchTask!.metadata.spec_change_batch as SpecChangeBatch).items ?? []).flatMap(item => item.waitingTaskIds ?? [])
      : [],
  );
  const docs = (await getDocumentsByFilter(collection, { type: 'task' }, 5000))
    .filter(doc => doc.id !== batchId
      && doc.metadata.archived !== true
      && !isTaskClosed(doc.metadata)
      && (taskWaitsOnBatch(doc.metadata, batchId) || recorded.has(doc.id)));
  return docs.map(doc => ({ id: doc.id, metadata: doc.metadata }));
}

export interface PrepareSpecChangeProposalInput {
  proposalId: string;
  content: string;
  evidence?: string;
  /** The revision the proposal was diffed against; must still be the active revision. */
  parentRevisionId: string;
  proposedBy?: string;
  sessionId?: string;
}

export interface PrepareSpecChangeProposalResult {
  ok: boolean;
  reason?: string;
  collection?: string;
  target?: SpecChangeTarget;
  batch?: SpecChangeBatch;
  /** True when this call froze the batch for the proposal (or refreshed the pending proposal). */
  changed?: boolean;
  /** A previous pending proposal id that this proposal replaced. */
  invalidatedPrevious?: string;
}

/**
 * Freeze the batch's change set for a pending proposal (YAPA-SPECS-1).
 *
 * While a proposal is pending the change set is frozen: any later change item
 * invalidates the proposal (its id is recorded in `invalidatedProposalIds`),
 * so an approval can cover only the diff the person was shown. A proposal must
 * change only clauses listed by the batch's change items and must address
 * every open change item. Re-submitting the same proposal while it is still
 * pending is idempotent; a different proposal replaces the pending one and
 * invalidates the old one.
 */
export async function prepareSpecChangeProposal(
  batchId: string,
  input: PrepareSpecChangeProposalInput,
): Promise<PrepareSpecChangeProposalResult> {
  const proposalId = input.proposalId.trim();
  if (!proposalId) return { ok: false, reason: 'a spec-change proposal needs an id' };
  const first = await (await taskUpdate()).getTask(batchId);
  if (!first) return { ok: false, reason: `spec-change batch ${batchId} was not found` };
  if (!isSpecChangeBatchTask(first.metadata)) return { ok: false, reason: `${batchId} is not a spec-change batch` };
  if (isTaskClosed(first.metadata) || first.metadata.resolution || first.metadata.closed_at) {
    return { ok: false, reason: `spec-change batch ${batchId} is already closed` };
  }
  const collection = first.collection;
  const active = await getActiveProjectSpec(collection);
  if (!active) return { ok: false, reason: `no project spec is installed for ${collection}` };
  if (input.parentRevisionId !== active.id) {
    return { ok: false, reason: `the active revision is ${active.id}, not ${input.parentRevisionId}; re-read the spec and propose again` };
  }
  if (!input.content.trim()) return { ok: false, reason: 'the proposed spec content is empty' };

  return withDocLock(collection, batchId, async () => {
    const task = await (await taskUpdate()).getTask(batchId);
    if (!task || !isSpecChangeBatchTask(task.metadata)) return { ok: false, reason: `spec-change batch ${batchId} disappeared` };
    if (isTaskClosed(task.metadata) || task.metadata.resolution || task.metadata.closed_at) {
      return { ok: false, reason: `spec-change batch ${batchId} is already closed` };
    }
    const batch = task.metadata.spec_change_batch as SpecChangeBatch;
    const request = task.metadata.spec_change_request as SpecChangeRequest;
    if ((batch.invalidatedProposalIds ?? []).includes(proposalId)) {
      return {
        ok: false,
        reason: `proposal ${proposalId} was invalidated because the batch's change set changed after it was shown; generate a fresh proposal from the updated review brief`,
      };
    }
    const openItems = batch.items.filter(item => item.disposition === 'open' || item.disposition === 'pending');
    if (!openItems.length) return { ok: false, reason: 'the batch has no open change items to propose a revision for' };
    const change = analyzeSpecRevision(active.content, input.content);
    const touched = new Set([
      ...change.addedClauseIds,
      ...change.changedClauseIds,
      ...change.removedClauseIds,
    ]);
    if (!touched.size && !change.nonClauseChanged) {
      return { ok: false, reason: 'the proposed content is the same as the active revision' };
    }
    const listed = new Set(batch.items.flatMap(item => item.clauses));
    const outOfScope = [...touched].filter(id => !listed.has(id));
    if (outOfScope.length) {
      return {
        ok: false,
        reason: `the proposal changes clause(s) ${outOfScope.join(', ')} that no change item in the batch lists; add them to the batch first`,
      };
    }
    const unaddressed = openItems.filter(item => !item.clauses.some(id => touched.has(id)));
    if (unaddressed.length) {
      return {
        ok: false,
        reason: `the proposal does not address open change item(s) ${unaddressed.map(item => `${item.id} (${item.clauses.join(', ')})`).join('; ')}; generate a revision that covers the whole frozen batch`,
      };
    }
    const contentHash = createHash('sha256').update(input.content).digest('hex');
    const now = Math.floor(Date.now() / 1000);
    const current = batch.proposal;
    if (batch.state === 'frozen' && current
      && current.id === proposalId && current.contentHash === contentHash
      && current.briefVersion === batch.brief.version && current.parentRevisionId === active.id) {
      return { ok: true, collection, target: batch.target, batch, changed: false };
    }
    const invalidatedPrevious = current && current.id !== proposalId ? current.id : undefined;
    const proposal: SpecChangeProposalRecord = {
      id: proposalId,
      contentHash,
      ...(input.evidence?.trim() ? { evidence: input.evidence.trim() } : {}),
      parentRevisionId: active.id,
      briefVersion: batch.brief.version,
      proposedAt: now,
      ...(input.proposedBy?.trim() ? { proposedBy: input.proposedBy.trim() } : {}),
      ...(input.sessionId?.trim() ? { sessionId: input.sessionId.trim() } : {}),
    };
    const nextBatch: SpecChangeBatch = {
      ...batch,
      revisionId: active.id,
      state: 'frozen',
      proposal,
      ...(invalidatedPrevious
        ? {
          invalidatedProposalIds: [...new Set([...(batch.invalidatedProposalIds ?? []), invalidatedPrevious])],
        }
        : {}),
    };
    await (await taskUpdate()).updateTask(batchId, {
      spec_change_batch: nextBatch,
      spec_change_request: { ...request, revisionId: active.id },
    }, { actor: 'agent' });
    return {
      ok: true,
      collection,
      target: batch.target,
      batch: nextBatch,
      changed: true,
      ...(invalidatedPrevious ? { invalidatedPrevious } : {}),
    };
  });
}

/**
 * Whether a pending proposal is still the one the batch is frozen for
 * (same id, content, brief version and parent revision). A closed batch or a
 * changed change set means the proposal must be generated again.
 */
export async function isSpecChangeProposalCurrent(
  batchId: string,
  proposal: { id: string; contentHash?: string; parentRevisionId?: string },
): Promise<{ current: boolean; reason?: string; batch?: SpecChangeBatch; collection?: string }> {
  const task = await (await taskUpdate()).getTask(batchId);
  if (!task || !isSpecChangeBatchTask(task.metadata)) {
    return { current: false, reason: `${batchId} is not a spec-change batch` };
  }
  if (isTaskClosed(task.metadata) || task.metadata.resolution || task.metadata.closed_at) {
    return { current: false, reason: `spec-change batch ${batchId} is already closed` };
  }
  const batch = task.metadata.spec_change_batch as SpecChangeBatch;
  if (batch.state !== 'frozen' || !batch.proposal) {
    return { current: false, reason: 'the batch is not frozen for a pending proposal; propose the revision again', batch, collection: task.collection };
  }
  if (batch.proposal.id !== proposal.id) {
    return { current: false, reason: `proposal ${proposal.id} is no longer the pending proposal for batch ${batchId}`, batch, collection: task.collection };
  }
  if (proposal.contentHash && batch.proposal.contentHash !== proposal.contentHash) {
    return { current: false, reason: `proposal ${proposal.id} no longer matches its frozen content`, batch, collection: task.collection };
  }
  if (proposal.parentRevisionId && batch.proposal.parentRevisionId !== proposal.parentRevisionId) {
    return { current: false, reason: `proposal ${proposal.id} was bound to revision ${proposal.parentRevisionId}`, batch, collection: task.collection };
  }
  return { current: true, batch, collection: task.collection };
}
