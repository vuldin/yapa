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

const FIELD_LABEL_KEYS: Record<string, string> = {
  value: 'tasks.detail.value',
  acceptance: 'tasks.detail.acceptance',
  size_hint: 'tasks.detail.sizeHint',
  non_goals: 'tasks.detail.nonGoals',
  hypothesis: 'tasks.detail.hypothesis',
  discard_criteria: 'tasks.detail.discardCriteria',
};

/** Localized label for a definition-of-ready field key. */
export function taskFieldLabel(field: string, t: Translate): string {
  const key = FIELD_LABEL_KEYS[field];
  return key ? translated(t, key, field) : field;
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
      ? ` · ${translated(t, `taskStatus.${link.status}`, link.status)}${link.paused ? translated(t, 'tasks.detail.pausedSuffix', ' (blocked)') : ''}`
      : '';
    return `${link.title} (${link.id}${status})`;
  };
  const linkedMemoryIds = new Set((task.linkedMemories ?? []).map(memory => memory.id));
  const waitingOn = new Set(task.waitsOn ?? []);

  add('id', 'tasks.detail.id', task.id);
  add('collection', 'tasks.detail.collection', collection);
  add('status', 'tasks.detail.status', `${translated(t, `taskStatus.${task.status}`, task.status)}${task.paused ? translated(t, 'tasks.detail.pausedSuffix', ' (blocked)') : ''}`);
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
  add('value', 'tasks.detail.value', task.value);
  add('acceptance', 'tasks.detail.acceptance', task.acceptance);
  add('sizeHint', 'tasks.detail.sizeHint', task.sizeHint);
  add('nonGoals', 'tasks.detail.nonGoals', task.nonGoals);
  add('taskType', 'tasks.detail.taskType', task.taskType);
  add('hypothesis', 'tasks.detail.hypothesis', task.hypothesis);
  add('discardCriteria', 'tasks.detail.discardCriteria', task.discardCriteria);
  add('missingDefinitionOfReady', 'tasks.detail.missingReady',
    task.missingDefinitionOfReady?.length
      ? task.missingDefinitionOfReady.map(field => taskFieldLabel(field, t)).join(', ')
      : undefined);
  add('specRevision', 'tasks.detail.specRevision', task.specAdmission?.revision);
  if (task.specUnavailable) {
    const source = task.specUnavailable.source === 'spec-head'
      ? translated(t, 'tasks.detail.specSourceHead', 'project spec head')
      : translated(t, 'tasks.detail.specSourceActive', 'active spec revision');
    add('specUnavailable', 'tasks.detail.specUnavailable',
      t('tasks.detail.specUnavailableValue', { source, reason: task.specUnavailable.reason }));
  }
  if (task.specAdmission?.legacy) {
    add('specLegacy', 'tasks.detail.specLegacy',
      translated(t, 'tasks.detail.specLegacyValue', "Pending task created before the project's first spec copy; it needs a spec check before work starts."));
  }
  if (task.specCheck) {
    const clauseText = (clause: string): string => {
      const by = task.specCheck?.overrides?.find(entry => entry.clause === clause)?.by;
      return by?.length ? `${clause} (overridden by ${by.join(', ')})` : clause;
    };
    const clauses = task.specCheck.clauses.map(clauseText).join(', ');
    const revise = task.specCheck.revise?.length
      ? ` · revise ${task.specCheck.revise.map(clauseText).join(', ')}`
      : '';
    const outcome = task.specCheck.outcome === 'defect-fix'
      ? translated(t, 'tasks.detail.specFix', 'fix (defect-fix)')
      : task.specCheck.outcome;
    add('specCheck', 'tasks.detail.specCheck',
      `${outcome} · ${task.specCheck.revision} · ${clauses}${revise}`
      + (task.specCheck.rationale ? ` — ${task.specCheck.rationale}` : ''));
  } else if (task.specAdmission?.applicable && !task.specUnavailable) {
    add('specCheck', 'tasks.detail.specCheck', task.specAdmission.reason ?? translated(t, 'tasks.detail.specCheckMissing', 'none'));
  }
  if (task.specGate) {
    const next = translated(
      t,
      task.specGate.nextActor === 'human' ? 'tasks.detail.specNextHuman' : 'tasks.detail.specNextAgent',
      task.specGate.nextActor === 'human' ? 'next: human' : 'next: agent',
    );
    add('specGate', 'tasks.detail.specGate',
      `${task.specGate.kind} · ${next}${task.specGate.target ? ` · ${task.specGate.target}` : ''} · ${task.specGate.reason}`);
  }
  if (task.specChangeRequest) {
    const request = task.specChangeRequest;
    const requestTarget = request.targetText ?? (request.target === 'baseline'
      ? 'the default spec every new project copies'
      : request.target?.startsWith('project:')
        ? `${request.target.slice('project:'.length)}'s own spec`
        : 'an unrecorded target');
    add('specChangeRequest', 'tasks.detail.specChangeRequest',
      t('tasks.detail.specRequest', {
        target: requestTarget,
        clauses: request.clauses.join(', '),
        revision: request.revisionId,
      })
      + (request.publishedRevisionId
        ? ` · ${t('tasks.detail.specPublished', { revision: request.publishedRevisionId })}`
        : ''));
  }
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
  add('parent', 'tasks.detail.parent', task.parentId ? linkedTask(task.parentId, 'blocks') : undefined);
  add('dependsOn', 'tasks.detail.dependsOn',
    task.dependsOn?.map(id => linkedTask(id, 'dependsOn')).join(', '));
  add('blocks', 'tasks.detail.blocks',
    task.blocks?.map(id => linkedTask(id, 'blocks')).join(', '));
  add('waitsOn', 'tasks.detail.waitsOn',
    task.waitsOn?.filter(id => !linkedMemoryIds.has(id)).map(id => linkedTask(id, 'waitsOn')).join(', '));
  add('blockedReason', 'tasks.detail.blockedReason', task.blockedReason);
  add('blockedNextActor', 'tasks.detail.blockedNextActor', task.blockedNextActor);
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
  const how = task.program
    ? `It is a parent task, so it is not claimed: it is now this session's scope. Work its child tasks one at a time (yapa_task_next offers its children that no other session holds; YAPA claims each one as you work it). Make sure its children cover all of its acceptance. The parent completes when every child is closed.`
    : 'The task is now claimed for this session. Work on it, run the relevant checks, then record the outcome and what you learned with YAPA.';
  return [
    `The user approved starting YAPA task "${task.title}" (${task.id})${where}.`,
    how,
    '',
    'Current task details:',
    ...lines.map(line => `- ${line.label}: ${line.value}`),
  ].join('\n');
}

/**
 * The standalone prompt for reviewing an intake task. It deliberately carries
 * no task title or notes (the agent reads those from YAPA) and avoids task
 * continuation wording that the supervisor would treat as a work prompt.
 */
export function taskReviewPrompt(taskId: string): string {
  return [
    `This is a refinement request for the proposed YAPA task ${taskId}. It is not a request to execute the task. Keep it in intake and do not move it to ready, in_progress, or any other stage; the user accepts or rejects intake tasks from the task pop-up.`,
    '',
    'Use the YAPA tools to read the task (call yapa_task_list with its id). Then help the user edit the task details in this session: the definition-of-ready fields (value, acceptance, size_hint, and non_goals when relevant), experiment details (hypothesis and discard_criteria), notes, tags, dependencies, or any other field the user wants to change.',
    '',
    'If required or requested fields are missing or unclear, present all recommended answers in one pass and ask the user to confirm or override them. Write confirmed edits with yapa_task_update while keeping the task in intake. Show the updated task details, then stop.',
    '',
    'Do not ask the user to accept or reject the task, and do not accept it into ready. Do not create a new task or goal for this review.',
  ].join('\n');
}

/** The same details after approval, with the claim and status now in effect. */
export function approvedTaskDetailLines(
  lines: readonly TaskDetailLine[],
  t: Translate,
  opts: { program?: boolean; status?: 'in_progress' | 'verifying' } = {},
): TaskDetailLine[] {
  // A parent is selected as the session's scope, not claimed or started:
  // its details stay as they are (vuldin-872).
  if (opts.program) return [...lines];
  const status = opts.status === 'verifying' ? t('taskStatus.verifying') : t('taskStatus.in_progress');
  return lines.map(line => {
    if (line.key === 'status') return { ...line, value: status };
    if (line.key === 'claim') return { ...line, value: t('tasks.start.claimedForSession') };
    return line;
  });
}
