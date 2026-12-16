/** Detail lines and the work prompt used by the panel's task-start approval card. */
import type { YapaTaskView } from '../status-types.js';
import { claimView, formatDate, formatSince, type Translate } from './format.js';

export interface TaskDetailLine {
  readonly key: string;
  readonly label: string;
  readonly value: string;
}

export interface TaskDetailOptions {
  originSessionTitle?: string;
}

function translated(t: Translate, key: string, fallback: string): string {
  const value = t(key);
  return value && value !== key ? value : fallback;
}

/** Every meaningful detail the panel holds for a task, in display order. */
export function taskDetailLines(
  task: YapaTaskView,
  collection: string | undefined,
  now: number,
  locale: string,
  t: Translate,
  options: TaskDetailOptions = {},
): TaskDetailLine[] {
  const lines: TaskDetailLine[] = [];
  const add = (key: string, labelKey: string, value: string | number | undefined): void => {
    if (value === undefined) return;
    const text = typeof value === 'string' ? value : String(value);
    if (!text) return;
    lines.push({ key, label: t(labelKey), value: text });
  };
  const linkedTask = (id: string, relation: 'dependsOn' | 'blocks' | 'waitsOn'): string => {
    const link = task.linkedTasks?.find(item => item.id === id && item.relation === relation);
    if (!link) return id;
    const status = link.status
      ? ` · ${translated(t, `taskStatus.${link.status}`, link.status)}`
      : '';
    return `${link.title} (${link.id}${status})`;
  };
  const linkedMemoryIds = new Set((task.linkedMemories ?? []).map(memory => memory.id));
  const waitingOn = new Set(task.waitsOn ?? []);

  add('id', 'tasks.detail.id', task.id);
  add('collection', 'tasks.detail.collection', collection);
  add('status', 'tasks.detail.status', translated(t, `taskStatus.${task.status}`, task.status));
  add('priority', 'tasks.detail.priority', task.priority
    ? translated(t, `priority.${task.priority}`, task.priority)
    : undefined);
  if (task.dueDate !== undefined) {
    const due = formatDate(task.dueDate, now, locale);
    add('due', 'tasks.detail.due', task.dueDate < now
      ? t('tasks.overdue', { date: due })
      : due);
  }
  add('claim', 'tasks.detail.claim', task.claim && task.claim.kind !== 'none'
    ? claimView(task.claim, now, locale, t, true)
    : t('tasks.claim.unclaimed'));
  add('tags', 'tasks.detail.tags', task.tags?.join(', '));
  add('notes', 'tasks.detail.notes', task.notes);
  for (const memory of task.linkedMemories ?? []) {
    add(
      `memory:${memory.id}`,
      waitingOn.has(memory.id) ? 'tasks.detail.waitsOn' : 'tasks.detail.relatedContext',
      memory.content,
    );
  }
  add('createdBySession', 'tasks.detail.createdBySession', options.originSessionTitle ?? task.createdBySession);
  add('createdByActor', 'tasks.detail.createdByActor', task.createdByActor);
  add('dependsOn', 'tasks.detail.dependsOn',
    task.dependsOn?.map(id => linkedTask(id, 'dependsOn')).join(', '));
  add('blocks', 'tasks.detail.blocks',
    task.blocks?.map(id => linkedTask(id, 'blocks')).join(', '));
  add('waitsOn', 'tasks.detail.waitsOn',
    task.waitsOn?.filter(id => !linkedMemoryIds.has(id)).map(id => linkedTask(id, 'waitsOn')).join(', '));
  add('blockedReason', 'tasks.detail.blockedReason', task.blockedReason);
  if (task.recurrence) {
    const parts = [task.recurrence.pattern];
    if (task.recurrence.interval !== undefined) {
      parts.push(t('tasks.detail.recurrenceEvery', { count: task.recurrence.interval }));
    }
    if (task.recurrence.timezone) parts.push(task.recurrence.timezone);
    add('recurrence', 'tasks.detail.recurrence', parts.join(', '));
  }
  if (task.reviewedAt !== undefined) {
    add('reviewedAt', 'tasks.detail.reviewedAt', formatDate(task.reviewedAt, now, locale));
  }
  add('verifiedCommit', 'tasks.detail.verifiedCommit', task.verifiedCommit);
  add('claimScope', 'tasks.detail.claimScope', task.claimScope?.join(', '));
  if (task.durationMinutes !== undefined) {
    add('durationMinutes', 'tasks.detail.duration', t('tasks.detail.minutes', { count: task.durationMinutes }));
  }
  if (task.createdAt !== undefined) {
    add('createdAt', 'tasks.detail.createdAt', formatSince(task.createdAt, now, locale));
  }
  if (task.updatedAt !== undefined) {
    add('updatedAt', 'tasks.detail.updatedAt', formatSince(task.updatedAt, now, locale));
  }
  return lines;
}

/** The work prompt sent only after the user has approved the start in the panel. */
export function taskStartPrompt(
  task: YapaTaskView,
  collection: string | undefined,
  lines: readonly TaskDetailLine[],
): string {
  const where = collection ? ` in ${collection}` : '';
  return [
    `The user approved starting YAPA task "${task.title}" (${task.id})${where}.`,
    'The task is now claimed for this session. Work on it, run the relevant checks, then record the outcome and what you learned with YAPA.',
    '',
    'Current task details:',
    ...lines.map(line => `- ${line.label}: ${line.value}`),
  ].join('\n');
}

/**
 * The standalone prompt for reviewing a proposed task. It deliberately carries
 * no task title or notes (the agent reads those from YAPA) and avoids task
 * continuation wording that the supervisor would treat as a work prompt.
 */
export function taskReviewPrompt(taskId: string): string {
  return [
    `This is a guided acceptance review for the proposed YAPA task ${taskId}. It is not a request to execute the task. Keep its status proposed and do not set in_progress or act on it.`,
    '',
    'Use the YAPA tools to read the task (call yapa_task_list with its id). Then explain to the user, in plain language, what the task is, why it is needed, and what it covers.',
    '',
    'Ask the user to accept or reject the task. If at any point the user rejects it, close it as cancelled with yapa_task_close; their reason is optional, so use "Rejected at task review" when they give none. If the user does not answer or stops partway, leave it proposed.',
    '',
    'If the user accepts, go to the next step. The task still stays proposed.',
    '',
    'Identify which definition-of-ready answers are missing: value, acceptance, size_hint, non_goals when relevant, and hypothesis/discard_criteria for an experiment. Use any answers already on the task and ask only about missing or unclear required fields. Present all the missing answers in one pass, with a recommended answer for each. The user can override or edit any recommendation. As the user confirms fields, write the confirmed answers to the task with yapa_task_update, keeping status proposed. The user\'s answers become the defaults for those fields; they can ask to correct anything at any time.',
    '',
    'When all required fields are confirmed, show the full definition of ready and ask for a final confirmation to move the task to pending. Only after that confirmation, set status pending with yapa_task_update. Then stop and do not act on the task. Do not create a new task or goal for this review.',
  ].join('\n');
}

/** The same details after approval, with the claim and status now in effect. */
export function approvedTaskDetailLines(
  lines: readonly TaskDetailLine[],
  t: Translate,
): TaskDetailLine[] {
  return lines.map(line => {
    if (line.key === 'status') return { ...line, value: t('taskStatus.in_progress') };
    if (line.key === 'claim') return { ...line, value: t('tasks.start.claimedForSession') };
    return line;
  });
}
