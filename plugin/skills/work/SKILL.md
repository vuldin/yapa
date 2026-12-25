---
name: work
description: Work a YAPA task queue: take the next ready task, do it, record what it produced (findings, decisions, follow-ups), complete it, and continue until nothing is ready. Use for "/yapa:work", "/loop /yapa:work", "work the queue", or "pick up the next task" in a shared collection.
---

# YAPA work loop

One pass over a collection's ready queue, alongside other sessions and teammates. If the project has its own work loop or rules for this (its CLAUDE.md or a project skill), follow those instead: they win.

Set once:
- **Collection:** the one the user named, else the `**Scope:**` line in the injected YAPA context. Pass it on every call.
- **Task ownership:** a task belongs to the workspace whose work it is (`project-<name>`), not the session's workspace. Infer it from paths/repos, docs/spec, task or memory references, and an explicitly named project; ask if ambiguous. Follow-ups for another project are filed with `task_create` and an explicit `collection`; if an owning task is readable, read and merge into it first, and if it is not readable, create a new task in that owning project noting the likely overlap rather than blind-editing it or losing the requirement. Reads/claims in other workspaces stay permission-limited.
- **Unattended?** If no person is watching (a `/loop` run, or the user said so), pass `auto_only: true` to `task_next`: only tasks tagged `auto` are offered.
- **Parent scope:** a parent task (program or flow parent) is never claimed. To work one, pass its id as `parent` to `task_next`: it offers only the parent's children that no other session holds; claim them one at a time. Each completion names the next child or says which children other sessions hold. The parent completes by itself when its last child closes, with its children's evidence, so record evidence on every child you complete.

## The loop

Repeat until step 1 finds nothing to do.

1. **Pick.** Call `task_next` with `collection` and `claim: true` (plus `auto_only` when unattended). It claims the best task an agent may move for this session — accepting an available intake task first, claiming a verifying task in place, or claiming ready work — so teammates and your other sessions don't start it too.
   - It says nothing is ready and offers no cleanup: report the skipped summary it printed (who holds what, what waits on whom), call `waiting`, and stop.
   - It claimed a **cleanup item** (`cleanup:triage`, `cleanup:findings`, `cleanup:compaction`): do it (below), then release it with `lease` (action `release`, the key, the collection) and go to step 1.
   - A refusal names the holder: it already tried the next task; never retry in a loop.
2. **Understand.** Read the task (`task_list` with its `id`) and any memories it links (`memory_ids`, recall by id). If the records don't settle how to do it and the choice is a person's, don't guess: call `task_update` with `decision_needed` (`question`, at least two `options`, your `recommendation`, the `owner` if one person decides). The task keeps its stage and any claim while it waits on that decision (pause it if you need to free the claim); a ready task comes back to the queue once it is recorded. Tell the user if one is present, then go to step 1.
   - If the task's spec check does not conform to the active project spec or its gate is unresolved, don't proceed: report the gate and do not bypass it. A `human-decision` gate waits on its named decision; a spec-change gate waits on its spec-change batch (or legacy spec-change request); open a proactive need with `spec_request`, which adds a change item to the project's one open batch with one drafting owner at a time and a versioned review brief; a `spec-check` gate is retried by accepting an intake task (`status: ready`) or claiming a ready one, and a `spec-clarity` gate by refining the task's content in that call (a check that cannot admit the task leaves it in intake with its gate when accepting; on a claim, a non-admitting or unavailable assessment leaves it at its stage with the gate, except an unresolved human-decision gate or an unreadable project spec, which return it to intake with that gate). Do not mark a spec-change batch or request done to clear it; a human-approved revision is published only after a person approves it, which an agent cannot do for them. Spec-change work is tracked by the spec-change batch or request task itself: when the session will carry out the spec change, create needs through `spec_request` with the exact generated clause edits for every target clause (one edit per clause; the request is refused without `clause_edits`; View Diff applies them to the active spec with no agent run) rather than making a separate task for the same work, and the supervisor includes the batch/request task in the session's task context. A task already behind an open spec-change batch is not reassessed on claim or acceptance, so claiming it cannot create another change item; wait for the batch or withdraw the need. While a proposal is pending the batch's change set is frozen, so a new need must wait for the next batch or a regenerated proposal.
3. **Do it**, following the project's own rules for code, tests, commits and pushes. Before completing a code change, do every required step you can do; only steps a person alone can take may remain, named for that person. That includes applying the merged change locally (for example refresh or rebuild the installed copy). Do not hand an agent-doable step to the user or file it as a later task. A step only a person can take (sending a message to people, deleting, spending money, pushing where the project says only people push): create a task tagged `needs-human` (and `needs:<user>` when one person must) with the exact command or draft in its notes, and continue with what you can do.
4. **Close and record**, in one call: `task_complete` with
   - `learned`: what the task produced, each with a `kind`: findings (results, root causes, traps), decisions made (`status: accepted`), limitations (with `exit_criteria`), questions for others (with `owner`), ideas;
   - `follow_ups`: new tasks for the work it uncovered (tag them `auto` or `needs-human`).
   If the reply says nothing was recorded, consider once whether something should have been.
   New follow-ups start in `intake`. When their fields are clear, accept the ones you will work next into `ready` with `task_update` (giving `value`, `acceptance` and `size_hint` if missing); leave uncertain ones for review — the `ready-done` skill covers acceptance.
   Set aside instead of completing? `task_update` with `paused: true`, a reason and `blocked_next_actor` keeps its stage and releases the claim; status `ready` returns it to the ready queue. Pass the same `learned` and `follow_ups`.
   If the task turns out to be a duplicate or replaced by another, close it with `task_close` (resolution `duplicate` or `superseded`, with `duplicate_of`/`superseded_by`) or `cancelled` with a reason — never delete it.
5. `journal_append` one line about what you did, then go to step 1.

## Cleanup items

- `cleanup:triage`: for each untriaged open task, `task_update` its `tags` (pass the full list: tags are replaced): `auto` if a session can do all of it unattended, otherwise `needs-human`, plus `needs:<user>` when one person must take it.
- `cleanup:findings`: first run `yapa memory sweep-findings --collection <collection> --save <file>` (a dry run of your own findings), check its verdicts, and close the ones you agree with by `yapa memory sweep-findings --collection <collection> --apply --from <file>` (add `--ids a,b` to close only some). Then, for each open finding of yours left (`memory_list` with `kind: finding`, `status: open`; leave teammates' findings to them), decide what became of it and `memory_update` it to `resolved` with a `disposition` (decision, task or limitation, naming it in `disposition_ids`; or `no-action` with a `disposition_reason`). If that needs a person's call, record a needed decision instead.
- `cleanup:compaction`: `compaction_suggest`, write a summary per group, `compaction_apply`.

## Stop, and leave it for a person, when

- the next step is one only a person can take, and nothing else is ready;
- something would publish, delete or spend beyond what the project allows sessions to do.

Before stopping, finish or set aside what you hold (a claim left behind blocks others until it lapses), and print `waiting` so people see what is theirs.
