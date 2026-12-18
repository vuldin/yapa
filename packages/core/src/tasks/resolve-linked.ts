/**
 * When a task completes as done, the open findings that led to it are
 * resolved with disposition `task` pointing at it (vuldin-770): completing
 * the task that fixed something used to leave the finding that reported it
 * open, so recall and the findings backlog kept presenting a fixed problem as
 * current. Only findings linked to the task (its `memory_ids` or `waits_on`)
 * and recorded before work on it started are resolved: findings recorded
 * while the task was worked, or with its completion, describe what the work
 * found and keep their own status.
 *
 * @module @yapa/core/tasks/resolve-linked
 */
import { metadataList } from '../metadata-adapter.js';
import { getDocumentsByFilter, getDocumentsByIds } from '../store/index.js';
import { updateMemory } from '../memory/update.js';

export async function resolveLinkedFindings(
  task: { id: string; collection: string; metadata: Record<string, any> },
  exclude: readonly string[] = [],
): Promise<string[]> {
  const startedAt = Number(task.metadata.started_at) || Number(task.metadata.created_at) || 0;
  const ids = [...new Set([...metadataList(task.metadata.memory_ids), ...metadataList(task.metadata.waits_on)])]
    .filter(id => id.startsWith('mem-') && !exclude.includes(id));
  const resolved: string[] = [];
  for (const id of ids) {
    try {
      let [doc] = await getDocumentsByIds(task.collection, [id]);
      if (!doc) [doc] = await getDocumentsByFilter(task.collection, { parent_id: id }, 1);
      const m = doc?.metadata;
      if (!m || m.kind !== 'finding' || m.status !== 'open' || m.archived === true) continue;
      if (!(Number(m.created_at) > 0 && Number(m.created_at) <= startedAt)) continue;
      await updateMemory(id, { status: 'resolved', disposition: 'task', disposition_ids: [task.id] }, task.collection);
      resolved.push(id);
    } catch {
      // Best effort: the task's completion stands.
    }
  }
  return resolved;
}
