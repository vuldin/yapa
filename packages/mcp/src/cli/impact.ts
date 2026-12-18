/**
 * `yapa impact`: what YAPA cost and did over a window, from the local impact
 * ledger (see docs/impact.md). Prints a human report by default, markdown
 * with `--md`, or the raw report JSON with `--json`.
 */
import {
  backfillImpactHistory,
  buildImpactDigest,
  buildImpactReport,
  formatFeatureUsageReport,
  formatImpactReport,
  renderImpactBackfillText,
  renderImpactDigestMarkdown,
  renderImpactDigestText,
  shareableImpactReport,
  type ImpactDigest,
  type ImpactBackfillResult,
  type ImpactReport,
} from '@yapa/core';

export const IMPACT_USAGE =
  'Usage: yapa impact [--since 30d|24h|2w|all|YYYY-MM-DD] [--until 7d|YYYY-MM-DD] [--digest] [--export] [--features] [--md] [--json]\n' +
  '       yapa impact backfill [--dry-run] [--md|--json]  reconstruct pre-ledger memory/task events from existing store timestamps\n' +
  '       yapa usage  [--since 30d|24h|2w|all|YYYY-MM-DD] [--until 7d|YYYY-MM-DD] [--features] [--md] [--json]\n' +
  '  Default window: 30 days (7 days with --digest). --digest compares with the previous equal window and flags regressions; --export prints a shareable aggregate JSON. Times are UTC.\n';

/** Parse `30d`, `24h`, `2w`, `all`, or a `YYYY-MM-DD` UTC date. Returns unix seconds, or undefined. */
export function parseImpactTime(value: string, nowSeconds: number, endOfDay = false): number | undefined {
  const v = value.trim();
  if (v === 'all') return 0;
  const span = /^(\d+)([hdw])$/.exec(v);
  if (span) {
    const n = Number(span[1]);
    if (!Number.isFinite(n)) return undefined;
    const unit = span[2] === 'h' ? 3_600 : span[2] === 'd' ? 86_400 : 604_800;
    return Math.max(0, nowSeconds - n * unit);
  }
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (date) {
    const ms = Date.UTC(Number(date[1]), Number(date[2]) - 1, Number(date[3]));
    if (!Number.isFinite(ms)) return undefined;
    const d = new Date(ms);
    if (d.getUTCFullYear() !== Number(date[1]) || d.getUTCMonth() !== Number(date[2]) - 1 || d.getUTCDate() !== Number(date[3])) return undefined;
    return endOfDay ? Math.floor(ms / 1000) + 86_399 : Math.floor(ms / 1000);
  }
  return undefined;
}

export interface ImpactCliResult {
  exit: number;
  json: ImpactReport | ImpactDigest | ImpactBackfillResult | Omit<ImpactReport, 'ledger_dir'> | { ok: false; error: string };
  text: string;
}

/** Run `yapa impact`. `args` are the words after `impact` (flags only). */
export function runImpact(args: string[], nowMs = Date.now()): ImpactCliResult {
  const now = Math.floor(nowMs / 1000);
  let sinceValue: string | undefined;
  let untilValue: string | undefined;
  let markdown = false;
  let features = false;
  let digest = false;
  let exportShare = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--md' || arg === '--markdown') markdown = true;
    else if (arg === '--json') continue; // the caller prints r.json instead of r.text
    else if (arg === '--features' || arg === '--usage') features = true;
    else if (arg === '--digest' || arg === '--weekly') digest = true;
    else if (arg === '--export') exportShare = true;
    else if (arg === '--since' || arg === '--until') {
      const value = args[++i];
      if (value === undefined) return fail(`${arg} needs a value`, IMPACT_USAGE);
      if (arg === '--since') sinceValue = value;
      else untilValue = value;
    } else if (arg.startsWith('--since=')) sinceValue = arg.slice('--since='.length);
    else if (arg.startsWith('--until=')) untilValue = arg.slice('--until='.length);
    else return fail(`unknown argument: ${arg}`, IMPACT_USAGE);
  }
  if (digest && features) return fail('--digest and --features cannot be combined', IMPACT_USAGE);
  const since = sinceValue === undefined ? now - (digest ? 7 : 30) * 86_400 : parseImpactTime(sinceValue, now);
  const until = untilValue === undefined ? now : parseImpactTime(untilValue, now, true);
  if (since === undefined) return fail(`could not parse --since ${sinceValue}`, IMPACT_USAGE);
  if (until === undefined) return fail(`could not parse --until ${untilValue}`, IMPACT_USAGE);
  if (since > until) return fail('--since is after --until', IMPACT_USAGE);

  if (digest) {
    const report = buildImpactDigest({ since, until, now });
    const text = exportShare
      ? JSON.stringify(report, null, 2)
      : markdown
        ? renderImpactDigestMarkdown(report)
        : renderImpactDigestText(report);
    return { exit: 0, json: report, text };
  }
  const report = buildImpactReport({ since, until, now });
  if (exportShare) {
    const shared = shareableImpactReport(report);
    return { exit: 0, json: shared, text: JSON.stringify(shared, null, 2) };
  }
  const text = features
    ? formatFeatureUsageReport(report, markdown ? 'markdown' : 'text')
    : formatImpactReport(report, markdown ? 'markdown' : 'text');
  return { exit: 0, json: report, text };
}

/**
 * Explicit one-time backfill command: `yapa impact backfill [--dry-run]`.
 * Kept separate from the synchronous report command because it reads the
 * document store.
 */
export async function runImpactBackfill(args: string[]): Promise<ImpactCliResult> {
  let markdown = false;
  let dryRun = false;
  for (const arg of args) {
    if (arg === '--dry-run') dryRun = true;
    else if (arg === '--md') markdown = true;
    else if (arg === '--json') continue;
    else if (arg === 'backfill' || arg === '--backfill') continue;
    else return { exit: 2, json: { ok: false, error: `unknown argument: ${arg}` }, text: `unknown argument: ${arg}\n${IMPACT_USAGE}` };
  }
  try {
    const result = await backfillImpactHistory({ dryRun });
    return { exit: 0, json: result, text: renderImpactBackfillText(result, markdown) };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { exit: 1, json: { ok: false, error: message }, text: message };
  }
}

function fail(error: string, usage: string): ImpactCliResult {
  return { exit: 2, json: { ok: false, error }, text: `${error}\n${usage.trim()}` };
}

// Kept for callers that want to know whether the raw report was requested.
export function wantsJson(args: string[]): boolean {
  return args.includes('--json');
}
