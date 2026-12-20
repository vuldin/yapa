/**
 * Response capture: judges every completed turn for durable knowledge and
 * stores it autonomously — closing the gap where agent-side capture ("call
 * yapa_memory_store when a trigger fires") depends on the model remembering.
 *
 * Mechanics: `session/event` is the harness's durable-event firehose. We
 * buffer the turn's direct human prompt and the assistant's visible text
 * (`assistant/message` text blocks; reasoning/tool-call blocks excluded), and
 * at `turn/end` run ONE extraction call through the aux LLM route
 * (curation/provider → llm-bridge → ctx.llm). Candidates then go through
 * retrieve-then-decide against the collection: near neighbors (cosine gate)
 * are presented to the conservative resolver, which decides skip / add /
 * supersede — so a CHANGED fact updates the stale memory instead of being
 * lost to dedup, and an agent-side yapa_memory_store mid-turn still dedupes
 * to a skip (its store lands before turn/end).
 *
 * Auto-captured memories are deliberately weaker than agent-curated ones:
 * salience clamped to the core CAPTURE_MAX_SALIENCE setting, tagged `auto-capture`, carrying
 * provenance metadata (session id, turn, prompt version). The next prompt's
 * injection notes the capture for visibility (`takeCaptureNotice`).
 *
 * Everything here is async and fail-open: extraction runs off the event
 * dispatch path, and any failure degrades to a stderr log, never a blocked
 * turn. Capture is always on; the core RESPONSE_CAPTURE environment override
 * remains only as an internal test/debug switch.
 *
 * @module yapa/response-capture
 */
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-session';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import {
  captureTurn as coreCaptureTurn,
  createTask,
  extractMemories,
  extractTurn,
  queryDocuments,
  resolveConflict,
  storeMemory,
  type DeferredCaptureTask,
} from '@yapa/core';
import { detectCollection } from './injector.js';
import type { ResolvedConfig } from './config.js';
import type { TaskSupervisor } from './task-supervisor.js';

const log = (msg: string) => process.stderr.write(`[yapa] ${msg}\n`);

interface TurnBuffer {
  /** Turn number currently accumulating (from turn/start). */
  turn: number;
  /** Latest direct human prompt text claimed this turn. */
  userText: string;
  /** Assistant visible-text parts, in arrival order. */
  assistantParts: string[];
}

/** One-line visibility notices, consumed by the next injection for that session. */
const captureNotices = new Map<string, string>();

/** In-flight capture pipelines, so tests (and disposal) can drain them. */
const pendingCaptures = new Set<Promise<void>>();

/** Resolve when every in-flight capture has settled. */
export function whenCapturesIdle(): Promise<void> {
  return Promise.allSettled([...pendingCaptures]).then(() => undefined);
}

/**
 * Take (and clear) the pending auto-capture notice for a session. The
 * injector calls this while assembling its context message.
 */
export function takeCaptureNotice(sessionId: string): string | undefined {
  const notice = captureNotices.get(sessionId);
  if (notice !== undefined) captureNotices.delete(sessionId);
  return notice;
}

/** Extract visible text from an assistant message's content blocks. */
function assistantText(message: { content?: readonly { type?: string; text?: string }[] }): string {
  return (message.content ?? [])
    .filter(b => b.type === 'text' && b.text)
    .map(b => b.text!)
    .join('\n');
}

function parentAgentFor(ctx: Context, parentSessionId: string): any | undefined {
  const context = ctx as any;
  const agents = (typeof context.get === 'function' ? context.get('agents') : undefined) ?? context.agents;
  return agents?.get?.(parentSessionId);
}

function parentTaskNotification(
  childSessionId: string,
  collection: string,
  tasks: readonly DeferredCaptureTask[],
): string {
  const lines = [
    `YAPA capture: subagent ${childSessionId} found ${tasks.length} follow-up task candidate${tasks.length === 1 ? '' : 's'} that were not created automatically (session workspace ${collection}).`,
    'Create any that are not already tracked with yapa_task_create, without claiming or starting them:',
    '- For standard, clearly acceptable work where the required fields below are present, pass status: pending (ready) with the suggested value, acceptance and size_hint; if any required field is missing, use status: proposed instead.',
    '- Use status: proposed only when the task genuinely needs review or a decision. Add needs-human only when a person must act (for example an external merge, restart, approval, spend or delete); otherwise keep it off.',
    '- A task belongs to the workspace whose work it is, not automatically this parent session\'s workspace. If a candidate names a different collection below, pass that collection explicitly; if its tasks are not readable from this session, record the likely overlap in the new task\'s notes. Ask the user when ownership is ambiguous.',
    '',
    ...tasks.flatMap((task, index) => [
      `${index + 1}. ${task.title}`,
      ...(task.collection ? [`   Collection: ${task.collection}`] : []),
      ...(task.priority ? [`   Priority: ${task.priority}`] : []),
      `   Tags: ${task.tags.join(', ')}`,
      ...(task.value ? [`   Value: ${task.value}`] : []),
      ...(task.acceptance ? [`   Acceptance: ${task.acceptance}`] : []),
      ...(task.size_hint ? [`   Size hint: ${task.size_hint}`] : []),
      ...(task.non_goals ? [`   Non-goals: ${task.non_goals}`] : []),
      ...(task.task_type === 'experiment' ? [`   Type: experiment`] : []),
      ...(task.hypothesis ? [`   Hypothesis: ${task.hypothesis}`] : []),
      ...(task.discard_criteria ? [`   Discard criteria: ${task.discard_criteria}`] : []),
      '   Notes:',
      ...task.notes.split('\n').map(line => `   ${line}`),
      '',
    ]),
  ];
  return lines.join('\n').trim();
}

function notifyParentOfDeferredTasks(
  ctx: Context,
  parentSessionId: string | undefined,
  childSessionId: string,
  collection: string,
  tasks: readonly DeferredCaptureTask[],
): void {
  if (!parentSessionId) {
    log(`Subagent ${childSessionId} deferred ${tasks.length} task candidate(s), but it has no parent session to notify`);
    return;
  }
  const parent = parentAgentFor(ctx, parentSessionId);
  if (!parent || typeof parent.steer !== 'function') {
    log(`Subagent ${childSessionId} deferred ${tasks.length} task candidate(s), but parent session ${parentSessionId} is not live`);
    return;
  }
  try {
    parent.steer(createUserMessage({
      content: [{ type: 'text', text: parentTaskNotification(childSessionId, collection, tasks) }],
      source: { kind: 'yapa', form: 'recall' },
    }));
  } catch (e) {
    log(`Could not notify parent session ${parentSessionId} about ${tasks.length} deferred task candidate(s): ${e}`);
  }
}

export function registerResponseCapture(ctx: Context, getResolved: () => ResolvedConfig, supervisor?: TaskSupervisor): void {
  const buffers = new Map<string, TurnBuffer>();

  ctx.on('session/disposed', session => {
    buffers.delete(session.id);
    captureNotices.delete(session.id);
  });

  ctx.on('session/event', (session, event) => {
    const resolved = getResolved();
    if (!resolved.core.RESPONSE_CAPTURE) return;

    try {
      if (event.type === 'turn/start') {
        buffers.set(session.id, {
          turn: (event.data as { turn: number }).turn,
          userText: '',
          assistantParts: [],
        });
        return;
      }

      if (event.type === 'user/message') {
        // Only the direct human prompt — plugin-injected context, goal
        // rounds, and tool results are user-ROLE but not user-SOURCED.
        const msg = event.data as {
          source?: { kind?: string };
          content?: readonly { type?: string; text?: string }[];
        };
        if (msg.source?.kind !== 'user') return;
        const buffer = buffers.get(session.id);
        if (!buffer) return;
        buffer.userText = (msg.content ?? [])
          .filter(b => b.type === 'text' && b.text)
          .map(b => b.text!)
          .join('\n');
        return;
      }

      if (event.type === 'assistant/message') {
        const data = event.data as {
          message?: { content?: readonly { type?: string; text?: string }[] };
        };
        const text = data.message ? assistantText(data.message) : '';
        const buffer = buffers.get(session.id);
        if (buffer && text.trim()) buffer.assistantParts.push(text);
        return;
      }

      if (event.type === 'turn/end') {
        const data = event.data as { turn: number; reason?: { kind?: string } };
        if (data.reason?.kind === 'blocked') return; // never ran — nothing to judge
        const buffer = buffers.get(session.id);
        if (!buffer) return;
        buffers.delete(session.id);

        const userText = buffer.userText.trim();
        const assistantTextJoined = buffer.assistantParts.join('\n\n').trim();
        // Heuristic prefilter: skip trivial turns before spending an LLM call.
        if (!assistantTextJoined) return;
        if (userText.length + assistantTextJoined.length < resolved.captureMinChars) return;

        const run: Promise<void> = captureTurn(
          ctx,
          session.id,
          session.header.cwd,
          buffer.turn,
          userText,
          assistantTextJoined,
          resolved,
          supervisor,
          (() => {
            const header = session.header as { origin?: string; parentSession?: string };
            return header.origin === 'subagent' ? { parentSessionId: header.parentSession } : undefined;
          })(),
        ).catch(e => { log(`Response capture failed for session ${session.id} (non-fatal): ${e}`); });
        pendingCaptures.add(run);
        void run.finally(() => pendingCaptures.delete(run));
      }
    } catch (e) {
      // Fail open: capture must never break the event pipeline.
      log(`Response capture listener error (non-fatal): ${e}`);
    }
  });
}

async function captureTurn(
  ctx: Context,
  sessionId: string,
  cwd: string | undefined,
  turn: number,
  userText: string,
  assistantTextJoined: string,
  resolved: ResolvedConfig,
  supervisor?: TaskSupervisor,
  subagent?: { parentSessionId?: string },
): Promise<void> {
  const { collection } = await detectCollection(cwd);
  const workContext = supervisor ? await supervisor.workContext(sessionId, turn).catch(() => undefined) : undefined;
  // The pipeline lives in core (shared with the Claude Code Stop hook); pass
  // this module's bindings so the plugin's collaborators stay swappable.
  const result = await coreCaptureTurn(
    {
      collection, sessionId, turn, userText, assistantText: assistantTextJoined,
      ...(cwd ? { sessionFolder: cwd } : {}),
      ...(workContext ? { workContext } : {}),
    },
    {
      maxMemories: resolved.captureMaxMemories,
      maxSalience: resolved.core.CAPTURE_MAX_SALIENCE,
      dedupeDistance: resolved.core.CAPTURE_DEDUPE_DISTANCE,
      tasksEnabled: resolved.tasksEnabled,
      ...(subagent ? { deferTaskCreation: true } : {}),
      maxTasks: resolved.core.CAPTURE_MAX_TASKS,
      taskDedupeDistance: resolved.core.CAPTURE_TASK_DEDUPE_DISTANCE,
      ...(resolved.tasksEnabled && supervisor ? { trackWork: true } : {}),
    },
    { createTask, extractMemories, extractTurn, queryDocuments, resolveConflict, storeMemory, log },
  );
  if (result.notice) captureNotices.set(sessionId, result.notice);
  if (subagent && result.deferredTasks?.length) {
    notifyParentOfDeferredTasks(
      ctx,
      subagent.parentSessionId,
      sessionId,
      collection,
      result.deferredTasks,
    );
  }
}
