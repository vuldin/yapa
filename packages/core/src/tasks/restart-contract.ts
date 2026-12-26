/**
 * Structural contract for YAPA's post-merge restart/verification gate.
 *
 * The child task carries a top-level `restart_verification` marker written by
 * YAPA's task-creation API. This is not a user-settable tag: the task tools do
 * not accept it, so an ordinary task cannot claim the spec exemption or be
 * selected by the host verifier merely by choosing its tags.
 */
export const RESTART_VERIFY_TAG = 'restart-verify';
export const RESTART_MERGE_PREFIX = 'restart-merge:';
export const RESTART_TASK_PREFIX = 'restart-task:';

export interface RestartVerificationMarker {
  /** The merged code task this gate belongs to. */
  target_task_id: string;
  /** The verified merge commit the loaded build must contain. */
  merge_commit: string;
  created_at?: number;
  /** Set only by the DSH host startup verifier when it closes the gate. */
  verified_at?: number;
  verified_by?: string;
}

export function restartVerificationMarker(
  metadata: Record<string, any> | undefined | null,
): RestartVerificationMarker | undefined {
  const marker = metadata?.restart_verification;
  if (!marker || typeof marker !== 'object') return undefined;
  if (typeof marker.target_task_id !== 'string' || !marker.target_task_id.trim()) return undefined;
  if (typeof marker.merge_commit !== 'string' || !marker.merge_commit.trim()) return undefined;
  return marker as RestartVerificationMarker;
}

export function isRestartVerificationTask(metadata: Record<string, any> | undefined | null): boolean {
  return restartVerificationMarker(metadata) !== undefined;
}

export function restartVerificationTags(targetTaskId: string, mergeCommit: string): string[] {
  return [RESTART_VERIFY_TAG, `${RESTART_MERGE_PREFIX}${mergeCommit}`, `${RESTART_TASK_PREFIX}${targetTaskId}`];
}
