/**
 * Turn the impact ledger into a report: measured session tokens, the context
 * YAPA injected (estimated from text size), auxiliary model calls, and the
 * memory/task lifecycle counts.
 *
 * Only events recorded in the window are counted; measurement begins when a
 * host starts writing to the ledger. Nothing here reads memory or task
 * content.
 *
 * @module @yapa/core/impact/report
 */
import {
  CHARS_PER_TOKEN,
  readImpactEvents,
  type ImpactEvent,
  type ImpactTokens,
} from './ledger.js';
import { getConfig } from '../config.js';

/**
 * Input-token equivalents weight every kind of token against an uncached
 * input token, using Anthropic's list-price ratios (docs/cost.md): a 5-minute
 * cache write counts 1.25, a cache read 0.1, an output token 5.
 */
export const CACHE_WRITE_EQUIVALENT = 1.25;
export const CACHE_READ_EQUIVALENT = 0.1;
export const OUTPUT_EQUIVALENT = 5;

export interface NormalizedTokens {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  reasoning: number;
}

export interface TokenTotals extends NormalizedTokens {
  equivalents: number;
  /** Number of model calls these totals cover. */
  calls: number;
}

export interface ImpactReport {
  generated_at: number;
  /** The directory the report read (for exports/tests). */
  ledger_dir: string;
  window: { since: number; until: number; days: number };
  events: { total: number; by_kind: Record<string, number> };
  tokens: {
    /** Measured `session.usage` events, all hosts and models. */
    measured: TokenTotals;
    by_model: Record<string, TokenTotals>;
    by_host: Record<string, TokenTotals>;
    by_version: Record<string, TokenTotals>;
  };
  yapa_context: {
    count: number;
    chars: number;
    tokens_est: number;
    hits: number;
    by_form: Record<string, { count: number; chars: number; tokens_est: number; hits: number }>;
    by_version: Record<string, { count: number; chars: number; tokens_est: number }>;
  };
  aux: {
    calls: number;
    failures: number;
    tokens: TokenTotals;
    by_purpose: Record<string, TokenTotals & { failures: number }>;
  };
  memories: {
    created: number;
    chunks: number;
    chars: number;
    created_by_source: Record<string, number>;
    recall_events: number;
    recall_hits: number;
    recall_chars: number;
    recall_tokens_est: number;
    avg_hits_per_recall: number | null;
  };
  tasks: {
    created: number;
    created_by_source: Record<string, number>;
    deduped: number;
    closed: number;
    closed_by_resolution: Record<string, number>;
    reopened: number;
    median_close_seconds: number | null;
  };
  features: {
    /** Setting keys with an active non-default value or a recorded change. */
    settings: Record<string, { active: number; changes: number; last_at: number | null; sources: string[] }>;
    /** Tool names with recorded calls. */
    tools: Record<string, { calls: number; last_at: number | null }>;
    /** Feature keys/tools the host reports as available, as recorded in the window. */
    available: { settings: string[]; tools: string[] };
    /** Available entries with no usage event in the window. */
    never_used: { settings: string[]; tools: string[] };
  };
}

export interface ImpactReportOptions {
  /** Unix seconds; default 30 days before `until`. */
  since?: number;
  /** Unix seconds; default `now`. */
  until?: number;
  /** Override the configured ledger directory. */
  dir?: string;
  now?: number;
}

export function normalizeTokens(tokens: ImpactTokens | undefined): NormalizedTokens {
  const n = (v: unknown): number => {
    const x = Number(v);
    return Number.isFinite(x) && x > 0 ? x : 0;
  };
  return {
    input: n(tokens?.input),
    output: n(tokens?.output),
    cache_read: n(tokens?.cache_read),
    cache_write: n(tokens?.cache_write),
    reasoning: n(tokens?.reasoning),
  };
}

/** Input-token equivalents for one set of counts (reasoning is included in output by hosts). */
export function tokenEquivalents(tokens: NormalizedTokens): number {
  return tokens.input
    + tokens.cache_write * CACHE_WRITE_EQUIVALENT
    + tokens.cache_read * CACHE_READ_EQUIVALENT
    + tokens.output * OUTPUT_EQUIVALENT;
}

function emptyTotals(): TokenTotals {
  return { input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0, equivalents: 0, calls: 0 };
}

function addUsage(totals: TokenTotals, tokens: ImpactTokens | undefined): void {
  const n = normalizeTokens(tokens);
  totals.input += n.input;
  totals.output += n.output;
  totals.cache_read += n.cache_read;
  totals.cache_write += n.cache_write;
  totals.reasoning += n.reasoning;
  totals.equivalents = tokenEquivalents(totals);
  totals.calls += 1;
}

function bump(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1;
}

function ensure<T>(map: Record<string, T>, key: string, make: () => T): T {
  if (!(key in map)) map[key] = make();
  return map[key];
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function estTokens(chars: number): number {
  return chars / CHARS_PER_TOKEN;
}

/**
 * Aggregate the ledger over a window. Pure over the events read; no store or
 * network access.
 */
export function buildImpactReport(options: ImpactReportOptions = {}): ImpactReport {
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const until = options.until ?? now;
  const since = options.since ?? until - 30 * 86_400;
  const dir = options.dir ?? getConfig().IMPACT_DIR;
  const events = readImpactEvents({ since, until, dir });

  const report: ImpactReport = {
    generated_at: now,
    ledger_dir: dir,
    window: { since, until, days: Math.max(0, (until - since) / 86_400) },
    events: { total: events.length, by_kind: {} },
    tokens: { measured: emptyTotals(), by_model: {}, by_host: {}, by_version: {} },
    yapa_context: { count: 0, chars: 0, tokens_est: 0, hits: 0, by_form: {}, by_version: {} },
    aux: { calls: 0, failures: 0, tokens: emptyTotals(), by_purpose: {} },
    memories: {
      created: 0, chunks: 0, chars: 0, created_by_source: {},
      recall_events: 0, recall_hits: 0, recall_chars: 0, recall_tokens_est: 0, avg_hits_per_recall: null,
    },
    tasks: {
      created: 0, created_by_source: {}, deduped: 0, closed: 0,
      closed_by_resolution: {}, reopened: 0, median_close_seconds: null,
    },
    features: {
      settings: {}, tools: {},
      available: { settings: [], tools: [] },
      never_used: { settings: [], tools: [] },
    },
  };

  const closeAges: number[] = [];
  const availableSettings = new Set<string>();
  const availableTools = new Set<string>();
  for (const event of events) {
    bump(report.events.by_kind, event.kind);
    switch (event.kind) {
      case 'session.usage': {
        addUsage(report.tokens.measured, event.tokens);
        addUsage(ensure(report.tokens.by_model, event.model || 'unknown', emptyTotals), event.tokens);
        addUsage(ensure(report.tokens.by_host, event.host || 'unknown', emptyTotals), event.tokens);
        addUsage(ensure(report.tokens.by_version, event.version || 'unknown', emptyTotals), event.tokens);
        break;
      }
      case 'context.injected': {
        const chars = Math.max(0, Number(event.chars) || 0);
        const tokens = Number.isFinite(event.tokens_est) ? Number(event.tokens_est) : estTokens(chars);
        const hits = Math.max(0, Number(event.hits) || 0);
        report.yapa_context.count += 1;
        report.yapa_context.chars += chars;
        report.yapa_context.tokens_est += tokens;
        report.yapa_context.hits += hits;
        const form = ensure(report.yapa_context.by_form, event.form || 'unknown', () => ({ count: 0, chars: 0, tokens_est: 0, hits: 0 }));
        form.count += 1;
        form.chars += chars;
        form.tokens_est += tokens;
        form.hits += hits;
        const ver = ensure(report.yapa_context.by_version, event.version || 'unknown', () => ({ count: 0, chars: 0, tokens_est: 0 }));
        ver.count += 1;
        ver.chars += chars;
        ver.tokens_est += tokens;
        break;
      }
      case 'aux.call': {
        const purpose = event.purpose || 'unknown';
        const group = ensure(report.aux.by_purpose, purpose, () => ({ ...emptyTotals(), failures: 0 }));
        report.aux.calls += 1;
        if (event.ok === false) {
          report.aux.failures += 1;
          group.failures += 1;
        }
        if (event.tokens) {
          addUsage(report.aux.tokens, event.tokens);
          addUsage(group, event.tokens);
        } else {
          report.aux.tokens.calls += 1;
          group.calls += 1;
        }
        break;
      }
      case 'memory.created': {
        report.memories.created += 1;
        report.memories.chunks += Math.max(1, Number(event.chunks) || 1);
        report.memories.chars += Math.max(0, Number(event.chars) || 0);
        bump(report.memories.created_by_source, event.source || 'unknown');
        break;
      }
      case 'memory.recalled': {
        report.memories.recall_events += 1;
        report.memories.recall_hits += Math.max(0, Number(event.hits) || 0);
        report.memories.recall_chars += Math.max(0, Number(event.chars) || 0);
        report.memories.recall_tokens_est += Number.isFinite(event.tokens_est)
          ? Number(event.tokens_est)
          : estTokens(Math.max(0, Number(event.chars) || 0));
        break;
      }
      case 'task.created': {
        report.tasks.created += 1;
        bump(report.tasks.created_by_source, event.source || 'unknown');
        break;
      }
      case 'task.deduped':
        report.tasks.deduped += 1;
        break;
      case 'task.closed': {
        report.tasks.closed += 1;
        bump(report.tasks.closed_by_resolution, event.resolution || 'done');
        if (Number.isFinite(event.age_seconds) && Number(event.age_seconds) >= 0) closeAges.push(Number(event.age_seconds));
        break;
      }
      case 'task.reopened':
        report.tasks.reopened += 1;
        break;
      case 'settings.active':
      case 'settings.changed': {
        const key = event.key || 'unknown';
        const s = ensure(report.features.settings, key, () => ({ active: 0, changes: 0, last_at: null, sources: [] }));
        if (event.kind === 'settings.active') s.active += 1;
        else s.changes += 1;
        s.last_at = s.last_at === null ? event.ts : Math.max(s.last_at, event.ts);
        if (event.source && !s.sources.includes(event.source)) s.sources.push(event.source);
        break;
      }
      case 'settings.available':
        for (const key of event.keys ?? []) if (typeof key === 'string' && key) availableSettings.add(key);
        break;
      case 'tool.called': {
        const name = event.tool || 'unknown';
        const t = ensure(report.features.tools, name, () => ({ calls: 0, last_at: null }));
        t.calls += 1;
        t.last_at = t.last_at === null ? event.ts : Math.max(t.last_at, event.ts);
        break;
      }
      case 'tools.available':
        for (const name of event.tools ?? []) if (typeof name === 'string' && name) availableTools.add(name);
        break;
      default:
        break;
    }
  }

  report.memories.avg_hits_per_recall = report.memories.recall_events
    ? report.memories.recall_hits / report.memories.recall_events
    : null;
  report.tasks.median_close_seconds = median(closeAges);
  report.features.available.settings = [...availableSettings].sort();
  report.features.available.tools = [...availableTools].sort();
  report.features.never_used.settings = report.features.available.settings.filter(key => !(key in report.features.settings));
  report.features.never_used.tools = report.features.available.tools.filter(name => !(name in report.features.tools));
  return roundReport(report);
}

/** Round derived estimates so a report shows whole tokens, not floating-point dust. */
function roundReport(report: ImpactReport): ImpactReport {
  report.yapa_context.tokens_est = Math.round(report.yapa_context.tokens_est);
  for (const v of Object.values(report.yapa_context.by_form)) v.tokens_est = Math.round(v.tokens_est);
  for (const v of Object.values(report.yapa_context.by_version)) v.tokens_est = Math.round(v.tokens_est);
  for (const t of [
    report.tokens.measured,
    ...Object.values(report.tokens.by_model),
    ...Object.values(report.tokens.by_host),
    ...Object.values(report.tokens.by_version),
    report.aux.tokens,
    ...Object.values(report.aux.by_purpose),
  ]) {
    t.equivalents = Math.round(t.equivalents);
  }
  report.memories.recall_tokens_est = Math.round(report.memories.recall_tokens_est);
  return report;
}

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

function fmtCount(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

function fmtTokens(n: number): string {
  const abs = Math.abs(n);
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (abs >= 10_000) return `${Math.round(n / 1_000)}k`;
  if (abs >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return `${Math.round(n)}`;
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

/** "key 12, key2 3" in descending count order. */
function fmtGroup(group: Record<string, number>, sep = ', '): string {
  return Object.entries(group).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${fmtCount(n)}`).join(sep);
}

function sessionLine(t: TokenTotals): string {
  const prompt = t.input + t.cache_read + t.cache_write;
  return `${fmtTokens(prompt)} prompt (cache read ${fmtTokens(t.cache_read)}, cache write ${fmtTokens(t.cache_write)}, input ${fmtTokens(t.input)}), `
    + `${fmtTokens(t.output)} output${t.reasoning ? `, ${fmtTokens(t.reasoning)} reasoning` : ''}`;
}

function totalsLine(t: TokenTotals): string {
  return `${fmtCount(t.calls)} call${t.calls === 1 ? '' : 's'} · ${fmtTokens(t.input + t.cache_read + t.cache_write + t.output)} tokens · ${fmtTokens(t.equivalents)} equivalents`;
}

function byModelLines(by: Record<string, TokenTotals>): string[] {
  return Object.entries(by)
    .sort((a, b) => b[1].equivalents - a[1].equivalents)
    .map(([k, t]) => `  ${k}: ${totalsLine(t)}`);
}

/** Plain-text report for the terminal. */
export function renderImpactText(report: ImpactReport): string {
  const w = report.window;
  const lines: string[] = [
    `YAPA impact · ${fmtDate(w.since)} to ${fmtDate(w.until)} (${w.days.toFixed(1)} days)`,
    `${fmtCount(report.events.total)} event${report.events.total === 1 ? '' : 's'} recorded`,
  ];
  if (!report.events.total) {
    lines.push('', 'No impact events in this window. Measurement starts when a host records its first event.');
    return lines.join('\n');
  }

  const t = report.tokens.measured;
  lines.push(
    '',
    'Tokens (measured by the host)',
    ...(t.calls
      ? [
          `  Session usage: ${sessionLine(t)}`,
          `  Input-token equivalents: ${fmtTokens(t.equivalents)} (cache write ×${CACHE_WRITE_EQUIVALENT}, cache read ×${CACHE_READ_EQUIVALENT}, output ×${OUTPUT_EQUIVALENT})`,
        ]
      : ['  No session usage recorded (host token accounting is not wired here yet).']),
    ...(Object.keys(report.tokens.by_model).length ? ['  By model:', ...byModelLines(report.tokens.by_model)] : []),
    ...(Object.keys(report.tokens.by_host).length ? ['  By host:', ...byModelLines(report.tokens.by_host)] : []),
    ...(Object.keys(report.tokens.by_version).length ? ['  By YAPA version:', ...byModelLines(report.tokens.by_version)] : []),
  );

  const c = report.yapa_context;
  lines.push(
    `  YAPA context injected: ${fmtTokens(c.tokens_est)} estimated tokens from ${fmtCount(c.chars)} chars (${fmtCount(c.count)} injection${c.count === 1 ? '' : 's'}`
    + `${c.hits ? `, ${fmtCount(c.hits)} recall hits` : ''})`,
    ...Object.entries(c.by_form)
      .sort((a, b) => b[1].tokens_est - a[1].tokens_est)
      .map(([form, f]) => `    ${form}: ${fmtTokens(f.tokens_est)} tokens (${fmtCount(f.count)}${f.hits ? `, ${fmtCount(f.hits)} hits` : ''})`),
  );

  const a = report.aux;
  lines.push(
    `  Aux calls: ${fmtCount(a.calls)} call${a.calls === 1 ? '' : 's'}, ${fmtTokens(a.tokens.equivalents)} equivalents`
    + `${a.failures ? `, ${fmtCount(a.failures)} failed` : ''}`,
    ...Object.entries(a.by_purpose)
      .sort((x, y) => y[1].equivalents - x[1].equivalents)
      .map(([purpose, p]) => `    ${purpose}: ${fmtCount(p.calls)} call${p.calls === 1 ? '' : 's'}, ${fmtTokens(p.equivalents)} equivalents${p.failures ? `, ${p.failures} failed` : ''}`),
  );

  const m = report.memories;
  lines.push(
    '',
    'Memories',
    `  Created: ${fmtCount(m.created)}${m.created ? ` (${fmtGroup(m.created_by_source)})` : ''}`
    + `${m.chunks > m.created ? `, ${fmtCount(m.chunks)} chunks` : ''}${m.chars ? `, ${fmtCount(m.chars)} chars` : ''}`,
    `  Recalled: ${fmtCount(m.recall_events)} time${m.recall_events === 1 ? '' : 's'} · ${fmtCount(m.recall_hits)} hit${m.recall_hits === 1 ? '' : 's'}`
    + `${m.avg_hits_per_recall !== null ? ` (${m.avg_hits_per_recall.toFixed(1)} per recall)` : ''} · ${fmtTokens(m.recall_tokens_est)} estimated tokens`,
  );

  const k = report.tasks;
  lines.push(
    '',
    'Tasks',
    `  Created: ${fmtCount(k.created)}${k.created ? ` (${fmtGroup(k.created_by_source)})` : ''}; ${fmtCount(k.deduped)} duplicate attempt${k.deduped === 1 ? '' : 's'} skipped`,
    `  Closed: ${fmtCount(k.closed)}${k.closed ? ` (${fmtGroup(k.closed_by_resolution)})` : ''}; reopened ${fmtCount(k.reopened)}`
    + `${k.median_close_seconds !== null ? `; median time to close ${fmtDuration(k.median_close_seconds)}` : ''}`,
  );

  if (Object.keys(report.events.by_kind).length) {
    lines.push('', `Events: ${fmtGroup(report.events.by_kind)}`);
  }
  return lines.join('\n');
}

/** Markdown report suitable for pasting into a doc, issue or chat. */
export function renderImpactMarkdown(report: ImpactReport): string {
  const w = report.window;
  const t = report.tokens.measured;
  const c = report.yapa_context;
  const a = report.aux;
  const m = report.memories;
  const k = report.tasks;
  const lines: string[] = [
    `# YAPA impact: ${fmtDate(w.since)} to ${fmtDate(w.until)}`,
    '',
    `${w.days.toFixed(1)} days · ${fmtCount(report.events.total)} event${report.events.total === 1 ? '' : 's'} recorded`,
    '',
  ];
  if (!report.events.total) {
    lines.push('No impact events were recorded in this window (measurement starts when a host records its first event).');
    return lines.join('\n');
  }
  lines.push(
    '## Tokens',
    '',
    '| Measure | Value |',
    '| --- | --- |',
    `| Session prompt tokens | ${fmtTokens(t.input + t.cache_read + t.cache_write)} (cache read ${fmtTokens(t.cache_read)}, cache write ${fmtTokens(t.cache_write)}, input ${fmtTokens(t.input)}) |`,
    `| Session output tokens | ${fmtTokens(t.output)}${t.reasoning ? ` (${fmtTokens(t.reasoning)} reasoning)` : ''} |`,
    `| Session input-token equivalents | ${fmtTokens(t.equivalents)} (${fmtCount(t.calls)} model calls; cache write ×${CACHE_WRITE_EQUIVALENT}, cache read ×${CACHE_READ_EQUIVALENT}, output ×${OUTPUT_EQUIVALENT}) |`,
    `| YAPA context injected (estimated) | ${fmtTokens(c.tokens_est)} tokens from ${fmtCount(c.chars)} chars across ${fmtCount(c.count)} injections${c.hits ? `, ${fmtCount(c.hits)} recall hits` : ''} |`,
    `| Auxiliary calls | ${fmtCount(a.calls)} calls, ${fmtTokens(a.tokens.equivalents)} equivalents${a.failures ? `, ${fmtCount(a.failures)} failed` : ''} |`,
    '',
  );
  if (Object.keys(c.by_form).length) {
    lines.push('### Injected context by form', '', '| Form | Injections | Est. tokens | Recall hits |', '| --- | ---: | ---: | ---: |');
    for (const [form, f] of Object.entries(c.by_form).sort((x, y) => y[1].tokens_est - x[1].tokens_est)) {
      lines.push(`| ${form} | ${fmtCount(f.count)} | ${fmtTokens(f.tokens_est)} | ${fmtCount(f.hits)} |`);
    }
    lines.push('');
  }
  if (Object.keys(a.by_purpose).length) {
    lines.push('### Auxiliary calls by purpose', '', '| Purpose | Calls | Equivalents | Failed |', '| --- | ---: | ---: | ---: |');
    for (const [purpose, p] of Object.entries(a.by_purpose).sort((x, y) => y[1].equivalents - x[1].equivalents)) {
      lines.push(`| ${purpose} | ${fmtCount(p.calls)} | ${fmtTokens(p.equivalents)} | ${fmtCount(p.failures)} |`);
    }
    lines.push('');
  }
  if (Object.keys(report.tokens.by_model).length) {
    lines.push('### Measured usage by model', '', '| Model | Calls | Tokens | Equivalents |', '| --- | ---: | ---: | ---: |');
    for (const [model, x] of Object.entries(report.tokens.by_model).sort((x, y) => y[1].equivalents - x[1].equivalents)) {
      lines.push(`| ${model} | ${fmtCount(x.calls)} | ${fmtTokens(x.input + x.cache_read + x.cache_write + x.output)} | ${fmtTokens(x.equivalents)} |`);
    }
    lines.push('');
  }
  if (Object.keys(report.tokens.by_version).length) {
    lines.push('### Measured usage by YAPA version', '', '| Version | Calls | Tokens | Equivalents |', '| --- | ---: | ---: | ---: |');
    for (const [version, x] of Object.entries(report.tokens.by_version).sort((x, y) => y[1].equivalents - x[1].equivalents)) {
      lines.push(`| ${version} | ${fmtCount(x.calls)} | ${fmtTokens(x.input + x.cache_read + x.cache_write + x.output)} | ${fmtTokens(x.equivalents)} |`);
    }
    lines.push('');
  }
  lines.push(
    '## Memories',
    '',
    `- Created: ${fmtCount(m.created)}${m.created ? ` (${fmtGroup(m.created_by_source)})` : ''}${m.chars ? `, ${fmtCount(m.chars)} chars` : ''}`,
    `- Recalled: ${fmtCount(m.recall_events)} recall${m.recall_events === 1 ? '' : 's'}, ${fmtCount(m.recall_hits)} hit${m.recall_hits === 1 ? '' : 's'}${m.avg_hits_per_recall !== null ? ` (${m.avg_hits_per_recall.toFixed(1)} per recall)` : ''}, ${fmtTokens(m.recall_tokens_est)} estimated tokens`,
    '',
    '## Tasks',
    '',
    `- Created: ${fmtCount(k.created)}${k.created ? ` (${fmtGroup(k.created_by_source)})` : ''}; ${fmtCount(k.deduped)} duplicate attempt${k.deduped === 1 ? '' : 's'} skipped`,
    `- Closed: ${fmtCount(k.closed)}${k.closed ? ` (${fmtGroup(k.closed_by_resolution)})` : ''}; reopened ${fmtCount(k.reopened)}${k.median_close_seconds !== null ? `; median time to close ${fmtDuration(k.median_close_seconds)}` : ''}`,
    '',
    '## Events',
    '',
    fmtGroup(report.events.by_kind),
    '',
  );
  return lines.join('\n');
}

export function formatImpactReport(report: ImpactReport, format: 'text' | 'markdown' = 'text'): string {
  return format === 'markdown' ? renderImpactMarkdown(report) : renderImpactText(report);
}

function lastActivity(ts: number | null): string {
  return ts === null ? 'never' : fmtDate(ts);
}

/** Feature usage report for `yapa impact --features` / `yapa usage`: used items plus the availability catalog. */
export function renderFeatureUsageText(report: ImpactReport): string {
  const w = report.window;
  const f = report.features;
  const lines = [
    `YAPA feature usage · ${fmtDate(w.since)} to ${fmtDate(w.until)} (${w.days.toFixed(1)} days)`,
  ];
  const settings = Object.entries(f.settings).sort((a, b) => (b[1].last_at ?? 0) - (a[1].last_at ?? 0) || a[0].localeCompare(b[0]));
  lines.push('', 'Settings');
  if (settings.length) {
    lines.push('  Used:');
    for (const [key, s] of settings) {
      const sources = s.sources.length ? `; sources: ${s.sources.join(', ')}` : '';
      lines.push(`    ${key}: ${fmtCount(s.active)} active, ${fmtCount(s.changes)} changed; last ${lastActivity(s.last_at)}${sources}`);
    }
  } else {
    lines.push('  No settings usage recorded.');
  }
  if (f.available.settings.length) {
    lines.push('  Never used in this window:', ...(f.never_used.settings.length
      ? f.never_used.settings.map(key => `    ${key}; last never`)
      : ['    none']));
  } else {
    lines.push('  No settings catalog recorded (the host has not reported available settings).');
  }

  const tools = Object.entries(f.tools).sort((a, b) => (b[1].last_at ?? 0) - (a[1].last_at ?? 0) || a[0].localeCompare(b[0]));
  lines.push('', 'Tools');
  if (tools.length) {
    lines.push('  Called:');
    for (const [name, t] of tools) {
      lines.push(`    ${name}: ${fmtCount(t.calls)} call${t.calls === 1 ? '' : 's'}; last ${lastActivity(t.last_at)}`);
    }
  } else {
    lines.push('  No tool calls recorded.');
  }
  if (f.available.tools.length) {
    lines.push('  Never used in this window:', ...(f.never_used.tools.length
      ? f.never_used.tools.map(name => `    ${name}; last never`)
      : ['    none']));
  } else {
    lines.push('  No tool catalog recorded (the host has not reported available tools).');
  }
  return lines.join('\n');
}

/** Markdown feature usage report for `yapa impact --features --md` / `yapa usage --md`. */
export function renderFeatureUsageMarkdown(report: ImpactReport): string {
  const w = report.window;
  const f = report.features;
  const lines = [
    `# YAPA feature usage: ${fmtDate(w.since)} to ${fmtDate(w.until)}`,
    '',
    `${w.days.toFixed(1)} days`,
    '',
    '## Settings',
    '',
  ];
  if (Object.keys(f.settings).length) {
    lines.push('| Setting | Active | Changes | Sources | Last activity |', '| --- | ---: | ---: | --- | --- |');
    for (const [key, s] of Object.entries(f.settings).sort((a, b) => (b[1].last_at ?? 0) - (a[1].last_at ?? 0) || a[0].localeCompare(b[0]))) {
      lines.push(`| ${key} | ${fmtCount(s.active)} | ${fmtCount(s.changes)} | ${s.sources.join(', ')} | ${lastActivity(s.last_at)} |`);
    }
    lines.push('');
  } else {
    lines.push('No settings usage recorded.', '');
  }
  if (f.available.settings.length) {
    lines.push('### Never used settings in this window', '');
    lines.push(...(f.never_used.settings.length ? f.never_used.settings.map(key => `- ${key} (last: never)`) : ['None.']));
    lines.push('');
  } else {
    lines.push('No settings catalog recorded.', '');
  }

  lines.push('## Tools', '');
  if (Object.keys(f.tools).length) {
    lines.push('| Tool | Calls | Last activity |', '| --- | ---: | --- |');
    for (const [name, t] of Object.entries(f.tools).sort((a, b) => (b[1].last_at ?? 0) - (a[1].last_at ?? 0) || a[0].localeCompare(b[0]))) {
      lines.push(`| ${name} | ${fmtCount(t.calls)} | ${lastActivity(t.last_at)} |`);
    }
    lines.push('');
  } else {
    lines.push('No tool calls recorded.', '');
  }
  if (f.available.tools.length) {
    lines.push('### Never used tools in this window', '');
    lines.push(...(f.never_used.tools.length ? f.never_used.tools.map(name => `- ${name} (last: never)`) : ['None.']));
    lines.push('');
  } else {
    lines.push('No tool catalog recorded.', '');
  }
  return lines.join('\n');
}

export function formatFeatureUsageReport(report: ImpactReport, format: 'text' | 'markdown' = 'text'): string {
  return format === 'markdown' ? renderFeatureUsageMarkdown(report) : renderFeatureUsageText(report);
}
