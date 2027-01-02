import { withCollectionRemote, withRecordRemote } from '../sync/remotes.js';
import { SPEC_ASSESSMENT_UPDATE_FIELDS, specContentDrifted, specContentHash } from './spec-content.js';
import { getConfig } from '../config.js';
import { captureNudge, isMemorySettled, recordForTask, validateLearned, type FollowUp, type LearnedItem, type Recorded } from './close.js';
import { getDocumentsByFilter, getDocumentsByIds, listCollections, addDocument, metadataDelta, patchDocument } from '../store/index.js';
import { fromChroma } from '../metadata-adapter.js';
import { withDocLock } from '../doc-lock.js';
import { assertWritable } from '../sync/syncable.js';
import { existsSync } from 'node:fs';

import type { TaskOptions, TaskStatus } from './create.js';
import { createSpecConflictDecision, createTaskWithMetadata, freshTaskId, localFreeTaskId, resolveTaskAdmission } from './create.js';
import { resolveWriteCollection } from '../sync/sentinel.js';
import { coordinatedLocally } from '../sync/coordination.js';
import { claimTask, releaseTaskClaim, TaskClaimedError, type ClaimOptions, type ClaimResult, type ReleaseResult } from './claim.js';
import { claimMetadataFromLease } from './claim-meta.js';
import { pushDocsNow } from '../sync/push.js';
import {
  isRecurring, leadDays, nextRecurrenceDue, occurrenceSlot, opensAt, RECURRENCE_KEYS, RecurrenceError, recurrenceChanges, recurrenceInterval,
  isRecurrencePattern, metaTime, opensAtOf, SERIES_PARAMS, seriesChanged, seriesZone, storedZone, todayDue, type RecurrencePattern, type RecurrenceUpdate,
} from './recurrence.js';
import { metadataList } from '../metadata-adapter.js';
import { readSessionWorktreeRecord } from '../worktrees/registry.js';
import { worktreeHasChangesSinceBase } from '../worktrees/git.js';
import {
  CLOSE_RESOLUTIONS, EXPERIMENT_OUTCOMES, TASK_RESOLUTIONS, TASK_TYPES, TaskDefinitionOfDoneError, TaskDefinitionOfReadyError,
  TaskExperimentError, TaskIntakeError, TaskResolutionError, TaskPausedError, TaskStageError, TaskReopenError,
  isExperimentTask, isTaskClosed, isTaskPaused, missingDefinitionOfReady, storedStatusForStage, taskStageFromInput, taskStageOf,
  missingExperimentDefinition, taskResolution, TASK_FLOW_KINDS, TASK_FLOW_PHASES, TASK_FLOW_ROLES, TaskFlowError,
  isProgramTask, TASK_DOR_FIELDS,
  TaskDependencyError, TaskParentClaimError,
  TaskMergeRequiredError,
  type ExperimentOutcome, type TaskResolution,
} from './status.js';
import type { TaskIntegrationState } from './integration-state.js';
import { restartVerificationMarker } from './restart-contract.js';
import { recordImpact } from '../impact/ledger.js';
import {
  assertTaskSpecAdmission, assertTaskSpecAdmissionForWork, evaluateTaskSpecAdmission, isSpecExemptTask,
  isSupervisorLedger, isTaskSpecCheck, TaskSpecAdmissionError, validateTaskSpecCheck, type TaskAdmissionGate,
} from '../specs/admission.js';
import { getActiveProjectSpec } from '../specs/store.js';
import { getSpecRevalidation, specRevalidationHoldMessage, SpecRevalidationHoldError } from '../specs/revalidation.js';
import { taskSpecSurfaceView } from '../specs/surface.js';
import { assertSpecChangeRequestCompletionAllowed, assertSpecChangeRequestMutable } from '../specs/change-guard.js';
import {
  ensureRequiredSteps, incompleteRequiredSteps, isLegacyChecklistTask, LEGACY_COMPLETION_EVIDENCE,
  reconcileCompletionSteps, TaskCompletionStepsError, waiveCodeCompletionSteps,
} from './completion-steps.js';

export interface TaskResult {
  id: string;
  title: string;
  metadata: Record<string, any>;
  collection: string;
}

/** Get a single task by ID. Searches all collections. */
export async function getTask(id: string): Promise<TaskResult | null> {
  const collections = await listCollections();

  for (const collection of collections) {
    try {
      const results = await getDocumentsByIds(collection.name, [id]);
      if (results.length > 0) {
        return {
          id: results[0].id,
          title: results[0].content,
          metadata: results[0].metadata,
          collection: collection.name,
        };
      }
    } catch {
      continue;
    }
  }

  return null;
}

/** How a status change was coordinated (see tasks/claim.ts). */
export interface TaskUpdateResult {
  /** The task's id after the update (a claim can push a task created offline, which may re-key it). */
  id: string;
  claim?: ClaimResult;
  release?: ReleaseResult;
  /** The status the task had just before this update was written (read under the lock). */
  previousStatus?: string;
  /** The task's metadata as this update wrote it. */
  metadata?: Record<string, any>;
  /** The collection the task is in. */
  collection?: string;
  /** Direct blocking tasks this claim also claimed (direct `depends_on` edges). */
  claimedDependencies?: string[];
  /** Direct blocking tasks the cascade could not claim. */
  dependencyClaimFailures?: DependencyClaimFailure[];
  /** Definition-of-done warning from a completion made without the full lane. */
  verificationWarning?: string;
  /** Dependency warning from a completion made with open dependencies in warn mode. */
  dependencyWarning?: string;
  /** WIP-cap warning from a claim made past a configured cap in warn mode. */
  wipWarning?: string;
  /** Parents this closure affected: completed, or why they stay open (tasks/parent.ts). */
  parentCompletions?: import('./parent.js').ParentCompletion[];
}

/** Who is acting, recorded on a closure for the audit trail. */
export type TaskActor = 'agent' | 'supervisor' | 'user' | 'script' | 'flow';

export interface DependencyClaimFailure {
  id: string;
  reason: 'busy' | 'read-only' | 'error';
  message: string;
}

/** Caller context for an update: who is acting, and claim options for a move to in_progress. */
export type TaskUpdateContext = ClaimOptions & {
  actor?: TaskActor;
  /** Claim the task's direct blocking tasks too (default true). Internal callers disable it while cascading. */
  claimDependencies?: boolean;
  /** Internal: the session supervisor is completing this task with evidence; count it as verified through the lane. */
  verifiedBySupervisor?: boolean;
  /** Internal: this write is the spec admission result itself; do not re-enter edit revalidation. */
  specAdmissionWrite?: boolean;
  /** Internal: this write is part of publishing/finalizing a spec-change approval. */
  specChangeApprovalWrite?: boolean;
  /** Internal: this close is a non-done closure from closeTask, not a completion. */
  specChangeNonDoneClose?: boolean;
  /**
   * Internal: apply this update only while the stored task is still at this
   * status. Queue claims accept intake from a read snapshot; this guard keeps
   * a stale snapshot from moving a task another session or a person already
   * moved (in_progress, closed) back to pending.
   */
  expectedStatus?: string;
};

/** The task moved on before an update that required it to stay at one status. */
export class TaskStatusMismatchError extends Error {
  readonly code = 'task_status_mismatch';
  constructor(readonly id: string, readonly expected: string, readonly actual: string) {
    super(`Task ${id} is ${actual}, not ${expected}; the update was not applied.`);
    this.name = 'TaskStatusMismatchError';
  }
}

const RELEASE_OUTCOME: Record<string, string> = { complete: 'done', blocked: 'blocked', pending: 'pending', proposed: 'pending' };

/** Closure metadata removed when a closed task is reopened. */
const CLOSURE_FIELDS = ['resolution', 'closed_at', 'closed_by_session', 'closed_by_actor', 'close_reason', 'duplicate_of', 'superseded_by', 'evidence', 'verifying_at', 'verified_at', 'verified_by_actor', 'verified_by_session', 'outcome'];

/**
 * Update task fields. Setting status `in_progress` on a task in a shared
 * collection claims it first (a lease on its id): refused when someone else
 * holds it (TaskClaimedError, nothing written). Claiming a pending task in a
 * spec-active project first tries to refresh a missing, stale or
 * non-conforming spec check and refuses the claim if the fresh admission
 * fails. Moving it out of
 * `in_progress` releases this session's claim.
 */
export type TaskUpdates = Omit<Partial<TaskOptions>, (typeof RECURRENCE_KEYS)[number]> & {
  title?: string; blockedReason?: string; waits_on?: string[]; memory_ids?: string[];
  /** Pause attribute of the current lifecycle stage; never a stage itself. */
  paused?: boolean;
  /** Who resumes this paused task next. */
  blockedNextActor?: 'agent' | 'human';
  /** Why work closed; recorded by the supervisor or an explicit close. */
  close_reason?: string;
  /** false stops the series (as recurrence_pattern "none"). */
  is_recurring?: boolean;
  recurrence_interval?: number;
  lead_days?: number;
  /** A pattern sets or changes recurrence (re-anchored at the due date); "none" stops it. */
  recurrence_pattern?: RecurrencePattern | 'none';
  /** Replaces the series template; `notes` changes only this occurrence. */
  series_notes?: string;
};

function admissionFailure(gate: TaskAdmissionGate | undefined, metadata: Record<string, any>): Error {
  if (gate?.kind === 'definition-of-ready') {
    const missing = missingDefinitionOfReady(metadata);
    return new TaskDefinitionOfReadyError(missing.length ? missing : [...TASK_DOR_FIELDS]);
  }
  if (gate) {
    return new TaskSpecAdmissionError(gate.kind, gate.reason);
  }
  return new TaskSpecAdmissionError('spec-check', 'spec admission is not satisfied');
}

function specReadGate(error: unknown): TaskAdmissionGate {
  const reason = error instanceof Error ? error.message : String(error);
  return {
    kind: 'spec-check',
    reason: `the project spec could not be read while admitting this task: ${reason}`,
    next_actor: 'agent',
  };
}

/** Return a task to intake with the gate, then refuse the caller with that typed gate. */
async function returnTaskToProposedWithGate(
  task: TaskResult,
  gate: TaskAdmissionGate,
  extra: TaskUpdates = {},
  expectedStatus?: string,
): Promise<never> {
  await updateTask(task.id, { ...extra, status: 'proposed', spec_gate: gate }, {
    actor: 'agent', claimDependencies: false, specAdmissionWrite: true,
    ...(expectedStatus !== undefined ? { expectedStatus } : {}),
  });
  throw admissionFailure(gate, task.metadata);
}

async function activeSpecForAdmission(
  task: TaskResult,
  expectedStatus?: string,
): Promise<Awaited<ReturnType<typeof getActiveProjectSpec>>> {
  try {
    return await getActiveProjectSpec(task.collection);
  } catch (e) {
    return returnTaskToProposedWithGate(task, specReadGate(e), {}, expectedStatus);
  }
}

/**
 * A pending task about to be claimed is checked against the active spec when
 * its recorded check is missing, stale or non-conforming. The fresh check is
 * written while the claim lease is held and before the final status write, so
 * the regular admission guard and queue selection see the same result.
 * Returns the refreshed task only when it is claimable.
 */

async function preparePendingTaskForClaim(
  task: TaskResult,
  updates: TaskUpdates,
  expectedStatus?: string,
): Promise<TaskResult> {
  const metadata = task.metadata;
  if (isSpecExemptTask(metadata)) return task;
  const active = await activeSpecForAdmission(task, expectedStatus);
  if (!active) return task;

  const merged: Record<string, any> = { ...metadata, ...updates };
  // The assessment describes a task's content; a claim that changes that
  // content in the same call must not reuse the check for the old text.
  // ...or that an earlier call changed since the check was recorded.
  const specChanged = updates.title !== undefined
    || SPEC_ASSESSMENT_UPDATE_FIELDS.some(key => updates[key] !== undefined)
    || specContentDrifted(task.title, metadata);
  const admission = evaluateTaskSpecAdmission(metadata.spec_check, active);
  const missing = missingDefinitionOfReady(merged);
  if (admission.ready && !missing.length && !metadata.spec_gate && !specChanged) return task;

  const surface = taskSpecSurfaceView(metadata, active);
  if (surface.gate?.next_actor === 'human' && !await humanGateSettled(task)) {
    let gate = surface.gate;
    let extra: TaskUpdates = {};
    if (gate.kind === 'human-decision' && !gate.target && isTaskSpecCheck(metadata.spec_check)
        && metadata.spec_check.outcome === 'conflict') {
      const target = await createSpecConflictDecision(
        task.collection, task.title, metadata.spec_check.revision, metadata.spec_check.clauses, metadata.spec_check.rationale,
      );
      gate = { ...gate, target };
      extra = { waits_on: [...new Set([...metadataList(metadata.waits_on), target])] };
    }
    return returnTaskToProposedWithGate(task, gate, extra, expectedStatus);
  }
  // A task already waiting on an open spec-change batch is gated on that
  // batch. Re-running the spec assessor here used to add a second change item
  // for the same need (and, when the assessment omitted generated edits, one
  // that View Diff could not render). The batch publication re-checks waiting
  // tasks; do not mint another item while it is still open.
  const openSpecChange = await openSpecChangeGate(task);
  if (openSpecChange) {
    throw admissionFailure(surface.gate?.kind === 'spec-change' ? surface.gate : openSpecChange, metadata);
  }

  const oldGate = metadata.spec_gate as TaskAdmissionGate | undefined;
  let dependsOn = metadataList(merged.depends_on);
  let waitsOn = metadataList(merged.waits_on);
  if (oldGate?.target) {
    dependsOn = dependsOn.filter(id => id !== oldGate.target);
    waitsOn = waitsOn.filter(id => id !== oldGate.target);
  }
  const options: TaskOptions = {
    status: 'pending',
    priority: merged.priority,
    task_type: merged.task_type,
    due_date: merged.due_date,
    tags: metadataList(merged.tags),
    notes: merged.notes,
    value: merged.value,
    acceptance: merged.acceptance,
    non_goals: merged.non_goals,
    size_hint: merged.size_hint,
    depends_on: dependsOn,
    waits_on: waitsOn,
    ...(admission.ready && !specChanged ? { spec_check: metadata.spec_check } : {}),
  };

  const admitted = await resolveTaskAdmission(updates.title ?? task.title, options, task.collection, 'pending', undefined, task.id);
  // A claim-time check or definition-of-ready failure must not demote an
  // already accepted task: it stays ready with its gate, and the admission
  // check below (or the definition-of-ready guard) still refuses the claim.
  // A human-decision gate is the exception: an accepted task waiting on a
  // person is normalized back to intake (proposed) with that gate.
  // Acceptance is not changed by the check.
  const preservePending = task.metadata.status === 'pending'
    && admitted.status !== 'pending'
    && admitted.spec_gate?.next_actor !== 'human';
  const patch: TaskUpdates = {
    status: admitted.status === 'pending' || preservePending ? 'pending' : admitted.status ?? 'pending',
    spec_gate: admitted.spec_gate,
    spec_check: admitted.spec_check,
    ...(admitted.depends_on ? { depends_on: admitted.depends_on } : {}),
    ...(admitted.waits_on ? { waits_on: admitted.waits_on } : {}),
  };
  await updateTask(task.id, patch, {
    actor: 'agent', claimDependencies: false, specAdmissionWrite: true,
    ...(expectedStatus !== undefined ? { expectedStatus } : {}),
  });
  await syncSpecChangeLink(task.id, oldGate, admitted.spec_gate);

  const fresh = await getTask(task.id);
  if (!fresh) throw new Error(`Task ${task.id} not found after writing its spec admission`);
  if (fresh.metadata.status !== 'pending'
    || (fresh.metadata.spec_gate as TaskAdmissionGate | undefined)?.kind === 'definition-of-ready') {
    throw admissionFailure(fresh.metadata.spec_gate as TaskAdmissionGate | undefined, fresh.metadata);
  }
  return fresh;
}

/**
 * Whether accepting a proposed task must assess it: under an active spec, when
 * its recorded check is missing, malformed or for an older revision, or when
 * this call changes the content the check described.
 */
async function needsAcceptanceAssessment(
  task: TaskResult,
  updates: TaskUpdates,
  expectedStatus?: string,
): Promise<boolean> {
  if (isSpecExemptTask(task.metadata)) return false;
  const active = await activeSpecForAdmission(task, expectedStatus);
  if (!active) return false;
  const specChanged = updates.title !== undefined
    || SPEC_ASSESSMENT_UPDATE_FIELDS.some(key => updates[key] !== undefined);
  if (specChanged) return true;
  const check = task.metadata.spec_check;
  if (check == null || !validateTaskSpecCheck(check, active).valid) return true;
  // Edited in an earlier call since the check was recorded: the check
  // describes the old text (vuldin-743).
  if (specContentDrifted(task.title, task.metadata)) return true;
  // The spec-change request the gate waited on was closed without a revision
  // (cancelled, duplicate, superseded): judge the task again.
  if (await specChangeRequestWithdrawn(task)) return true;
  // A person settled the decision a conflict gate waited on (CONFLICT-1: reject,
  // reshape or revise): the recorded check describes the task as it was, so
  // judge it again rather than refusing it forever.
  return humanGateSettled(task);
}

/** Whether an update changes a field the spec check describes (or a prior edit left the check behind). */
function assessmentContentChanged(task: TaskResult, updates: TaskUpdates): boolean {
  if (specContentDrifted(task.title, task.metadata)) return true;
  const merged: Record<string, any> = { ...task.metadata, ...updates };
  return specContentHash(updates.title ?? task.title, merged) !== specContentHash(task.title, task.metadata);
}

/**
 * Re-run the spec check for a task as an update would leave it and record the
 * resulting check and gate without changing the task's status. Edits and
 * reopens use this directly; transitions into pending/in_progress/verifying
 * use it when the target needs fresh admission. A person's open decision or an
 * open spec-change batch is respected: the task keeps its gate and is judged
 * again once that gate is settled or the revision is published.
 */
async function refreshTaskSpecAdmission(
  task: TaskResult,
  updates: TaskUpdates,
  options: { force?: boolean; nonAdmitting?: boolean; expectedStatus?: string } = {},
): Promise<{ task: TaskResult; checked: boolean }> {
  if (isSpecExemptTask(task.metadata) || updates.spec_check !== undefined) return { task, checked: false };
  const active = await getActiveProjectSpec(task.collection);
  if (!active) return { task, checked: false };
  const merged: Record<string, any> = { ...task.metadata, ...updates };
  const title = updates.title ?? task.title;
  const humanSettled = await humanGateSettled(task);
  const admission = evaluateTaskSpecAdmission(task.metadata.spec_check, active);
  const needsAssessment = options.force === true
    || assessmentContentChanged(task, updates)
    || !validateTaskSpecCheck(task.metadata.spec_check, active).valid
    || (options.nonAdmitting === true && !admission.ready)
    || await specChangeRequestWithdrawn(task)
    || humanSettled;
  if (!needsAssessment) return { task, checked: false };

  const surface = taskSpecSurfaceView(task.metadata, active);
  if (surface.gate?.next_actor === 'human' && !humanSettled) return { task, checked: false };
  if (await openSpecChangeGate(task)) return { task, checked: false };

  const oldGate = task.metadata.spec_gate as TaskAdmissionGate | undefined;
  let dependsOn = metadataList(merged.depends_on);
  let waitsOn = metadataList(merged.waits_on);
  if (oldGate?.target) {
    dependsOn = dependsOn.filter(id => id !== oldGate.target);
    waitsOn = waitsOn.filter(id => id !== oldGate.target);
  }
  const assessmentOptions: TaskOptions = {
    status: 'pending',
    priority: merged.priority,
    task_type: merged.task_type,
    due_date: merged.due_date,
    tags: metadataList(merged.tags),
    notes: merged.notes,
    value: merged.value,
    acceptance: merged.acceptance,
    non_goals: merged.non_goals,
    size_hint: merged.size_hint,
    depends_on: dependsOn,
    waits_on: waitsOn,
  };
  const admitted = await resolveTaskAdmission(title, assessmentOptions, task.collection, 'pending', undefined, task.id);
  await updateTask(task.id, {
    spec_gate: admitted.spec_gate,
    spec_check: admitted.spec_check,
    ...(admitted.depends_on ? { depends_on: admitted.depends_on } : {}),
    ...(admitted.waits_on ? { waits_on: admitted.waits_on } : {}),
  }, {
    actor: 'agent', claimDependencies: false, specAdmissionWrite: true,
    ...(options.expectedStatus !== undefined ? { expectedStatus: options.expectedStatus } : {}),
  });
  await syncSpecChangeLink(task.id, oldGate, admitted.spec_gate);
  const fresh = await getTask(task.id);
  if (!fresh) throw new Error(`Task ${task.id} not found after writing its spec admission`);
  return { task: fresh, checked: true };
}

/**
 * Whether the task's human-decision gate points at a decision a person has
 * since settled. A gate without a target, or whose decision is still open or
 * can't be found, is not settled.
 */
async function humanGateSettled(task: TaskResult): Promise<boolean> {
  let gate = task.metadata.spec_gate as TaskAdmissionGate | string | undefined;
  if (typeof gate === 'string') {
    try { gate = JSON.parse(gate) as TaskAdmissionGate; } catch { return false; }
  }
  if (!gate || gate.kind !== 'human-decision' || !gate.target) return false;
  return isMemorySettled(gate.target, task.collection).catch(() => false);
}

/** Is the task's spec-change gate waiting on a request that was closed without being done? */
async function specChangeRequestWithdrawn(task: TaskResult): Promise<boolean> {
  let gate = task.metadata.spec_gate as TaskAdmissionGate | string | undefined;
  if (typeof gate === 'string') {
    try { gate = JSON.parse(gate) as TaskAdmissionGate; } catch { return false; }
  }
  if (!gate || gate.kind !== 'spec-change' || !gate.target) return false;
  const request = await getTask(gate.target).catch(() => null);
  if (!request) return false;
  const resolution = request.metadata.resolution;
  return request.metadata.status === 'complete' && !!resolution && resolution !== 'done';
}

/** The task's spec-change gate when it is still waiting on an open spec-change batch or request. */
async function openSpecChangeGate(task: TaskResult): Promise<TaskAdmissionGate | undefined> {
  let gate = task.metadata.spec_gate as TaskAdmissionGate | string | undefined;
  if (typeof gate === 'string') {
    try { gate = JSON.parse(gate) as TaskAdmissionGate; } catch { return undefined; }
  }
  if (!gate || gate.kind !== 'spec-change' || !gate.target) return undefined;
  const request = await getTask(gate.target).catch(() => null);
  return request && !isTaskClosed(request.metadata) ? gate : undefined;
}

/** Keep both sides of the spec-change request dependency in sync after a claim-time refresh. */
async function syncSpecChangeLink(
  taskId: string,
  oldGate: TaskAdmissionGate | undefined,
  newGate: TaskAdmissionGate | undefined,
): Promise<void> {
  const oldRequest = oldGate?.kind === 'spec-change' ? oldGate.target : undefined;
  const newRequest = newGate?.kind === 'spec-change' ? newGate.target : undefined;
  const failures: string[] = [];
  if (oldRequest && oldRequest !== newRequest) {
    try {
      const { removeDependency } = await import('./dependencies.js');
      await removeDependency(taskId, oldRequest);
    } catch (e) {
      failures.push(`could not remove the dependency on ${oldRequest}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (newRequest) {
    try {
      const { addDependency } = await import('./dependencies.js');
      await addDependency(taskId, newRequest);
    } catch (e) {
      failures.push(`could not add the dependency on ${newRequest}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (failures.length) {
    throw new Error(`Spec-change dependency link update failed for ${taskId}: ${failures.join('; ')}`);
  }
}

/**
 * For completeTask: runs under the lock with the task as it is (`current`)
 * and as this update will write it; what it returns is written too, and
 * null writes nothing.
 */
interface UpdateHooks {
  beforeWrite?: (task: { current: Record<string, any>; content: string; metadata: Record<string, any> }) => Promise<Record<string, any> | null>;
}

export async function updateTask(
  id: string,
  updates: TaskUpdates,
  ctx: TaskUpdateContext = {},
  hooks: UpdateHooks = {},
): Promise<TaskUpdateResult> {
  // Several remotes: under the remote its collection syncs to (its username, claims and counters).
  const result = await withRecordRemote(id, () => updateTaskHere(id, updates, ctx, hooks));
  // New waits on a decision memory become a dependency on its decision task.
  // A spec-conflict/human-decision gate keeps its memory target (YAPA-FLOW-1).
  if (result.metadata?.waits_on && result.collection) {
    const { migrateDecisionWaitsForTask } = await import('./decisions.js');
    if (await migrateDecisionWaitsForTask(result.id, result.collection)) {
      const fresh = await getTask(result.id);
      if (fresh) result.metadata = fresh.metadata;
    }
  }
  return result;
}

async function updateTaskHere(
  id: string,
  updates: TaskUpdates,
  ctx: TaskUpdateContext = {},
  hooks: UpdateHooks = {},
): Promise<TaskUpdateResult> {
  let task = await getTask(id);
  if (!task) throw new Error(`Task ${id} not found`);
  if (ctx.expectedStatus !== undefined && task.metadata.status !== ctx.expectedStatus) {
    throw new TaskStatusMismatchError(id, ctx.expectedStatus, String(task.metadata.status ?? 'missing'));
  }
  assertWritable(id, task.metadata);
  if (!ctx.specChangeApprovalWrite) {
    await assertSpecChangeRequestMutable(task.collection, task.id, task.metadata, updates, ctx);
  }
  if (updates.status !== undefined) {
    const stage = taskStageFromInput(updates.status);
    if (!stage) throw new TaskStageError();
    updates = { ...updates, status: storedStatusForStage(stage) as TaskStatus };
  }
  if (updates.status !== undefined) {
    const target = String(updates.status);
    const current = String(task.metadata.status ?? '');
    // These target stages always try to take or renew a claim, even when the
    // task already sits at that stage (for example a lapsed-claim reclaim).
    const claiming = target === 'in_progress' || target === 'verifying';
    const admitting = target === 'pending' && target !== current && current !== 'in_progress' && current !== 'verifying';
    if (claiming || admitting) {
      // The publication's own finalization (status verifying) runs while the
      // hold is live; its internal approval context is the only bypass.
      const hold = ctx.specChangeApprovalWrite ? undefined : getSpecRevalidation(task.collection);
      if (hold) {
        throw new SpecRevalidationHoldError(hold, specRevalidationHoldMessage(
          hold, target === 'pending' ? 'task admission and task claims' : 'task claims',
        ));
      }
    }
  }
  if (updates.paused !== undefined && typeof updates.paused !== 'boolean') {
    throw new Error('paused must be a boolean');
  }
  if (updates.blockedNextActor !== undefined && updates.blockedNextActor !== 'agent' && updates.blockedNextActor !== 'human') {
    throw new Error('blockedNextActor must be agent or human');
  }
  if (task.metadata.status === 'complete') {
    if (updates.paused === true) throw new TaskReopenError('A closed task cannot be paused; reopen it to intake or ready first.');
    if (updates.status !== undefined && updates.status !== 'complete'
      && updates.status !== 'proposed' && updates.status !== 'pending') {
      throw new TaskReopenError();
    }
  }
  if (updates.task_type !== undefined && !TASK_TYPES.includes(updates.task_type)) {
    throw new TaskExperimentError(`task_type must be one of ${TASK_TYPES.join(', ')}`);
  }
  if (updates.flow_kind !== undefined && !TASK_FLOW_KINDS.includes(updates.flow_kind)) {
    throw new TaskFlowError(`flow_kind must be one of ${TASK_FLOW_KINDS.join(', ')}`);
  }
  if (updates.flow_role !== undefined && !TASK_FLOW_ROLES.includes(updates.flow_role)) {
    throw new TaskFlowError(`flow_role must be one of ${TASK_FLOW_ROLES.join(', ')}`);
  }
  if (updates.flow_phase !== undefined && !TASK_FLOW_PHASES.includes(updates.flow_phase)) {
    throw new TaskFlowError(`flow_phase must be one of ${TASK_FLOW_PHASES.join(', ')}`);
  }
  if (updates.outcome !== undefined && !EXPERIMENT_OUTCOMES.includes(updates.outcome)) {
    throw new TaskExperimentError(`outcome must be one of ${EXPERIMENT_OUTCOMES.join(', ')}`);
  }
  if (updates.integration !== undefined) {
    const state = updates.integration as TaskIntegrationState | undefined;
    if (!state || typeof state !== 'object' || !['required', 'merged', 'needs-human', 'blocked'].includes(String(state.status))) {
      throw new Error('integration state must have a valid status');
    }
    if (state.status === 'merged' && (!state.mergeCommit?.trim() || !state.branch?.trim())) {
      throw new Error('a merged integration needs its branch and mergeCommit evidence');
    }
  }
  if (updates.spec_check !== undefined && !isSpecExemptTask(task.metadata)) {
    const active = await getActiveProjectSpec(task.collection);
    if (active) {
      const valid = validateTaskSpecCheck(updates.spec_check, active);
      if (!valid.valid) {
        throw new TaskSpecAdmissionError('spec-check', `supplied spec check is not valid for the active revision: ${valid.reason}`);
      }
    }
  }
  const prevStatus = task.metadata.status;
  const currentPaused = isTaskPaused(task.metadata);
  const legacyBlocked = task.metadata.status === 'blocked';
  let resultingPaused = updates.paused !== undefined ? updates.paused === true : currentPaused;
  if (legacyBlocked && updates.paused === undefined && updates.status !== undefined) resultingPaused = false;
  if (updates.status === 'complete') resultingPaused = false;
  if (legacyBlocked && updates.paused === false && updates.status === undefined) {
    // Clearing the legacy blocked status resumes the inferred lifecycle stage.
    updates = { ...updates, status: storedStatusForStage(taskStageOf(task.metadata)) as TaskStatus };
  }
  // A paused task stays at its stage; it cannot move to another stage (or
  // start) until the pause is explicitly cleared.
  if (resultingPaused && updates.status !== undefined && updates.status !== task.metadata.status && updates.status !== 'complete') {
    throw new TaskPausedError();
  }
  const result: TaskUpdateResult = { id, collection: task.collection };
  // A parent task is a tracker, never a work item: it is selected as a
  // session's scope and its children are claimed instead (YAPA-FLOW-1).
  if ((updates.status === 'in_progress' || updates.status === 'verifying') && isProgramTask(task.metadata)) {
    throw new TaskParentClaimError(task.id);
  }
  // is_recurring false stops the series, as recurrence_pattern "none" does; true sets the task's own pattern again.
  if (updates.is_recurring === false && updates.recurrence_pattern === undefined) updates = { ...updates, recurrence_pattern: 'none' };
  if (updates.is_recurring === true && updates.recurrence_pattern === undefined && !isRecurring(task.metadata)) {
    if (!isRecurrencePattern(task.metadata.recurrence_pattern)) throw new RecurrenceError(`${task.id} has no recurrence_pattern to repeat on: pass one`);
    updates = { ...updates, recurrence_pattern: task.metadata.recurrence_pattern };
  }

  // Set when this call re-assessed the task: the fresh check describes the
  // content this call writes, so its fingerprint is taken after the write's merge.
  let checkedThisCall = false;

  // Intake gate: proposed work neither starts nor completes as done until it
  // is accepted into ready with its definition of ready and spec admission.
  // No actor is exempt (YAPA-FLOW-1: every path that starts or completes a
  // task applies the same rules); the supervisor accepts a task first.
  if (task.metadata.status === 'proposed') {
    if (updates.status === 'verifying' || updates.status === 'in_progress') {
      throw new TaskIntakeError();
    }
    if (updates.status === 'pending') {
      const missing = missingDefinitionOfReady({ ...task.metadata, ...updates });
      if (missing.length) throw new TaskDefinitionOfReadyError(missing);
      // Accepting a proposed task whose check is missing or stale (made while
      // the assessment was unavailable, or before the spec changed), or whose
      // content this call changes, runs the same spec check the claim path
      // runs, instead of leaving the task stuck. A current, valid check stands
      // as recorded (a non-conforming one refuses with its own gate), and a
      // check supplied with this call is validated as before.
      if (updates.spec_check === undefined && await needsAcceptanceAssessment(task, updates, ctx.expectedStatus)) {
        task = await preparePendingTaskForClaim(task, updates, ctx.expectedStatus);
        checkedThisCall = true;
      } else {
        await assertTaskSpecAdmission(task.collection, { ...task.metadata, ...updates });
      }
    }
  }

  if (updates.status === 'in_progress' || updates.status === 'verifying') {
    // Refused before the claim is taken, so there is nothing to give back (checked again under the lock).
    recurrenceChanges(task.id, task.metadata, updates as RecurrenceUpdate);
    const claim = await claimTask(task.id, task.collection, task.metadata, { ...ctx, wipStage: updates.status });
    if (claim.kind === 'refused') throw new TaskClaimedError(claim);
    result.claim = claim;
    if (claim.kind === 'granted' && claim.wipWarning) result.wipWarning = claim.wipWarning;
    if (claim.id !== task.id) {
      // Pushed and re-keyed on the way: continue with the task's new id.
      task = await getTask(claim.id);
      if (!task) throw new Error(`Task ${claim.id} not found after re-key`);
      result.id = task.id;
    }
  }

  if (task.metadata.status === 'pending' && (updates.status === 'in_progress' || updates.status === 'verifying')) {
    // The claim lease is held while the (up to model-latency) assessment runs,
    // so another session cannot start the task and then have this preflight
    // write over its in_progress state.
    try {
      const before = task.metadata.spec_check;
      task = await preparePendingTaskForClaim(task, updates, ctx.expectedStatus);
      if (task.metadata.spec_check !== before) checkedThisCall = true;
      await assertTaskSpecAdmissionForWork(task.collection, { ...task.metadata, ...updates });
    } catch (e) {
      if (result.claim?.kind === 'granted' && !result.claim.renewed) {
        await releaseTaskClaim(task.id, task.collection, 'pending', ctx.session).catch(() => undefined);
      }
      throw e;
    }
  }

  // Task edits and reopens revalidate against the active spec immediately;
  // transitions from states that did not run the acceptance/claim preflight
  // refresh their admission before the target-state guard validates it.
  const sourceStatus = prevStatus;
  const targetStatus = updates.status ?? sourceStatus;
  const reopening = sourceStatus === 'complete' && updates.status !== undefined && updates.status !== 'complete';
  const closedEdit = sourceStatus === 'complete' && (updates.status === undefined || updates.status === 'complete');
  const handledByPreflight = (sourceStatus === 'proposed' && targetStatus === 'pending')
    || (sourceStatus === 'pending' && (targetStatus === 'in_progress' || targetStatus === 'verifying'));
  const enteringAdmissionTarget = sourceStatus !== targetStatus
    && (targetStatus === 'pending' || targetStatus === 'in_progress' || targetStatus === 'verifying');
  if (!ctx.specAdmissionWrite && !closedEdit && updates.spec_check === undefined && !handledByPreflight
      && (reopening || assessmentContentChanged(task, updates) || enteringAdmissionTarget)) {
    try {
      const refreshed = await refreshTaskSpecAdmission(task, updates, {
        force: reopening,
        nonAdmitting: (targetStatus === 'in_progress' || targetStatus === 'verifying')
          && sourceStatus !== 'pending' && sourceStatus !== 'proposed',
        ...(ctx.expectedStatus !== undefined ? { expectedStatus: task.metadata.status } : {}),
      });
      if (refreshed.checked) checkedThisCall = true;
      task = refreshed.task;
    } catch (e) {
      if (result.claim?.kind === 'granted' && !result.claim.renewed) {
        await releaseTaskClaim(task.id, task.collection, 'pending', ctx.session).catch(() => undefined);
      }
      throw e;
    }
  }

  // A guarded preflight may have written the state this call now works from
  // (proposed intake accepted into pending). Guard the final write against
  // that established status, not the pre-preflight one; an actor changing it
  // since then still trips the guard.
  const expectedAtWrite = ctx.expectedStatus === undefined ? undefined : task.metadata.status;

  // Structural fields that should trigger re-sync (not salience/accessed_at)
  const structuralKeys = ['status', 'priority', 'title', 'notes', 'value', 'acceptance', 'non_goals', 'size_hint', 'task_type', 'program', 'flow_kind', 'flow_key', 'flow_role', 'flow_phase', 'flow_brief', 'hypothesis', 'discard_criteria', 'tags', 'due_date', 'reviewed_at', 'verified_commit', 'customer', 'project', 'depends_on', 'blocks', ...SERIES_PARAMS, 'completed_at', 'duration_minutes', 'claim_scope', 'blockedReason', 'blockedNextActor', 'paused', 'waits_on', 'memory_ids', 'started_at', 'blocked_at', 'evidence', 'verifying_at', 'verified_at', 'verified_by_actor', 'verified_by_session', 'spec_check', 'spec_gate', 'spec_change_request', 'spec_change_batch', 'integration', 'required_steps', 'review_of', 'review_task_id', ...CLOSURE_FIELDS];
  const hasStructuralChange = getConfig().SYNC_ENABLED && Object.keys(updates).some(k => structuralKeys.includes(k));

  // The write itself, under the task's lock and over the task as it is now:
  // another session's change since the read above is kept, not reverted.
  const t = task;
  const fields: Record<string, any> = { ...updates };
  for (const k of RECURRENCE_KEYS) delete fields[k];
  const prev = await withDocLock(t.collection, t.id, async () => {
    const cur = (await getDocumentsByIds(t.collection, [t.id]))[0];
    if (!cur) throw new Error(`Task ${t.id} not found`);
    if (expectedAtWrite !== undefined && cur.metadata.status !== expectedAtWrite) {
      throw new TaskStatusMismatchError(t.id, expectedAtWrite, String(cur.metadata.status ?? 'missing'));
    }
    // Re-check on the task as it is now: a concurrent approval may have
    // claimed the request after this update first read it.
    if (!ctx.specChangeApprovalWrite) {
      await assertSpecChangeRequestMutable(t.collection, t.id, cur.metadata, updates, ctx);
    }
    const writeAt = Math.floor(Date.now() / 1000);
    // Again on the task as it is now: a series change refused before the lock is refused here too.
    await checkSeriesUpdate({ id: t.id, collection: t.collection, metadata: cur.metadata }, updates);
    const updatedMetadata: Record<string, any> = {
      ...cur.metadata,
      ...fields,
      ...recurrenceChanges(t.id, cur.metadata, updates as RecurrenceUpdate),
      updated_at: writeAt,
    };
    // A check written now describes the content written with it (vuldin-743).
    if (fields.spec_check !== undefined || checkedThisCall) {
      if (updatedMetadata.spec_check) updatedMetadata.spec_checked_content = specContentHash(updates.title ?? cur.content, updatedMetadata);
      else updatedMetadata.spec_checked_content = '';
    }
    // First completion wins, judged on the task as it is now (two sessions
    // completing it at once keep the earlier close time).
    if (updates.completed_at != null && cur.metadata.completed_at != null) updatedMetadata.completed_at = cur.metadata.completed_at;
    if (hasStructuralChange) updatedMetadata.is_synced = false;
    // Pause is an attribute of the lifecycle stage, never a status of its own.
    // It keeps its reason and timestamp; clearing it resumes at the same stage.
    const pausedBefore = isTaskPaused(cur.metadata);
    let pausedNow = updates.paused !== undefined ? updates.paused === true : pausedBefore;
    if (cur.metadata.status === 'blocked' && updates.status !== undefined && updates.paused === undefined) pausedNow = false;
    if (updates.status === 'complete') pausedNow = false;
    if (pausedNow) {
      updatedMetadata.paused = true;
      if (!updatedMetadata.blocked_at) updatedMetadata.blocked_at = writeAt;
      if (updates.blockedNextActor !== undefined) updatedMetadata.blockedNextActor = updates.blockedNextActor;
      else if (!updatedMetadata.blockedNextActor) updatedMetadata.blockedNextActor = 'human';
    } else {
      delete updatedMetadata.paused;
      updatedMetadata.blockedReason = '';
      delete updatedMetadata.blockedNextActor;
    }
    // Leaving the terminal status reopens the task: its closure no longer applies.
    if (updates.status !== undefined && updates.status !== 'complete' && cur.metadata.status === 'complete') {
      for (const k of CLOSURE_FIELDS) delete updatedMetadata[k];
    }
    // The task document carries the claim so the local store has the holder
    // after a normal pull; `claim_unshared` remains the retry marker.
    if (result.claim?.kind === 'granted') {
      updatedMetadata.claim = claimMetadataFromLease(result.claim.lease);
      updatedMetadata.claim_unshared = '';
    } else if (result.claim?.kind === 'unshared') {
      updatedMetadata.claim_unshared = result.claim.session;
      delete updatedMetadata.claim;
    } else if (updates.status !== undefined) {
      // Any status change that did not grant a shared claim ends the carried
      // claim detail, even when the change came from another session.
      delete updatedMetadata.claim;
      if (updatedMetadata.claim_unshared) updatedMetadata.claim_unshared = '';
    }

    if (hooks.beforeWrite) {
      const extra = await hooks.beforeWrite({ current: cur.metadata, content: updates.title ?? cur.content, metadata: updatedMetadata });
      if (extra === null) {
        return {
          status: cur.metadata.status as string | undefined,
          metadata: cur.metadata,
          firstStart: false, enteredBlocked: false, leftBlocked: false, blockedSeconds: undefined as number | undefined,
          verificationWarning: undefined as string | undefined,
          dependencyWarning: undefined as string | undefined,
        };
      }
      Object.assign(updatedMetadata, extra);
    }

    // Stage-entry timestamps for the flow report. Creation/status edits alone
    // never complete a task; these fields let the report age current WIP and
    // measure cycle/blocked time without task content in the ledger.
    const transitionFrom = cur.metadata.status as string | undefined;
    const transitionTo = updatedMetadata.status as string | undefined;
    if (transitionFrom === 'proposed') {
      if (transitionTo === 'verifying' || transitionTo === 'in_progress') {
        throw new TaskIntakeError();
      }
      if (transitionTo === 'pending') {
        const missing = missingDefinitionOfReady(updatedMetadata);
        if (missing.length) throw new TaskDefinitionOfReadyError(missing);
        await assertTaskSpecAdmission(t.collection, updatedMetadata);
      } else if (transitionTo === 'complete' && String(updatedMetadata.resolution ?? 'done') === 'done') {
        throw new TaskIntakeError('A proposed task cannot be completed as done. Accept it into ready with value, acceptance and size_hint first, or refuse it by closing it as cancelled with a reason.');
      }
    }
    if (transitionFrom === 'pending' && (transitionTo === 'in_progress' || transitionTo === 'verifying')) {
      await assertTaskSpecAdmissionForWork(t.collection, updatedMetadata);
    }
    if (transitionTo === 'pending' && transitionFrom !== transitionTo && transitionFrom !== 'proposed') {
      const missing = missingDefinitionOfReady(updatedMetadata);
      if (missing.length) throw new TaskDefinitionOfReadyError(missing);
      await assertTaskSpecAdmission(t.collection, updatedMetadata);
    }
    if ((transitionTo === 'in_progress' || transitionTo === 'verifying')
        && transitionFrom !== transitionTo && transitionFrom !== 'pending' && transitionFrom !== 'proposed') {
      const missing = missingDefinitionOfReady(updatedMetadata);
      if (missing.length) throw new TaskDefinitionOfReadyError(missing);
      await assertTaskSpecAdmissionForWork(t.collection, updatedMetadata);
    }
    const firstStart = transitionTo === 'in_progress' && transitionFrom !== 'in_progress' && updatedMetadata.started_at == null;
    if (firstStart) updatedMetadata.started_at = writeAt;
    const enteredVerifying = transitionTo === 'verifying' && transitionFrom !== 'verifying';
    if (enteredVerifying) updatedMetadata.verifying_at = writeAt;
    const enteredBlocked = !pausedBefore && isTaskPaused(updatedMetadata);
    if (enteredBlocked) updatedMetadata.blocked_at = writeAt;
    const leftBlocked = pausedBefore && !isTaskPaused(updatedMetadata);
    const blockedAt = Number(updatedMetadata.blocked_at);
    const blockedSeconds = leftBlocked && Number.isFinite(blockedAt) && blockedAt > 0 && writeAt >= blockedAt
      ? writeAt - blockedAt
      : undefined;
    // The duration is returned for the event; the metadata only needs a
    // timestamp while the task is actually blocked (0 because a store update
    // merges keys).
    if (leftBlocked) updatedMetadata.blocked_at = 0;

    // Definition of done: the verifying lane and acceptance evidence. Strict by
    // default; YAPA_TASK_VERIFICATION_STRICT=false turns the refusal into a
    // warning. Non-done closures are not completions and skip this gate.
    const doneClose = transitionTo === 'complete' && transitionFrom !== 'complete'
      && String(updatedMetadata.resolution ?? 'done') === 'done';
    const nonDoneClose = transitionTo === 'complete' && String(updatedMetadata.resolution ?? 'done') !== 'done';
    if (nonDoneClose) {
      for (const k of ['evidence', 'verifying_at', 'verified_at', 'verified_by_actor', 'verified_by_session', 'outcome']) {
        delete updatedMetadata[k];
      }
    }
    let noTrackedFilesChanged = false;
    let legacyCompletion = false;
    const supervisorLedger = isSupervisorLedger(updatedMetadata);
    const supervisorLedgerCompletion = supervisorLedger && ctx.verifiedBySupervisor === true;
    if (doneClose) {
      await assertSpecChangeRequestCompletionAllowed(t.collection, updatedMetadata);
      const integration = updatedMetadata.integration as TaskIntegrationState | undefined;
      if (integration && integration.status !== 'merged') {
        throw new TaskMergeRequiredError(t.id, integration);
      }
      // Tasks already verifying before the completion checklist existed may
      // close from their recorded acceptance or merge evidence instead of
      // replaying the lifecycle. Requiring evidence and the verifying lane
      // keeps this to already-verified legacy work.
      const recordedEvidence = typeof updatedMetadata.evidence === 'string' ? updatedMetadata.evidence.trim() : '';
      legacyCompletion = transitionFrom === 'verifying'
        && isLegacyChecklistTask(cur.metadata)
        && recordedEvidence.length > 0;
      // Non-delivery task kinds (decisions, flow parents, reviews, restart
      // verification, spec-change requests and supervisor ledgers) have no
      // code to integrate; they keep their dedicated completion gates. A
      // ledger entry must be completed by the supervisor, not merely carry
      // ledger metadata.
      const nonDelivery = isSpecExemptTask(updatedMetadata)
        && (!supervisorLedger || supervisorLedgerCompletion);
      if (!integration && !nonDelivery) {
        const state = await sessionWorktreeState(ctx, cur.metadata.started_at);
        if (state === 'dirty') {
          throw new TaskMergeRequiredError(t.id, {
            status: 'required',
            reason: 'the session worktree has uncommitted or unintegrated changes',
          });
        }
        noTrackedFilesChanged = state === 'clean';
      }
    } else if (transitionTo === 'verifying' && transitionFrom !== 'verifying'
        && !updatedMetadata.integration && !updatedMetadata.review_of) {
      noTrackedFilesChanged = (await sessionWorktreeState(ctx, cur.metadata.started_at)) === 'clean';
    }
    const experiment = isExperimentTask(updatedMetadata);
    if (experiment && transitionTo !== 'proposed' && !nonDoneClose) {
      const missing = missingExperimentDefinition(updatedMetadata);
      if (missing.length) {
        throw new TaskExperimentError(`An experiment needs ${missing.join(' and ')} before it can be ready or worked.`);
      }
    }
    if (doneClose && experiment) {
      const outcome = updatedMetadata.outcome;
      if (typeof outcome !== 'string' || !EXPERIMENT_OUTCOMES.includes(outcome as ExperimentOutcome)) {
        throw new TaskExperimentError('An experiment must record its outcome (adopt, reject or learned) before completion.');
      }
    }
    let verificationWarning: string | undefined;
    let dependencyWarning: string | undefined;
    if (doneClose) {
      const evidence = typeof updatedMetadata.evidence === 'string' ? updatedMetadata.evidence.trim() : '';
      // A parent is never claimed, so it has no verification lane of its
      // own: its children's verified evidence is its verification.
      const fromVerifying = transitionFrom === 'verifying'
        || isProgramTask(updatedMetadata)
        || ctx.verifiedBySupervisor === true;
      if (ctx.verifiedBySupervisor === true && transitionFrom !== 'verifying' && !isProgramTask(updatedMetadata)) {
        updatedMetadata.verifying_at = writeAt;
      }
      if (getConfig().TASK_VERIFICATION_STRICT && (!fromVerifying || !evidence)) {
        const missing = [
          !fromVerifying ? 'the verification lane (status verifying)' : '',
          !evidence ? 'acceptance evidence' : '',
        ].filter(Boolean).join(' and ');
        throw new TaskDefinitionOfDoneError(`The definition of done is missing ${missing}. Move the task through verifying with acceptance evidence, then complete; or set YAPA_TASK_VERIFICATION_STRICT=false to warn instead of refusing.`);
      }
      if (!fromVerifying || !evidence) {
        const missing = [
          !fromVerifying ? 'a verification pass (status verifying)' : '',
          !evidence ? 'acceptance evidence' : '',
        ].filter(Boolean).join(' or ');
        verificationWarning = `Definition of done warning: completed without ${missing}. Record acceptance evidence and move the work through verifying before completing it.`;
      }
      if (evidence) {
        updatedMetadata.verified_at = writeAt;
        updatedMetadata.verified_by_actor = String(ctx.actor ?? 'unknown');
        if (ctx.session) updatedMetadata.verified_by_session = ctx.session;
      }
    }
    if (!nonDoneClose && (
      Array.isArray(updatedMetadata.required_steps)
      || transitionTo === 'in_progress'
      || transitionTo === 'verifying'
      || doneClose
    )) {
      let steps = supervisorLedgerCompletion
        ? []
        : Array.isArray(updatedMetadata.required_steps)
          ? reconcileCompletionSteps(updatedMetadata.required_steps, updatedMetadata)
          : await ensureRequiredSteps(t.collection, doneClose ? { ...updatedMetadata, status: transitionFrom } : updatedMetadata);
      if (legacyCompletion) steps = waiveCodeCompletionSteps(steps, LEGACY_COMPLETION_EVIDENCE);
      else if (noTrackedFilesChanged) steps = waiveCodeCompletionSteps(steps);
      if (supervisorLedgerCompletion) updatedMetadata.required_steps = [];
      else if (steps.length) updatedMetadata.required_steps = steps;
      if (doneClose && getConfig().TASK_VERIFICATION_STRICT) {
        const missing = incompleteRequiredSteps(steps);
        if (missing.length) throw new TaskCompletionStepsError(t.id, missing);
      }
    }
    if (doneClose) {
      const openDeps: string[] = [];
      for (const depId of metadataList(updatedMetadata.depends_on)) {
        if (!depId || depId === t.id) continue;
        const dep = await getTask(depId).catch(() => null);
        if (dep && !isTaskClosed(dep.metadata)) openDeps.push(depId);
      }
      if (openDeps.length) {
        const message = `${isProgramTask(updatedMetadata) ? 'Program parent' : 'Task'} ${t.id} has open dependencies: ${openDeps.join(', ')}.`;
        if (isProgramTask(updatedMetadata) || getConfig().TASK_DEPENDENCY_STRICT) {
          throw new TaskDependencyError(`${message} Complete the required dependency task(s) first.`);
        }
        dependencyWarning = `Dependency warning: completed with open dependenc${openDeps.length === 1 ? 'y' : 'ies'} ${openDeps.join(', ')}.`;
      }
    }

    // The title is the document content (what search embeds): rewrite the doc
    // so the embedding follows, instead of only the metadata copy.
    if (updates.title !== undefined && updates.title !== cur.content) {
      await addDocument(t.collection, t.id, updates.title, updatedMetadata);
    } else {
      // As a patch over the task as it is now: a field written meanwhile
      // without this lock (a boost, a push marker) is kept too.
      await patchDocument(t.collection, t.id, metadataDelta(cur.metadata, updatedMetadata));
    }
    return {
      status: cur.metadata.status as string | undefined,
      metadata: updatedMetadata,
      firstStart, enteredBlocked, leftBlocked, blockedSeconds,
      verificationWarning,
      dependencyWarning,
    };
  }).catch(async e => {
    // The task changed meanwhile and the update no longer applies: give back a claim just taken for it.
    if (result.claim?.kind === 'granted' && !result.claim.renewed) await releaseTaskClaim(t.id, t.collection, 'pending', ctx.session).catch(() => undefined);
    throw e;
  });
  result.previousStatus = prev.status;
  result.metadata = prev.metadata;
  if (prev.verificationWarning) result.verificationWarning = prev.verificationWarning;
  if (prev.dependencyWarning) result.dependencyWarning = prev.dependencyWarning;

  // Impact counters ride on the one write path: a status transition is
  // recorded once, after the write succeeded, and never blocks it.
  const beforeStatus = prev.status;
  const afterStatus = prev.metadata?.status;
  const eventSource = String(ctx.actor ?? 'unknown');
  const programEvent = isProgramTask(prev.metadata) ? { program: true } : {};
  if (beforeStatus === 'proposed' && afterStatus === 'pending') {
    const acceptedAt = Number(prev.metadata?.updated_at);
    const createdAt = Number(prev.metadata?.created_at);
    recordImpact({
      kind: 'task.accepted',
      collection: task.collection,
      source: eventSource,
      ...programEvent,
      ...(Number.isFinite(acceptedAt) && Number.isFinite(createdAt) && acceptedAt >= createdAt ? { age_seconds: acceptedAt - createdAt } : {}),
    });
  }
  if (beforeStatus === 'proposed' && afterStatus === 'complete' && String(prev.metadata?.resolution ?? 'done') === 'cancelled') {
    const refusedAt = Number(prev.metadata?.closed_at ?? prev.metadata?.updated_at);
    const createdAt = Number(prev.metadata?.created_at);
    recordImpact({
      kind: 'task.refused',
      collection: task.collection,
      source: eventSource,
      ...programEvent,
      ...(Number.isFinite(refusedAt) && Number.isFinite(createdAt) && refusedAt >= createdAt ? { age_seconds: refusedAt - createdAt } : {}),
    });
  }
  if (prev.firstStart) {
    const startedAt = Number(prev.metadata?.started_at);
    const createdAt = Number(prev.metadata?.created_at);
    const waitSeconds = Number.isFinite(startedAt) && Number.isFinite(createdAt) && startedAt >= createdAt
      ? startedAt - createdAt
      : undefined;
    recordImpact({
      kind: 'task.started',
      collection: task.collection,
      source: eventSource,
      ...programEvent,
      ...(waitSeconds !== undefined ? { wait_seconds: waitSeconds } : {}),
    });
  }
  if (prev.enteredBlocked) {
    recordImpact({
      kind: 'task.blocked',
      collection: task.collection,
      from: String(beforeStatus ?? 'unknown'),
      source: eventSource,
      ...programEvent,
    });
  }
  if (prev.leftBlocked) {
    recordImpact({
      kind: 'task.unblocked',
      collection: task.collection,
      to: String(afterStatus ?? 'unknown'),
      source: eventSource,
      ...programEvent,
      ...(prev.blockedSeconds !== undefined ? { blocked_seconds: prev.blockedSeconds } : {}),
    });
  }
  if (beforeStatus !== 'complete' && afterStatus === 'complete') {
    const closedAt = Number(prev.metadata.closed_at ?? prev.metadata.completed_at);
    const createdAt = Number(prev.metadata.created_at);
    const startedAt = Number(prev.metadata.started_at);
    const cycleSeconds = Number.isFinite(closedAt) && Number.isFinite(startedAt) && closedAt >= startedAt
      ? closedAt - startedAt
      : undefined;
    recordImpact({
      kind: 'task.closed',
      collection: task.collection,
      resolution: String(prev.metadata.resolution ?? 'done'),
      source: String(prev.metadata.closed_by_actor ?? ctx.actor ?? 'unknown'),
      ...programEvent,
      ...(Number.isFinite(closedAt) && Number.isFinite(createdAt) && closedAt >= createdAt
        ? { age_seconds: closedAt - createdAt }
        : {}),
      ...(cycleSeconds !== undefined ? { cycle_seconds: cycleSeconds } : {}),
      ...(prev.metadata?.task_type ? { task_type: String(prev.metadata.task_type) } : {}),
    });
  } else if (beforeStatus === 'complete' && afterStatus !== undefined && afterStatus !== 'complete') {
    recordImpact({
      kind: 'task.reopened',
      collection: task.collection,
      source: String(ctx.actor ?? 'unknown'),
      ...programEvent,
      ...(prev.metadata?.task_type ? { task_type: String(prev.metadata.task_type) } : {}),
    });
  }

  // A granted claim is visible to teammates at once, not after the debounce.
  if (result.claim?.kind === 'granted') {
    await pushDocsNow(task.collection, [task.id]).catch(() => undefined);
  }

  const outcome = prev.enteredBlocked
    ? 'blocked'
    : updates.status !== undefined ? RELEASE_OUTCOME[updates.status] : undefined;
  if (outcome && (prevStatus === 'in_progress' || prevStatus === 'verifying')) {
    result.release = await releaseTaskClaim(task.id, task.collection, outcome, ctx.session).catch(() => undefined);
    // A closed task keeps no live lease: one your other (finished) session
    // still holds ends with it. A teammate's lease is left to them.
    if (result.release?.kind === 'held_by_other' && updates.status === 'complete'
        && result.release.lease.holder.user === getConfig().USERNAME) {
      const lease = result.release.lease;
      const freed = await releaseTaskClaim(task.id, task.collection, outcome, lease.holder.session).catch(() => undefined);
      if (freed?.kind === 'released') result.release = { kind: 'released_other', lease };
    }
  }
  if (updates.status === 'in_progress' && result.claim && ctx.claimDependencies !== false) {
    const cascade = await claimDirectDependencies(result.id, metadataList(result.metadata?.depends_on), ctx);
    if (cascade.claimed.length) result.claimedDependencies = cascade.claimed;
    if (cascade.failures.length) result.dependencyClaimFailures = cascade.failures;
  }
  // A child closed: its parents complete once every child is closed, whichever
  // session closes the last one. Best effort; the child's closure stands.
  if (beforeStatus !== 'complete' && afterStatus === 'complete') {
    const parentIds = metadataList(prev.metadata?.blocks);
    if (parentIds.length) {
      try {
        const { completeParentIfFinished } = await import('./parent.js');
        const completions: import('./parent.js').ParentCompletion[] = [];
        for (const parentId of parentIds) {
          const parent = await getTask(parentId).catch(() => null);
          if (!parent || !isProgramTask(parent.metadata) || isTaskClosed(parent.metadata)) continue;
          completions.push(await completeParentIfFinished(parentId, { session: ctx.session, actor: ctx.actor }));
        }
        if (completions.length) result.parentCompletions = completions;
      } catch {
        // Parent completion never undoes or fails the child's closure.
      }
    }
  }
  return result;
}

/**
 * Claiming a task also claims the tasks that block it directly, so the session
 * owns the prerequisites it must finish. It never claims the tasks that depend
 * on the task: working on a child must not claim its umbrella. The cascade is
 * direct only. A prerequisite that is closed, already in progress (by anyone),
 * missing, blocked, or claimed elsewhere is left for its current owner; one
 * refused edge does not undo the primary claim.
 */
async function claimDirectDependencies(
  taskId: string,
  dependsOn: string[],
  ctx: TaskUpdateContext,
): Promise<{ claimed: string[]; failures: DependencyClaimFailure[] }> {
  const claimed: string[] = [];
  const failures: DependencyClaimFailure[] = [];
  for (const dependencyId of dependsOn) {
    if (!dependencyId || dependencyId === taskId) continue;
    const dependency = await getTask(dependencyId).catch(() => null);
    if (
      !dependency
      || isTaskClosed(dependency.metadata)
      || isProgramTask(dependency.metadata)
      || dependency.metadata.status === 'in_progress'
      || isTaskPaused(dependency.metadata)
      || dependency.metadata.status === 'proposed'
    ) continue;
    try {
      // Automatic cascade claims never overflow a WIP cap, even in warn mode.
      await updateTask(dependency.id, { status: 'in_progress' }, { ...ctx, claimDependencies: false, wipMode: 'hard' });
      claimed.push(dependency.id);
    } catch (e) {
      // Best effort: the primary claim remains valid, but report why this
      // prerequisite was not claimed instead of silently dropping it.
      const message = e instanceof Error ? e.message : String(e);
      const reason = /read-only/i.test(message)
        ? 'read-only'
        : e instanceof TaskClaimedError || (e as { code?: unknown }).code === 'claim_busy'
          ? 'busy'
          : 'error';
      failures.push({ id: dependency.id, reason, message });
    }
  }
  return { claimed, failures };
}

export interface CompleteResult {
  /** The next occurrence this completion created. */
  regeneratedId?: string;
  next?: { due_date: number; opens_at: number };
  /** The open next occurrence that already existed (the task was reopened and completed again). */
  existingNext?: string;
  release?: ReleaseResult;
  recorded?: Recorded;
  nudge?: string;
  /** Non-fatal definition-of-done warning in the default warn mode. */
  verificationWarning?: string;
  /** Non-fatal dependency warning in the default warn mode. */
  dependencyWarning?: string;
  /** The completed task's metadata as written. */
  metadata?: Record<string, any>;
  /** The collection the task is in. */
  collection?: string;
  /** Parents this closure affected: completed, or why they stay open (tasks/parent.ts). */
  parentCompletions?: import('./parent.js').ParentCompletion[];
  /** What claiming for completion did, when the task was not this session's claim before (vuldin-872). */
  claimNote?: string;
  /** Open findings that led to the task, resolved by its completion (tasks/resolve-linked.ts). */
  resolvedFindings?: string[];
}

interface Successor { id: string; due_date: number; opens_at: number; status: string; created: boolean }

/**
 * Mark task as complete. Handles recurring regeneration. `fields` are other
 * task_update fields, written in the same write (a refused one stops the
 * completion); the next occurrence follows the task as written. Whether the
 * task is being closed or was already complete is judged under its lock.
 */
export async function completeTask(
  id: string,
  durationMinutes?: number,
  ctx: TaskUpdateContext = {},
  record: { learned?: LearnedItem[]; follow_ups?: FollowUp[] } = {},
  fields: TaskUpdates = {},
): Promise<CompleteResult> {
  // Several remotes: under the remote its collection syncs to (its username, claims and counters).
  return withRecordRemote(id, () => completeTaskHere(id, durationMinutes, ctx, record, fields));
}

async function completeTaskHere(
  id: string,
  durationMinutes?: number,
  ctx: TaskUpdateContext = {},
  record: { learned?: LearnedItem[]; follow_ups?: FollowUp[] } = {},
  fields: TaskUpdates = {},
): Promise<CompleteResult> {
  validateLearned(record.learned);
  let task = await getTask(id);
  if (!task) throw new Error(`Task ${id} not found`);
  const closed = taskResolution(task.metadata);
  if (closed && closed !== 'done') {
    throw new TaskResolutionError(`${id} is closed as ${closed}; reopen it (status pending) before completing it`);
  }
  const restartMarker = restartVerificationMarker(task.metadata);
  if (restartMarker && !restartMarker.verified_at) {
    const supplied = fields.restart_verification;
    if (!supplied || !supplied.verified_at) {
      throw new Error(`Task ${task.id} is a YAPA host restart/verification gate; it can only be completed by the DSH host startup verification`);
    }
  }
  if (!isTaskClosed(task.metadata) && task.metadata.integration?.status === 'merged'
    && typeof task.metadata.integration.mergeCommit === 'string' && task.metadata.integration.mergeCommit) {
    try {
      const { ensureRestartVerificationTask } = await import('./restart.js');
      await ensureRestartVerificationTask({
        taskId: task.id,
        mergeCommit: task.metadata.integration.mergeCommit,
        ...(typeof task.metadata.integration.pullRequest === 'string' ? { pullRequest: task.metadata.integration.pullRequest } : {}),
      });
    } catch (error) {
      throw new Error(`Task ${task.id} has merged integration but its restart/verification task could not be ensured: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const prevStatus = String(task.metadata.status ?? 'pending');
  const claimed = await claimForCompletion(task, ctx);
  const claimNote = claimed?.note;
  if (claimed) task = (await getTask(id)) ?? task;
  // The series lives where the task is. A collection removed from this machine refuses the completion before anything is written.
  const collection = task.collection;
  await resolveWriteCollection(collection);
  const { status: _s, ...rest } = fields;
  const given = { ...rest, ...(durationMinutes != null ? { duration_minutes: durationMinutes } : {}) };

  // The next occurrence's id, allocated before the lock (allocation may ask the remote database), and only if one may be needed.
  const willRecur = rest.recurrence_pattern !== undefined ? rest.recurrence_pattern !== 'none' : isRecurring(task.metadata);
  const nextId = task.metadata.status !== 'complete' && willRecur && !(await successorOf(collection, task.id))
    ? await freshTaskId(coordinatedLocally(collection))
    : undefined;

  let closing = false;
  let successor: Successor | undefined;
  const closedAt = Math.floor(Date.now() / 1000);
  // A claim taken only to complete the task is given back when the
  // completion itself is refused, so the task is left as it was.
  const giveBack = async (e: unknown): Promise<never> => {
    if (claimed?.claimed) {
      await updateTask(id, { status: prevStatus as TaskOptions['status'] }, { ...ctx, claimDependencies: false }).catch(() => undefined);
    }
    throw e;
  };
  const u = await updateTask(id, { ...given, status: 'complete' }, ctx, {
    beforeWrite: async ({ current, content, metadata }) => {
      // Already complete: only the fields passed (nothing at all without any), and no next occurrence.
      if (current.status === 'complete') return Object.keys(given).length ? {} : null;
      closing = true;
      // completed_at is set once: a reopened task completed again keeps its first close time.
      const close = {
        salience: (current.salience ?? 2.0) * 0.5,
        completed_at: current.completed_at ?? closedAt,
        resolution: 'done',
        closed_at: closedAt,
        ...(ctx.session ? { closed_by_session: ctx.session } : {}),
        ...(ctx.actor ? { closed_by_actor: ctx.actor } : {}),
      };
      if (!isRecurring(metadata)) return close;
      successor = await successorOf(collection, task.id)
        ?? await createSuccessor(collection, task.id, content, { ...metadata, ...close }, nextId ?? await localFreeTaskId());
      return { ...close, next_occurrence: successor.id };
    },
  }).catch(giveBack);
  const recorded = record.learned?.length || record.follow_ups?.length
    ? await recordForTask({ id: task.id, collection }, record)
    : undefined;
  // The findings that led to this task are resolved by it (vuldin-770).
  const resolvedFindings = closing && u.metadata
    ? await (await import('./resolve-linked.js')).resolveLinkedFindings({ id: task.id, collection, metadata: u.metadata }, recorded?.memories ?? []).catch(() => [])
    : [];
  const nudge = closing ? captureNudge(task.id, task.metadata, recorded) : undefined;
  return {
    metadata: u.metadata, collection,
    ...(u.release ? { release: u.release } : {}), ...(recorded ? { recorded } : {}), ...(nudge ? { nudge } : {}),
    ...(u.verificationWarning ? { verificationWarning: u.verificationWarning } : {}),
    ...(u.dependencyWarning ? { dependencyWarning: u.dependencyWarning } : {}),
    ...(u.parentCompletions ? { parentCompletions: u.parentCompletions } : {}),
    ...(claimNote ? { claimNote } : {}),
    ...(resolvedFindings.length ? { resolvedFindings } : {}),
    ...(successor?.created ? { regeneratedId: successor.id, next: { due_date: successor.due_date, opens_at: successor.opens_at } } : {}),
    ...(successor && !successor.created && successor.status !== 'complete' ? { existingNext: successor.id } : {}),
  };
}

/** Whether this session holds the task's claim (carried lease or unshared marker). */
function heldByThisSession(metadata: Record<string, any>, session: string): boolean {
  let claim = metadata.claim as { session?: string } | string | undefined;
  if (typeof claim === 'string') { try { claim = JSON.parse(claim) as { session?: string }; } catch { claim = undefined; } }
  return (claim as { session?: string } | undefined)?.session === session || metadata.claim_unshared === session;
}

/**
 * Claiming follows from what an agent does (vuldin-872): an agent completing
 * a task it never claimed claims it first, through the normal path
 * (admission and the claim lease), so the work is on the record as this
 * session's and nobody else starts it meanwhile. The verification rules
 * then apply as for any completion (a warning, or a refusal in strict mode,
 * without the verifying lane). Nothing here bypasses a gate: when the claim
 * is refused the completion goes on as before and the reply says why
 * (YAPA-FLOW-1: warn first). Parents, proposed tasks and non-agent actors are
 * left alone. Returns the note for the reply and whether a claim was taken, or undefined when it did nothing.
 */
async function claimForCompletion(task: TaskResult, ctx: TaskUpdateContext): Promise<{ note: string; claimed: boolean } | undefined> {
  if (ctx.actor !== 'agent' || isProgramTask(task.metadata) || isTaskClosed(task.metadata)) return undefined;
  if (isTaskPaused(task.metadata)) return undefined;
  const status = String(task.metadata.status ?? 'pending');
  if (status !== 'pending') return undefined;
  try {
    await updateTask(task.id, { status: 'in_progress' }, { ...ctx, claimDependencies: false });
    return { note: `${task.id} was not claimed while it was worked: YAPA claimed it for this session before completing it.`, claimed: true };
  } catch (e) {
    return { note: `${task.id} was completed without a claim: claiming it was refused (${e instanceof Error ? e.message : String(e)}).`, claimed: false };
  }
}

/**
 * Whether the session's worktree has tracked or untracked changes. `clean` requires an existing
 * worktree and a recorded base commit: without both, committed changes cannot be ruled out.
 */
async function sessionWorktreeState(ctx: TaskUpdateContext, startedAt?: unknown): Promise<'clean' | 'dirty' | 'unknown'> {
  if (!ctx.session) return 'unknown';
  const worktree = readSessionWorktreeRecord(ctx.session);
  if (!worktree) return 'unknown';
  const components = worktree.repositories?.length
    ? worktree.repositories.map(repo => ({ path: repo.path, baseCommit: repo.baseCommit }))
    : [{ path: worktree.path, baseCommit: worktree.baseCommit }];
  let unknown = false;
  for (const component of components) {
    const exists = existsSync(component.path);
    if (exists && await worktreeHasChangesSinceBase(component.path, component.baseCommit)) return 'dirty';
    if (!exists || typeof component.baseCommit !== 'string' || !component.baseCommit) unknown = true;
  }
  if (unknown || !(worktree.createdAt > 0)) return 'unknown';
  // A task first started before this session's worktree existed may have work in another worktree.
  if (typeof startedAt === 'number' && Number.isFinite(startedAt) && startedAt > 0 && startedAt < worktree.createdAt) {
    return 'unknown';
  }
  return 'clean';
}

export interface CloseTaskOptions {
  /** `done` uses completeTask; the other resolutions close without completing. */
  resolution: TaskResolution;
  /** Free-form reason on the closure; required when cancelling. */
  reason?: string;
  /** Acceptance evidence for a done closure. */
  evidence?: string;
  /** The task that stays, when closing as a duplicate. */
  duplicate_of?: string;
  /** The task that replaces this one, when closing as superseded. */
  superseded_by?: string;
}

export interface CloseResult extends CompleteResult {
  resolution: TaskResolution;
}

/**
 * Close a task without deleting it. `done` is completeTask; cancelled,
 * duplicate and superseded close the task in place, releasing its claim and
 * keeping it in history with the resolution, reason and (for duplicate /
 * superseded) a link to the canonical task. A non-done closure creates no
 * recurring successor. Reopening with a status update clears the closure.
 */
export async function closeTask(
  id: string,
  options: CloseTaskOptions,
  ctx: TaskUpdateContext = {},
  record: { learned?: LearnedItem[]; follow_ups?: FollowUp[] } = {},
): Promise<CloseResult> {
  // Several remotes: under the remote its collection syncs to (its username, claims and counters).
  return withRecordRemote(id, () => closeTaskHere(id, options, ctx, record));
}

async function closeTaskHere(
  id: string,
  options: CloseTaskOptions,
  ctx: TaskUpdateContext = {},
  record: { learned?: LearnedItem[]; follow_ups?: FollowUp[] } = {},
): Promise<CloseResult> {
  const resolution = options.resolution;
  if (!TASK_RESOLUTIONS.includes(resolution)) throw new TaskResolutionError(`unknown task resolution: ${resolution}`);
  validateLearned(record.learned);
  if (resolution === 'done') {
    const reason = options.reason?.trim();
    const r = await completeTask(id, undefined, ctx, record, {
      ...(reason ? { close_reason: reason } : {}),
      ...(options.evidence !== undefined ? { evidence: options.evidence } : {}),
    });
    return { ...r, resolution: 'done' };
  }
  if (!CLOSE_RESOLUTIONS.includes(resolution)) throw new TaskResolutionError(`unknown task resolution: ${resolution}`);
  const task = await getTask(id);
  if (!task) throw new Error(`Task ${id} not found`);
  const restartMarker = restartVerificationMarker(task.metadata);
  if (restartMarker && !restartMarker.verified_at) {
    throw new Error(`Task ${id} is a YAPA host restart/verification gate; it cannot be closed as ${resolution} before DSH host startup verification`);
  }
  await resolveWriteCollection(task.collection);

  const link = resolution === 'duplicate' ? options.duplicate_of?.trim() : resolution === 'superseded' ? options.superseded_by?.trim() : undefined;
  if (resolution === 'duplicate' && !link) throw new TaskResolutionError('resolution duplicate needs duplicate_of: the task that stays');
  if (resolution === 'superseded' && !link) throw new TaskResolutionError('resolution superseded needs superseded_by: the task that replaces it');
  if (link) {
    if (link === id) throw new TaskResolutionError(`a task cannot be closed as ${resolution} of itself`);
    if (!(await getTask(link))) throw new TaskResolutionError(`Task ${link} not found: duplicate_of/superseded_by must name an existing task`);
  }
  const reason = options.reason?.trim() ?? '';
  if (resolution === 'cancelled' && !reason) throw new TaskResolutionError('closing a task as cancelled needs a reason');

  const closedAt = Math.floor(Date.now() / 1000);
  const u = await updateTask(id, { status: 'complete' }, { ...ctx, specChangeNonDoneClose: true }, {
    beforeWrite: async ({ current }) => {
      const close: Record<string, any> = {
        resolution,
        closed_at: closedAt,
        completed_at: null,
        close_reason: reason || null,
        duplicate_of: resolution === 'duplicate' ? link! : null,
        superseded_by: resolution === 'superseded' ? link! : null,
        closed_by_session: ctx.session ?? null,
        closed_by_actor: ctx.actor ?? null,
      };
      // Reclassifying already-terminal work keeps its salience discount.
      if (current.status !== 'complete') close.salience = (current.salience ?? 2.0) * 0.5;
      return close;
    },
  });
  const recorded = record.learned?.length || record.follow_ups?.length
    ? await recordForTask({ id: task.id, collection: task.collection }, record)
    : undefined;
  return {
    metadata: u.metadata,
    collection: task.collection,
    resolution,
    ...(u.release ? { release: u.release } : {}),
    ...(recorded ? { recorded } : {}),
    ...(u.parentCompletions ? { parentCompletions: u.parentCompletions } : {}),
  };
}

/**
 * The occurrence that follows `id` in its collection: the task whose
 * previous_occurrence is `id` (next_occurrence on `id` is only a pointer to
 * it). A store error propagates: "no successor" must mean none.
 */
async function successorOf(collection: string, id: string): Promise<Successor | undefined> {
  const d = (await getDocumentsByFilter(collection, { type: 'task', previous_occurrence: id }, 5)).find(x => x.metadata.archived !== true);
  return d && { id: d.id, due_date: metaTime(d.metadata.due_date), opens_at: opensAtOf(d.metadata), status: String(d.metadata.status ?? 'pending'), created: false };
}

/** Create the next occurrence of `id` under `newId` (or the next free one), from the task as the completion is about to write it. */
async function createSuccessor(collection: string, id: string, title: string, m: Record<string, any>, newId: string): Promise<Successor> {
  const pattern = m.recurrence_pattern as RecurrencePattern;
  const interval = recurrenceInterval(m);
  const lead = leadDays(m);
  const tz = seriesZone(m);
  const slot = occurrenceSlot(m);
  const anchor = metaTime(m.recurrence_anchor) || slot || todayDue(storedZone(m));
  // The calendar slot is kept: late completion skips missed slots, early completion takes the one after this
  // occurrence's slot (where it was scheduled, even if its due date was moved).
  const nextDue = nextRecurrenceDue(anchor, pattern, interval, Math.max(slot, Math.floor(Date.now() / 1000)), tz);
  // Series created before templates start from their last notes.
  const template = m.recurrence_notes !== undefined ? String(m.recurrence_notes) : String(m.notes ?? '');
  const ready = missingDefinitionOfReady(m).length === 0;
  // Intentionally omit completed_at/duration_minutes — the new occurrence starts fresh.
  const made = await createTaskWithMetadata(title, {
    status: ready ? 'pending' : 'proposed',
    priority: m.priority,
    tags: metadataList(m.tags),
    notes: template,
    ...(m.value !== undefined ? { value: String(m.value) } : {}),
    ...(m.acceptance !== undefined ? { acceptance: String(m.acceptance) } : {}),
    ...(m.non_goals !== undefined ? { non_goals: String(m.non_goals) } : {}),
    ...(m.size_hint !== undefined ? { size_hint: String(m.size_hint) } : {}),
    customer: m.customer,
    project: m.project,
    due_date: nextDue,
    is_recurring: true,
    recurrence_pattern: pattern,
    recurrence_interval: interval,
    recurrence_anchor: anchor,
    // The stored zone as it is, even one this machine doesn't know.
    recurrence_tz: storedZone(m),
    lead_days: lead,
    recurrence_notes: template,
    recurrence_series: m.recurrence_series || id,
    previous_occurrence: id,
  }, collection, { id: newId, exactCollection: true });
  return {
    id: made.id, due_date: nextDue, opens_at: opensAt(nextDue, lead, tz),
    status: String(made.metadata.status ?? (ready ? 'pending' : 'proposed')), created: true,
  };
}

/**
 * A series change belongs on the series' open occurrence: refused, naming
 * it, on a task with an open successor (even one reopened) and on a
 * completed one, also when the same call reopens it. With nothing open,
 * reopening makes this the open one; otherwise there is no series to change.
 */
export async function checkSeriesUpdate(task: { id: string; collection: string; metadata: Record<string, any> }, updates: TaskUpdates): Promise<void> {
  if (!seriesChanged(updates)) return;
  // The series' open occurrence is its latest one not complete, by slot (a reopened older one doesn't hold it).
  const series = task.metadata.recurrence_series || task.id;
  let open: { id: string; at: [number, number] } | undefined;
  for (const status of ['pending', 'in_progress', 'blocked']) {
    for (const d of await getDocumentsByFilter(task.collection, { type: 'task', recurrence_series: series, status }, 5)) {
      const at: [number, number] = [occurrenceSlot(d.metadata), metaTime(d.metadata.created_at)];
      if (d.metadata.archived !== true && (!open || at[0] > open.at[0] || (at[0] === open.at[0] && at[1] > open.at[1]))) open = { id: d.id, at };
    }
  }
  if (open && open.id !== task.id) throw notOpen(task.id, open.id);
  if (open || task.metadata.status !== 'complete') return;
  if (updates.status !== undefined && updates.status !== 'complete') return;
  throw new RecurrenceError(`${task.id} is complete and no open occurrence follows it: there is no series left to change`);
}

const notOpen = (id: string, open: string) => new RecurrenceError(`${id} isn't the open occurrence of its series: change the series on ${open}`);
