/**
 * Opt-in WIP caps for task claims (docs/lean-flow.md section 4).
 *
 * A cap is configured per collection and per stage (`in_progress`, `verifying`)
 * through YAPA_WIP_CAPS and counts only the current user's live claims in that
 * collection, across their sessions. Other users' claims and blocked tasks do
 * not count. Caps are off until configured; task_next omits otherwise-ready
 * work at a full cap, while an explicit claim warns (default) or is refused
 * when YAPA_WIP_CAP_MODE=hard.
 */
import { getConfig, type WipCapMode, type WipStage } from '../config.js';
import type { Lease } from '../sync/backend.js';
import { isProgramTask } from './status.js';

export interface WipCap {
  stage: WipStage;
  limit: number;
  mode: WipCapMode;
}

export interface WipUsage {
  count: number;
  limit: number;
  /** True when this task is already one of the user's counted live claims (a renewal or reclaim). */
  taskCounted: boolean;
  user: string;
}

/** The configured cap for a collection and stage, or undefined when off. */
export function wipCapFor(collection: string, stage: WipStage): WipCap | undefined {
  const config = getConfig();
  const limit = config.WIP_CAPS[collection]?.[stage];
  return limit === undefined ? undefined : { stage, limit, mode: config.WIP_CAP_MODE };
}

/**
 * Count the current user's live claims in `stage` for `collection`.
 *
 * Docs and live claims are passed in so `task_next` can reuse the snapshot it
 * already read. Program parents are trackers and are excluded, matching the
 * flow report. A local claim that is not shared yet (`claim_unshared`) is still
 * this user's live claim and counts.
 */
export function wipUsage(args: {
  collection: string;
  stage: WipStage;
  docs: Array<{ id: string; metadata: Record<string, any> }>;
  claims: Map<string, Lease>;
  taskId?: string;
  user?: string;
}): WipUsage | undefined {
  const cap = wipCapFor(args.collection, args.stage);
  if (!cap) return undefined;
  const user = args.user ?? getConfig().USERNAME;
  const stageDocs = new Map<string, { id: string; metadata: Record<string, any> }>();
  for (const doc of args.docs) {
    if (doc.metadata.archived === true || doc.metadata.status !== args.stage || isProgramTask(doc.metadata)) continue;
    stageDocs.set(doc.id, doc);
  }
  const counted = new Set<string>();
  for (const lease of args.claims.values()) {
    if (lease.collection !== args.collection || lease.expired || lease.holder.user !== user) continue;
    if (stageDocs.has(lease.key)) counted.add(lease.key);
  }
  for (const doc of stageDocs.values()) {
    // claim_unshared is a local-only marker (excluded from sync) written by
    // this machine's user when coordination was unavailable, so it is our claim.
    if (typeof doc.metadata.claim_unshared === 'string' && doc.metadata.claim_unshared) counted.add(doc.id);
  }
  return {
    count: counted.size,
    limit: cap.limit,
    taskCounted: args.taskId !== undefined && counted.has(args.taskId),
    user,
  };
}

export function wipCapWarning(id: string, collection: string, stage: WipStage, usage: WipUsage): string {
  return `WIP cap warning: ${stage} in ${collection} already has ${usage.count}/${usage.limit} live claim(s) for ${usage.user}; ${id} was claimed anyway because YAPA_WIP_CAP_MODE=warn. Finish or release current work, or set YAPA_WIP_CAP_MODE=hard to refuse.`;
}

export function wipCapSkipReason(collection: string, stage: WipStage, usage: WipUsage): string {
  return `WIP cap reached for ${stage} in ${collection}: ${usage.count}/${usage.limit} live claim(s) for ${usage.user}; not offered until work leaves the stage or YAPA_WIP_CAPS is raised`;
}

/** Thrown when a hard-mode explicit claim would exceed a configured WIP cap. No lease is taken. */
export class TaskWipCapError extends Error {
  readonly code = 'wip_cap';
  constructor(readonly detail: {
    id: string;
    collection: string;
    stage: WipStage;
    count: number;
    limit: number;
    mode: WipCapMode;
    user: string;
  }) {
    super(`WIP cap reached for ${detail.stage} in ${detail.collection} (${detail.count}/${detail.limit} live claim(s) for ${detail.user}): ${detail.id} was not claimed and no lease was taken. Finish or release current work first, or raise YAPA_WIP_CAPS.`);
    this.name = 'TaskWipCapError';
  }
}
