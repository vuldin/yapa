# Lean flow in YAPA

**Status:** living design and rollout note, updated 2026-12-18. Phase 0
(trust the base), Phase 1 (measure), Phase 2 (pull), Phase 3 (verify) and
Phase 4 (learn) are implemented; the rollout is complete. The weekly flow
review continues as a recurring practice. Keep the [Status](#status) table and
phase notes current when a lean-flow task completes.

> **Historical lifecycle naming.** This note records the original lean-flow rollout. Its
> `proposed`, `pending` and `complete` labels and the separate `blocked` stage predate
> the current five-stage task model. Current task stages are `intake`, `ready`,
> `in_progress`, `verifying` and `closed`, with blocked/paused as an attribute of the
> stage it keeps ([Tasks](tasks.md#lifecycle-stages-and-pause)). The phase IDs and
> rollout history below remain as written.

The [software factory](https://tomtunguz.com/dan-shiebler-office-hours-debrief/)
approach (Dan Shiebler, via Tomasz Tunguz) is best read as lean flow at agent
scale: production-like tests, telemetry, and one pipeline make building cheap,
so the constraint moves to **specification and verification**. The factory's
own discipline is deciding what *not* to build (the PRD as the instrument of
refusal). YAPA's place in that model is the **control plane**: value, pull,
WIP, verification, evidence and learning. It should not become the code
generation engine.

The goal is to pull a small amount of accepted, specified work through
verification, and to measure the flow. Output counts (PRs merged, tasks
created, agent utilization) are not the goal. Overproduction, waiting and rework
are the waste to remove.

## Status

Last updated: 2026-12-18.

| Phase | State | What is done / next |
|---|---|---|
| 0 Trust the base | Done | Impact-ledger review and fixes (`vuldin-204`, `vuldin-206`, `vuldin-211`), duplicate-backlog reconciliation, WIP policy (`vuldin-263`), claim cascade (`vuldin-275`), design note (`vuldin-267`) and decisions (`vuldin-281`). |
| 1 Measure | Done | `vuldin-264`: task start/block/unblock events, `started_at`/`blocked_at` metadata, cycle time and `yapa flow`; see [Flow measurement](flow.md). |
| 2 Pull | Done | `vuldin-270` intake/refusal, `proposed` status and definition-of-ready fields; `vuldin-265` opt-in, warn-first per-collection/per-stage WIP caps. |
| 3 Verify | Done | `vuldin-271` verification lane, claim/WIP accounting, evidence metadata and the definition-of-done gate; `vuldin-763` strict verification by default (`YAPA_TASK_VERIFICATION_STRICT=false` warns instead); `vuldin-338` verification pull queue; `vuldin-266` `yapa-ready-done` skill and weekly flow-review checklist in `yapa-standup`. |
| 4 Learn | Done | `vuldin-272` experiment/spike type; `vuldin-273` DSH flow panel and cross-project visibility (its panel rows were later removed in `vuldin-915`; `yapa flow` is the view). The weekly flow review continues as a recurring practice (see `yapa-standup`); it is not an implementation child. |

Program tracker: `vuldin-269` (complete; every implementation child is closed).

## Keeping this note current

This note is the durable source of truth for the lean-flow rollout. When a
lean-flow task (Phase 2–4 or any future related work) completes, update this
status table and the phase notes in the same change, and keep the task IDs and
dependencies in `vuldin-269` current. Do not close the program tracker until
all phases are done and this note matches the code and task state.

## What already exists, and what is missing

YAPA already has a durable backlog, atomic claims, a ready queue
(`task_next`), blocked state and reasons, decisions/questions waiting on
people, an impact ledger (created/closed/reopened/deduped task events, with
close age), task-backlog reconciliation, and the `yapa-standup`, `yapa-work`
and `yapa-reconcile` skills. Since Phase 1 it also records task start, block,
unblock and close flow events and provides `yapa flow` (see
[Flow measurement](flow.md)). Since Phase 2, `proposed` has been an intake
status: capture, planned supervisor work items and follow-ups start there,
while supervisor-recorded work already underway or done is claimed or closed
directly. Acceptance into `pending` requires the definition-of-ready fields;
new proposed tasks arrive with suggested fields for human verification instead
of empty ones. Since revision 33 (YAPA-TASK-STATE-1), unblocked intake whose
definition of ready is complete is offered by `task_next` and accepted on claim,
so it is no longer outside the ready queue.
Closure resolution is `done`, `cancelled`, `duplicate` or `superseded`; a
refusal is a cancellation with a reason. Since Phase 3, `verifying` is a
claimed WIP stage and completion carries acceptance evidence through the
definition-of-done gate. `reviewed_at`/`verified_commit` belong to backlog
reconciliation, not to implementation verification.

Added by this design, now implemented:

- WIP caps at the stages where work piles up (`vuldin-265`, opt-in);
- a DoR/DoD skill and weekly flow review, and a way to run deliberate
  experiments without counting them as commitments (`vuldin-266`, `vuldin-272`);
- a DSH flow view and cross-project visibility (`vuldin-273`; its panel rows
  were later removed in `vuldin-915`, so `yapa flow` and the standup are the views).

Flow metrics (WIP, lead/cycle time, queue wait, throughput, blocked/aging,
rework) are implemented in Phase 1; accepted/refused counts are implemented in
Phase 2; verification WIP is reported in Phase 3. Verification-time events
remain proposed. At the time of the design note (2026-12-14),
`project-yapa` held 46 open tasks, including four attempts at one impact-ledger
review and a task tracking a duplicate listing; auto-capture also added tasks
from a conversation. That is inventory, waiting and rework — the waste this
design targets — not a shortage of agent speed.

## Operating model

Work moves through gates. Each gate has entry criteria, exit criteria and a
visible queue; only the constrained stages are WIP-limited.

| Stage | Meaning | Original representation | Pullable | Counts as WIP |
|---|---|---|---|---|
| Intake | A request or proposal, not yet accepted | `proposed` | yes (`task_next`; accepted on claim when the definition of ready is complete) | no |
| Ready | Accepted and specified; meets definition of ready | `pending` | yes (`task_next`) | no |
| In progress | Claimed and being implemented | `in_progress` | no | yes |
| Verification | Implementation done; awaiting acceptance evidence | `verifying` | yes (`task_next`; `queue: "verification"` narrows) | yes |
| Done | Verified, or closed with a reason | `complete` | no | no |
| Blocked | Waiting; orthogonal to the stage it returns to | `blocked` | no | no |

Closure resolutions keep their meaning; a deliberate refusal should be
distinct from abandonment (see decisions). Leaning on the factory's definition:

- **Intake acceptance:** a person, or an agent acting on the task when the
  active spec does not reserve the step to a person, decides whether the work
  is worth doing and refuses (with a reason) if not. Requests, agent proposals,
  capture and follow-ups land in intake; an unblocked task whose definition of
  ready is complete is offered by `task_next`, and claiming it accepts it
  first. A refusal is an artifact: it prevents re-litigating the same request
  and makes refusal rate visible.
- **Definition of ready:** an accepted task has a clear outcome, an acceptance
  check, a collection/owner, and a size small enough to deliver in about a day
  (split it otherwise). Non-goals are recommended, and required when refusing
  scope is part of the specification.
- **Definition of done:** tests pass, review happened, and the repository's
  documentation/release rules are met. Completion records **evidence**
  (commit/PR/test output/review note), not just a status change. Verification is
  a separate, visible lane even when the same session does the work. Before
  completing a code change, do every required step the agent can do; only
  steps a person alone can take may remain, named for them.
- **Pull:** `task_next` offers unblocked intake with a complete definition of
  ready, ready work, lapsed in-progress reclaims, and verifying work an agent
  may perform; claiming intake accepts it first and claiming a verifying task
  keeps it verifying. `task_next({queue: "verification"})` narrows the queue to
  verifying tasks. Agents may propose, and when the active spec does not
  reserve the step to a person they may accept and verify work; they do not
  bypass WIP limits. A claim
  follows the dependency chain upward: claiming a task claims its direct
  blocking tasks (`depends_on`), never its dependents; working on a child
  does not claim its umbrella. A parent is never claimed: it is a shared
  session scope whose children are claimed one at a time, and it completes
  when its last child closes ([details](tasks.md#parent-tasks-are-scopes-not-claims)).
- **Human judgment:** accept/refuse and final verification outcomes stay owned
  decisions. YAPA surfaces them as decisions/questions/approvals (as it already
  does), instead of making the human a reviewer of every generated change.

## What changes in YAPA

### 1. Intake and refusal

**Implemented in Phase 2 (`vuldin-270`).**

- Add a `proposed` state (or equivalent stage), outside `task_next`.
- Capture, supervisor-planned work items, agent follow-ups and
  `task_create`/`yapa_task_create` start proposed. Work already underway or
  done when the session supervisor records it is claimed or closed instead.
  Explicit work the user asked for may start ready only when it supplies the
  definition-of-ready fields; the rule is explicit, not inferred from who
  created it. The DSH session umbrella remains a tracking task for the user's
  explicit session work and starts ready.
- Triage is a visible queue: accept into ready (requires the DoR fields) or
  refuse/cancel with a reason. Avoid a separate "decision" shadow task system;
  the intake task carries its state.
- Record refusals by closing as `cancelled` with a structured reason
  (`close_reason`); there is no separate `refused` resolution. The reason
  text distinguishes a refusal from abandoned work (decided 2026-12-14).
- Intake itself is not capped like WIP, but stale intake should age visibly
  and be reviewed weekly.

### 2. Specification fields

**Implemented in Phase 2 (`vuldin-270`).** Settled flat fields:

- `value` (problem/why), `acceptance` (the check that proves it) and
  `size_hint` (e.g. `<= 1 day`) are required to accept a task into ready.
- `non_goals` (explicit exclusions) is recommended, and required when refusing
  scope is part of the specification.

The definition of ready is enforced when a task is explicitly created ready
and at the proposed → ready transition. Ordinary task tools cannot claim or
complete a proposed task as done without acceptance; an unblocked intake task
whose definition of ready is complete is offered by the ready queue and
accepted on claim (revision 33). The session supervisor may claim or close one
when recording session work already underway or done, without inventing missing
definition-of-ready fields. Newly created proposed tasks are filled
with suggested definition-of-ready fields at creation (auxiliary LLM with a
deterministic fallback), preserving any explicit values; the person reviews
them in the task card and accepts or rejects. Refusal remains a close as cancelled with
a reason. Keep it small: these fields are the refusal and verification
contract, not a second PRD system. Project-level conventions (tests, review,
docs, release) remain in the repo rules and are referenced by the definition
of done rather than
duplicated per task.

### 3. Verification lane and evidence

**Implemented in Phase 3 (`vuldin-271`).**

- Add a `verifying` state. Moving a task into verification claims it (same
  lease semantics as `in_progress`) and counts against the verification WIP
  cap. It leaves the working WIP cap.
- Add an evidence field and verification metadata (`evidence`, verifier/actor,
  time; exact shape later). `reviewed_at`/`verified_commit` remain backlog
  reconciliation metadata and are not overloaded.
- Completion from `in_progress` may be allowed with a warning for existing
  workflows; the strict path (`in_progress` → `verifying` → `complete`, with
  evidence required) is opt-in at first. In strict mode, completion without
  evidence is refused with a clear explanation.
- The same task carries the verification state (decided). A separate review
  task remains only an option when a different owner must do the
  verification.

Settled implementation: `verifying` claims the task and is agent-ready work;
the ready queue offers unclaimed verifying tasks an agent may perform, and
claiming one keeps it in `verifying`. `verifying_at`, `evidence`, `verified_at`, `verified_by_actor` and
`verified_by_session` live on the task. Completion is strict by default: it
refuses a done completion that lacks the lane or evidence;
`YAPA_TASK_VERIFICATION_STRICT=false` warns instead.
The verification pull queue narrows the ready queue:
`nextTasks({queue: "verification"})` / the
`task_next` tool's `queue: "verification"` / `yapa task next --queue
verification`; it offers unclaimed verifying tasks and claims them without
leaving `verifying`.

### 4. WIP limits

WIP limits protect a constrained stage from queueing. They are not a virtue
by themselves, and a limit only helps when it matches the real shared
constraint.

- Configurable caps belong **per collection and per stage** (`in_progress`,
  `verifying`), separately. Blocked tasks are excluded. A **cross-project cap
  on in-progress work is not part of the default design.**
- Projects are separate value streams. Parallel sessions working on unrelated
  projects are not competing for one process, so a total in-progress cap would
  couple them, leave agent capacity idle while one project is blocked, and
  delay work without improving the actual bottleneck. A single human's
  personal Kanban can use a total WIP limit because that one person's
  attention is a shared constraint; that assumption does not hold when
  agents execute many independent projects in parallel.
- A **per-project cap is the natural option** when several sessions work in
  the same project: they share the repository, tests/CI, review/verification
  and release path, so concurrency there can cause collisions, queues and
  rework. This is the per-collection cap already described — the one to reach
  for once the flow report shows a project stage queueing. A per-project cap
  set purely by intuition, when sessions are working disjoint areas with no
  shared bottleneck, can still slow delivery; let the measured queue decide
  the stage and the number.
- If a shared constraint does exist across projects (one human's
  verification/decision queue, shared CI or release capacity), cap **that
  stage or queue**, not in-progress execution. Cross-project aggregation is
  useful for visibility first. A cross-project cap stays opt-in, for a named
  shared constraint, and is excluded from the default design.
- A per-collection cap counts only the current user's live claims in that
  collection, across their sessions; other users' claims are not counted
  (decided — capping a project's work across all users makes no sense).
  Renewing or reclaiming a task already held does not consume another slot.
  Cascade claims (claiming a task claims its direct blocking tasks) must not
  bypass the cap.
- `task_next` omits work when the cap is full and says why. An explicit claim
  gets a soft warning first, then refusal in hard mode; a refused claim must
  not leave a lease behind.
- Defaults should be off or warn-only until there is a baseline. Automated
  sessions count toward the same caps; there is no silent automation bypass.
- **Decision (2026-12-14, `vuldin-263`): no cap yet — measure first.** Build
  the flow report (`vuldin-264`) and set per-project caps only if the numbers
  show a queue at a constrained stage. Caps are opt-in, not a tooling default.
- **Implemented (`vuldin-265`):** `YAPA_WIP_CAPS` sets opt-in caps per
  collection and stage as JSON; `YAPA_WIP_CAP_MODE=warn` (default) warns an
  explicit claim and still claims, while `hard` refuses it before taking a
  lease. `task_next` omits work from a full stage and says why. Caps count
  only the current user's live claims in that collection (other users, blocked
  tasks and program parents are excluded); renewing/reclaiming a held task
  does not add a slot, and dependency cascade claims obey the same cap.

### 5. Flow ledger and report

The impact ledger is the right place for content-free flow events, all with
the existing envelope (collection/source/session, no task titles or memory
text). Phase 1 (`vuldin-264`) implemented:

- `task.started`: first start, with time-to-start (`wait_seconds`) and source.
- `task.blocked`: prior stage; `task.unblocked`: stage returned to and blocked
  duration.
- cycle time (first start → close) on `task.closed`, alongside close age.
- `started_at`/`blocked_at` task metadata for aging current work; the ledger
  records durations for completed transitions.

Phase 2 (`vuldin-270`) added:

- `task.accepted`: a proposed task accepted into ready (or accepted directly
  by the session supervisor when recording work already underway or done),
  with its intake age.
- `task.refused`: a proposed task refused by closing it as cancelled, with its
  intake age.

Phase 3 (`vuldin-271`) added the `verifying` status and its WIP snapshot:
`yapa flow` counts in-progress and verifying work together, with age since
`verifying_at` and a per-stage split. Still proposed: `task.stage` or explicit
submit/verify events for measuring time in verification and its outcome.

`yapa flow` (Phase 1; see [Flow measurement](flow.md)) combines:

- **snapshot from the task store:** WIP by stage and collection (in progress
  and verifying), blocked count and aging WIP (time since start/verifying/
  block). Cap enforcement lives on claims and `task_next`; the report does not
  compare itself to configured caps.
- **window from the ledger:** throughput (done resolutions only, no
  cancelled/duplicate/superseded), lead time (created → done), cycle time
  (first start → done), start wait (created → first start), blocked time,
  intake outcomes (accepted, refused and acceptance rate), rework rate
  (reopened, duplicate/superseded), and the p50/p85 of each duration.

Program/workstream parent tasks (`program: true`) are trackers for their
children, not delivery work. `task_next` never offers them, and both the WIP
snapshot and the ledger windows exclude them from the flow report, so they do
not inflate WIP, blocked counts, throughput, lead/cycle time, intake or
rework. They remain in the task store and task lists. Their required child
tasks are ordinary work and do count. Parents are never claimed (`vuldin-786`),
so they never enter WIP; they complete when their last child closes.

Still proposed: delivery lead (accepted → done) and verification time.

Report both periods and direction; do not turn any single metric into a target
score. A shareable aggregate should stay content-free like `yapa impact`.
`vuldin-196`, `vuldin-197` and `vuldin-209` (impact savings, weekly digest
and backfill) should reuse this report rather than build a parallel one.
Backfill is limited: durations only exist from when transitions are recorded.

Settled implementation: `yapa flow` reports these metrics per collection and
across collections. The DSH Session panel's flow and cross-project rows
(`vuldin-273`) were removed in `vuldin-915`; the panel lists tasks only.

### 6. Experiments and learning

- A task type for timeboxed spikes/experiments: hypothesis, discard criteria,
  outcome (`adopt`/`reject`/`learned`), excluded from throughput and release
  commitments. This is how "build it three times" stays learning rather than
  rework. Record the outcome as a decision/finding and leave the history.
- Settled implementation: `task_type: "experiment"` adds `hypothesis`,
  `discard_criteria` and an `outcome` (`adopt`/`reject`/`learned`). A ready
  experiment requires the hypothesis and discard criteria; a done experiment
  requires its outcome. Experiments count toward WIP and blocked capacity
  (they use the same agents and queues), but their closures are excluded from
  throughput, lead/cycle time and rework. Record the outcome as a decision or
  finding through `learned` when completing.
- Weekly flow review: read `yapa flow` and the standup, look at aging/blocked
  and rework, pick **one** countermeasure, record it, and check the next week.
  The cadence and checklist live in `yapa-standup` and the [Weekly flow-review
  checklist](flow-review-checklist.md), not a new ceremony.

## Phased rollout

Small batches, each independently useful. Create later-phase tasks only when
the phase is ready (avoid manufacturing backlog).

Program tracker: `vuldin-269` (complete; every implementation task below is done).

| Phase | Scope | Task | Exit criterion |
|---|---|---|---|
| 0 | Trust the base: finish the impact-ledger review/fixes, reconcile duplicate tasks, record the WIP policy, fix claim cascade, write this note | `vuldin-204`, `vuldin-206`, `vuldin-211`, `vuldin-263`, `vuldin-267`, `vuldin-275` | ledger reviewed; duplicate tasks folded; policy recorded (no cap yet); claims follow direct blockers |
| 1 | Measure: claim/start, blocked/unblocked and verification events; `yapa flow` report | `vuldin-264` | report shows WIP, lead/cycle, throughput, blocked/aging and rework from real data; no behavior change |
| 2 | Pull: intake/refusal + DoR spec fields; per-collection WIP caps opt-in in warn mode (no cross-project cap) | `vuldin-270`, `vuldin-265` | auto-generated work no longer enters ready; caps visible and warning |
| 3 | Verify: verification lane, evidence and DoD; skills/checklist | `vuldin-271`, `vuldin-266`, `vuldin-763` | strict completion requires evidence by default; verification WIP visible |
| 4 | Learn: spike type, weekly flow review, DSH panel/portfolio view; Agent Teams bridge only if concurrency demands it | `vuldin-272`, `vuldin-273` | weekly review happens; one improvement per week measured |

`vuldin-266` (DoR/DoD skill and flow-review checklist) can land with phases 2–3;
writing it earlier against an unsettled model would churn.

## Decisions

Recorded 2026-12-14:

1. **WIP values and scope** (`vuldin-263`): **no cap yet — measure first.**
   Per-collection/per-stage caps are opt-in later if the numbers show a
   constrained stage. No cross-project cap on in-progress work by default
   (see WIP limits above).
2. **Lifecycle representation:** extend `status` with `proposed` and
   `verifying`; shared collections need peers on a version that understands
   the new states before they are used.
3. **Refusal representation:** close as `cancelled` with a recorded reason;
   no separate `refused` resolution.
4. **Verification ownership:** the same task carries the verification state;
   a separate review task only where a different owner must verify.
5. **Per-collection cap semantics:** count only the current user's live
   claims in that collection, across their sessions; other users' claims are
   not counted.
6. **Enforcement defaults:** WIP caps are warn-first and opt-in; verification is
   strict by default (updated 2026-12-18, `vuldin-763`;
   `YAPA_TASK_VERIFICATION_STRICT=false` opts out).
7. **Claim cascade** (`vuldin-275`): claiming a task claims its direct
   blocking tasks (`depends_on`), never its direct dependents. The cascade
   is direct only and non-recursive; a blocked prerequisite is left alone.
   Working on a child does not claim its umbrella. Since `vuldin-786` a
   program/flow parent is never claimed at all (spec revision 8,
   YAPA-FLOW-1): sessions select it as a shared scope, claim its children
   one at a time, and the parent completes when its last child closes.

## Not this

- Not an agent/code-generation orchestrator; DSH and its agents execute.
- Not PR/commit/task creation counts as success.
- Not a second task system beside YAPA (Agent Teams stays execution
  coordination; YAPA remains the durable record).
- Not automatic refusal without an owner, and not automatic acceptance of
  non-trivial work that has not been specified.

Success: fewer tasks in progress, lower lead time and aging, less rework and
escaped rework, a recorded refusal trail, and a weekly review that actually
changes one thing.
