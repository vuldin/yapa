/**
 * Due-task → schedule bridging: yapa tasks are durable but passive; DSH
 * schedule entries actively wake the session. When a task with a due date is
 * created (or its due date updated) from a live agent, register a
 * `schedule_create` reminder so the task pings the session when due.
 *
 * Implemented as a `tools/post-execute` observer so it can't change tool
 * outcomes; failures (schedule plugin absent, non-root agent) are silent.
 *
 * @module yapa/schedule-bridge
 */
import type { Context } from '@deepseek-ai/cordis';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import { parseRelativeDate } from '@yapa/core';
import type { ResolvedConfig } from './config.js';

/** schedule_create's title bound; longer task titles are shortened for the reminder. */
const MAX_SCHEDULE_TITLE = 120;

/** Mint a call id for a plugin-initiated tool dispatch. */
function mintCallId(): ReturnType<typeof ToolCallId> {
  return ToolCallId(`yapa-bridge-${crypto.randomUUID()}`);
}

/** The reminder title: the task's title when known, bounded to what schedule_create accepts. */
function scheduleTitle(taskId: string, title: string | undefined): string {
  const name = title?.replace(/\s+/g, ' ').trim();
  const text = name ? `YAPA task due: ${name}` : `YAPA task ${taskId} is due`;
  if (text.length <= MAX_SCHEDULE_TITLE) return text;
  // Leave room for the ellipsis and never cut a surrogate pair in half.
  let cut = text.slice(0, MAX_SCHEDULE_TITLE - 1);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut}…`;
}

/** A one-shot RRULE at the task's due time, in the format schedule_create requires. */
function oneShotRrule(dueSeconds: number): string {
  const stamp = new Date(dueSeconds * 1000).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  return `DTSTART:${stamp}\nRRULE:FREQ=DAILY;COUNT=1`;
}

export function registerScheduleBridge(ctx: Context, getResolved: () => ResolvedConfig): void {
  // `tools/result` is emit-mode: listeners return nothing. Fire-and-forget.
  ctx.on('tools/result', (exec, result) => {
    void (async () => {
      try {
        if (!getResolved().scheduleBridge) return;
        if (result.isError) return;
        const agent = exec.agent;
        if (!agent) return;

        // Only due-dated task mutations bridge.
        let taskId: string | undefined;
        let dueSeconds: number | undefined;
        let title: string | undefined;
        if (exec.name === 'yapa_task_create') {
          const value = (result as { value?: { id?: string; title?: string; due_date?: number } }).value;
          taskId = value?.id;
          title = value?.title;
          dueSeconds = value?.due_date;
        } else if (exec.name === 'yapa_task_update') {
          const args = exec.arguments as { id?: string; due?: string };
          taskId = args.id;
          if (args.due) dueSeconds = parseRelativeDate(args.due) ?? undefined;
        }
        if (!taskId || !dueSeconds) return;
        if (dueSeconds * 1000 <= Date.now()) return; // already past — nothing to wake for

        // Schedule tools mount per root-agent scope; absent plugin → skip.
        if (!ctx.tools.get('schedule_create', agent)) return;

        const prompt = `YAPA task ${taskId} is due${title ? `: ${title}` : ''}. Check it with yapa_task_list({ id }) and nudge or act as appropriate.`;
        await ctx.tools.execute({
          calls: [{
            type: 'tool-call',
            id: mintCallId(),
            name: 'schedule_create',
            arguments: JSON.stringify({
              title: scheduleTitle(taskId, title),
              prompt,
              rrule: oneShotRrule(dueSeconds),
              target: 'this_session',
            }),
          }],
          agent,
          signal: AbortSignal.timeout(10_000),
        });
      } catch {
        // Bridging is best-effort; never disturb the owning tool call.
      }
    })();
  });
}
