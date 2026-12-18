/**
 * Retrieve-then-decide for one extracted candidate, shared by the capture
 * after each turn (capture.ts) and the session-summary harvest (harvest.ts).
 * Near neighbors (cosine gate) go to the conservative resolver, which picks
 * skip / add / supersede, so a CHANGED fact replaces the stale memory instead
 * of being lost to dedup.
 *
 * @module @yapa/core/curation/candidates
 */
import type { queryDocuments } from '../store/index.js';
import type { StoreOptions } from '../memory/store.js';
import { isMemoryKind } from '../memory/kinds.js';
import { withoutSessionSummaries } from '../memory/summaries.js';
import type { ExtractedMemory } from './extractor.js';
import { RESOLVER_PROMPT_VERSION, type resolveConflict } from './resolver.js';

export interface DecideDeps {
  queryDocuments: typeof queryDocuments;
  resolveConflict: typeof resolveConflict;
  log: (msg: string) => void;
}

export interface CandidateDecision {
  action: 'skip' | 'add' | 'supersede';
  /** What would be stored: the candidate, or the resolver's merged rewrite on a supersede. */
  content: string;
  supersedes?: string;
  /**
   * With action add: an existing typed memory this candidate makes outdated.
   * It is kept, marked outdated and pointed at the new memory, instead of
   * being archived like an untyped one (YAPA-MEMORY-1, vuldin-770).
   */
  demotes?: string;
  rationale?: string;
  /** The resolver decided (absent when there were no near neighbors). */
  resolved?: boolean;
  /** Closest live memory, near or not. */
  nearest?: { id: string; distance: number };
}

/** Decide what happens to `candidate` in `collection`. Never writes. */
export async function decideCandidate(
  collection: string,
  candidate: ExtractedMemory,
  dedupeDistance: number,
  d: DecideDeps,
): Promise<CandidateDecision> {
  // A raw session summary is no neighbor: it holds the fact without making it a memory.
  const live = await d.queryDocuments(collection, candidate.content, 6, { type: 'memory' })
    .then(results => withoutSessionSummaries(results.filter(r => r.metadata?.archived !== true), collection))
    .then(results => results.slice(0, 3))
    .catch(() => []); // collection may not exist yet → nothing to conflict with
  const nearest = live.length ? { id: live[0].id, distance: live[0].distance } : undefined;
  const neighbors = live.filter(r => r.distance < dedupeDistance);
  const base = { content: candidate.content, ...(nearest ? { nearest } : {}) };
  if (!neighbors.length) return { action: 'add', ...base };

  let decision;
  try {
    decision = await d.resolveConflict(
      candidate.content,
      neighbors.map(n => ({ id: n.id, content: n.content, distance: n.distance, salience: n.metadata?.salience })),
    );
  } catch (e) {
    // Never blind-store on resolver failure: that double-stores a fact the
    // agent already captured. Fall back to a STRICT distance gate.
    d.log(`Resolver failed for a candidate in ${collection}: ${e}`);
    if (neighbors.some(n => n.distance < dedupeDistance / 2)) return { action: 'skip', rationale: 'resolver error, near duplicate', ...base };
    return { action: 'add', rationale: 'resolver error, passed strict distance gate', ...base };
  }

  if (decision.action === 'skip') return { action: 'skip', rationale: decision.rationale, resolved: true, ...base };
  if (decision.action === 'supersede' && decision.targetId) {
    // A typed memory (a finding, a decision, ...) was recorded on purpose and
    // may be waited on, so it is never archived or merged away: the new fact
    // is stored on its own and the typed memory is marked outdated, keeping
    // its id and status (vuldin-770). Before, the update was dropped as a
    // restatement and the stale memory stayed current.
    if (isMemoryKind(neighbors.find(n => n.id === decision.targetId)?.metadata?.kind)) {
      return { action: 'add', demotes: decision.targetId, rationale: decision.rationale, resolved: true, ...base };
    }
    return {
      ...base,
      action: 'supersede',
      content: decision.mergedContent ?? candidate.content,
      supersedes: decision.targetId,
      rationale: decision.rationale,
      resolved: true,
    };
  }
  return { action: 'add', rationale: decision.rationale, resolved: true, ...base };
}

/**
 * How an auto-stored candidate is written: weaker than an agent-curated
 * memory (salience clamped, tagged `auto-capture`) and carrying provenance.
 * A decision the extractor saw made is stored as accepted (never one still
 * needed: that puts a person on the hook, so only an explicit call records it).
 */
export function candidateStoreOptions(
  candidate: ExtractedMemory,
  decision: CandidateDecision,
  o: { collection: string; maxSalience: number; taskIds?: string[]; extractorPromptVersion: string; provenance: Record<string, any> },
): StoreOptions {
  const typed = candidate.kind
    ? { kind: candidate.kind, ...(candidate.kind === 'decision' ? { status: 'accepted' } : {}), ...(candidate.owner ? { owner: candidate.owner } : {}), ...(o.taskIds?.length ? { task_ids: o.taskIds } : {}) }
    : undefined;
  const superseding = decision.action === 'supersede' && decision.supersedes;
  return {
    collection: o.collection,
    ...(typed ? { typed } : {}),
    tags: [...new Set([...candidate.tags, 'auto-capture'])],
    salience: Math.min(candidate.salience, o.maxSalience),
    sector: candidate.sector,
    ...(superseding ? { supersedes: decision.supersedes } : {}),
    metadata: {
      ...o.provenance,
      extractor_prompt_version: o.extractorPromptVersion,
      rationale: candidate.rationale,
      ...(superseding && {
        resolver_prompt_version: RESOLVER_PROMPT_VERSION,
        resolver_rationale: decision.rationale ?? '',
      }),
    },
  };
}

/** Who capture and harvest record as having demoted a memory. */
export const DEMOTED_BY_CAPTURE = 'yapa:capture';

/**
 * After storing a candidate whose decision demotes an older typed memory,
 * mark that memory outdated, replaced by the new one. Best effort: returns
 * whether it was demoted.
 */
export async function demoteForCandidate(
  collection: string,
  decision: CandidateDecision,
  storedIds: readonly string[],
  log: (msg: string) => void,
): Promise<boolean> {
  if (!decision.demotes || !storedIds.length) return false;
  const newId = storedIds.length > 1 ? String(storedIds[0]).replace(/-0$/, '') : storedIds[0];
  try {
    const { updateMemory } = await import('../memory/update.js');
    await updateMemory(decision.demotes, {
      outdated: { reason: decision.rationale?.trim() || 'a newer memory updates it', replaced_by: newId, by: DEMOTED_BY_CAPTURE },
    }, collection);
    return true;
  } catch (e) {
    log(`Could not mark ${decision.demotes} outdated in ${collection}: ${e}`);
    return false;
  }
}
