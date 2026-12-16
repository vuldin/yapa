/**
 * `yapa flow`: WIP, aging, throughput, lead/cycle time and rework for a
 * window, from the local impact ledger and the current task store (see
 * docs/flow.md). Prints a human report by default, markdown with `--md`, or
 * the raw report JSON with `--json`.
 */
import { buildFlowReport, formatFlowReport, type FlowReport } from '@yapa/core';
import { parseImpactTime } from './impact.js';

export const FLOW_USAGE =
  'Usage: yapa flow [--since 30d|24h|2w|all|YYYY-MM-DD] [--until 7d|YYYY-MM-DD] [--collection C] [--md] [--json]\n' +
  '  Default window: the last 30 days. Times are UTC. WIP/blocked aging is the current snapshot.\n';

export interface FlowCliResult {
  exit: number;
  json: FlowReport | { ok: false; error: string };
  text: string;
}

/** Run `yapa flow`. `args` are the words after `flow`. */
export async function runFlow(args: string[], nowMs = Date.now()): Promise<FlowCliResult> {
  const now = Math.floor(nowMs / 1000);
  let sinceValue: string | undefined;
  let untilValue: string | undefined;
  let collection: string | undefined;
  let markdown = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--md' || arg === '--markdown') markdown = true;
    else if (arg === '--json') continue; // the caller prints r.json instead of r.text
    else if (arg === '--since' || arg === '--until' || arg === '--collection') {
      const value = args[++i];
      if (value === undefined) return fail(`${arg} needs a value`, FLOW_USAGE);
      if (arg === '--since') sinceValue = value;
      else if (arg === '--until') untilValue = value;
      else collection = value;
    } else if (arg.startsWith('--since=')) sinceValue = arg.slice('--since='.length);
    else if (arg.startsWith('--until=')) untilValue = arg.slice('--until='.length);
    else if (arg.startsWith('--collection=')) collection = arg.slice('--collection='.length);
    else return fail(`unknown argument: ${arg}`, FLOW_USAGE);
  }
  if (collection !== undefined && !collection.trim()) return fail('--collection needs a name', FLOW_USAGE);
  const since = sinceValue === undefined ? now - 30 * 86_400 : parseImpactTime(sinceValue, now);
  const until = untilValue === undefined ? now : parseImpactTime(untilValue, now, true);
  if (since === undefined) return fail(`could not parse --since ${sinceValue}`, FLOW_USAGE);
  if (until === undefined) return fail(`could not parse --until ${untilValue}`, FLOW_USAGE);
  if (since > until) return fail('--since is after --until', FLOW_USAGE);

  const report = await buildFlowReport({
    since, until, now,
    ...(collection ? { collection: collection.trim() } : {}),
  });
  const text = formatFlowReport(report, markdown ? 'markdown' : 'text');
  return { exit: 0, json: report, text };
}

function fail(error: string, usage: string): FlowCliResult {
  return { exit: 2, json: { ok: false, error }, text: `${error}\n${usage.trim()}` };
}

// Kept for callers that want to know whether the raw report was requested.
export function wantsJson(args: string[]): boolean {
  return args.includes('--json');
}
