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
