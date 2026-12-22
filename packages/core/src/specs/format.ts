import { createHash } from 'node:crypto';

/** Who may change a project-spec clause, by the clause's own metadata. */
export const SPEC_AUTHORITIES = ['human-only', 'agent-delegated', 'editorial', 'generated'] as const;
export type SpecAuthority = (typeof SPEC_AUTHORITIES)[number];

export interface SpecClause {
  /** Stable identifier cited by task spec checks. */
  id: string;
  title: string;
  authority: SpecAuthority;
  /** Baseline clause id this project clause overrides, from an `{overrides=ID}` marker. */
  overrides?: string;
}

/** A spec revision is malformed: bad clause heading, duplicate id or authority. */
export class ProjectSpecFormatError extends Error {
  readonly code = 'project_spec_format';
  constructor(message: string) {
    super(message);
    this.name = 'ProjectSpecFormatError';
  }
}

const CLAUSE_HEADING = /^#{2,6}\s+([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+)\s+[—–-]\s+(.+?)\s*\{authority=([a-z][a-z-]*)\}(?:\s+\{overrides=([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+)\})?\s*$/;
const CLAUSE_LIKE_HEADING = /^#{2,6}\s+[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+\s+[—–-]/;

/** The clause id on a valid clause heading line, if this line is one. */
export function specClauseHeadingId(line: string): string | undefined {
  return line.match(CLAUSE_HEADING)?.[1];
}

export interface SpecClauseBlock extends SpecClause {
  /** The text under the heading, up to the next heading or end of document. */
  body: string;
}

export interface SpecDocument {
  clauses: SpecClause[];
  blocks: SpecClauseBlock[];
  /** Everything outside clause headings and bodies (preamble, section headings, prose). */
  nonClauseContent: string;
}

/**
 * Read normative clauses from a project spec. A clause is a Markdown heading
 * carrying a stable id and an authority marker, for example:
 *
 *   ### SCOPE-2 — Spec silence is not permission {authority=human-only}
 *
 * Ordinary section headings are ignored. A heading that looks like a clause
 * (an uppercase id with a dash followed by a title) must carry a valid
 * authority marker; a malformed clause is an error, never silently skipped.
 */
export function parseSpecDocument(content: string): SpecDocument {
  const blocks: SpecClauseBlock[] = [];
  const nonClause: string[] = [];
  const seen = new Set<string>();
  let fenced = false;
  let current: { clause: SpecClause; lines: string[] } | undefined;

  const flush = () => {
    if (!current) return;
    blocks.push({ ...current.clause, body: current.lines.join('\n').trim() });
    current = undefined;
  };

  for (const [index, line] of content.split(/\r?\n/).entries()) {
    const fence = /^\s*(```|~~~)/.test(line);
    if (fence) fenced = !fenced;
    const heading = !fenced && /^#{2,6}\s+/.test(line);
    if (heading) {
      flush();
      const match = line.match(CLAUSE_HEADING);
      if (!match) {
        if (CLAUSE_LIKE_HEADING.test(line)) {
          throw new ProjectSpecFormatError(
            `line ${index + 1}: clause heading must end with {authority=<${SPEC_AUTHORITIES.join('|')}>}`,
          );
        }
        nonClause.push(line);
        continue;
      }
      const [, id, rawTitle, rawAuthority, rawOverrides] = match;
      if (!(SPEC_AUTHORITIES as readonly string[]).includes(rawAuthority)) {
        throw new ProjectSpecFormatError(
          `line ${index + 1}: unknown authority "${rawAuthority}" on clause ${id}; use ${SPEC_AUTHORITIES.join(', ')}`,
        );
      }
      if (seen.has(id)) throw new ProjectSpecFormatError(`line ${index + 1}: duplicate clause id ${id}`);
      seen.add(id);
      current = {
        clause: {
          id,
          title: rawTitle.trim(),
          authority: rawAuthority as SpecAuthority,
          ...(rawOverrides ? { overrides: rawOverrides } : {}),
        },
        lines: [],
      };
      continue;
    }
    if (current) {
      current.lines.push(line);
      continue;
    }
    if (fence) {
      nonClause.push(line);
      continue;
    }
    // A fence delimiter while a clause is open belongs to the clause body.
    if (fenced === false && /^\s*(```|~~~)/.test(line)) {
      nonClause.push(line);
      continue;
    }
    nonClause.push(line);
  }
  flush();
  return {
    clauses: blocks.map(({ id, title, authority, overrides }) => ({
      id, title, authority, ...(overrides ? { overrides } : {}),
    })),
    blocks,
    nonClauseContent: nonClause.join('\n').trim(),
  };
}

/**
 * The clause list used by the store. `parseSpecDocument` is the fuller parser
 * when change analysis needs clause bodies and non-clause content.
 */
export function parseSpecClauses(content: string): SpecClause[] {
  return parseSpecDocument(content).clauses;
}

export function hashProjectSpecContent(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}
