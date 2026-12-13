/**
 * `yapa capture status`: how the per-turn capture and the compaction capture
 * have fared, from capture-health.json. One JSON object on stdout (--text: a
 * short summary). Exit: 0, or 2 for bad arguments.
 */
import { captureHealthFile, harvestBacklogLine, harvestKeptLines, harvestReviewLine, readCaptureHealth, readSummaryHarvestRecord, summarizeCapture, type HarvestBacklog } from '@yapa/core';

export const CAPTURE_USAGE = 'Usage: yapa capture status [--days N] [--text]\n';

function when(ms: number | undefined, now: number): string {
  if (!ms) return 'never';
  const min = Math.round((now - ms) / 60_000);
  return min < 1 ? 'just now' : min < 120 ? `${min} min ago` : `${Math.round(min / 60)} h ago`;
}

/** `backlog`: the session summaries awaiting their harvest (harvestBacklog), when the caller looked. */
export function runCapture(sub: string | undefined, args: string[], now = Date.now(), backlog?: HarvestBacklog): { exit: number; json: Record<string, unknown>; text: string } {
  if (sub !== 'status') return { exit: 2, json: { ok: false, error: CAPTURE_USAGE.trim() }, text: CAPTURE_USAGE.trim() };
  const i = args.indexOf('--days');
  const days = i >= 0 ? Number(args[i + 1]) : 7;
  if (!Number.isInteger(days) || days < 1 || days > 14) return { exit: 2, json: { ok: false, error: '--days must be 1-14' }, text: '--days must be 1-14' };
  const file = captureHealthFile();
  const s = summarizeCapture(readCaptureHealth(file), now, days);
  const lines = [
    `Capture over the last ${days} day(s): ${s.turns} turn(s) judged, ${s.stored} stored, ${s.skipped} skipped as known, ${s.settled} settled of ${s.judged} open item(s) judged`,
    `Failures in the last ${days} day(s) (cumulative; Last success/Last error is the current health signal): ${s.failed} extraction, ${s.store_failed} store, ${s.follow_through_failed} follow-through, ${s.compactions_failed} of ${s.compactions} compaction capture(s)`,
    `Last success: ${when(s.last_ok_at, now)}`,
    ...(s.last_error ? [`Last error (${s.last_error.stage}, ${when(s.last_error.at, now)}): ${s.last_error.message}`] : []),
    `Status: ${s.failing ? 'FAILING' : 'OK'}`,
    ...harvestLines(backlog, now),
    ...(file ? [] : ['(no health file: SYNC_HEALTH_FILE is off)']),
  ];
  return { exit: 0, json: { ok: true, file: file || null, ...s, ...(backlog ? { summaries_not_harvested: backlog.count, oldest_not_harvested: backlog.oldest ?? null, summaries_awaiting_review: backlog.review ?? 0 } : {}) }, text: lines.join('\n') };
}

function harvestLines(backlog: HarvestBacklog | undefined, now: number): string[] {
  const review = backlog && harvestReviewLine(backlog);
  const line = backlog && harvestBacklogLine(backlog, Math.floor(now / 1000));
  const kept = backlog ? harvestKeptLines(backlog) : [];
  if (!line) return [...(review ? [review] : []), ...kept];
  const job = readSummaryHarvestRecord();
  return [
    ...(review ? [review] : []),
    ...kept,
    `${line}: \`yapa memory harvest-summaries --apply\` harvests them now`,
    ...(job?.result ? [`Last harvest job: ${when(job.finished_at, now)}, ${job.result.harvested} of ${job.result.attempted} harvested${job.result.errors[0] ? `, last error: ${job.result.errors[0].error}` : ''}`] : []),
  ];
}
