/**
 * Live busy state for an approved spec-change batch's task revalidation.
 *
 * YAPA-SPEC-REVALIDATION-1 requires one collection to hold task admission and
 * claims, and file-changing work under a claim, while the batch's revision is
 * being revalidated. The state is shared through a local file beside the local
 * store so separate YAPA processes (the DSH host, an MCP server and short-lived
 * Claude Code hook processes) observe the same hold. A resumed sweep reuses
 * this record's progress and takes a fresh ownership token.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { getConfig } from '../config.js';
import { LOCK_HOST, pidAlive, withFileLockSync, type LockOptions } from '../fs-lock.js';

export interface SpecRevalidationState {
  state: 'revalidating';
  collection: string;
  batchId: string;
  completed: number;
  total: number;
}

/**
 * Sentinel batch id for a hold file that exists but cannot be read as a
 * revalidation state. Callers treat it as a live hold (fail closed) so a
 * corrupt or unreadable file can never let work through during a revalidation.
 */
export const SPEC_REVALIDATION_UNREADABLE_BATCH = '(unreadable)';
/** Synthetic collection for a corrupt state file whose collection cannot be recovered. */
const UNREADABLE_COLLECTION = SPEC_REVALIDATION_UNREADABLE_BATCH;

/** Ownership metadata persisted beside the public state for concurrent sweeps. */
interface StoredSpecRevalidation extends SpecRevalidationState {
  ownerToken?: string;
  ownerPid?: number;
  ownerHost?: string;
  startedAt?: number;
}

/** The public state plus the token a sweep uses to update or clear its own record. */
export interface SpecRevalidationLease {
  state: SpecRevalidationState;
  token: string;
}

/** Directory holding the shared busy state for this local store. */
function stateDir(): string {
  return `${resolve(getConfig().LOCAL_STORE_PATH)}.spec-revalidation`;
}

/** Stable identity for a collection inside the state directory. */
function collectionKey(collection: string): string {
  return createHash('sha256').update(collection).digest('hex');
}

/** Stable file name for a collection's live revalidation state. */
function stateFileName(collection: string): string {
  return `${collectionKey(collection)}.json`;
}

/** The file a collection's live revalidation state is written to. */
export function specRevalidationStatePath(collection: string): string {
  return join(stateDir(), stateFileName(collection));
}

/** Serialize state mutations (begin/progress/end) across YAPA processes. */
function withStateLock<T>(collection: string, fn: () => T, opts: LockOptions = {}): T {
  const dir = stateDir();
  mkdirSync(dir, { recursive: true });
  return withFileLockSync(join(dir, `.${collectionKey(collection)}.lock`), fn, opts);
}

function validStored(value: unknown, expectedCollection?: string): StoredSpecRevalidation | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const state = value as Partial<StoredSpecRevalidation>;
  if (state.state !== 'revalidating') return undefined;
  if (typeof state.collection !== 'string' || !state.collection) return undefined;
  if (expectedCollection !== undefined && state.collection !== expectedCollection) return undefined;
  if (typeof state.batchId !== 'string' || !state.batchId) return undefined;
  if (typeof state.completed !== 'number' || !Number.isFinite(state.completed)) return undefined;
  if (typeof state.total !== 'number' || !Number.isFinite(state.total)) return undefined;
  const total = Math.max(0, state.total);
  return {
    state: 'revalidating',
    collection: state.collection,
    batchId: state.batchId,
    completed: Math.max(0, Math.min(total, state.completed)),
    total,
    ...(typeof state.ownerToken === 'string' ? { ownerToken: state.ownerToken } : {}),
    ...(typeof state.ownerPid === 'number' ? { ownerPid: state.ownerPid } : {}),
    ...(typeof state.ownerHost === 'string' ? { ownerHost: state.ownerHost } : {}),
    ...(typeof state.startedAt === 'number' ? { startedAt: state.startedAt } : {}),
  };
}

function publicState(state: StoredSpecRevalidation): SpecRevalidationState {
  return {
    state: 'revalidating',
    collection: state.collection,
    batchId: state.batchId,
    completed: state.completed,
    total: state.total,
  };
}

function unreadableState(collection: string): SpecRevalidationState {
  return {
    state: 'revalidating',
    collection,
    batchId: SPEC_REVALIDATION_UNREADABLE_BATCH,
    completed: 0,
    total: 0,
  };
}

function readStored(collection: string): StoredSpecRevalidation | undefined {
  let raw: string;
  try {
    raw = readFileSync(specRevalidationStatePath(collection), 'utf8');
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return undefined;
    return unreadableState(collection);
  }
  try {
    return validStored(JSON.parse(raw), collection) ?? unreadableState(collection);
  } catch {
    return unreadableState(collection);
  }
}

/** Write through a temporary file so other processes never read a partial state. */
function writeStored(state: StoredSpecRevalidation): void {
  const dir = stateDir();
  mkdirSync(dir, { recursive: true });
  const file = specRevalidationStatePath(state.collection);
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(state));
    renameSync(temp, file);
  } catch (error) {
    try { rmSync(temp, { force: true }); } catch { /* ignore cleanup failure */ }
    throw error;
  }
}

/**
 * Start (or resume) the busy state for a collection's approved batch
 * revalidation. A record for the same batch keeps its progress and receives a
 * new owner token, so an old sweep cannot update or clear the resumed one.
 */
export function beginSpecRevalidationLease(input: { collection: string; batchId: string }): SpecRevalidationLease {
  let token: string | undefined;
  try {
    return withStateLock(input.collection, () => {
      const existing = readStored(input.collection);
      const sameBatch = existing?.batchId === input.batchId;
      if (existing?.batchId === SPEC_REVALIDATION_UNREADABLE_BATCH) {
        process.stderr.write(`[yapa] replacing an unreadable spec revalidation hold for ${input.collection}`
          + ` with batch ${input.batchId}\n`);
      }
      const nextToken = randomUUID();
      token = nextToken;
      const record: StoredSpecRevalidation = {
        state: 'revalidating',
        collection: input.collection,
        batchId: input.batchId,
        completed: sameBatch ? existing.completed : 0,
        total: sameBatch ? existing.total : 0,
        ownerToken: nextToken,
        ownerPid: process.pid,
        ownerHost: LOCK_HOST,
        startedAt: sameBatch ? existing.startedAt ?? Math.floor(Date.now() / 1000) : Math.floor(Date.now() / 1000),
      };
      writeStored(record);
      return { state: publicState(record), token: nextToken };
    });
  } catch (error) {
    // If the write succeeded but the lock release or a later step failed,
    // remove only this attempt's state; leave a newer owner untouched.
    if (token) {
      try {
        withStateLock(input.collection, () => {
          const current = readStored(input.collection);
          if (current?.ownerToken === token) {
            try { rmSync(specRevalidationStatePath(input.collection), { force: true }); } catch (cleanupError) {
              process.stderr.write(`[yapa] could not clean up a failed spec revalidation begin for ${input.collection}: ${cleanupError}\n`);
            }
          }
        }, { waitMs: 500 });
      } catch (cleanupError) {
        process.stderr.write(`[yapa] could not lock spec revalidation state to clean up ${input.collection}: ${cleanupError}\n`);
      }
    }
    throw error;
  }
}

/** Start the busy state for a collection's approved batch revalidation. */
export function beginSpecRevalidation(input: { collection: string; batchId: string }): SpecRevalidationState {
  return beginSpecRevalidationLease(input).state;
}

/**
 * Record the sweep's completed/total progress for the active batch. Progress
 * never goes backwards when a resumed sweep starts again; only the owning
 * sweep (when a token is supplied) may update it.
 */
export function recordSpecRevalidationProgress(
  collection: string,
  batchId: string,
  progress: { completed: number; total: number },
  ownerToken?: string,
): void {
  try {
    withStateLock(collection, () => {
      const state = readStored(collection);
      if (!state || state.batchId !== batchId) return;
      if (ownerToken !== undefined && state.ownerToken !== ownerToken) return;
      const total = Math.max(0, Number.isFinite(progress.total) ? progress.total : 0);
      const proposed = Math.max(0, Math.min(total, Number.isFinite(progress.completed) ? progress.completed : 0));
      // Keep a resumed sweep's progress only while its task set is unchanged.
      // If the total moved, a higher old count no longer describes this sweep.
      const completed = total === state.total ? Math.min(total, Math.max(state.completed, proposed)) : proposed;
      writeStored({ ...state, total, completed });
    });
  } catch (error) {
    // Progress reporting is advisory; a lock/disk failure must not abort the
    // revalidation itself. The hold is still cleared or recovered separately.
    process.stderr.write(`[yapa] could not record spec revalidation progress for ${collection}`
      + ` batch ${batchId}: ${error}\n`);
  }
}

/** Clear the busy state, only when it still belongs to the same batch/owner. */
export function endSpecRevalidation(collection: string, batchId?: string, ownerToken?: string): void {
  try {
    withStateLock(collection, () => {
      const state = readStored(collection);
      if (!state) return;
      if (state.batchId === SPEC_REVALIDATION_UNREADABLE_BATCH) {
        process.stderr.write(`[yapa] the spec revalidation hold for ${collection} is unreadable;`
          + ` leaving it in place for recovery\n`);
        return;
      }
      if (batchId !== undefined && state.batchId !== batchId) return;
      if (ownerToken !== undefined && state.ownerToken !== ownerToken) return;
      try {
        rmSync(specRevalidationStatePath(collection), { force: true });
      } catch (error) {
        process.stderr.write(`[yapa] could not clear the spec revalidation hold for ${collection}`
          + ` (batch ${batchId ?? state.batchId}): ${error}\n`);
      }
    });
  } catch (error) {
    // A lock failure must not mask the caller's result. The hold file remains
    // and is picked up by startup recovery.
    process.stderr.write(`[yapa] could not clear the spec revalidation hold for ${collection}`
      + ` (batch ${batchId ?? 'unknown'}): ${error}\n`);
  }
}

/**
 * Clear a hold only when no live process still owns it. Recovery paths use
 * this instead of a tokenless end so a concurrently resumed sweep's fresh
 * lease can never be removed by a stale job or an orphan scan.
 */
export function clearStaleSpecRevalidation(collection: string, batchId: string): boolean {
  try {
    return withStateLock(collection, () => {
      const state = readStored(collection);
      if (!state) return true;
      if (state.batchId === SPEC_REVALIDATION_UNREADABLE_BATCH) {
        process.stderr.write(`[yapa] the spec revalidation hold for ${collection} is unreadable;`
          + ' it cannot be cleared safely without inspection\n');
        return false;
      }
      if (state.batchId !== batchId) return true;
      if (typeof state.ownerPid === 'number' && state.ownerHost === LOCK_HOST && pidAlive(state.ownerPid)) {
        return false;
      }
      try {
        rmSync(specRevalidationStatePath(collection), { force: true });
        return true;
      } catch (error) {
        process.stderr.write(`[yapa] could not clear the stale spec revalidation hold for ${collection}`
          + ` (batch ${batchId}): ${error}\n`);
        return false;
      }
    });
  } catch (error) {
    process.stderr.write(`[yapa] could not lock the spec revalidation hold for ${collection}`
      + ` (batch ${batchId}) to clear it: ${error}\n`);
    return false;
  }
}

/** Every collection currently revalidating, for status reporting. */
export function listSpecRevalidations(): SpecRevalidationState[] {
  let names: string[];
  try {
    names = readdirSync(stateDir());
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return [];
    return [unreadableState(UNREADABLE_COLLECTION)];
  }
  const byCollection = new Map<string, SpecRevalidationState>();
  let unreadable = false;
  for (const name of names) {
    // Only the canonical state-file names are holds; locks, temp files and
    // unrelated files in the directory are not valid state.
    if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
    try {
      const state = validStored(JSON.parse(readFileSync(join(stateDir(), name), 'utf8')));
      if (!state || name !== stateFileName(state.collection)) {
        unreadable = true;
        continue;
      }
      if (!byCollection.has(state.collection)) byCollection.set(state.collection, publicState(state));
    } catch {
      unreadable = true;
    }
  }
  if (unreadable) byCollection.set(UNREADABLE_COLLECTION, unreadableState(UNREADABLE_COLLECTION));
  return [...byCollection.values()].sort((a, b) => a.collection.localeCompare(b.collection));
}

/** The active revalidating batch for a collection, if any. */
export function getSpecRevalidation(collection: string): SpecRevalidationState | undefined {
  const state = readStored(collection);
  return state ? publicState(state) : undefined;
}

/** The clear refusal message for work held by a revalidating batch. */
export function specRevalidationHoldMessage(
  state: SpecRevalidationState,
  subject = 'task admission, task claims and file changes',
): string {
  if (state.batchId === SPEC_REVALIDATION_UNREADABLE_BATCH) {
    return `YAPA: the spec revalidation hold state for ${state.collection} is unreadable;`
      + ` ${subject} are held for safety until the hold state is repaired.`;
  }
  const progress = state.total > 0 ? ` (${state.completed}/${state.total} tasks revalidated)` : '';
  return `YAPA: waiting for spec revalidation of batch ${state.batchId} in ${state.collection}${progress}; ${subject} are held until it completes.`;
}

/** Thrown by task admission/claim paths while the collection is busy. */
export class SpecRevalidationHoldError extends Error {
  readonly code = 'spec_revalidation_hold';
  constructor(readonly hold: SpecRevalidationState, message = specRevalidationHoldMessage(hold)) {
    super(message);
    this.name = 'SpecRevalidationHoldError';
  }
}
