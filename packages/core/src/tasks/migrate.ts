/**
 * One-time data migration for the pre-stage task model.
 *
 * Older YAPA stored `blocked` as a lifecycle status. The stage model keeps the
 * task at its lifecycle stage and records the pause as an attribute. This
 * migration rewrites only those legacy rows, inferring the stage from what the
 * task had already done (verifying if verifying_at, in_progress if started_at,
 * else ready only when a definition of ready was complete; an ambiguous row
 * stays in intake), and is idempotent.
 * It is not a cleanup sweep and is never run on a timer.
 */
import { getDocumentsByIds, getDocumentsByFilter, listCollections, patchDocument } from '../store/index.js';
import { withDocLock } from '../doc-lock.js';
import { taskStageOf, storedStatusForStage } from './status.js';

export interface LegacyTaskMigrationEntry {
  id: string;
  collection: string;
  from: 'blocked';
  stage: string;
  status: string;
}

export interface LegacyTaskMigrationResult {
  applied: boolean;
  scanned: number;
  entries: LegacyTaskMigrationEntry[];
}

/**
 * Convert legacy `blocked` task rows to their inferred stage plus `paused: true`.
 * Dry run by default; pass `apply: true` to write. Idempotent: migrated rows are
 * no longer legacy, and a second run finds nothing.
 */
export async function migrateLegacyTaskStages(options: {
  collection?: string;
  apply?: boolean;
  now?: number;
} = {}): Promise<LegacyTaskMigrationResult> {
  const names = options.collection ? [options.collection] : (await listCollections()).map(c => c.name);
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const entries: LegacyTaskMigrationEntry[] = [];
  let scanned = 0;
  for (const collection of names) {
    const tasks = await getDocumentsByFilter(collection, { type: 'task', status: 'blocked' }, Number.MAX_SAFE_INTEGER);
    for (const task of tasks) {
      if (task.metadata?.type !== 'task' || task.metadata.status !== 'blocked') continue;
      scanned++;
      const stage = taskStageOf(task.metadata);
      const status = storedStatusForStage(stage);
      entries.push({ id: task.id, collection, from: 'blocked', stage, status });
      if (!options.apply) continue;
      await withDocLock(collection, task.id, async () => {
        const [current] = await getDocumentsByIds(collection, [task.id]);
        if (!current || current.metadata?.status !== 'blocked') return;
        const currentStage = taskStageOf(current.metadata);
        const nextActor = current.metadata.blockedNextActor === 'agent' || current.metadata.blockedNextActor === 'human'
          ? current.metadata.blockedNextActor
          : 'human';
        await patchDocument(collection, task.id, {
          status: storedStatusForStage(currentStage),
          paused: true,
          blockedNextActor: nextActor,
          blocked_at: Number(current.metadata.blocked_at) || now,
          updated_at: now,
          is_synced: false,
        });
      });
    }
  }
  return { applied: options.apply === true, scanned, entries };
}
