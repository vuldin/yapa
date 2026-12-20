# Single-batch spec-change migration dry-run report

Status: dry-run output for owner review before applying (workstream `vuldin-1231`,
task `vuldin-1237`). Nothing was changed. The migration is the one-time,
idempotent migration planned in
[spec-change-batch-migration.md](spec-change-batch-migration.md).

Generated from the live `project-yapa` local store with:

```
yapa spec migrate-batches --collection project-yapa --text
```

```
Spec-change batch migration for project-yapa (dry run)
Target: project:project-yapa
Open batch: (none yet)
Counts: fold=7, closable=1, baseline-decision=10, already-folded=0, leave=0
A new spec-change batch task will be created for this project target.
vuldin-1005 [baseline-decision] Revise project spec: SCOPE-2, YAPA-QUALITY-1, YAPA-SPECS-2 — clauses SCOPE-2, YAPA-QUALITY-1, YAPA-SPECS-2; waiting tasks vuldin-1006: baseline change (baseline-derived clause(s) SCOPE-2) cannot be folded into a project batch; route to the baseline path, withdraw, or reshape
vuldin-1014 [baseline-decision] Revise project spec: IMPLEMENTATION-1, YAPA-QUALITY-2, YAPA-SPECS-1 — clauses IMPLEMENTATION-1, YAPA-QUALITY-2, YAPA-SPECS-1; waiting tasks vuldin-1015: baseline change (baseline-derived clause(s) IMPLEMENTATION-1) cannot be folded into a project batch; route to the baseline path, withdraw, or reshape
vuldin-1124 [fold] Revise project-yapa's spec: YAPA-FLOW-1, YAPA-SCOPE-1 — clauses YAPA-FLOW-1, YAPA-SCOPE-1; waiting tasks vuldin-1125; close superseded: fold into the one open batch for project-yapa's own spec (YAPA product contract) as a change item
vuldin-1154 [fold] Revise project-yapa's spec: YAPA-AUTHORITY-1, YAPA-LIFECYCLE-1, YAPA-OVERHEAD-1, YAPA-QUALITY-1, YAPA-SCOPE-1, YAPA-SPECS-1, YAPA-WORKTREE-1 — clauses YAPA-AUTHORITY-1, YAPA-LIFECYCLE-1, YAPA-OVERHEAD-1, YAPA-QUALITY-1, YAPA-SCOPE-1, YAPA-SPECS-1, YAPA-WORKTREE-1; waiting tasks vuldin-1155; close superseded: fold into the one open batch for project-yapa's own spec (YAPA product contract) as a change item
vuldin-1160 [fold] Revise project-yapa's spec: YAPA-SCOPE-1 — clauses YAPA-SCOPE-1; waiting tasks vuldin-1161; close superseded: fold into the one open batch for project-yapa's own spec (YAPA product contract) as a change item
vuldin-1175 [fold] Revise project-yapa's spec: YAPA-FLOW-1 — clauses YAPA-FLOW-1; waiting tasks vuldin-1176, vuldin-1183; close superseded: fold into the one open batch for project-yapa's own spec (YAPA product contract) as a change item
vuldin-1191 [closable] Revise project-yapa's spec: YAPA-SPECS-2 — clauses YAPA-SPECS-2; close cancelled: no open waiting tasks after the single-batch design
vuldin-1208 [fold] Revise project-yapa's spec: YAPA-SPECS-1, YAPA-SPECS-2 — clauses YAPA-SPECS-1, YAPA-SPECS-2; waiting tasks vuldin-1209; close superseded: fold into the one open batch for project-yapa's own spec (YAPA product contract) as a change item
vuldin-1210 [fold] Revise project-yapa's spec: YAPA-SPECS-1 — clauses YAPA-SPECS-1; waiting tasks vuldin-1211; close superseded: fold into the one open batch for project-yapa's own spec (YAPA product contract) as a change item
vuldin-805 [baseline-decision] Revise project spec: ADMISSION-1, SCOPE-2, YAPA-FLOW-1, YAPA-SCOPE-1, YAPA-SCOPE-2 — clauses ADMISSION-1, SCOPE-2, YAPA-FLOW-1, YAPA-SCOPE-1, YAPA-SCOPE-2; waiting tasks vuldin-806: baseline change (baseline-derived clause(s) ADMISSION-1, SCOPE-2) cannot be folded into a project batch; route to the baseline path, withdraw, or reshape
vuldin-840 [baseline-decision] Revise project spec: ADMISSION-1, CHANGE-1, SCOPE-2, YAPA-AUTHORITY-1, YAPA-SPECS-1 — clauses ADMISSION-1, CHANGE-1, SCOPE-2, YAPA-AUTHORITY-1, YAPA-SPECS-1; waiting tasks vuldin-841: baseline change (baseline-derived clause(s) ADMISSION-1, CHANGE-1, SCOPE-2) cannot be folded into a project batch; route to the baseline path, withdraw, or reshape
vuldin-869 [fold] Revise project spec: YAPA-AUTHORITY-1, YAPA-FLOW-1, YAPA-SCOPE-1, YAPA-SPECS-1 — clauses YAPA-AUTHORITY-1, YAPA-FLOW-1, YAPA-SCOPE-1, YAPA-SPECS-1; waiting tasks vuldin-870; close superseded: fold into the one open batch for project-yapa's own spec (YAPA product contract) as a change item
vuldin-901 [baseline-decision] Revise project spec: CONFLICT-1, SCOPE-2, YAPA-AUTHORITY-1, YAPA-DATA-1 — clauses CONFLICT-1, SCOPE-2, YAPA-AUTHORITY-1, YAPA-DATA-1; waiting tasks vuldin-902: baseline change (baseline-derived clause(s) CONFLICT-1, SCOPE-2) cannot be folded into a project batch; route to the baseline path, withdraw, or reshape
vuldin-946 [baseline-decision] Revise project spec: SCOPE-2, YAPA-FLOW-1, YAPA-QUALITY-2, YAPA-SCOPE-1 — clauses SCOPE-2, YAPA-FLOW-1, YAPA-QUALITY-2, YAPA-SCOPE-1; waiting tasks vuldin-947: baseline change (baseline-derived clause(s) SCOPE-2) cannot be folded into a project batch; route to the baseline path, withdraw, or reshape
vuldin-953 [baseline-decision] Revise project spec: ADMISSION-1, YAPA-FLOW-1, YAPA-QUALITY-1, YAPA-SCOPE-2 — clauses ADMISSION-1, YAPA-FLOW-1, YAPA-QUALITY-1, YAPA-SCOPE-2; waiting tasks vuldin-954: baseline change (baseline-derived clause(s) ADMISSION-1) cannot be folded into a project batch; route to the baseline path, withdraw, or reshape
vuldin-957 [baseline-decision] Revise project spec: AUTHORITY-1, CHANGE-1, YAPA-AUTHORITY-1, YAPA-SPECS-1 — clauses AUTHORITY-1, CHANGE-1, YAPA-AUTHORITY-1, YAPA-SPECS-1; waiting tasks vuldin-958: baseline change (baseline-derived clause(s) AUTHORITY-1, CHANGE-1) cannot be folded into a project batch; route to the baseline path, withdraw, or reshape
vuldin-989 [baseline-decision] Revise project spec: ADMISSION-1, SCOPE-2, YAPA-FLOW-1 — clauses ADMISSION-1, SCOPE-2, YAPA-FLOW-1; waiting tasks vuldin-990: baseline change (baseline-derived clause(s) ADMISSION-1, SCOPE-2) cannot be folded into a project batch; route to the baseline path, withdraw, or reshape
vuldin-992 [baseline-decision] Revise project spec: ADMISSION-1, DONE-1, SCOPE-2, YAPA-SPECS-1 — clauses ADMISSION-1, DONE-1, SCOPE-2, YAPA-SPECS-1; waiting tasks vuldin-993: baseline change (baseline-derived clause(s) ADMISSION-1, DONE-1, SCOPE-2) cannot be folded into a project batch; route to the baseline path, withdraw, or reshape
Dry run only: nothing was changed. Re-run with --apply to apply the migration.
```

Notes:

- The refreshed inventory has 18 open legacy spec-change requests: 7 fold into
  the new single open batch, 1 is closable (no open waiting tasks), and 10 are
  baseline-decision requests left for the baseline path.
- `vuldin-1191` became closable after `vuldin-1192` was closed as a duplicate
  during workstream setup (`vuldin-1232`); the other fold/closable split matches
  the post-approval closure pass in the migration plan.
- Applying (`--apply`) folds the 7 requests into one open batch task, re-points
  their waiting tasks' gate and dependency to the batch, closes those requests
  as superseded, and cancels the closable one. Baseline-decision requests are
  left unchanged. A second run changes nothing.
- Owner review of this report is required before applying (see `vuldin-1240`).
