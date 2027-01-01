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
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { getActiveProjectSpec, baselineDerivedClauseIds } from './store.js';
import { DEFAULT_PROJECT_SPEC, baselineSpecRevisionId, type BaselineRollout } from './baseline.js';
import { parseSpecClauses } from './format.js';
import { applySpecClauseEdits, generatedClauseEditsChange, readSpecClauseEdits, type SpecClauseEdit } from './edit.js';
import { analyzeSpecRevision } from './change-policy.js';
import { isSpecChangeRequestTask, type SpecChangeRequest } from './admission.js';
import { assertSpecChangeRequestMutable } from './change-guard.js';
import { claimMetadataOf } from '../tasks/claim-meta.js';
import { isCoordinationUnavailable, requireCoordination } from '../sync/coordination.js';
import {
  isBaselineStyleClauseId,
  baselineTargetRefusal,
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
const taskClaim = () => import('../tasks/claim.js');

export class SpecChangeBatchError extends Error {
  readonly code: string = 'spec_change';
  constructor(message: string) {
    super(message);
    this.name = 'SpecChangeBatchError';
  }
}

/** The review brief changed since the writer's version: the edit is refused and must be reloaded or merged. */
export class SpecChangeBriefStaleError extends SpecChangeBatchError {
  override readonly code: string = 'spec_brief_stale';
  constructor(readonly currentVersion: number, readonly currentText: string) {
    super(`the review brief was changed to version ${currentVersion}; the edit was not saved — reload the brief or merge the edit`);
    this.name = 'SpecChangeBriefStaleError';
  }
}

/** Another drafting owner (session) holds the batch; only that owner may edit the brief or submit a proposal. */
export class SpecChangeBatchOwnerError extends SpecChangeBatchError {
  override readonly code: string = 'spec_batch_owner';
  constructor(readonly holder: { user: string; session: string }, readonly owner: string) {
    super(`spec-change batch is being drafted by ${holder.user} (session ${holder.session}); ${owner} cannot edit its review brief or submit a proposal`);
    this.name = 'SpecChangeBatchOwnerError';
  }
}

const batchLockHeld = new AsyncLocalStorage<Set<string>>();
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Serialize a batch's read-modify-write across processes and machines: a
 * coordination-service lease (or this machine's local coordination for
 * local-only collections) plus the local document lock. Offline, the local
 * lock still serializes this machine's writers.
 */
async function withSpecChangeBatchLock<T>(collection: string, fn: () => Promise<T>): Promise<T> {
  const key = '__spec_change_batch__';
  const held = batchLockHeld.getStore();
  if (held?.has(collection)) return withDocLock(collection, key, fn);
  const { claimSession } = await taskClaim();
  const session = `${claimSession()}:${randomUUID().slice(0, 8)}`.slice(0, 128);
  const run = async () => {
    const next = new Set(held ?? []);
    next.add(collection);
    return batchLockHeld.run(next, () => withDocLock(collection, key, fn));
  };
  let coord: Awaited<ReturnType<typeof requireCoordination>> | undefined;
  let acquired = false;
  try {
    coord = await requireCoordination();
    for (let attempt = 0; attempt < 20; attempt++) {
      const granted = await coord.leaseAcquire({
        collection, key, session, ttlSeconds: 120, title: 'spec-change batch update',
      });
      if (granted.granted) { acquired = true; break; }
      await sleep(Math.min(25 * (attempt + 1), 200));
    }
    if (!acquired) {
      throw new SpecChangeBatchError('another writer is updating this collection\'s spec-change batch; retry');
    }
  } catch (error) {
    if (!isCoordinationUnavailable(error)) {
      throw error;
    }
    // Offline/unavailable: the local document lock still serializes this machine.
  }
  try {
    return await run();
  } finally {
    if (acquired && coord) await coord.leaseRelease(collection, key, session, 'done').catch(() => undefined);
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
  /**
   * The exact clause edits generated for this item when it was added: one
   * replacement body per changed clause, one full definition per added
   * clause, or the id of each removed clause.
   */
  generatedEdits?: SpecClauseEdit[];
  /** Active revision the generated edits were produced against (history). */
  generatedEditsRevisionId?: string;
  /** Tasks blocked by this batch because of this item. */
  waitingTaskIds: string[];
  /** Revision the need was recorded against (history; the batch re-bases when the spec moves). */
  originalRevisionId: string;
  disposition: SpecChangeItemDisposition;
  /** Why a closed item was withdrawn or rejected, when recorded (history). */
  closedReason?: string;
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

export type SpecChangeBatchState = 'collecting' | 'frozen' | 'revalidating' | 'published';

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
  /** Human approval record for an approved baseline batch (baseline target only). */
  baselineApprovalId?: string;
  /** Rollout the person approved for a baseline change. */
  baselineRollout?: BaselineRollout;
  /** When the person approved the baseline batch. */
  baselineApprovedAt?: number;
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

/** The batch task's own value and notes, kept in step with its change items. */
function specChangeBatchTaskFields(
  project: string,
  target: SpecChangeTarget,
  revisionId: string,
  items: SpecChangeItem[],
): { notes: string; value: string } {
  const live = items.filter(isLiveSpecChangeItem);
  return {
    notes: [
      `Spec-change batch for ${specChangeTargetPlainText(project, target)}.`,
      ...items.flatMap(specChangeItemLines),
    ].join('\n'),
    value: `The active spec (${revisionId}) needs a revision for: ${live.map(item => item.goal).join('; ') || '(no open change items)'}.`,
  };
}

/** The one open batch task title for a project target. */
export function specChangeBatchTitle(collection: string, target: SpecChangeTarget): string {
  return `Spec-change batch: ${specChangeTargetPlainText(collection, target)}`;
}

export function specChangeBatchClauses(batch: Pick<SpecChangeBatch, 'items'>): string[] {
  return [...new Set(batch.items.filter(isLiveSpecChangeItem).flatMap(item => item.clauses))].sort();
}

/** Materialized, review-time view of a batch's generated clause edits against the active spec. */
export interface SpecChangeBatchMaterialization {
  batchId: string;
  collection: string;
  target: SpecChangeTarget;
  parentRevisionId: string;
  before: string;
  after: string;
  liveItemCount: number;
}

export type SpecChangeBatchMaterializationResult =
  | { ok: true; materialization: SpecChangeBatchMaterialization }
  | { ok: false; reason: string };

/**
 * Apply every live change item's generated clause edits to the currently
 * active spec (or active baseline for a baseline batch). Missing, duplicate
 * or non-applicable edits are refused; this never calls an agent.
 */
export async function materializeSpecChangeBatch(batchId: string): Promise<SpecChangeBatchMaterializationResult> {
  const task = await (await taskUpdate()).getTask(batchId);
  if (!task) return { ok: false, reason: `spec-change batch ${batchId} was not found` };
  if (!isSpecChangeBatchTask(task.metadata)) return { ok: false, reason: `${batchId} is not a spec-change batch` };
  if (isTaskClosed(task.metadata) || task.metadata.resolution || task.metadata.closed_at) {
    return { ok: false, reason: `spec-change batch ${batchId} is already closed` };
  }
  const batch = task.metadata.spec_change_batch as SpecChangeBatch;
  const reference = await specChangeReference(task.collection, batch.target);
  if (!reference) {
    return {
      ok: false,
      reason: batch.target === 'baseline' ? 'the baseline spec is unavailable' : `project ${task.collection} has no active project spec`,
    };
  }
  const live = batch.items.filter(isLiveSpecChangeItem);
  if (!live.length) return { ok: false, reason: 'the batch has no open change items to diff' };

  const combined: SpecClauseEdit[] = [];
  const seen = new Map<string, string>();
  for (const item of live) {
    if (!item.generatedEdits?.length) {
      return { ok: false, reason: `change item ${item.id} has no generated clause edits; regenerate that change item` };
    }
    const read = readSpecClauseEdits(item.generatedEdits);
    if (!read.ok) return { ok: false, reason: `change item ${item.id} has invalid generated clause edits: ${read.reason}` };
    const targets = new Set(item.clauses);
    const covered = new Set(read.edits.map(edit => edit.clauseId));
    if (read.edits.length !== targets.size || covered.size !== targets.size || [...targets].some(id => !covered.has(id))) {
      return { ok: false, reason: `change item ${item.id}'s generated edits do not cover exactly its target clauses` };
    }
    for (const edit of read.edits) {
      const previous = seen.get(edit.clauseId);
      if (previous) {
        return { ok: false, reason: `generated edits for clause ${edit.clauseId} appear in both ${previous} and ${item.id}` };
      }
      seen.set(edit.clauseId, item.id);
      combined.push(edit);
    }
  }
  const missing = [...new Set(live.flatMap(item => item.clauses))].filter(id => !seen.has(id));
  if (missing.length) return { ok: false, reason: `missing generated clause edits for ${missing.join(', ')}` };
  const applied = applySpecClauseEdits(reference.content, combined);
  if (!applied.ok) return { ok: false, reason: `the generated clause edits cannot be applied: ${applied.reason}` };
  if (!generatedClauseEditsChange(reference.content, applied.content, combined)) {
    return { ok: false, reason: 'the generated clause edits do not change the active spec' };
  }
  return {
    ok: true,
    materialization: {
      batchId,
      collection: task.collection,
      target: batch.target,
      parentRevisionId: reference.revisionId,
      before: reference.content,
      after: applied.content,
      liveItemCount: live.length,
    },
  };
}

/** A live item is an open need the batch still has to address. */
export function isLiveSpecChangeItem(item: Pick<SpecChangeItem, 'disposition'>): boolean {
  return item.disposition === 'open' || item.disposition === 'pending';
}

/** Deterministic review-brief text generated from the change items (used until someone edits it). */
export function defaultSpecChangeBrief(items: SpecChangeItem[]): string {
  const live = items.filter(isLiveSpecChangeItem);
  if (!live.length) return '';
  return live.map(item => [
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

/**
 * The spec text and revision id a batch target revises. A project target uses
 * the project's active revision; a baseline target uses the built-in baseline
 * content with its version-pinned revision id. This is the one place a batch
 * target chooses what it is diffed against.
 */
export interface SpecChangeReference {
  revisionId: string;
  content: string;
  clauseIds: string[];
}

export async function specChangeReference(project: string, target: SpecChangeTarget): Promise<SpecChangeReference | undefined> {
  if (target === 'baseline') {
    const content = DEFAULT_PROJECT_SPEC.content;
    return {
      revisionId: baselineSpecRevisionId(),
      content,
      clauseIds: parseSpecClauses(content).map(clause => clause.id),
    };
  }
  const active = await getActiveProjectSpec(project);
  if (!active) return undefined;
  return {
    revisionId: active.id,
    content: active.content,
    clauseIds: active.clauses.map(clause => clause.id),
  };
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
  if (target !== 'baseline' && target !== projectSpecChangeTarget(project)) {
    throw new SpecChangeBatchError(`a spec-change batch for ${project} cannot target ${target}`);
  }
  if (target === 'baseline') {
    const refusal = baselineTargetRefusal(project);
    if (refusal) throw new SpecChangeBatchError(refusal);
    const known = new Set(activeClauseIds ?? (await specChangeReference(project, target))?.clauseIds ?? []);
    const unknown = normalized.filter(id => !known.has(id));
    const bad = unknown.filter(id => !isBaselineStyleClauseId(id));
    if (bad.length) {
      throw new SpecChangeBatchError(
        `spec-change item cites unknown clause${bad.length === 1 ? '' : 's'} ${bad.join(', ')}: a new baseline clause id must be a baseline-style id (for example NEW-1)`,
      );
    }
    return normalized;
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
  /** Defaults to the project's own spec target; `baseline` is a separate batch target. */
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
  /** Exact clause edits generated for the item's target clauses. */
  generatedEdits?: SpecClauseEdit[];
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

/**
 * Validate generated edits for one item's target clause set. The edits must
 * cover exactly those clauses and must apply cleanly to the active reference.
 */
function validateGeneratedEdits(
  reference: { content: string },
  clauses: readonly string[],
  raw: readonly SpecClauseEdit[],
): SpecClauseEdit[] {
  const read = readSpecClauseEdits(raw);
  if (!read.ok) throw new SpecChangeBatchError(`generated clause edits are invalid: ${read.reason}`);
  const targets = new Set(clauses);
  const covered = new Set(read.edits.map(edit => edit.clauseId));
  if (read.edits.length !== targets.size || covered.size !== targets.size || [...targets].some(id => !covered.has(id))) {
    throw new SpecChangeBatchError(
      `generated clause edits must carry exactly one edit for each target clause (${clauses.join(', ') || 'none'})`,
    );
  }
  const applied = applySpecClauseEdits(reference.content, read.edits);
  if (!applied.ok) throw new SpecChangeBatchError(`generated clause edits cannot be applied to the active spec: ${applied.reason}`);
  if (!generatedClauseEditsChange(reference.content, applied.content, read.edits)) {
    throw new SpecChangeBatchError('generated clause edits do not change the active spec');
  }
  return read.edits;
}

/** One generated edit per affected clause across the whole live batch. */
function assertUniqueLiveGeneratedEdits(items: SpecChangeItem[]): void {
  const seen = new Map<string, string>();
  for (const item of items) {
    if (!isLiveSpecChangeItem(item)) continue;
    for (const edit of item.generatedEdits ?? []) {
      const previous = seen.get(edit.clauseId);
      if (previous) {
        throw new SpecChangeBatchError(
          `generated clause edits for ${edit.clauseId} appear in both ${previous} and ${item.id}`,
        );
      }
      seen.set(edit.clauseId, item.id);
    }
  }
}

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
  const target = input.target ?? projectSpecChangeTarget(project);
  if (!isSpecChangeTarget(target)) throw new SpecChangeBatchError(`unknown spec-change target: ${String(input.target)}`);
  if (target !== 'baseline' && target !== projectSpecChangeTarget(project)) {
    throw new SpecChangeBatchError(`a spec-change batch for ${project} cannot target ${target}`);
  }
  if (target === 'baseline') {
    const refusal = baselineTargetRefusal(project);
    if (refusal) throw new SpecChangeBatchError(refusal);
  }
  const reference = await specChangeReference(project, target);
  if (!reference) {
    throw new SpecChangeBatchError(target === 'baseline'
      ? 'the baseline spec is unavailable'
      : `project ${project} has no active project spec`);
  }
  const clauses = await validateSpecChangeItemClauses(project, input.clauses, target, reference.clauseIds);
  const activeClauseIds = reference.clauseIds;
  const originalRevisionId = input.originalRevisionId?.trim() || reference.revisionId;
  const source = input.source?.trim() || `trigger:${input.goal.trim() || 'spec change'}`;
  const goal = input.goal.trim() || 'Revise the project spec';
  const details = input.details?.trim() || undefined;
  const sourceTaskIds = mergeUnique([], input.sourceTaskIds);
  const waitingTaskIds = mergeUnique([], input.waitingTaskIds);
  const addedBy = input.addedBy?.trim() || undefined;

  return withSpecChangeBatchLock(project, async () => {
    const existing = await findOpenSpecChangeBatch(project, target);
    const now = Math.floor(Date.now() / 1000);

    if (!existing) {
      const edits = input.generatedEdits
        ? validateGeneratedEdits(reference, clauses, input.generatedEdits)
        : undefined;
      const item: SpecChangeItem = {
        id: 'item-1',
        source,
        ...(input.sourceRequestId ? { sourceRequestId: input.sourceRequestId } : {}),
        sourceTaskIds,
        clauses,
        goal,
        ...(details ? { details } : {}),
        ...(edits ? { generatedEdits: edits, generatedEditsRevisionId: reference.revisionId } : {}),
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
        revisionId: reference.revisionId,
        items,
        brief,
        state: 'collecting',
        nextItemNumber: 2,
      };
      const request: SpecChangeRequest = {
        revisionId: reference.revisionId,
        clauses: specChangeBatchClauses(batch),
        target,
        proposedChange: brief.text,
      };
      const taskFields = specChangeBatchTaskFields(project, target, reference.revisionId, items);
      const created = await (await taskCreate()).createTaskWithMetadata(
        specChangeBatchTitle(project, target),
        {
          status: 'pending',
          priority: 'high',
          tags: ['spec-change', 'spec', 'spec-change-batch'],
          value: taskFields.value,
          acceptance: 'One approved spec revision addresses every open change item, and all open tasks are revalidated.',
          non_goals: 'Do not implement the waiting delivery work as part of the spec change.',
          size_hint: '<= 1 day',
          notes: taskFields.notes,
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
    const items = currentBatch.items.map(item => ({
      ...item,
      clauses: [...item.clauses],
      sourceTaskIds: [...item.sourceTaskIds],
      waitingTaskIds: [...item.waitingTaskIds],
      ...(item.generatedEdits ? { generatedEdits: item.generatedEdits.map(edit => ({ ...edit })) } : {}),
    }));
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
      if (input.generatedEdits) {
        match.generatedEdits = validateGeneratedEdits(reference, mergedClauses, input.generatedEdits);
        match.generatedEditsRevisionId = reference.revisionId;
      }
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
        ...(input.generatedEdits
          ? {
            generatedEdits: validateGeneratedEdits(reference, clauses, input.generatedEdits),
            generatedEditsRevisionId: reference.revisionId,
          }
          : {}),
        waitingTaskIds,
        originalRevisionId,
        disposition: nextItemDisposition(),
        addedAt: now,
        ...(addedBy ? { addedBy } : {}),
      };
      items.push(item);
    }
    const nextNumber = currentBatch.nextItemNumber + (merged ? 0 : 1);
    assertUniqueLiveGeneratedEdits(items);
    const allClauses = specChangeBatchClauses({ items });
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
    const taskFields = specChangeBatchTaskFields(project, currentBatch.target, currentBatch.revisionId, items);
    await (await taskUpdate()).updateTask(existing.id, {
      spec_change_batch: nextBatch,
      spec_change_request: {
        ...request,
        clauses: allClauses,
        proposedChange: brief.text,
      },
      value: taskFields.value,
      notes: taskFields.notes,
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
  await withSpecChangeBatchLock(collection, async () => {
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
      ? ((batchTask!.metadata.spec_change_batch as SpecChangeBatch).items ?? [])
        .filter(isLiveSpecChangeItem)
        .flatMap(item => item.waitingTaskIds ?? [])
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
  /** The drafting owner (session) submitting the proposal; defaults to the session id or this process's session. */
  owner?: string;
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
  const target = (first.metadata.spec_change_batch as SpecChangeBatch).target;
  const reference = await specChangeReference(collection, target);
  if (!reference) {
    return {
      ok: false,
      reason: target === 'baseline' ? 'the baseline spec is unavailable' : `no project spec is installed for ${collection}`,
    };
  }
  if (input.parentRevisionId !== reference.revisionId) {
    return { ok: false, reason: `the active revision is ${reference.revisionId}, not ${input.parentRevisionId}; re-read the spec and propose again` };
  }
  if (!input.content.trim()) return { ok: false, reason: 'the proposed spec content is empty' };
  const { claimSession } = await taskClaim();
  const owner = input.owner?.trim() || input.sessionId?.trim() || claimSession();

  return withSpecChangeBatchLock(collection, async () => {
    const task = await (await taskUpdate()).getTask(batchId);
    if (!task || !isSpecChangeBatchTask(task.metadata)) return { ok: false, reason: `spec-change batch ${batchId} disappeared` };
    if (isTaskClosed(task.metadata) || task.metadata.resolution || task.metadata.closed_at) {
      return { ok: false, reason: `spec-change batch ${batchId} is already closed` };
    }
    const batch = task.metadata.spec_change_batch as SpecChangeBatch;
    const request = task.metadata.spec_change_request as SpecChangeRequest;
    try {
      await ensureDraftingOwner(batchId, owner);
    } catch (error) {
      if (error instanceof SpecChangeBatchOwnerError) return { ok: false, reason: error.message };
      throw error;
    }
    // Claiming may have written the batch task's metadata; re-read before freezing.
    const ownedTask = await (await taskUpdate()).getTask(batchId);
    if (!ownedTask || !isSpecChangeBatchTask(ownedTask.metadata)) return { ok: false, reason: `spec-change batch ${batchId} disappeared` };
    const ownedBatch = ownedTask.metadata.spec_change_batch as SpecChangeBatch;
    const ownedRequest = ownedTask.metadata.spec_change_request as SpecChangeRequest;
    const currentBatch = ownedBatch;
    if ((currentBatch.invalidatedProposalIds ?? []).includes(proposalId)) {
      return {
        ok: false,
        reason: `proposal ${proposalId} was invalidated because the batch's change set changed after it was shown; generate a fresh proposal from the updated review brief`,
      };
    }
    const openItems = currentBatch.items.filter(item => item.disposition === 'open' || item.disposition === 'pending');
    if (!openItems.length) return { ok: false, reason: 'the batch has no open change items to propose a revision for' };
    const change = analyzeSpecRevision(reference.content, input.content);
    const touched = new Set([
      ...change.addedClauseIds,
      ...change.changedClauseIds,
      ...change.removedClauseIds,
    ]);
    if (!touched.size && !change.nonClauseChanged) {
      return { ok: false, reason: 'the proposed content is the same as the active revision' };
    }
    const listed = new Set(specChangeBatchClauses(currentBatch));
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
    const current = currentBatch.proposal;
    if (currentBatch.state === 'frozen' && current
      && current.id === proposalId && current.contentHash === contentHash
      && current.briefVersion === currentBatch.brief.version && current.parentRevisionId === reference.revisionId) {
      return { ok: true, collection, target: currentBatch.target, batch: currentBatch, changed: false };
    }
    const invalidatedPrevious = current && (current.id !== proposalId || currentBatch.state !== 'frozen') ? current.id : undefined;
    const proposal: SpecChangeProposalRecord = {
      id: proposalId,
      contentHash,
      ...(input.evidence?.trim() ? { evidence: input.evidence.trim() } : {}),
      parentRevisionId: reference.revisionId,
      briefVersion: currentBatch.brief.version,
      proposedAt: now,
      ...(input.proposedBy?.trim() ? { proposedBy: input.proposedBy.trim() } : {}),
      ...(input.sessionId?.trim() ? { sessionId: input.sessionId.trim() } : {}),
    };
    const nextBatch: SpecChangeBatch = {
      ...currentBatch,
      revisionId: reference.revisionId,
      state: 'frozen',
      proposal,
      ...(invalidatedPrevious
        ? {
          invalidatedProposalIds: [...new Set([...(currentBatch.invalidatedProposalIds ?? []), invalidatedPrevious])],
        }
        : {}),
    };
    await (await taskUpdate()).updateTask(batchId, {
      spec_change_batch: nextBatch,
      spec_change_request: { ...ownedRequest, revisionId: reference.revisionId },
    }, { actor: 'agent' });
    return {
      ok: true,
      collection,
      target: currentBatch.target,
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

/** The live drafting owner of a batch task, from its carried claim metadata. */
export function draftingOwnerOf(
  task: { metadata: Record<string, any> },
  now = Math.floor(Date.now() / 1000),
): { user: string; session: string; expiresAt: number } | undefined {
  const claim = claimMetadataOf(task.metadata);
  if (!claim || claim.expires_at <= now) return undefined;
  return { user: claim.user, session: claim.session, expiresAt: claim.expires_at };
}

/**
 * Ensure `owner` holds the batch's drafting claim. One drafting owner at a
 * time: a live claim held by another session refuses the write; an unowned
 * batch takes the claim for this writer through the task's lease (shared
 * coordination on a shared collection, local coordination otherwise).
 */
async function ensureDraftingOwner(batchId: string, owner: string): Promise<void> {
  const task = await (await taskUpdate()).getTask(batchId);
  if (!task) throw new SpecChangeBatchError(`spec-change batch ${batchId} was not found`);
  if (!isSpecChangeBatchTask(task.metadata)) throw new SpecChangeBatchError(`${batchId} is not a spec-change batch`);
  const live = draftingOwnerOf(task);
  if (live && live.session === owner) return;
  if (live) throw new SpecChangeBatchOwnerError(live, owner);
  try {
    await (await taskUpdate()).updateTask(batchId, { status: 'in_progress' }, {
      session: owner, actor: 'agent', claimDependencies: false,
    });
  } catch (error) {
    const again = await (await taskUpdate()).getTask(batchId);
    const holder = again ? draftingOwnerOf(again) : undefined;
    if (holder && holder.session !== owner) throw new SpecChangeBatchOwnerError(holder, owner);
    const conflict = (error as { result?: { conflicts?: Array<{ lease?: { holder?: { user?: string; session?: string } } }> } })?.result?.conflicts?.[0]?.lease?.holder;
    if (conflict?.session) throw new SpecChangeBatchOwnerError({ user: String(conflict.user ?? 'someone'), session: String(conflict.session) }, owner);
    throw error;
  }
}

/** Take the batch's drafting claim for a session (explicit owner option, else the current session). */
export async function claimSpecChangeBatchDrafting(
  batchId: string,
  options: { session?: string } = {},
): Promise<{ owner: string; batch: SpecChangeBatch }> {
  const { claimSession } = await taskClaim();
  const owner = options.session?.trim() || claimSession();
  await ensureDraftingOwner(batchId, owner);
  const task = await (await taskUpdate()).getTask(batchId);
  if (!task || !isSpecChangeBatchTask(task.metadata)) throw new SpecChangeBatchError(`${batchId} is not a spec-change batch`);
  return { owner, batch: task.metadata.spec_change_batch as SpecChangeBatch };
}

/** Release the drafting claim, leaving the batch open for another owner (it returns to pending). */
export async function releaseSpecChangeBatchDrafting(
  batchId: string,
  options: { session?: string } = {},
): Promise<void> {
  const task = await (await taskUpdate()).getTask(batchId);
  if (!task || !isSpecChangeBatchTask(task.metadata)) throw new SpecChangeBatchError(`${batchId} is not a spec-change batch`);
  if (isTaskClosed(task.metadata)) return;
  const { claimSession } = await taskClaim();
  const owner = options.session?.trim() || claimSession();
  const live = draftingOwnerOf(task);
  if (live && live.session !== owner) throw new SpecChangeBatchOwnerError(live, owner);
  await (await taskUpdate()).updateTask(batchId, { status: 'pending' }, { session: owner, actor: 'agent', claimDependencies: false });
}

export interface SpecChangeItemRepair {
  itemId: string;
  goal: string;
  details?: string;
}

export interface RepairSpecChangeItemsResult {
  repaired: string[];
  briefChanged: boolean;
  version?: number;
  invalidatedProposal?: string;
}

/**
 * Refresh migrated items' goal/details (backfill) while preserving every other
 * field and any item added concurrently. The unedited generated brief and the
 * request's clause/change text follow the repaired items.
 */
export async function repairSpecChangeItems(
  batchId: string,
  repairs: SpecChangeItemRepair[],
): Promise<RepairSpecChangeItemsResult> {
  if (!repairs.length) return { repaired: [], briefChanged: false };
  const first = await (await taskUpdate()).getTask(batchId);
  if (!first || !isSpecChangeBatchTask(first.metadata)) throw new SpecChangeBatchError(`${batchId} is not a spec-change batch`);
  const collection = first.collection;
  return withSpecChangeBatchLock(collection, async () => {
    const task = await (await taskUpdate()).getTask(batchId);
    if (!task || !isSpecChangeBatchTask(task.metadata)) throw new SpecChangeBatchError(`${batchId} is not a spec-change batch`);
    if (isTaskClosed(task.metadata) || task.metadata.resolution || task.metadata.closed_at) {
      throw new SpecChangeBatchError(`spec-change batch ${batchId} is already closed`);
    }
    await assertSpecChangeRequestMutable(collection, batchId, task.metadata);
    const batch = task.metadata.spec_change_batch as SpecChangeBatch;
    const request = task.metadata.spec_change_request as SpecChangeRequest;
    const byId = new Map(repairs.map(repair => [repair.itemId, repair]));
    const repaired: string[] = [];
    const items = batch.items.map(item => {
      const repair = byId.get(item.id);
      if (!repair) return item;
      const goal = repair.goal.trim();
      if (!goal) return item;
      const details = repair.details?.trim() || undefined;
      if (item.goal.trim() === goal && (item.details ?? '').trim() === (details ?? '')) return item;
      repaired.push(item.id);
      const next: SpecChangeItem = { ...item, goal };
      if (details) next.details = details;
      else delete next.details;
      return next;
    });
    if (!repaired.length) return { repaired: [], briefChanged: false };
    const now = Math.floor(Date.now() / 1000);
    const next: SpecChangeBatch = { ...batch, items };
    let briefChanged = false;
    let invalidatedProposal: string | undefined;
    if (!next.brief.edited) {
      const text = defaultSpecChangeBrief(items);
      if (text !== next.brief.text) {
        next.brief = { ...next.brief, text, version: next.brief.version + 1, updatedAt: now };
        briefChanged = true;
        if (next.state === 'frozen' && next.proposal) {
          invalidatedProposal = next.proposal.id;
          next.invalidatedProposalIds = [...new Set([...(next.invalidatedProposalIds ?? []), next.proposal.id])];
          next.state = 'collecting';
          delete next.proposal;
        }
      }
    }
    const taskFields = specChangeBatchTaskFields(collection, next.target, next.revisionId, items);
    await (await taskUpdate()).updateTask(batchId, {
      spec_change_batch: next,
      spec_change_request: {
        ...request,
        clauses: specChangeBatchClauses(next),
        proposedChange: next.brief.text,
      },
      notes: taskFields.notes,
      value: taskFields.value,
    }, { actor: 'agent' });
    return {
      repaired,
      briefChanged,
      ...(briefChanged ? { version: next.brief.version } : {}),
      ...(invalidatedProposal ? { invalidatedProposal } : {}),
    };
  });
}

export interface WithdrawSpecChangeItemResult {
  item: SpecChangeItem;
  batch: SpecChangeBatch;
  changed: boolean;
  invalidatedProposal?: string;
}

/**
 * Withdraw one live change item from an open batch without deleting history.
 * The item keeps its id and record with disposition `withdrawn`; open clauses
 * and the generated brief no longer include it. A pending proposal is
 * invalidated because the change set it covered moved.
 */
export async function withdrawSpecChangeItem(
  batchId: string,
  itemId: string,
  reason: string,
): Promise<WithdrawSpecChangeItemResult> {
  const why = reason.trim();
  if (!why) throw new SpecChangeBatchError('withdrawing a change item needs a reason');
  const first = await (await taskUpdate()).getTask(batchId);
  if (!first || !isSpecChangeBatchTask(first.metadata)) throw new SpecChangeBatchError(`${batchId} is not a spec-change batch`);
  const collection = first.collection;
  return withSpecChangeBatchLock(collection, async () => {
    const task = await (await taskUpdate()).getTask(batchId);
    if (!task || !isSpecChangeBatchTask(task.metadata)) throw new SpecChangeBatchError(`${batchId} is not a spec-change batch`);
    if (isTaskClosed(task.metadata) || task.metadata.resolution || task.metadata.closed_at) {
      throw new SpecChangeBatchError(`spec-change batch ${batchId} is already closed`);
    }
    await assertSpecChangeRequestMutable(collection, batchId, task.metadata);
    const batch = task.metadata.spec_change_batch as SpecChangeBatch;
    const request = task.metadata.spec_change_request as SpecChangeRequest;
    const item = batch.items.find(entry => entry.id === itemId);
    if (!item) throw new SpecChangeBatchError(`spec-change batch ${batchId} has no change item ${itemId}`);
    if (item.disposition === 'withdrawn') return { item, batch, changed: false };
    if (!isLiveSpecChangeItem(item)) {
      throw new SpecChangeBatchError(`change item ${itemId} is ${item.disposition} and cannot be withdrawn`);
    }
    const now = Math.floor(Date.now() / 1000);
    const items = batch.items.map(entry => (entry.id === itemId
      ? { ...entry, disposition: 'withdrawn' as const, closedReason: why }
      : entry));
    const next: SpecChangeBatch = { ...batch, items };
    let invalidatedProposal: string | undefined;
    if (next.state === 'frozen' && next.proposal) {
      invalidatedProposal = next.proposal.id;
      next.invalidatedProposalIds = [...new Set([...(next.invalidatedProposalIds ?? []), next.proposal.id])];
      next.state = 'collecting';
      delete next.proposal;
    }
    if (!next.brief.edited) {
      const text = defaultSpecChangeBrief(items);
      if (text !== next.brief.text) next.brief = { ...next.brief, text, version: next.brief.version + 1, updatedAt: now };
    }
    const taskFields = specChangeBatchTaskFields(collection, next.target, next.revisionId, items);
    await (await taskUpdate()).updateTask(batchId, {
      spec_change_batch: next,
      spec_change_request: {
        ...request,
        clauses: specChangeBatchClauses(next),
        proposedChange: next.brief.text,
      },
      notes: taskFields.notes,
      value: taskFields.value,
    }, { actor: 'agent' });
    return {
      item: items.find(entry => entry.id === itemId)!,
      batch: next,
      changed: true,
      ...(invalidatedProposal ? { invalidatedProposal } : {}),
    };
  });
}

export interface UpdateSpecChangeBriefInput {
  /** The complete review text (the batch's proposed-change text). */
  text: string;
  /** The brief version the write started from; a stale value is refused with SpecChangeBriefStaleError. */
  expectedVersion: number;
  /** Drafting owner (session); defaults to session or this process's session. */
  owner?: string;
  session?: string;
  updatedBy?: string;
}

export interface UpdateSpecChangeBriefResult {
  version: number;
  text: string;
  changed: boolean;
  owner: string;
  /** A pending proposal invalidated because the brief changed. */
  invalidatedProposal?: string;
}

/**
 * Versioned write of the batch's review brief (its proposed-change text).
 * A write must carry the version it started from: a stale write is refused
 * with SpecChangeBriefStaleError carrying the current version and text, so
 * the caller keeps its edit for reload or merge. Only the drafting owner may
 * write the brief; an unowned batch takes the claim for this writer. Editing
 * the brief while a proposal is pending invalidates that proposal.
 */
export async function updateSpecChangeBrief(
  batchId: string,
  input: UpdateSpecChangeBriefInput,
): Promise<UpdateSpecChangeBriefResult> {
  if (!Number.isInteger(input.expectedVersion) || input.expectedVersion < 1) {
    throw new SpecChangeBatchError('a review-brief write needs expectedVersion: the brief version it started from');
  }
  const first = await (await taskUpdate()).getTask(batchId);
  if (!first || !isSpecChangeBatchTask(first.metadata)) throw new SpecChangeBatchError(`${batchId} is not a spec-change batch`);
  const collection = first.collection;
  const { claimSession } = await taskClaim();
  const owner = input.owner?.trim() || input.session?.trim() || claimSession();
  return withSpecChangeBatchLock(collection, async () => {
    const task = await (await taskUpdate()).getTask(batchId);
    if (!task || !isSpecChangeBatchTask(task.metadata)) throw new SpecChangeBatchError(`${batchId} is not a spec-change batch`);
    if (isTaskClosed(task.metadata) || task.metadata.resolution || task.metadata.closed_at) {
      throw new SpecChangeBatchError(`spec-change batch ${batchId} is already closed`);
    }
    const batch = task.metadata.spec_change_batch as SpecChangeBatch;
    const currentText = specChangeBriefText(batch);
    if (batch.brief.version !== input.expectedVersion) {
      throw new SpecChangeBriefStaleError(batch.brief.version, currentText);
    }
    if (input.text === currentText) {
      return { version: batch.brief.version, text: currentText, changed: false, owner };
    }
    await ensureDraftingOwner(batchId, owner);
    const freshTask = await (await taskUpdate()).getTask(batchId);
    if (!freshTask || !isSpecChangeBatchTask(freshTask.metadata)) throw new SpecChangeBatchError(`spec-change batch ${batchId} disappeared`);
    if (isTaskClosed(freshTask.metadata) || freshTask.metadata.resolution || freshTask.metadata.closed_at) {
      throw new SpecChangeBatchError(`spec-change batch ${batchId} is already closed`);
    }
    const freshBatch = freshTask.metadata.spec_change_batch as SpecChangeBatch;
    const request = freshTask.metadata.spec_change_request as SpecChangeRequest;
    if (freshBatch.brief.version !== input.expectedVersion) {
      throw new SpecChangeBriefStaleError(freshBatch.brief.version, specChangeBriefText(freshBatch));
    }
    const now = Math.floor(Date.now() / 1000);
    const next: SpecChangeBatch = {
      ...freshBatch,
      brief: {
        text: input.text,
        version: freshBatch.brief.version + 1,
        edited: true,
        updatedAt: now,
        updatedBy: input.updatedBy?.trim() || owner,
      },
    };
    let invalidatedProposal: string | undefined;
    if (next.proposal) {
      invalidatedProposal = next.proposal.id;
      next.invalidatedProposalIds = [...new Set([...(next.invalidatedProposalIds ?? []), next.proposal.id])];
      next.state = 'collecting';
      delete next.proposal;
    }
    await (await taskUpdate()).updateTask(batchId, {
      spec_change_batch: next,
      spec_change_request: { ...request, proposedChange: input.text },
    }, { actor: 'agent' });
    return {
      version: next.brief.version,
      text: input.text,
      changed: true,
      owner,
      ...(invalidatedProposal ? { invalidatedProposal } : {}),
    };
  });
}
