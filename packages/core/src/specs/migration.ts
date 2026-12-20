/**
 * Single-batch spec-change migration tooling (docs/spec-change-batch-migration.md).
 *
 * Plans (dry run) and applies the one-time migration of open legacy per-request
 * spec-change tasks into the single open spec-change batch for the project's
 * own spec:
 *  - valid-for-batch requests become change items on the one open batch, their
 *    waiting tasks' spec-change gate and dependency are re-pointed from the old
 *    request to the batch, and the old request is closed as superseded (or
 *    duplicate when a contribution for it already exists);
 *  - closable requests (no open waiting tasks) are cancelled with a reason;
 *  - baseline-decision requests (baseline target or baseline-derived clauses)
 *    are left for the baseline path and never folded into a project batch.
 *
 * Nothing is deleted. The plan is idempotent: a rerun reuses the existing batch
 * and change items and changes nothing.
 */
import { getDocumentsByFilter } from '../store/index.js';
import { metadataList } from '../metadata-adapter.js';
import { isTaskClosed } from '../tasks/status.js';
import { closeTask } from '../tasks/update.js';
import { getActiveProjectSpec, baselineDerivedClauseIds } from './store.js';
import { isSpecChangeRequestTask, type SpecChangeRequest } from './admission.js';
import { recordedSpecChangeTarget, specChangeTargetPlainText, type SpecChangeTarget } from './target.js';
import {
  addSpecChangeItem,
  findOpenSpecChangeBatch,
  isSpecChangeBatchTask,
  repairSpecChangeItems,
  repointWaitingTaskToBatch,
  validateSpecChangeItemClauses,
  type SpecChangeBatch,
  type SpecChangeItem,
  type SpecChangeItemDisposition,
  type SpecChangeItemRepair,
} from './batch.js';

export class SpecChangeMigrationError extends Error {
  readonly code = 'spec_change_migration';
  constructor(message: string) {
    super(message);
    this.name = 'SpecChangeMigrationError';
  }
}

export type MigrationRequestDisposition = 'fold' | 'closable' | 'baseline-decision' | 'already-folded' | 'leave';

export interface MigrationWaitingTaskAction {
  taskId: string;
  action: 'repoint' | 'keep-link' | 'none';
  from?: string;
  to?: string;
}

export interface MigrationRequestPlan {
  requestId: string;
  title: string;
  target?: string;
  clauses: string[];
  /** Goal derived for the change item (proposed-change text, task notes, or the task title). */
  goal?: string;
  /** Generation detail derived for the change item (proposed-change text or task notes). */
  details?: string;
  recordedRevisionId?: string;
  proposedChange?: string;
  waitingTaskIds: string[];
  disposition: MigrationRequestDisposition;
  reason: string;
  /** Fold: the item is (or will be) a duplicate contribution for this source. */
  duplicateItem?: boolean;
  existingItemId?: string;
  baselineClauses?: string[];
  waitingTaskActions: MigrationWaitingTaskAction[];
  close?: {
    resolution: 'superseded' | 'duplicate' | 'cancelled';
    link?: string;
    reason: string;
  };
}

export interface MigrationItemRepairPlan {
  batchId: string;
  itemId: string;
  sourceRequestId: string;
  goal: string;
  details?: string;
  reason: string;
}

export interface MigrationReport {
  collection: string;
  target: SpecChangeTarget;
  generatedAt: number;
  dryRun: boolean;
  /** The one open batch for the project target, when one exists (or was created by apply). */
  batchId?: string;
  /** True when apply created the batch during this run. */
  createdBatch?: boolean;
  /** True when apply changed at least one task or item. */
  changed?: boolean;
  counts: {
    fold: number;
    closable: number;
    baselineDecision: number;
    alreadyFolded: number;
    leave: number;
    repair: number;
  };
  requests: MigrationRequestPlan[];
  /** Already-migrated items whose goal/details are refreshed from their legacy request or its task notes. */
  repairs: MigrationItemRepairPlan[];
  /** Human-readable plan/action lines. */
  actions: string[];
  error?: string;
}

interface CollectionTask {
  id: string;
  title: string;
  metadata: Record<string, any>;
}

interface LegacyRequest extends CollectionTask {
  request: SpecChangeRequest;
}

async function collectionTasks(collection: string): Promise<CollectionTask[]> {
  const docs = await getDocumentsByFilter(collection, { type: 'task' }, 5000);
  return docs
    .filter(doc => doc.metadata.archived !== true)
    .map(doc => ({ id: doc.id, title: String(doc.metadata.title ?? doc.content ?? ''), metadata: doc.metadata }));
}

function waitingTaskIdsFor(requestId: string, tasks: CollectionTask[]): string[] {
  return tasks
    .filter(task => task.id !== requestId
      && !isTaskClosed(task.metadata)
      && (task.metadata.spec_gate?.target === requestId || metadataList(task.metadata.depends_on).includes(requestId)))
    .map(task => task.id)
    .sort();
}

function textValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function parseProposedChangeText(text: unknown): { goal?: string; details?: string; unstructured?: string } {
  const value = textValue(text);
  if (!value) return {};
  let goal: string | undefined;
  let details: string | undefined;
  for (const paragraph of value.split(/\n\s*\n/).map(part => part.trim()).filter(Boolean)) {
    const goalMatch = /^Change goal:\s*([\s\S]+)$/i.exec(paragraph);
    if (goalMatch && !goal) { goal = goalMatch[1].trim(); continue; }
    const detailsMatch = /^Details:\s*([\s\S]+)$/i.exec(paragraph);
    if (detailsMatch && !details) { details = detailsMatch[1].trim(); continue; }
  }
  if (goal || details) return { ...(goal ? { goal } : {}), ...(details ? { details } : {}) };
  return { unstructured: value };
}

function parseLegacyNotes(notes: unknown): { goal?: string; details?: string } {
  const text = textValue(notes);
  if (!text) return {};
  const goal = /(?:^|\n)\s*Raised while checking:\s*([^\n]+)/i.exec(text)?.[1]?.trim();
  const marker = /(?:^|\n)\s*Spec check:\s*/i.exec(text);
  let details: string | undefined;
  if (marker) {
    const rest = text.slice(marker.index + marker[0].length);
    details = rest.split(/\n\s*\n/)[0]?.trim() || undefined;
  } else if (!goal) {
    details = text;
  }
  return { ...(goal ? { goal } : {}), ...(details ? { details } : {}) };
}

/**
 * Goal and generation detail for a change item migrated from a legacy
 * spec-change request. Structured proposed-change text is unpacked instead of
 * copied whole, and older requests without proposed-change text fall back to
 * their task notes (`Raised while checking:` and `Spec check:`), as the
 * migration plan requires.
 */
export function legacySpecChangeGoalDetails(input: {
  title?: unknown;
  notes?: unknown;
  proposedChange?: unknown;
}): { goal: string; details?: string } {
  const proposed = parseProposedChangeText(input.proposedChange);
  const notes = parseLegacyNotes(input.notes);
  const goal = proposed.goal || notes.goal || textValue(input.title) || 'Spec change request';
  const details = proposed.details
    || (proposed.goal ? notes.details : (proposed.unstructured || notes.details));
  return { goal, ...(details ? { details } : {}) };
}

function itemSourceFor(requestId: string): string {
  return `migration:${requestId}`;
}

function summarizeRequest(plan: MigrationRequestPlan): string {
  const wait = plan.waitingTaskIds.length ? `; waiting tasks ${plan.waitingTaskIds.join(', ')}` : '';
  const close = plan.close ? `; close ${plan.close.resolution}` : '';
  return `${plan.requestId} [${plan.disposition}] ${plan.title} — clauses ${plan.clauses.join(', ') || '(none)'}${wait}${close}: ${plan.reason}`;
}

async function computePlan(collection: string, dryRun: boolean): Promise<MigrationReport> {
  const active = await getActiveProjectSpec(collection);
  if (!active) throw new SpecChangeMigrationError(`project ${collection} has no active project spec`);
  const target: SpecChangeTarget = `project:${collection}`;
  const baselineIds = await baselineDerivedClauseIds(collection);
  const baselineSet = new Set(baselineIds);
  const tasks = await collectionTasks(collection);
  const tasksById = new Map(tasks.map(task => [task.id, task]));
  const legacy: LegacyRequest[] = tasks
    .filter(task => !isTaskClosed(task.metadata))
    .filter(task => !isSpecChangeBatchTask(task.metadata) && isSpecChangeRequestTask(task.metadata))
    .map(task => ({ id: task.id, title: task.title, metadata: task.metadata, request: task.metadata.spec_change_request as SpecChangeRequest }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const openBatch = await findOpenSpecChangeBatch(collection, target);
  const batch = openBatch?.batch;
  const migratedBySource = new Map<string, { batchId: string; item: SpecChangeItem }>();
  if (openBatch && batch) {
    for (const item of batch.items) {
      if (item.sourceRequestId && item.disposition !== 'withdrawn' && item.disposition !== 'rejected') {
        migratedBySource.set(item.sourceRequestId, { batchId: openBatch.id, item });
      }
    }
  }

  const report: MigrationReport = {
    collection,
    target,
    generatedAt: Math.floor(Date.now() / 1000),
    dryRun,
    ...(openBatch ? { batchId: openBatch.id } : {}),
    counts: { fold: 0, closable: 0, baselineDecision: 0, alreadyFolded: 0, leave: 0, repair: 0 },
    requests: [],
    repairs: [],
    actions: [],
  };

  for (const request of legacy) {
    const record = request.request;
    const clauses = [...new Set((record.clauses ?? []).map(id => String(id).trim()).filter(Boolean))].sort();
    const recordedTarget = recordedSpecChangeTarget(record, collection);
    const waitingTaskIds = waitingTaskIdsFor(request.id, tasks);
    const baselineClauses = clauses.filter(id => baselineSet.has(id));
    const derived = legacySpecChangeGoalDetails({
      title: request.title,
      notes: request.metadata.notes,
      proposedChange: record.proposedChange,
    });
    const planBase: MigrationRequestPlan = {
      requestId: request.id,
      title: request.title,
      target: recordedTarget,
      clauses,
      goal: derived.goal,
      ...(derived.details ? { details: derived.details } : {}),
      ...(typeof record.revisionId === 'string' ? { recordedRevisionId: record.revisionId } : {}),
      ...(typeof record.proposedChange === 'string' && record.proposedChange.trim() ? { proposedChange: record.proposedChange.trim() } : {}),
      waitingTaskIds,
      disposition: 'leave',
      reason: '',
      waitingTaskActions: [],
    };
    const existing = migratedBySource.get(request.id);
    if (existing) {
      // Already folded into the open batch as a change item: only a repeat
      // run can see the old request still open (e.g. a crash between the item
      // contribution and the closure). Close it as duplicate; do not add again.
      report.requests.push({
        ...planBase,
        disposition: 'already-folded',
        reason: `already a change item ${existing.item.id} in batch ${existing.batchId}`,
        existingItemId: existing.item.id,
        duplicateItem: true,
        waitingTaskActions: waitingTaskIds.map(taskId => ({ taskId, action: 'keep-link' as const, to: existing.batchId })),
        close: {
          resolution: 'duplicate',
          link: existing.batchId,
          reason: `Duplicate contribution: already folded into spec-change batch ${existing.batchId} as change item ${existing.item.id}.`,
        },
      });
      report.counts.alreadyFolded++;
      report.actions.push(summarizeRequest(report.requests[report.requests.length - 1]));
      continue;
    }
    if (recordedTarget === 'baseline' || baselineClauses.length > 0) {
      const plan: MigrationRequestPlan = {
        ...planBase,
        disposition: 'baseline-decision',
        ...(baselineClauses.length ? { baselineClauses } : {}),
        reason: `baseline change (${recordedTarget === 'baseline' ? 'baseline target' : `baseline-derived clause(s) ${baselineClauses.join(', ')}`}) cannot be folded into a project batch; route to the baseline path, withdraw, or reshape`,
      };
      report.requests.push(plan);
      report.counts.baselineDecision++;
      report.actions.push(summarizeRequest(plan));
      continue;
    }
    if (recordedTarget !== target) {
      const plan: MigrationRequestPlan = {
        ...planBase,
        disposition: 'leave',
        reason: `target ${recordedTarget} is not this project's own spec`,
      };
      report.requests.push(plan);
      report.counts.leave++;
      report.actions.push(summarizeRequest(plan));
      continue;
    }
    if (!waitingTaskIds.length) {
      const plan: MigrationRequestPlan = {
        ...planBase,
        disposition: 'closable',
        reason: 'no open waiting tasks after the single-batch design',
        close: { resolution: 'cancelled', reason: 'no open waiting tasks after the single-batch design' },
      };
      report.requests.push(plan);
      report.counts.closable++;
      report.actions.push(summarizeRequest(plan));
      continue;
    }
    try {
      await validateSpecChangeItemClauses(collection, clauses, target, active.clauses.map(clause => clause.id));
    } catch (error) {
      const plan: MigrationRequestPlan = {
        ...planBase,
        disposition: 'leave',
        reason: `cannot become a change item: ${error instanceof Error ? error.message : String(error)}`,
      };
      report.requests.push(plan);
      report.counts.leave++;
      report.actions.push(summarizeRequest(plan));
      continue;
    }
    const to = report.batchId;
    const plan: MigrationRequestPlan = {
      ...planBase,
      disposition: 'fold',
      reason: `fold into the one open batch for ${specChangeTargetPlainText(collection, target)} as a change item`,
      waitingTaskActions: waitingTaskIds.map(taskId => ({
        taskId,
        action: 'repoint' as const,
        from: request.id,
        ...(to ? { to } : {}),
      })),
      close: {
        resolution: 'superseded',
        ...(to ? { link: to } : {}),
        reason: `Folded into the single-batch spec-change batch${to ? ` ${to}` : ''} as a change item.`,
      },
    };
    report.requests.push(plan);
    report.counts.fold++;
    report.actions.push(summarizeRequest(plan));
  }

  // Items already migrated from requests (same state reported by a rerun).
  for (const [sourceRequestId, entry] of [...migratedBySource].sort((a, b) => a[0].localeCompare(b[0]))) {
    const source = tasksById.get(sourceRequestId);
    const sourceRequest = source?.metadata.spec_change_request as SpecChangeRequest | undefined;
    const derived = source
      ? legacySpecChangeGoalDetails({
        title: source.title,
        notes: source.metadata.notes,
        proposedChange: sourceRequest?.proposedChange,
      })
      : undefined;
    report.requests.push({
      requestId: sourceRequestId,
      title: derived?.goal || entry.item.goal,
      target,
      clauses: entry.item.clauses,
      ...(derived ? { goal: derived.goal, ...(derived.details ? { details: derived.details } : {}) } : {}),
      waitingTaskIds: entry.item.waitingTaskIds,
      disposition: 'already-folded',
      reason: `change item ${entry.item.id} in batch ${entry.batchId}`,
      existingItemId: entry.item.id,
      waitingTaskActions: [],
    });
    report.counts.alreadyFolded++;
    report.actions.push(`${sourceRequestId} [already-folded] change item ${entry.item.id} in batch ${entry.batchId}`);
  }
  if (openBatch && batch) {
    for (const item of batch.items) {
      if (!item.sourceRequestId || item.addedBy !== 'migration') continue;
      const source = tasksById.get(item.sourceRequestId);
      if (!source) continue;
      const sourceRequest = source.metadata.spec_change_request as SpecChangeRequest | undefined;
      const derived = legacySpecChangeGoalDetails({
        title: source.title,
        notes: source.metadata.notes,
        proposedChange: sourceRequest?.proposedChange,
      });
      if (item.goal.trim() === derived.goal.trim()
        && (item.details ?? '').trim() === (derived.details ?? '').trim()) continue;
      report.repairs.push({
        batchId: openBatch.id,
        itemId: item.id,
        sourceRequestId: item.sourceRequestId,
        goal: derived.goal,
        ...(derived.details ? { details: derived.details } : {}),
        reason: `refresh ${item.id} from legacy request ${item.sourceRequestId} or its task notes`,
      });
    }
    report.counts.repair = report.repairs.length;
    for (const repair of report.repairs) {
      report.actions.push(`repair ${repair.batchId} ${repair.itemId} from ${repair.sourceRequestId}: goal/details from the legacy request or its task notes`);
    }
  }
  report.requests.sort((a, b) => a.requestId.localeCompare(b.requestId));
  if (!report.batchId && report.counts.fold > 0) report.actions.unshift('A new spec-change batch task will be created for this project target.');
  return report;
}

/** Dry-run plan of the single-batch migration for one collection. Read-only. */
export async function planSpecChangeBatchMigration(collection: string): Promise<MigrationReport> {
  return computePlan(collection, true);
}

export interface ApplyMigrationOptions {
  /** When false (default), returns the dry-run plan and changes nothing. */
  apply?: boolean;
}

/**
 * Apply (or dry-run) the single-batch migration for one collection. Idempotent:
 * contributions are keyed by source request id, already-folded requests are
 * skipped (only closed as duplicate if still open), and a rerun changes nothing.
 * Nothing is deleted.
 */
export async function applySpecChangeBatchMigration(
  collection: string,
  options: ApplyMigrationOptions = {},
): Promise<MigrationReport> {
  if (!options.apply) return computePlan(collection, true);
  // Recompute inside apply so the actions are based on current state.
  const plan = await computePlan(collection, false);
  const report: MigrationReport = { ...plan, dryRun: false, changed: false, actions: [...plan.actions] };
  const active = await getActiveProjectSpec(collection);
  if (!active) throw new SpecChangeMigrationError(`project ${collection} has no active project spec`);
  const target: SpecChangeTarget = `project:${collection}`;
  const tasks = (await collectionTasks(collection)).filter(task => !isTaskClosed(task.metadata));
  let batchId = report.batchId;
  let changed = false;

  for (const itemPlan of plan.requests) {
    if (itemPlan.disposition !== 'fold' && !(itemPlan.disposition === 'already-folded' && itemPlan.close && itemPlan.duplicateItem)) continue;
    const requestTask = tasks.find(task => task.id === itemPlan.requestId);
    // Re-read the legacy request (it may have been closed by a concurrent run).
    const requestStillOpen = requestTask !== undefined;
    if (itemPlan.disposition === 'fold') {
      const details = itemPlan.details?.trim() || '';
      const result = await addSpecChangeItem({
        project: collection,
        target,
        source: itemSourceFor(itemPlan.requestId),
        sourceRequestId: itemPlan.requestId,
        sourceTaskIds: itemPlan.waitingTaskIds,
        waitingTaskIds: itemPlan.waitingTaskIds,
        clauses: itemPlan.clauses,
        goal: itemPlan.goal || itemPlan.title || `Spec change request ${itemPlan.requestId}`,
        ...(details ? { details } : {}),
        originalRevisionId: itemPlan.recordedRevisionId ?? active.id,
        addedBy: 'migration',
        skipWaitingTaskLinks: true,
      });
      if (!batchId) {
        batchId = result.batchId;
        report.batchId = batchId;
        report.createdBatch = true;
      }
      changed = true;
      // Re-point every waiting task's gate and dependency to the batch.
      for (const taskId of itemPlan.waitingTaskIds) {
        const repointed = await repointWaitingTaskToBatch(taskId, batchId, { previousTarget: itemPlan.requestId });
        if (repointed) changed = true;
      }
      if (requestStillOpen) {
        await closeTask(itemPlan.requestId, {
          resolution: 'superseded',
          superseded_by: batchId,
          reason: `Folded into the single-batch spec-change batch ${batchId} as change item ${result.item.id}.`,
        }, { actor: 'agent' });
        changed = true;
      }
      itemPlan.existingItemId = result.item.id;
      itemPlan.close = {
        resolution: 'superseded',
        link: batchId,
        reason: `Folded into the single-batch spec-change batch ${batchId} as change item ${result.item.id}.`,
      };
    } else if (itemPlan.disposition === 'already-folded' && itemPlan.close) {
      if (requestStillOpen) {
        await closeTask(itemPlan.requestId, {
          resolution: 'duplicate',
          duplicate_of: itemPlan.close.link ?? batchId ?? itemPlan.existingItemId ?? '',
          reason: itemPlan.close.reason,
        }, { actor: 'agent' });
        changed = true;
      }
      for (const taskId of itemPlan.waitingTaskIds) {
        if (batchId) {
          const repointed = await repointWaitingTaskToBatch(taskId, batchId, { previousTarget: itemPlan.requestId });
          if (repointed) changed = true;
        }
      }
    }
  }
  // Closable requests are not part of the fold loop above.
  for (const closePlan of plan.requests) {
    if (closePlan.disposition !== 'closable' || !closePlan.close) continue;
    const stillOpen = tasks.some(task => task.id === closePlan.requestId);
    if (!stillOpen) continue;
    await closeTask(closePlan.requestId, {
      resolution: 'cancelled',
      reason: closePlan.close.reason,
    }, { actor: 'agent' });
    changed = true;
  }
  if (plan.repairs.length) {
    const byBatch = new Map<string, SpecChangeItemRepair[]>();
    for (const repair of plan.repairs) {
      const list = byBatch.get(repair.batchId) ?? [];
      list.push({
        itemId: repair.itemId,
        goal: repair.goal,
        ...(repair.details ? { details: repair.details } : {}),
      });
      byBatch.set(repair.batchId, list);
    }
    for (const [batchId, repairs] of byBatch) {
      const repaired = await repairSpecChangeItems(batchId, repairs);
      if (repaired.repaired.length) changed = true;
    }
  }
  report.changed = changed;
  return report;
}
