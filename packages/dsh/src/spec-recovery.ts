/**
 * Durable post-approval work for the DSH spec approval card.
 *
 * The person's approval publishes a revision before the task revalidation
 * sweep finishes. The sweep normally runs in the background while this host
 * keeps the proposal card alive. If DSH restarts mid-sweep, that in-process
 * promise is gone: this module keeps a small durable job for the approved
 * revision, resumes the sweep through the same core publication path on
 * startup, and delivers the one completion message to the session's agent.
 *
 * Jobs are written when approval is recorded (after the revision is
 * published) and removed once the live background has completed; a job left
 * by a dead host is owned by that host's PID and can be resumed by the new
 * one. The host's agent service is optional (the plugin does not require it
 * as an injected dependency): if it is not available, delivery waits for the
 * agent to be created.
 *
 * Known limits: ownership liveness is the owner's PID/host (a recycled PID or
 * a live-but-stalled owner can delay takeover); a failed resume is retried on
 * each startup without a terminal failure notice; a crash after the
 * notification is marked sent but before the agent followup is not retried
 * (at-most-once, matching the client); and the job is written from the core
 * onApproved hook after publication, so a crash in the tiny window before that
 * hook is not resumed here (startup still reconciles orphan holds).
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import {
  LOCK_HOST,
  SPEC_REVALIDATION_UNREADABLE_BATCH,
  approveBaselineSpecChange,
  clearStaleSpecRevalidation,
  getConfig,
  getTask,
  isTaskClosed,
  listSpecRevalidations,
  pidAlive,
  publishHumanSpecChange,
  taskResolution,
  withFileLockSync,
  type SpecApprovalPublished,
  type SpecChangeTarget,
  type SpecRevalidationProgress,
} from '@yapa/core';
import { specDecisionMessage, type SpecMessageProposal } from './spec-message.js';

export interface SpecRecoveryProposal {
  id: string;
  requestId: string;
  collection: string;
  target: SpecChangeTarget;
  batch?: boolean;
  sessionId?: string;
  content: string;
  evidence: string;
}

export interface SpecRecoveryInput {
  content: string;
  evidence: string;
  approvedBy: string;
  channel: string;
  rollout?: 'not-offered' | 'offered';
}

export type SpecRecoveryResult = {
  requestCompleted: boolean;
  revision?: string;
  approvalId?: string;
  sequence?: number;
  baseline?: boolean;
  rollout?: string;
  rechecked?: number;
};

export interface SpecRecoveryJob {
  version: 1;
  id: string;
  sessionId: string;
  collection: string;
  requestId: string;
  /** The spec target the proposal named (project:<collection> or baseline). */
  messageTarget: SpecChangeTarget;
  /** The publication kind actually recorded. */
  kind: 'project' | 'baseline';
  batch: boolean;
  messageProposal: SpecMessageProposal;
  inputs: SpecRecoveryInput;
  published: SpecApprovalPublished;
  status: 'running' | 'completed' | 'failed';
  progress?: SpecRevalidationProgress;
  result?: SpecRecoveryResult;
  error?: string;
  notification: 'pending' | 'sent';
  owner: { pid: number; host: string };
  createdAt: number;
  updatedAt: number;
}

interface AgentLookup {
  get(id: string): Agent | undefined;
}

interface RecoveryContext {
  on?: (name: string, fn: (payload: any) => void) => unknown;
  inject?: (deps: string[], fn: (child: any) => void) => unknown;
  agents?: AgentLookup;
}

export interface SpecRecoveryOptions {
  jobDir?: string;
  /** Test seam: treat an owner as dead/live regardless of its PID. */
  ownerAlive?: (job: SpecRecoveryJob) => boolean;
  log?: (message: string) => void;
}

function jobDir(): string {
  return `${resolve(getConfig().LOCAL_STORE_PATH)}.dsh-spec-jobs`;
}

/** Exposed for tests and diagnostics; the directory is a local host-state sibling of the store. */
export function specRecoveryJobDir(): string {
  return jobDir();
}

function jobFileName(id: string): string {
  return `${createHash('sha256').update(id).digest('hex')}.json`;
}

function validJob(value: unknown): SpecRecoveryJob | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const job = value as Partial<SpecRecoveryJob>;
  if (job.version !== 1) return undefined;
  if (typeof job.id !== 'string' || !job.id) return undefined;
  if (typeof job.collection !== 'string' || !job.collection) return undefined;
  if (typeof job.requestId !== 'string' || !job.requestId) return undefined;
  if (job.kind !== 'project' && job.kind !== 'baseline') return undefined;
  if (job.status !== 'running' && job.status !== 'completed' && job.status !== 'failed') return undefined;
  if (job.notification !== 'pending' && job.notification !== 'sent') return undefined;
  if (!job.owner || typeof job.owner.pid !== 'number' || typeof job.owner.host !== 'string') return undefined;
  if (!job.messageProposal || typeof job.messageProposal !== 'object') return undefined;
  if (!job.inputs || typeof job.inputs.content !== 'string') return undefined;
  return job as SpecRecoveryJob;
}

export class SpecRecovery {
  private readonly dir: string;
  private readonly ownerAlive: (job: SpecRecoveryJob) => boolean;
  private readonly log: (message: string) => void;
  private agents?: AgentLookup;
  private readonly delivering = new Set<string>();
  private readonly claimed = new Set<string>();
  private readonly previousOwners = new Map<string, { pid: number; host: string }>();

  constructor(private readonly ctx: Context, options: SpecRecoveryOptions = {}) {
    this.dir = options.jobDir ?? jobDir();
    this.ownerAlive = options.ownerAlive ?? (job => job.owner.host === LOCK_HOST ? pidAlive(job.owner.pid) : true);
    this.log = options.log ?? (message => process.stderr.write(`[yapa-spec-recovery] ${message}\n`));
    this.attach();
  }

  /** Take the host agent service when it appears and watch for new agents. */
  private attach(): void {
    const ctx = this.ctx as unknown as RecoveryContext;
    if (typeof ctx.inject === 'function') {
      try {
        ctx.inject(['agents'], child => {
          const agents = child?.agents;
          if (agents && typeof agents.get === 'function') {
            this.agents = agents;
            this.deliverPending();
          }
        });
      } catch (error) {
        this.log(`could not watch the host agent service: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (ctx.agents && typeof ctx.agents.get === 'function') this.agents = ctx.agents;
    if (typeof ctx.on === 'function') {
      try {
        ctx.on('agent/created', (payload: { agent?: { id?: unknown } }) => {
          const sessionId = payload?.agent?.id;
          if (typeof sessionId === 'string') this.deliverPending(sessionId);
        });
      } catch (error) {
        this.log(`could not watch agent creation: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  private readJob(id: string): SpecRecoveryJob | undefined {
    try {
      return validJob(JSON.parse(readFileSync(join(this.dir, jobFileName(id)), 'utf8')));
    } catch {
      return undefined;
    }
  }

  private readJobs(): SpecRecoveryJob[] {
    let names: string[];
    try { names = readdirSync(this.dir); } catch { return []; }
    const jobs: SpecRecoveryJob[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      try {
        const job = validJob(JSON.parse(readFileSync(join(this.dir, name), 'utf8')));
        if (job) jobs.push(job);
      } catch {
        // Ignore a partial/foreign job file.
      }
    }
    return jobs.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  private jobLock(id: string): string {
    return join(this.dir, `.${jobFileName(id)}.lock`);
  }

  /**
   * Atomically take responsibility for a job whose owner is no longer live.
   * The persisted owner is the active recovery host: a second process sees a
   * live owner and cannot resume or clear the same sweep.
   */
  private claimJob(id: string): SpecRecoveryJob | undefined {
    return withFileLockSync(this.jobLock(id), () => {
      const current = this.readJob(id);
      if (!current || current.notification === 'sent') return undefined;
      if (this.ownerAlive(current)) return undefined;
      const previous = { ...current.owner };
      const claimed: SpecRecoveryJob = {
        ...current,
        owner: { pid: process.pid, host: LOCK_HOST },
        updatedAt: Math.floor(Date.now() / 1000),
      };
      this.writeJob(claimed);
      this.claimed.add(id);
      this.previousOwners.set(id, previous);
      return claimed;
    });
  }

  /** Give up a claimed job when a live hold means another process is still finishing it. */
  private releaseClaim(id: string): void {
    const previous = this.previousOwners.get(id);
    if (!previous) return;
    try {
      withFileLockSync(this.jobLock(id), () => {
        const current = this.readJob(id);
        if (!current || current.notification === 'sent') return;
        if (current.owner.pid !== process.pid || current.owner.host !== LOCK_HOST) return;
        this.writeJob({ ...current, owner: previous, updatedAt: Math.floor(Date.now() / 1000) });
      });
    } catch (error) {
      this.log(`could not release spec approval job ${id}: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    this.claimed.delete(id);
    this.previousOwners.delete(id);
  }

  private writeJob(job: SpecRecoveryJob): void {
    mkdirSync(this.dir, { recursive: true });
    const file = join(this.dir, jobFileName(job.id));
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify(job));
      renameSync(temp, file);
    } catch (error) {
      try { rmSync(temp, { force: true }); } catch { /* ignore cleanup failure */ }
      throw error;
    }
  }

  private removeJob(id: string): void {
    try { rmSync(join(this.dir, jobFileName(id)), { force: true }); } catch (error) {
      this.log(`could not remove completed approval job ${id}: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.claimed.delete(id);
    this.previousOwners.delete(id);
  }

  /** Persist the approved revision before the sweep starts. Written from the core onApproved callback. */
  recordApproved(input: {
    proposal: SpecRecoveryProposal;
    published: SpecApprovalPublished;
    approvedBy: string;
    channel: string;
    sessionId?: string;
  }): void {
    const { proposal, published } = input;
    const now = Math.floor(Date.now() / 1000);
    const job: SpecRecoveryJob = {
      version: 1,
      id: proposal.id,
      sessionId: proposal.sessionId ?? input.sessionId ?? '',
      collection: proposal.collection,
      requestId: proposal.requestId,
      messageTarget: proposal.target,
      kind: published.target,
      batch: !!proposal.batch,
      messageProposal: {
        id: proposal.id,
        requestId: proposal.requestId,
        collection: proposal.collection,
        target: proposal.target,
        batch: !!proposal.batch,
      },
      inputs: {
        content: proposal.content,
        evidence: proposal.evidence,
        approvedBy: input.approvedBy,
        channel: input.channel,
        ...(published.target === 'baseline' ? { rollout: published.rollout ?? 'not-offered' } : {}),
      },
      published,
      status: 'running',
      notification: 'pending',
      owner: { pid: process.pid, host: LOCK_HOST },
      createdAt: now,
      updatedAt: now,
    };
    try {
      this.writeJob(job);
    } catch (error) {
      this.log(`could not persist approved spec job ${proposal.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Keep the durable job's progress current while the live background sweeps. */
  recordProgress(id: string, progress: SpecRevalidationProgress): void {
    const job = this.readJob(id);
    if (!job || job.notification === 'sent' || job.status === 'completed') return;
    const total = Math.max(0, Number.isFinite(progress.total) ? progress.total : 0);
    const proposed = Math.max(0, Math.min(total, Number.isFinite(progress.completed) ? progress.completed : 0));
    const completed = job.progress?.total === total
      ? Math.min(total, Math.max(job.progress.completed, proposed))
      : proposed;
    try {
      this.writeJob({ ...job, progress: { completed, total }, updatedAt: Math.floor(Date.now() / 1000) });
    } catch (error) {
      this.log(`could not update spec approval job ${id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Remove the job after the live background completed and the client notification path owns delivery. */
  discard(id: string): void {
    this.removeJob(id);
  }

  /** Keep a failed live attempt for the next startup; a retry overwrites the same job. */
  markFailed(id: string, error: unknown): void {
    const job = this.readJob(id);
    if (!job || job.notification === 'sent') return;
    try {
      this.writeJob({
        ...job,
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
        updatedAt: Math.floor(Date.now() / 1000),
      });
    } catch (writeError) {
      this.log(`could not record failure of spec approval job ${id}: ${writeError instanceof Error ? writeError.message : String(writeError)}`);
    }
  }

  /**
   * Resume work left by a previous host and deliver any notification whose
   * agent is now available. Safe to call more than once.
   */
  async resumeOnStartup(): Promise<void> {
    const jobs = this.readJobs();
    for (const job of jobs) {
      if (job.notification === 'sent') { this.removeJob(job.id); continue; }
      let claimed: SpecRecoveryJob | undefined;
      try { claimed = this.claimJob(job.id); } catch (error) {
        this.log(`could not claim spec approval job ${job.id}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      if (!claimed) continue;
      if (claimed.status === 'completed') {
        this.deliver(claimed);
        continue;
      }
      await this.resumeJob(claimed);
    }
    await this.reconcileOrphanHolds();
    this.deliverPending();
  }

  private async resumeJob(job: SpecRecoveryJob): Promise<void> {
    const task = await getTask(job.requestId).catch(() => null);
    if (!task) {
      this.log(`spec approval job ${job.id} has no batch task to resume; deferring`);
      this.releaseClaim(job.id);
      return;
    }
    if (isTaskClosed(task.metadata)) {
      const batch = task.metadata.spec_change_batch as { state?: string } | undefined;
      // A closed task is not necessarily a completed batch: cancelling or
      // manually closing the task also closes it. Only announce success when
      // the task ended done and the batch reached its published final state.
      const resolution = taskResolution(task.metadata);
      const completed = resolution === 'done' && batch?.state === 'published';
      const cleared = job.kind === 'project'
        ? clearStaleSpecRevalidation(job.collection, job.requestId)
        : true;
      if (!completed) {
        this.log(`spec approval job ${job.id} refers to batch ${job.requestId}, which closed without a published completion`
          + ` (resolution ${resolution ?? 'none'}, batch ${batch?.state ?? 'missing'}); keeping the job without a completion notice`);
        this.releaseClaim(job.id);
        return;
      }
      // Cleanup of a live/unreadable hold must not withhold the notification
      // for a batch that has actually completed.
      if (!cleared) {
        this.log(`could not clear the spec revalidation hold for closed batch ${job.requestId} in ${job.collection}; notifying anyway`);
      }
      this.completeJob(job.id, this.resultOf(job));
      return;
    }
    let result: SpecRecoveryResult;
    try {
      const onRevalidationProgress = (value: SpecRevalidationProgress): void => this.recordProgress(job.id, value);
      if (job.kind === 'baseline') {
        const baseline = await approveBaselineSpecChange(job.requestId, {
          content: job.inputs.content,
          evidence: job.inputs.evidence,
          approvedBy: job.inputs.approvedBy,
          channel: job.inputs.channel,
          ...(job.inputs.rollout ? { rollout: job.inputs.rollout } : {}),
        }, { onRevalidationProgress });
        result = {
          baseline: true,
          approvalId: baseline.approvalId,
          revision: baseline.approvalId,
          rollout: baseline.rollout,
          requestCompleted: baseline.requestCompleted,
          rechecked: baseline.rechecked.length,
        };
      } else {
        const publication = await publishHumanSpecChange(job.requestId, {
          content: job.inputs.content,
          evidence: job.inputs.evidence,
          approvedBy: job.inputs.approvedBy,
          channel: job.inputs.channel,
        }, { onRevalidationProgress });
        result = {
          revision: publication.revision.id,
          sequence: publication.revision.sequence,
          ...(publication.approvalId ? { approvalId: publication.approvalId } : {}),
          requestCompleted: publication.requestCompleted,
          rechecked: publication.rechecked.length,
        };
      }
    } catch (error) {
      this.markFailed(job.id, error);
      return;
    }
    if (!result.requestCompleted) {
      this.markFailed(job.id, new Error('the batch did not complete after revalidation; retry is required'));
      return;
    }
    this.completeJob(job.id, result);
  }

  private resultOf(job: SpecRecoveryJob): SpecRecoveryResult {
    const rechecked = job.result?.rechecked ?? job.progress?.completed ?? job.progress?.total ?? 0;
    if (job.kind === 'baseline') {
      return {
        baseline: true,
        approvalId: job.published.approvalId,
        revision: job.published.approvalId,
        ...(job.published.rollout ? { rollout: job.published.rollout } : {}),
        requestCompleted: true,
        rechecked,
      };
    }
    return {
      revision: job.published.revisionId,
      ...(job.published.sequence !== undefined ? { sequence: job.published.sequence } : {}),
      ...(job.published.approvalId ? { approvalId: job.published.approvalId } : {}),
      requestCompleted: true,
      rechecked,
    };
  }

  private completeJob(id: string, result: SpecRecoveryResult): void {
    const job = this.readJob(id);
    if (!job || job.notification === 'sent') return;
    const next: SpecRecoveryJob = {
      ...job,
      status: 'completed',
      result,
      error: undefined,
      notification: 'pending',
      updatedAt: Math.floor(Date.now() / 1000),
    };
    try {
      this.writeJob(next);
    } catch (error) {
      this.log(`could not record completed spec approval job ${id}: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    this.deliver(next);
  }

  /** Queue the one completion message when the session's agent is live. */
  private deliver(job: SpecRecoveryJob): void {
    if (job.notification === 'sent') { this.removeJob(job.id); return; }
    if (job.status !== 'completed' || !job.result) return;
    if (!this.claimed.has(job.id)) return;
    if (!job.sessionId) {
      this.log(`completed spec approval job ${job.id} has no session to notify; removing it`);
      this.removeJob(job.id);
      return;
    }
    if (this.delivering.has(job.id)) return;
    const agent = this.agents?.get(job.sessionId);
    if (!agent || typeof agent.followup !== 'function') return;
    this.delivering.add(job.id);
    try {
      // Claim before queueing, matching the client notification's at-most-once
      // behavior: a failed delivery is not replayed as a second proceed message.
      const claimed: SpecRecoveryJob = {
        ...job,
        notification: 'sent',
        updatedAt: Math.floor(Date.now() / 1000),
      };
      try {
        this.writeJob(claimed);
      } catch (error) {
        this.log(`could not claim spec approval job ${job.id}: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      const text = specDecisionMessage(job.messageProposal, 'approve', job.result);
      const message = createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: 'yapa' } as any,
      });
      agent.followup(message);
      this.removeJob(job.id);
    } catch (error) {
      this.log(`could not notify the agent for spec approval job ${job.id}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.delivering.delete(job.id);
    }
  }

  private deliverPending(sessionId?: string): void {
    for (const job of this.readJobs()) {
      if (job.status !== 'completed' || job.notification !== 'pending') continue;
      if (sessionId && job.sessionId !== sessionId) continue;
      this.deliver(job);
    }
  }

  /**
   * Clear a hold left by a host that crashed after its batch already stopped
   * being revalidating and before the hold file was removed. Holds with a live
   * job are left to that job's owner/resumption.
   */
  private async reconcileOrphanHolds(): Promise<void> {
    const jobs = this.readJobs();
    const withJob = new Set(jobs.map(job => `${job.collection}\u0000${job.requestId}`));
    for (const hold of listSpecRevalidations()) {
      if (hold.batchId === SPEC_REVALIDATION_UNREADABLE_BATCH) {
        this.log(`spec revalidation hold for ${hold.collection} is unreadable; leaving it for inspection`);
        continue;
      }
      if (withJob.has(`${hold.collection}\u0000${hold.batchId}`)) continue;
      const task = await getTask(hold.batchId).catch(() => null);
      const batch = task?.metadata?.spec_change_batch as { state?: string } | undefined;
      if (!task || isTaskClosed(task.metadata) || batch?.state !== 'revalidating') {
        if (!clearStaleSpecRevalidation(hold.collection, hold.batchId)) continue;
        this.log(`cleared stale spec revalidation hold for ${hold.collection} batch ${hold.batchId}`);
      }
    }
  }
}
