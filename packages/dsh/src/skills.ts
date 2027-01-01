/**
 * Programmatic skill registrations (no filesystem skill dirs needed).
 *
 * @module yapa/skills
 */
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-skill';
import type { ResolvedConfig } from './config.js';
import { RECONCILE_BATCHES_PER_RUN } from './reconcile-schedule.js';

const STANDUP_CONTENT = `# YAPA Daily Standup

Produce a standup from YAPA's durable task store. Steps:

1. Call \`yapa_task_list\` with status \`in_progress\`, and list tasks with no
   status filter. Paused tasks stay at their stage and show as \`(blocked, next actor)\`;
   use them for **Blocked / paused** and to find overdue and due-today items
   (compare \`due\` dates against today).
2. If the user named a customer or project, pass the matching \`collection\`
   (e.g. \`customer-acme\`) on those calls; otherwise aggregate across
   collections (omit \`collection\`).
3. Format as markdown sections in this order — **Overdue**, **Due today**,
   **In progress**, **Blocked / paused** — one checkbox line per task with its ID,
   title, and (for overdue) days overdue. Omit empty sections.
4. Close with one sentence suggesting the single highest-priority next action,
   and offer to create or update tasks with \`yapa_task_create\` /
   \`yapa_task_update\` if the user wants changes.

## Weekly flow review

When the user asks for a weekly review, or once a week, run
\`yapa flow --since 7d --md\` (the CLI) and read this standup. Review five
metrics:

1. **WIP and aging** — in-progress and verifying tasks by collection, and how
   long they have been open. If the collection has opt-in WIP caps
   (\`YAPA_WIP_CAPS\`), note any stage at its cap and whether it is reducing
   queueing or leaving work idle.
2. **Throughput** — done resolutions in the window; cancellations, duplicates
   and superseded tasks are not done.
3. **Lead and cycle time** — created → done and first start → done, with p50
   and p85.
4. **Blocked and queue wait** — paused count/age and start wait.
5. **Rework** — reopened, duplicate and superseded rate.

Check intake acceptance (accepted, refused and acceptance rate) as a secondary
diagnostic. Where a collection has an active project spec, note spec-gated
tasks and their next actor from \`yapa_task_next\`'s skipped summary or
\`yapa_task_list\`'s gate fields; gated work is waiting, not throughput. A ready task that needs
a check is offered by \`yapa_task_next\` and checked when claimed; if the claim fails
it becomes gated. Then run
the task-accuracy audit for each collection in scope
(\`yapa task audit --collection <collection> --md\`, or the \`yapa_task_audit\`
tool) and include its drift counts and ids in the review. For every drift item,
keep an open task or decision tracking the fix; do not clean tasks manually.
Save the audit report next to the flow baseline. Compare with the previous
review or baseline; use trend and direction, not a target score for one
metric. Pick exactly **one** countermeasure, record it as a follow-up task (or
a decision when a person must choose it), note the metric and the expected
change, and check it at the next review. If the flow report is unavailable,
say so rather than inventing numbers.
`;

/** The work loop (plugin/skills/work/SKILL.md), with DSH tool names. */
const WORK_CONTENT = `# YAPA work loop

One pass over a collection's ready queue, alongside other sessions and teammates. If the project has its own work loop or rules for this (its CLAUDE.md or a project skill), follow those instead: they win.

Set once:
- **Collection:** the one the user named, else the \`**Scope:**\` line in the injected YAPA context. Pass it on every call.
- **Task ownership:** a task belongs to the workspace whose work it is (\`project-<name>\`), not the session's workspace. Inference from paths/repos, docs/spec, task or memory references, and an explicitly named project; ask if ambiguous. Follow-ups for another project are filed with \`yapa_task_create\` and an explicit \`collection\`; if an owning task is readable, read and merge into it first, and if it is not readable, create a new task in that owning project noting the likely overlap rather than blind-editing it or losing the requirement. Reads/claims in other workspaces stay permission-limited.
- **Unattended?** If no person is watching (a goal or loop run, or the user said so), pass \`auto_only: true\` to \`yapa_task_next\`: only tasks tagged \`auto\` are offered.
- **Parent scope:** a parent task (program or flow parent) is never claimed. When the session selected one (or the user named one to work), \`yapa_task_next\` offers only its children that no other session holds; claim them one at a time. Each completion names the next child or says which children other sessions hold. The parent completes by itself when its last child closes, with its children's evidence, so record evidence on every child you complete.

## The loop

Repeat until step 1 finds nothing to do.

1. **Pick.** Call \`yapa_task_next\` with \`collection\` and \`claim: true\` (plus \`auto_only\` when unattended). It claims the best task an agent may move for this session — accepting unblocked intake first, claiming a verifying task in place, or claiming ready work — so teammates and your other sessions don't start it too.
   - It says nothing is ready and offers no cleanup: report the skipped summary it printed (who holds what, what waits on whom), call \`yapa_waiting\`, and stop.
   - It claimed a **cleanup item** (\`cleanup:triage\`, \`cleanup:findings\`, \`cleanup:compaction\`, \`cleanup:reconcile\`): do it (below), then release it when done (it is a lease on its key; it lapses on its own when the session goes quiet) and go to step 1.
   - A refusal names the holder: it already tried the next task; never retry in a loop.
   - The ready queue also offers unclaimed verifying tasks an agent may perform (claiming one keeps it in \`verifying\`) and intake whose definition of ready is complete (claiming accepts it first); \`yapa_task_next\` with \`queue: "verification"\` narrows the queue to verifying tasks.
2. **Understand.** Read the task (\`yapa_task_list\` with its \`id\`) and any memories it links (\`memory_ids\`, recall by id). If the records don't settle how to do it and the choice is a person's, don't guess: call \`yapa_task_update\` with \`decision_needed\` (\`question\`, at least two \`options\`, your \`recommendation\`, the \`owner\` if one person decides). YAPA creates or reuses a human-decision task and this task depends on it; the decision memory is the audit record. The task keeps its stage and any claim (pause it if you need to free the claim), and a ready task comes back to the queue once that decision task is completed; a person's answer in chat completes it through capture. Tell the user if one is present, then go to step 1.
   - If the task's spec check does not conform to the active project spec or its gate is unresolved, don't proceed: report the gate and do not bypass it. A \`human-decision\` gate waits on its named decision; a spec-change gate waits on its spec-change batch (or legacy spec-change request); open a proactive need with \`yapa_spec_request\`, which adds a change item to the project's one open batch with one drafting owner at a time and a versioned review brief; a \`spec-check\` gate is retried by accepting an intake task (\`status: ready\`) or claiming a ready one, and a \`spec-clarity\` gate by refining the task's content in that call (a check that cannot admit the task leaves it in intake with its gate when accepting; on a claim, a non-admitting or unavailable assessment leaves it at its stage with the gate, except an unresolved human-decision gate or an unreadable project spec, which return it to intake with that gate). Do not mark a spec-change batch or request done to clear it; a human-approved revision is published only after a person approves it, which an agent cannot do for them. Spec-change work is tracked by the spec-change batch or request task itself: when the session will carry out the spec change, create needs through \`yapa_spec_request\` with the exact generated clause edits for every target clause (one edit per clause; the request is refused without \`clause_edits\`; View Diff applies them to the active spec with no agent run) rather than making a separate task for the same work, and the supervisor includes the batch/request task in the session's task context. A task already behind an open spec-change batch is not reassessed on claim or acceptance, so claiming it cannot create another change item; wait for the batch or withdraw the need. While a proposal is pending the batch's change set is frozen, so a new need must wait for the next batch or a regenerated proposal.
3. **Do it**, following the project's own rules for code, tests, commits and pushes. Before completing a code change, do every required step you can do; only steps a person alone can take may remain, named for that person. That includes applying the merged change locally (for example refresh or rebuild the installed copy). Do not hand an agent-doable step to the user or file it as a later task. A step only a person can take (sending a message to people, deleting, spending money, pushing where the project says only people push): create a task tagged \`needs-human\` (and \`needs:<user>\` when one person must) with the exact command or draft in its notes, and continue with what you can do.
4. **Close and record**, in one call (for code work use \`yapa_act\` with action \`finish\` instead; direct code completion is refused): \`yapa_task_complete\` with
   - \`learned\`: what the task produced, each with a \`kind\`: findings (results, root causes, traps), decisions made (\`status: accepted\`), limitations (with \`exit_criteria\`), questions for others (with \`owner\`), ideas;
   - \`follow_ups\`: new tasks for the work it uncovered (tag them \`auto\` or \`needs-human\`).
   If the reply says nothing was recorded, consider once whether something should have been.
   New follow-ups start in intake. When their fields are clear, accept the ones you will work next into ready with \`yapa_task_update\` (giving value, acceptance and size_hint if missing); leave uncertain ones for review — the yapa-ready-done skill covers acceptance.
   Set aside instead of completing? \`yapa_task_update\` with \`paused: true\`, a reason and \`blocked_next_actor\` keeps its stage and releases the claim; status \`ready\` returns it to the ready queue. Pass the same \`learned\` and \`follow_ups\`.
   If the task turns out to be a duplicate or replaced by another, close it with \`yapa_task_close\` (resolution \`duplicate\` or \`superseded\`, with \`duplicate_of\`/\`superseded_by\`) or \`cancelled\` with a reason — never delete it.
5. \`yapa_journal_append\` one line about what you did, then go to step 1.

## Cleanup items

- \`cleanup:triage\`: for each untriaged open task, \`yapa_task_update\` its \`tags\` (pass the full list: tags are replaced): \`auto\` if a session can do all of it unattended, otherwise \`needs-human\`, plus \`needs:<user>\` when one person must take it.
- \`cleanup:findings\`: first run \`yapa_memory_sweep_findings\` with \`collection\` and \`save\` a file to review (\`apply: true, from: <file>\` closes the ones you agree with; \`ids\` picks only some; \`apply: true\` alone closes everything it flags). Where the \`yapa\` CLI is available, \`yapa memory sweep-findings\` does the same. Then, for each open finding of yours left (\`yapa_memory_list\` with \`kind: finding\`, \`status: open\`; leave teammates' findings to them), decide what became of it and \`yapa_memory_update\` it to \`resolved\` with a \`disposition\` (decision, task or limitation, naming it in \`disposition_ids\`; or \`no-action\` with a \`disposition_reason\`). If that needs a person's call, record a needed decision instead.
- \`cleanup:compaction\`: \`yapa_compaction_suggest\`, write a summary per group, \`yapa_compaction_apply\`.
- \`cleanup:reconcile\`: load the \`yapa-reconcile\` skill and follow it for the batch of task ids reported with the cleanup item.

## Stop, and leave it for a person, when

- the next step is one only a person can take, and nothing else is ready;
- something would publish, delete or spend beyond what the project allows sessions to do.

Before stopping, finish or set aside what you hold (a claim left behind blocks others until it lapses), and print \`yapa_waiting\` so people see what is theirs.
`;

/** Task-backlog reconciliation (used by the cleanup:reconcile item and its scheduled audit). */
const RECONCILE_CONTENT = `# YAPA task-backlog reconciliation

Use when a \`cleanup:reconcile\` item is claimed or the user asks to bring the task backlog back in line with reality. Work the named batch first, and never close a task from its title alone.

1. If the cleanup item is not already claimed, call \`yapa_task_next\` with \`collection\`, \`cleanup_key: "cleanup:reconcile"\`, and \`claim: true\`. The result names the batch of task ids. If no item is available, stop and report that.
2. For each task in the batch:
   - Read it (\`yapa_task_list\` with the id), including its notes and links, and recall any relevant memories.
   - Check the actual workspace: code, tests, git history and the current branch. Use the project's normal commands; do not modify code just to make a task closeable.
   - A task named by this cleanup item may be \`in_progress\` with a lapsed claim — the item only names such a task when no live claim existed. Audit it like any other; if it is still real and needs to be worked, try to set it to \`ready\` (releasing the stale claim) unless the update reports someone now holds it. If it is done, duplicate, superseded, or no longer wanted, close it with evidence as below.
   - Decide only from that evidence:
     - already done and verified -> \`yapa_task_complete\`, with what you verified in \`learned\`;
     - duplicate -> \`yapa_task_close\` with resolution \`duplicate\`, \`duplicate_of\`, and a reason;
     - replaced -> \`yapa_task_close\` with resolution \`superseded\` and \`superseded_by\`;
     - no longer wanted -> \`yapa_task_close\` with resolution \`cancelled\` and a reason;
     - still real, uncertain, or waiting on a person -> leave it open. If a person must decide or act, record a needed decision or mark it needs-human.
   - Mark every inspected task reviewed, including tasks you leave open: \`yapa_task_update\` with \`reviewed: true\` and \`verified_commit\` when you have one.
3. Close only with concrete evidence (a passing test or code path, a commit, a duplicate link, or the user's explicit decision). If the evidence is not conclusive, leave the task open and report why. Never delete a task; do not use \`yapa_task_delete\` for cleanup.
4. Summarize how many tasks were closed and how many were left open, with reasons. The cleanup lease is renewed by the next claim (step 5) or lapses when the session goes quiet.
5. Catch-up: when this is an automated weekly audit (the prompt calls it an automated YAPA task-backlog reconciliation) or the user asked to drain the backlog, after finishing the batch call \`yapa_task_next\` again with \`cleanup_key: "cleanup:reconcile"\` and repeat while an item is available, up to ${RECONCILE_BATCHES_PER_RUN} batches in one run. Stop and report the remaining backlog when the cap is reached.
`;

/** Definition of ready and done (also shipped as plugin/skills/ready-done). */
const READY_DONE_CONTENT = `# YAPA definition of ready and done

Check this when a task is accepted, when work starts, and when it is close to
being marked done.

## Definition of ready

A task is ready when it has:

- \`value\` — the problem or why the work is worth doing;
- \`acceptance\` — the check that proves it is complete;
- \`size_hint\` — small enough to deliver in about a day; split it otherwise;
- \`non_goals\` — recommended, and required when refusing scope is part of the
  specification.

The task's collection or project gives it an owner: a task belongs to the workspace whose work it is (\`project-<name>\`), not the session's workspace, so cross-project work is filed in its owning collection (ask when the owner is ambiguous). A task created or captured
starts \`intake\`. An unblocked intake task whose definition of ready is complete is offered by \`yapa_task_next\`; claiming it accepts it into \`ready\` first. A direct update or completion cannot skip acceptance (intake to in progress is refused). Accept it explicitly with
\`yapa_task_update\` to \`ready\` with the fields above, or refuse it by closing
as \`cancelled\` with a reason. If the scope needs a person's choice, record a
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
definition of ready is complete, and otherwise the task stays at its stage with its gate. \`yapa_task_next\` surfaces ready or intake tasks that need a check;
a current conforming check is not re-run. \`yapa_task_list\`
shows the check, gate and any spec-change request. A \`spec-check\` or
\`spec-clarity\` gate on a ready task is retried by claiming it; on an intake
task, accepting it (\`status: ready\`) re-runs a missing or stale check, and
refining the task's content in that call re-runs an unclear one. A
\`human-decision\` gate waits on its named decision; a spec-change gate waits on
its spec-change batch (or legacy spec-change request; add a proactive need with
\`yapa_spec_request\`, which requires \`clause_edits\` for every target clause). Do not bypass a gate by accepting or starting its task. Do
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
note, or another concrete check. Move the same task through \`verifying\`, then
complete it:

1. \`yapa_task_update\` with \`status: "verifying"\` (this claims the task and
   counts it as WIP).
2. \`yapa_task_complete\` with the acceptance check in \`evidence\`.
   For code work, use \`yapa_act({action:"finish",task})\` instead of these two steps; it runs the required checks, integrates, records evidence and completes the task. If a previous finish opened a pull request that a person has since merged while the task was \`needs-human\`, call \`yapa_act({action:"finish",task})\` again with no extra input; it verifies the stored merge and continues completion.

The task itself carries verification; create a separate review task only when
a different owner must do the verification. Verification is strict by default:
completion without the verifying lane or acceptance evidence is refused;
\`YAPA_TASK_VERIFICATION_STRICT=false\` warns instead. A warning is not evidence
of done.
\`reviewed_at\` and \`verified_commit\` belong to backlog reconciliation, not this
gate.

## WIP caps

WIP caps are opt-in per collection and per stage (\`in_progress\`, \`verifying\`)
through \`YAPA_WIP_CAPS\` (JSON, for example
\`{"project-yapa":{"in_progress":2,"verifying":1}}\`), default off. They count
only the current user's live claims in that collection, never other users'
claims or paused/program tasks; renewing or reclaiming a held task does not
add a slot, and dependency cascade claims are refused when the stage is at
cap. There is no
cross-project in-progress cap. \`task_next\` omits work when a cap is full and
says why. An explicit claim warns in the default \`YAPA_WIP_CAP_MODE=warn\`;
\`YAPA_WIP_CAP_MODE=hard\` refuses it without taking a lease. Do not treat a
full cap as permission to skip verification or hide work.

## Experiments and spikes

A timeboxed spike uses \`task_type: "experiment"\` with a \`hypothesis\` and
\`discard_criteria\`; it cannot be ready without them. Complete it with an
\`outcome\` of \`adopt\`, \`reject\` or \`learned\`, and record that outcome as a
decision or finding through \`learned\`. Experiments count as WIP capacity but
are excluded from throughput, lead/cycle time and rework; they are not
release commitments.

For the weekly flow review, use the \`yapa-standup\` skill.
`;

/** Register YAPA's skills. All registrations are effect-scoped. */
export function registerSkills(ctx: Context, getResolved: () => ResolvedConfig): void {
  if (!getResolved().tasksEnabled) return;
  ctx.skills.register({
    name: 'yapa-standup',
    description: 'Standup report from YAPA durable tasks: overdue, due today, in progress, paused.',
    whenToUse: 'When the user asks for a standup, daily summary, or "what is on my plate".',
    content: STANDUP_CONTENT,
    source: 'runtime',
    provider: 'yapa',
  });
  ctx.skills.register({
    name: 'yapa-work',
    description: 'Work a YAPA task queue: take the next ready task, do it, record what it produced, complete it, repeat.',
    whenToUse: 'When the user asks to work the queue, pick up the next task, or run unattended over a shared collection.',
    content: WORK_CONTENT,
    source: 'runtime',
    provider: 'yapa',
  });
  ctx.skills.register({
    name: 'yapa-reconcile',
    description: 'Reconcile a batch of open YAPA tasks against the actual repository, tests and git state; close only with evidence and mark each reviewed.',
    whenToUse: 'When a cleanup:reconcile item is claimed, or the user asks to audit the task backlog against reality.',
    content: RECONCILE_CONTENT,
    source: 'runtime',
    provider: 'yapa',
  });
  ctx.skills.register({
    name: 'yapa-ready-done',
    description: 'Check a task against YAPA definition of ready and definition of done, including verification evidence and intake refusal.',
    whenToUse: 'When accepting an intake task, starting ready work, deciding whether a task is ready, or completing work through verifying.',
    content: READY_DONE_CONTENT,
    source: 'runtime',
    provider: 'yapa',
  });
}
