/**
 * `yapa sync repush`: send everything of yours in shared collections to the
 * sync remote again, as after switching to a new one (core sync/repush.ts).
 * One JSON object on stdout (--text: a short summary). Exit: 0 done,
 * 3 refused (session summaries not harvested yet), 2 bad arguments, 1 error.
 */
import { formatSyncStats, repush, RepushRefusedError, emptyPullStats, type RepushResult } from '@yapa/core';

export const SYNC_USAGE =
  'Usage: yapa sync repush [--collection C] [--dry-run] [--allow-unharvested] [--text]\n' +
  'repush marks every doc of yours in shared collections unsynced, drops what the store remembers about the\n' +
  '  previous remote (synced flags, links, refusals) and its pull point, then pushes everything. Teammates\' docs,\n' +
  '  journal drafts, read-only docs and raw session summaries (unless YAPA_SYNC_SESSION_SUMMARIES) are left out;\n' +
  '  a teammate\'s doc you edited is held until their copy is on the remote. --collection C resets only that\n' +
  '  collection\'s pull point.\n' +
  '  --dry-run prints what it would send per collection. It is refused while a session summary in a shared\n' +
  '  collection is not harvested yet (yapa memory harvest-summaries --apply), unless --allow-unharvested.\n';

const VALUE_FLAGS = new Set(['--collection']);

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}

function describe(r: RepushResult): string {
  const lines = r.collections.map(c => `- ${c.collection}: ${c.docs} of yours${c.others ? `, ${c.others} of teammates' left out` : ''}${c.summaries ? `, ${c.summaries} raw summary chunk(s) left out` : ''}${c.unharvested ? `, ${c.unharvested} summar${c.unharvested === 1 ? 'y' : 'ies'} not harvested yet` : ''}`);
  const total = r.collections.reduce((n, c) => n + c.docs, 0);
  const head = r.dry_run
    ? `Dry run: ${total} doc(s) in ${r.collections.length} shared collection(s) would be pushed again${r.unharvested ? `; refused until ${r.unharvested} session summar${r.unharvested === 1 ? 'y is' : 'ies are'} harvested (or --allow-unharvested)` : ''}`
    : `Marked ${r.marked} doc(s) unsynced and reset the pull point. ${r.push ? formatSyncStats({ push: r.push, pull: emptyPullStats() }).split(' | ')[0] : ''}${r.remaining ? `; ${r.remaining} still to push (the next sync retries)` : ''}`;
  const held = (r.held ?? []).map(h => `- held: ${h.collection}/${h.id}, ${h.owner}'s doc you edited; it goes out once ${h.owner}'s copy is on this remote`);
  return [head, ...lines, ...held].join('\n');
}

export async function runSyncCli(sub: string | undefined, args: string[]): Promise<{ exit: number; json: Record<string, unknown>; text: string }> {
  if (sub !== 'repush') return { exit: 2, json: { ok: false, error: SYNC_USAGE.trim() }, text: SYNC_USAGE.trim() };
  const unknown = args.filter((a, i) => a.startsWith('--') && !['--collection', '--dry-run', '--allow-unharvested', '--text'].includes(a) && !VALUE_FLAGS.has(args[i - 1]));
  if (unknown.length) return { exit: 2, json: { ok: false, error: `unknown option ${unknown[0]}` }, text: `unknown option ${unknown[0]}\n${SYNC_USAGE}` };
  if (args.includes('--collection') && !flag(args, '--collection')) return { exit: 2, json: { ok: false, error: '--collection needs a name' }, text: '--collection needs a name' };
  try {
    const r = await repush({ collection: flag(args, '--collection'), dryRun: args.includes('--dry-run'), allowUnharvested: args.includes('--allow-unharvested') });
    return { exit: 0, json: { ok: true, ...r }, text: describe(r) };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (e instanceof RepushRefusedError) return { exit: 3, json: { ok: false, refused: true, code: e.code, unharvested: e.unharvested, error: message }, text: `yapa sync repush: ${message}` };
    return { exit: 1, json: { ok: false, error: message }, text: `yapa sync repush: ${message}` };
  }
}
