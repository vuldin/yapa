/**
 * Generated clause edits for spec-change batches (YAPA-SPECS-2).
 *
 * A change item records the clause text its author generated when the change
 * was added. A view of the batch's diff applies those edits to whichever
 * revision is active at review time: a replacement body for an existing
 * clause, a full clause definition for a new clause, or the id of a removed
 * clause. The diff itself is never stored.
 */
import { parseSpecDocument, specClauseHeadingId, ProjectSpecFormatError } from './format.js';

export type SpecClauseEditAction = 'replace' | 'add' | 'remove';

/** One clause-level edit generated for a spec-change item. */
export interface SpecClauseEdit {
  clauseId: string;
  action: SpecClauseEditAction;
  /**
   * The replacement body for `replace` (without the clause heading), the full
   * clause definition for `add` (heading and body), omitted for `remove`.
   */
  content?: string;
}

export type SpecClauseEditReadResult =
  | { ok: true; edits: SpecClauseEdit[] }
  | { ok: false; reason: string };

function readAction(value: unknown): SpecClauseEditAction | undefined {
  return value === 'replace' || value === 'add' || value === 'remove' ? value : undefined;
}

/**
 * Parse edits from tool/CLI JSON. Accepts the connector's snake_case field
 * names as well as the core's camelCase ones.
 */
export function readSpecClauseEdits(raw: unknown): SpecClauseEditReadResult {
  if (!Array.isArray(raw)) return { ok: false, reason: 'clause edits must be an array' };
  const edits: SpecClauseEdit[] = [];
  for (const [index, entry] of raw.entries()) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, reason: `clause edit ${index + 1} must be an object` };
    }
    const item = entry as Record<string, unknown>;
    const clauseId = typeof item.clauseId === 'string'
      ? item.clauseId.trim()
      : typeof item.clause_id === 'string' ? item.clause_id.trim() : '';
    const action = readAction(item.action);
    if (!clauseId) return { ok: false, reason: `clause edit ${index + 1} needs a clauseId` };
    if (!action) return { ok: false, reason: `clause edit ${index + 1} needs action replace, add or remove` };
    const content = typeof item.content === 'string' ? item.content : undefined;
    if (action !== 'remove' && !content?.trim()) {
      return { ok: false, reason: `clause edit ${index + 1} (${clauseId}, ${action}) needs content` };
    }
    if (action === 'remove' && content?.trim()) {
      return { ok: false, reason: `clause edit ${index + 1} (${clauseId}, remove) must not carry content` };
    }
    edits.push({
      clauseId,
      action,
      ...(action !== 'remove' && content !== undefined ? { content } : {}),
    });
  }
  return { ok: true, edits };
}

function containsClauseHeadingOutsideFence(text: string): boolean {
  let fenced = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (!fenced && /^#{2,6}\s+/.test(line)) return true;
  }
  return false;
}

function clauseIds(content: string): string[] {
  try {
    return parseSpecDocument(content).clauses.map(clause => clause.id);
  } catch {
    return [];
  }
}

interface ClauseRange {
  heading: number;
  end: number;
}

function clauseRanges(lines: readonly string[]): Map<string, ClauseRange> {
  const bounds: Array<{ index: number; id?: string }> = [];
  let fenced = false;
  lines.forEach((line, index) => {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced || !/^#{2,6}\s+/.test(line)) return;
    const id = specClauseHeadingId(line);
    bounds.push({ index, ...(id ? { id } : {}) });
  });
  const out = new Map<string, ClauseRange>();
  bounds.forEach((bound, position) => {
    if (!bound.id) return;
    const next = bounds[position + 1]?.index ?? lines.length;
    out.set(bound.id, { heading: bound.index, end: next });
  });
  return out;
}

export type SpecClauseApplyResult =
  | { ok: true; content: string }
  | { ok: false; reason: string };

/**
 * Whether a set of applied edits changes every clause it replaces. Compared on
 * parsed clause bodies so CRLF and trailing-whitespace normalization alone are
 * never mistaken for a change. Additions and removals necessarily change the
 * clause set; a single no-op replacement rejects the whole set.
 */
export function generatedClauseEditsChange(
  activeContent: string,
  appliedContent: string,
  edits: readonly SpecClauseEdit[],
): boolean {
  try {
    const before = new Map(parseSpecDocument(activeContent).blocks.map(block => [block.id, block.body.trim()]));
    const after = new Map(parseSpecDocument(appliedContent).blocks.map(block => [block.id, block.body.trim()]));
    for (const edit of edits) {
      if (edit.action !== 'replace') continue;
      const previous = before.get(edit.clauseId);
      if (previous === undefined) return false;
      if (after.get(edit.clauseId) === previous) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Apply generated clause edits to an exact spec text, deterministically. All
 * edits are validated against the text they are applied to before anything is
 * changed; any refusal leaves the content untouched.
 */
export function applySpecClauseEdits(content: string, rawEdits: readonly SpecClauseEdit[]): SpecClauseApplyResult {
  if (!rawEdits.length) return { ok: false, reason: 'no generated clause edits were supplied' };
  const seen = new Set<string>();
  const edits: SpecClauseEdit[] = [];
  for (const raw of rawEdits) {
    const clauseId = raw.clauseId?.trim();
    if (!clauseId) return { ok: false, reason: 'a generated clause edit needs a clauseId' };
    if (seen.has(clauseId)) return { ok: false, reason: `more than one generated clause edit targets ${clauseId}` };
    seen.add(clauseId);
    const action = readAction(raw.action);
    if (!action) return { ok: false, reason: `clause edit ${clauseId} has an unknown action` };
    const body = raw.content?.replace(/\r\n/g, '\n');
    if (action !== 'remove' && !body?.trim()) {
      return { ok: false, reason: `clause edit ${clauseId} (${action}) needs complete clause text` };
    }
    if (action === 'remove' && body?.trim()) {
      return { ok: false, reason: `clause edit ${clauseId} (remove) must not carry clause text` };
    }
    edits.push({ clauseId, action, ...(body !== undefined ? { content: body } : {}) });
  }

  let existing: Set<string>;
  try {
    existing = new Set(parseSpecDocument(content).clauses.map(clause => clause.id));
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof ProjectSpecFormatError ? error.message : `the active spec cannot be read: ${String(error)}`,
    };
  }

  const normalized = content.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const originalLineCount = lines.length;
  const ranges = clauseRanges(lines);

  for (const edit of edits) {
    if (edit.action === 'replace') {
      if (!existing.has(edit.clauseId)) return { ok: false, reason: `generated edit replaces ${edit.clauseId}, which is not in the active spec` };
      if (!ranges.has(edit.clauseId)) return { ok: false, reason: `generated edit for ${edit.clauseId} cannot be located in the active spec` };
      if (containsClauseHeadingOutsideFence(edit.content ?? '')) {
        return { ok: false, reason: `the replacement body for ${edit.clauseId} must not contain a clause heading` };
      }
    } else if (edit.action === 'add') {
      if (existing.has(edit.clauseId)) return { ok: false, reason: `generated edit adds ${edit.clauseId}, which already exists in the active spec` };
      let added;
      try {
        added = parseSpecDocument(edit.content ?? '');
      } catch (error) {
        return {
          ok: false,
          reason: error instanceof ProjectSpecFormatError
            ? `generated clause definition for ${edit.clauseId} is malformed: ${error.message}`
            : `generated clause definition for ${edit.clauseId} cannot be read: ${String(error)}`,
        };
      }
      if (added.clauses.length !== 1 || added.clauses[0].id !== edit.clauseId) {
        return { ok: false, reason: `generated clause definition for ${edit.clauseId} must define exactly that clause` };
      }
      if (added.nonClauseContent.trim()) {
        return { ok: false, reason: `generated clause definition for ${edit.clauseId} must contain only that clause` };
      }
      if (!added.blocks[0]?.body.trim()) {
        return { ok: false, reason: `generated clause definition for ${edit.clauseId} has an empty body` };
      }
    } else {
      if (!existing.has(edit.clauseId)) return { ok: false, reason: `generated edit removes ${edit.clauseId}, which is not in the active spec` };
      if (!ranges.has(edit.clauseId)) return { ok: false, reason: `generated edit for ${edit.clauseId} cannot be located in the active spec` };
    }
  }

  // Apply from the end so earlier line indexes stay valid. Additions go last.
  const removalsAndReplacements = edits
    .filter(edit => edit.action !== 'add')
    .map(edit => ({ edit, range: ranges.get(edit.clauseId)! }))
    .sort((a, b) => b.range.heading - a.range.heading);
  for (const { edit, range } of removalsAndReplacements) {
    if (edit.action === 'remove') {
      lines.splice(range.heading, range.end - range.heading);
      continue;
    }
    const body = (edit.content ?? '').replace(/^\n+|\n+$/g, '');
    const replacement = body ? body.split('\n') : [];
    if (range.end < originalLineCount) replacement.push('');
    lines.splice(range.heading + 1, range.end - range.heading - 1, ...replacement);
  }

  let result = lines.join('\n');
  for (const edit of edits.filter(entry => entry.action === 'add')) {
    result = `${result.replace(/\n+$/, '')}\n\n${(edit.content ?? '').trim()}\n`;
  }
  result = result.replace(/\n*$/, '\n');

  let finalIds: string[];
  try {
    finalIds = parseSpecDocument(result).clauses.map(clause => clause.id);
  } catch (error) {
    return {
      ok: false,
      reason: `the generated edits would make the spec malformed: ${error instanceof ProjectSpecFormatError ? error.message : String(error)}`,
    };
  }
  const expected = new Set(clauseIds(content));
  for (const edit of edits) {
    if (edit.action === 'add') expected.add(edit.clauseId);
    else if (edit.action === 'remove') expected.delete(edit.clauseId);
  }
  if (finalIds.length !== expected.size || finalIds.some(id => !expected.has(id))) {
    return { ok: false, reason: 'the generated edits did not produce the expected clause set' };
  }
  return { ok: true, content: result };
}
