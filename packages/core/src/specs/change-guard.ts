import { isSpecChangeRequestTask, type SpecChangeRequest } from './admission.js';
import { getActiveProjectSpec, getProjectSpecRevision } from './store.js';
import { getDocumentsByIds } from '../store/index.js';
import { BASELINE_SPEC_APPROVAL_TYPE } from './baseline.js';
import { LOCK_HOST, pidAlive } from '../fs-lock.js';

/** A spec-change request was completed without publishing the revision it asked for. */
export class TaskSpecChangeError extends Error {
  readonly code = 'task_spec_change';
  constructor(message = 'A spec-change request can be completed only after its new project spec revision is published.') {
    super(message);
    this.name = 'TaskSpecChangeError';
  }
}

/** A spec-change request is being published/finalized, so changing or closing it would corrupt the approval. */
export class SpecChangeRequestBusyError extends Error {
  readonly code = 'spec_change_request_busy';
  constructor(message = 'This spec-change request is being published; wait for the approval to finish before changing or closing it.') {
    super(message);
    this.name = 'SpecChangeRequestBusyError';
  }
}

/** How long a publication marker stays live without its owner refreshing it. */
export const SPEC_PUBLICATION_LEASE_SECONDS = 10 * 60;

/**
 * Whether a publication marker currently protects a request. A lease bound
 * lets another host recover after a crash; on this host a dead owner PID is
 * enough. A marker with no owner (or a lease older than the bound) can be
 * taken over, so a crashed approval cannot block the request forever.
 */
export function publicationMarkerLive(request: SpecChangeRequest): boolean {
  const at = request.approvalInProgressAt;
  if (typeof at !== 'number') return false;
  if (Math.floor(Date.now() / 1000) - at > SPEC_PUBLICATION_LEASE_SECONDS) return false;
  if (typeof request.approvalOwner !== 'string' || typeof request.approvalOwnerPid !== 'number'
    || !request.approvalOwnerHost) return false;
  if (request.approvalOwnerHost !== LOCK_HOST) return true;
  return pidAlive(request.approvalOwnerPid);
}

/**
 * Refuse mutations to a spec-change request while its approval is publishing
 * or finalizing. A publication marks the request while it runs, and the active
 * revision it publishes names the request before finalization closes the task.
 * Closing or withdrawing the request in that window would lose the metadata the
 * approval needs to finish, even though the new spec revision is already live.
 */
export async function assertSpecChangeRequestMutable(
  project: string,
  taskId: string,
  metadata: Record<string, any>,
  updates?: Record<string, any>,
  ctx?: { specChangeNonDoneClose?: boolean },
): Promise<void> {
  if (!isSpecChangeRequestTask(metadata)) return;
  const request = metadata.spec_change_request;
  if (metadata.status === 'complete') {
    // A completed publication records its result. Refuse late writes that
    // would overwrite those spec fields or reclassify the closure; ordinary
    // edits, repeated completion and reopening remain possible.
    if (updates?.spec_change_request !== undefined || updates?.spec_change_batch !== undefined
      || ctx?.specChangeNonDoneClose) {
      throw new SpecChangeRequestBusyError('This spec-change request is already complete; reopen it before changing it.');
    }
    return;
  }
  if (publicationMarkerLive(request)) {
    throw new SpecChangeRequestBusyError(
      'This spec-change request is being published; wait for the approval to finish before changing or closing it.',
    );
  }
  const active = await getActiveProjectSpec(project);
  if (active && active.requestId === taskId && active.parentRevisionId === request.revisionId) {
    // The revision is already recorded on the request (for example after a
    // crash between finalization and completion). Lifecycle changes such as
    // completion/reopening are allowed; rewriting the spec fields or
    // cancelling the request is not.
    if (request.publishedRevisionId === active.id) {
      if (updates?.spec_change_request === undefined && updates?.spec_change_batch === undefined) {
        if (ctx?.specChangeNonDoneClose) {
          throw new SpecChangeRequestBusyError(
            `Spec revision ${active.id} is already recorded for this request; close it as done, not cancelled/duplicate/superseded.`,
          );
        }
        return;
      }
      throw new SpecChangeRequestBusyError(
        `Spec revision ${active.id} is already recorded for this request; finish the request instead of rewriting its spec fields.`,
      );
    }
    throw new SpecChangeRequestBusyError(
      `Spec revision ${active.id} is already published for this request and the approval is still finalizing; finish or retry the approval instead of changing or closing the request.`,
    );
  }
}

/**
 * Completion guard for spec-change request tasks. The task's evidence is the
 * published revision that names it. A task status, memory or note is not
 * publication and cannot substitute for the revision.
 */
export async function assertSpecChangeRequestCompletionAllowed(
  project: string,
  metadata: Record<string, any>,
): Promise<void> {
  if (!isSpecChangeRequestTask(metadata)) return;
  const request = metadata.spec_change_request;
  const batch = metadata.spec_change_batch;
  if (batch && typeof batch === 'object' && batch.target === 'baseline') {
    const approvalId = typeof batch.baselineApprovalId === 'string' ? batch.baselineApprovalId.trim() : '';
    if (!approvalId) {
      throw new TaskSpecChangeError('A baseline spec-change batch can be completed only after a person approves its proposed baseline change.');
    }
    const [approval] = await getDocumentsByIds(project, [approvalId]).catch(() => []);
    if (!approval || approval.metadata?.type !== BASELINE_SPEC_APPROVAL_TYPE || approval.metadata?.batch_id !== metadata.id) {
      throw new TaskSpecChangeError('The baseline approval record for this batch is missing or does not resolve it.');
    }
    return;
  }
  const revisionId = typeof request.publishedRevisionId === 'string' ? request.publishedRevisionId.trim() : '';
  if (!revisionId) throw new TaskSpecChangeError();
  const revision = await getProjectSpecRevision(project, revisionId).catch(() => null);
  if (!revision || revision.requestId !== String(metadata.id ?? '')) {
    throw new TaskSpecChangeError('The revision recorded on this spec-change request does not resolve this request.');
  }
  if (revision.parentRevisionId !== request.revisionId) {
    throw new TaskSpecChangeError('The published revision does not supersede the revision the spec-change request was opened against.');
  }
}
