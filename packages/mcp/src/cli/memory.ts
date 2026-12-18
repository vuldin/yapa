/**
 * `yapa memory` and `yapa waiting`: typed memories and what waits on people,
 * for scripts and project tooling. One JSON object on stdout (--text: a short
 * summary). Exit: 0 done, 2 bad arguments (including an invalid typed
 * memory), 1 any other error.
 *
 * `put --ref R` is for tooling that keeps its canonical records elsewhere:
 * the memory for R is created once and updated in place afterwards, so the
 * export can run as often as it likes.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import {
  currentSession, type OutdatedMark,
  getConfig, getDocumentsByFilter, listMemories, MemoryNotFoundError, putExternal, TypedMemoryError, sweepFindings, applySweep, type SweepItem, type SweepResult,
  recordLastWrite, updateMemory, waitingOn, formatWaiting, resolveWriteCollection, sessionFolder, SharedCollectionNotAllowedError, redirectNote, type TypedFields,
  RecordsElsewhereError, untypeCollection, sweepExpiredMemories, useSubscriptionModelIfNoKey,
  forgetMemory, UnharvestedSummaryError, summariesAwaitingHarvest, harvestSummary, applyHarvestPlan, dedupePlan,
  tryAcquireJob, refreshJobLock, SUMMARY_HARVEST_JOB, HOOK_GRACE_SECONDS, harvestableHere, harvestBacklog, harvestKeptLines,
  type HarvestPlanFile, type HarvestResult,
} from '@yapa/core';

export const MEMORY_USAGE =
  'Usage: yapa memory list   [--collection C] [--kind K] [--status S] [--owner U] [--tag a,b] [--include-archived] [--limit N]\n' +
  '       yapa memory put    --collection C --ref R [typed fields] (--content TEXT | --stdin-json)\n' +
  '       yapa memory update ID [--collection C] [typed fields] [--note TEXT] [--salience N] [--pin | --unpin] [--restore] [--outdated REASON [--replaced-by ID]] [--stdin-json]\n' +
  '       yapa memory sweep-findings --collection C [--save FILE] [--apply [--from FILE [--ids a,b]]] [--limit N] [--min-age-days N] [--all-owners]\n' +
  '       yapa memory untype --collection C [--dry-run]\n' +
  '       yapa memory expire [--collection C] [--apply]\n' +
  '       yapa memory harvest-summaries [--collection C] [--ids a,b] [--limit N] [--dry-run [--save FILE] | --apply [--from FILE] [--force]]\n' +
  '       yapa memory forget ID [--force]\n' +
  '       yapa waiting       [--collection C] [--for U | --everyone]\n' +
  'Typed fields: --kind finding|decision|limitation|question|idea --status S --owner U --task-ids a,b\n' +
  '  --option TEXT (repeat) --recommendation TEXT --disposition D --disposition-ids a,b --disposition-reason TEXT\n' +
  '  --exit-criteria TEXT --tags a,b. --stdin-json reads the same fields (and content, note) as one JSON object.\n' +
  'sweep-findings asks the curation model which of your open findings older than --min-age-days (default 2) are\n' +
  '  only progress notes or superseded by a newer note, and lists them (--save FILE keeps the list). --apply --from FILE\n' +
  '  resolves exactly the saved list as no-action (--ids: some of it); --apply alone judges and resolves in one step.\n' +
  'untype turns your typed memories without an external ref (--ref) into notes, in a collection marked as keeping its\n' +
  '  records elsewhere (yapa scope records-elsewhere add C): copies made before it was marked. --dry-run lists them.\n' +
  'expire lists your ordinary notes the daily sweep archives for age: not recalled or changed for YAPA_MEMORY_EXPIRY_DAYS\n' +
  '  (default 180) and below salience YAPA_MEMORY_EXPIRY_MAX_SALIENCE (0.2). --apply archives them now.\n' +
  'harvest-summaries pulls the durable facts out of your session summaries not harvested yet (those from before\n' +
  '  1.21 included, which wait for this review), oldest first (raw\n' +
  '  summaries stay on this machine; the facts are stored as memories, which sync). Without --apply it is a dry run:\n' +
  '  each candidate, what the resolver decided and the nearest memory (--save FILE keeps them for review). --apply\n' +
  '  --from FILE writes only the entries left in the file, as edited, and marks its summaries harvested; --apply alone\n' +
  '  harvests in one step, like the background job (a summary stored in the last 15 minutes is left to the hook unless\n' +
  '  --force). --apply --from asks no model: the file decides. Applying twice never stores an entry twice. --ids picks\n' +
  '  summaries by id, including one held for another machine or purged upstream (never harvested otherwise).\n' +
  '  A summary purged upstream was usually purged for a secret: harvesting it can store that secret as a memory that\n' +
  '  syncs. YAPA checks for none itself (the shared PostgreSQL database does not refuse secrets):\n' +
  '  read the dry run first.\n' +
  'forget deletes a memory; a session summary not harvested yet needs --force.\n' +
  'Prints one JSON object (--text: a short summary). Exit: 0 done, 2 bad arguments, 1 other error.\n';

export interface MemoryCliResult {
  exit: number;
  json: Record<string, unknown>;
  text: string;
}

class UsageError extends Error {}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}

function flags(args: string[], name: string): string[] {
  const out: string[] = [];
  args.forEach((a, i) => { if (a === name && i + 1 < args.length) out.push(args[i + 1]); });
  return out;
}

const csv = (v: string | undefined) => (v === undefined ? undefined : v.split(',').map(x => x.trim()).filter(Boolean));

const VALUE_FLAGS = new Set([
  '--collection', '--kind', '--status', '--owner', '--tag', '--limit', '--ref', '--content', '--note', '--task-ids', '--option',
  '--recommendation', '--disposition', '--disposition-ids', '--disposition-reason', '--exit-criteria', '--tags', '--for', '--min-age-days', '--from', '--save', '--ids', '--salience',
  '--outdated', '--replaced-by',
]);

function harvestLine(r: HarvestResult): string {
  const head = `${r.summary_id} [${r.collection}] ${r.state}: ${r.windows} window(s), ${r.candidates} candidate(s)`;
  if (r.plan) {
    const by = (a: string) => r.plan!.filter(e => e.decision.action === a).length;
    return `${head}, ${by('add')} to add, ${by('supersede')} to supersede, ${by('skip')} already known${r.error ? `; failed: ${r.error}` : ''}`;
  }
  return `${head}, ${r.stored} stored (${r.superseded} superseding), ${r.skipped} already known${r.error ? `; failed: ${r.error}` : ''}`;
}

function positional(args: string[]): string | undefined {
  return args.find((a, i) => !a.startsWith('--') && !(i > 0 && VALUE_FLAGS.has(args[i - 1])));
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

interface Input extends TypedFields { content?: string; note?: string; tags?: string[]; salience?: number; pinned?: boolean; restore?: boolean; outdated?: string; replaced_by?: string }

async function input(args: string[]): Promise<Input> {
  if (args.includes('--stdin-json')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readStdin());
    } catch (e) {
      throw new UsageError(`--stdin-json: ${e instanceof Error ? e.message : e}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new UsageError('--stdin-json expects one JSON object');
    return parsed as Input;
  }
  const out: Input = {};
  const set = (k: keyof Input, v: unknown) => { if (v !== undefined && !(Array.isArray(v) && !v.length)) (out as any)[k] = v; };
  set('kind', flag(args, '--kind'));
  set('status', flag(args, '--status'));
  set('owner', flag(args, '--owner'));
  set('task_ids', csv(flag(args, '--task-ids')));
  set('options', flags(args, '--option'));
  set('recommendation', flag(args, '--recommendation'));
  set('disposition', flag(args, '--disposition'));
  set('disposition_ids', csv(flag(args, '--disposition-ids')));
  set('disposition_reason', flag(args, '--disposition-reason'));
  set('exit_criteria', flag(args, '--exit-criteria'));
  set('tags', csv(flag(args, '--tags')));
  set('content', flag(args, '--content'));
  set('note', flag(args, '--note'));
  const salience = flag(args, '--salience');
  if (salience !== undefined) {
    if (!Number.isFinite(Number(salience))) throw new UsageError('--salience must be a number');
    out.salience = Number(salience);
  }
  if (args.includes('--pin') && args.includes('--unpin')) throw new UsageError('--pin and --unpin together');
  if (args.includes('--pin')) out.pinned = true;
  if (args.includes('--unpin')) out.pinned = false;
  if (args.includes('--restore')) out.restore = true;
  set('outdated', flag(args, '--outdated'));
  set('replaced_by', flag(args, '--replaced-by'));
  if (out.replaced_by && !out.outdated) throw new UsageError('--replaced-by goes with --outdated REASON');
  return out;
}

function split(i: Input): { content?: string; note?: string; tags?: string[]; life: Pick<Input, 'salience' | 'pinned' | 'restore'> & { outdated?: OutdatedMark }; typed: TypedFields } {
  const { content, note, tags, salience, pinned, restore, outdated, replaced_by, ...typed } = i;
  const session = currentSession();
  const mark = outdated ? { outdated: { reason: outdated, ...(replaced_by ? { replaced_by } : {}), ...(session ? { by: `agent:${session}` } : {}) } } : {};
  return { content, note, tags, life: { salience, pinned, restore, ...mark }, typed };
}

/** Memories as whole documents: chunks of one memory joined in order. */
async function listWhole(args: string[]) {
  const collection = flag(args, '--collection');
  const limitRaw = flag(args, '--limit');
  const limit = limitRaw === undefined ? 1000 : Number(limitRaw);
  if (!Number.isInteger(limit) || limit <= 0) throw new UsageError('--limit must be a positive integer');
  const rows = await listMemories({
    collection,
    kind: flag(args, '--kind'),
    status: flag(args, '--status'),
    owner: flag(args, '--owner'),
    tags: csv(flag(args, '--tag')),
    include_archived: args.includes('--include-archived'),
    limit: 100_000,
  });
  const groups = new Map<string, typeof rows>();
  for (const r of rows) {
    const key = `${r.collection}\u0000${r.metadata.parent_id ?? r.id}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const out = [];
  for (const parts of groups.values()) {
    const first = parts[0];
    let chunks = parts;
    if (first.metadata.parent_id) {
      // A filter can match some chunks only; read the whole memory.
      chunks = (await getDocumentsByFilter(first.collection, { parent_id: first.metadata.parent_id }, 1000).catch(() => parts))
        .map(d => ({ ...d, collection: first.collection }));
      chunks.sort((a, b) => (a.metadata.chunk_index ?? 0) - (b.metadata.chunk_index ?? 0));
    }
    const { chunk_index: _i, chunk_total: _t, parent_id: _p, ...metadata } = chunks[0].metadata;
    out.push({
      id: first.metadata.parent_id ?? first.id,
      collection: first.collection,
      content: chunks.map(c => c.content).join(''),
      metadata,
    });
  }
  out.sort((a, b) => Number(b.metadata.created_at ?? 0) - Number(a.metadata.created_at ?? 0));
  return out.slice(0, limit);
}

export async function runMemory(sub: string | undefined, args: string[]): Promise<MemoryCliResult> {
  try {
    switch (sub) {
      case 'list': {
        const memories = await listWhole(args);
        return { exit: 0, json: { ok: true, memories }, text: `${memories.length} memor${memories.length === 1 ? 'y' : 'ies'}` };
      }
      case 'put': {
        const collection = flag(args, '--collection');
        const ref = flag(args, '--ref');
        if (!collection || !ref) throw new UsageError('--collection and --ref are required');
        const { content, tags, typed } = split(await input(args));
        if (!content?.trim()) throw new UsageError('content is required (--content or "content" in --stdin-json)');
        const target = await resolveWriteCollection(collection, { folder: sessionFolder() });
        const r = await putExternal(target.collection, ref, { content, typed, tags });
        recordLastWrite(target.collection);
        return {
          exit: 0,
          json: { ok: true, ...r, ref, collection: target.collection, ...(target.redirectedFrom ? { redirected_from: target.redirectedFrom } : {}) },
          text: `${r.id} ${r.action}${target.redirectedFrom ? ` (${redirectNote(target)})` : ''}`,
        };
      }
      case 'update': {
        const id = positional(args);
        if (!id) throw new UsageError('memory id required');
        const { content, note, tags, life, typed } = split(await input(args));
        const r = await updateMemory(id, { ...typed, ...(content !== undefined ? { content } : {}), ...(note !== undefined ? { note } : {}), ...(tags ? { tags } : {}), ...life }, flag(args, '--collection'));
        recordLastWrite(r.collection);
        return { exit: 0, json: { ok: true, id: r.id, collection: r.collection, metadata: r.metadata }, text: `updated ${r.id}` };
      }
      case 'expire': {
        const apply = args.includes('--apply');
        const r = await sweepExpiredMemories(undefined, { collection: flag(args, '--collection'), dryRun: !apply });
        const n = r.candidates.length;
        const lines = r.candidates.map(c => `${c.id} [${c.collection}] salience ${c.salience.toFixed(2)}, last active ${new Date(c.last_active * 1000).toISOString().slice(0, 10)}: ${c.preview.replace(/\s+/g, ' ')}`);
        return {
          exit: 0,
          json: { ok: true, applied: apply, ...r },
          text: [`${n} memor${n === 1 ? 'y' : 'ies'} ${apply ? 'archived' : 'would be archived'}`, ...lines].join('\n'),
        };
      }
      case 'harvest-summaries': {
        const collection = flag(args, '--collection');
        const apply = args.includes('--apply');
        const from = flag(args, '--from');
        const save = flag(args, '--save');
        const limitArg = flag(args, '--limit');
        const limit = limitArg === undefined ? undefined : Number(limitArg);
        if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) throw new UsageError('--limit must be a positive integer');
        if (apply && args.includes('--dry-run')) throw new UsageError('--dry-run and --apply exclude each other');
        if (from && !apply) throw new UsageError('--from applies a saved dry run: add --apply');
        if (save && apply) throw new UsageError('--save keeps a dry run: drop --apply');
        // Writing harvests: one at a time with the hourly job (its lock).
        let release: (() => void) | undefined;
        if (apply) {
          release = tryAcquireJob(SUMMARY_HARVEST_JOB, 2 * 3600_000);
          if (!release) return { exit: 3, json: { ok: false, refused: true, code: 'harvest_running', error: 'another session is harvesting summaries now' }, text: 'yapa memory harvest-summaries: another session is harvesting summaries now; try again in a few minutes' };
        }
        try {
        if (from) {
          let plan: HarvestPlanFile;
          try {
            plan = JSON.parse(readFileSync(from, 'utf8'));
          } catch (e) {
            throw new UsageError(`cannot read ${from}: ${e instanceof Error ? e.message : e}`);
          }
          if (!Array.isArray(plan?.summaries) || !Array.isArray(plan?.candidates)) throw new UsageError(`${from} is not a saved harvest dry run`);
          if (collection) plan = { ...plan, summaries: plan.summaries.filter(x => x.collection === collection), candidates: plan.candidates.filter(x => x.collection === collection) };
          // No model call: the reviewed file is authoritative.
          const r = await applyHarvestPlan(plan, {}, { onSummary: () => refreshJobLock(SUMMARY_HARVEST_JOB) });
          for (const c of new Set(r.written.map(w => w.collection))) recordLastWrite(c);
          const lines = [
            `${r.done.length} summar${r.done.length === 1 ? 'y' : 'ies'} marked harvested, ${r.stored} memor${r.stored === 1 ? 'y' : 'ies'} stored (${r.superseded} superseding)${r.duplicates ? `, ${r.duplicates} already known` : ''}`,
            ...r.skipped.map(x => `- ${x.id} not applied: ${x.reason}`),
            ...r.errors.map(e => `- failed: ${e}`),
          ];
          return { exit: r.errors.length && !r.done.length ? 1 : 0, json: { ok: true, applied: true, ...r }, text: lines.join('\n') };
        }
        // One the post-compact hook stored minutes ago is the hook's to harvest (--force takes it anyway).
        const nowS = Math.floor(Date.now() / 1000);
        const fresh = (g: { state: string; attempts: number; attempted_at?: number; created_at: number }) =>
          g.state === 'pending' && !g.attempts && g.attempted_at === undefined && nowS - g.created_at < HOOK_GRACE_SECONDS;
        // By default only what this machine harvests on its own; --ids also takes one held for
        // another machine or purged upstream, on purpose.
        const ids = csv(flag(args, '--ids'));
        const all = await summariesAwaitingHarvest({ collection });
        const groups = (ids ? all.filter(g => ids.includes(g.id) || g.docs.some(x => ids.includes(x.id))) : all.filter(harvestableHere))
          .filter(g => !apply || args.includes('--force') || ids || !fresh(g)).slice(0, limit);
        const kept = ids ? [] : harvestKeptLines(await harvestBacklog({ collection }));
        if (groups.length) useSubscriptionModelIfNoKey();
        const results: HarvestResult[] = [];
        for (const g of groups) {
          if (apply) refreshJobLock(SUMMARY_HARVEST_JOB);
          results.push(await harvestSummary(g.collection, g.id, { dryRun: !apply }));
        }
        const written = results.flatMap(r => r.written);
        for (const c of new Set(written.map(w => w.collection))) recordLastWrite(c);
        const plan: HarvestPlanFile = {
          version: 1,
          created_at: Math.floor(Date.now() / 1000),
          summaries: results.map(r => ({ collection: r.collection, id: r.summary_id, windows: r.windows, ...(r.error ? { error: r.error } : {}) })),
          // The same fact from several summaries is listed (and stored) once.
          candidates: dedupePlan(results.flatMap(r => r.plan ?? [])),
        };
        if (!apply && save) writeFileSync(save, JSON.stringify(plan, null, 2));
        const done = results.filter(r => r.state === 'done').length;
        const head = apply
          ? `${done} of ${results.length} session summar${results.length === 1 ? 'y' : 'ies'} harvested, ${results.reduce((n, r) => n + r.stored, 0)} memories stored`
          : `${results.length} session summar${results.length === 1 ? 'y' : 'ies'} not harvested yet, ${plan.candidates.length} candidate(s) (dry run${save ? `, saved to ${save}; review it, then --apply --from ${save}` : ': --save FILE to review, or --apply'})`;
        const failed = results.filter(r => r.error).length;
        return {
          exit: failed && failed === results.length ? 1 : 0,
          json: { ok: true, applied: apply, ...(apply ? { results: results.map(({ plan: _p, ...r }) => r) } : plan) },
          text: [head, ...results.map(r => `- ${harvestLine(r)}`), ...kept].join('\n'),
        };
        } finally {
          release?.();
        }
      }
      case 'forget': {
        const id = positional(args);
        if (!id) throw new UsageError('memory id required');
        const collection = await forgetMemory(id, { force: args.includes('--force') });
        recordLastWrite(collection);
        return { exit: 0, json: { ok: true, id, collection }, text: `deleted ${id} from ${collection}` };
      }
      case 'sweep-findings': {
        const collection = flag(args, '--collection');
        if (!collection) throw new UsageError('--collection is required');
        const num = (name: string) => {
          const v = flag(args, name);
          if (v === undefined) return undefined;
          const n = Number(v);
          if (!Number.isInteger(n) || n < 0) throw new UsageError(`${name} must be a non-negative integer`);
          return n;
        };
        const apply = args.includes('--apply');
        const allOwners = args.includes('--all-owners');
        const from = flag(args, '--from');
        const save = flag(args, '--save');
        const ids = csv(flag(args, '--ids'));
        if (from && !apply) throw new UsageError('--from applies a saved dry run: add --apply');
        if (ids && !from) throw new UsageError('--ids picks items of a saved dry run: add --from FILE');
        let r: SweepResult;
        if (from) {
          let saved: { collection?: string; items?: SweepItem[] };
          try {
            saved = JSON.parse(readFileSync(from, 'utf8'));
          } catch (e) {
            throw new UsageError(`cannot read ${from}: ${e instanceof Error ? e.message : e}`);
          }
          if (saved.collection !== collection || !Array.isArray(saved.items)) throw new UsageError(`${from} is not a dry run of ${collection}`);
          const items = saved.items.filter(i => i.verdict !== 'keep' && (!ids || ids.includes(i.id)))
            .map(i => ({ ...i, applied: undefined, skipped: undefined, error: undefined }));
          await applySweep(collection, items, { allOwners });
          r = { collection, considered: items.length, items, applied: true };
        } else {
          useSubscriptionModelIfNoKey();
          r = await sweepFindings({ collection, apply, allOwners, limit: num('--limit'), minAgeDays: num('--min-age-days') });
          if (save) writeFileSync(save, JSON.stringify(r, null, 2));
        }
        if (r.applied) recordLastWrite(collection);
        const count = (v: string) => r.items.filter(i => i.verdict === v).length;
        const closed = r.items.filter(i => i.applied).length;
        const head = from
          ? `${closed} of ${r.items.length} reviewed finding(s) in ${collection} resolved as no-action`
          : `${r.considered} of your open finding(s) in ${collection}${allOwners ? ' (everyone\'s)' : ''}: ${count('progress')} progress note(s), ${count('superseded')} superseded, ${count('keep')} kept`
            + (apply ? `; ${closed} resolved as no-action` : ` (dry run${save ? `, saved to ${save}; apply it with --apply --from ${save}` : ': --save FILE, then --apply --from FILE'})`);
        const lines = [head, ...r.items.filter(i => i.verdict !== 'keep').map(i =>
          `- ${i.id} [${i.verdict}${i.superseded_by ? ` by ${i.superseded_by}` : ''}${i.skipped ? `, left open: ${i.skipped}` : ''}${i.error ? `, failed: ${i.error}` : ''}] ${i.reason} | ${i.content.replace(/\s+/g, ' ').slice(0, 120)}`)];
        const failed = r.items.filter(i => i.error).length;
        return { exit: failed && failed === r.items.length ? 1 : 0, json: { ok: true, ...r }, text: lines.join('\n') };
      }
      case 'untype': {
        const collection = flag(args, '--collection');
        if (!collection) throw new UsageError('--collection is required');
        const dryRun = args.includes('--dry-run');
        const r = await untypeCollection(collection, { dryRun });
        if (!dryRun && r.items.length) recordLastWrite(collection);
        const kinds = Object.entries(r.by_kind).map(([k, n]) => `${n} ${k}${n === 1 ? '' : 's'}`).join(', ');
        const head = `${r.items.length} typed memor${r.items.length === 1 ? 'y' : 'ies'} without an external ref in ${collection}${kinds ? ` (${kinds})` : ''}`
          + (dryRun ? ': dry run, nothing changed; run again without --dry-run to keep them as notes' : r.items.length ? ': kept as notes now' : '')
          + (r.others ? `. ${r.others} of someone else's left as they are` : '');
        const lines = [head, ...(dryRun ? r.items.map(i => `- ${i.id} [${i.kind}${i.status ? `, ${i.status}` : ''}] ${i.content.replace(/\s+/g, ' ').slice(0, 120)}`) : [])];
        return { exit: 0, json: { ok: true, ...r }, text: lines.join('\n') };
      }
      default:
        throw new UsageError(`unknown command\n${MEMORY_USAGE}`);
    }
  } catch (e) {
    return fail(`yapa memory ${sub ?? ''}`, e);
  }
}

export async function runWaiting(args: string[]): Promise<MemoryCliResult> {
  try {
    const collection = flag(args, '--collection');
    const user = args.includes('--everyone') ? undefined : flag(args, '--for') ?? getConfig().USERNAME;
    const w = await waitingOn({ collection, user });
    return { exit: 0, json: { ok: true, user: user ?? null, ...w }, text: formatWaiting(w, { collection: !collection }) };
  } catch (e) {
    return fail('yapa waiting', e);
  }
}

function fail(what: string, e: unknown): MemoryCliResult {
  const usage = e instanceof UsageError || e instanceof TypedMemoryError;
  const message = e instanceof Error ? e.message : String(e);
  const code = e instanceof MemoryNotFoundError ? 'not_found' : e instanceof SharedCollectionNotAllowedError ? e.code : undefined;
  if (e instanceof RecordsElsewhereError) return { exit: 3, json: { ok: false, refused: true, error: message, code: e.code }, text: `${what}: ${message}` };
  if (e instanceof SharedCollectionNotAllowedError) return { exit: 3, json: { ok: false, refused: true, error: message, code }, text: `${what}: ${message}` };
  if (e instanceof UnharvestedSummaryError) return { exit: 3, json: { ok: false, refused: true, error: message, code: e.code }, text: `${what}: ${message}` };
  return { exit: usage ? 2 : 1, json: { ok: false, error: message, ...(code ? { code } : {}) }, text: `${what}: ${message}` };
}
