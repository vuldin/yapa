---
name: standup
description: Standup report from YAPA durable tasks - overdue, due today, in progress, paused. Use when the user asks for a standup, daily summary, or "what is on my plate".
---

# YAPA Daily Standup

Produce a standup from YAPA's durable task store. Steps:

1. Call `task_list` with status `in_progress`, and list tasks with no
   status filter. Paused tasks stay at their stage and show as `(blocked, next actor)`;
   use them for **Blocked / paused** and to find overdue and due-today items
   (compare `due` dates against today).
2. If the user named a customer or project, pass the matching `collection`
   (e.g. `customer-acme`) on those calls; otherwise use the active scope from
   the injected `# YAPA Context`, or aggregate across collections (omit
   `collection`) if the user asks for everything.
3. Format as markdown sections in this order: **Overdue**, **Due today**,
   **In progress**, **Blocked / paused**, **Waiting on you**. One checkbox line per task with its ID, title,
   and (for overdue) days overdue. Mark teammates' tasks with "(by <user>)".
   For **Waiting on you**, call `waiting` (it lists decisions and questions that
   name you, and steps only a person can take). Omit empty sections.
4. Close with one sentence suggesting the single highest-priority next action,
   and offer to create or update tasks with `task_create` / `task_update`.

## Weekly flow review

When the user asks for a weekly review, or once a week, run
`yapa flow --since 7d --md` (the CLI) and read this standup. Review five
metrics:

1. **WIP and aging** — in-progress and verifying tasks by collection, and how
   long they have been open. If the collection has opt-in WIP caps
   (`YAPA_WIP_CAPS`), note any stage at its cap and whether it is reducing
   queueing or leaving work idle.
2. **Throughput** — done resolutions in the window; cancellations, duplicates
   and superseded tasks are not done.
3. **Lead and cycle time** — created → done and first start → done, with p50
   and p85.
4. **Blocked and queue wait** — paused count/age and start wait.
5. **Rework** — reopened, duplicate and superseded rate.

Check intake acceptance (accepted, refused and acceptance rate) as a secondary
diagnostic. Where a collection has an active project spec, note spec-gated
tasks and their next actor from `task_next`'s skipped summary or `task_list`'s
gate fields; gated work is waiting, not throughput. A ready task that needs
a check is offered by `task_next` and checked when claimed; if the claim fails
it becomes gated. Then run the task-accuracy
audit for each collection in scope
(`yapa task audit --collection <collection> --md`, or the `task_audit` tool)
and include its drift counts and ids in the review. For every drift item, keep
an open task or decision tracking the fix; do not clean tasks manually. Save
the audit report next to the flow baseline. Compare with the previous review
or baseline; use trend and direction, not a target score for one metric. Pick
exactly **one** countermeasure, record it as a follow-up task (or a decision
when a person must choose it), note the metric and the expected change, and
check it at the next review. If the flow report is unavailable, say so rather
than inventing numbers.
