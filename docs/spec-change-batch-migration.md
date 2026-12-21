# Spec-change batch migration inventory

Status: inventory input for workstream `vuldin-1218` (Migrate spec change tasks
to the single-batch model). This document inventories the open spec-change
requests as of active revision `spec-rev-b78fc94b30b6ebd05a52030e41f35ac6`
(sequence 19). It does not close, supersede or migrate anything.

## Classification

- **valid-for-batch** — a project-spec request whose clauses are project-owned;
  its change can become a change item in the project's single open batch.
- **baseline-decision** — the request includes one or more baseline-derived
  clauses; those cannot be changed by a project-spec revision and need the
  baseline path, a withdrawal, or reshaping.
- **closable** — the request has no open waiting tasks, or its trigger work was
  already resolved or superseded; it can be closed without migrating it.

Baseline-derived clause ids in this collection are: `ADMISSION-1`,
`AUTHORITY-1`, `CHANGE-1`, `CHANGE-2`, `CONFLICT-1`, `DELEGATION-1`, `DONE-1`,
`HUMAN-1`, `HUMAN-2`, `IMPLEMENTATION-1`, `PURPOSE-1`, `SAFETY-1`, `SCOPE-1`,
`SCOPE-2`.

## Inventory

| Request | Target | Clauses (base) | Recorded revision | Open waiting tasks | Proposed class |
| --- | --- | --- | --- | --- | --- |
| `vuldin-792` | unset | CHANGE-1, SCOPE-1, SCOPE-2, YAPA-SCOPE-2 (CHANGE-1, SCOPE-1, SCOPE-2) | `spec-rev-06e4…` | vuldin-793 | baseline-decision — background-recheck request; retire with its trigger task or reshape through the baseline path |
| `vuldin-794` | unset | SCOPE-1, SCOPE-2, YAPA-QUALITY-2, YAPA-SCOPE-2 (SCOPE-1, SCOPE-2) | `spec-rev-06e4…` | none | closable — no waiting tasks; includes baseline clauses |
| `vuldin-805` | unset | ADMISSION-1, SCOPE-2, YAPA-FLOW-1, YAPA-SCOPE-1, YAPA-SCOPE-2 (ADMISSION-1, SCOPE-2) | `spec-rev-06e4…` | vuldin-806 | baseline-decision — baseline clauses present |
| `vuldin-840` | unset | ADMISSION-1, CHANGE-1, SCOPE-2, YAPA-AUTHORITY-1, YAPA-SPECS-1 (ADMISSION-1, CHANGE-1, SCOPE-2) | `spec-rev-c8f193…` | vuldin-841 | baseline-decision — baseline clauses present |
| `vuldin-863` | unset | SCOPE-2, YAPA-DATA-1, YAPA-SCOPE-1, YAPA-SCOPE-2 (SCOPE-2) | `spec-rev-dfef82…` | none | closable — no waiting tasks; baseline clause present |
| `vuldin-869` | unset | YAPA-AUTHORITY-1, YAPA-FLOW-1, YAPA-SCOPE-1, YAPA-SPECS-1 | `spec-rev-c26c90…` | vuldin-870 | valid-for-batch — project-owned clauses; target must be resolved to project-yapa |
| `vuldin-901` | unset | CONFLICT-1, SCOPE-2, YAPA-AUTHORITY-1, YAPA-DATA-1 (CONFLICT-1, SCOPE-2) | `spec-rev-d05cce…` | vuldin-902 | baseline-decision — baseline clauses present |
| `vuldin-946` | unset | SCOPE-2, YAPA-FLOW-1, YAPA-QUALITY-2, YAPA-SCOPE-1 (SCOPE-2) | `spec-rev-d05cce…` | vuldin-947 | baseline-decision — baseline clause present |
| `vuldin-953` | unset | ADMISSION-1, YAPA-FLOW-1, YAPA-QUALITY-1, YAPA-SCOPE-2 (ADMISSION-1) | `spec-rev-0d8f18…` | vuldin-954 | baseline-decision — baseline clause present |
| `vuldin-957` | unset | AUTHORITY-1, CHANGE-1, YAPA-AUTHORITY-1, YAPA-SPECS-1 (AUTHORITY-1, CHANGE-1) | `spec-rev-0d8f18…` | vuldin-958 | baseline-decision — baseline clauses present |
| `vuldin-989` | unset | ADMISSION-1, SCOPE-2, YAPA-FLOW-1 (ADMISSION-1, SCOPE-2) | `spec-rev-7c3638…` | vuldin-990 | baseline-decision — baseline clauses present |
| `vuldin-992` | unset | ADMISSION-1, DONE-1, SCOPE-2, YAPA-SPECS-1 (ADMISSION-1, DONE-1, SCOPE-2) | `spec-rev-7c3638…` | vuldin-993 | baseline-decision — baseline clauses present |
| `vuldin-1005` | unset | SCOPE-2, YAPA-QUALITY-1, YAPA-SPECS-2 (SCOPE-2) | `spec-rev-5bde…` | vuldin-1006 | baseline-decision — baseline clause present |
| `vuldin-1014` | unset | IMPLEMENTATION-1, YAPA-QUALITY-2, YAPA-SPECS-1 (IMPLEMENTATION-1) | `spec-rev-5bde…` | vuldin-1015 | baseline-decision — baseline clause present |
| `vuldin-1124` | project-yapa | YAPA-FLOW-1, YAPA-SCOPE-1 | `spec-rev-99f873…` | vuldin-1125 | valid-for-batch |
| `vuldin-1154` | project-yapa | YAPA-AUTHORITY-1, YAPA-LIFECYCLE-1, YAPA-OVERHEAD-1, YAPA-QUALITY-1, YAPA-SCOPE-1, YAPA-SPECS-1, YAPA-WORKTREE-1 | `spec-rev-99f873…` | vuldin-1155 | valid-for-batch |
| `vuldin-1160` | project-yapa | YAPA-SCOPE-1 | `spec-rev-33cefd…` | vuldin-1161 | valid-for-batch |
| `vuldin-1175` | project-yapa | YAPA-FLOW-1 | `spec-rev-2f63…` | vuldin-1176, vuldin-1183 | valid-for-batch |
| `vuldin-1191` | project-yapa | YAPA-SPECS-2 | `spec-rev-2f63…` | vuldin-1192 | valid-for-batch |
| `vuldin-1200` | project-yapa | YAPA-SPECS-2 | `spec-rev-358d…` | none | closable — no waiting tasks; its trigger was superseded |
| `vuldin-1208` | project-yapa | YAPA-SPECS-1, YAPA-SPECS-2 | `spec-rev-b78f…` | vuldin-1209 | valid-for-batch |
| `vuldin-1210` | project-yapa | YAPA-SPECS-1 | `spec-rev-b78f…` | vuldin-1211, vuldin-1216 | valid-for-batch |
| `vuldin-1212` | project-yapa | YAPA-SCOPE-1, YAPA-SPECS-1 | `spec-rev-b78f…` | vuldin-1213, vuldin-1218, vuldin-1219, vuldin-1220, vuldin-1221, vuldin-1222 | valid-for-batch — current single-batch design spec change; resolve it through its proposal first, then exclude it from batch items |

Counts: 23 open requests — 9 valid-for-batch, 11 baseline-decision, 3 closable.

## Notes

- The 11 baseline-decision requests cannot be folded directly into a
  project-spec batch: `CHANGE-1` and `SCOPE-2` and the other baseline-derived
  clauses are changed only through the baseline path or an explicit override.
- `vuldin-792` overlaps the background-recheck proposal; its trigger task
  `vuldin-793` is also proposed. Recommend retiring both as written rather than
  migrating them.
- `vuldin-794`, `vuldin-863` and `vuldin-1200` have no open waiting tasks.
- `vuldin-1212` is the current design spec change; its waiting set includes the
  workstream parent and required children. It should resolve before migration,
  not become a batch item.
- Older requests with an unset target and only project clauses (`vuldin-869`)
  need the target resolved to `project:project-yapa` when folded.

## Draft migration plan

This is a non-normative draft plan for workstream `vuldin-1218`. It changes no
product behavior, closes no tickets and implements nothing. Actual migration is
out of scope for this workstream and waits for:

1. approval and publication of the single-batch spec change (`spec-proposal-3355297c31d9`
   for request `vuldin-1212`), and
2. implementation of the single-batch model in YAPA (one open batch per
   project target, change items, one drafting owner and versioned review-brief
   writes, freeze-at-proposal, one publication re-check).

### Preconditions and dry run

- Confirm the active project spec contains the single-batch model and that
  the batch implementation is present.
- Re-run the inventory immediately before the migration; the 23-request
  snapshot above is a planning input, not a frozen list.
- Find or create the one open batch task for target `project:project-yapa`.
  If more than one open batch for the target exists, stop and report instead
  of choosing one.
- Build a dry-run report mapping every open request to one disposition:
  fold into the batch as a change item, close as obsolete/closable, or route
  to the baseline-decision path. The report lists each waiting task and its
  planned new gate/dependency. The owner reviews this report before any
  task state changes.

### Dispositions

- **Valid-for-batch requests** — after `vuldin-1212` resolves itself, the
  remaining items are `vuldin-869`, `vuldin-1124`, `vuldin-1154`,
  `vuldin-1160`, `vuldin-1175`, `vuldin-1191`, `vuldin-1208` and
  `vuldin-1210`. For each, add a change item to the open batch with:
  source request id, source waiting-task ids, target clauses, the request's
  goal/details (its proposed-change text or task notes), and its original
  recorded revision for history. Resolve an unset target to
  `project:project-yapa` only when every clause is project-owned
  (`vuldin-869`). Then re-point each waiting task's `spec_gate.target` and
  dependency from the old request to the batch, preserving the waiting task's
  own status and definition of ready. Close the old request as `superseded`
  (or `duplicate` when it is a duplicate contribution), naming the batch as
  successor; never delete it.
- **Closable requests** — `vuldin-794`, `vuldin-863` and `vuldin-1200` have no
  open waiting tasks. Verify that again at migration time; close as cancelled
  with the reason "no open waiting tasks after the single-batch design" and
  keep the task for history. If an open waiting task exists by then,
  reclassify instead of closing.
- **Baseline-decision requests** — `vuldin-792`, `vuldin-805`, `vuldin-840`,
  `vuldin-901`, `vuldin-946`, `vuldin-953`, `vuldin-957`, `vuldin-989`,
  `vuldin-992`, `vuldin-1005` and `vuldin-1014` contain baseline-derived
  clauses. Do not fold them into the project batch. Each is either withdrawn
  with a recorded reason, left for the baseline-decision path, or reshaped so
  its waiting tasks target the right spec. `vuldin-792` and its trigger
  `vuldin-793` are recommended for retirement as written (the per-request
  background-recheck design is superseded); preserve their waiting-task
  dispositions before closing.
- **Obsolete tickets** — start with `vuldin-1214` (the earlier conform pass),
  which is superseded by this workstream. Close obsolete tickets with a
  reason and successor after the single-batch spec change is approved, never
  delete them.
- **Current design change** — `vuldin-1212` is not a batch item; it resolves
  the design spec change and unblocks the workstream. The workstream children
  (`vuldin-1216`, `vuldin-1218`-`vuldin-1223`, `vuldin-1226`) are not
  migration inputs.

### Ordering

1. Approve and publish the single-batch spec change (`vuldin-1212`).
2. Implement and ship the single-batch batch model in YAPA.
3. Refresh the inventory and run the dry-run report.
4. Review the dry-run report with the owner; close clearly obsolete tickets
   and fold valid-for-batch requests only in the reviewed scope.
5. Apply the migration once, then verify.

### Idempotency and rollback

- The migration is one-time and idempotent. Its key is the tuple of target,
  source request id, source waiting task id, normalized clause set and change
  item id. A rerun reuses an existing batch, skips contributions that already
  exist, and does not create a second batch for the target.
- A rerun also repairs already-migrated items from their closed source request
  task. Each item's goal and generation detail come from the structured
  proposed-change text (its `Change goal:` and `Details:` parts, never the
  whole formatted brief) and fall back to the task notes (`Raised while
  checking:` and `Spec check:`). This restores items migrated from older
  requests that had no proposed-change text; it never rewrites an item that
  already matches its source, and an unedited generated brief is regenerated
  from the repaired live items.
- A failure before the first closure or supersession stops the run; no ticket
  is closed until its waiting tasks have been re-pointed and the batch exists.
- No task or request is deleted. Supersession, duplicate and cancellation
  records preserve history, so a failure after partial migration can be
  inspected and corrected without losing references. Reopening or reversing
  an individual closure is a manual follow-up, not part of the migration.
- After migration, new needs add change items to the existing open batch;
  they do not create another spec-change task. While a proposal is pending,
  the batch is frozen: new needs go to the next batch (or invalidate and
  regenerate the proposal), so an approval covers only the diff shown.

### Verification

- The open request inventory after migration shows no uncleared
  valid-for-batch or closable requests; only baseline-decision requests (if
  intentionally retained), the one open batch, and completed/superseded
  history remain.
- Every waiting task that was attached to a folded request now points at the
  batch, with its original status/definition-of-ready intact.
- Every closed ticket has a reason and, where replaced, a successor link.
- Re-running the migration tool after the one-time fold and any repair changes
  nothing and reports the same state (`repair=0`).

## Post-approval closure pass

After the single-batch spec change was approved as revision
`spec-rev-f6fca03a38621d7e7c224da6960cbe6e` (sequence 20), request
`vuldin-1212` completed. The obsolete tickets identified above were closed
with recorded reasons and successors:

- `vuldin-1214` — superseded by workstream `vuldin-1218`.
- `vuldin-1213` — superseded by workstream `vuldin-1218`.
- `vuldin-1216` — superseded by the delivered design change `vuldin-1212`.
- `vuldin-792` and `vuldin-793` — cancelled; the per-request automatic
  background recheck is superseded by the single-batch model.
- `vuldin-794`, `vuldin-863` and `vuldin-1200` — cancelled; no open waiting
  tasks remained and they cannot be part of a project-spec batch.

The refreshed open-request inventory now has 18 requests: 8 valid-for-batch
(`vuldin-869`, `vuldin-1124`, `vuldin-1154`, `vuldin-1160`, `vuldin-1175`,
`vuldin-1191`, `vuldin-1208`, `vuldin-1210`) and 10 baseline-decision
(`vuldin-805`, `vuldin-840`, `vuldin-901`, `vuldin-946`, `vuldin-953`,
`vuldin-957`, `vuldin-989`, `vuldin-992`, `vuldin-1005`, `vuldin-1014`).
No migration has been applied and no other request was closed.

## Implementation status

The single-batch implementation is merged (workstream `vuldin-1231`,
tasks `vuldin-1232`-`vuldin-1239`): one open batch per project target with
deduplicated change items, one drafting owner (batch claim/lease), versioned
review-brief writes with stale-write refusal, freeze-at-proposal and one
waiting-task re-check after publication, agent/CLI/MCP request creation
(`yapa_spec_request` / `yapa spec request`), and the DSH batch pop-up with
View Diff and approval. The legacy per-request task path remains supported
for baseline requests and for existing project requests until the migration
is applied. A later workstream (`vuldin-1336`) added the separate
baseline-target batch, available only in project-yapa and approved by a person
through the baseline approval record; the project-target migration described
here is unchanged.

The migration tool is `yapa spec migrate-batches [--collection C] [--apply]`
(dry run by default; idempotent; nothing deleted). Its dry-run report for the
live `project-yapa` collection is in
[spec-change-batch-migration-dry-run.md](spec-change-batch-migration-dry-run.md):
of the 18 open legacy requests, 7 fold into the new single open batch, 1
(`vuldin-1191`, after `vuldin-1192` was closed as a duplicate during setup)
is closable, and 10 are baseline-decision requests left for the baseline
path. Applying the migration is the final rollout step (`vuldin-1240`) and
waits for the owner to review the dry-run report; nothing was applied by the
tooling work.
