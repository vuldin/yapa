/**
 * The ready queue: which task in a collection to start next, and (with
 * `claim`) claiming it in the same call. A task is ready when it is pending,
 * every task it depends on is complete, nobody holds a live claim on it, and
 * it passes the tag filters. An in_progress task whose claim lapsed (its
 * holder went quiet past the TTL) is offered again, marked as such.
 *
 * Order: tasks "near" live work last (their soft scope, `claim_scope`,
 * overlaps something claimed), then priority, then due date (earliest first,
 * none last), then how many open tasks each one unblocks, then age.
 */
import { staleFindings } from '../memory/sweep.js';
import { getDocumentsByFilter } from '../store/index.js';
import { getConfig } from '../config.js';
import { collectionSize } from '../memory/compact.js';
import type { Lease } from '../sync/backend.js';
import { coordinatedLocally, requireCoordination } from '../sync/coordination.js';
import { LEASE_TTL_DEFAULT } from '../sync/local-coordination.js';
import { claimKey, claimSession, claimsFor, describeHolder, TaskClaimedError, type ClaimOptions, type ClaimResult } from './claim.js';
import { getTask, updateTask } from './update.js';
import { describeWaits, openWaits } from './close.js';
import { taskNeedsPeople } from './waiting.js';
import { isUpcoming } from './recurrence.js';
import { metadataList } from '../metadata-adapter.js';
import { isFinalFlowRole, isProgramTask, isTaskClosed } from './status.js';
import { isWorkstreamFlowParent } from '../flows/workstream.js';

const PRIORITY_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };

export interface NextOptions extends ClaimOptions {
  collection: string;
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
}

export interface NextResult {
  /** The queue this result came from. */
  queue: 'ready' | 'verification';
  ready: ReadyTask[];
  skipped: Array<{ id: string; reason: string }>;
  /** False when live claims could not be read (offline): readiness then ignores claims. */
  claimsKnown: boolean;
  /** With `claim`: what happened to the task that was claimed (or the last refusal). */
  claimed?: ClaimResult;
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
  const queue = opts.queue ?? 'ready';
  const verificationQueue = queue === 'verification';
  const docs = (await getDocumentsByFilter(opts.collection, { type: 'task' }, 5000).catch(() => [])).filter(d => d.metadata.archived !== true);
  const nowS = Math.floor(Date.now() / 1000);
  // A recurring occurrence that hasn't opened yet isn't offered, and isn't counted as open work.
  const open = docs.filter(d => !isTaskClosed(d.metadata) && !isUpcoming(d.metadata, nowS));
  const byId = new Map(docs.map(d => [d.id, d]));
  const claims = await claimsFor(opts.collection);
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

  const candidates = verificationQueue ? open.filter(d => d.metadata.status === 'verifying') : open;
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
    if (status === 'proposed') {
      skipped.push({ id: d.id, reason: 'proposed (needs acceptance into ready)' });
      continue;
    }
    if (status === 'verifying' && !verificationQueue) {
      skipped.push({ id: d.id, reason: 'verifying (awaiting acceptance evidence)' });
      continue;
    }
    if (status === 'blocked') {
      skipped.push({ id: d.id, reason: `blocked${d.metadata.blockedReason ? `: ${d.metadata.blockedReason}` : ''}` });
      continue;
    }
    if (verificationQueue && !claims) {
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
      if (s !== undefined && s !== 'complete') waiting.push(dep);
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
    });
  }

  const created = (id: string) => Number(byId.get(id)?.metadata.created_at ?? 0);
  ready.sort((a, b) =>
    (a.near.length ? 1 : 0) - (b.near.length ? 1 : 0)
    || (PRIORITY_RANK[a.priority] ?? 2) - (PRIORITY_RANK[b.priority] ?? 2)
    || (a.due_date ?? Infinity) - (b.due_date ?? Infinity)
    || b.unblocks - a.unblocks
    || created(a.id) - created(b.id));

  const result: NextResult = {
    queue,
    ready: verificationQueue ? ready : (opts.cleanupKey ? [] : ready),
    skipped,
    claimsKnown: claims !== undefined,
    cleanup: [],
  };
  if (!verificationQueue) {
    if (opts.cleanupKey) result.cleanup = await cleanupItems(opts.collection, open, claims, [opts.cleanupKey], opts.session, local, expired);
    else if (!ready.length || opts.includeCleanup) result.cleanup = await cleanupItems(opts.collection, open, claims, undefined, opts.session, local, expired);
    else result.cleanup = (await cleanupItems(opts.collection, open, claims, ['cleanup:findings'], opts.session, local, expired))
      .filter(c => c.count >= getConfig().FINDINGS_CLEANUP_THRESHOLD);
  }
  if (!opts.claim) return result;

  const { collection: _c, tags: _t, excludeTags: _x, claim: _k, autoOnly: _a, includeCleanup: _i, cleanupKey: _ck, queue: _q, ...claimOpts } = opts;
  if (verificationQueue || !opts.cleanupKey) {
    const claimStatus: 'verifying' | 'in_progress' = verificationQueue ? 'verifying' : 'in_progress';
    for (const r of ready) {
      try {
        const u = await updateTask(r.id, { status: claimStatus }, claimOpts);
        result.claimed = u.claim ?? { kind: 'local', id: u.id };
        return result;
      } catch (e) {
        if (e instanceof TaskClaimedError) {
          // Lost a race for this one: note it and try the next.
          result.claimed = e.result;
          skipped.push({ id: r.id, reason: `claim refused: ${e.message}` });
          continue;
        }
        throw e;
      }
    }
  }
  // Nothing to start: take the first cleanup item nobody else holds. The same
  // session may renew its own lease so an audit run can drain several batches.
  const session = claimSession(claimOpts.session);
  for (const c of result.cleanup) {
    if (c.held_by) {
      const lease = claims?.get(c.key);
      if (!lease || lease.holder.session !== session || lease.holder.user !== getConfig().USERNAME) continue;
    }
    const r = await claimKey(opts.collection, c.key, claimOpts);
    result.claimed = r;
    if (r.kind !== 'refused') return result;
    c.held_by = r.conflicts.map(x => describeHolder(x.lease, undefined, opts.session)).join('; ');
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
  if (want('cleanup:triage') && open.some(d => triageTag(metadataList(d.metadata.tags)))) {
    const untriaged = open.filter(d => !triageTag(metadataList(d.metadata.tags))).length;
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
