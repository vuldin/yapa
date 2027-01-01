/**
 * Always-on context injection: replaces the MCP install's Claude-Code hook
 * CLI (`session-start`, `user-prompt-submit`) with an `agent/pre-step`
 * waterfall listener.
 *
 * Why pre-step (not `system-prompt/assemble`): the loop assembles the prompt
 * BEFORE appending the turn's `user/message` events, so an assemble-time
 * listener cannot see the current prompt. `agent/pre-step` runs after the
 * inbox claim with the actual messages in hand — including the just-submitted
 * human prompt — and lets us splice an injected context message into the
 * durable batch (source `{kind: 'yapa', form: 'recall'}`).
 *
 * Every store call is fail-open: a storage failure degrades to no injected
 * context, never a blocked or failed step.
 *
 * @module yapa/injector
 */
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-agent';
// Loads the compaction event vocabulary into the session event map.
import type {} from '@deepseek-ai/dsh-compaction';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { UserMessage } from '@deepseek-ai/dsh-session';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import type { ContextFormed } from '@deepseek-ai/dsh-llm';
import type {} from '@deepseek-ai/dsh-llm/types';

// DSH 0.3 removed the shared catch-all `plugin` source kind: each producer
// declares its own. YAPA's injected context is durable session data, so the
// kind is registered here and survives resume. DSH 0.4 moved the LLM type maps
// to `@deepseek-ai/dsh-llm/types`; augment there so both map groups survive.
declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    yapa: { kind: 'yapa' } & ContextFormed;
    /** Synthetic messages built for an auxiliary LLM request (never persisted). */
    aux: { kind: 'aux' };
  }
}
import {
  CHARS_PER_TOKEN,
  recordImpact,
  recallMemory,
  recallReuseMatch,
  makeRecallReuseHit,
  listTasks,
  getTask,
  ensureRequiredSteps,
  describeCompletionSteps,
  taskStatusLabel,
  ensureProjectSpec,
  getProjectRules,
  projectRulesContextLines,
  listCollections,
  collectionSize,
  getConfig,
  getWorkstreamFlow,
  briefQuestionsFor,
  claimNote,
  claimSession,
  localClaimsFor,
  heartbeatIfDue,
  takeClaimNotices,
  waitingOn,
  captureDownLine,
  staleFindings,
  waitingLine,
  includesUser,
  includesMe,
  fenceWaiting,
  isRemoteLinked,
  domainOf,
  isSyncableCollection,
  shownKey,
  shownEarlierLine,
  splitShown,
  recallSnippet,
  type RecallResult,
  type RecallReuseHit,
} from '@yapa/core';
import type { ResolvedConfig } from './config.js';
import { takeCaptureNotice } from './response-capture.js';
import type { SessionWorktreeViewer } from './session-worktree.js';
import { detectCollection, ensureSessionScope, isDetectionStale, scopeFileVersion, scopeNotes, type CollectionDetection } from './scope.js';
import type { TaskSupervisor } from './task-supervisor.js';
import type { FlowStateViewer } from './flow-router.js';

interface AgentState {
  /** Cache of the detected collection for this agent's session. */
  detection?: CollectionDetection;
  /** The scope file version `detection` was made with. */
  scopeVersion?: string;
  /** An automatic workspace scope has been offered for this session once. */
  scopeEnsured?: boolean;
  /** The project collection whose spec provisioning was already attempted. */
  specEnsuredFor?: string;
  /** Recall hits already put in this session's context (core shownKey), until a compaction drops them. */
  recalled?: Set<string>;
  /** ID of the human message the last recall injection ran for. */
  recalledMessageId?: string;
  /** Recall hits shown in the context that a later assistant turn or tool call may visibly reuse. */
  pendingReuse?: RecallReuseHit[];
  /** Collections whose open tasks were already surfaced this session. */
  tasksSurfaced: Set<string>;
  /** Collections whose project rules were already surfaced this session. */
  rulesSurfaced?: Set<string>;
  /** "Waiting on you" is shown once per session. */
  waitingSurfaced?: boolean;
}

/** Extract text from a user message's content blocks. */
function messageText(message: UserMessage): string {
  return message.content
    .filter((b): b is { type: 'text'; text: string } => (b as { type?: string }).type === 'text')
    .map(b => b.text)
    .join('\n');
}

/**
 * Re-exported for the compaction/response capture modules (they only need the
 * collection string, never the ambiguity flag).
 */
export { detectCollection } from './scope.js';

/**
 * Register the pre-step injector. State is keyed by agent (== session) id and
 * dropped on session disposal; registration is effect-scoped to the plugin.
 */
export function registerInjector(
  ctx: Context,
  getResolved: () => ResolvedConfig,
  supervisor?: TaskSupervisor,
  flowRouter?: FlowStateViewer,
  sessionWorktrees?: SessionWorktreeViewer,
): void {
  const states = new Map<string, AgentState>();

  ctx.on('session/disposed', session => {
    states.delete(session.id);
  });

  // A compaction summarizes or prunes earlier recall away: show those hits in full again.
  ctx.on('session/event', (session, event) => {
    const state = states.get(session.id);
    if (!state) return;
    if (event.type === 'compaction/summary' || event.type === 'compaction/prune') {
      state.recalled?.clear();
      state.pendingReuse = [];
      return;
    }
    if (!state.pendingReuse?.length) return;
    let activity = '';
    if (event.type === 'assistant/message') {
      const data = event.data as { message?: { content?: readonly { type?: string; text?: string }[] } };
      activity = (data.message?.content ?? [])
        .filter(b => b?.type === 'text' && typeof b.text === 'string')
        .map(b => b.text!)
        .join('\n');
    } else if (event.type === 'tool/call') {
      const data = event.data as { arguments?: unknown };
      activity = typeof data.arguments === 'string'
        ? data.arguments
        : (() => { try { return JSON.stringify(data.arguments ?? ''); } catch { return ''; } })();
    }
    if (!activity) return;
    const remaining: RecallReuseHit[] = [];
    for (const hit of state.pendingReuse) {
      const via = recallReuseMatch(hit.id, hit.words, activity);
      if (via) {
        recordImpact({
          kind: 'memory.reused',
          session: session.id,
          collection: hit.collection,
          hits: 1,
          chars: hit.chars,
          tokens_est: hit.tokens_est,
          via,
        });
      } else {
        remaining.push(hit);
      }
    }
    state.pendingReuse = remaining;
  });

  ctx.on('agent/pre-step', async ({ agent, messages, signal }, next) => {
    const decision = await next();
    if (decision.kind !== 'enter') return decision;

    // Keep this process's task claims alive while the agent is working (no
    // network unless it holds leases and one is due). Never awaited.
    // DSH tools key claims by the DSH agent/session id (exec.agent.id), not
    // by the generic Claude hook session; renew that marker as well.
    heartbeatIfDue([agent.id, claimSession()]).catch(() => undefined);

    try {
      const resolved = getResolved();
      const state = states.get(agent.id) ?? { tasksSurfaced: new Set<string>() };
      states.set(agent.id, state);

      // Cached per session, but a merge since (here or in another process)
      // moves the folder's scope: re-detect when the redirects changed.
      // A folder-rules change (yapa_scope, yapa scope) moves it too.
      const version = scopeFileVersion();
      if (state.detection && (state.scopeVersion !== version || await isDetectionStale(state.detection))) state.detection = undefined;
      if (!state.detection && !state.scopeEnsured) {
        state.scopeEnsured = true;
        const folder = agent.session.header.cwd;
        if (folder) {
          await ensureSessionScope(folder).catch(e => {
            process.stderr.write(`[yapa] could not create an automatic workspace scope for ${folder}: ${e}\n`);
          });
        }
      }
      state.scopeVersion = scopeFileVersion();
      const detection = state.detection
        ?? (state.detection = await detectCollection(agent.session.header.cwd));
      const collection = detection.collection;
      if (!detection.ambiguous?.length && state.specEnsuredFor !== collection) {
        state.specEnsuredFor = collection;
        await ensureProjectSpec(collection).catch(e => {
          process.stderr.write(`[yapa] could not ensure a project spec for ${collection}: ${e}\n`);
        });
      }

      // The newest direct human prompt claimed for this step, if any.
      const human = messages.filter(m => (m.source as { kind?: string }).kind === 'user');
      const promptMessage = human.at(-1);
      const promptText = promptMessage ? messageText(promptMessage).trim() : '';

      const doRecall = promptMessage
        && promptText
        && state.recalledMessageId !== promptMessage.id;
      // Task-derived waiting and open-task injection follow tasksEnabled;
      // memory-derived waiting (decisions and questions) survives when off.
      const tasksEnabled = resolved.tasksEnabled;
      const doTasks = tasksEnabled && !state.tasksSurfaced.has(collection);
      let ruleLines: string[] = [];
      if (!state.rulesSurfaced?.has(collection)) {
        (state.rulesSurfaced ??= new Set<string>()).add(collection);
        try {
          ruleLines = projectRulesContextLines(await getProjectRules(collection));
        } catch (e) {
          const message = (e instanceof Error ? e.message : String(e)).slice(0, 240);
          ruleLines = [`- _Project rules could not be read: ${message}_`];
        }
      }
      const captureNotice = takeCaptureNotice(agent.id);
      const claimNotices = takeClaimNotices();
      const activeTaskId = supervisor?.activeTaskId(agent.id);
      const activeTask = activeTaskId ? await getTask(activeTaskId).catch(() => null) : null;
      const active = tasksEnabled && activeTask && activeTask.collection === collection && activeTask.metadata.status !== 'complete' ? activeTask : null;
      const flow = tasksEnabled ? flowRouter?.flowForSession(agent.id) : undefined;
      const flowNotice = tasksEnabled ? flowRouter?.takeNotice?.(agent.id) : undefined;

      let waitingLines: string[] = [];
      if (!state.waitingSurfaced) {
        const me = getConfig().USERNAME;
        // Memory-derived waiting (decisions/questions) is independent of the
        // task feature; only task actions/blocked items follow tasksEnabled.
        const all = await waitingOn({ user: me, includeTasks: tasksEnabled }).catch(() => undefined);
        signal.throwIfAborted();
        state.waitingSurfaced = true;
        if (all) {
          // In a shared scope, private-*/local-* items are only counted; with sync configured, global items too.
          const { waiting: w, hidden } = fenceWaiting(all, collection);
          const items = [...w.decisions, ...w.questions, ...w.actions, ...w.blocked];
          const mine = items.filter(i => includesUser(i.for, me) || includesMe(i.for));
          const anyone = items.filter(i => i.for.length === 0).length;
          if (mine.length || anyone || hidden) {
            for (const i of mine.slice(0, 8)) waitingLines.push(waitingLine(i, { collection: true }));
            if (mine.length > 8) waitingLines.push(`- _…${mine.length - 8} more (call \`yapa_waiting\`)`);
            if (anyone) waitingLines.push(`- _${anyone} item(s) wait on anyone with the role (call \`yapa_waiting\`)`);
            if (hidden) waitingLines.push(`- _${hidden} more in personal or private collections, not listed in this shared scope (call \`yapa_waiting\` to see them)_`);
          }
        }
      }

      const worktreeLines = sessionWorktrees?.contextLines(agent.id) ?? [];
      if (!doRecall && !doTasks && !ruleLines.length && !waitingLines.length && !captureNotice && !claimNotices.length && !active && !flow && !flowNotice && !worktreeLines.length) return decision;
      const lines: string[] = ['# YAPA Context', ''];
      if (detection.ambiguous) {
        lines.push(
          `**Scope:** AMBIGUOUS — both \`${detection.ambiguous[0]}\` and \`${detection.ambiguous[1]}\` exist for this folder. `
          + 'Ask the user which collection to use BEFORE storing anything, then pass that collection explicitly on all yapa_* calls for the rest of this session.',
          `_(Recalls/tasks below default to \`${collection}\` until the user answers.)_`,
        );
      } else {
        lines.push(`**Scope:** \`${collection}\`${scopeNotes(detection)}`);
      }
      if (tasksEnabled && doTasks) {
        lines.push(
          '',
          '**Task ownership:** A task belongs to the workspace whose work it is (`project-<name>`), not this session\'s workspace. '
          + 'File cross-project work in its owning collection with `yapa_task_create` (pass `collection`); '
          + 'determine the owner from paths/repos, project docs/spec, task or memory references, and any project named in the request. '
          + 'Ask if the owner is ambiguous, and when the owning task is not readable record the likely overlap in a new task there rather than blind-editing or dropping the requirement. '
          + 'Reads and claims in other workspaces stay permission-limited. A direct request for text or instructions to hand off is produced directly, not as a workstream.',
        );
      }

      if (captureNotice) lines.push('', `## Auto-capture\n${captureNotice}`);
      if (flowNotice) lines.push('', `**YAPA flow:** ${flowNotice}`);
      for (const n of claimNotices) lines.push('', `**YAPA claim:** ${n}`);
      if (worktreeLines.length) lines.push('', ...worktreeLines);
      if (ruleLines.length) lines.push('', '## Project rules', ...ruleLines);

      let fresh: RecallResult[] = [];
      let recallRepeats = 0;
      let reuseCandidates: Array<{ hit: RecallResult; preview: string; fresh: boolean }> = [];
      if (doRecall && promptMessage) {
        const results = await recallMemory(promptText, {
          automatic: true,
          collection,
          nResults: resolved.recallResults,
          crossCollection: resolved.core.CROSS_COLLECTION_RESULTS,
        }).catch(() => []);
        signal.throwIfAborted();
        const recalled = (state.recalled ??= new Set<string>());
        const split = splitShown(results, recalled);
        fresh = [...split.fresh, ...split.edited];
        const repeats = split.repeats;
        recallRepeats = repeats.length;
        reuseCandidates = [
          ...fresh.map(r => ({ hit: r, preview: recallSnippet(r, split.edited.includes(r)), fresh: true })),
          ...repeats.map(r => ({ hit: r, preview: r.content.replace(/\s+/g, ' ').trim().slice(0, 60), fresh: false })),
        ];
        if (fresh.length) {
          lines.push('', '## Recalled memories (for the current prompt)');
          for (const r of fresh) {
            const sal = r.metadata.salience?.toFixed(2) ?? '?';
            const snippet = recallSnippet(r, split.edited.includes(r));
            const where = r.collection && r.collection !== collection ? `, from \`${r.collection}\`` : '';
            lines.push(`- **${r.id}** (salience ${sal}, distance ${r.distance.toFixed(3)}${where}): ${snippet}`);
          }
        }
        if (repeats.length) lines.push('', shownEarlierLine(repeats, collection));
        state.recalledMessageId = promptMessage.id;
      }

      if (doTasks) {
        const tasks = await listTasks({ collection, includeComplete: false }).catch(() => []);
        signal.throwIfAborted();
        if (tasks.length) {
          const claims = localClaimsFor(tasks, Math.floor(Date.now() / 1000));
          signal.throwIfAborted();
          lines.push('', '## Open tasks');
          for (const t of tasks.slice(0, 10)) {
            const status = t.metadata.status ?? 'open';
            const prio = t.metadata.priority ? `, ${t.metadata.priority}` : '';
            const claim = claimNote(t, claims, [agent.id, claimSession()]);
            lines.push(`- **${t.id}** [${status}${prio}${claim ? `; ${claim}` : ''}] ${t.title}`);
          }
          if (tasks.length > 10) lines.push(`- _…${tasks.length - 10} more (call \`yapa_task_list\`)_`);
        }
        state.tasksSurfaced.add(collection);
      }

      if (waitingLines.length) {
        lines.push('', '## Waiting on you');
        lines.push(...waitingLines);
      }

      if (doTasks) {
        const captureDown = captureDownLine();
        if (captureDown) lines.push('', captureDown);

        // Surface memory-compaction candidates once per session alongside the
        // task check (long-term store maintenance — not context compaction).
        const threshold = getConfig().COMPACTION_THRESHOLD;
        const candidates: string[] = [];
        const linked = isRemoteLinked(collection);
        for (const c of await listCollections().catch(() => [])) {
          // A scope linked to the remote never sees local-only collection names (YAPA-DATA-1).
          if (linked && domainOf(c.name) !== domainOf(collection)) continue;
          const size = await collectionSize(c.name).catch(() => 0);
          if (size >= threshold) candidates.push(`${c.name} (${size})`);
        }
        if (candidates.length) {
          lines.push('', '## Memory compaction candidates (long-term store, not context window)');
          for (const c of candidates) lines.push(`- ${c}`);
        }
        const stale = (await staleFindings(collection).catch(() => [])).length;
        if (stale >= getConfig().FINDINGS_CLEANUP_THRESHOLD) {
          lines.push('', '## Findings backlog', `${stale} of your open findings in ${collection} have had no disposition for over two days: give each one a disposition with \`yapa_memory_update\` (\`yapa memory sweep-findings --collection ${collection}\` lists the ones that are only progress notes).`);
        }
      }

      if (active) {
        const claims = localClaimsFor([active], Math.floor(Date.now() / 1000));
        const status = taskStatusLabel(active.metadata);
        const prio = active.metadata.priority ? `, ${active.metadata.priority}` : '';
        const claim = claimNote(active, claims, [agent.id, claimSession()]);
        lines.push('', '## Active task', `- **${active.id}** [${status}${prio}${claim ? `; ${claim}` : ''}] ${active.title}`);
        const steps = await ensureRequiredSteps(active.collection, active.metadata).catch(() => []);
        const stepLine = describeCompletionSteps(steps);
        if (stepLine) lines.push(`- ${stepLine}`);
      }

      if (flow) {
        if (flow.kind === 'workstream') {
          const view = await getWorkstreamFlow(flow.id).catch(() => null);
          if (view?.plain) {
            // A parent made by hand is a scope, not a workstream: no brief and
            // no required documentation/tests/verification children (vuldin-884).
            lines.push(
              '',
              '## Active flow',
              `- Parent **${flow.id}**: ${flow.title} (this session's scope)`,
              `- Children: ${view.children.length ? view.children.join(', ') : '(none: add child tasks that cover all of its acceptance)'}`,
              '- Next: work its open children one at a time with yapa_task_next; the parent completes when every child is closed.',
            );
          } else {
          lines.push(
            '',
            '## Active flow',
            `- Workstream **${flow.id}**: ${flow.title}${view ? ` (phase: ${view.phase})` : ''}`,
          );
          if (view) {
            lines.push(`- Required final children: documentation ${view.final.documentation ?? '(missing)'}, tests ${view.final.tests ?? '(missing)'}, verification ${view.final.verification ?? '(missing)'}`);
            if (view.phase === 'clarify') {
              lines.push('- Clarification needed before work can start. Ask the user one question at a time with ask_user_question: use one question per call (not a batch), use the brief field name as the question id, and pass the question text as written (it states the question is part of generating the parent task and includes the known plan details). For each question, put its suggested answers in the multiple-choice options with the recommended answer first and labelled "(Recommended)"; the host question card already provides the free-text answer field, so do not add a separate free-text option. Wait for the answer before asking the next question. Do not edit files or run commands until the brief is complete:');
              // One question per step: after the answer is applied, the next
              // step's injected context carries the next missing field.
              for (const q of briefQuestionsFor(view.missing_brief.slice(0, 1), { parentId: view.parentId, title: view.title, brief: view.brief })) {
                lines.push(`  - ${q.field}: ${q.question}`);
                lines.push('    Suggested options:');
                for (const option of q.suggestions) {
                  lines.push(`    - ${option.label}${option.description ? ` — ${option.description}` : ''}`);
                }
              }
            } else if (view.phase === 'plan' && view.implementation.length === 0) {
              lines.push('- Next: create implementation child tasks under the parent and attach each with yapa_task_add_dependency from the parent. Mutations and shell commands are blocked until the first implementation child is attached.');
            } else {
              lines.push(`- Implementation children: ${view.implementation.length ? view.implementation.join(', ') : '(none)'}`);
              lines.push('- Next: work ready flow children with yapa_task_next; complete the parent only when all required children are complete.');
            }
          }
          }
        } else {
          lines.push('', '## Active flow', `- Change **${flow.id}**: ${flow.title}`);
        }
      }

      let text = lines.join('\n');
      text = capContextBytes(text, resolved.maxContextBytes);
      // Only hits that made it into the message count as shown.
      const shownFresh = fresh.filter(r => text.includes(`**${r.id}**`));
      for (const r of shownFresh) state.recalled?.add(shownKey(r));
      const shownRepeats = recallRepeats > 0 && text.includes('shown earlier in this session:') ? recallRepeats : 0;
      const pendingByKey = new Map((state.pendingReuse ?? []).map(hit => [`${hit.collection}\u0000${hit.id}`, hit]));
      const shownFreshIds = new Set(shownFresh.map(r => r.id));
      for (const candidate of reuseCandidates) {
        if (candidate.fresh ? !shownFreshIds.has(candidate.hit.id) : shownRepeats <= 0) continue;
        const hit = makeRecallReuseHit(candidate.hit, collection, candidate.preview);
        pendingByKey.set(`${hit.collection}\u0000${hit.id}`, hit);
      }
      state.pendingReuse = [...pendingByKey.values()].slice(-100);
      recordImpact({
        kind: 'context.injected',
        session: agent.id,
        collection,
        form: 'prompt_context',
        chars: text.length,
        tokens_est: Math.round(text.length / CHARS_PER_TOKEN),
        ...(shownFresh.length || shownRepeats
          ? { hits: shownFresh.length + shownRepeats, fresh: shownFresh.length, repeats: shownRepeats }
          : {}),
      });

      const injected = createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'yapa', form: 'recall' },
      });
      // Splice immediately after the last claimed message (the pattern used by
      // dsh-agent-instructions), so the context lands right behind the prompt
      // it describes. (Manual index/copy: engines >=18 lack toSpliced.)
      let lastClaimed = -1;
      for (let i = decision.messages.length - 1; i >= 0; i--) {
        if (messages.includes(decision.messages[i])) { lastClaimed = i; break; }
      }
      const nextMessages = [
        ...decision.messages.slice(0, lastClaimed + 1),
        injected,
        ...decision.messages.slice(lastClaimed + 1),
      ];
      return { kind: 'enter', messages: nextMessages };
    } catch {
      // Fail open: injection must never block or break a step.
      return decision;
    }
  });
}

/** Cut UTF-8 text to at most `maxBytes` without splitting a code point. */
function truncateUtf8(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return text;
  let end = Math.max(0, Math.min(maxBytes, bytes.length));
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end).toString('utf8');
}

/** Enforce the configured byte budget, including the truncation marker. */
function capContextBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const suffix = '\n\n_(truncated)_';
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  if (maxBytes <= suffixBytes) return truncateUtf8(text, maxBytes);
  return `${truncateUtf8(text, maxBytes - suffixBytes)}${suffix}`;
}
