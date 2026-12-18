/**
 * Explicit, idempotent backfill of the impact ledger from documents that
 * predate it. It derives only memory.created and task.created/closed events
 * from store metadata (timestamps, resolution, actors, sizes) and marks every
 * synthetic event `backfilled: true`; existing ledger events with the same
 * kind, collection and timestamp are left alone so nothing is counted twice.
 */
import { getConfig } from '../config.js';
import { memorySource } from '../memory/store.js';
import { getCollectionCount, getDocumentsByFilter, listCollections, type DocumentResult } from '../store/index.js';
import { isProgramTask } from '../tasks/status.js';
import { readImpactEvents, recordImpact, type ImpactEvent, type ImpactEventInput } from './ledger.js';

/** One scan limit; a larger collection fails rather than silently truncating. */
const BACKFILL_DOC_LIMIT = 100_000;

export interface ImpactBackfillCounts {
  memory_created: number;
  task_created: number;
  task_closed: number;
}

export interface ImpactBackfillResult {
  dry_run: boolean;
  scanned: { collections: number; memories: number; tasks: number };
  events: ImpactBackfillCounts;
  total_events: number;
  /** Events actually appended (0 in a dry run). */
  written: number;
  /** Matching events already in the ledger (real or earlier backfill). */
  already_recorded: number;
  /** Documents or logical memories without a usable timestamp. */
  skipped: number;
}

interface Candidate {
  ts: number;
  signature: string;
  event: ImpactEventInput;
}

function metadataTags(metadata: Record<string, any>): string[] {
  if (Array.isArray(metadata.tags)) return metadata.tags.map(String).map(t => t.trim());
  if (typeof metadata.tags === 'string') return metadata.tags.split(',').map(t => t.trim());
  return [];
}

function taskCreatedSource(metadata: Record<string, any>): string {
  if (typeof metadata.created_by_actor === 'string' && metadata.created_by_actor) return metadata.created_by_actor;
  if (metadata.previous_occurrence) return 'recurrence';
  const tags = metadataTags(metadata);
  if (tags.includes('capture')) return 'capture';
  if (tags.includes('supervisor')) return 'supervisor';
  return 'agent';
}

function taskClosedSource(metadata: Record<string, any>): string {
  if (typeof metadata.closed_by_actor === 'string' && metadata.closed_by_actor) return metadata.closed_by_actor;
  if (typeof metadata.created_by_actor === 'string' && metadata.created_by_actor) return metadata.created_by_actor;
  return 'unknown';
}

function signature(kind: string, collection: string | undefined, ts: number): string {
  return `${kind}\u0000${collection ?? ''}\u0000${ts}`;
}

/**
 * Scan existing memory/task documents and append the missing synthetic
 * lifecycle events. Opt-in; `dryRun` returns the same counts without writing.
 */
export async function backfillImpactHistory(options: { dryRun?: boolean } = {}): Promise<ImpactBackfillResult> {
  const config = getConfig();
  if (!config.IMPACT_ENABLED && !options.dryRun) {
    throw new Error('Impact measurement is disabled (YAPA_IMPACT_ENABLED=false); enable it before backfilling.');
  }
  const existing = new Map<string, number>();
  for (const event of readImpactEvents()) {
    if (event.kind !== 'memory.created' && event.kind !== 'task.created' && event.kind !== 'task.closed') continue;
    const key = signature(event.kind, event.collection, event.ts);
    existing.set(key, (existing.get(key) ?? 0) + 1);
  }

  const candidates: Candidate[] = [];
  const scanned = { collections: 0, memories: 0, tasks: 0 };
  let skipped = 0;
  const collections = (await listCollections()).slice().sort((a, b) => a.name.localeCompare(b.name));
  for (const collection of collections) {
    const total = await getCollectionCount(collection.name);
    if (total > BACKFILL_DOC_LIMIT) {
      throw new Error(`Collection "${collection.name}" has ${total} documents, more than the ${BACKFILL_DOC_LIMIT}-document backfill scan limit; no events were added for it.`);
    }
    const docs = await getDocumentsByFilter(collection.name, {}, BACKFILL_DOC_LIMIT);
    const memoryGroups = new Map<string, DocumentResult[]>();
    const tasks: DocumentResult[] = [];
    for (const doc of docs) {
      if (doc.metadata?.type === 'memory') {
        const parent = typeof doc.metadata.parent_id === 'string' && doc.metadata.parent_id
          ? doc.metadata.parent_id
          : Number(doc.metadata.chunk_total) > 1
            ? doc.id.replace(/-\d+$/, '')
            : doc.id;
        const group = memoryGroups.get(parent) ?? [];
        group.push(doc);
        memoryGroups.set(parent, group);
      } else if (doc.metadata?.type === 'task') {
        tasks.push(doc);
      }
    }
    scanned.memories += memoryGroups.size;
    scanned.tasks += tasks.length;
    scanned.collections += 1;

    for (const group of memoryGroups.values()) {
      const metadata = group[0].metadata;
      const ts = group.map(d => Number(d.metadata.created_at)).find(n => Number.isFinite(n) && n > 0);
      if (ts === undefined) {
        skipped += 1;
        continue;
      }
      const salience = Number(metadata.salience);
      const sector = metadata.sector === 'semantic' || metadata.sector === 'episodic' ? metadata.sector : undefined;
      const event: ImpactEventInput = {
        kind: 'memory.created',
        collection: collection.name,
        source: memorySource({ tags: metadataTags(metadata), metadata }),
        chunks: group.length,
        chars: group.reduce((sum, doc) => sum + doc.content.length, 0),
        ...(Number.isFinite(salience) ? { salience } : {}),
        ...(sector ? { sector } : {}),
        backfilled: true,
      };
      candidates.push({ ts, signature: signature('memory.created', collection.name, ts), event });
    }

    for (const doc of tasks) {
      const metadata = doc.metadata;
      const ts = Number(metadata.created_at);
      if (!Number.isFinite(ts) || ts <= 0) {
        skipped += 1;
        continue;
      }
      const program = isProgramTask(metadata);
      const taskType = typeof metadata.task_type === 'string' ? metadata.task_type : undefined;
      const priority = typeof metadata.priority === 'string' ? metadata.priority : undefined;
      candidates.push({
        ts,
        signature: signature('task.created', collection.name, ts),
        event: {
          kind: 'task.created',
          collection: collection.name,
          source: taskCreatedSource(metadata),
          ...(priority ? { priority } : {}),
          ...(taskType ? { task_type: taskType } : {}),
          ...(program ? { program: true } : {}),
          backfilled: true,
        },
      });
      if (metadata.status !== 'complete') continue;
      const closedAt = Number(metadata.closed_at ?? metadata.completed_at);
      if (!Number.isFinite(closedAt) || closedAt <= 0) {
        skipped += 1;
        continue;
      }
      const createdAt = Number(metadata.created_at);
      const startedAt = Number(metadata.started_at);
      const resolution = typeof metadata.resolution === 'string' && metadata.resolution ? metadata.resolution : 'done';
      candidates.push({
        ts: closedAt,
        signature: signature('task.closed', collection.name, closedAt),
        event: {
          kind: 'task.closed',
          collection: collection.name,
          resolution,
          source: taskClosedSource(metadata),
          ...(closedAt >= createdAt ? { age_seconds: closedAt - createdAt } : {}),
          ...(Number.isFinite(startedAt) && closedAt >= startedAt ? { cycle_seconds: closedAt - startedAt } : {}),
          ...(taskType ? { task_type: taskType } : {}),
          ...(program ? { program: true } : {}),
          backfilled: true,
        },
      });
    }
  }

  candidates.sort((a, b) =>
    a.ts - b.ts
    || String(a.event.kind).localeCompare(String(b.event.kind))
    || String(a.event.collection ?? '').localeCompare(String(b.event.collection ?? '')));
  const counts: ImpactBackfillCounts = { memory_created: 0, task_created: 0, task_closed: 0 };
  let totalEvents = 0;
  let alreadyRecorded = 0;
  for (const candidate of candidates) {
    const remaining = existing.get(candidate.signature) ?? 0;
    if (remaining > 0) {
      existing.set(candidate.signature, remaining - 1);
      alreadyRecorded += 1;
      continue;
    }
    if (candidate.event.kind === 'memory.created') counts.memory_created += 1;
    else if (candidate.event.kind === 'task.created') counts.task_created += 1;
    else if (candidate.event.kind === 'task.closed') counts.task_closed += 1;
    totalEvents += 1;
    if (!options.dryRun) recordImpact(candidate.event, candidate.ts);
  }
  return {
    dry_run: Boolean(options.dryRun),
    scanned,
    events: counts,
    total_events: totalEvents,
    written: options.dryRun ? 0 : totalEvents,
    already_recorded: alreadyRecorded,
    skipped,
  };
}

export function renderImpactBackfillText(result: ImpactBackfillResult, markdown = false): string {
  const label = result.dry_run ? 'would write' : 'wrote';
  const eventCounts = `${result.events.memory_created} memory.created, ${result.events.task_created} task.created, ${result.events.task_closed} task.closed`;
  if (markdown) {
    return [
      '# YAPA impact backfill (reconstructed estimates)',
      '',
      '| Measure | Value |',
      '| --- | --- |',
      `| Dry run | ${result.dry_run ? 'yes' : 'no'} |`,
      `| Collections scanned | ${result.scanned.collections} |`,
      `| Logical memories scanned | ${result.scanned.memories} |`,
      `| Tasks scanned | ${result.scanned.tasks} |`,
      `| Events ${label} | ${result.total_events} (${eventCounts}) |`,
      `| Already recorded (skipped) | ${result.already_recorded} |`,
      `| Missing timestamps (skipped) | ${result.skipped} |`,
      '',
      'Events are marked `backfilled: true`; they are reconstructed from existing store metadata, not measured at the time.',
      '',
    ].join('\n');
  }
  return [
    `YAPA impact backfill (${result.dry_run ? 'dry run' : 'complete'})`,
    `  Collections scanned: ${result.scanned.collections}`,
    `  Logical memories scanned: ${result.scanned.memories}`,
    `  Tasks scanned: ${result.scanned.tasks}`,
    `  Events ${label}: ${result.total_events} (${eventCounts})`,
    `  Already recorded (skipped): ${result.already_recorded}`,
    `  Missing timestamps (skipped): ${result.skipped}`,
    `  Synthetic events are marked backfilled; they are reconstructed from existing store metadata, not measured at the time.`,
  ].join('\n');
}
