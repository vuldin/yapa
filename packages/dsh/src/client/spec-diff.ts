/**
 * Before/after diff of a proposed spec revision, for the session transcript.
 *
 * DSH's Web client never sees a Host tool's `presentResult`, so the
 * `yapa_spec_propose` call gets its own keyed `tool.call.toolview`, which
 * reads the before/after text the tool persisted in its result metadata.
 * The pure diff functions are separate from the React view so they can be
 * tested without a browser.
 */

export type DiffLineKind = 'same' | 'add' | 'del';

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
  /** 1-based line number in the before text (same/del). */
  oldNo?: number;
  /** 1-based line number in the after text (same/add). */
  newNo?: number;
}

/** A displayed row: a diff line, or a fold standing for unchanged lines. */
export type DiffRow = { type: 'line'; line: DiffLine } | { type: 'fold'; count: number };

/** One word-level piece of a changed line. */
export interface DiffSpan { text: string; changed: boolean }

/** Above this many cells the LCS table is skipped and the whole text is shown as replaced. */
const MAX_CELLS = 4_000_000;

/** Longest-common-subsequence edit script between two token lists. */
function lcsScript<T>(a: readonly T[], b: readonly T[]): Array<{ kind: DiffLineKind; ai?: number; bi?: number }> {
  // Trim a common prefix and suffix first: specs usually change in one place.
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const out: Array<{ kind: DiffLineKind; ai?: number; bi?: number }> = [];
  for (let i = 0; i < start; i++) out.push({ kind: 'same', ai: i, bi: i });
  const n = endA - start;
  const m = endB - start;
  if (n * m > MAX_CELLS) {
    for (let i = start; i < endA; i++) out.push({ kind: 'del', ai: i });
    for (let j = start; j < endB; j++) out.push({ kind: 'add', bi: j });
  } else {
    // dp[i][j] = LCS length of a[start+i..endA) and b[start+j..endB).
    const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i][j] = a[start + i] === b[start + j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && a[start + i] === b[start + j]) { out.push({ kind: 'same', ai: start + i, bi: start + j }); i++; j++; }
      else if (j < m && (i >= n || dp[i][j + 1] >= dp[i + 1][j])) { out.push({ kind: 'add', bi: start + j }); j++; }
      else { out.push({ kind: 'del', ai: start + i }); i++; }
    }
  }
  for (let k = 0; k < a.length - endA; k++) out.push({ kind: 'same', ai: endA + k, bi: endB + k });
  return out;
}

/** Line diff of two texts, with 1-based line numbers. Deletions come before additions in a changed block. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before.split('\n');
  const b = after.split('\n');
  const script = lcsScript(a, b);
  const out: DiffLine[] = [];
  // Reorder each changed run so all deletions precede all additions.
  let dels: DiffLine[] = [];
  let adds: DiffLine[] = [];
  const flush = () => { out.push(...dels, ...adds); dels = []; adds = []; };
  for (const s of script) {
    if (s.kind === 'same') { flush(); out.push({ kind: 'same', text: a[s.ai!], oldNo: s.ai! + 1, newNo: s.bi! + 1 }); }
    else if (s.kind === 'del') dels.push({ kind: 'del', text: a[s.ai!], oldNo: s.ai! + 1 });
    else adds.push({ kind: 'add', text: b[s.bi!], newNo: s.bi! + 1 });
  }
  flush();
  return out;
}

/** Fold unchanged runs longer than 2 * context into one row, keeping `context` lines around each change. */
export function foldDiff(lines: readonly DiffLine[], context = 2): DiffRow[] {
  const keep = new Array<boolean>(lines.length).fill(false);
  lines.forEach((l, i) => {
    if (l.kind === 'same') return;
    for (let k = Math.max(0, i - context); k <= Math.min(lines.length - 1, i + context); k++) keep[k] = true;
  });
  const rows: DiffRow[] = [];
  let hidden = 0;
  lines.forEach((line, i) => {
    if (keep[i]) {
      if (hidden) { rows.push({ type: 'fold', count: hidden }); hidden = 0; }
      rows.push({ type: 'line', line });
    } else hidden++;
  });
  if (hidden) rows.push({ type: 'fold', count: hidden });
  return rows;
}

/**
 * Only the changed lines and their immediate context, so a diff view shows
 * the hunks that changed instead of the whole document around them.
 */
export function changedHunks(lines: readonly DiffLine[], context = 2): DiffLine[] {
  const keep = new Set<number>();
  lines.forEach((line, index) => {
    if (line.kind === 'same') return;
    for (let i = Math.max(0, index - context); i <= Math.min(lines.length - 1, index + context); i++) keep.add(i);
  });
  return [...keep].sort((a, b) => a - b).map(index => lines[index]);
}

/** Word-level spans of a replaced line pair: what each side changed. */
export function diffWords(before: string, after: string): { before: DiffSpan[]; after: DiffSpan[] } {
  const tok = (s: string) => s.match(/\s+|[^\s]+/g) ?? [];
  const a = tok(before);
  const b = tok(after);
  const script = lcsScript(a, b);
  const merge = (spans: DiffSpan[], text: string, changed: boolean) => {
    const last = spans[spans.length - 1];
    if (last && last.changed === changed) last.text += text;
    else spans.push({ text, changed });
  };
  const outA: DiffSpan[] = [];
  const outB: DiffSpan[] = [];
  for (const s of script) {
    if (s.kind === 'same') { merge(outA, a[s.ai!], false); merge(outB, b[s.bi!], false); }
    else if (s.kind === 'del') merge(outA, a[s.ai!], true);
    else merge(outB, b[s.bi!], true);
  }
  return { before: outA, after: outB };
}

/** Counts for the card header. */
export function diffStats(lines: readonly DiffLine[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const l of lines) {
    if (l.kind === 'add') added++;
    else if (l.kind === 'del') removed++;
  }
  return { added, removed };
}

/** The persisted result metadata of a `yapa_spec_propose` call, if well-formed. */
export interface SpecProposalMeta {
  collection: string;
  parent: string;
  before: string;
  after: string;
  summary: string;
}

export function readProposalMeta(meta: unknown): SpecProposalMeta | undefined {
  if (!meta || typeof meta !== 'object') return undefined;
  const m = meta as Record<string, unknown>;
  const str = (k: string) => (typeof m[k] === 'string' ? m[k] as string : undefined);
  const before = str('before');
  const after = str('after');
  if (before === undefined || after === undefined) return undefined;
  return { collection: str('collection') ?? '', parent: str('parent') ?? '', before, after, summary: str('summary') ?? '' };
}

/**
 * Pair adjacent deletion/addition runs line by line so a rewritten clause
 * shows which words changed. Returns, per line index, the spans to render.
 */
export function wordSpansFor(lines: readonly DiffLine[]): Map<number, DiffSpan[]> {
  const spans = new Map<number, DiffSpan[]>();
  let i = 0;
  while (i < lines.length) {
    if (lines[i].kind !== 'del') { i++; continue; }
    const delStart = i;
    while (i < lines.length && lines[i].kind === 'del') i++;
    const addStart = i;
    while (i < lines.length && lines[i].kind === 'add') i++;
    const pairs = Math.min(addStart - delStart, i - addStart);
    for (let k = 0; k < pairs; k++) {
      const w = diffWords(lines[delStart + k].text, lines[addStart + k].text);
      spans.set(delStart + k, w.before);
      spans.set(addStart + k, w.after);
    }
  }
  return spans;
}

export interface SpecProposalApproval {
  target?: string;
  state: 'revalidating' | 'failed' | 'completed';
  revisionId?: string;
  approvalId?: string;
  sequence?: number;
  rollout?: 'not-offered' | 'offered';
  error?: string;
}

/** A proposal waiting for the person's decision, as the composer card lists it. */
export interface PendingSpecProposal {
  id: string; requestId: string; collection: string; target?: string; parentRevisionId: string; changeLine: string; before: string; after: string;
  /** True when the proposal resolves a single-batch spec-change batch task. */
  batch?: boolean;
  /** Session that proposed it, when known; a request task card can act on it from another session. */
  sessionId?: string;
  /** Live task revalidation progress while this proposal is being approved. */
  progress?: { completed: number; total: number };
  /** Recorded approval while post-publication revalidation continues (or if it failed). */
  approval?: SpecProposalApproval;
}

/** The message the card sends to the session's agent after the person decides, so it continues without being told. */
export function specDecisionMessage(p: PendingSpecProposal, action: 'approve' | 'reject', body: any): string {
  if (action === 'reject') {
    return p.target === 'baseline'
      ? `[YAPA spec card] I rejected baseline spec proposal ${p.id} for request ${p.requestId}. Nothing was approved or published.`
      : `[YAPA spec card] I rejected spec proposal ${p.id} for request ${p.requestId} (${p.collection}'s own spec). Nothing was published.`;
  }
  const rechecked = typeof body?.rechecked === 'number'
    ? (p.target === 'baseline' || body?.baseline === true
      ? `; ${body.rechecked} waiting task${body.rechecked === 1 ? '' : 's'} re-checked`
      : `; ${body.rechecked} open task${body.rechecked === 1 ? '' : 's'} revalidated`)
    : '';
  const completed = body?.requestCompleted === true
    ? `; ${p.batch ? `batch ${p.requestId} closed` : `request ${p.requestId} completed`}`
    : '';
  const revalidating = body?.requestCompleted === false ? '; post-publication revalidation is still running' : '';
  const proceed = body?.requestCompleted === true ? ' — proceed' : '';
  if (p.target === 'baseline' || body?.baseline === true) {
    return `[YAPA spec card] I approved baseline spec proposal ${p.id}: approval ${body?.approvalId ?? body?.revision ?? '?'} recorded for ${p.collection}'s baseline spec change${completed}${rechecked}${revalidating}${proceed}.`;
  }
  return `[YAPA spec card] I approved spec proposal ${p.id}: published revision ${body?.revision ?? '?'}`
    + `${body?.sequence ? ` (sequence ${body.sequence})` : ''} of ${p.collection}'s own spec${completed}${rechecked}${revalidating}${proceed}.`;
}

/** The agent-targeted notice for a lost approval response that reconciled to a failed outcome. */
export function specApprovalFailureMessage(p: PendingSpecProposal, detail?: string): string {
  const explanation = typeof detail === 'string' && detail.trim() ? ` ${detail.trim()}` : '';
  const proposalLabel = p.target === 'baseline' ? 'baseline spec proposal' : 'spec proposal';
  return `[YAPA spec card] Approval of ${proposalLabel} ${p.id} for request ${p.requestId} did not complete; the request remains gated.${explanation}`;
}
