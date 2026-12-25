---
name: ready-done
description: Check a task against YAPA's definition of ready and definition of done, including intake acceptance, verification evidence and the meaning of WIP caps. Use when accepting an intake task, starting ready work, or completing work through verifying.
---

# YAPA definition of ready and done

Check this when a task is accepted, when work starts, and when it is close to
being marked done.

## Definition of ready

A task is ready when it has:

- `value` — the problem or why the work is worth doing;
- `acceptance` — the check that proves it is complete;
- `size_hint` — small enough to deliver in about a day; split it otherwise;
- `non_goals` — recommended, and required when refusing scope is part of the
  specification.

The task's collection or project gives it an owner: a task belongs to the workspace whose work it is (`project-<name>`), not the session's workspace, so cross-project work is filed in its owning collection (ask when the owner is ambiguous). A task created or captured
starts `intake`. An unblocked intake task whose definition of ready is complete
is offered by `task_next`; claiming it accepts it into `ready` first. A direct
update or completion cannot skip acceptance (intake to in progress is refused).
Accept it explicitly with `task_update` to `ready` with the fields above, or
refuse it by closing as `cancelled` with a reason. If the scope needs a person's choice, record a
needed decision instead of guessing. Acceptance is separate from admission: a spec
check or gate never accepts intake work, and a gate, pause or new revision never
changes the acceptance of a task already accepted (it stays at its stage, gated
or paused).

When the collection has an active project spec, the task also needs a current
spec check that conforms to its active revision and no unresolved gate. YAPA
records the check at creation. If a ready task's check is missing, stale or
non-conforming, claiming it runs a fresh check (unless the task is already
waiting on an open spec-change batch: it is not reassessed and receives no new
change item); the claim proceeds only when the check conforms and the
definition of ready is complete, and otherwise the task stays at its stage with its gate. `task_next` surfaces ready or intake tasks that need a check;
a current conforming check is not re-run. `task_list`
shows the check, gate and any spec-change request. A `spec-check` or
`spec-clarity` gate on a ready task is retried by claiming it; on an intake
task, accepting it (`status: ready`) re-runs a missing or stale check, and
refining the task's content in that call re-runs an unclear one. A
`human-decision` gate waits on its named decision; a spec-change gate waits on
its spec-change batch (or legacy spec-change request; add a proactive need with
`spec_request`, which requires `clause_edits` for every target clause). Do not bypass a gate by accepting or starting its task. Do
not mark a spec-change batch or request done to clear it; a human-approved revision
must be approved and published by a person, which agent tools cannot submit.

## Definition of done

Work is done when its acceptance check passes, the relevant tests pass, review
has happened, and the repository's documentation/release rules are met. Before
completing a code change, do every required step you can do; only steps a
person alone can take may remain, named for that person. That includes applying
the merged change locally (for example refreshing or rebuilding the installed
copy). Do not hand an agent-doable step to the user or file it as a later task.
Record the acceptance check as **evidence** — a commit/PR, test output, review
note, or another concrete check. Move the same task through `verifying`, then
complete it:

1. `task_update` with `status: "verifying"` (this claims the task and counts it
   as WIP).
2. `task_complete` with the acceptance check in `evidence`.

The task itself carries verification; create a separate review task only when
a different owner must do the verification. Verification is strict by default:
completion without the verifying lane or acceptance evidence is refused;
`YAPA_TASK_VERIFICATION_STRICT=false` warns instead. A warning is not evidence
of done.
`reviewed_at` and `verified_commit` belong to backlog reconciliation, not this
gate.

## WIP caps

WIP caps are opt-in per collection and per stage (`in_progress`, `verifying`)
through `YAPA_WIP_CAPS` (JSON, for example
`{"project-yapa":{"in_progress":2,"verifying":1}}`), default off. They count
only the current user's live claims in that collection, never other users'
claims or paused/program tasks; renewing or reclaiming a held task does not
add a slot, and dependency cascade claims are refused when the stage is at
cap. There is no
cross-project in-progress cap. `task_next` omits work when a cap is full and
says why. An explicit claim warns in the default `YAPA_WIP_CAP_MODE=warn`;
`YAPA_WIP_CAP_MODE=hard` refuses it without taking a lease. Do not treat a
full cap as permission to skip verification or hide work.

## Experiments and spikes

A timeboxed spike uses `task_type: "experiment"` with a `hypothesis` and
`discard_criteria`; it cannot be ready without them. Complete it with an
`outcome` of `adopt`, `reject` or `learned`, and record that outcome as a
decision or finding through `learned`. Experiments count as WIP capacity but
are excluded from throughput, lead/cycle time and rework; they are not
release commitments.

For the weekly flow review, use the `standup` skill (`/yapa:standup` in Claude
Code).
