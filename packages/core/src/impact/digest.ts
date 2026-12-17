/**
 * Weekly impact digest and release-over-release regression flags
 * (docs/impact.md). Compares two equal-length windows, groups aggregate
 * metrics by YAPA version and host, and suggests tuning changes for a person
 * to approve; it never changes settings or records user content.
 */
import { getConfig } from '../config.js';
import { CHARS_PER_TOKEN, readImpactEvents, type ImpactEvent } from './ledger.js';
import {
  buildImpactReport, normalizeTokens, tokenEquivalents, type ImpactReport,
} from './report.js';

export type DigestMetricKey = 'cost_share' | 'recall_reuse_rate' | 'capture_yield_per_active_hour' | 'task_closure_per_active_hour';

export interface DigestTrend {
  label: string;
  current: number | null;
  previous: number | null;
  change: number | null;
  change_pct: number | null;
  higher_is_better: boolean;
  regression: boolean;
}

export interface ImpactDigestGroup {
  calls: number;
  tokens_equivalents: number;
  yapa_context_tokens_est: number;
  reused_hits: number;
  memories_created: number;
  tasks_closed: number;
}

export interface ImpactDigestPeriod {
  since: number;
  until: number;
  days: number;
  tokens_equivalents: number;
  model_calls: number;
  yapa_context_tokens_est: number;
  cost_share_est: number | null;
  recall_reuse_rate_est: number | null;
  reused_hits: number;
  hits_shown: number;
  capture_memories: number;
  capture_tasks: number;
  capture_yield_per_active_hour_est: number | null;
  tasks_closed: number;
  task_closure_per_active_hour_est: number | null;
  active_hours_est: number;
  estimated_savings_equivalents: number;
  backfilled_events: number;
}

export interface ImpactDigest {
  generated_at: number;
  window: { since: number; until: number; days: number; previous_since: number; previous_until: number };
  current: ImpactDigestPeriod;
  previous: ImpactDigestPeriod;
  trends: Record<DigestMetricKey, DigestTrend>;
  regressions: DigestMetricKey[];
  by_version: Record<string, { current: ImpactDigestGroup; previous: ImpactDigestGroup }>;
  by_host: Record<string, { current: ImpactDigestGroup; previous: ImpactDigestGroup }>;
  recommendations: string[];
  requires_human_approval: true;
}

/** A regression is a worsening of at least 10% against the previous window. */
export const IMPACT_REGRESSION_THRESHOLD = 0.10;

function emptyGroup(): ImpactDigestGroup {
  return { calls: 0, tokens_equivalents: 0, yapa_context_tokens_est: 0, reused_hits: 0, memories_created: 0, tasks_closed: 0 };
}

function addToGroup(groups: Record<string, ImpactDigestGroup>, key: string, event: ImpactEvent): void {
  const g = groups[key] ?? (groups[key] = emptyGroup());
  switch (event.kind) {
    case 'session.usage':
      g.calls += 1;
      g.tokens_equivalents += tokenEquivalents(normalizeTokens(event.tokens));
      break;
    case 'context.injected':
      g.yapa_context_tokens_est += Number.isFinite(event.tokens_est)
        ? Number(event.tokens_est)
        : Math.max(0, Number(event.chars) || 0) / CHARS_PER_TOKEN;
      break;
    case 'memory.reused':
      g.reused_hits += Math.max(0, Number(event.hits) || 0);
      break;
    case 'memory.created':
      g.memories_created += 1;
      break;
    case 'task.closed':
      g.tasks_closed += 1;
      break;
    default:
      break;
  }
}

function groupsBy(events: ImpactEvent[], dimension: 'version' | 'host'): Record<string, ImpactDigestGroup> {
  const out: Record<string, ImpactDigestGroup> = {};
  for (const event of events) addToGroup(out, event[dimension] || 'unknown', event);
  for (const g of Object.values(out)) {
    g.tokens_equivalents = Math.round(g.tokens_equivalents);
    g.yapa_context_tokens_est = Math.round(g.yapa_context_tokens_est);
  }
  return out;
}

function combineGroups(
  current: Record<string, ImpactDigestGroup>,
  previous: Record<string, ImpactDigestGroup>,
): Record<string, { current: ImpactDigestGroup; previous: ImpactDigestGroup }> {
  const keys = [...new Set([...Object.keys(current), ...Object.keys(previous)])].sort();
  return Object.fromEntries(keys.map(key => [key, {
    current: current[key] ?? emptyGroup(),
    previous: previous[key] ?? emptyGroup(),
  }]));
}

function periodFromReport(report: ImpactReport): ImpactDigestPeriod {
  const active = report.reuse.active_hours_est;
  const captureMemories = report.memories.created_by_source.capture ?? 0;
  const captureTasks = report.tasks.created_by_source.capture ?? 0;
  return {
    since: report.window.since,
    until: report.window.until,
    days: report.window.days,
    tokens_equivalents: report.tokens.measured.equivalents,
    model_calls: report.tokens.measured.calls,
    yapa_context_tokens_est: report.yapa_context.tokens_est,
    cost_share_est: report.reuse.yapa_context_share_est,
    recall_reuse_rate_est: report.reuse.reuse_rate_est,
    reused_hits: report.reuse.used_hits,
    hits_shown: report.reuse.hits_shown,
    capture_memories: captureMemories,
    capture_tasks: captureTasks,
    capture_yield_per_active_hour_est: active > 0 ? captureMemories / active : null,
    tasks_closed: report.tasks.closed,
    task_closure_per_active_hour_est: active > 0 ? report.tasks.closed / active : null,
    active_hours_est: active,
    estimated_savings_equivalents: report.reuse.estimated_savings_equivalents,
    backfilled_events: report.events.backfilled,
  };
}

function trend(
  label: string,
  current: number | null,
  previous: number | null,
  higherIsBetter: boolean,
  zeroBaselineMinimum = 0,
): DigestTrend {
  const change = current !== null && previous !== null ? current - previous : null;
  const changePct = change !== null && previous !== null && previous !== 0 ? change / Math.abs(previous) : null;
  let regression = false;
  if (current !== null && previous !== null) {
    if (previous === 0) regression = !higherIsBetter && zeroBaselineMinimum > 0 && current >= zeroBaselineMinimum;
    else if (higherIsBetter) regression = current < previous * (1 - IMPACT_REGRESSION_THRESHOLD);
    else regression = current > previous * (1 + IMPACT_REGRESSION_THRESHOLD);
  }
  return { label, current, previous, change, change_pct: changePct, higher_is_better: higherIsBetter, regression };
}

/** Build a digest over the current window and the equal-length window just before it. */
export function buildImpactDigest(options: { since?: number; until?: number; dir?: string; now?: number } = {}): ImpactDigest {
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const until = options.until ?? now;
  const since = options.since ?? until - 7 * 86_400;
  const span = Math.max(1, until - since);
  const previousSince = since - span;
  const dir = options.dir ?? getConfig().IMPACT_DIR;
  const currentReport = buildImpactReport({ since, until, untilExclusive: true, now, dir });
  const previousReport = buildImpactReport({ since: previousSince, until: since, untilExclusive: true, now, dir });
  const current = periodFromReport(currentReport);
  const previous = periodFromReport(previousReport);

  const trends: Record<DigestMetricKey, DigestTrend> = {
    cost_share: trend('Estimated YAPA context cost share', current.cost_share_est, previous.cost_share_est, false, 0.01),
    recall_reuse_rate: trend('Recall reuse rate', current.recall_reuse_rate_est, previous.recall_reuse_rate_est, true),
    capture_yield_per_active_hour: trend('Capture yield per active hour', current.capture_yield_per_active_hour_est, previous.capture_yield_per_active_hour_est, true),
    task_closure_per_active_hour: trend('Task closures per active hour', current.task_closure_per_active_hour_est, previous.task_closure_per_active_hour_est, true),
  };
  const regressions = (Object.keys(trends) as DigestMetricKey[]).filter(key => trends[key].regression);
  const advice: Record<DigestMetricKey, string> = {
    cost_share: 'Review the largest injected-context forms and budgets before changing defaults; get human approval first.',
    recall_reuse_rate: 'Review recall relevance, dedupe and memory quality; propose tuning as a decision that requires human approval.',
    capture_yield_per_active_hour: 'Inspect capture failures, thresholds and turn quality, then propose a change that requires human approval.',
    task_closure_per_active_hour: 'Inspect WIP, blockers, decisions and verification queues, then propose a change that requires human approval.',
  };
  const recommendations = regressions.length
    ? [...new Set(regressions.map(key => advice[key]))]
    : ['No metric crossed the 10% regression threshold; keep the current tuning and review next week.'];

  const events = readImpactEvents({ since: previousSince, until, untilExclusive: true, dir });
  const currentEvents = events.filter(event => event.ts >= since);
  const previousEvents = events.filter(event => event.ts < since);
  const byVersion = combineGroups(groupsBy(currentEvents, 'version'), groupsBy(previousEvents, 'version'));
  const byHost = combineGroups(groupsBy(currentEvents, 'host'), groupsBy(previousEvents, 'host'));

  return {
    generated_at: now,
    window: { since, until, days: (until - since) / 86_400, previous_since: previousSince, previous_until: since },
    current,
    previous,
    trends,
    regressions,
    by_version: byVersion,
    by_host: byHost,
    recommendations,
    requires_human_approval: true,
  };
}

/** The report without its local ledger path, safe to share as an aggregate. */
export function shareableImpactReport(report: ImpactReport): Omit<ImpactReport, 'ledger_dir'> {
  const { ledger_dir: _ledgerDir, ...shareable } = report;
  return shareable;
}

function fmtDate(ts: number): string {
  return new Date(ts * 1000).toISOString().slice(0, 10);
}
function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${Math.round(n / 1_000)}k`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return `${Math.round(n)}`;
}
function fmtMetric(key: DigestMetricKey, value: number | null): string {
  if (value === null) return 'n/a';
  if (key === 'cost_share' || key === 'recall_reuse_rate') return `${(value * 100).toFixed(1)}%`;
  return value.toFixed(2);
}

function trendLine(key: DigestMetricKey, t: DigestTrend): string {
  const direction = t.change === null ? 'n/a' : `${t.change >= 0 ? '+' : ''}${fmtMetric(key, t.change)}`;
  const pct = t.change_pct === null ? '' : ` (${t.change_pct >= 0 ? '+' : ''}${(t.change_pct * 100).toFixed(1)}%)`;
  return `${t.label}: ${fmtMetric(key, t.previous)} -> ${fmtMetric(key, t.current)} (${direction}${pct})${t.regression ? ' [REGRESSION]' : ''}`;
}

export function renderImpactDigestText(digest: ImpactDigest): string {
  const lines: string[] = [
    `YAPA impact digest · ${fmtDate(digest.window.since)} to ${fmtDate(digest.window.until)} (${digest.window.days.toFixed(1)} days)`,
    `Compared with ${fmtDate(digest.window.previous_since)} to ${fmtDate(digest.window.previous_until)}`,
    '',
    'Current period (estimated):',
    `  Session tokens: ${fmtTokens(digest.current.tokens_equivalents)} input-token equivalents across ${digest.current.model_calls} model calls`,
    `  YAPA context cost share: ${fmtMetric('cost_share', digest.current.cost_share_est)} (~${fmtTokens(digest.current.yapa_context_tokens_est)} context tokens)`,
    `  Recall reuse: ${fmtMetric('recall_reuse_rate', digest.current.recall_reuse_rate_est)} (${digest.current.reused_hits} of ${digest.current.hits_shown} shown hits)`,
    `  Capture yield: ${fmtMetric('capture_yield_per_active_hour', digest.current.capture_yield_per_active_hour_est)} captured memories/hour (${digest.current.capture_memories} memories, ${digest.current.active_hours_est.toFixed(1)} active hours)`,
    `  Task closures: ${fmtMetric('task_closure_per_active_hour', digest.current.task_closure_per_active_hour_est)} tasks/hour (${digest.current.tasks_closed} closed)`,
    `  Backfilled events: ${digest.current.backfilled_events} current, ${digest.previous.backfilled_events} previous (reconstructed from existing timestamps)`,
    '',
    'Trends vs previous period:',
    ...(Object.entries(digest.trends) as Array<[DigestMetricKey, DigestTrend]>).map(([key, t]) => `  ${trendLine(key, t)}`),
    '',
    `Flagged regressions: ${digest.regressions.length ? digest.regressions.join(', ') : 'none'}`,
    'Recommendations (human approval required before tuning; estimates only):',
    ...digest.recommendations.map(r => `  - ${r}`),
    '',
    'By YAPA version:',
    ...(Object.keys(digest.by_version).length
      ? Object.entries(digest.by_version).map(([key, g]) =>
        `  ${key}: current ${g.current.calls} calls, ${fmtTokens(g.current.tokens_equivalents)} equivalents, ${fmtTokens(g.current.yapa_context_tokens_est)} context tokens, ${g.current.reused_hits} reused hits; previous ${g.previous.calls} calls, ${fmtTokens(g.previous.tokens_equivalents)} equivalents`)
      : ['  (no measured events)']),
    'By host:',
    ...(Object.keys(digest.by_host).length
      ? Object.entries(digest.by_host).map(([key, g]) =>
        `  ${key}: current ${g.current.calls} calls, ${fmtTokens(g.current.tokens_equivalents)} equivalents, ${fmtTokens(g.current.yapa_context_tokens_est)} context tokens, ${g.current.reused_hits} reused hits; previous ${g.previous.calls} calls, ${fmtTokens(g.previous.tokens_equivalents)} equivalents`)
      : ['  (no measured events)']),
  ];
  return lines.join('\n');
}

export function renderImpactDigestMarkdown(digest: ImpactDigest): string {
  const lines: string[] = [
    `# YAPA impact digest: ${fmtDate(digest.window.since)} to ${fmtDate(digest.window.until)}`,
    '',
    `${digest.window.days.toFixed(1)} days, compared with ${fmtDate(digest.window.previous_since)} to ${fmtDate(digest.window.previous_until)} (estimates only).`,
    '',
    '## Current period (estimated)',
    '',
    '| Measure | Value |',
    '| --- | --- |',
    `| Session tokens | ${fmtTokens(digest.current.tokens_equivalents)} input-token equivalents across ${digest.current.model_calls} model calls |`,
    `| YAPA context cost share | ${fmtMetric('cost_share', digest.current.cost_share_est)} (~${fmtTokens(digest.current.yapa_context_tokens_est)} context tokens) |`,
    `| Recall reuse | ${fmtMetric('recall_reuse_rate', digest.current.recall_reuse_rate_est)} (${digest.current.reused_hits} of ${digest.current.hits_shown} shown hits) |`,
    `| Capture yield | ${fmtMetric('capture_yield_per_active_hour', digest.current.capture_yield_per_active_hour_est)} captured memories/hour (${digest.current.capture_memories}) |`,
    `| Task closures | ${fmtMetric('task_closure_per_active_hour', digest.current.task_closure_per_active_hour_est)} tasks/hour (${digest.current.tasks_closed}) |`,
    `| Backfilled events | ${digest.current.backfilled_events} current, ${digest.previous.backfilled_events} previous (reconstructed) |`,
    '',
    '## Release-over-release trends (estimates)',
    '',
    '| Metric | Previous | Current | Change | Regression |',
    '| --- | ---: | ---: | ---: | --- |',
    ...(Object.entries(digest.trends) as Array<[DigestMetricKey, DigestTrend]>).map(([key, t]) =>
      `| ${t.label} | ${fmtMetric(key, t.previous)} | ${fmtMetric(key, t.current)} | ${t.change_pct === null ? 'n/a' : `${t.change_pct >= 0 ? '+' : ''}${(t.change_pct * 100).toFixed(1)}%`} | ${t.regression ? 'yes' : 'no'} |`),
    '',
    `**Flagged regressions:** ${digest.regressions.length ? digest.regressions.join(', ') : 'none'}`,
    '',
    '## Recommendations (human approval required)',
    '',
    ...digest.recommendations.map(r => `- ${r}`),
    '',
    '## By YAPA version',
    '',
    '| Version | Calls (current/previous) | Equivalents (current/previous) | Context tokens (current) | Reused hits (current) |',
    '| --- | ---: | ---: | ---: | ---: |',
    ...(Object.keys(digest.by_version).length
      ? Object.entries(digest.by_version).map(([key, g]) =>
        `| ${key} | ${g.current.calls}/${g.previous.calls} | ${fmtTokens(g.current.tokens_equivalents)}/${fmtTokens(g.previous.tokens_equivalents)} | ${fmtTokens(g.current.yapa_context_tokens_est)} | ${g.current.reused_hits} |`)
      : ['| (none) | 0/0 | 0/0 | 0 | 0 |']),
    '',
    '## By host',
    '',
    '| Host | Calls (current/previous) | Equivalents (current/previous) | Context tokens (current) | Reused hits (current) |',
    '| --- | ---: | ---: | ---: | ---: |',
    ...(Object.keys(digest.by_host).length
      ? Object.entries(digest.by_host).map(([key, g]) =>
        `| ${key} | ${g.current.calls}/${g.previous.calls} | ${fmtTokens(g.current.tokens_equivalents)}/${fmtTokens(g.previous.tokens_equivalents)} | ${fmtTokens(g.current.yapa_context_tokens_est)} | ${g.current.reused_hits} |`)
      : ['| (none) | 0/0 | 0/0 | 0 | 0 |']),
    '',
  ];
  return lines.join('\n');
}
