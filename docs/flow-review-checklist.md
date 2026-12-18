# Weekly flow-review checklist

Run this once a week (or when the user asks for a weekly review). It is the
checklist behind the `yapa-standup` skill's weekly section. Use the trend and
direction, not a target score for any single metric.

## 1. Gather

```bash
yapa flow --since 7d --md
```

From a YAPA source checkout where `yapa` is not on PATH, use the built CLI:
`node packages/mcp/dist/cli/index.js flow --since 7d --md`. If the flow report is unavailable, say so; use the standup
and task lists for a partial review and do not invent numbers.

In DSH, the YAPA Session panel also shows the current collection's last-seven-
day flow and a read-only cross-project list using the same report.

Compare with the previous review and, for the first review, with the saved
baseline (for example `.cache/flow-baseline-2026-12-15.md`).

## 2. Five metrics

1. **WIP and aging** — in-progress and verifying tasks by collection, with
   their age. Is work piling up, and where?
   If the collection has opt-in WIP caps (`YAPA_WIP_CAPS`), note any stage at
   its cap and whether the cap is reducing queueing or leaving work idle.
2. **Throughput** — done resolutions in the window. Cancelled, duplicate and
   superseded tasks are not throughput.
3. **Lead and cycle time** — created → done and first start → done, with p50
   and p85.
4. **Blocked and queue wait** — blocked count and age, and start wait.
5. **Rework** — reopened plus duplicate/superseded rate.

Check **intake acceptance** (accepted, refused and acceptance rate) as a
secondary diagnostic. A high refusal rate can be healthy; a high acceptance
rate with a growing intake age is inventory.

If a collection has an active project spec, inspect its spec-gated tasks
(`task_next` reports the proposed and human-gated ones in its skipped summary,
and `task_list` shows each check, gate and next actor). A pending task that
needs a check is offered by `task_next` and checked when claimed; if that claim
fails it becomes gated. Spec-change requests, human decisions and spec
clarifications are queue wait, not throughput; do not clear a gate by moving
its task to ready.

## 3. Task accuracy

Run the task-accuracy audit for each collection in scope:

```bash
yapa task audit --collection <collection> --md
```

In DSH call `yapa_task_audit`; in Claude Code call `task_audit`. The audit
reports proposed intake (count, age and unreviewed), tasks overdue for review,
pending/active tasks missing their definition of ready, duplicate open titles,
missing dependency references, and decision-like task titles (a heuristic —
verify those). It is read-only and lists the task ids behind every count;
decision-like titles are review hints and do not set `needs_attention`.

For every item, make sure an open task or decision already tracks the fix, or
file one; do not manually clean tasks in the review. Save the report next to
the flow baseline (for example `.cache/task-audit-<collection>-<date>.md`) and
compare it with the previous review. This is how the review verifies that
automatic task reconciliation is keeping the backlog accurate without manual
cleanup.

## 4. Decide

Pick exactly **one** countermeasure for the next week. Examples: reduce WIP in
one collection, shorten queue wait, fix a review bottleneck, or stop creating
duplicate intake.

Record it as a follow-up task (tag it `lean`, and `auto` or `needs-human` as
appropriate) or as a decision when a person must choose it. Put the metric,
the current value, and the expected change in the notes. If there is no
baseline yet, record this week as the baseline and choose a countermeasure
only when the trend is clear.

## 5. Check next week

At the next review, look at the same metric first. Did the countermeasure
move it? Keep it if it helped, adjust it if not, and pick the next single
countermeasure. Do not turn a weekly review into a dashboard redesign or a
list of many simultaneous changes.

## Notes

- Experiments/spikes count as WIP and blocked capacity but are excluded from
  throughput, lead/cycle time and rework; review their outcomes separately.
- Verification-time events and delivery lead (accepted → done) are still
  proposed; use lead/cycle time and verification WIP as available.
- The review cadence lives here and in `yapa-standup`; do not add a separate
  scheduled ceremony without a measured reason.
