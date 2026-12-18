import { isSpecChangeRequestTask } from './admission.js';
import { getProjectSpecRevision } from './store.js';

/** A spec-change request was completed without publishing the revision it asked for. */
export class TaskSpecChangeError extends Error {
  readonly code = 'task_spec_change';
  constructor(message = 'A spec-change request can be completed only after its new project spec revision is published.') {
    super(message);
    this.name = 'TaskSpecChangeError';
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
