import { createHash } from 'node:crypto';
import { metadataList } from '../metadata-adapter.js';

/**
 * The task fields a spec check describes. Changing any of them after the check
 * was recorded makes that check describe a different task (vuldin-743).
 */
export const SPEC_ASSESSMENT_UPDATE_FIELDS = ['value', 'acceptance', 'non_goals', 'notes', 'priority', 'task_type', 'tags'] as const;

/**
 * Fingerprint of a task's assessed content (title plus SPEC_ASSESSMENT_UPDATE_FIELDS),
 * stored beside its spec check as `spec_checked_content`.
 */
export function specContentHash(title: string, metadata: Record<string, any>): string {
  const fields = SPEC_ASSESSMENT_UPDATE_FIELDS.map(k => {
    const v = metadata[k];
    if (k === 'tags') return [...metadataList(v)].sort();
    return v == null ? '' : String(v);
  });
  return createHash('sha256').update(JSON.stringify([title ?? '', ...fields])).digest('hex').slice(0, 16);
}

/**
 * Was the task's content edited since its spec check was recorded? Unknown
 * (a check recorded before the fingerprint existed) counts as unchanged, so
 * old tasks are not all re-assessed at once.
 */
export function specContentDrifted(title: string, metadata: Record<string, any>): boolean {
  const recorded = metadata.spec_checked_content;
  if (typeof recorded !== 'string' || !recorded || metadata.spec_check == null) return false;
  return recorded !== specContentHash(title, metadata);
}
