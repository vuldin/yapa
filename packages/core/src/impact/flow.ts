/**
 * Flow report: task WIP, aging, throughput, lead/cycle time and rework from
 * the impact ledger's task events plus a snapshot of the open task store.
 *
 * The snapshot carries no task content (only collection names and counts).
 * The window metrics are derived only from the content-free task.* events.
 */
import { getConfig } from '../config.js';
import { listTasks } from '../tasks/list.js';
import { isProgramTask, isTaskPaused } from '../tasks/status.js';
import { readImpactEvents } from './ledger.js';

export interface FlowPercentiles {
  p50: number | null;
  p85: number | null;
  /** Number of observations behind the percentiles. */
  count: number;
}

export interface FlowStageWip {
  total: number;
  by_collection: Record<string, number>;
  age_seconds: FlowPercentiles;
}

export interface FlowReportOptions {
  /** Unix seconds; default 30 days before `until`. */
  since?: number;
  /** Unix seconds; default `now`. */
  until?: number;
  now?: number;
  /** Override the configured impact ledger directory. */
  dir?: string;
  /** Restrict the report to one collection. */
  collection?: string;
}

export interface FlowReport {
  generated_at: number;
  ledger_dir: string;
  collection?: string;
  window: { since: number; until: number; days: number };
  wip: {
    total: number;
    by_collection: Record<string, number>;
    age_seconds: FlowPercentiles;
    by_stage: {
      in_progress: FlowStageWip;
      verifying: FlowStageWip;
    };
  };
  blocked: {
    total: number;
    by_collection: Record<string, number>;
    age_seconds: FlowPercentiles;
  };
  throughput: { total: number; by_week: Record<string, number> };
  /** Intake outcomes in the window, from proposed → ready / refusal events. */
  intake: {
    accepted: number;
    refused: number;
    /** accepted / (accepted + refused), or null when there were no intake outcomes. */
    acceptance_rate: number | null;
  };
  /** Created → done, for tasks closed as done in the window. */
  lead_time_seconds: FlowPercentiles;
  /** First start → done, for tasks closed as done in the window. */
  cycle_time_seconds: FlowPercentiles;
  /** Created → first start, from task.started events. */
  start_wait_seconds: FlowPercentiles;
  /** Blocked → unblocked, from task.unblocked events. */
  blocked_time_seconds: FlowPercentiles;
  rework: {
    done: number;
    reopened: number;
    duplicate: number;
    superseded: number;
    /**
     * (reopened + duplicate + superseded) / (done + duplicate + superseded).
     * null when there were no done/duplicate/superseded closures.
     */
    rate: number | null;
  };
  events: { total: number; by_kind: Record<string, number> };
}

function bump(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1;
}

function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = (sorted.length - 1) * p;
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  const value = lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo);
  return Math.round(value);
}

function percentiles(values: number[]): FlowPercentiles {
  return { p50: percentile(values, 0.5), p85: percentile(values, 0.85), count: values.length };
}

function emptyStage(): FlowStageWip {
  return { total: 0, by_collection: {}, age_seconds: { p50: null, p85: null, count: 0 } };
}

/** The UTC Monday starting the week containing `ts` (YYYY-MM-DD). */
function weekKey(ts: number): string {
  const d = new Date(ts * 1000);
  const sinceMonday = (d.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - sinceMonday)).toISOString().slice(0, 10);
}

/**
 * Build the flow report. The window metrics come from task.* events in the
 * ledger; the WIP/blocked snapshot comes from the open task store at `now`.
 */
export async function buildFlowReport(options: FlowReportOptions = {}): Promise<FlowReport> {
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const until = options.until ?? now;
  const since = options.since ?? until - 30 * 86_400;
  const dir = options.dir ?? getConfig().IMPACT_DIR;
  const collection = options.collection;
  const openTasks = await listTasks({
    ...(collection ? { collection } : {}),
    includeComplete: false,
    includeUpcoming: true,
  });

  const wipAges: number[] = [];
  const wipStageAges: Record<'in_progress' | 'verifying', number[]> = { in_progress: [], verifying: [] };
  const blockedAges: number[] = [];
  const report: FlowReport = {
    generated_at: now,
    ledger_dir: dir,
    ...(collection ? { collection } : {}),
    window: { since, until, days: Math.max(0, (until - since) / 86_400) },
    wip: {
      total: 0, by_collection: {}, age_seconds: { p50: null, p85: null, count: 0 },
      by_stage: { in_progress: emptyStage(), verifying: emptyStage() },
    },
    blocked: { total: 0, by_collection: {}, age_seconds: { p50: null, p85: null, count: 0 } },
    throughput: { total: 0, by_week: {} },
    intake: { accepted: 0, refused: 0, acceptance_rate: null },
    lead_time_seconds: { p50: null, p85: null, count: 0 },
    cycle_time_seconds: { p50: null, p85: null, count: 0 },
    start_wait_seconds: { p50: null, p85: null, count: 0 },
    blocked_time_seconds: { p50: null, p85: null, count: 0 },
    rework: { done: 0, reopened: 0, duplicate: 0, superseded: 0, rate: null },
    events: { total: 0, by_kind: {} },
  };

  for (const task of openTasks) {
    const m = task.metadata;
    // A program/flow parent is a tracker for its children, not work; it must
    // not distort WIP, throughput or lead/cycle metrics.
    if (isProgramTask(m)) continue;
    const status = m.status;
    if (isTaskPaused(m)) {
      report.blocked.total += 1;
      bump(report.blocked.by_collection, task.collection);
      const at = Number(m.blocked_at ?? m.updated_at ?? m.created_at ?? now);
      blockedAges.push(Number.isFinite(at) ? Math.max(0, now - at) : 0);
    } else if (status === 'in_progress' || status === 'verifying') {
      const stage = status === 'verifying' ? 'verifying' : 'in_progress';
      const snapshot = report.wip.by_stage[stage];
      report.wip.total += 1;
      bump(report.wip.by_collection, task.collection);
      snapshot.total += 1;
      bump(snapshot.by_collection, task.collection);
      const at = Number(status === 'verifying'
        ? (m.verifying_at ?? m.started_at ?? m.updated_at ?? m.created_at ?? now)
        : (m.started_at ?? m.updated_at ?? m.created_at ?? now));
      const age = Number.isFinite(at) ? Math.max(0, now - at) : 0;
      wipAges.push(age);
      wipStageAges[stage].push(age);
    }
  }
  report.wip.age_seconds = percentiles(wipAges);
  report.wip.by_stage.in_progress.age_seconds = percentiles(wipStageAges.in_progress);
  report.wip.by_stage.verifying.age_seconds = percentiles(wipStageAges.verifying);
  report.blocked.age_seconds = percentiles(blockedAges);

  const leadAges: number[] = [];
  const cycleAges: number[] = [];
  const startWaits: number[] = [];
  const blockedDurations: number[] = [];
  const events = readImpactEvents({ since, until, dir })
    .filter(e => e.kind.startsWith('task.') && (!collection || e.collection === collection)
      && (e as { program?: boolean }).program !== true);
  for (const event of events) {
    bump(report.events.by_kind, event.kind);
    switch (event.kind) {
      case 'task.started':
        if (Number.isFinite(event.wait_seconds) && Number(event.wait_seconds) >= 0) startWaits.push(Number(event.wait_seconds));
        break;
      case 'task.unblocked':
        if (Number.isFinite(event.blocked_seconds) && Number(event.blocked_seconds) >= 0) blockedDurations.push(Number(event.blocked_seconds));
        break;
      case 'task.accepted':
        report.intake.accepted += 1;
        break;
      case 'task.refused':
        report.intake.refused += 1;
        break;
      case 'task.closed': {
        const resolution = event.resolution || 'done';
        // Experiments consume WIP capacity but are not delivery throughput or
        // release commitments; keep them out of the done/rework metrics.
        if (event.task_type === 'experiment') break;
        if (resolution === 'done') {
          report.rework.done += 1;
          report.throughput.total += 1;
          bump(report.throughput.by_week, weekKey(event.ts));
          if (Number.isFinite(event.age_seconds) && Number(event.age_seconds) >= 0) leadAges.push(Number(event.age_seconds));
          if (Number.isFinite(event.cycle_seconds) && Number(event.cycle_seconds) >= 0) cycleAges.push(Number(event.cycle_seconds));
        } else if (resolution === 'duplicate') {
          report.rework.duplicate += 1;
        } else if (resolution === 'superseded') {
          report.rework.superseded += 1;
        }
        break;
      }
      case 'task.reopened':
        if (event.task_type !== 'experiment') report.rework.reopened += 1;
        break;
      default:
        break;
    }
  }
  report.events.total = events.length;
  report.lead_time_seconds = percentiles(leadAges);
  report.cycle_time_seconds = percentiles(cycleAges);
  report.start_wait_seconds = percentiles(startWaits);
  report.blocked_time_seconds = percentiles(blockedDurations);
  const closedConsidered = report.rework.done + report.rework.duplicate + report.rework.superseded;
  const reworkEvents = report.rework.reopened + report.rework.duplicate + report.rework.superseded;
  report.rework.rate = closedConsidered > 0 ? reworkEvents / closedConsidered : null;
  const intakeOutcomes = report.intake.accepted + report.intake.refused;
  report.intake.acceptance_rate = intakeOutcomes > 0 ? report.intake.accepted / intakeOutcomes : null;
  return report;
}

function fmtCount(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

function fmtDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3_600) return `${Math.round(s / 60)}m`;
  if (s < 86_400) return `${(s / 3_600).toFixed(1)}h`;
  return `${(s / 86_400).toFixed(1)}d`;
}

function fmtDate(ts: number): string {
  return new Date(ts * 1000).toISOString().slice(0, 10);
}

function fmtPercentiles(p: FlowPercentiles): string {
  if (!p.count || p.p50 === null || p.p85 === null) return 'no data';
  return `p50 ${fmtDuration(p.p50)} · p85 ${fmtDuration(p.p85)} (n=${fmtCount(p.count)})`;
}

function collectionLines(by: Record<string, number>): string[] {
  return Object.entries(by)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([name, count]) => `  ${name}: ${fmtCount(count)}`);
}

function weekLines(by: Record<string, number>): string[] {
  return Object.entries(by)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([week, count]) => `  week of ${week}: ${fmtCount(count)}`);
}

/** Plain-text flow report for the terminal. */
export function renderFlowText(report: FlowReport): string {
  const w = report.window;
  const scope = report.collection ? `collection ${report.collection}` : 'all collections';
  const lines: string[] = [
    `YAPA flow · ${fmtDate(w.since)} to ${fmtDate(w.until)} (${w.days.toFixed(1)} days)`,
    `Scope: ${scope}`,
    '',
    `WIP: ${fmtCount(report.wip.total)}`,
    ...collectionLines(report.wip.by_collection),
    `  In progress: ${fmtCount(report.wip.by_stage.in_progress.total)} · ${fmtPercentiles(report.wip.by_stage.in_progress.age_seconds)}`,
    `  Verification: ${fmtCount(report.wip.by_stage.verifying.total)} · ${fmtPercentiles(report.wip.by_stage.verifying.age_seconds)}`,
    `  Age: ${fmtPercentiles(report.wip.age_seconds)}`,
    '',
    `Blocked: ${fmtCount(report.blocked.total)}`,
    ...collectionLines(report.blocked.by_collection),
    `  Age: ${fmtPercentiles(report.blocked.age_seconds)}`,
    '',
    `Throughput: ${fmtCount(report.throughput.total)} done`,
    ...weekLines(report.throughput.by_week),
    '',
    `Lead time (done): ${fmtPercentiles(report.lead_time_seconds)}`,
    `Cycle time (done): ${fmtPercentiles(report.cycle_time_seconds)}`,
    `Start wait: ${fmtPercentiles(report.start_wait_seconds)}`,
    `Blocked time: ${fmtPercentiles(report.blocked_time_seconds)}`,
    '',
    `Rework: done ${fmtCount(report.rework.done)} · reopened ${fmtCount(report.rework.reopened)}`
      + ` · duplicate ${fmtCount(report.rework.duplicate)} · superseded ${fmtCount(report.rework.superseded)}`
      + ` · rate ${report.rework.rate === null ? 'n/a' : report.rework.rate.toFixed(2)}`,
    `Intake: accepted ${fmtCount(report.intake.accepted)} · refused ${fmtCount(report.intake.refused)}`
      + ` · acceptance rate ${report.intake.acceptance_rate === null ? 'n/a' : report.intake.acceptance_rate.toFixed(2)}`,
    `Task events: ${fmtCount(report.events.total)}`
      + (Object.keys(report.events.by_kind).length ? ` (${Object.entries(report.events.by_kind).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ')})` : ''),
  ];
  return lines.join('\n');
}

/** Markdown flow report, for a doc, chat or weekly review. */
export function renderFlowMarkdown(report: FlowReport): string {
  const w = report.window;
  const scope = report.collection ? `collection \`${report.collection}\`` : 'all collections';
  const lines: string[] = [
    `# YAPA flow: ${fmtDate(w.since)} to ${fmtDate(w.until)}`,
    '',
    `Scope: ${scope}. Window: ${w.days.toFixed(1)} days.`,
    '',
    '## WIP and blocked',
    '',
    `- **WIP:** ${fmtCount(report.wip.total)}`,
    ...collectionLines(report.wip.by_collection).map(l => `- ${l.trim()}`),
    `- **In progress:** ${fmtCount(report.wip.by_stage.in_progress.total)}; age ${fmtPercentiles(report.wip.by_stage.in_progress.age_seconds)}`,
    `- **Verification:** ${fmtCount(report.wip.by_stage.verifying.total)}; age ${fmtPercentiles(report.wip.by_stage.verifying.age_seconds)}`,
    `- **WIP age:** ${fmtPercentiles(report.wip.age_seconds)}`,
    `- **Blocked:** ${fmtCount(report.blocked.total)}`,
    ...collectionLines(report.blocked.by_collection).map(l => `- ${l.trim()}`),
    `- **Blocked age:** ${fmtPercentiles(report.blocked.age_seconds)}`,
    '',
    '## Throughput, lead and cycle time',
    '',
    `- **Throughput:** ${fmtCount(report.throughput.total)} done`,
    ...weekLines(report.throughput.by_week).map(l => `- ${l.trim()}`),
    `- **Lead time (done):** ${fmtPercentiles(report.lead_time_seconds)}`,
    `- **Cycle time (done):** ${fmtPercentiles(report.cycle_time_seconds)}`,
    `- **Start wait:** ${fmtPercentiles(report.start_wait_seconds)}`,
    `- **Blocked time:** ${fmtPercentiles(report.blocked_time_seconds)}`,
    '',
    '## Rework',
    '',
    `- Done ${fmtCount(report.rework.done)}; reopened ${fmtCount(report.rework.reopened)}; duplicate ${fmtCount(report.rework.duplicate)}; superseded ${fmtCount(report.rework.superseded)}.`
      + ` Rate ${report.rework.rate === null ? 'n/a' : report.rework.rate.toFixed(2)}.`,
    `- Task events: ${fmtCount(report.events.total)}${Object.keys(report.events.by_kind).length ? ` (${Object.entries(report.events.by_kind).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ')})` : ''}.`,
    '',
    '## Intake',
    '',
    `- Accepted ${fmtCount(report.intake.accepted)}; refused ${fmtCount(report.intake.refused)};`
      + ` acceptance rate ${report.intake.acceptance_rate === null ? 'n/a' : report.intake.acceptance_rate.toFixed(2)}.`,
    '',
  ];
  return lines.join('\n');
}

export function formatFlowReport(report: FlowReport, format: 'text' | 'markdown' = 'text'): string {
  return format === 'markdown' ? renderFlowMarkdown(report) : renderFlowText(report);
}
