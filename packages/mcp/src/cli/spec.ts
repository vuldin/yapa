/**
 * `yapa spec`: read the active project spec revision and its clause metadata.
 * The built-in baseline and project copies are read-only here; publishing a
 * revision remains an explicit approval/request operation.
 */
import {
  applySpecChangeBatchMigration,
  createSpecChangeRequest,
  describeProjectRule,
  detectCollection,
  getActiveProjectSpec,
  projectSpecReadView,
  readSpecClauseEdits,
  sessionFolder,
  specChangeTargetPlainText,
  withdrawSpecChangeItem,
} from '@yapa/core';
import { EXIT } from '../coord.js';

export const SPEC_USAGE =
  'Usage: yapa spec show [--collection C] [--text]\n' +
  '       yapa spec request --clauses A,B --title "goal" --reason "..." --clause-edits JSON [--collection C] [--proposed-change "..."] [--waiting id1,id2] [--source S] [--text]\n' +
  '       yapa spec withdraw --batch ID --item item-1 --reason "..." [--text]\n' +
  '       yapa spec migrate-batches [--collection C] [--apply] [--text]\n' +
  'show: read the active project spec revision for a collection (default: the folder\'s collection):\n' +
  'revision identity and provenance, clause ids/titles/authorities/bodies, and the full spec content.\n' +
  'request: append a change item to the collection\'s single open spec-change batch task (creating it if none is open).\n' +
  'Baseline-only clauses create or join the separate baseline batch only when the collection is project-yapa;\n' +
  'other collections are refused and keep the human-decision path. A person approves every batch revision.\n' +
  'withdraw: mark one live change item withdrawn with a reason; history is preserved and it leaves the active brief/scope.\n' +
  'Clauses may include proposed new clause ids a revision would add (they must carry the project prefix, e.g. YAPA-NEW-1).\n' +
  '--clause-edits takes a JSON array of {clause_id, action: replace|add|remove, content?}; each target clause needs exactly one exact generated edit, which View Diff applies with no agent run.\n' +
  'migrate-batches: plan (dry run) or apply the one-time migration of open legacy spec-change requests into the single\n' +
  'open batch for the collection\'s own spec; baseline requests are left for the baseline path; nothing is deleted; idempotent.\n' +
  'Prints one JSON object (--text: a readable summary). Approval stays with a person.\n';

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
  if (sub === 'migrate-batches') {
    try {
      const collection = flag(args, '--collection')
        ?? (await detectCollection(sessionFolder())).collection;
      const report = await applySpecChangeBatchMigration(collection, { apply: args.includes('--apply') });
      const lines = [
        `Spec-change batch migration for ${collection} (${report.dryRun ? 'dry run' : 'applied'})`,
        `Target: ${report.target}`,
        `Open batch: ${report.batchId ?? '(none yet)'}${report.createdBatch ? ' (created)' : ''}`,
        `Counts: fold=${report.counts.fold}, closable=${report.counts.closable}, baseline-decision=${report.counts.baselineDecision}, already-folded=${report.counts.alreadyFolded}, leave=${report.counts.leave}, repair=${report.counts.repair}`,
        ...report.actions,
        ...(report.dryRun ? ['Dry run only: nothing was changed. Re-run with --apply to apply the migration.'] : [`Changed: ${report.changed ? 'yes' : 'no'}`]),
      ];
      return { exit: EXIT.ok, json: { ok: true, ...report }, text: lines.join('\n') };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return { exit: EXIT.error, json: { ok: false, error: message }, text: `yapa spec migrate-batches: ${message}` };
    }
  }
  if (sub === 'request') {
    try {
      const collection = flag(args, '--collection')
        ?? (await detectCollection(sessionFolder())).collection;
      const clauses = (flag(args, '--clauses') ?? '').split(',').map(value => value.trim()).filter(Boolean);
      const title = flag(args, '--title') ?? flag(args, '--goal') ?? 'Spec change request';
      const reason = flag(args, '--reason');
      if (!clauses.length) {
        return { exit: EXIT.usage, json: { ok: false, error: 'usage' }, text: SPEC_USAGE };
      }
      if (!reason?.trim()) {
        return { exit: EXIT.usage, json: { ok: false, error: 'reason required' }, text: SPEC_USAGE };
      }
      const proposedChange = flag(args, '--proposed-change');
      const clauseEditsFlag = flag(args, '--clause-edits');
      if (clauseEditsFlag === undefined) {
        return { exit: EXIT.usage, json: { ok: false, error: 'clause edits required' }, text: SPEC_USAGE };
      }
      let raw: unknown;
      try {
        raw = JSON.parse(clauseEditsFlag);
      } catch {
        return { exit: EXIT.usage, json: { ok: false, error: 'clause edits must be valid JSON' }, text: SPEC_USAGE };
      }
      const edits = readSpecClauseEdits(raw);
      if (!edits.ok) {
        return { exit: EXIT.usage, json: { ok: false, error: edits.reason }, text: SPEC_USAGE };
      }
      if (!edits.edits.length) {
        return { exit: EXIT.usage, json: { ok: false, error: 'clause edits must provide one edit per target clause' }, text: SPEC_USAGE };
      }
      const generatedEdits = edits.edits;
      const waitingTaskIds = (flag(args, '--waiting') ?? '').split(',').map(value => value.trim()).filter(Boolean);
      const source = flag(args, '--source');
      const created = await createSpecChangeRequest({
        project: collection,
        clauses,
        title,
        reason,
        generatedEdits,
        ...(proposedChange ? { proposedChange } : {}),
        ...(waitingTaskIds.length ? { waitingTaskIds } : {}),
        ...(source ? { source } : {}),
      });
      return {
        exit: EXIT.ok,
        json: {
          ok: true,
          collection,
          batch: {
            id: created.batchId,
            target: created.target,
            targetText: specChangeTargetPlainText(collection, created.target),
            clauses: created.clauses,
          },
        },
        text: `Added a change item for clause(s) ${created.clauses.join(', ')} to spec-change batch ${created.batchId} `
          + `(target: ${specChangeTargetPlainText(collection, created.target)}). A person approves the batch revision.`,
      };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return { exit: EXIT.error, json: { ok: false, error: message }, text: `yapa spec request: ${message}` };
    }
  }
  if (sub === 'withdraw') {
    try {
      const batch = flag(args, '--batch');
      const item = flag(args, '--item');
      const reason = flag(args, '--reason');
      if (!batch?.trim() || !item?.trim() || !reason?.trim()) {
        return { exit: EXIT.usage, json: { ok: false, error: 'batch, item and reason required' }, text: SPEC_USAGE };
      }
      const result = await withdrawSpecChangeItem(batch.trim(), item.trim(), reason.trim());
      return {
        exit: EXIT.ok,
        json: {
          ok: true,
          batch: batch.trim(),
          item: item.trim(),
          changed: result.changed,
        },
        text: result.changed
          ? `Withdrew change item ${item.trim()} from spec-change batch ${batch.trim()}: ${reason.trim()}.`
          : `Change item ${item.trim()} was already withdrawn from spec-change batch ${batch.trim()}.`,
      };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return { exit: EXIT.error, json: { ok: false, error: message }, text: `yapa spec withdraw: ${message}` };
    }
  }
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
