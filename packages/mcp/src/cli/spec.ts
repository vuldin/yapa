/**
 * `yapa spec`: read the active project spec revision and its clause metadata.
 * The built-in baseline and project copies are read-only here; publishing a
 * revision remains an explicit approval/request operation.
 */
import {
  describeProjectRule,
  detectCollection,
  getActiveProjectSpec,
  projectSpecReadView,
  sessionFolder,
} from '@yapa/core';
import { EXIT } from '../coord.js';

export const SPEC_USAGE =
  'Usage: yapa spec show [--collection C] [--text]\n' +
  'Read the active project spec revision for a collection (default: the folder\'s collection):\n' +
  'revision identity and provenance, clause ids/titles/authorities/bodies, and the full spec content.\n' +
  'Prints one JSON object (--text: a readable summary).\n';

export interface SpecCliResult {
  exit: number;
  json: Record<string, unknown>;
  text: string;
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}

function formatSpecText(project: string, spec: NonNullable<Awaited<ReturnType<typeof getActiveProjectSpec>>>): string {
  const view = projectSpecReadView(project, spec);
  return [
    `Project spec for ${view.project}`,
    `Revision: ${view.revision} (sequence ${view.sequence})`,
    `Origin: ${view.origin} | Authority: ${view.authorityBasis}`,
    ...(view.parentRevisionId ? [`Parent: ${view.parentRevisionId}`] : []),
    ...(view.evidence ? [`Evidence: ${view.evidence}`] : []),
    ...(view.requestId ? [`Resolved request: ${view.requestId}`] : []),
    ...(view.approvalId ? [`Human approval: ${view.approvalId}`] : []),
    ...(view.delegationClauses?.length ? [`Delegated clauses: ${view.delegationClauses.join(', ')}`] : []),
    '',
    'Clauses:',
    ...view.clauses.flatMap(clause => [
      `- ${clause.id} ${clause.title} [${clause.authority}]${clause.overrides ? ` overrides ${clause.overrides}` : ''}`,
      ...(clause.body ? [`  ${clause.body.replace(/\n/g, '\n  ')}`] : []),
    ]),
    '',
    'Rules:',
    ...(view.rules.length
      ? view.rules.map(rule => `- ${describeProjectRule(rule)}`)
      : ['- (none)']),
    ...(view.rulesError ? [`Rules error: ${view.rulesError}`] : []),
    '',
    'Content:',
    view.content,
  ].join('\n');
}

export async function runSpec(sub: string | undefined, args: string[]): Promise<SpecCliResult> {
  if (sub !== 'show') {
    return { exit: EXIT.usage, json: { ok: false, error: 'usage' }, text: SPEC_USAGE };
  }
  try {
    const collection = flag(args, '--collection')
      ?? (await detectCollection(sessionFolder())).collection;
    const spec = await getActiveProjectSpec(collection);
    if (!spec) {
      return {
        exit: EXIT.ok,
        json: { ok: true, collection, spec: null },
        text: `No project spec is installed for ${collection}; task spec admission is inactive until one is provisioned.`,
      };
    }
    const view = projectSpecReadView(collection, spec);
    return {
      exit: EXIT.ok,
      json: { ok: true, collection, spec: view },
      text: formatSpecText(collection, spec),
    };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return {
      exit: EXIT.error,
      json: { ok: false, error: message },
      text: `yapa spec ${sub}: ${message}`,
    };
  }
}
