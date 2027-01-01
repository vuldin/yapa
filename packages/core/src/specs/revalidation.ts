/**
 * Live busy state for an approved spec-change batch's task revalidation.
 *
 * YAPA-SPEC-REVALIDATION-1 requires one collection to hold task admission and
 * claims, and file-changing work under a claim, while the batch's revision is
 * being revalidated. The state is shared through a local file beside the local
 * store so separate YAPA processes (the DSH host, an MCP server and short-lived
 * Claude Code hook processes) observe the same hold. Resuming a sweep lost to a
 * restart is the separate vuldin-1619 task.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { getConfig } from '../config.js';

export interface SpecRevalidationState {
  state: 'revalidating';
  collection: string;
  batchId: string;
  completed: number;
  total: number;
}

/** Directory holding the shared busy state for this local store. */
function stateDir(): string {
  return `${resolve(getConfig().LOCAL_STORE_PATH)}.spec-revalidation`;
}

/** Stable file name for a collection's live revalidation state. */
function stateFileName(collection: string): string {
  return `${createHash('sha256').update(collection).digest('hex')}.json`;
}

/** The file a collection's live revalidation state is written to. */
export function specRevalidationStatePath(collection: string): string {
  return join(stateDir(), stateFileName(collection));
}

function validState(value: unknown, expectedCollection?: string): SpecRevalidationState | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const state = value as Partial<SpecRevalidationState>;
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
  };
}

function readState(collection: string): SpecRevalidationState | undefined {
  try {
    return validState(JSON.parse(readFileSync(specRevalidationStatePath(collection), 'utf8')), collection);
  } catch {
    return undefined;
  }
}

/** Write through a temporary file so other processes never read a partial state. */
function writeState(state: SpecRevalidationState): void {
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

/** Start the busy state for a collection's approved batch revalidation. */
export function beginSpecRevalidation(input: { collection: string; batchId: string }): SpecRevalidationState {
  const state: SpecRevalidationState = {
    state: 'revalidating',
    collection: input.collection,
    batchId: input.batchId,
    completed: 0,
    total: 0,
  };
  writeState(state);
  return { ...state };
}

/** Record the sweep's completed/total progress for the active batch. */
export function recordSpecRevalidationProgress(
  collection: string,
  batchId: string,
  progress: { completed: number; total: number },
): void {
  const state = readState(collection);
  if (!state || state.batchId !== batchId) return;
  const total = Math.max(0, Number.isFinite(progress.total) ? progress.total : 0);
  const completed = Math.max(0, Math.min(total, Number.isFinite(progress.completed) ? progress.completed : 0));
  writeState({ ...state, total, completed });
}

/** Clear the busy state, only when it still belongs to the same batch. */
export function endSpecRevalidation(collection: string, batchId?: string): void {
  const state = readState(collection);
  if (!state || (batchId !== undefined && state.batchId !== batchId)) return;
  try {
    rmSync(specRevalidationStatePath(collection), { force: true });
  } catch (error) {
    process.stderr.write(`[yapa] could not clear the spec revalidation hold for ${collection}`
      + ` (batch ${batchId ?? state.batchId}): ${error}\n`);
  }
}

/** The active revalidating batch for a collection, if any. */
export function getSpecRevalidation(collection: string): SpecRevalidationState | undefined {
  return readState(collection);
}

/** Every collection currently revalidating, for status reporting. */
export function listSpecRevalidations(): SpecRevalidationState[] {
  let names: string[];
  try { names = readdirSync(stateDir()); } catch { return []; }
  const byCollection = new Map<string, SpecRevalidationState>();
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const state = validState(JSON.parse(readFileSync(join(stateDir(), name), 'utf8')));
      if (state && name === stateFileName(state.collection) && !byCollection.has(state.collection)) {
        byCollection.set(state.collection, state);
      }
    } catch {
      // A partial/foreign file is not a live revalidation.
    }
  }
  return [...byCollection.values()].sort((a, b) => a.collection.localeCompare(b.collection));
}

/** The clear refusal message for work held by a revalidating batch. */
export function specRevalidationHoldMessage(
  state: SpecRevalidationState,
  subject = 'task admission, task claims and file changes',
): string {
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
