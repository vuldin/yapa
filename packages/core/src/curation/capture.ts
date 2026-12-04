/**
 * Turn capture: judge one completed conversation turn for durable knowledge
 * and store it — the host-neutral half of "response capture". Hosts own the
 * event plumbing (DSH: session/event buffers; Claude Code: the Stop hook) and
 * hand the finished turn here.
 *
 * Pipeline: one aux-LLM extraction call, then retrieve-then-decide per
 * candidate (candidates.ts): a CHANGED fact replaces the stale memory instead
 * of being lost to dedup, and a fact the agent already stored mid-turn
 * dedupes to a skip.
 *
 * Auto-captured memories are deliberately weaker than agent-curated ones:
 * salience clamped to `maxSalience`, tagged `auto-capture`, carrying
 * provenance metadata (session id, turn, prompt versions).
 *
 * @module @yapa/core/curation/capture
 */
import { queryDocuments } from '../store/index.js';
import { storeMemory } from '../memory/store.js';
import { followThrough } from './follow-through.js';
import { recordCapture, type CaptureEvent } from './health.js';
import { CollectionLeftError, resolveWriteCollection } from '../sync/sentinel.js';
import { extractMemories, EXTRACTOR_PROMPT_VERSION } from './extractor.js';
import { resolveConflict } from './resolver.js';
import { candidateStoreOptions, decideCandidate } from './candidates.js';

/** Bound the extractor input so a monster turn can't blow up aux cost. */
export const MAX_EXTRACT_CHARS = 12_000;

export interface CaptureTurnInput {
  collection: string;
  sessionId: string;
  turn: number;
  userText: string;
  assistantText: string;
}

export interface CaptureTurnOptions {
  maxMemories: number;
  maxSalience: number;
  /** Cosine distance under which an existing memory counts as a neighbor. */
  dedupeDistance: number;
  /** Tasks this session holds a claim on: typed captures are linked to them. */
  taskIds?: string[];
}

/** Collaborators, injectable so hosts can test their plumbing in isolation. */
export interface CaptureDeps {
  /** Settles open decisions, questions and findings the turn answers (follow-through.ts). */
  followThrough: typeof followThrough;
  extractMemories: typeof extractMemories;
  queryDocuments: typeof queryDocuments;
  resolveConflict: typeof resolveConflict;
  storeMemory: typeof storeMemory;
  log: (msg: string) => void;
  /** Capture health (curation/health.ts). */
  record: (e: CaptureEvent) => void;
  /** Refuses a collection removed from this machine (CollectionLeftError). */
  writable: (collection: string) => Promise<unknown>;
}

export interface CaptureTurnResult {
  stored: number;
  skipped: number;
  superseded: number;
  /** Open items the turn settled (a decision recorded, a question answered, ...). */
  settled?: Array<{ id: string; kind: string; status: string; note: string }>;
  /** One-line visibility notice for the next injection, or undefined if nothing happened. */
  notice?: string;
  /** Documents this turn wrote (stored chunks, archived ones, settled items), for an immediate push. */
  written?: Array<{ collection: string; id: string }>;
}

const defaultDeps: CaptureDeps = {
  followThrough,
  extractMemories,
  queryDocuments,
  resolveConflict,
  storeMemory,
  log: msg => process.stderr.write(`[yapa] ${msg}\n`),
  record: e => recordCapture(e),
  writable: resolveWriteCollection,
};

export async function captureTurn(
  input: CaptureTurnInput,
  options: CaptureTurnOptions,
  deps: Partial<CaptureDeps> = {},
): Promise<CaptureTurnResult> {
  const d = { ...defaultDeps, ...deps };
  try {
    await d.writable(input.collection);
  } catch (e) {
    // A collection removed from this machine takes no writes: nothing to capture, nothing failed.
    if (e instanceof CollectionLeftError) return { stored: 0, skipped: 0, superseded: 0 };
    d.record({ kind: 'turn_failed', error: e });
    throw e;
  }
  const state: { followThroughError?: unknown; storeError?: unknown; judged?: number } = {};
  try {
    const r = await runCapture(input, options, d, state);
    d.record({
      kind: 'turn', stored: r.stored, skipped: r.skipped, settled: r.settled?.length ?? 0, judged: state.judged ?? 0,
      ...(state.followThroughError !== undefined ? { followThroughError: state.followThroughError } : {}),
      ...(state.storeError !== undefined ? { storeError: state.storeError } : {}),
    });
    return r;
  } catch (e) {
    d.record({ kind: 'turn_failed', error: e });
    throw e;
  }
}

async function runCapture(
  input: CaptureTurnInput,
  options: CaptureTurnOptions,
  d: CaptureDeps,
  state: { followThroughError?: unknown; storeError?: unknown; judged?: number },
): Promise<CaptureTurnResult> {
  const { collection, sessionId, turn } = input;

  // First: does this turn settle something already open? (a person's choice,
  // an answer). Failure never blocks capture.
  let settled: NonNullable<CaptureTurnResult['settled']> = [];
  let settledWritten: Array<{ collection: string; id: string }> = [];
  try {
    const f = await d.followThrough({ collection, userText: input.userText, assistantText: input.assistantText, taskIds: options.taskIds });
    settled = f.changes.map(c => ({ id: c.id, kind: c.kind, status: c.status, note: c.note }));
    settledWritten = f.changes.map(c => ({ collection: c.collection, id: c.id }));
    state.judged = f.judged;
  } catch (e) {
    state.followThroughError = e;
    d.log(`Follow-through failed in ${collection}: ${e}`);
  }
  const settledNotice = settled.length
    ? `Recorded from last turn: ${settled.map(c => `${c.kind} ${c.id} ${c.status}${c.note ? ` (${c.note})` : ''}`).join('; ')}`
    : undefined;

  const candidates = await d.extractMemories(
    {
      collection,
      userText: input.userText.slice(0, MAX_EXTRACT_CHARS),
      assistantText: input.assistantText.slice(0, MAX_EXTRACT_CHARS),
    },
    { maxMemories: options.maxMemories },
  );
  if (!candidates.length) {
    if (settledNotice) d.log(`${settledNotice} [session ${sessionId}, turn ${turn}]`);
    return { stored: 0, skipped: 0, superseded: 0, ...(settled.length ? { settled, notice: settledNotice, written: settledWritten } : {}) };
  }

  let stored = 0;
  let skipped = 0;
  let superseded = 0;
  const written: Array<{ collection: string; id: string }> = [...settledWritten];
  for (const candidate of candidates) {
    const decision = await decideCandidate(collection, candidate, options.dedupeDistance, d);
    if (decision.action === 'skip') {
      skipped++;
      continue;
    }
    const opts = candidateStoreOptions(candidate, decision, {
      collection,
      maxSalience: options.maxSalience,
      taskIds: options.taskIds,
      extractorPromptVersion: EXTRACTOR_PROMPT_VERSION,
      provenance: { source: 'auto-capture', session_id: sessionId, turn },
    });
    try {
      const r = await d.storeMemory(decision.content, opts);
      for (const id of [...(r?.ids ?? []), ...(opts.supersedes ? [opts.supersedes] : [])]) written.push({ collection, id });
    } catch (e) {
      state.storeError = e;
      d.log(`Storing a captured memory failed in ${collection}: ${e}`);
      continue;
    }
    stored++;
    if (opts.supersedes) superseded++;
  }

  let notice: string | undefined;
  if (stored > 0 || skipped > 0) {
    notice = `Auto-captured ${stored} ${stored === 1 ? 'memory' : 'memories'} from last turn`
      + (superseded ? `, ${superseded} superseding stale ${superseded === 1 ? 'memory' : 'memories'}` : '')
      + (skipped ? ` (${skipped} skipped as already known)` : '')
      + ` → \`${collection}\``;
    d.log(`${notice} [session ${sessionId}, turn ${turn}]`);
  }
  if (settledNotice) notice = notice ? `${settledNotice}. ${notice}` : settledNotice;
  return { stored, skipped, superseded, ...(settled.length ? { settled } : {}), notice, ...(written.length ? { written } : {}) };
}
