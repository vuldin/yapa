/**
 * The ready queue: which task in a collection to start next, and (with
 * `claim`) claiming it in the same call. It offers unclaimed tasks whose next
 * step an agent may take: pending work whose dependencies are complete and
 * nobody holds, intake whose definition of ready is complete and whose
 * admission permits acceptance (the claim accepts it first), lapsed
 * in-progress reclaims, and verifying tasks an agent may perform (the claim
 * keeps them verifying). Person-blocked tasks and tasks behind an unresolved
 * spec gate are skipped with the reason reported; with an active project spec,
 * a pending or intake task whose check is missing or stale (a spec-check
 * gate) is still offered so the claim attempt can refresh it.
 *
 * Order: tasks "near" live work last (their soft scope, `claim_scope`,
 * overlaps something claimed), then priority, then due date (earliest first,
 * none last), then how many open tasks each one unblocks, then age.
 */
import { withCollectionRemote, withRecordRemote } from '../sync/remotes.js';
import { staleFindings } from '../memory/sweep.js';
import { getDocumentsByFilter } from '../store/index.js';
import { getConfig, type WipCapMode, type WipStage } from '../config.js';
import { collectionSize } from '../memory/compact.js';
import type { Lease } from '../sync/backend.js';
import { coordinatedLocally, requireCoordination } from '../sync/coordination.js';
import { LEASE_TTL_DEFAULT, LEASE_TTL_MIN } from '../sync/local-coordination.js';
import { claimKey, claimSession, claimTask, claimsFor, describeClaim, describeHolder, releaseTaskClaim, TaskClaimedError, type ClaimOptions, type ClaimResult } from './claim.js';
import { getTask, TaskStatusMismatchError, updateTask } from './update.js';
import { describeWaits, openWaits } from './close.js';
import { taskNeedsPeople } from './waiting.js';
import { taskNeedsPerson, type PersonGateSubject } from './person-gate.js';
import { isUpcoming } from './recurrence.js';
import { metadataList } from '../metadata-adapter.js';
import { isFinalFlowRole, isProgramTask, isTaskClosed, isTaskPaused, missingDefinitionOfReady, TaskDefinitionOfReadyError, TaskFlowError } from './status.js';
import { isWorkstreamFlowParent } from '../flows/workstream.js';
import { TaskWipCapError, wipCapFor, wipCapSkipReason, wipUsage } from './wip.js';
import { evaluateTaskSpecAdmission, isDecisionTask, isSpecExemptTask, TaskSpecAdmissionError } from '../specs/admission.js';
import { getActiveProjectSpec, getProjectSpecHead, type ProjectSpecRevision } from '../specs/store.js';
import { getSpecRevalidation, specRevalidationHoldMessage, SpecRevalidationHoldError } from '../specs/revalidation.js';
import { taskSpecSurfaceView, type TaskSpecSurfaceView } from '../specs/surface.js';

const PRIORITY_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };

/** The raw spec-change gate a task carries, when it still names a target to check. */
function storedSpecChangeGate(metadata: Record<string, any>): { reason: string; target: string } | undefined {
  let gate = metadata.spec_gate;
  if (typeof gate === 'string') {
    try { gate = JSON.parse(gate); } catch { return undefined; }
  }
  if (!gate || typeof gate !== 'object' || Array.isArray(gate)) return undefined;
  if (gate.kind !== 'spec-change' || typeof gate.target !== 'string' || !gate.target) return undefined;
  return {
    reason: typeof gate.reason === 'string' && gate.reason ? gate.reason : 'waiting on an open spec-change batch',
    target: gate.target,
  };
}

export interface NextOptions extends ClaimOptions {
  collection: string;
  /**
   * Pre-resolved claims for callers that already read them (the Session panel
   * must not contact a remote coordination surface just to render its lists).
   * Omit to resolve claims for the collection normally.
   */
  claims?: ReadonlyMap<string, Lease>;
  /** Only tasks carrying every one of these tags. */
  tags?: string[];
  /** Skip tasks carrying any of these tags. */
  excludeTags?: string[];
  /** Claim the first ready task (trying the next one if a claim is refused). */
  claim?: boolean;
  /** Only tasks tagged `auto` (an unattended session may do all of it). */
  autoOnly?: boolean;
  /** Offer cleanup items even when tasks are ready (default: only when none is, or the findings backlog is over FINDINGS_CLEANUP_THRESHOLD). */
  includeCleanup?: boolean;
  /** Only offer/claim this cleanup item (for example cleanup:reconcile); ready tasks are not offered. */
  cleanupKey?: string;
  /** Which queue to read: ready work (default) or the verification queue of verifying tasks. */
  queue?: 'ready' | 'verification';
  /**
   * Scope the queue to one parent task: only its open, workable children
   * (direct `depends_on`) that nobody else holds are offered. Selecting a
   * parent is not exclusive; several sessions may share it.
   */
  parent?: string;
}

/**
 * Upkeep offered when no task is ready, each claimable as a lease on its key:
 *   cleanup:triage      open tasks not yet tagged auto or needs-human (only in
 *                       a collection that already uses those tags)
 *   cleanup:findings    your open findings older than two days with no disposition
 *                       (also offered beside ready tasks once there are
 *                       FINDINGS_CLEANUP_THRESHOLD of them)
 *   cleanup:compaction  the collection is over the compaction threshold
 */
export interface CleanupItem {
  key: string;
  title: string;
  count: number;
  /** Set when another session holds this item. */
  held_by?: string;
  /** Candidate task ids for a cleanup item that names a batch (cleanup:reconcile). */
  task_ids?: string[];
}

export interface ReadyTask {
  id: string;
  title: string;
  collection: string;
  priority: string;
  status: string;
  due_date?: number;
  /** Open tasks in the collection that wait on this one. */
  unblocks: number;
  /** Live claims whose scope overlaps this task's soft scope (`claim_scope`). */
  near: string[];
  /** in_progress before, but its claim lapsed: someone started and went quiet. */
  lapsed: boolean;
  /** The check that admitted this task, when a project spec applies. */
  spec?: TaskSpecSurfaceView;
}

export interface NextResult {
  /** The queue this result came from. */
  queue: 'ready' | 'verification';
  /** The parent this queue was scoped to, when one was. */
  parent?: { id: string; title: string; children: number; open: number };
  ready: ReadyTask[];
  skipped: Array<{ id: string; reason: string; spec?: TaskSpecSurfaceView }>;
  /** False when live claims could not be read (offline): readiness then ignores claims. */
  claimsKnown: boolean;
  /** With `claim`: what happened to the task that was claimed (or the last refusal). */
  claimed?: ClaimResult;
  /**
   * The first configured WIP cap that hid work, in the fixed stage order
   * (in_progress, then verifying). Every task held by any reached cap is also
   * named in `skipped` with its own reason.
   */
  wipCap?: { collection: string; stage: WipStage; count: number; limit: number; mode: WipCapMode; user: string };
  /** Upkeep when nothing is ready (or with includeCleanup). */
  cleanup: CleanupItem[];
}


/** Keys of this machine's expired (not yet pruned) leases in `collection`. */
async function expiredLeaseKeys(collection: string): Promise<Set<string>> {
  try {
    const r = await (await requireCoordination()).leaseList(collection, true);
    return new Set(r.leases.filter(l => l.expired).map(l => l.key));
  } catch {
    return new Set();
  }
}

/**
 * An in_progress task whose claim is gone: the same lapsed rule the ready
 * queue uses to decide that nobody is actually working it.
 */
function lapsedInProgress(
  d: { id: string; metadata: Record<string, any> },
  claims: Map<string, Lease> | undefined,
  local: boolean,
  expired: Set<string> | undefined,
  now: number,
): boolean {
  if (d.metadata.status !== 'in_progress') return false;
  if (!claims || claims.has(d.id) || d.metadata.claim_unshared) return false;
  if (local && !expired?.has(d.id)) {
    const quiet = now - Number(d.metadata.updated_at ?? d.metadata.created_at ?? 0);
    if (quiet < LEASE_TTL_DEFAULT) return false;
  }
  return true;
}

export async function nextTasks(opts: NextOptions): Promise<NextResult> {
  if (opts.claim) {
    const hold = getSpecRevalidation(opts.collection);
    if (hold) throw new SpecRevalidationHoldError(hold, specRevalidationHoldMessage(hold, 'task claims'));
  }
  // Several remotes: under the remote its collection syncs to (its username, claims and counters).
  return withCollectionRemote(opts.collection, () => nextTasksHere(opts));
}

async function nextTasksHere(opts: NextOptions): Promise<NextResult> {
  const queue = opts.queue ?? 'ready';
  const verificationQueue = queue === 'verification';
  const docs = (await getDocumentsByFilter(opts.collection, { type: 'task' }, 5000).catch(() => [])).filter(d => d.metadata.archived !== true);
  const nowS = Math.floor(Date.now() / 1000);
  // A recurring occurrence that hasn't opened yet isn't offered, and isn't counted as open work.
  const open = docs.filter(d => !isTaskClosed(d.metadata) && !isUpcoming(d.metadata, nowS));
  const byId = new Map(docs.map(d => [d.id, d]));
  const claims = opts.claims !== undefined ? new Map(opts.claims) : await claimsFor(opts.collection);
  let activeSpec: ProjectSpecRevision | null = null;
  let specHead: Awaited<ReturnType<typeof getProjectSpecHead>> = null;
  let specError: string | undefined;
  try {
    activeSpec = await getActiveProjectSpec(opts.collection);
    if (activeSpec) specHead = await getProjectSpecHead(opts.collection);
  } catch (e) {
    specError = e instanceof Error ? e.message : String(e);
  }
  const openWaitIds = new Set<string>();
  for (const d of open) {
    const listed = metadataList(d.metadata.waits_on);
    if (!listed.length) continue;
    const waits = await openWaits(d.metadata, opts.collection).catch(() => []);
    for (const wait of waits) {
      openWaitIds.add(wait.id);
      if (!listed.includes(wait.id)) for (const id of listed) openWaitIds.add(id);
    }
  }
  const personSubjects = new Map<string, PersonGateSubject>();
  for (const d of open) {
    const specView = taskSpecSurfaceView(d.metadata, activeSpec, { headCreatedAt: specHead?.createdAt });
    const rawRequest = d.metadata.spec_change_request;
    const request = rawRequest && typeof rawRequest === 'object' && !Array.isArray(rawRequest)
      ? {
        publishedRevisionId: typeof rawRequest.publishedRevisionId === 'string'
          ? rawRequest.publishedRevisionId
          : undefined,
      }
      : undefined;
    personSubjects.set(d.id, {
      id: d.id,
      paused: isTaskPaused(d.metadata),
      ...(typeof d.metadata.blockedNextActor === 'string' ? { blockedNextActor: d.metadata.blockedNextActor } : {}),
      tags: metadataList(d.metadata.tags),
      ...(specView.gate
        ? {
          specGate: {
            kind: specView.gate.kind,
            nextActor: specView.gate.next_actor,
            ...(specView.gate.target ? { target: specView.gate.target } : {}),
          },
        }
        : {}),
      ...(request ? { specChangeRequest: request } : {}),
      waitsOn: metadataList(d.metadata.waits_on),
      dependsOn: metadataList(d.metadata.depends_on),
    });
  }
  const live: Lease[] = claims ? [...claims.values()] : [];
  // On this machine an in_progress task with no lease may predate claims
  // here (local-only collections and sync-off ones got them in 1.10), or come
  // from a YAPA process that doesn't take them yet: it counts as lapsed only
  // once its lease expired, or, with no lease on record, once it has been
  // untouched for a default TTL.
  const local = coordinatedLocally(opts.collection);
  const expired = local ? await expiredLeaseKeys(opts.collection) : undefined;

  // Soft scope of what is live right now: the leases' own scope plus the
  // claimed tasks' claim_scope.
  const liveScope = new Map<string, string>();
  for (const l of live) {
    for (const s of l.scope) if (s !== `key:${l.key}`) liveScope.set(s, l.key);
    for (const s of metadataList(byId.get(l.key)?.metadata.claim_scope)) liveScope.set(s, l.key);
  }

  const openIds = new Set(open.map(d => d.id));
  const skipped: NextResult['skipped'] = [];
  const ready: ReadyTask[] = [];
  const depCache = new Map<string, string | undefined>();
  const depStatus = async (id: string): Promise<string | undefined> => {
    if (byId.has(id)) return byId.get(id)!.metadata.status;
    if (!depCache.has(id)) depCache.set(id, (await getTask(id).catch(() => null))?.metadata.status);
    return depCache.get(id);
  };

  let scoped = open;
  let parentScope: NextResult['parent'];
  if (opts.parent) {
    const parent = byId.get(opts.parent) ?? await getTask(opts.parent).catch(() => null);
    if (!parent) throw new TaskFlowError(`Task ${opts.parent} not found: the queue cannot be scoped to it`);
    if (!isProgramTask(parent.metadata)) {
      throw new TaskFlowError(`${opts.parent} is not a parent task (a program or flow parent); its queue cannot be scoped to it`);
    }
    const childIds = new Set(metadataList(parent.metadata.depends_on));
    scoped = open.filter(d => childIds.has(d.id));
    parentScope = {
      id: parent.id,
      title: 'title' in parent ? String(parent.title) : String((parent as { content?: string }).content ?? ''),
      children: childIds.size,
      open: scoped.length,
    };
  }
  const candidates = verificationQueue ? scoped.filter(d => d.metadata.status === 'verifying') : scoped;
  for (const d of candidates) {
    const tags = metadataList(d.metadata.tags);
    if (isProgramTask(d.metadata)) {
      skipped.push({ id: d.id, reason: 'program parent (tracker, not work)' });
      continue;
    }
    if (isFinalFlowRole(d.metadata.flow_role)) {
      let waitingOnPlan = false;
      for (const parentId of metadataList(d.metadata.blocks)) {
        const parent = byId.get(parentId) ?? await getTask(parentId).catch(() => null);
        const parentPhase = parent?.metadata.flow_phase ?? 'plan';
        if (parent
          && isWorkstreamFlowParent(parent.metadata)
          && (parentPhase === 'plan' || parentPhase === 'clarify')) {
          waitingOnPlan = true;
          break;
        }
      }
      if (waitingOnPlan) {
        skipped.push({ id: d.id, reason: 'waiting on flow plan or clarification' });
        continue;
      }
    }
    if (opts.tags?.length && !opts.tags.every(t => tags.includes(t))) continue;
    if (opts.excludeTags?.some(t => tags.includes(t))) {
      skipped.push({ id: d.id, reason: `tagged ${opts.excludeTags.filter(t => tags.includes(t)).join(', ')}` });
      continue;
    }
    const people = taskNeedsPeople(tags);
    if (people) {
      skipped.push({ id: d.id, reason: `needs a person (${people.length ? people.join(', ') : 'anyone'})` });
      continue;
    }
    if (opts.autoOnly && !tags.includes('auto')) {
      skipped.push({ id: d.id, reason: 'not tagged auto' });
      continue;
    }
    const status = d.metadata.status ?? 'pending';
    if (isTaskPaused(d.metadata)) {
      skipped.push({ id: d.id, reason: `blocked${d.metadata.blockedReason ? `: ${d.metadata.blockedReason}` : ''}` });
      continue;
    }
    if (specError && !isSpecExemptTask(d.metadata) && !verificationQueue && (status === 'pending' || status === 'proposed')) {
      skipped.push({ id: d.id, reason: `project spec is unavailable: ${specError}` });
      continue;
    }
    if (activeSpec && !isSpecExemptTask(d.metadata) && !verificationQueue && (status === 'pending' || status === 'proposed')) {
      const spec = taskSpecSurfaceView(d.metadata, activeSpec, { headCreatedAt: specHead?.createdAt });
      // Intake accepted by an agent needs the same complete definition of
      // ready as a pending task offered for a claim.
      const missing = missingDefinitionOfReady(d.metadata);
      if (missing.length) {
        skipped.push({ id: d.id, reason: `definition of ready is incomplete (${missing.join(', ')})` });
        continue;
      }
      // A missing or stale spec-check gate is retried by accepting or
      // claiming the task; an agent may also resolve a definition-of-ready
      // gate. A spec-change or spec-clarity gate waits for its next actor to
      // resolve the scope or spec first, and a human-next gate waits on a
      // person; offering any of them as ready would report work that cannot
      // be started.
      if (spec.gate && (spec.gate.next_actor === 'human'
          || (spec.gate.kind !== 'spec-check' && spec.gate.kind !== 'definition-of-ready'))) {
        skipped.push({ id: d.id, reason: spec.gate.reason, spec });
        continue;
      }
      // A stored spec-change gate with a live target still refuses the
      // claim even if the view treats the gate as stale because the check
      // now admits; do not offer work the claim attempt must refuse.
      const storedSpecChange = storedSpecChangeGate(d.metadata);
      if (storedSpecChange) {
        const target = byId.get(storedSpecChange.target)
          ?? await getTask(storedSpecChange.target).catch(() => null);
        if (target && !isTaskClosed(target.metadata)) {
          skipped.push({ id: d.id, reason: storedSpecChange.reason, spec });
          continue;
        }
      }
      // Pending tasks whose check is missing or stale stay claimable in the
      // queue: the claim attempt refreshes the check and records the gate if
      // it fails.
      if (status === 'proposed') {
        const admission = evaluateTaskSpecAdmission(d.metadata.spec_check, activeSpec);
        if (!admission.ready && !(spec.gate && spec.gate.kind === 'spec-check')) {
          skipped.push({ id: d.id, reason: admission.reason ?? 'spec admission required', spec });
          continue;
        }
      }
    }
    // Intake in a collection without an active spec still needs a complete
    // definition of ready before an agent can accept it.
    if (status === 'proposed' && !activeSpec && !isSpecExemptTask(d.metadata)) {
      const missing = missingDefinitionOfReady(d.metadata);
      if (missing.length) {
        skipped.push({ id: d.id, reason: `definition of ready is incomplete (${missing.join(', ')})` });
        continue;
      }
    }
    // Program parents, decisions, spec-change requests and supervisor ledger
    // rows are not ordinary claimable work; never offer them as intake.
    if (status === 'proposed' && isSpecExemptTask(d.metadata)) {
      skipped.push({ id: d.id, reason: 'not claimable work (program, decision, spec-change request or supervisor ledger)' });
      continue;
    }
    if (status === 'verifying' && !claims) {
      skipped.push({ id: d.id, reason: 'verifying (claims unknown: offline)' });
      continue;
    }
    const held = claims?.get(d.id);
    if (held) {
      skipped.push({ id: d.id, reason: `claimed by ${describeHolder(held, undefined, opts.session)}` });
      continue;
    }
    if (status === 'in_progress' && !claims) {
      skipped.push({ id: d.id, reason: 'in_progress (claims unknown: offline)' });
      continue;
    }
    if (status === 'in_progress' && d.metadata.claim_unshared) {
      skipped.push({ id: d.id, reason: 'in_progress (claimed on this machine, not shared yet)' });
      continue;
    }
    if (status === 'in_progress' && local && !expired?.has(d.id)) {
      const quiet = nowS - Number(d.metadata.updated_at ?? d.metadata.created_at ?? 0);
      if (quiet < LEASE_TTL_DEFAULT) {
        const left = Math.ceil((LEASE_TTL_DEFAULT - quiet) / 60);
        skipped.push({ id: d.id, reason: `in_progress with no claim on record (started without one); offered again after ${left} min untouched` });
        continue;
      }
    }
    if (status === 'verifying' && d.metadata.claim_unshared) {
      skipped.push({ id: d.id, reason: 'verifying (claimed on this machine, not shared yet)' });
      continue;
    }
    const waiting: string[] = [];
    for (const dep of metadataList(d.metadata.depends_on)) {
      const s = await depStatus(dep);
      if (s !== undefined && s !== 'complete') {
        const meta = byId.get(dep)?.metadata ?? (await getTask(dep).catch(() => null))?.metadata;
        waiting.push(meta && isDecisionTask(meta)
          ? `decision ${dep} (needed${meta.decision_needed.owner ? `, for ${meta.decision_needed.owner}` : ''})`
          : dep);
      }
    }
    if (waiting.length) {
      skipped.push({ id: d.id, reason: `waiting on ${waiting.join(', ')}` });
      continue;
    }
    const waits = metadataList(d.metadata.waits_on).length ? await openWaits(d.metadata, opts.collection) : [];
    if (waits.length) {
      skipped.push({ id: d.id, reason: describeWaits(waits) });
      continue;
    }
    if (taskNeedsPerson(personSubjects.get(d.id)!, openWaitIds, personSubjects)) {
      skipped.push({ id: d.id, reason: 'needs a person' });
      continue;
    }
    const near = [...new Set(metadataList(d.metadata.claim_scope).filter(s => liveScope.has(s)).map(s => liveScope.get(s)!))];
    ready.push({
      id: d.id,
      title: d.content,
      collection: opts.collection,
      priority: d.metadata.priority ?? 'medium',
      status,
      ...(d.metadata.due_date ? { due_date: Number(d.metadata.due_date) } : {}),
      unblocks: metadataList(d.metadata.blocks).filter(b => openIds.has(b)).length,
      near,
      lapsed: status === 'in_progress',
      ...(activeSpec ? { spec: taskSpecSurfaceView(d.metadata, activeSpec, { headCreatedAt: specHead?.createdAt }) } : {}),
    });
  }

  const created = (id: string) => Number(byId.get(id)?.metadata.created_at ?? 0);
  ready.sort((a, b) =>
    (a.near.length ? 1 : 0) - (b.near.length ? 1 : 0)
    || (PRIORITY_RANK[a.priority] ?? 2) - (PRIORITY_RANK[b.priority] ?? 2)
    || (a.due_date ?? Infinity) - (b.due_date ?? Infinity)
    || b.unblocks - a.unblocks
    || created(a.id) - created(b.id));

  let wipCap: NextResult['wipCap'];
  const claimStageOf = (r: ReadyTask): WipStage => (verificationQueue || r.status === 'verifying' ? 'verifying' : 'in_progress');
  if (!opts.cleanupKey && ready.length && claims) {
    // The default queue now carries in_progress, intake and verifying work:
    // a full cap holds only the tasks the cap covers, never another stage's.
    for (const stage of ['in_progress', 'verifying'] as WipStage[]) {
      if (!ready.some(r => claimStageOf(r) === stage)) continue;
      const cap = wipCapFor(opts.collection, stage);
      if (!cap) continue;
      const usage = wipUsage({ collection: opts.collection, stage, docs: open, claims });
      if (!usage || usage.count < usage.limit) continue;
      const reason = wipCapSkipReason(opts.collection, stage, usage);
      const keep: ReadyTask[] = [];
      for (const r of ready) {
        if (claimStageOf(r) === stage) skipped.push({ id: r.id, reason });
        else keep.push(r);
      }
      if (keep.length !== ready.length && !wipCap) {
        wipCap = {
          collection: opts.collection, stage, count: usage.count, limit: usage.limit, mode: cap.mode, user: usage.user,
        };
      }
      ready.length = 0;
      ready.push(...keep);
    }
  }

  const result: NextResult = {
    queue,
    ready: verificationQueue ? ready : (opts.cleanupKey ? [] : ready),
    skipped,
    claimsKnown: claims !== undefined,
    ...(wipCap ? { wipCap } : {}),
    ...(parentScope ? { parent: parentScope } : {}),
    cleanup: [],
  };
  const session = claimSession(opts.session);
  // A parent-scoped queue is that parent's children only: no collection upkeep.
  if (!verificationQueue && !parentScope) {
    if (opts.cleanupKey) result.cleanup = await cleanupItems(opts.collection, open, claims, [opts.cleanupKey], session, local, expired);
    else if (!ready.length || opts.includeCleanup) result.cleanup = await cleanupItems(opts.collection, open, claims, undefined, session, local, expired);
    else result.cleanup = (await cleanupItems(opts.collection, open, claims, ['cleanup:findings'], session, local, expired))
      .filter(c => c.count >= getConfig().FINDINGS_CLEANUP_THRESHOLD);
  }
  if (!opts.claim) return result;

  const { collection: _c, tags: _t, excludeTags: _x, claim: _k, autoOnly: _a, includeCleanup: _i, cleanupKey: _ck, queue: _q, parent: _p, ...claimOpts } = opts;
  if (parentScope && !verificationQueue && !ready.length) return result;
  if (verificationQueue || !opts.cleanupKey) {
    const specRefused = new Set<string>();
    for (const r of ready) {
      let preClaim: ClaimResult | undefined;
      let claimId = r.id;
      try {
        if (r.status === 'proposed') {
          // Intake becomes claimable only after acceptance. Hold the claim
          // lease first so two sessions cannot both run the acceptance
          // assessment (or accept over a task a person has since moved), then
          // accept from the expected proposed status and claim it.
          const raw = byId.get(r.id);
          if (!raw) throw new Error(`Task ${r.id} not found`);
          preClaim = await claimTask(r.id, opts.collection, raw.metadata, { ...claimOpts, wipStage: 'in_progress' });
          // The first push may re-key an unsynced task; everything after this
          // (acceptance, claim, release) must use the id the lease is on.
          if (preClaim.kind === 'refused') {
            result.claimed = preClaim;
            skipped.push({ id: preClaim.id, reason: `claim refused: ${describeClaim(preClaim)}` });
            continue;
          }
          claimId = preClaim.id;
          await updateTask(claimId, { status: 'pending' }, { ...claimOpts, expectedStatus: 'proposed' });
        }
        const claimStatus: 'verifying' | 'in_progress' = r.status === 'verifying' ? 'verifying' : 'in_progress';
        const u = await updateTask(claimId, { status: claimStatus }, r.status === 'proposed'
          ? { ...claimOpts, expectedStatus: 'pending' }
          : claimOpts);
        preClaim = undefined;
        result.claimed = u.claim ?? { kind: 'local', id: u.id };
        if (specRefused.size) result.ready = result.ready.filter(t => !specRefused.has(t.id));
        return result;
      } catch (e) {
        if (preClaim?.kind === 'granted') {
          await releaseTaskClaim(claimId, opts.collection, 'pending', claimOpts.session).catch(() => undefined);
        }
        if (e instanceof TaskClaimedError) {
          // Lost a race for this one: note it and try the next.
          result.claimed = e.result;
          skipped.push({ id: claimId, reason: `claim refused: ${e.message}` });
          continue;
        }
        if (e instanceof TaskSpecAdmissionError || e instanceof TaskDefinitionOfReadyError) {
          specRefused.add(r.id);
          skipped.push({ id: claimId, reason: `claim refused: ${e.message}` });
          continue;
        }
        if (e instanceof TaskStatusMismatchError
            || (e instanceof TaskWipCapError && r.status === 'proposed')) {
          skipped.push({ id: claimId, reason: `claim refused: ${e.message}` });
          continue;
        }
        throw e;
      }
    }
    if (specRefused.size) result.ready = result.ready.filter(t => !specRefused.has(t.id));
  }
  // Nothing to start: take the first cleanup item nobody else holds. The same
  // session may renew its own lease so an audit run can drain several batches.
  const now = Math.floor(Date.now() / 1000);
  for (const c of result.cleanup) {
    if (c.held_by) {
      const lease = claims?.get(c.key);
      if (!lease || lease.holder.session !== session || lease.holder.user !== getConfig().USERNAME) continue;
      const expiresAt = Number(lease.expires_at);
      const acquiredAt = Number(lease.acquired_at ?? 0);
      const heartbeatAt = Number(lease.heartbeat_at ?? acquiredAt);
      // Do not extend the lease past its original deadline: same-session
      // renewal exists to drain the current audit's batches, not to hold the
      // item indefinitely (and not to resurrect a stale heartbeat).
      const maxAge = acquiredAt > 0 && Number.isFinite(expiresAt) && expiresAt > acquiredAt
        ? expiresAt - acquiredAt
        : Math.max(Number(lease.ttl_seconds) || 0, LEASE_TTL_DEFAULT);
      if (!Number.isFinite(expiresAt) || expiresAt <= now
        || !Number.isFinite(heartbeatAt) || heartbeatAt <= 0 || now - heartbeatAt >= maxAge) continue;
      const remaining = Math.floor(expiresAt - now);
      if (remaining < LEASE_TTL_MIN) continue;
      const r = await claimKey(opts.collection, c.key, { ...claimOpts, ttlSeconds: remaining });
      result.claimed = r;
      if (r.kind !== 'refused') return result;
      c.held_by = r.conflicts.map(x => describeHolder(x.lease, undefined, session)).join('; ');
      continue;
    }
    const r = await claimKey(opts.collection, c.key, claimOpts);
    result.claimed = r;
    if (r.kind !== 'refused') return result;
    c.held_by = r.conflicts.map(x => describeHolder(x.lease, undefined, session)).join('; ');
  }
  return result;
}


async function cleanupItems(
  collection: string, open: Array<{ id: string; metadata: Record<string, any> }>, claims: Map<string, Lease> | undefined,
  only?: string[], session?: string, local = false, expired?: Set<string>,
): Promise<CleanupItem[]> {
  const items: CleanupItem[] = [];
  const want = (key: string) => !only || only.includes(key);
  const triageTag = (tags: string[]) => tags.includes('auto') || tags.includes('needs-human') || tags.some(t => t.startsWith('needs:'));
  const triageable = open.filter(d => !isProgramTask(d.metadata));
  if (want('cleanup:triage') && triageable.some(d => triageTag(metadataList(d.metadata.tags)))) {
    const untriaged = triageable.filter(d => !triageTag(metadataList(d.metadata.tags))).length;
    if (untriaged) items.push({ key: 'cleanup:triage', title: `Triage ${untriaged} open task(s): tag each auto or needs-human (and needs:<user> when one person must take it)`, count: untriaged });
  }
  const findings = want('cleanup:findings') ? await staleFindings(collection) : [];
  if (findings.length) {
    items.push({
      key: 'cleanup:findings', count: findings.length,
      title: `Give ${findings.length} of your open finding(s) a disposition (decision, task, limitation or no-action); \`yapa memory sweep-findings --collection ${collection}\` lists the ones that are only progress notes`,
    });
  }
  const size = want('cleanup:compaction') ? await collectionSize(collection).catch(() => 0) : 0;
  if (want('cleanup:compaction') && size >= getConfig().COMPACTION_THRESHOLD) items.push({ key: 'cleanup:compaction', title: `Compact the collection (${size} memories): compaction_suggest, then compaction_apply`, count: size });
  if (want('cleanup:reconcile')) {
    const now = Math.floor(Date.now() / 1000);
    const cutoff = now - getConfig().TASK_RECONCILE_AGE_DAYS * 86400;
    const stale = open
      .filter(d => !claims?.has(d.id)
        && (d.metadata.status !== 'in_progress' || lapsedInProgress(d, claims, local, expired, now))
        && (!Number.isFinite(Number(d.metadata.reviewed_at)) || Number(d.metadata.reviewed_at ?? 0) <= 0 || Number(d.metadata.reviewed_at) < cutoff))
      .sort((a, b) => Number(a.metadata.reviewed_at ?? 0) - Number(b.metadata.reviewed_at ?? 0)
        || Number(a.metadata.updated_at ?? 0) - Number(b.metadata.updated_at ?? 0));
    if (stale.length) {
      items.push({
        key: 'cleanup:reconcile',
        count: stale.length,
        title: `Reconcile ${stale.length} open task(s) with actual state: verify done, duplicate or stale, then mark each reviewed`,
        task_ids: stale.slice(0, getConfig().TASK_RECONCILE_BATCH).map(d => d.id),
      });
    }
  }
  for (const it of items) {
    const l = claims?.get(it.key);
    if (l) it.held_by = describeHolder(l, undefined, session);
  }
  return items;
}
