/**
 * A bounded single-task "change" flow: a user-requested change that does not
 * need a workstream parent. Its idempotency key makes re-processing the same
 * prompt return the same durable task.
 */
import { withDocLock } from '../doc-lock.js';
import { createTaskWithMetadata, type TaskPriority } from '../tasks/create.js';
import { listTasks } from '../tasks/list.js';
import { isTaskClosed } from '../tasks/status.js';

export interface ChangeFlowOptions {
  collection: string;
  title: string;
  key?: string;
  request?: string;
  notes?: string;
  priority?: TaskPriority;
  tags?: string[];
  value: string;
  acceptance: string;
  size_hint: string;
  non_goals?: string;
  createdBySession?: string;
  createdByActor?: string;
}

export interface EnsuredChangeFlow {
  taskId: string;
  collection: string;
  title: string;
  created: boolean;
}

const clipTitle = (s: string, max = 140): string => {
  const clean = s.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};

export async function ensureChangeFlow(options: ChangeFlowOptions): Promise<EnsuredChangeFlow> {
  const title = clipTitle(options.title);
  if (!title) throw new Error('a change flow needs a title');
  const run = async (): Promise<EnsuredChangeFlow> => {
    if (options.key) {
      const all = await listTasks({ collection: options.collection, includeComplete: true, includeUpcoming: true });
      const matches = all.filter(t =>
        t.metadata.flow_kind === 'change' && t.metadata.flow_key === options.key);
      const existing = matches.find(t => !isTaskClosed(t.metadata))
        ?? matches.sort((a, b) => Number(b.metadata.created_at ?? 0) - Number(a.metadata.created_at ?? 0))[0];
      if (existing) {
        return { taskId: existing.id, collection: existing.collection, title: existing.title, created: false };
      }
    }
    const notes = [
      options.notes?.trim(),
      options.request?.trim() ? `Request:\n${options.request.trim().slice(0, 1200)}` : '',
    ].filter(Boolean).join('\n\n');
    const made = await createTaskWithMetadata(title, {
      status: 'pending',
      priority: options.priority ?? 'medium',
      flow_kind: 'change',
      ...(options.key ? { flow_key: options.key } : {}),
      value: options.value,
      acceptance: options.acceptance,
      non_goals: options.non_goals,
      size_hint: options.size_hint,
      tags: ['flow', 'change', ...(options.tags ?? [])],
      notes,
      created_by_session: options.createdBySession,
      created_by_actor: options.createdByActor ?? 'flow',
    }, options.collection);
    return {
      taskId: made.id,
      collection: made.collection,
      title: made.created ? title : (made.existing?.title ?? title),
      created: made.created,
    };
  };
  return options.key
    ? withDocLock(options.collection, `__flow_key__:${options.key}`, run)
    : run();
}
