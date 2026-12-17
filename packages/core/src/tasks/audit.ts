/**
 * Task-accuracy audit: a read-only snapshot of the drift classes that make a
 * task backlog stale, incomplete or hard to trust. It never mutates tasks.
 *
 * The audit deliberately distinguishes deterministic drift (missing definition
 * of ready, duplicate titles, dangling task references, overdue review) from
 * heuristics (decision-like titles) and from healthy intake (new proposed tasks
 * awaiting acceptance). Titles are a heuristic signal only; the weekly review
 * or reconciliation verifies them.
 */
import { getConfig } from '../config.js';
import { metadataList } from '../metadata-adapter.js';
import { getDocumentsByIds, getDocumentsByFilter, listCollections } from '../store/index.js';
import type { TaskListResult } from './list.js';
import { isUpcoming } from './recurrence.js';
import { isProgramTask, isTaskClosed, missingDefinitionOfReady } from './status.js';

export interface TaskAuditGroup {
  count: number;
  ids: string[];
}

export interface TaskAuditReport {
  generated_at: number;
  collection: string;
  /** Age after which an unreviewed task is counted as overdue. */
  review_age_days: number;
  open: { total: number; by_status: Record<string, number> };
  drift: {
    missing_definition_of_ready: TaskAuditGroup;
    review_overdue: TaskAuditGroup;
    duplicate_titles: {
      count: number;
      groups: Array<{ title: string; ids: string[] }>;
    };
    missing_task_refs: {
      count: number;
      items: Array<{ id: string; field: 'depends_on' | 'blocks'; ref: string }>;
    };
  };
  /** Heuristic signals to verify; not counted in needs_attention. */
  review_hints: {
    decision_like: TaskAuditGroup;
  };
  intake: {
    proposed: {
      count: number;
      oldest_age_seconds: number | null;
      unreviewed: number;
    };
  };
  /** True when at least one drift class has an item. */
  needs_attention: boolean;
}

export interface TaskAuditOptions {
  now?: number;
}

const DECISION_LIKE_TITLE = /^(decide|choose|review whether)\b/i;
const READ_LIMIT = 10_000;

function timestamp(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function normalizeTitle(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * A task is overdue when its last review is older than the cutoff. A task that
 * has never been reviewed is overdue once its creation (or, for legacy records,
 * its last update) also predates the cutoff; brand-new intake is not overdue.
 */
function overdueForReview(metadata: Record<string, any>, cutoff: number): boolean {
  const reviewed = timestamp(metadata.reviewed_at);
  if (reviewed !== null) return reviewed < cutoff;
  const created = timestamp(metadata.created_at) ?? timestamp(metadata.updated_at);
  return created !== null && created < cutoff;
}

/**
 * Read every task across collections. A read failure in the audited collection
 * propagates (so a broken store cannot look like a clean backlog); other
 * collections are skipped and tracked so their ids can still be checked for
 * references without being reported as missing.
 */
async function readAllTasks(target: string): Promise<{ tasks: TaskListResult[]; unreadable: string[] }> {
  const names = (await listCollections()).map(c => c.name);
  const tasks: TaskListResult[] = [];
  const unreadable: string[] = [];
  for (const name of names) {
    let docs: Awaited<ReturnType<typeof getDocumentsByFilter>>;
    try {
      docs = await getDocumentsByFilter(name, { type: 'task' }, READ_LIMIT);
    } catch (e) {
      if (name === target) throw e;
      unreadable.push(name);
      continue;
    }
    for (const doc of docs) {
      tasks.push({ id: doc.id, title: doc.content, collection: name, metadata: doc.metadata });
    }
  }
  return { tasks, unreadable };
}

/** Audit one collection's open tasks, plus global task references for orphan detection. */
export async function auditTaskBacklog(collection: string, options: TaskAuditOptions = {}): Promise<TaskAuditReport> {
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const ageDays = getConfig().TASK_RECONCILE_AGE_DAYS;
  const cutoff = now - ageDays * 86400;
  const { tasks: allTasks, unreadable } = await readAllTasks(collection);
  const scoped = allTasks.filter(t => t.collection === collection);
  const open = scoped.filter(t => t.metadata.archived !== true && !isTaskClosed(t.metadata) && !isUpcoming(t.metadata, now));
  const allTaskIds = new Set(allTasks.map(t => t.id));

  const byStatus: Record<string, number> = { proposed: 0, pending: 0, in_progress: 0, verifying: 0, blocked: 0 };
  for (const t of open) {
    const s = String(t.metadata.status ?? 'unknown');
    byStatus[s] = (byStatus[s] ?? 0) + 1;
  }

  const missingDoR = open.filter(t =>
    t.metadata.status !== 'proposed'
    && !isProgramTask(t.metadata)
    && missingDefinitionOfReady(t.metadata).length > 0,
  );
  const reviewOverdue = open.filter(t => overdueForReview(t.metadata, cutoff));

  const titleGroups = new Map<string, { title: string; ids: string[] }>();
  for (const t of open) {
    const key = normalizeTitle(t.title);
    if (!key) continue;
    const g = titleGroups.get(key) ?? { title: t.title, ids: [] };
    g.ids.push(t.id);
    titleGroups.set(key, g);
  }
  const duplicateGroups = [...titleGroups.values()].filter(g => g.ids.length > 1);

  const missingRefs: Array<{ id: string; field: 'depends_on' | 'blocks'; ref: string }> = [];
  // Upcoming recurring occurrences are deliberately outside the open set
  // (their due dates/links are not active yet), so their references are
  // checked when the occurrence opens, not while it is parked.
  for (const t of open) {
    for (const field of ['depends_on', 'blocks'] as const) {
      for (const ref of metadataList(t.metadata[field])) {
        if (allTaskIds.has(ref)) continue;
        // A collection that could not be read may hold the referenced task;
        // check by id before calling the reference missing.
        let found = false;
        for (const name of unreadable) {
          const [doc] = await getDocumentsByIds(name, [ref]).catch(() => []);
          if (doc?.metadata?.type === 'task') { found = true; break; }
        }
        if (!found) missingRefs.push({ id: t.id, field, ref });
      }
    }
  }

  const decisionLike = open.filter(t => DECISION_LIKE_TITLE.test(t.title.trim()));

  const proposed = open.filter(t => t.metadata.status === 'proposed');
  const proposedAges = proposed
    .map(t => timestamp(t.metadata.created_at) ?? timestamp(t.metadata.updated_at))
    .filter((n): n is number => n !== null);
  const oldest = proposedAges.length ? Math.min(...proposedAges) : null;

  const needsAttention = missingDoR.length > 0
    || reviewOverdue.length > 0
    || duplicateGroups.length > 0
    || missingRefs.length > 0;

  return {
    generated_at: now,
    collection,
    review_age_days: ageDays,
    open: { total: open.length, by_status: byStatus },
    drift: {
      missing_definition_of_ready: { count: missingDoR.length, ids: missingDoR.map(t => t.id) },
      review_overdue: { count: reviewOverdue.length, ids: reviewOverdue.map(t => t.id) },
      duplicate_titles: { count: duplicateGroups.length, groups: duplicateGroups },
      missing_task_refs: { count: missingRefs.length, items: missingRefs },
    },
    review_hints: {
      decision_like: { count: decisionLike.length, ids: decisionLike.map(t => t.id) },
    },
    intake: {
      proposed: {
        count: proposed.length,
        oldest_age_seconds: oldest === null ? null : Math.max(0, now - oldest),
        unreviewed: proposed.filter(t => timestamp(t.metadata.reviewed_at) === null).length,
      },
    },
    needs_attention: needsAttention,
  };
}

function ids(ids: string[]): string {
  return ids.length ? ids.join(', ') : 'none';
}

function days(seconds: number | null): string {
  if (seconds === null) return 'n/a';
  return `${(seconds / 86400).toFixed(1)} day(s)`;
}

/** Render an audit report for the CLI, the tools and reports. */
export function formatTaskAudit(report: TaskAuditReport, style: 'text' | 'markdown' = 'text'): string {
  const md = style === 'markdown';
  const strong = (s: string) => md ? `**${s}**` : s;
  const statuses = Object.entries(report.open.by_status)
    .filter(([, n]) => n > 0)
    .map(([s, n]) => `${s}: ${n}`)
    .join(', ') || 'none';
  const lines = [
    md ? `### Task accuracy audit — ${report.collection}` : `Task accuracy audit — ${report.collection}`,
    `Generated: ${new Date(report.generated_at * 1000).toISOString()} (review age: ${report.review_age_days} day(s))`,
    `Open tasks: ${report.open.total} (${statuses})`,
    `Needs attention: ${report.needs_attention ? 'yes' : 'no'}`,
    '',
    strong('Drift:'),
    `- ${strong('Definition of ready missing')}: ${report.drift.missing_definition_of_ready.count} — ${ids(report.drift.missing_definition_of_ready.ids)}`,
    `- ${strong('Review overdue')}: ${report.drift.review_overdue.count} — ${ids(report.drift.review_overdue.ids)}`,
    `- ${strong('Duplicate open titles')}: ${report.drift.duplicate_titles.count} group(s)` +
      (report.drift.duplicate_titles.groups.length
        ? ` — ${report.drift.duplicate_titles.groups.map(g => `"${g.title}" (${g.ids.join(', ')})`).join('; ')}`
        : ''),
    `- ${strong('Missing task references')}: ${report.drift.missing_task_refs.count}` +
      (report.drift.missing_task_refs.items.length
        ? ` — ${report.drift.missing_task_refs.items.map(i => `${i.id} ${i.field} ${i.ref}`).join('; ')}`
        : ''),
    '',
    strong('Review hints (verify; not counted in needs attention):'),
    `- ${strong('Decision-like task titles')}: ${report.review_hints.decision_like.count} — ${ids(report.review_hints.decision_like.ids)}`,
    '',
    strong('Intake:'),
    `- ${strong('Proposed awaiting acceptance')}: ${report.intake.proposed.count} (oldest: ${days(report.intake.proposed.oldest_age_seconds)}, unreviewed: ${report.intake.proposed.unreviewed})`,
  ];
  return lines.join('\n');
}
