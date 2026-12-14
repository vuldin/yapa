/**
 * Claim details carried on the task document itself.
 *
 * Leases remain the authority for granting and refusing a claim, but the
 * holder is also written to task metadata so the local store (and the DSH
 * Session panel) has it after a normal pull, without asking a remote/MCP
 * reader. The lease expiry is refreshed here by the session heartbeat.
 */
import type { Lease } from '../sync/backend.js';

export interface TaskClaimMetadata {
  user: string;
  session: string;
  device: string | null;
  acquired_at: number;
  heartbeat_at: number;
  expires_at: number;
  ttl_seconds: number;
  shared: true;
}

export interface ClaimableTask {
  id: string;
  collection: string;
  metadata: Record<string, any>;
}

/** The durable form stored in a task's `claim` metadata key. */
export function claimMetadataFromLease(lease: Lease): TaskClaimMetadata {
  return {
    user: lease.holder.user,
    session: lease.holder.session,
    device: lease.holder.device ?? null,
    acquired_at: lease.acquired_at,
    heartbeat_at: lease.heartbeat_at,
    expires_at: lease.expires_at,
    ttl_seconds: lease.ttl_seconds,
    shared: true,
  };
}

/** Read the durable claim detail from task metadata, if present and valid. */
export function claimMetadataOf(metadata: Record<string, any> | undefined | null): TaskClaimMetadata | undefined {
  let raw = metadata?.claim;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { return undefined; }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  if (raw.shared === false) return undefined;
  const user = typeof raw.user === 'string' ? raw.user : '';
  const session = typeof raw.session === 'string' ? raw.session : '';
  if (!user || !session) return undefined;
  const acquired = Number(raw.acquired_at);
  if (!Number.isFinite(acquired)) return undefined;
  const ttl = Number(raw.ttl_seconds);
  const expires = Number(raw.expires_at);
  const heartbeat = Number(raw.heartbeat_at);
  return {
    user,
    session,
    device: typeof raw.device === 'string' ? raw.device : null,
    acquired_at: acquired,
    heartbeat_at: Number.isFinite(heartbeat) ? heartbeat : acquired,
    expires_at: Number.isFinite(expires) ? expires : acquired + (Number.isFinite(ttl) && ttl > 0 ? ttl : 7200),
    ttl_seconds: Number.isFinite(ttl) && ttl > 0 ? ttl : 7200,
    shared: true,
  };
}

/** A lease reconstructed from task metadata, for local claim displays. */
export function claimLeaseFromTask(
  task: ClaimableTask,
  nowSeconds = Math.floor(Date.now() / 1000),
): Lease | undefined {
  const claim = claimMetadataOf(task.metadata);
  if (!claim) return undefined;
  return {
    collection: task.collection,
    key: task.id,
    holder: { user: claim.user, session: claim.session, device: claim.device },
    title: null,
    scope: [`key:${task.id}`],
    ttl_seconds: claim.ttl_seconds,
    acquired_at: claim.acquired_at,
    heartbeat_at: claim.heartbeat_at,
    expires_at: claim.expires_at,
    expired: claim.expires_at <= nowSeconds,
    took_over_from: null,
  };
}

/**
 * Live claims in a local task list, from local task metadata only.
 * In-progress tasks without claim metadata are left out; callers can still
 * apply their own local-marker fallback.
 */
export function localClaimsFor(
  tasks: readonly ClaimableTask[],
  nowSeconds = Math.floor(Date.now() / 1000),
): Map<string, Lease> {
  const out = new Map<string, Lease>();
  for (const task of tasks) {
    if (task.metadata?.status !== 'in_progress') continue;
    const lease = claimLeaseFromTask(task, nowSeconds);
    if (lease && !lease.expired) out.set(task.id, lease);
  }
  return out;
}
