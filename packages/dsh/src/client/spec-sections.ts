/**
 * Clause sections parsed from project-spec Markdown, for task-card review.
 *
 * The core parser owns validation; this client-side reader only extracts the
 * headings and bodies needed to show the specific sections a request names or
 * a proposal changes, so a person can review them without an agent round-trip.
 */

export interface SpecSection {
  id: string;
  title: string;
  authority: string;
  body: string;
}

export type SpecSectionStatus = 'current' | 'changed' | 'added' | 'removed' | 'unchanged' | 'missing';

export interface SpecSectionView {
  id: string;
  title: string;
  authority?: string;
  before?: string;
  after?: string;
  status: SpecSectionStatus;
  /** Named by the request; marked in the full current-spec view. */
  targeted?: boolean;
}

const CLAUSE_HEADING = /^#{2,6}\s+([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+)\s+[—–-]\s+(.+?)\s*\{authority=([a-z][a-z-]*)\}(?:\s+\{overrides=([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+)\})?\s*$/;

/** Parse every clause in the spec content, keyed by clause id. */
export function parseSpecSections(content: string | undefined): Map<string, SpecSection> {
  const sections = new Map<string, SpecSection>();
  if (typeof content !== 'string') return sections;
  let fenced = false;
  let current: { section: SpecSection; lines: string[] } | undefined;
  const flush = () => {
    if (!current) return;
    current.section.body = current.lines.join('\n').trim();
    sections.set(current.section.id, current.section);
    current = undefined;
  };
  for (const line of content.split(/\r?\n/)) {
    const fence = /^\s*(```|~~~)/.test(line);
    if (fence) fenced = !fenced;
    const heading = !fenced && /^#{2,6}\s+/.test(line);
    if (heading) {
      flush();
      const match = line.match(CLAUSE_HEADING);
      if (!match) continue;
      current = {
        section: { id: match[1], title: match[2].trim(), authority: match[3], body: '' },
        lines: [],
      };
      continue;
    }
    if (current) current.lines.push(line);
  }
  flush();
  return sections;
}

/**
 * The sections a spec-change review must show: every clause the request names,
 * plus every clause a proposal adds, removes or changes (so a proposal changing
 * a clause outside a stale request list is still visible).
 */
export function specSectionViews(input: {
  requested: readonly string[];
  before?: string;
  after?: string;
  /** Return every clause in the document (for the full current-spec view). */
  includeAll?: boolean;
}): SpecSectionView[] {
  const before = parseSpecSections(input.before);
  const after = input.after !== undefined ? parseSpecSections(input.after) : undefined;
  const requested = new Set(input.requested);
  const ids: string[] = [];
  const add = (id: string): void => {
    if (id && !ids.includes(id)) ids.push(id);
  };
  if (input.includeAll) {
    for (const id of before.keys()) add(id);
    if (after) for (const id of after.keys()) add(id);
  }
  for (const id of input.requested) add(id);
  if (after) {
    for (const id of before.keys()) if (!after.has(id)) add(id);
    for (const id of after.keys()) if (!before.has(id)) add(id);
    for (const [id, next] of after) {
      const previous = before.get(id);
      if (previous && (
        previous.title !== next.title
        || previous.authority !== next.authority
        || previous.body !== next.body
      )) add(id);
    }
  }
  return ids.map(id => {
    const previous = before.get(id);
    const next = after?.get(id);
    const targeted = requested.has(id) ? true : undefined;
    if (!after) {
      if (!previous) return { id, title: id, status: 'missing', ...(targeted ? { targeted } : {}) };
      return {
        id, title: previous.title, authority: previous.authority, before: previous.body, status: 'current',
        ...(targeted ? { targeted } : {}),
      };
    }
    if (!previous && !next) return { id, title: id, status: 'missing', ...(targeted ? { targeted } : {}) };
    if (!previous && next) {
      return {
        id, title: next.title, authority: next.authority, after: next.body, status: 'added',
        ...(targeted ? { targeted } : {}),
      };
    }
    if (previous && !next) {
      return {
        id, title: previous.title, authority: previous.authority, before: previous.body, status: 'removed',
        ...(targeted ? { targeted } : {}),
      };
    }
    const changed = previous!.title !== next!.title
      || previous!.authority !== next!.authority
      || previous!.body !== next!.body;
    return {
      id,
      title: next!.title,
      authority: next!.authority,
      before: previous!.body,
      after: next!.body,
      status: changed ? 'changed' : 'unchanged',
      ...(targeted ? { targeted } : {}),
    };
  });
}
