/**
 * `yapa task`: tasks for scripts and project tooling, with the same claims
 * the MCP tools take. Each command prints one JSON object on stdout (--text:
 * a short summary) and exits like `yapa coord`:
 *
 *   0  done (listed, claimed, renewed, released)
 *   3  refused (someone else holds the task)
 *   4  done locally but NOT shared (offline, unavailable): others may take it
 *   2  bad arguments
 *   1  any other error
 */
import { readFileSync } from 'node:fs';
import {
  ClaimBusyError, claimKey, claimNote, claimSession, claimsFor, closeTask, closedTaskText, completeTask, describeClaim, getTask, nextTasks, pushDocsNow, recordForTask,
  recordLastWrite, releaseTaskClaim, requestDecision, withDocLock, TaskClaimedError, TypedMemoryError, updateTask, validateLearned, checkFollowUpCollections, sessionFolder, SharedCollectionNotAllowedError, RecordsElsewhereError,
  TaskWipCapError,
  closeText, nextOccurrenceText, releaseText, listTasksCounted, metadataList, seriesInfo,
  taskStatusLabel, taskStageOf, taskStageFromInput, storedStatusForStage, isTaskPaused,
  auditTaskBacklog, formatTaskAudit, readProjectSpecForDisplay, recordedSpecChangeTarget, specChangeTargetPlainText, taskSpecClausesText, taskSpecOutcomeLabel, taskSpecSurfaceView,
  migrateLegacyTaskStages,
  type ClaimResult, type DecisionNeeded, type FollowUp, type LearnedItem, type Lease, type ProjectSpecDisplayRead, type TaskStatus,
} from '@yapa/core';
import { EXIT } from '../coord.js';

export const TASK_USAGE =
  'Usage: yapa task list    [--collection C] [--status S] [--tag a,b] [--include-complete] [--include-upcoming]\n' +
  '       yapa task audit   --collection C [--md]              read-only task-accuracy audit\n' +
  '       yapa task next    --collection C [--parent ID] [--queue ready|verification] [--tag a,b] [--exclude-tag a,b] [--auto-only] [--include-cleanup] [--claim [claim options]]\n' +
  '       yapa task claim   ID|cleanup:KIND [--collection C] [--session S] [--scope a,b] [--ttl SECONDS] [--title T] [--reclaim]\n' +
  '       yapa task close   ID --resolution cancelled|duplicate|superseded [--duplicate-of T] [--superseded-by T] [--reason R]\n' +
  '                         [--learned-file F] [--follow-ups-file F] [--session S]\n' +
  '       yapa task release ID [--status intake|ready|in_progress|verifying|closed] [--paused] [--reason R] [--blocked-next-actor agent|human] [--note N] [--tag a,b] [--duration MIN]\n' +
  '                         [--value S] [--acceptance S] [--non-goals S] [--size-hint S] [--evidence E]\n' +
  '                         [--task-type task|experiment] [--hypothesis S] [--discard-criteria S] [--outcome adopt|reject|learned]\n' +
  '                         [--waits-on MEM,..] [--learned-file F] [--follow-ups-file F] [--decision-needed-file F] [--session S]\n' +
  '       yapa task release cleanup:KIND --collection C [--session S]\n' +
  '       yapa task show    ID\n' +
  '       yapa task migrate-stages [--collection C] [--apply]   migrate legacy blocked task rows (dry run without --apply)\n' +
  'claim moves the task to in_progress and takes a lease on its id (shared collections); release sets the new\n' +
  'status and releases it; --paused (or --reason / --blocked-next-actor) keeps it at its current stage with a\n' +
  'blocked reason, and a --status without them resumes at that stage. close keeps the task in history with its resolution (duplicate/superseded link to the\n' +
  'canonical task); completion is still release --status closed. A cleanup:KIND key (from next) is a lease only. --learned-file and --follow-ups-file\n' +
  'hold a JSON array (learned: {content, kind, status, ...}; follow-ups: {title, priority, tags, notes});\n' +
  '--decision-needed-file a JSON object {question, options, recommendation, owner, context} (the task then waits\n' +
  'on it, ready). list leaves out recurring occurrences that have not opened yet unless --include-upcoming.\n' +
  '"-" reads stdin. --session defaults to $YAPA_SESSION, then $CLAUDE_CODE_SESSION_ID, else this process.\n' +
  'Prints one JSON object (--text: a short summary).\n' +
  'Exit: 0 done, 3 refused (held by someone else), 4 done locally but not shared, 2 bad arguments, 1 other error.\n';

export interface TaskCliResult {
  exit: number;
  json: Record<string, unknown>;
  text: string;
}

/** Whether the CLI entrypoint should print the text/markdown result instead of JSON. */
export function taskOutputIsText(sub: string | undefined, args: string[]): boolean {
  return args.includes('--text') || (sub === 'audit' && args.includes('--md'));
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}

const list = (v: string | undefined) => (v === undefined ? undefined : v.split(',').map(x => x.trim()).filter(Boolean));

function int(v: string | undefined, name: string): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new UsageError(`${name} must be a non-negative integer`);
  return n;
}

class UsageError extends Error {}

const STATUSES = ['intake', 'ready', 'in_progress', 'verifying', 'closed'];

function taskJson(
  t: { id: string; title: string; collection: string; metadata: Record<string, any> },
  claims?: Map<string, Lease>,
  specRead?: ProjectSpecDisplayRead,
) {
  const m = t.metadata;
  const lease = claims?.get(t.id);
  const spec = taskSpecSurfaceView(m, specRead?.activeSpec, {
    ...(specRead?.head ? { headCreatedAt: specRead.head.createdAt } : {}),
    ...(specRead?.unavailable ? { unavailable: specRead.unavailable } : {}),
  });
  return {
    ...(spec.unavailable ? { spec_unavailable: spec.unavailable } : {}),
    ...(spec.applicable || spec.check || spec.gate || spec.unavailable || spec.legacy ? {
      spec_check: spec.check ?? null,
      spec_gate: spec.gate ?? null,
      spec_admission: {
        applicable: spec.applicable,
        ready: spec.ready,
        ...(spec.legacy ? { legacy: true } : {}),
        ...(spec.revision ? { revision: spec.revision } : {}),
        ...(spec.reason ? { reason: spec.reason } : {}),
        ...(spec.overrides ? { overrides: spec.overrides } : {}),
      },
    } : {}),
    ...(m.spec_change_request && typeof m.spec_change_request === 'object' ? { spec_change_request: m.spec_change_request } : {}),
    id: t.id, title: t.title, collection: t.collection, status: taskStageOf(m), priority: m.priority,
    tags: metadataList(m.tags), depends_on: metadataList(m.depends_on), blocks: metadataList(m.blocks),
    claim_scope: metadataList(m.claim_scope), waits_on: metadataList(m.waits_on), memory_ids: metadataList(m.memory_ids),
    blocked_reason: m.blockedReason || m.blocked_reason || null,
    blocked_next_actor: m.blockedNextActor ?? null,
    paused: isTaskPaused(m),
    value: m.value ?? null, acceptance: m.acceptance ?? null, non_goals: m.non_goals ?? null, size_hint: m.size_hint ?? null,
    task_type: m.task_type ?? null, hypothesis: m.hypothesis ?? null, discard_criteria: m.discard_criteria ?? null, outcome: m.outcome ?? null,
    evidence: m.evidence ?? null, verifying_at: m.verifying_at ?? null, verified_at: m.verified_at ?? null,
    verified_by_actor: m.verified_by_actor ?? null, verified_by_session: m.verified_by_session ?? null,
    notes: m.notes ?? '', due_date: m.due_date || null, owner: m.origin_user ?? null,
    resolution: m.resolution ?? (m.status === 'complete' ? 'done' : null),
    closed_at: m.closed_at ?? null, closed_by_session: m.closed_by_session ?? null, closed_by_actor: m.closed_by_actor ?? null,
    close_reason: m.close_reason ?? null, duplicate_of: m.duplicate_of ?? null, superseded_by: m.superseded_by ?? null,
    recurrence: seriesInfo(m, t.id),
    created_at: m.created_at ?? null, updated_at: m.updated_at ?? null,
    claim: lease ? { user: lease.holder.user, session: lease.holder.session, since: lease.acquired_at, expires_at: lease.expires_at } : null,
    claim_note: claimNote(t, claims) || null,
  };
}

function claimExit(c: ClaimResult | undefined): number {
  if (c?.kind === 'refused') return EXIT.refused;
  if (c?.kind === 'unshared') return EXIT.unavailable;
  return EXIT.ok;
}

function claimJson(c: ClaimResult | undefined) {
  if (!c) return null;
  const base = { kind: c.kind, id: c.id };
  switch (c.kind) {
    case 'granted': return { ...base, session: c.session, renewed: c.renewed, lease: c.lease, took_over_from: c.tookOverFrom ?? null, wip_warning: c.wipWarning ?? null };
    case 'refused': return { ...base, session: c.session, conflicts: c.conflicts };
    case 'unshared': return { ...base, session: c.session, reason: c.reason };
    default: return base;
  }
}

export async function runTask(sub: string | undefined, args: string[]): Promise<TaskCliResult> {
  try {
    return await dispatch(sub, args);
  } catch (e) {
    if (e instanceof ClaimBusyError) {
      return { exit: EXIT.unavailable, json: { ok: false, busy: true, error: e.message }, text: e.message };
    }
    if (e instanceof SharedCollectionNotAllowedError || e instanceof RecordsElsewhereError) {
      return { exit: EXIT.refused, json: { ok: false, refused: true, code: e.code, error: e.message }, text: e.message };
    }
    if (e instanceof TaskClaimedError) {
      return { exit: EXIT.refused, json: { ok: false, refused: true, claim: claimJson(e.result) }, text: e.message };
    }
    if (e instanceof TaskWipCapError) {
      return { exit: EXIT.refused, json: { ok: false, refused: true, code: e.code, error: e.message }, text: e.message };
    }
    const usage = e instanceof UsageError || e instanceof TypedMemoryError;
    const message = e instanceof Error ? e.message : String(e);
    return { exit: usage ? EXIT.usage : EXIT.error, json: { ok: false, error: message }, text: `yapa task ${sub ?? ''}: ${message}` };
  }
}

async function dispatch(sub: string | undefined, args: string[]): Promise<TaskCliResult> {
  const positional = args.find(a => !a.startsWith('--') && !isFlagValue(args, a));
  const session = flag(args, '--session');
  const claimOpts = {
    session,
    actor: 'script' as const,
    scope: list(flag(args, '--scope')),
    ttlSeconds: int(flag(args, '--ttl'), '--ttl'),
    title: flag(args, '--title'),
    reclaim: args.includes('--reclaim') || undefined,
  };
  switch (sub) {
    case 'migrate-stages': {
      const collection = flag(args, '--collection');
      const result = await migrateLegacyTaskStages({ ...(collection ? { collection } : {}), apply: args.includes('--apply') });
      const text = result.entries.length === 0
        ? 'No legacy blocked task rows found.'
        : `${result.applied ? 'Migrated' : 'Would migrate'} ${result.entries.length} legacy blocked task row(s): `
          + result.entries.map(entry => `${entry.id} (${entry.stage})`).join(', ');
      return { exit: EXIT.ok, json: { ...result }, text };
    }
    case 'list': {
      const status = flag(args, '--status');
      const stage = status !== undefined ? taskStageFromInput(status) : undefined;
      if (status !== undefined && (!stage || !STATUSES.includes(stage))) throw new UsageError(`--status must be one of ${STATUSES.join(', ')}`);
      const collection = flag(args, '--collection');
      const wantTags = list(flag(args, '--tag')) ?? [];
      const listed = await listTasksCounted({
        collection, status: (stage ? storedStatusForStage(stage) : undefined) as TaskStatus | undefined, tags: wantTags,
        includeComplete: args.includes('--include-complete'), includeUpcoming: args.includes('--include-upcoming'),
      });
      const tasks = listed.tasks;
      const claims = collection ? await claimsFor(collection) : undefined;
      const specReads = new Map<string, ProjectSpecDisplayRead>();
      const specCollections = [...new Set(tasks.map(t => t.collection).filter((name): name is string => Boolean(name)))];
      await Promise.all(specCollections.map(async (name) => {
        specReads.set(name, await readProjectSpecForDisplay(name));
      }));
      return {
        exit: EXIT.ok, json: { ok: true, tasks: tasks.map(t => taskJson(t, claims, specReads.get(t.collection))), upcoming_hidden: listed.upcomingHidden },
        text: `${tasks.length} task(s)${listed.upcomingHidden ? ` (${listed.upcomingHidden} upcoming hidden: --include-upcoming)` : ''}`,
      };
    }
    case 'show': {
      if (!positional) throw new UsageError('task id required');
      const t = await getTask(positional);
      if (!t) return { exit: EXIT.error, json: { ok: false, error: 'not_found' }, text: `${positional} not found` };
      const specRead = await readProjectSpecForDisplay(t.collection);
      const spec = taskSpecSurfaceView(t.metadata, specRead.activeSpec, {
        ...(specRead.head ? { headCreatedAt: specRead.head.createdAt } : {}),
        ...(specRead.unavailable ? { unavailable: specRead.unavailable } : {}),
      });
      const specRequest = t.metadata.spec_change_request && typeof t.metadata.spec_change_request === 'object'
        ? t.metadata.spec_change_request as Record<string, any>
        : undefined;
      const requestClauses = Array.isArray(specRequest?.clauses)
        ? specRequest.clauses.filter((id: unknown): id is string => typeof id === 'string')
        : [];
      const text = [
        `${t.id} [${taskStatusLabel(t.metadata)}] ${t.title}`,
        ...(isTaskPaused(t.metadata) || t.metadata.blockedReason || t.metadata.blockedNextActor
          ? [`Paused/blocked${t.metadata.blockedReason ? `: ${t.metadata.blockedReason}` : ''}${t.metadata.blockedNextActor ? `; next actor: ${t.metadata.blockedNextActor}` : ''}`]
          : []),
        ...(spec.unavailable
          ? [`Spec unavailable (${spec.unavailable.source === 'spec-head' ? 'project spec head' : 'active spec revision'} could not be read): ${spec.unavailable.reason}`]
          : []),
        ...(spec.revision ? [`Spec revision: ${spec.revision}`] : []),
        ...(spec.check ? [`Spec check: ${taskSpecOutcomeLabel(spec.check.outcome)} @ ${spec.check.revision}; clauses: ${taskSpecClausesText(spec.check.clauses, spec.overrides)}`
          + (spec.check.revise?.length ? `; revise: ${taskSpecClausesText(spec.check.revise, spec.overrides)}` : '')
          + (spec.check.rationale ? ` — ${spec.check.rationale}` : '')] : []),
        ...(!spec.check && spec.applicable && !spec.unavailable ? [`Spec check: none${spec.reason ? ` — ${spec.reason}` : ''}`] : []),
        ...(spec.gate ? [`Spec gate: ${spec.gate.kind} → ${spec.gate.next_actor}${spec.gate.target ? ` (${spec.gate.target})` : ''}: ${spec.gate.reason}`] : []),
        ...(spec.legacy ? ["Legacy: pending task created before the project's first spec copy; it needs a spec check before work starts."] : []),
        ...(specRequest
          ? [`Spec change request — target: ${specChangeTargetPlainText(t.collection, recordedSpecChangeTarget(specRequest, t.collection))}; clauses ${requestClauses.join(', ') || '(none)'} against revision ${typeof specRequest.revisionId === 'string' ? specRequest.revisionId : '(unknown)'}`,
            ...(typeof specRequest.publishedRevisionId === 'string' ? [`Published as revision: ${specRequest.publishedRevisionId}`] : [])]
          : []),
      ];
      return { exit: EXIT.ok, json: { ok: true, task: taskJson(t, await claimsFor(t.collection), specRead) }, text: text.join('\n') };
    }
    case 'audit': {
      const collection = flag(args, '--collection');
      if (!collection) throw new UsageError('--collection is required');
      const report = await auditTaskBacklog(collection);
      return {
        exit: EXIT.ok,
        json: { ok: true, ...report },
        text: formatTaskAudit(report, args.includes('--md') ? 'markdown' : 'text'),
      };
    }
    case 'next': {
      const collection = flag(args, '--collection');
      if (!collection) throw new UsageError('--collection is required');
      const queue = flag(args, '--queue');
      if (queue && !['ready', 'verification'].includes(queue)) throw new UsageError('--queue must be ready or verification');
      const parent = flag(args, '--parent');
      const r = await nextTasks({
        collection, ...(parent ? { parent } : {}), tags: list(flag(args, '--tag')), excludeTags: list(flag(args, '--exclude-tag')), claim: args.includes('--claim'),
        autoOnly: args.includes('--auto-only'), includeCleanup: args.includes('--include-cleanup'),
        ...(queue ? { queue: queue as 'ready' | 'verification' } : {}), ...claimOpts,
      });
      if (r.claimed) recordLastWrite(collection);
      const json = { ok: true, queue: r.queue, parent: r.parent ?? null, claims_known: r.claimsKnown, wip_cap: r.wipCap ?? null, ready: r.ready, skipped: r.skipped, cleanup: r.cleanup, claimed: claimJson(r.claimed) };
      const noun = r.queue === 'verification' ? 'to verify' : 'ready';
      const capText = r.wipCap ? `WIP cap reached for ${r.wipCap.stage} in ${r.wipCap.collection}: ${r.wipCap.count}/${r.wipCap.limit} live claim(s) for ${r.wipCap.user}` : `nothing ${noun}`;
      if (!args.includes('--claim')) {
        return { exit: EXIT.ok, json, text: r.ready.length ? `next: ${r.ready[0].id} ${r.ready[0].title} (${r.ready.length} ${noun})` : capText };
      }
      if (!r.claimed) return { exit: EXIT.ok, json: { ...json, ok: true }, text: capText };
      return { exit: claimExit(r.claimed), json, text: describeClaim(r.claimed) || `started ${r.claimed.id}` };
    }
    case 'claim': {
      if (!positional) throw new UsageError('task id required');
      if (positional.startsWith('cleanup:')) {
        const collection = flag(args, '--collection');
        if (!collection) throw new UsageError('--collection is required for a cleanup key');
        const c = await claimKey(collection, positional, claimOpts);
        return { exit: claimExit(c), json: { ok: c.kind !== 'refused', id: positional, session: claimSession(session), claim: claimJson(c) }, text: describeClaim(c) || `claimed ${positional}` };
      }
      const r = await updateTask(positional, { status: 'in_progress' }, claimOpts);
      recordLastWrite((await getTask(r.id))?.collection);
      return {
        exit: claimExit(r.claim),
        json: { ok: true, id: r.id, session: claimSession(session), claim: claimJson(r.claim) },
        text: (r.claim && describeClaim(r.claim)) || `started ${r.id}`,
      };
    }
    case 'close': {
      if (!positional) throw new UsageError('task id required');
      const resolution = flag(args, '--resolution');
      if (!resolution || !['cancelled', 'duplicate', 'superseded'].includes(resolution)) {
        throw new UsageError('--resolution must be cancelled, duplicate or superseded');
      }
      const t = await getTask(positional);
      if (!t) return { exit: EXIT.error, json: { ok: false, error: 'not_found' }, text: `${positional} not found` };
      const learned = jsonFile<LearnedItem[]>(flag(args, '--learned-file'), 'array');
      const followUps = jsonFile<FollowUp[]>(flag(args, '--follow-ups-file'), 'array');
      validateLearned(learned);
      await checkFollowUpCollections(followUps, sessionFolder());
      const c = await closeTask(t.id, {
        resolution: resolution as 'cancelled' | 'duplicate' | 'superseded',
        reason: flag(args, '--reason'),
        duplicate_of: flag(args, '--duplicate-of'),
        superseded_by: flag(args, '--superseded-by'),
      }, { session, actor: 'script' }, { learned, follow_ups: followUps });
      recordLastWrite(t.collection);
      const pushed = await pushDocsNow(t.collection, [t.id]).catch(() => undefined);
      const exit = c.release?.kind === 'unshared' || (pushed && pushed.errors > 0) ? EXIT.unavailable : EXIT.ok;
      return {
        exit,
        json: { ok: true, id: t.id, resolution, release: c.release ?? null, recorded: c.recorded ?? null },
        text: closedTaskText(t.id, c),
      };
    }
    case 'release': {
      if (!positional) throw new UsageError('task id required');
      if (positional.startsWith('cleanup:')) {
        const collection = flag(args, '--collection');
        if (!collection) throw new UsageError('--collection is required for a cleanup key');
        const rel = await releaseTaskClaim(positional, collection, 'done', session);
        return { exit: rel.kind === 'unshared' ? EXIT.unavailable : EXIT.ok, json: { ok: true, id: positional, release: rel }, text: `${positional} released` };
      }
      const status = flag(args, '--status');
      const statusStage = status !== undefined ? taskStageFromInput(status) : undefined;
      const pausedFlag = args.includes('--paused');
      const nextActor = flag(args, '--blocked-next-actor');
      const reason = flag(args, '--reason');
      const pauseRequested = pausedFlag || Boolean(reason?.trim()) || Boolean(nextActor);
      if (nextActor && nextActor !== 'agent' && nextActor !== 'human') throw new UsageError('--blocked-next-actor must be agent or human');
      if (status !== undefined && !statusStage) throw new UsageError(`--status must be one of ${STATUSES.join(', ')}`);
      if (!statusStage && !pauseRequested && !args.includes('--decision-needed-file')) throw new UsageError('--status, --paused, --reason, --blocked-next-actor or --decision-needed-file is required');
      if (statusStage === 'closed' && pauseRequested) throw new UsageError('a closing task cannot be paused; leave out --paused, --reason and --blocked-next-actor');
      const t = await getTask(positional);
      if (!t) return { exit: EXIT.error, json: { ok: false, error: 'not_found' }, text: `${positional} not found` };
      const note = flag(args, '--note');
      const addTags = list(flag(args, '--tag')) ?? [];
      const value = flag(args, '--value');
      const acceptance = flag(args, '--acceptance');
      const nonGoals = flag(args, '--non-goals');
      const sizeHint = flag(args, '--size-hint');
      const taskType = flag(args, '--task-type');
      const hypothesis = flag(args, '--hypothesis');
      const discardCriteria = flag(args, '--discard-criteria');
      const outcome = flag(args, '--outcome');
      const evidence = flag(args, '--evidence');
      const learned = jsonFile<LearnedItem[]>(flag(args, '--learned-file'), 'array');
      const followUps = jsonFile<FollowUp[]>(flag(args, '--follow-ups-file'), 'array');
      const decisionNeeded = jsonFile<DecisionNeeded>(flag(args, '--decision-needed-file'), 'object');
      const waitsOn = list(flag(args, '--waits-on'));
      if (decisionNeeded && statusStage !== undefined) throw new UsageError('--decision-needed-file keeps the task at its stage; leave --status out and change the stage separately');
      if (decisionNeeded && (pausedFlag || reason !== undefined || nextActor !== undefined)) throw new UsageError('--decision-needed-file keeps the task at its stage and claim; pause it in a separate call');
      validateLearned(learned);
      await checkFollowUpCollections(followUps, sessionFolder());
      // The note, tags and waits_on are appended under the task's lock, to
      // the task as it is now: another session's note added meanwhile stays.
      if (note || addTags.length || waitsOn?.length) {
        await withDocLock(t.collection, t.id, async () => {
          const now = (await getTask(t.id)) ?? t;
          const extra: Record<string, any> = {};
          if (note) extra.notes = now.metadata.notes ? `${now.metadata.notes}\n${note}` : note;
          if (addTags.length) extra.tags = [...new Set([...metadataList(now.metadata.tags), ...addTags])];
          if (waitsOn?.length) extra.waits_on = [...new Set([...metadataList(now.metadata.waits_on), ...waitsOn])];
          await updateTask(t.id, extra, { session, actor: 'script' });
        });
      }
      let release;
      let recorded: { memories: string[]; follow_ups: string[] } | undefined;
      let nudge: string | undefined;
      let verificationWarning: string | undefined;
      let dependencyWarning: string | undefined;
      let wipWarning: string | undefined;
      let decision: string | undefined;
      let regenerated: { id: string; due_date: number; opens_at: number } | undefined;
      let nextLine = '';
      let existingNext: string | undefined;
      if (statusStage === 'closed') {
        const durationMinutes = int(flag(args, '--duration'), '--duration');
        const c = await completeTask(t.id, durationMinutes, { session, actor: 'script' }, { learned, follow_ups: followUps }, {
          ...(evidence !== undefined ? { evidence } : {}),
          ...(taskType !== undefined ? { task_type: taskType as 'task' | 'experiment' } : {}),
          ...(hypothesis !== undefined ? { hypothesis } : {}),
          ...(discardCriteria !== undefined ? { discard_criteria: discardCriteria } : {}),
          ...(outcome !== undefined ? { outcome: outcome as 'adopt' | 'reject' | 'learned' } : {}),
        });
        release = c.release;
        recorded = c.recorded;
        nudge = c.nudge;
        verificationWarning = c.verificationWarning;
        dependencyWarning = c.dependencyWarning;
        if (c.regeneratedId && c.next) regenerated = { id: c.regeneratedId, ...c.next };
        nextLine = nextOccurrenceText(c);
        existingNext = c.existingNext;
      } else {
        const fields = {
          ...(statusStage || pauseRequested ? { paused: pauseRequested } : {}),
          ...(reason ? { blockedReason: reason } : {}),
          ...(nextActor ? { blockedNextActor: nextActor as 'agent' | 'human' } : {}),
          ...(value !== undefined ? { value } : {}),
          ...(acceptance !== undefined ? { acceptance } : {}),
          ...(nonGoals !== undefined ? { non_goals: nonGoals } : {}),
          ...(sizeHint !== undefined ? { size_hint: sizeHint } : {}),
          ...(taskType !== undefined ? { task_type: taskType as 'task' | 'experiment' } : {}),
          ...(hypothesis !== undefined ? { hypothesis } : {}),
          ...(discardCriteria !== undefined ? { discard_criteria: discardCriteria } : {}),
          ...(outcome !== undefined ? { outcome: outcome as 'adopt' | 'reject' | 'learned' } : {}),
          ...(evidence !== undefined ? { evidence } : {}),
        };
        if (decisionNeeded) {
          const d = await requestDecision(t.id, decisionNeeded, { session, actor: 'script' }, fields);
          release = d.release;
          decision = d.decision;
        } else {
          const updated = await updateTask(t.id, {
            ...(statusStage ? { status: storedStatusForStage(statusStage) as TaskStatus } : {}),
            ...fields,
          }, { session, actor: 'script' });
          release = updated.release;
          wipWarning = updated.wipWarning;
        }
        if (learned?.length || followUps?.length) recorded = await recordForTask({ id: t.id, collection: t.collection }, { learned, follow_ups: followUps });
      }
      recordLastWrite(t.collection);
      // A CLI process has no background sync: push the new status before exiting.
      const pushed = await pushDocsNow(t.collection, [t.id, ...(regenerated ? [regenerated.id] : [])]).catch(() => undefined);
      const exit = release?.kind === 'unshared' || (pushed && pushed.errors > 0) ? EXIT.unavailable : EXIT.ok;
      // The first line keeps its format for scripts ("ID -> status; claim released", the holder's full session id).
      const released = releaseText(release, { fullSession: true });
      const after = await getTask(t.id);
      const displayStatus = after ? taskStageOf(after.metadata) : (statusStage ?? taskStageOf(t.metadata));
      const displayPaused = after ? isTaskPaused(after.metadata) : pauseRequested;
      const text = `${t.id} -> ${displayStatus}${displayPaused ? ' (paused)' : ''}${released ? `; ${released[0].toLowerCase()}${released.slice(1, -1)}` : ''}`;
      const more = [nextLine, decision ? `decision task ${decision} recorded; the task waits on it` : '', verificationWarning ?? '', dependencyWarning ?? '', wipWarning ?? '', closeText({ recorded, nudge })].filter(Boolean);
      return {
        exit,
        json: { ok: true, id: t.id, status: displayStatus, paused: displayPaused, blocked_next_actor: after?.metadata.blockedNextActor ?? null, release: release ?? null, decision: decision ?? null, recorded: recorded ?? null, nudge: nudge ?? null, verification_warning: verificationWarning ?? null, dependency_warning: dependencyWarning ?? null, wip_warning: wipWarning ?? null, regenerated: regenerated ?? null, existing_next: existingNext ?? null },
        text: more.length ? `${text}\n${more.join('\n')}` : text,
      };
    }
    default:
      throw new UsageError(`unknown command\n${TASK_USAGE}`);
  }
}

/** Read a JSON file (or stdin for "-") holding an array or an object. */
function jsonFile<T>(path: string | undefined, shape: 'array' | 'object'): T | undefined {
  if (path === undefined) return undefined;
  let v: unknown;
  try {
    v = JSON.parse(readFileSync(path === '-' ? 0 : path, 'utf8'));
  } catch (e) {
    throw new UsageError(`${path}: ${e instanceof Error ? e.message : e}`);
  }
  if (shape === 'array' ? !Array.isArray(v) : !v || typeof v !== 'object' || Array.isArray(v)) {
    throw new UsageError(`${path}: expected a JSON ${shape}`);
  }
  return v as T;
}

/** True when `a` is the value of a `--flag value` pair (not a positional). */
function isFlagValue(args: string[], a: string): boolean {
  const i = args.indexOf(a);
  return i > 0 && args[i - 1].startsWith('--') && !['--claim', '--reclaim', '--include-complete', '--include-upcoming', '--text', '--auto-only', '--include-cleanup'].includes(args[i - 1]);
}
