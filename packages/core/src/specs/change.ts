/**
 * Spec-change requests and authorized project-spec publication.
 *
 * A request is an ordinary YAPA task carrying `spec_change_request`; it can
 * be shared by several waiting tasks and is worked like any other task. It
 * completes only when a new immutable spec revision is published against its
 * exact parent revision, and that publication marks/rechecks the waiting
 * tasks. Agents can publish only routine (generated/editorial) or
 * pre-delegated changes. Human-approved changes require a dedicated human
 * approval record produced by a human-only surface; task status, task notes
 * and memories are not approvals.
 */
import { createHash, randomUUID } from 'node:crypto';
import { addDocument, getDocumentsByFilter, getDocumentsByIds } from '../store/index.js';
import { metadataList } from '../metadata-adapter.js';
import { baselineDerivedClauseIds, getActiveProjectSpec, publishProjectSpecRevision, recordHumanSpecApproval, type ProjectSpecRevision } from './store.js';
import {
  AGENT_SPEC_REVISION_ORIGINS,
  analyzeSpecRevision,
  assertAgentSpecRevisionAllowed,
  checkProjectRevisionContent,
  projectRevisionIssueMessage,
  SpecChangeAuthorizationError,
  type SpecRevisionAnalysis,
} from './change-policy.js';
import { assessTaskSpec, type SpecAssessmentOptions } from './assess.js';
import {
  inferSpecChangeTarget,
  baselineTargetRefusal,
  isSpecChangeTarget,
  YAPA_SELF_COLLECTION,
  projectSpecChangeTarget,
  projectTargetClauseViolation,
  recordedSpecChangeTarget,
  specChangeTargetPlainText,
  type SpecChangeTarget,
} from './target.js';
import { BASELINE_SPEC_APPROVAL_TYPE, DEFAULT_PROJECT_SPEC, baselineSpecRevisionId, type BaselineRollout } from './baseline.js';
import {
  evaluateTaskSpecAdmission, isAdmittingTaskSpecOutcome, isSpecChangeRequestTask, isSpecExemptTask,
  isTaskSpecCheck, validateTaskSpecCheck,
  type SpecChangeRequest, type TaskAdmissionGate, type TaskSpecCheck,
} from './admission.js';
import { createBaselineChangeDecision, ensureSpecChangeTask, revisedBaselineClauseIds } from '../tasks/create.js';
import { addDependency, removeDependency } from '../tasks/dependencies.js';
import { closeTask, completeTask, getTask, updateTask, type TaskUpdateContext } from '../tasks/update.js';
import { withDocLock } from '../doc-lock.js';
import { LOCK_HOST } from '../fs-lock.js';
import { isTaskClosed, missingDefinitionOfReady } from '../tasks/status.js';
import { isMemorySettled } from '../tasks/close.js';
import { specContentHash } from '../tasks/spec-content.js';
import { publicationMarkerLive, SpecChangeRequestBusyError } from './change-guard.js';
import { beginSpecRevalidationLease, endSpecRevalidation, recordSpecRevalidationProgress } from './revalidation.js';
import {
  addSpecChangeItem,
  attachWaitingTaskToBatch,
  isLiveSpecChangeItem,
  isSpecChangeBatchTask,
  specChangeBatchClauses,
  specChangeReference,
  type SpecChangeBatch,
  type SpecChangeBatchState,
  type SpecChangeItem,
} from './batch.js';
import type { SpecClauseEdit } from './edit.js';

export class SpecChangeError extends Error {
  readonly code: string = 'spec_change';
  constructor(message: string) {
    super(message);
    this.name = 'SpecChangeError';
  }
}

/** A request without its publication marker, used when finalization records the published revision. */
function withoutPublicationMarker(request: SpecChangeRequest): SpecChangeRequest {
  const {
    approvalInProgressAt: _approvalInProgressAt,
    approvalOwner: _approvalOwner,
    approvalOwnerPid: _approvalOwnerPid,
    approvalOwnerHost: _approvalOwnerHost,
    ...rest
  } = request;
  return rest;
}

/**
 * Claim the publication marker for a request before its state is validated.
 * The claim runs under the task lock: a concurrent mutation either completes
 * before the claim (so publication reads its result) or sees the marker and is
 * refused. A retry after a crash takes over a marker whose owning process is
 * gone; a live owner's approval is not joined and cleared by a second caller.
 */
async function beginSpecChangePublication(
  requestId: string,
  collection: string,
  ctx: TaskUpdateContext,
): Promise<string> {
  return withDocLock(collection, requestId, async () => {
    const task = await getTask(requestId);
    if (!task || !isSpecChangeRequestTask(task.metadata)) {
      throw new SpecChangeError(`spec-change request ${requestId} is not open for publication`);
    }
    if (task.metadata.status === 'complete') {
      throw new SpecChangeError(`spec-change request ${requestId} is already closed`);
    }
    const request = task.metadata.spec_change_request as SpecChangeRequest;
    if (publicationMarkerLive(request)) {
      throw new SpecChangeRequestBusyError(
        'Another approval is already publishing this spec-change request; wait for it to finish.',
      );
    }
    const token = randomUUID();
    try {
      await updateTask(requestId, {
        spec_change_request: {
          ...request,
          approvalInProgressAt: Math.floor(Date.now() / 1000),
          approvalOwner: token,
          approvalOwnerPid: process.pid,
          approvalOwnerHost: LOCK_HOST,
        },
      }, { ...ctx, specChangeApprovalWrite: true });
    } catch (error) {
      await clearSpecChangePublication(requestId, collection, token, ctx).catch(() => undefined);
      throw error;
    }
    return token;
  });
}

/** Refresh the publication lease while long revalidation is still running. */
async function refreshSpecChangePublication(
  requestId: string,
  collection: string,
  token: string,
  ctx: TaskUpdateContext,
): Promise<void> {
  await withDocLock(collection, requestId, async () => {
    const task = await getTask(requestId);
    if (!task || !isSpecChangeRequestTask(task.metadata)) return;
    const request = task.metadata.spec_change_request as SpecChangeRequest;
    if (request.approvalOwner !== token) return;
    await updateTask(requestId, {
      spec_change_request: { ...request, approvalInProgressAt: Math.floor(Date.now() / 1000) },
    }, { ...ctx, specChangeApprovalWrite: true });
  });
}

/** Release only this attempt's marker; another attempt's marker is left alone. */
async function clearSpecChangePublication(
  requestId: string,
  collection: string,
  token: string,
  ctx: TaskUpdateContext,
): Promise<void> {
  await withDocLock(collection, requestId, async () => {
    const task = await getTask(requestId);
    if (!task || !isSpecChangeRequestTask(task.metadata)) return;
    const request = task.metadata.spec_change_request as SpecChangeRequest;
    if (request.approvalOwner !== token) return;
    await updateTask(requestId, { spec_change_request: withoutPublicationMarker(request) },
      { ...ctx, specChangeApprovalWrite: true });
  });
}

async function withSpecChangePublication<T>(
  requestId: string,
  collection: string,
  ctx: TaskUpdateContext,
  run: () => Promise<T>,
): Promise<T> {
  const token = await beginSpecChangePublication(requestId, collection, ctx);
  const heartbeat = setInterval(() => {
    void refreshSpecChangePublication(requestId, collection, token, ctx).catch(() => undefined);
  }, 30_000);
  heartbeat.unref?.();
  try {
    return await run();
  } catch (error) {
    await clearSpecChangePublication(requestId, collection, token, ctx).catch(() => undefined);
    throw error;
  } finally {
    clearInterval(heartbeat);
  }
}

export type SpecChangeLane = (typeof AGENT_SPEC_REVISION_ORIGINS)[number];

export interface CreateSpecChangeRequestInput {
  project: string;
  /** Defaults to the current active revision; must equal it when given. */
  revisionId?: string;
  /** Clause ids this request would revise. Derived from waiting task checks' `revise` lists when omitted. */
  clauses?: string[];
  /** project:<collection> or baseline; derived from the clauses when omitted. */
  target?: SpecChangeTarget;
  /** Existing tasks that wait on this request. */
  waitingTaskIds?: string[];
  /** Human-readable trigger for the request's notes. */
  title?: string;
  reason?: string;
  /** Dedupe key of the trigger that raised the need (per-trigger dedupe). */
  source?: string;
  /** Change goal plus generation detail for the requesting task; defaults from title and reason. */
  proposedChange?: string;
  /** Exact clause edits generated for the need's target clauses. */
  generatedEdits?: SpecClauseEdit[];
}

export interface SpecChangeRequestCreated {
  requestId: string;
  /** The single open spec-change batch task (same id as `requestId`). */
  batchId: string;
  project: string;
  revisionId: string;
  clauses: string[];
  target: SpecChangeTarget;
  waitingTaskIds: string[];
}

export interface AgentSpecChangeInput {
  content: string;
  lane: SpecChangeLane;
  evidence: string;
  authorityBasis?: string;
  createdBy?: string;
}

export interface HumanSpecChangeInput {
  content: string;
  evidence: string;
  approvedBy: string;
  channel: string;
  authorityBasis?: string;
  createdBy?: string;
}

export interface SpecChangePublishOptions {
  /** Injectable aux-model route used to revalidate open tasks in tests or a host. */
  assessmentCall?: SpecAssessmentOptions['call'];
  assessmentTimeoutMs?: number;
  /**
   * Receives the progress of a post-publication task revalidation sweep.
   * Hosts use it to report live progress instead of leaving a static wait.
   */
  onRevalidationProgress?: (progress: SpecRevalidationProgress) => void;
  /**
   * Called once the human approval (and, for a project spec, the published
   * revision) is recorded, before the post-publication revalidation sweep.
   * A host serving the approval over HTTP can return that result immediately
   * and keep the approval call alive while revalidation continues.
   */
  onApproved?: (published: SpecApprovalPublished) => void;
  /** Task context used when the request task is completed (a claim session when it is claimed). */
  ctx?: TaskUpdateContext;
}

export interface SpecApprovalPublished {
  requestId: string;
  collection: string;
  target: 'project' | 'baseline';
  revisionId?: string;
  approvalId?: string;
  sequence?: number;
  /** Baseline changes only: whether the approved baseline is offered to existing project copies. */
  rollout?: BaselineRollout;
}

/** How many open tasks have been checked out of a revalidation sweep's total. */
export interface SpecRevalidationProgress {
  completed: number;
  total: number;
}

export interface RecheckedTask {
  taskId: string;
  /** The refreshed check admits the task; the task's lifecycle stage is not changed by revalidation. */
  admitted: boolean;
  outcome?: string;
  reason?: string;
}

export interface SpecChangePublication {
  requestId: string;
  revision: ProjectSpecRevision;
  approvalId?: string;
  requestCompleted: boolean;
  rechecked: RecheckedTask[];
}

/**
 * Revalidate a published revision and, for a spec-change batch, hold the
 * collection busy until every open task's check has been refreshed. The hold
 * stays live through finalization, so the batch cannot say `revalidating`
 * without a hold; a failed sweep or finalization restores its prior state.
 */
async function revalidatePublishedRevision(
  task: { collection: string; metadata: Record<string, any> },
  revision: ProjectSpecRevision,
  requestId: string,
  options: SpecChangePublishOptions,
  finalize: () => Promise<void>,
): Promise<RecheckedTask[]> {
  if (!isSpecChangeBatchTask(task.metadata)) {
    const rechecked = await revalidateOpenTasks(task.collection, revision, { ...options, resolvedRequestId: requestId });
    await finalize();
    return rechecked;
  }
  const batch = task.metadata.spec_change_batch as SpecChangeBatch;
  const previousState: SpecChangeBatchState = batch.state === 'revalidating'
    ? (batch.proposal ? 'frozen' : 'collecting')
    : batch.state;
  const lease = beginSpecRevalidationLease({ collection: task.collection, batchId: requestId });
  let clearHold = true;
  try {
    // The batch itself records the live state; the shared file below gives
    // every local YAPA process (hooks, MCP, another host) the same hold.
    await updateTask(requestId, {
      spec_change_batch: { ...batch, state: 'revalidating' as const },
    }, { ...(options.ctx ?? {}), specChangeApprovalWrite: true });
    const rechecked = await revalidateOpenTasks(task.collection, revision, {
      ...options,
      resolvedRequestId: requestId,
      onRevalidationProgress: value => {
        recordSpecRevalidationProgress(task.collection, requestId, value, lease.token);
        options.onRevalidationProgress?.(value);
      },
    });
    await finalize();
    return rechecked;
  } catch (error) {
    try {
      await restoreBatchRevalidationState(requestId, previousState, options);
    } catch (restoreError) {
      // Do not drop the hold when the batch still says revalidating: hold
      // and batch state must agree even when recovery itself is unavailable.
      clearHold = false;
      const original = error instanceof Error ? error.message : String(error);
      const restore = restoreError instanceof Error ? restoreError.message : String(restoreError);
      throw new SpecChangeError(
        `the post-publication failure could not be reconciled (${original}; batch restore: ${restore}); `
        + 'the collection remains held until the batch can be recovered',
      );
    }
    throw error;
  } finally {
    if (clearHold) endSpecRevalidation(task.collection, requestId, lease.token);
  }
}

/** Put a batch back to its pre-revalidation state only while it still says revalidating. */
async function restoreBatchRevalidationState(
  requestId: string,
  state: SpecChangeBatchState,
  options: SpecChangePublishOptions,
): Promise<void> {
  const current = await getTask(requestId);
  const batch = current?.metadata.spec_change_batch as SpecChangeBatch | undefined;
  if (!batch || batch.state !== 'revalidating') return;
  await updateTask(requestId, {
    spec_change_batch: { ...batch, state },
  }, { ...(options.ctx ?? {}), specChangeApprovalWrite: true });
}

function normalizeClauses(clauses: string[]): string[] {
  return [...new Set(clauses.map(clause => clause.trim()).filter(Boolean))];
}

function reviseCheck(task: Record<string, any>): string[] {
  const check = task.spec_check;
  if (!check || typeof check !== 'object') return [];
  if (check.outcome !== 'needs-spec-change' && check.outcome !== 'auto-amendable') return [];
  return Array.isArray(check.revise) ? check.revise.filter((value: unknown): value is string => typeof value === 'string') : [];
}

/** Find and validate the open spec-change request task and its active parent revision. */
async function loadOpenRequest(requestId: string) {
  const task = await getTask(requestId);
  if (!task) throw new SpecChangeError(`spec-change request ${requestId} not found`);
  if (!isSpecChangeRequestTask(task.metadata)) {
    throw new SpecChangeError(`task ${requestId} is not a spec-change request`);
  }
  if (isTaskClosed(task.metadata) || task.metadata.resolution || task.metadata.closed_at) {
    throw new SpecChangeError(`spec-change request ${requestId} is closed and cannot publish a revision`);
  }
  const request = task.metadata.spec_change_request as SpecChangeRequest;
  if (recordedSpecChangeTarget(request, task.collection) === 'baseline') {
    throw new SpecChangeError(
      `spec-change request ${requestId} targets the baseline; a baseline change is approved only by a person through the baseline batch approval, not a project spec revision`,
    );
  }
  const active = await getActiveProjectSpec(task.collection);
  if (!active) throw new SpecChangeError(`project ${task.collection} has no active project spec`);
  const resolvesThisRequest = active.requestId === requestId && active.parentRevisionId === request.revisionId;
  if (request.publishedRevisionId) {
    // Recovery after a crash between marking the request as published and
    // completing its task. The active revision must still be the revision
    // this request recorded; a newer spec revision leaves this gate for
    // normal/manual completion instead.
    if (request.publishedRevisionId === active.id && resolvesThisRequest) {
      return { task, active, resolved: active };
    }
    throw new SpecChangeError(`spec-change request ${requestId} already has a published revision`);
  }
  if (request.revisionId !== active.id) {
    // Recovery after a publication whose request task was not finalized:
    // the active revision already names this request as the one it resolves.
    if (resolvesThisRequest) return { task, active, resolved: active };
    throw new SpecChangeError(
      `spec-change request ${requestId} was opened against revision ${request.revisionId}, but the active revision is ${active.id}`,
    );
  }
  return { task, active, resolved: undefined };
}

/**
 * Create (or reuse) a spec-change request for the active revision and link it
 * to one or more existing waiting tasks. The request task is an internal gate
 * task, not delivery work.
 */
export async function createSpecChangeRequest(input: CreateSpecChangeRequestInput): Promise<SpecChangeRequestCreated> {
  const project = input.project.trim();
  if (!project) throw new SpecChangeError('a spec-change request needs a project/collection');
  const waitingTaskIds = [...new Set((input.waitingTaskIds ?? []).map(id => id.trim()).filter(Boolean))];
  const waitingDocs = await Promise.all(waitingTaskIds.map(async id => {
    const task = await getTask(id);
    if (!task) throw new SpecChangeError(`waiting task ${id} was not found`);
    if (task.collection !== project) throw new SpecChangeError(`waiting task ${id} is in ${task.collection}, not ${project}`);
    if (isTaskClosed(task.metadata)) throw new SpecChangeError(`waiting task ${id} is already closed`);
    if (task.metadata.status !== 'proposed' && task.metadata.status !== 'pending') {
      throw new SpecChangeError(`waiting task ${id} is already ${String(task.metadata.status ?? 'in an unknown state')}, not waiting for a spec change`);
    }
    return task;
  }));
  let clauses = normalizeClauses(input.clauses ?? []);
  if (!clauses.length) {
    clauses = [...new Set(waitingDocs.flatMap(task => reviseCheck(task.metadata)))];
  }
  if (!clauses.length) {
    throw new SpecChangeError('a spec-change request needs at least one clause id (or a waiting task check with a revise list)');
  }
  if (input.target !== undefined && !isSpecChangeTarget(input.target)) {
    throw new SpecChangeError(`unknown spec-change target: ${String(input.target)}`);
  }
  const baselineIds = await baselineDerivedClauseIds(project);
  let target: SpecChangeTarget;
  if (input.target !== undefined) {
    target = input.target;
  } else {
    const active = await getActiveProjectSpec(project);
    if (!active) throw new SpecChangeError(`project ${project} has no active project spec`);
    target = inferSpecChangeTarget(project, clauses, baselineIds);
  }
  if (target !== 'baseline' && target !== projectSpecChangeTarget(project)) {
    throw new SpecChangeError(`a spec-change request for ${project} cannot target ${target}`);
  }
  if (target === 'baseline') {
    const refusal = baselineTargetRefusal(project);
    if (refusal) throw new SpecChangeError(refusal);
  }
  const reference = await specChangeReference(project, target);
  if (!reference) {
    throw new SpecChangeError(target === 'baseline'
      ? 'the baseline spec is unavailable'
      : `project ${project} has no active project spec`);
  }
  const revisionId = input.revisionId?.trim() || reference.revisionId;
  if (revisionId !== reference.revisionId) {
    throw new SpecChangeError(`spec-change requests must use the active revision ${reference.revisionId}, not ${revisionId}`);
  }
  const violation = projectTargetClauseViolation(target, clauses, baselineIds);
  if (violation) throw new SpecChangeError(violation);
  const trigger = input.title?.trim() || waitingDocs[0]?.metadata.title || 'Spec change request';
  const reason = input.reason?.trim() || '';
  if (!reason || reason === 'Requested spec change') {
    throw new SpecChangeError('a spec-change request needs a reason: why the change is needed and enough detail for an agent to generate it');
  }
  // Each target keeps one open batch: the need becomes a change item in that
  // batch (deduplicated per trigger) instead of a new request task. Baseline
  // and project targets never share a batch.
  const added = await addSpecChangeItem({
    project,
    target,
    source: input.source?.trim() || `request:${String(trigger)}:${clauses.join(',')}`,
    sourceTaskIds: waitingTaskIds,
    waitingTaskIds,
    clauses,
    goal: String(trigger),
    details: reason,
    originalRevisionId: revisionId,
    ...(input.generatedEdits ? { generatedEdits: input.generatedEdits } : {}),
    ...(input.proposedChange?.trim() ? { briefText: input.proposedChange.trim() } : {}),
    addedBy: 'agent',
  });
  return {
    requestId: added.batchId,
    batchId: added.batchId,
    project,
    revisionId,
    clauses: added.clauses,
    target,
    waitingTaskIds,
  };
}

/** Link existing waiting tasks to an open spec-change request (idempotent both ways). */
export async function linkSpecChangeRequest(requestId: string, taskIds: string[]): Promise<string[]> {
  const request = await getTask(requestId);
  if (!request || !isSpecChangeRequestTask(request.metadata)) {
    throw new SpecChangeError(`task ${requestId} is not a spec-change request`);
  }
  if (isTaskClosed(request.metadata)) throw new SpecChangeError(`spec-change request ${requestId} is closed`);
  if (request.metadata.spec_change_request.publishedRevisionId) {
    throw new SpecChangeError(`spec-change request ${requestId} already has a published revision`);
  }
  const target = recordedSpecChangeTarget(request.metadata.spec_change_request, request.collection);
  if (target === 'baseline') {
    const refusal = baselineTargetRefusal(request.collection);
    if (refusal) throw new SpecChangeError(refusal);
  }
  const reference = await specChangeReference(request.collection, target);
  if (!reference) {
    throw new SpecChangeError(target === 'baseline'
      ? 'the baseline spec is unavailable'
      : `project ${request.collection} has no active project spec`);
  }
  if (request.metadata.spec_change_request.revisionId !== reference.revisionId) {
    throw new SpecChangeError(`spec-change request ${requestId} is stale: it targets revision ${request.metadata.spec_change_request.revisionId}, not the active revision ${reference.revisionId}`);
  }
  const ids = [...new Set(taskIds.map(id => id.trim()).filter(Boolean))];
  const isBatch = isSpecChangeBatchTask(request.metadata);
  for (const id of ids) {
    if (id === requestId) throw new SpecChangeError('a spec-change request cannot wait on itself');
    const task = await getTask(id);
    if (!task) throw new SpecChangeError(`waiting task ${id} was not found`);
    if (task.collection !== request.collection) throw new SpecChangeError(`waiting task ${id} is in a different collection`);
    if (isTaskClosed(task.metadata)) throw new SpecChangeError(`waiting task ${id} is already closed`);
    if (task.metadata.status !== 'proposed' && task.metadata.status !== 'pending') {
      throw new SpecChangeError(`waiting task ${id} is already ${String(task.metadata.status ?? 'in an unknown state')}, not waiting for a spec change`);
    }
    await addDependency(id, requestId);
    if (isBatch) await attachWaitingTaskToBatch(request.collection, requestId, id).catch(() => undefined);
  }
  return ids;
}

/**
 * Re-base an open spec-change request onto the active revision when the spec
 * moved since the request was opened. Spec-change tasks carry instructions,
 * not a spec snapshot; a proposal is always generated against the currently
 * active revision, so approval must not be blocked by revision drift.
 */
export async function rebaseSpecChangeRequest(
  requestId: string,
): Promise<{ rebased: boolean; revisionId: string; previousRevisionId: string }> {
  const task = await getTask(requestId);
  if (!task) throw new SpecChangeError(`spec-change request ${requestId} not found`);
  if (!isSpecChangeRequestTask(task.metadata)) {
    throw new SpecChangeError(`task ${requestId} is not a spec-change request`);
  }
  if (isTaskClosed(task.metadata) || task.metadata.resolution || task.metadata.closed_at) {
    throw new SpecChangeError(`spec-change request ${requestId} is closed and cannot be re-based`);
  }
  const request = task.metadata.spec_change_request as SpecChangeRequest;
  if (request.publishedRevisionId) {
    throw new SpecChangeError(`spec-change request ${requestId} already has a published revision`);
  }
  const target = recordedSpecChangeTarget(request, task.collection);
  if (target === 'baseline') {
    const refusal = baselineTargetRefusal(task.collection);
    if (refusal) throw new SpecChangeError(refusal);
  }
  const reference = await specChangeReference(task.collection, target);
  if (!reference) {
    throw new SpecChangeError(target === 'baseline'
      ? 'the baseline spec is unavailable'
      : `project ${task.collection} has no active project spec`);
  }
  if (request.revisionId === reference.revisionId) {
    return { rebased: false, revisionId: reference.revisionId, previousRevisionId: request.revisionId };
  }
  const patch: Record<string, any> = { spec_change_request: { ...request, revisionId: reference.revisionId } };
  if (isSpecChangeBatchTask(task.metadata)) {
    const current = task.metadata.spec_change_batch as SpecChangeBatch;
    const next: SpecChangeBatch = { ...current, revisionId: reference.revisionId };
    if (current.state === 'frozen') {
      // A proposal was bound to the old parent revision; moving the spec
      // forward invalidates it so the frozen change set is regenerated.
      if (current.proposal) {
        next.invalidatedProposalIds = [...new Set([...(current.invalidatedProposalIds ?? []), current.proposal.id])];
      }
      next.state = 'collecting';
      delete next.proposal;
    }
    patch.spec_change_batch = next;
  }
  await updateTask(requestId, patch, { actor: 'agent' });
  return { rebased: true, revisionId: reference.revisionId, previousRevisionId: request.revisionId };
}

function gateFromAssessment(
  check: TaskSpecCheck | undefined,
  active: ProjectSpecRevision,
  fallback: { gate?: TaskAdmissionGate['kind']; reason?: string },
): { kind: TaskAdmissionGate['kind']; reason: string; next_actor: 'agent' | 'human' } {
  if (check) {
    const admission = evaluateTaskSpecAdmission(check, active);
    const kind = admission.gate ?? 'spec-check';
    return {
      kind,
      reason: admission.reason ?? fallback.reason ?? check.rationale,
      next_actor: kind === 'human-decision' ? 'human' : 'agent',
    };
  }
  const kind = fallback.gate ?? 'spec-check';
  return {
    kind,
    reason: fallback.reason ?? 'spec admission is required after the spec revision',
    next_actor: kind === 'human-decision' ? 'human' : 'agent',
  };
}

/**
 * Re-check tasks that were waiting on this request against the newly active
 * revision. The task keeps its lifecycle stage: a fresh check/gate may clear a
 * spec gate, but admission never accepts the work or changes its stage.
 */
async function recheckWaitingTasks(
  project: string,
  requestId: string,
  revision: ProjectSpecRevision,
  options: SpecChangePublishOptions,
): Promise<RecheckedTask[]> {
  // In-flight work is not demoted or retagged by a spec publication. The
  // public request API links only proposed/pending tasks; an in-flight task
  // has already been admitted and will be checked at its next transition.
  const batchTask = await getTask(requestId);
  const recordedWaiting = new Set<string>(
    isSpecChangeBatchTask(batchTask?.metadata)
      ? ((batchTask!.metadata.spec_change_batch as SpecChangeBatch).items ?? [])
        .filter(isLiveSpecChangeItem)
        .flatMap(item => item.waitingTaskIds ?? [])
      : [],
  );
  const docs = (await getDocumentsByFilter(project, { type: 'task' }, 5000))
    .filter(doc => doc.id !== requestId
      && doc.metadata.archived !== true
      && !isTaskClosed(doc.metadata)
      && (doc.metadata.status === 'proposed' || doc.metadata.status === 'pending')
      && (doc.metadata.spec_gate?.target === requestId
        || metadataList(doc.metadata.depends_on).includes(requestId)
        || recordedWaiting.has(doc.id)));
  const out: RecheckedTask[] = [];
  const total = docs.length;
  let completed = 0;
  options.onRevalidationProgress?.({ completed, total });
  for (const doc of docs) {
    try {
    const title = String(doc.metadata.title ?? doc.content ?? '');
    let assessed: Awaited<ReturnType<typeof assessTaskSpec>>;
    try {
      assessed = await assessTaskSpec({
        collection: project,
        title,
        notes: doc.metadata.notes,
        value: doc.metadata.value,
        acceptance: doc.metadata.acceptance,
        non_goals: doc.metadata.non_goals,
        tags: metadataList(doc.metadata.tags),
        priority: doc.metadata.priority,
        task_type: doc.metadata.task_type,
      }, {
        ...(options.assessmentCall ? { call: options.assessmentCall } : {}),
        ...(options.assessmentTimeoutMs ? { timeoutMs: options.assessmentTimeoutMs } : {}),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      await updateTask(doc.id, {
        spec_gate: { kind: 'spec-check', reason: `the project spec could not be checked after publication: ${reason}`, next_actor: 'agent' },
      }, options.ctx).catch(() => undefined);
      out.push({ taskId: doc.id, admitted: false, reason });
      continue;
    }
    const check = assessed.check;
    const missing = missingDefinitionOfReady(doc.metadata);
    const admits = !!check && isAdmittingTaskSpecOutcome(check.outcome);
    try {
      if (admits && !missing.length) {
        await updateTask(doc.id, {
          spec_check: check,
          spec_gate: undefined,
        }, options.ctx);
        out.push({ taskId: doc.id, admitted: true, outcome: check.outcome });
        continue;
      }
      if (admits) {
        await updateTask(doc.id, {
          spec_check: check,
          spec_gate: {
            kind: 'definition-of-ready',
            reason: `missing definition of ready: ${missing.join(', ')}`,
            next_actor: 'agent',
          },
        }, options.ctx);
        out.push({ taskId: doc.id, admitted: false, outcome: check?.outcome, reason: 'incomplete definition of ready' });
        continue;
      }
      let gate = gateFromAssessment(check, revision, { gate: assessed.gate, reason: assessed.reason });
      if (gate.kind === 'spec-change' && check) {
        const baselineIds = await baselineDerivedClauseIds(project);
        const baselineClauses = revisedBaselineClauseIds(check, baselineIds);
        if (baselineClauses.length) {
          const otherClauses = (check.revise ?? []).filter(id => !baselineClauses.includes(id));
          const decisionId = await createBaselineChangeDecision(project, title, check.revision, baselineClauses, check.rationale, otherClauses);
          const waitsOn = [...new Set([...metadataList(doc.metadata.waits_on), decisionId])];
          await updateTask(doc.id, {
            spec_check: check,
            waits_on: waitsOn,
            spec_gate: {
              kind: 'human-decision',
              reason: `baseline change to clause(s) ${baselineClauses.join(', ')} needs a person's decision — target: ${specChangeTargetPlainText(project, 'baseline')}`,
              next_actor: 'human',
              target: decisionId,
            },
          }, options.ctx);
          out.push({
            taskId: doc.id,
            admitted: false,
            outcome: check.outcome,
            reason: `baseline change to clause(s) ${baselineClauses.join(', ')} needs a person's decision`,
          });
          continue;
        }
        const target = inferSpecChangeTarget(project, check.revise ?? [], baselineIds);
        gate = { ...gate, reason: `${gate.reason} — target: ${specChangeTargetPlainText(project, target)}` };
      }
      await updateTask(doc.id, {
        spec_check: check,
        spec_gate: gate,
      }, options.ctx);
      out.push({
        taskId: doc.id,
        admitted: false,
        ...(check ? { outcome: check.outcome } : {}),
        reason: gate.reason,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      out.push({ taskId: doc.id, admitted: false, reason: `could not update the task after publication: ${reason}` });
    }
    } finally {
      completed += 1;
      options.onRevalidationProgress?.({ completed, total });
    }
  }
  return out;
}

function storedSpecGate(value: unknown): TaskAdmissionGate | undefined {
  let gate = value;
  if (typeof gate === 'string') {
    try { gate = JSON.parse(gate); } catch { return undefined; }
  }
  if (!gate || typeof gate !== 'object' || Array.isArray(gate)) return undefined;
  const candidate = gate as Partial<TaskAdmissionGate>;
  if (candidate.kind !== 'human-decision' && candidate.kind !== 'spec-change') return undefined;
  return candidate as TaskAdmissionGate;
}

function isBaselineHumanGate(gate: TaskAdmissionGate | undefined): boolean {
  return !!gate && gate.kind === 'human-decision' && /baseline change/i.test(gate.reason ?? '');
}

async function reusableHumanTarget(project: string, gate: TaskAdmissionGate | undefined): Promise<string | undefined> {
  if (!gate || gate.kind !== 'human-decision' || !gate.target) return undefined;
  const [decision] = await getDocumentsByIds(project, [gate.target]);
  if (!decision) return undefined;
  return (await isMemorySettled(gate.target, project)) ? undefined : gate.target;
}

async function reusableSpecChangeTarget(
  project: string,
  gate: TaskAdmissionGate | undefined,
  resolvedRequestId: string | undefined,
  expectedTarget: SpecChangeTarget | undefined,
): Promise<string | undefined> {
  if (!gate || gate.kind !== 'spec-change' || !gate.target || gate.target === resolvedRequestId) return undefined;
  const target = await getTask(gate.target).catch(() => null);
  if (!target || isTaskClosed(target.metadata) || !isSpecChangeRequestTask(target.metadata)) return undefined;
  if (expectedTarget && recordedSpecChangeTarget(target.metadata.spec_change_request, project) !== expectedTarget) return undefined;
  return gate.target;
}

/**
 * Revalidate every open task subject to spec admission when a new project
 * spec revision becomes active (YAPA-SPEC-REVALIDATION-1). The task keeps its
 * lifecycle stage: its recorded check and gate are refreshed, its acceptance
 * is untouched, and a task that no longer conforms stays at its stage with
 * the failing gate. Open human decisions and open spec-change gates keep
 * their targets when the new judgment still needs the same gate; the task
 * being resolved is never reused as a gate target. No periodic sweep or
 * background job is involved.
 */
export async function revalidateOpenTasks(
  project: string,
  revision: ProjectSpecRevision,
  options: SpecChangePublishOptions & { resolvedRequestId?: string } = {},
): Promise<RecheckedTask[]> {
  const docs = (await getDocumentsByFilter(project, { type: 'task' }, 5000))
    .filter(doc => doc.metadata.archived !== true
      && !isTaskClosed(doc.metadata)
      && !isSpecExemptTask(doc.metadata));
  const baselineIds = await baselineDerivedClauseIds(project);
  const out: RecheckedTask[] = [];
  const total = docs.length;
  let completed = 0;
  options.onRevalidationProgress?.({ completed, total });
  for (const doc of docs) {
    try {
    const current = doc.metadata;
    if (isTaskSpecCheck(current.spec_check) && validateTaskSpecCheck(current.spec_check, revision).valid) continue;
    const title = String(current.title ?? doc.content ?? '');
    const contentBefore = specContentHash(String(doc.content ?? current.title ?? ''), current);
    let assessed: Awaited<ReturnType<typeof assessTaskSpec>> | undefined;
    let assessmentError: string | undefined;
    try {
      assessed = await assessTaskSpec({
        collection: project,
        title,
        notes: current.notes,
        value: current.value,
        acceptance: current.acceptance,
        non_goals: current.non_goals,
        tags: metadataList(current.tags),
        priority: current.priority,
        task_type: current.task_type,
      }, {
        ...(options.assessmentCall ? { call: options.assessmentCall } : {}),
        ...(options.assessmentTimeoutMs ? { timeoutMs: options.assessmentTimeoutMs } : {}),
      });
    } catch (error) {
      assessmentError = error instanceof Error ? error.message : String(error);
    }
    if (assessed && !assessed.applicable) continue;

    const check = assessed?.check;
    const missing = missingDefinitionOfReady(current);
    const oldGate = storedSpecGate(current.spec_gate);
    let gate: TaskAdmissionGate | undefined;
    let desiredSpecTarget: SpecChangeTarget | undefined;
    if (assessmentError) {
      gate = {
        kind: 'spec-check',
        reason: `the project spec could not be checked after publication: ${assessmentError}`,
        next_actor: 'agent',
      };
    } else if (check && isAdmittingTaskSpecOutcome(check.outcome)) {
      if (missing.length) {
        gate = {
          kind: 'definition-of-ready',
          reason: `missing definition of ready: ${missing.join(', ')}`,
          next_actor: 'agent',
        };
      }
    } else {
      let nextGate = gateFromAssessment(check, revision, { gate: assessed?.gate, reason: assessed?.reason });
      if (check && nextGate.kind === 'spec-change') {
        const baselineClauses = revisedBaselineClauseIds(check, baselineIds);
        const otherClauses = (check.revise ?? []).filter(id => !baselineClauses.includes(id));
        if (baselineClauses.length && (project !== YAPA_SELF_COLLECTION || otherClauses.length > 0)) {
          const reusable = isBaselineHumanGate(oldGate) ? await reusableHumanTarget(project, oldGate) : undefined;
          let target = reusable;
          if (!target) {
            try {
              target = await createBaselineChangeDecision(project, title, check.revision, baselineClauses, check.rationale, otherClauses);
            } catch { target = undefined; }
          }
          nextGate = {
            kind: 'human-decision',
            reason: `baseline change to clause(s) ${baselineClauses.join(', ')} needs a person's decision — target: ${specChangeTargetPlainText(project, 'baseline')}`,
            next_actor: 'human',
            ...(target ? { target } : {}),
          };
        } else if (baselineClauses.length) {
          desiredSpecTarget = 'baseline';
          nextGate = {
            ...nextGate,
            reason: `${nextGate.reason} — target: ${specChangeTargetPlainText(project, 'baseline')}`,
          };
        } else {
          const reviseClauses = Array.isArray(check.revise) ? check.revise : [];
          if (reviseClauses.length) {
            try {
              const target = inferSpecChangeTarget(project, reviseClauses, baselineIds);
              desiredSpecTarget = target;
              nextGate = {
                ...nextGate,
                reason: `${nextGate.reason} — target: ${specChangeTargetPlainText(project, target)}`,
              };
            } catch { /* the target description is optional */ }
          }
        }
      }
      gate = nextGate;
    }

    if (gate?.kind === 'human-decision' && !gate.target) {
      const reusable = oldGate?.kind === 'human-decision' ? await reusableHumanTarget(project, oldGate) : undefined;
      if (reusable && isBaselineHumanGate(gate) === isBaselineHumanGate(oldGate)) {
        gate = { ...gate, target: reusable };
      }
    } else if (gate?.kind === 'spec-change' && !gate.target) {
      const reusable = await reusableSpecChangeTarget(project, oldGate, options.resolvedRequestId, desiredSpecTarget);
      if (reusable) gate = { ...gate, target: reusable };
    }

    const activeNow = await getActiveProjectSpec(project);
    if (!activeNow || activeNow.id !== revision.id) break;
    const fresh = await getTask(doc.id);
    if (!fresh || isTaskClosed(fresh.metadata)) continue;
    if (specContentHash(fresh.title, fresh.metadata) !== contentBefore) continue;
    if (isTaskSpecCheck(fresh.metadata.spec_check) && validateTaskSpecCheck(fresh.metadata.spec_check, revision).valid) continue;

    const oldTarget = oldGate?.target;
    const newTarget = gate?.target;
    const dependsOn = metadataList(fresh.metadata.depends_on).filter(id => id !== oldTarget);
    const waitsOn = metadataList(fresh.metadata.waits_on).filter(id => id !== oldTarget);
    if (gate?.kind === 'spec-change' && gate.target) dependsOn.push(gate.target);
    if (gate?.kind === 'human-decision' && gate.target) waitsOn.push(gate.target);
    const nextDepends = [...new Set(dependsOn)];
    const nextWaits = [...new Set(waitsOn)];
    try {
      await updateTask(doc.id, {
        spec_check: check,
        spec_gate: gate,
        ...(nextDepends.length || metadataList(fresh.metadata.depends_on).length ? { depends_on: nextDepends } : {}),
        ...(nextWaits.length || metadataList(fresh.metadata.waits_on).length ? { waits_on: nextWaits } : {}),
      }, { ...(options.ctx ?? {}), specAdmissionWrite: true });
      if (oldTarget && oldTarget !== newTarget) {
        if (oldGate?.kind === 'spec-change') await removeDependency(doc.id, oldTarget).catch(() => undefined);
      }
      if (gate?.kind === 'spec-change' && newTarget) await addDependency(doc.id, newTarget).catch(() => undefined);
      out.push({
        taskId: doc.id,
        admitted: !assessmentError && !!check && isAdmittingTaskSpecOutcome(check.outcome) && !missing.length,
        ...(check ? { outcome: check.outcome } : {}),
        ...(gate ? { reason: gate.reason } : assessmentError ? { reason: assessmentError } : {}),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      out.push({ taskId: doc.id, admitted: false, reason: `could not update the task after publication: ${reason}` });
    }
    } finally {
      completed += 1;
      options.onRevalidationProgress?.({ completed, total });
    }
  }
  return out;
}

/** Mark the request task complete only after its exact revision was published. */
async function completeRequestAfterPublish(
  requestId: string,
  revision: ProjectSpecRevision,
  ctx: TaskUpdateContext | undefined,
): Promise<void> {
  const task = await getTask(requestId);
  if (!task) throw new SpecChangeError(`spec-change request ${requestId} disappeared after publication`);
  if (!isSpecChangeRequestTask(task.metadata)) {
    throw new SpecChangeError(`task ${requestId} lost its spec-change request metadata before completion`);
  }
  if (isTaskClosed(task.metadata) || task.metadata.resolution || task.metadata.closed_at) {
    throw new SpecChangeError(`spec-change request ${requestId} was closed while its revision was being published`);
  }
  const request = task.metadata.spec_change_request as SpecChangeRequest;
  if (request.publishedRevisionId && request.publishedRevisionId !== revision.id) {
    throw new SpecChangeError(`spec-change request ${requestId} is linked to a different published revision`);
  }
  const requestToFinalize = withoutPublicationMarker(request);
  const evidence = `Spec revision ${revision.id} published for request ${requestId}.`;
  const isBatch = isSpecChangeBatchTask(task.metadata);
  const batch = isBatch ? (task.metadata.spec_change_batch as SpecChangeBatch) : undefined;
  await updateTask(requestId, {
    status: 'verifying',
    evidence,
    spec_change_request: {
      ...requestToFinalize,
      publishedRevisionId: revision.id,
      publishedAt: revision.createdAt,
    },
    ...(batch
      ? {
        spec_change_batch: {
          ...batch,
          state: 'published' as const,
          publishedRevisionId: revision.id,
          publishedAt: revision.createdAt,
          proposal: undefined,
          items: batch.items.map(item => ({
            ...item,
            disposition: item.disposition === 'open' || item.disposition === 'pending' ? 'published' : item.disposition,
          })) as SpecChangeItem[],
        },
      }
      : {}),
  }, ctx);
  await completeTask(requestId, undefined, ctx, {}, { evidence });
}

/** Publish an agent-lane spec revision and complete the request. */
export async function publishAgentSpecChange(
  requestId: string,
  input: AgentSpecChangeInput,
  options: SpecChangePublishOptions = {},
): Promise<SpecChangePublication> {
  if (!(AGENT_SPEC_REVISION_ORIGINS as readonly string[]).includes(input.lane)) {
    throw new SpecChangeAuthorizationError(
      `agents may publish only agent-delegated, generated or editorial revisions; "${String(input.lane)}" requires a human-only surface`,
      'unknown-lane',
    );
  }
  if (!input.evidence?.trim()) throw new SpecChangeError('a spec revision needs evidence');
  const initial = await getTask(requestId);
  if (!initial) throw new SpecChangeError(`spec-change request ${requestId} not found`);
  const ctx: TaskUpdateContext = {
    ...(options.ctx ?? { actor: 'agent' as const, reclaim: true }),
    specChangeApprovalWrite: true,
  };
  return withSpecChangePublication(requestId, initial.collection, ctx, async () => {
    const { task, active, resolved } = await loadOpenRequest(requestId);
    if (resolved) {
      if (resolved.origin !== input.lane) {
        throw new SpecChangeError(`request ${requestId} was already published as a ${resolved.origin} revision, not ${input.lane}`);
      }
      if (resolved.content !== input.content) {
        throw new SpecChangeError(`request ${requestId} was already published as revision ${resolved.id} with different content`);
      }
      const rechecked = await revalidatePublishedRevision(task, resolved, requestId, options,
        () => completeRequestAfterPublish(requestId, resolved, ctx));
      return { requestId, revision: resolved, requestCompleted: true, rechecked };
    }
    let changed: string[];
    try {
      changed = assertAgentSpecRevisionAllowed(active.content, input.content, input.lane);
    } catch (error) {
      if (error instanceof SpecChangeAuthorizationError) throw error;
      throw error;
    }
    const authorityBasis = input.authorityBasis?.trim()
      || (input.lane === 'agent-delegated'
        ? `agent-delegated clause(s): ${changed.join(', ')}`
        : `${input.lane} update to clause(s): ${changed.join(', ')}`);
    const revision = await publishProjectSpecRevision({
      project: task.collection,
      parentRevisionId: active.id,
      content: input.content,
      origin: input.lane,
      authorityBasis,
      evidence: input.evidence,
      requestId,
      createdBy: input.createdBy ?? 'agent',
    });
    // Revalidate while this request is still open: if the process stops here,
    // the active revision's requestId still lets a retry recover; complete the
    // request only after every open task has its check and gate updated.
    const rechecked = await revalidatePublishedRevision(task, revision, requestId, options,
      () => completeRequestAfterPublish(requestId, revision, ctx));
    return { requestId, revision, requestCompleted: true, rechecked };
  });
}

/**
 * Publish a human-approved spec revision and complete the request. This is
 * the human-only publication lane: the approval record comes from the
 * dedicated human approval record store, never from an agent task status or
 * memory. Host surfaces must call this only from an authenticated human
 * channel (vuldin-726 wires the UI/API).
 */
export async function publishHumanSpecChange(
  requestId: string,
  input: HumanSpecChangeInput,
  options: SpecChangePublishOptions = {},
): Promise<SpecChangePublication> {
  if (!input.evidence?.trim()) throw new SpecChangeError('a human-approved revision needs evidence');
  if (!input.approvedBy?.trim() || !input.channel?.trim()) {
    throw new SpecChangeError('a human-approved revision needs an approver and a human channel');
  }
  const initial = await getTask(requestId);
  if (!initial) throw new SpecChangeError(`spec-change request ${requestId} not found`);
  const ctx: TaskUpdateContext = {
    ...(options.ctx ?? { actor: 'user' as const, reclaim: true }),
    specChangeApprovalWrite: true,
  };
  return withSpecChangePublication(requestId, initial.collection, ctx, async () => {
    const { task, active, resolved } = await loadOpenRequest(requestId);
    if (resolved) {
      if (resolved.origin !== 'human-approved') {
        throw new SpecChangeError(`request ${requestId} was already published as a ${resolved.origin} revision, not a human-approved revision`);
      }
      if (resolved.content !== input.content) {
        throw new SpecChangeError(`request ${requestId} was already published as revision ${resolved.id} with different content`);
      }
      options.onApproved?.({
        requestId,
        collection: task.collection,
        target: 'project',
        revisionId: resolved.id,
        ...(resolved.approvalId ? { approvalId: resolved.approvalId } : {}),
        sequence: resolved.sequence,
      });
      const rechecked = await revalidatePublishedRevision(task, resolved, requestId, options,
        () => completeRequestAfterPublish(requestId, resolved, ctx));
      return { requestId, revision: resolved, ...(resolved.approvalId ? { approvalId: resolved.approvalId } : {}), requestCompleted: true, rechecked };
    }
    const approval = await recordHumanSpecApproval({
      project: task.collection,
      content: input.content,
      parentRevisionId: active.id,
      requestId,
      evidence: input.evidence,
      approvedBy: input.approvedBy,
      channel: input.channel,
    });
    const revision = await publishProjectSpecRevision({
      project: task.collection,
      parentRevisionId: active.id,
      content: input.content,
      origin: 'human-approved',
      authorityBasis: input.authorityBasis?.trim()
        || `human approval ${approval.id} via ${approval.channel} by ${approval.approvedBy}`,
      evidence: approval.evidence,
      approvalId: approval.id,
      requestId,
      createdBy: input.createdBy ?? approval.approvedBy,
    });
    options.onApproved?.({
      requestId,
      collection: task.collection,
      target: 'project',
      revisionId: revision.id,
      approvalId: approval.id,
      sequence: revision.sequence,
    });
    const rechecked = await revalidatePublishedRevision(task, revision, requestId, options,
      () => completeRequestAfterPublish(requestId, revision, ctx));
    return { requestId, revision, approvalId: approval.id, requestCompleted: true, rechecked };
  });
}

export interface BaselineSpecApprovalInput {
  /** The exact baseline spec content the person reviewed and approved. */
  content: string;
  evidence: string;
  approvedBy: string;
  channel: string;
  /** Whether the approved baseline change is offered to existing project copies. */
  rollout?: BaselineRollout;
}

export interface BaselineSpecApprovalResult {
  batchId: string;
  approvalId: string;
  contentHash: string;
  rollout: BaselineRollout;
  requestCompleted: boolean;
  rechecked: RecheckedTask[];
}

/**
 * Record a person's approval of a frozen baseline spec-change batch. This is
 * the human-only baseline lane: it takes the exact approved content from the
 * human surface, verifies it is the pending proposal and covers every open
 * baseline item, records the approval and rollout choice, and completes the
 * batch. It never publishes a project spec revision; the approved change is
 * YAPA product code (baseline Markdown, generated copy, version/hash/rollout).
 */
export async function approveBaselineSpecChange(
  batchId: string,
  input: BaselineSpecApprovalInput,
  options: SpecChangePublishOptions = {},
): Promise<BaselineSpecApprovalResult> {
  if (!input.content?.trim()) throw new SpecChangeError('a baseline approval needs the exact approved spec content');
  if (!input.evidence?.trim()) throw new SpecChangeError('a human baseline approval needs evidence');
  if (!input.approvedBy?.trim() || !input.channel?.trim()) {
    throw new SpecChangeError('a human baseline approval needs an approver and a human channel');
  }
  const initial = await getTask(batchId);
  if (!initial) throw new SpecChangeError(`spec-change batch ${batchId} not found`);
  if (!isSpecChangeBatchTask(initial.metadata)) throw new SpecChangeError(`task ${batchId} is not a spec-change batch`);
  const ctx: TaskUpdateContext = {
    ...(options.ctx ?? { actor: 'user' as const, reclaim: true }),
    specChangeApprovalWrite: true,
  };
  return withSpecChangePublication(batchId, initial.collection, ctx, () =>
    approveBaselineSpecChangeAfterClaim(batchId, input, options, ctx));
}

async function approveBaselineSpecChangeAfterClaim(
  batchId: string,
  input: BaselineSpecApprovalInput,
  options: SpecChangePublishOptions,
  ctx: TaskUpdateContext,
): Promise<BaselineSpecApprovalResult> {
  if (!input.content?.trim()) throw new SpecChangeError('a baseline approval needs the exact approved spec content');
  if (!input.evidence?.trim()) throw new SpecChangeError('a human baseline approval needs evidence');
  if (!input.approvedBy?.trim() || !input.channel?.trim()) {
    throw new SpecChangeError('a human baseline approval needs an approver and a human channel');
  }
  const task = await getTask(batchId);
  if (!task) throw new SpecChangeError(`spec-change batch ${batchId} not found`);
  if (!isSpecChangeBatchTask(task.metadata)) throw new SpecChangeError(`task ${batchId} is not a spec-change batch`);
  const refusal = baselineTargetRefusal(task.collection);
  if (refusal) throw new SpecChangeError(refusal);
  const batch = task.metadata.spec_change_batch as SpecChangeBatch;
  if (batch.target !== 'baseline') throw new SpecChangeError(`spec-change batch ${batchId} does not target the baseline`);
  if (isTaskClosed(task.metadata) || task.metadata.resolution || task.metadata.closed_at) {
    throw new SpecChangeError(`spec-change batch ${batchId} is already closed`);
  }
  const request = task.metadata.spec_change_request as SpecChangeRequest;
  const contentHash = createHash('sha256').update(input.content).digest('hex');
  if (batch.state === 'published' && batch.baselineApprovalId) {
    // The approval was recorded but the post-publication checks did not
    // finish (for example, a plugin/process failure). Finish that same
    // approval instead of asking the person to approve a second time.
    const [approval] = await getDocumentsByIds(task.collection, [batch.baselineApprovalId]);
    if (!approval || approval.metadata?.type !== BASELINE_SPEC_APPROVAL_TYPE) {
      throw new SpecChangeError(`baseline approval ${batch.baselineApprovalId} for batch ${batchId} was not found`);
    }
    if (approval.metadata.content_hash !== contentHash) {
      throw new SpecChangeError('the approved content does not match the recorded baseline approval; do not record a second approval');
    }
    const approvalId = batch.baselineApprovalId;
    const rollout: BaselineRollout = batch.baselineRollout ?? 'not-offered';
    options.onApproved?.({
      requestId: batchId,
      collection: task.collection,
      target: 'baseline',
      approvalId,
      rollout,
    });
    const activeProject = await getActiveProjectSpec(task.collection);
    const rechecked = activeProject
      ? await recheckWaitingTasks(task.collection, batchId, activeProject, options)
      : [];
    const evidence = typeof task.metadata.evidence === 'string' && task.metadata.evidence.trim()
      ? task.metadata.evidence
      : `Baseline spec change approved by ${String(approval.metadata.approved_by ?? input.approvedBy)} via ${String(approval.metadata.channel ?? input.channel)} (approval ${approvalId}); rollout ${rollout}.`;
    await completeTask(batchId, undefined, ctx, {}, { evidence });
    return { batchId, approvalId, contentHash, rollout, requestCompleted: true, rechecked };
  }
  if (batch.state !== 'frozen' || !batch.proposal) {
    throw new SpecChangeError(`the batch is not frozen for a pending proposal; propose the revision again from the batch (${batchId})`);
  }
  if (batch.proposal.contentHash !== contentHash) {
    throw new SpecChangeError('the approved content does not match the pending proposal; propose the revision again from the batch');
  }
  if (batch.proposal.parentRevisionId !== baselineSpecRevisionId()) {
    throw new SpecChangeError(`the pending proposal targets baseline revision ${batch.proposal.parentRevisionId}, not ${baselineSpecRevisionId()}`);
  }
  const change = analyzeSpecRevision(DEFAULT_PROJECT_SPEC.content, input.content);
  const touched = new Set([
    ...change.addedClauseIds,
    ...change.changedClauseIds,
    ...change.removedClauseIds,
  ]);
  const listed = new Set(specChangeBatchClauses(batch));
  const outOfScope = [...touched].filter(id => !listed.has(id));
  if (outOfScope.length) {
    throw new SpecChangeError(`the approved content changes clause(s) ${outOfScope.join(', ')} that no change item in the batch lists`);
  }
  const openItems = batch.items.filter(isLiveSpecChangeItem);
  if (!openItems.length) throw new SpecChangeError('the batch has no open change items to approve');
  const unaddressed = openItems.filter(item => !item.clauses.some(id => touched.has(id)));
  if (unaddressed.length) {
    throw new SpecChangeError(`the approved content does not address open change item(s) ${unaddressed.map(item => item.id).join(', ')}`);
  }
  const rollout: BaselineRollout = input.rollout === 'offered' ? 'offered' : 'not-offered';
  const now = Math.floor(Date.now() / 1000);
  const approvalId = `baseline-spec-approval-${createHash('sha256')
    .update([batchId, batch.proposal.id, contentHash, input.approvedBy.trim(), input.channel.trim(), input.evidence.trim(), rollout].join('\u0000'))
    .digest('hex').slice(0, 12)}`;
  const [existing] = await getDocumentsByIds(task.collection, [approvalId]);
  if (existing) {
    if (existing.metadata?.type !== BASELINE_SPEC_APPROVAL_TYPE) {
      throw new SpecChangeError(`document ${approvalId} occupies the baseline approval id with another type`);
    }
  } else {
    await addDocument(task.collection, approvalId, input.content, {
      type: BASELINE_SPEC_APPROVAL_TYPE,
      target: 'baseline',
      batch_id: batchId,
      proposal_id: batch.proposal.id,
      parent_revision_id: baselineSpecRevisionId(),
      content_hash: contentHash,
      evidence: input.evidence.trim(),
      approved_by: input.approvedBy.trim(),
      channel: input.channel.trim(),
      rollout,
      approved_at: now,
    });
  }
  const evidence = `Baseline spec change approved by ${input.approvedBy.trim()} via ${input.channel.trim()} (approval ${approvalId}); rollout ${rollout}.`;
  const nextBatch: SpecChangeBatch = {
    ...batch,
    state: 'published',
    proposal: undefined,
    publishedAt: now,
    baselineApprovalId: approvalId,
    baselineRollout: rollout,
    baselineApprovedAt: now,
    items: batch.items.map(item => (isLiveSpecChangeItem(item)
      ? { ...item, disposition: 'published' as const }
      : item)),
  };
  const requestToFinalize = withoutPublicationMarker(request);
  await updateTask(batchId, {
    status: 'verifying',
    evidence,
    spec_change_batch: nextBatch,
    spec_change_request: {
      ...requestToFinalize,
      baselineApprovalId: approvalId,
      baselineRollout: rollout,
      baselineApprovedAt: now,
    },
  }, ctx);
  options.onApproved?.({
    requestId: batchId,
    collection: task.collection,
    target: 'baseline',
    approvalId,
    rollout,
  });
  const activeProject = await getActiveProjectSpec(task.collection);
  const rechecked = activeProject
    ? await recheckWaitingTasks(task.collection, batchId, activeProject, options)
    : [];
  await completeTask(batchId, undefined, ctx, {}, { evidence });
  return { batchId, approvalId, contentHash, rollout, requestCompleted: true, rechecked };
}

export interface HumanSpecEditInput {
  project: string;
  /** The revision the person's edit started from; the save is refused if it is no longer active. */
  expectedRevision: string;
  content: string;
  approvedBy: string;
  channel: string;
  /** Optional note from the person; the change summary is always recorded. */
  note?: string;
}

export class SpecEditStaleError extends SpecChangeError {
  override readonly code: string = 'spec_revision_stale';
  constructor(readonly activeRevisionId: string, expected: string) {
    super(`the active spec revision is now ${activeRevisionId}, not ${expected}: the spec changed after editing began`);
    this.name = 'SpecEditStaleError';
  }
}

/**
 * A person's direct edit of a project spec, saved from a human-only surface
 * (YAPA-SPECS-2). The save is the person's approval of that exact content: it
 * opens (or reuses) the spec-change request for the clauses the edit touches
 * against the revision the edit started from, then publishes it through the
 * human-approved lane, never overwriting the active revision.
 */
export async function publishHumanSpecEdit(
  input: HumanSpecEditInput,
  options: SpecChangePublishOptions = {},
): Promise<SpecChangePublication & { changes: SpecRevisionAnalysis }> {
  const project = input.project.trim();
  if (!project) throw new SpecChangeError('a spec edit needs a project/collection');
  if (!input.approvedBy?.trim() || !input.channel?.trim()) {
    throw new SpecChangeError('a spec edit needs a person and a human channel');
  }
  if (!input.content.trim()) throw new SpecChangeError('the edited spec is empty');
  const active = await getActiveProjectSpec(project);
  if (!active) throw new SpecChangeError(`project ${project} has no active project spec`);
  const expected = input.expectedRevision.trim();
  if (active.id !== expected) throw new SpecEditStaleError(active.id, expected);
  const changes = analyzeSpecRevision(active.content, input.content);
  const baselineIds = await baselineDerivedClauseIds(project);
  const issues = checkProjectRevisionContent(active.content, input.content, baselineIds);
  if (issues.length) throw new SpecChangeError(projectRevisionIssueMessage(issues[0]));
  const clauses = [...new Set([
    ...changes.changedClauseIds,
    ...changes.addedClauseIds,
    ...changes.removedClauseIds,
  ])].sort();
  if (!clauses.length && !changes.nonClauseChanged) {
    throw new SpecChangeError('the edited spec is the same as the active revision');
  }
  const list = (ids: string[]) => ids.join(', ') || 'none';
  const summary = [
    `Adds: ${list(changes.addedClauseIds)}.`,
    `Changes: ${list(changes.changedClauseIds)}.`,
    `Removes: ${list(changes.removedClauseIds)}.`,
    ...(changes.authorityChangedClauseIds.length ? [`Authority markers change on: ${list(changes.authorityChangedClauseIds)}.`] : []),
    ...(changes.nonClauseChanged ? ['Text outside clauses changes too.'] : []),
  ].join(' ');
  const requestClauses = clauses.length ? clauses : ['(text outside clauses)'];
  const requestId = await ensureSpecChangeTask(
    project,
    `Spec edited by ${input.approvedBy} in ${input.channel}`,
    active.id,
    requestClauses,
    `${input.approvedBy} edited ${project}'s spec directly and saved it. ${summary}`,
  );
  const note = input.note?.trim();
  const evidence = [
    `Target: ${project}'s own spec. Edited and saved by ${input.approvedBy} via ${input.channel}, starting from revision ${active.id}; the save is the person's approval of this exact content (YAPA-SPECS-2).`,
    summary,
    ...(note ? [`Note: ${note}`] : []),
  ].join(' ');
  const result = await publishHumanSpecChange(requestId, {
    content: input.content,
    evidence,
    approvedBy: input.approvedBy,
    channel: input.channel,
  }, options);
  return { ...result, changes };
}

/**
 * A withdrawn/rejected request leaves its waiting tasks proposed, not ready.
 * Point them at the fact that they still need a specs change/decision rather
 * than leaving a gate target on a cancelled task.
 */
async function regateClosedRequestTasks(
  project: string,
  requestId: string,
  mode: 'withdrawn' | 'rejected',
  reason: string,
  ctx: TaskUpdateContext,
): Promise<void> {
  const docs = (await getDocumentsByFilter(project, { type: 'task' }, 5000))
    .filter(doc => doc.id !== requestId
      && doc.metadata.archived !== true
      && !isTaskClosed(doc.metadata)
      && doc.metadata.status === 'proposed'
      && (doc.metadata.spec_gate?.target === requestId || metadataList(doc.metadata.depends_on).includes(requestId)));
  const request = await getTask(requestId).catch(() => null);
  const targetText = request
    ? specChangeTargetPlainText(project, recordedSpecChangeTarget(request.metadata.spec_change_request, project))
    : undefined;
  for (const doc of docs) {
    await updateTask(doc.id, {
      spec_gate: {
        kind: 'spec-change',
        reason: `spec-change request ${requestId} was ${mode}${targetText ? ` — target: ${targetText}` : ''}: ${reason}. A new request or a person's decision is needed.`,
        next_actor: mode === 'rejected' ? 'human' : 'agent',
      },
    }, ctx).catch(() => undefined);
  }
}

/** Withdraw a spec-change request (agent/author cancels it) without publishing a revision. */
export async function withdrawSpecChangeRequest(
  requestId: string,
  reason: string,
  ctx: TaskUpdateContext = {},
): Promise<void> {
  const task = await getTask(requestId);
  if (!task || !isSpecChangeRequestTask(task.metadata)) throw new SpecChangeError(`task ${requestId} is not a spec-change request`);
  if (task.metadata.spec_change_request.publishedRevisionId) {
    throw new SpecChangeError(`spec-change request ${requestId} already has a published revision and cannot be withdrawn`);
  }
  if (!reason.trim()) throw new SpecChangeError('withdrawing a spec-change request needs a reason');
  await closeBatchItems(task, 'withdrawn', reason.trim());
  await closeTask(requestId, { resolution: 'cancelled', reason: `withdrawn: ${reason.trim()}` }, ctx);
  await regateClosedRequestTasks(task.collection, requestId, 'withdrawn', reason.trim(), ctx);
}

/** Reject a spec-change request (a person/owner declines it) without publishing a revision. */
export async function rejectSpecChangeRequest(
  requestId: string,
  reason: string,
  ctx: TaskUpdateContext = {},
): Promise<void> {
  const task = await getTask(requestId);
  if (!task || !isSpecChangeRequestTask(task.metadata)) throw new SpecChangeError(`task ${requestId} is not a spec-change request`);
  if (task.metadata.spec_change_request.publishedRevisionId) {
    throw new SpecChangeError(`spec-change request ${requestId} already has a published revision and cannot be rejected`);
  }
  if (!reason.trim()) throw new SpecChangeError('rejecting a spec-change request needs a reason');
  await closeBatchItems(task, 'rejected', reason.trim());
  await closeTask(requestId, { resolution: 'cancelled', reason: `rejected: ${reason.trim()}` }, ctx);
  await regateClosedRequestTasks(task.collection, requestId, 'rejected', reason.trim(), ctx);
}

/** Close open change items with a disposition when the batch is withdrawn or rejected. */
async function closeBatchItems(
  task: { id: string; metadata: Record<string, any> },
  disposition: 'withdrawn' | 'rejected',
  reason: string,
): Promise<void> {
  if (!isSpecChangeBatchTask(task.metadata)) return;
  const batch = task.metadata.spec_change_batch as SpecChangeBatch;
  if (batch.state === 'published') return;
  await updateTask(task.id, {
    spec_change_batch: {
      ...batch,
      state: 'collecting',
      proposal: undefined,
      items: batch.items.map(item => ({
        ...item,
        ...(isLiveSpecChangeItem(item)
          ? { disposition, closedReason: reason }
          : {}),
      })) as SpecChangeItem[],
    },
  }, { actor: 'agent' });
}
