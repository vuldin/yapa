/**
 * Session-summary harvest: a compaction summary stays on this machine (it
 * holds the session's own words, local paths and tool errors), but the
 * durable facts in it must not be lost. Per-turn capture only judges the
 * prompt and the final reply, so many of a summary's facts exist nowhere
 * else. The harvest runs the summary through the summary extractor, window
 * by window, then retrieve-then-decide per candidate exactly as capture does
 * (candidates.ts), and writes ordinary memories, which sync.
 *
 * A summary is done only when every window was judged and every candidate
 * kept was stored; anything else leaves it failed (or pending, when the
 * process died) for the background job to retry (harvest-schedule.ts).
 *
 * @module @yapa/core/curation/harvest
 */
import { getConfig } from '../config.js';
import { createHash } from 'node:crypto';
import { deleteDocument, getDocumentsByFilter, getDocumentsByIds, queryDocuments, type DocumentResult } from '../store/index.js';
import { storeMemory } from '../memory/store.js';
import { docGroupIn, joinChunks } from '../memory/chunks.js';
import { isSessionSummary, normalizeSummaries, SUMMARY_HEADER } from '../memory/summaries.js';
import { harvestState, harvestsAutomatically, markHarvest, type HarvestState } from '../memory/summary-state.js';
import { isMemoryKind } from '../memory/kinds.js';
import { ExtractorParseError, extractSummaryMemories, SUMMARY_EXTRACTOR_PROMPT_VERSION, type ExtractedMemory } from './extractor.js';
import { resolveConflict } from './resolver.js';
import { candidateStoreOptions, decideCandidate, type CandidateDecision } from './candidates.js';
import { MAX_EXTRACT_CHARS } from './capture.js';
import type { HostLLMCaller } from './provider.js';


/**
 * Split `text` into windows of at most `max` characters, cut at section
 * headings first, then paragraphs, then lines; a window is never cut
 * mid-line unless one line alone is longer than `max`. The windows joined
 * give `text` back.
 */
export function splitSummaryWindows(text: string, max: number = MAX_EXTRACT_CHARS): string[] {
  if (!text.trim()) return [];
  if (text.length <= max) return [text];
  const windows: string[] = [];
  let cur = '';
  for (const piece of cut(text, max, 0)) {
    if (cur && cur.length + piece.length > max) {
      windows.push(cur);
      cur = '';
    }
    cur += piece;
  }
  if (cur) windows.push(cur);
  return windows.filter(w => w.trim());
}

// Section headings (markdown, or "3. Files and Code Sections:"), paragraphs, lines.
const LEVELS = [/\n(?=#{1,6} |\d{1,2}\.\s+\S)/g, /\n\s*\n/g, /\n/g];

function cut(text: string, max: number, level: number): string[] {
  if (text.length <= max) return [text];
  if (level >= LEVELS.length) {
    const out: string[] = [];
    for (let i = 0; i < text.length; i += max) out.push(text.slice(i, i + max));
    return out;
  }
  const parts: string[] = [];
  let last = 0;
  for (const m of text.matchAll(LEVELS[level])) {
    const at = m.index! + m[0].length;
    if (at > last && at < text.length) {
      parts.push(text.slice(last, at));
      last = at;
    }
  }
  parts.push(text.slice(last));
  return parts.flatMap(p => cut(p, max, level + 1));
}

export interface HarvestDeps {
  extractSummaryMemories: typeof extractSummaryMemories;
  queryDocuments: typeof queryDocuments;
  resolveConflict: typeof resolveConflict;
  storeMemory: typeof storeMemory;
  markHarvest: typeof markHarvest;
  log: (msg: string) => void;
}

const defaultDeps: HarvestDeps = {
  extractSummaryMemories,
  queryDocuments,
  resolveConflict,
  storeMemory,
  markHarvest,
  log: msg => process.stderr.write(`[yapa] ${msg}\n`),
};

export interface HarvestOptions {
  /** The model for the extractor and the resolver (default: the curation provider). */
  call?: HostLLMCaller;
  /** Extract and decide, write nothing, return the plan. */
  dryRun?: boolean;
  /** Harvest a summary already marked done again. */
  force?: boolean;
  /** Unix seconds. */
  now?: number;
}

/** Candidates a summary window may yield (dense windows hold many facts). */
export const SUMMARY_MAX_CANDIDATES = 15;

/** One candidate of a dry run, as saved for review (`yapa memory harvest-summaries --save`). */
export interface HarvestPlanEntry {
  summary_id: string;
  collection: string;
  /** What would be stored (the resolver's merged rewrite on a supersede). */
  content: string;
  candidate_content: string;
  kind?: ExtractedMemory['kind'];
  owner?: string;
  tags: string[];
  sector: ExtractedMemory['sector'];
  salience: number;
  rationale: string;
  decision: { action: CandidateDecision['action']; target_id?: string; rationale?: string };
  nearest: { id: string; distance: number } | null;
  session_id?: string;
  /** Stable key of the candidate (entryKey): applying twice never stores it twice. */
  key?: string;
}

export interface HarvestResult {
  collection: string;
  summary_id: string;
  state: HarvestState;
  windows: number;
  candidates: number;
  stored: number;
  skipped: number;
  superseded: number;
  /** Memories this harvest wrote. */
  ids: string[];
  /** Everything it wrote or archived, for an immediate push. */
  written: Array<{ collection: string; id: string }>;
  error?: string;
  /** Dry run: the candidates and what would happen to each. */
  plan?: HarvestPlanEntry[];
}

function withCall(d: HarvestDeps, call: HostLLMCaller | undefined, deps: Partial<HarvestDeps>): HarvestDeps {
  if (!call) return d;
  const extract: HarvestDeps['extractSummaryMemories'] = (i, o) => extractSummaryMemories(i, { ...o, call });
  const resolve: HarvestDeps['resolveConflict'] = (c, n, o) => resolveConflict(c, n, { ...o, call });
  return { ...d, extractSummaryMemories: deps.extractSummaryMemories ?? extract, resolveConflict: deps.resolveConflict ?? resolve };
}

const provenance = (summaryId: string, sessionId: unknown) => ({
  source: 'summary-harvest',
  harvested_from: summaryId,
  ...(sessionId ? { session_id: String(sessionId) } : {}),
});

/**
 * A candidate's stable key: its text with case and spacing normalized only.
 * Punctuation and symbols stay: "offset is -1" and "offset is 1" are
 * different facts.
 */
export function entryKey(content: string): string {
  const norm = content.toLowerCase().replace(/\s+/g, ' ').trim();
  return createHash('sha256').update(norm).digest('hex').slice(0, 16);
}

/**
 * Extract one window. A reply that can't be read (cut short at the token
 * limit, or not JSON) is retried on the window split in two, twice at most,
 * so a dense window never fails its summary forever.
 */
async function extractWindow(d: HarvestDeps, collection: string, text: string, part: number, parts: number, depth = 0): Promise<ExtractedMemory[]> {
  try {
    return await d.extractSummaryMemories({ collection, text, part, parts }, { maxMemories: SUMMARY_MAX_CANDIDATES });
  } catch (e) {
    if (!(e instanceof ExtractorParseError) || depth >= 2) throw e;
    const halves = splitSummaryWindows(text, Math.ceil(text.length / 2));
    if (halves.length < 2) throw e;
    d.log(`Summary window ${part} of ${parts} in ${collection} came back unreadable: retrying it in ${halves.length} parts`);
    const out: ExtractedMemory[] = [];
    for (const h of halves) out.push(...await extractWindow(d, collection, h, part, parts, depth + 1));
    return out;
  }
}

/** Plan entries without repeats of the same fact (same key, in the same collection), first kept. */
export function dedupePlan(entries: HarvestPlanEntry[]): HarvestPlanEntry[] {
  const seen = new Set<string>();
  return entries.filter(e => {
    const k = `${e.collection}\u0000${e.key ?? entryKey(e.candidate_content ?? e.content)}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Keys of the candidates already stored from this summary (a rerun skips them). */
async function storedKeys(collection: string, summaryId: string): Promise<Set<string>> {
  const docs = await getDocumentsByFilter(collection, { harvested_from: summaryId }, 10_000).catch((): DocumentResult[] => []);
  return new Set(docs.map(d => String(d.metadata.harvest_entry ?? '')).filter(Boolean));
}

/** A live memory in `collection` already holds this exact fact (harvested from any summary). */
async function keyStored(collection: string, key: string): Promise<boolean> {
  const docs = await getDocumentsByFilter(collection, { harvest_entry: key }, 5).catch((): DocumentResult[] => []);
  return docs.some(x => x.metadata.archived !== true);
}

/**
 * Where a summary goes when its harvest fails: one from before harvesting
 * stays in the review queue (backlog, with the error) unless the backlog is
 * harvested automatically; anything else is `failed`, for the job to retry.
 */
function failedState(prev: HarvestState): HarvestState {
  return prev === 'backlog' && !harvestsAutomatically('backlog') ? 'backlog' : 'failed';
}

async function finishDone(collection: string, docs: DocumentResult[], d: Pick<HarvestDeps, 'markHarvest' | 'log'>, fields: Record<string, unknown>): Promise<void> {
  await d.markHarvest(collection, docs, fields);
  // Purged upstream, kept only for its harvest (sync/pull.ts): its job is done.
  if (docs.some(x => x.metadata.deleted_upstream_reason === 'purge')) {
    for (const x of docs) await deleteDocument(collection, x.id).catch(e => d.log(`Dropping purged summary chunk ${x.id} failed: ${e}`));
  }
}

/**
 * Harvest one session summary (any chunk's id or its base id) into ordinary
 * memories in its collection, and record the outcome on every chunk.
 */
export async function harvestSummary(
  collection: string,
  summaryId: string,
  opts: HarvestOptions = {},
  deps: Partial<HarvestDeps> = {},
): Promise<HarvestResult> {
  const d = withCall({ ...defaultDeps, ...deps }, opts.call, deps);
  const config = getConfig();
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const group = await docGroupIn(collection, summaryId);
  const docs = group ? await normalizeSummaries(collection, group.docs) : [];
  if (!group || !docs.some(x => isSessionSummary(x.metadata, x.content))) throw new Error(`${summaryId} is not a session summary in ${collection}`);
  const { baseId } = group;
  const meta = docs[0].metadata;
  const prev = harvestState(meta);
  const result: HarvestResult = {
    collection, summary_id: baseId, state: prev, windows: 0,
    candidates: 0, stored: 0, skipped: 0, superseded: 0, ids: [], written: [],
  };
  if (result.state === 'done' && !opts.force) return result;

  const text = joinChunks(docs);
  const windows = splitSummaryWindows(text.startsWith(SUMMARY_HEADER) ? text.slice(SUMMARY_HEADER.length).trimStart() : text);
  result.windows = windows.length;
  const attempts = (Number(meta.harvest_attempts) || 0) + 1;
  const plan: HarvestPlanEntry[] = [];
  const done = opts.dryRun ? new Set<string>() : await storedKeys(collection, baseId);
  let storeError: unknown;
  try {
    for (let i = 0; i < windows.length; i++) {
      const candidates = await extractWindow(d, collection, windows[i], i + 1, windows.length);
      result.candidates += candidates.length;
      for (const candidate of candidates) {
        const key = entryKey(candidate.content);
        if (done.has(key) || (!opts.dryRun && await keyStored(collection, key))) {
          result.skipped++;
          continue;
        }
        done.add(key);
        const decision = await decideCandidate(collection, candidate, config.CAPTURE_DEDUPE_DISTANCE, d);
        if (opts.dryRun) {
          plan.push(planEntry(collection, baseId, candidate, decision, meta.session_id, key));
          continue;
        }
        if (decision.action === 'skip') {
          result.skipped++;
          continue;
        }
        const options = candidateStoreOptions(candidate, decision, {
          collection, maxSalience: config.CAPTURE_MAX_SALIENCE,
          extractorPromptVersion: SUMMARY_EXTRACTOR_PROMPT_VERSION,
          provenance: { ...provenance(baseId, meta.session_id), harvest_entry: key },
        });
        try {
          const r = await d.storeMemory(decision.content, options);
          result.ids.push(...(r?.ids ?? []));
          for (const id of [...(r?.ids ?? []), ...(options.supersedes ? [options.supersedes] : [])]) result.written.push({ collection, id });
          result.stored++;
          if (options.supersedes) result.superseded++;
        } catch (e) {
          storeError = e;
          d.log(`Storing a harvested memory failed in ${collection}: ${e}`);
        }
      }
    }
    if (opts.dryRun) return { ...result, plan };
    // A fact that failed to store would be lost with the summary: retry it later.
    if (storeError !== undefined) throw storeError;
    await finishDone(collection, docs, d, {
      harvest: 'done', harvest_attempts: attempts, harvest_attempted_at: now, harvested_at: now,
      harvest_prompt_version: SUMMARY_EXTRACTOR_PROMPT_VERSION, harvested_ids: [...metadataIds(meta), ...result.ids], harvest_error: undefined,
    });
    return { ...result, state: 'done' };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    const state = failedState(prev);
    if (!opts.dryRun) {
      await d.markHarvest(collection, docs, { harvest: state, harvest_attempts: attempts, harvest_attempted_at: now, harvest_error: error.slice(0, 300) })
        .catch(err => d.log(`Recording the failed harvest of ${baseId} failed: ${err}`));
    }
    d.log(`Harvest of session summary ${baseId} in ${collection} failed: ${error}`);
    return { ...result, state: opts.dryRun ? result.state : state, error, ...(opts.dryRun ? { plan } : {}) };
  }
}

const metadataIds = (m: Record<string, any>): string[] =>
  (Array.isArray(m.harvested_ids) ? m.harvested_ids : typeof m.harvested_ids === 'string' && m.harvested_ids ? m.harvested_ids.split(',') : []).map(String);

function planEntry(collection: string, summaryId: string, c: ExtractedMemory, decision: CandidateDecision, sessionId: unknown, key: string): HarvestPlanEntry {
  return {
    summary_id: summaryId, collection,
    content: decision.content, candidate_content: c.content,
    ...(c.kind ? { kind: c.kind } : {}), ...(c.owner ? { owner: c.owner } : {}),
    tags: c.tags, sector: c.sector, salience: c.salience, rationale: c.rationale,
    decision: { action: decision.action, ...(decision.supersedes ? { target_id: decision.supersedes } : {}), ...(decision.rationale ? { rationale: decision.rationale } : {}) },
    nearest: decision.nearest ?? null,
    ...(sessionId ? { session_id: String(sessionId) } : {}),
    key,
  };
}

export interface HarvestPlanFile {
  version: 1;
  created_at: number;
  /** The summaries the plan covers: applying it marks each one done, even with no candidate left (reviewed, nothing to keep). */
  summaries: Array<{ collection: string; id: string; windows: number; error?: string }>;
  candidates: HarvestPlanEntry[];
}

export interface ApplyPlanResult {
  /** Summaries marked done. */
  done: string[];
  /** Summaries not applied: not found, no longer a summary, already done, or errored in the dry run. */
  skipped: Array<{ id: string; reason: string }>;
  stored: number;
  superseded: number;
  /** Entries not stored because a live memory (or one this apply wrote) already holds the fact, or a rerun had stored it. */
  duplicates: number;
  written: Array<{ collection: string; id: string }>;
  errors: string[];
}

/**
 * Write the entries of a reviewed plan (only those still in it, as edited)
 * and mark its summaries done, even one with no entry left (reviewed,
 * nothing to keep). The file is authoritative: an `add` is stored as it is
 * (a `skip` turned into `add` included), a `supersede` replaces its
 * `target_id` and only then, and `skip` is not written. No model is asked.
 * An entry is left out only as a repeat: the same text (case and spacing
 * aside) already stored from a summary, or near-identical (a strict
 * embedding gate) to something this apply already wrote. Entries stored by
 * an earlier, partly failed apply are skipped, so applying the file again is
 * safe.
 */
export async function applyHarvestPlan(
  plan: HarvestPlanFile,
  deps: Partial<Pick<HarvestDeps, 'storeMemory' | 'markHarvest' | 'queryDocuments' | 'log'>> = {},
  opts: { now?: number; onSummary?: () => void } = {},
): Promise<ApplyPlanResult> {
  const d = { ...defaultDeps, ...deps };
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const config = getConfig();
  const out: ApplyPlanResult = { done: [], skipped: [], stored: 0, superseded: 0, duplicates: 0, written: [], errors: [] };
  const writtenHere = new Map<string, Set<string>>();
  const nearWritten = async (collection: string, content: string) => {
    const mine = writtenHere.get(collection);
    if (!mine?.size) return false;
    const hits = await d.queryDocuments(collection, content, 5, { type: 'memory' }).catch(() => []);
    return hits.some(h => mine.has(h.id) && h.distance < config.CAPTURE_DEDUPE_DISTANCE / 2);
  };
  for (const s of plan.summaries ?? []) {
    opts.onSummary?.();
    if (s.error) {
      out.skipped.push({ id: s.id, reason: `the dry run failed: ${s.error}` });
      continue;
    }
    const group = await docGroupIn(s.collection, s.id);
    if (group) group.docs = await normalizeSummaries(s.collection, group.docs);
    if (!group || !group.docs.some(x => isSessionSummary(x.metadata, x.content))) {
      out.skipped.push({ id: s.id, reason: `not a session summary in ${s.collection}` });
      continue;
    }
    const meta = group.docs[0].metadata;
    const prev = harvestState(meta);
    if (prev === 'done') {
      out.skipped.push({ id: s.id, reason: 'already harvested' });
      continue;
    }
    const applied = await storedKeys(s.collection, s.id);
    const ids: string[] = [];
    let failed: string | undefined;
    for (const e of dedupePlan((plan.candidates ?? []).filter(c => c.summary_id === s.id && c.collection === s.collection))) {
      if (e.decision?.action === 'skip' || !e.content?.trim()) continue;
      const key = entryKey(e.content);
      const keys = [...new Set([key, ...(e.key ? [e.key] : [])])];
      let repeat = false;
      for (const k of keys) if (applied.has(k) || await keyStored(s.collection, k)) repeat = true;
      if (repeat || await nearWritten(s.collection, e.content)) {
        out.duplicates++;
        continue;
      }
      const candidate: ExtractedMemory = {
        content: e.content, tags: Array.isArray(e.tags) ? e.tags : [], sector: e.sector === 'episodic' ? 'episodic' : 'semantic',
        salience: Number(e.salience) || 1, rationale: e.rationale ?? '', ...(e.kind ? { kind: e.kind } : {}), ...(e.owner ? { owner: e.owner } : {}),
      };
      let decision: CandidateDecision = { action: 'add', content: e.content };
      if (e.decision?.action === 'supersede' && e.decision.target_id) {
        const [target] = await getDocumentsByIds(s.collection, [e.decision.target_id]).catch(() => []);
        if (target && target.metadata.archived !== true && !isMemoryKind(target.metadata.kind)) {
          decision = { action: 'supersede', content: e.content, supersedes: e.decision.target_id, rationale: e.decision.rationale };
        }
      }
      const options = candidateStoreOptions(candidate, decision, {
        collection: s.collection, maxSalience: config.CAPTURE_MAX_SALIENCE,
        extractorPromptVersion: SUMMARY_EXTRACTOR_PROMPT_VERSION,
        provenance: { ...provenance(s.id, meta.session_id), harvest_reviewed: true, harvest_entry: key },
      });
      try {
        const r = await d.storeMemory(e.content, options);
        for (const k of keys) applied.add(k);
        ids.push(...r.ids);
        const here = writtenHere.get(s.collection) ?? new Set<string>();
        for (const id of r.ids) here.add(id);
        writtenHere.set(s.collection, here);
        for (const id of [...r.ids, ...(options.supersedes ? [options.supersedes] : [])]) out.written.push({ collection: s.collection, id });
        out.stored++;
        if (options.supersedes) out.superseded++;
      } catch (err) {
        failed = err instanceof Error ? err.message : String(err);
        out.errors.push(`${s.id}: ${failed}`);
      }
    }
    if (failed !== undefined) {
      // Not done: it stays where it was (a backlog summary stays in the review
      // queue), with the error. Applying the file again stores only the rest.
      await d.markHarvest(s.collection, group.docs, { harvest: prev === 'failed' ? 'failed' : failedState(prev), harvest_attempted_at: now, harvest_error: failed.slice(0, 300) })
        .catch(err => d.log(`Recording the failed harvest of ${s.id} failed: ${err}`));
      continue;
    }
    await finishDone(s.collection, group.docs, d, {
      harvest: 'done', harvest_attempts: (Number(meta.harvest_attempts) || 0) + 1, harvest_attempted_at: now, harvested_at: now,
      harvest_prompt_version: SUMMARY_EXTRACTOR_PROMPT_VERSION, harvested_ids: [...metadataIds(meta), ...ids], harvest_error: undefined,
    });
    out.done.push(s.id);
  }
  return out;
}
