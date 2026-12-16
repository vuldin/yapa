# Tasks, claims, and what waits on people

## Task claims

Writes reach the remote seconds after they happen, but a status change is still an ordinary last-writer-wins write: two people could both mark the same task `in_progress` and neither would know. So setting a task to `in_progress` **claims** it first, through a lease on its id that is granted atomically: by the remote database, or by the direct PostgreSQL backend's coordination tables, in a shared collection, and by this machine in a local-only one (`private-*`, `local-*`, `global`) or with sync off (see [Local-only collections](#coordination-in-local-only-collections)):

- **Granted:** the status changes and is pushed at once. Teammates' task lists, session-start context and `task_next` show `claimed by you (this session) since 09:12 UTC`.
- **Refused:** someone else (or another of your own sessions) holds it. Nothing changes, and the reply names the holder and since when. For your own other session (after `--resume`, say), `task_update` with `reclaim: true` takes it over once you confirm.
- **Not shared** (a shared collection while offline or unavailable): the status changes locally and the reply says others may start it too. The claim is retried when sync is back; if someone claimed the task meanwhile, the next prompt says so.

The task document also carries a shared claim's holder, session and expiry in its `claim` metadata, synced with the task. Local views, including the DSH Session panel, read that local copy instead of asking the remote database or a remote/MCP reader; the coordination lease is still what grants and refuses a claim. The session heartbeat refreshes the carried expiry. An offline/unshared retry uses `claim_unshared`.

Completing, closing, blocking, resetting to pending or deleting the task releases the claim. The hooks renew this session's claims while it is active, and a claim lapses one TTL (2 h by default) after the session goes quiet. Its task then shows `no live claim` and is offered again by `task_next`. If another session takes a claim over, the next prompt says so.

Claiming a task also claims its **direct dependents**: if A blocks B, claiming A claims B as well (both tasks show in the claim list). Dependents keep their dependency ordering/blocked state; a dependent that is already in progress, closed, missing, or claimed elsewhere is left alone. The cascade is direct only, not recursive, and comes from the task's `blocks` list. The claim is the same lease a caller would get from claiming that dependent directly, so an ordinary refusal does not undo the successful claim on A.

`task_next` is the ready queue: pending tasks whose dependencies are complete and that nobody holds, best first (priority, due date, how many tasks each unblocks, age). A task's `claim_scope` (soft scope such as `repo:infra`) ranks it last while something overlapping is claimed. Scripts get the same through `yapa task list|next|claim|release|show` (JSON output; exit 0 done, 3 refused, 4 not shared). For resources that are not tasks, use bare leases (`lease` / `yapa coord`).

**Direct Postgres coordinates too.** The direct PostgreSQL backend creates the same `leases`, `lease_log` and `counters` tables on first use, so claims and task-id allocation are coordinated across sessions and machines sharing that database. These tables are separate from the remote database's schema migrations; no remote database is required.

## Closing tasks without deleting them

Finishing work is a completion: `task_complete` (or `task_update` with `status: complete`) writes `resolution: done`, sets `completed_at`, and keeps a recurring series going.

Work that ends without being done is **closed in place** with `task_close` (`yapa_task_close` in DSH, `yapa task close` on the CLI):

| `resolution` | means | required |
|---|---|---|
| `cancelled` | it was abandoned or is no longer needed | `reason` |
| `duplicate` | another task already covers it | `duplicate_of` (the task that stays) |
| `superseded` | another task replaces it | `superseded_by` (the task that replaces it) |

Closing keeps the task in history. It sets the same terminal status (`complete`), so older YAPA clients and every open view — `task_list`, `task_next`, `waiting` and session-start context — treat it as closed. It also records `resolution`, `closed_at`, `closed_by_session` / `closed_by_actor`, the link (`duplicate_of` / `superseded_by`), and any `close_reason` you supply. The task keeps its notes, tags, links and memories, and its claim is released. Closed tasks are hidden from `task_list` unless `include_complete` is true; listing or fetching one shows it as `closed (duplicate)` (or cancelled/superseded) with its link and reason.

Reopening a closed task with `task_update` (`status: pending`, `in_progress` or `blocked`) clears the closure fields, after which it is an ordinary open task again. Closing a recurring occurrence for a non-done reason creates no next occurrence; the series continues only if an open occurrence already exists after it.

Use closing instead of deleting for anything that ended for a reason. `task_delete` still permanently removes a task (in DSH it is gated by the approval prompt), but it is a last resort, not how duplicates are resolved. Close-as-duplicate is also how the capture and lifecycle helpers record a redundant task.

## Task creation dedupe

Every creation path — `task_create`/`yapa_task_create`, `task_complete` follow-ups, turn capture, and later the session supervisor — shares one duplicate check in core. Against the other **open** tasks in the same collection, a candidate matches when its normalized title is identical (case, punctuation and spacing ignored), or its title embedding is within `YAPA_CAPTURE_TASK_DEDUPE_DISTANCE` (default `0.05`) **and** the two titles share meaningful wording without differing numbers. The guard matters: "dep 0" and "dep 1", or "waits on (1)" and "(2)", have almost identical embeddings but are separate tasks; so are different cadence words and deliverables. Closed tasks never block new work, and archived copies are ignored.

When it matches, the create returns the existing task (`created: false` in the DSH/MCP result and `existing` with its id/title/match) instead of writing a copy; the tool reply says the task already exists. Pass `allow_duplicate: true` to create a genuinely separate task anyway. The check and write happen under one per-collection lock, so two sessions or processes creating the same work at the same time get one task, not two. Capture uses the same decision function before applying its per-turn cap, so known duplicates do not consume its task budget.

Creation dedupe is only the first line of defence: it catches the same work stated the same or almost the same way. Related-but-different work (the evaluation task and its "test on one feed" step) stays separate; when it turns out to be redundant, close it as a duplicate instead of deleting it.

## Automatic task supervision (DSH)

The DSH plugin runs a task supervisor for each session (on by default: the `yapa` row's `taskSupervisor` setting). It does not wait for the agent to remember the task tools:

- **A session task exists.** The supervisor adopts the first task the agent creates in the session and claims it when real work starts (a mutating file tool, shell tool, todo or goal). After a process restart it first resumes the session's existing live claim: if exactly one in-progress task is still claimed by this session, that task becomes the session task again — no prompt wording needs to match it. Otherwise it matches each direct human prompt against the collection's open tasks: when one task is clearly the one being continued — embedding distance under 0.45 and at least 0.15 ahead of the runner-up — that existing task is adopted and claimed, even if an earlier session created it. If there is no matched or agent-created task, a non-empty todo list or a created goal creates an umbrella/session task — titled from the goal or the first human prompt — and claims it. It never creates an umbrella merely from a mutating tool; a session with no plan still gets work-item tasks from turn capture.
- **Real work is claimed.** The session's primary task is claimed for the session when work begins; a mutating tool, todo list, goal or agent task update is the signal, and a prompt-matched task is claimed as soon as the match is made. The current active task and its claim are injected into the next prompt's YAPA context.
- **The ledger is filled from the turn.** The same per-turn auxiliary call that extracts memories and follow-ups now also returns work items: done, in progress or planned, with a certainty flag and a short evidence note. It receives the session's goal, latest todo list, this turn's tool activity, and the open tasks relevant to the session (ones it created plus the adopted primary), so existing work is referenced by `task_id` instead of duplicated. The supervisor applies these in core:
  - in-progress work is claimed by the session;
  - work marked done **and certain** is closed as done, with the evidence recorded as the close reason; completed work with no task becomes a closed ledger task (tagged `supervisor` and `ledger`);
  - work marked done without certainty stays open with a verification note;
  - planned work becomes an open task but is not claimed.
  It mutates tasks this session owns (`created_by_session`) and an existing task it explicitly adopted from the prompt (the matched primary), which is presented to the extractor as a session task; a matching task that was not adopted is left alone. It never deletes.
  The primary task is marked in that context, and the extractor returns a separate verdict for it (`done`, `certain`, `evidence`). A certain `done` closes the primary task itself, even when the turn's deliverable work items are sealed into separate ledger tasks; a doubtful verdict leaves it open.
- **Session end releases claims.** When the session ends, tasks the supervisor (or this session) left in progress are returned to pending with a note that the session ended, and the claim is released. Unfinished work therefore stays in the ready queue instead of dangling as `in_progress`.

The supervisor fails open: capture and follow-up work continue when the aux call or a task write fails. Turn off the DSH wiring with `taskSupervisor: false`; the core work-item extraction and the task tools remain available. Claude Code hooks do not pass tool/todo context or apply work items yet.

## Task-backlog reconciliation

The supervisor reacts to work in a session; it does not audit old open tasks. Reconciliation verifies the backlog against the current repository, tests and git history, and closes a task only with evidence.

- `task_next` offers a claimable `cleanup:reconcile` item when open tasks are not in progress or claimed and have never been reviewed, or were last reviewed more than `TASK_RECONCILE_AGE_DAYS` (default 14) days ago. The item carries a batch of up to `TASK_RECONCILE_BATCH` (default 10) task ids, oldest review first. The DSH `yapa_task_next` tool can target it with `cleanup_key: "cleanup:reconcile"`; without a key it is offered when nothing is ready, after triage.
- The `yapa-reconcile` skill is the procedure: read each task, verify what actually happened in the code, tests and git history, close only with concrete evidence (`task_complete` for done, `task_close` with resolution + link/reason for duplicate/superseded/cancelled), and leave doubtful or waiting tasks open (recording a decision or `needs-human` when a person must act).
- Every inspected task is marked reviewed, including tasks left open: `yapa_task_update` with `reviewed: true` stores `reviewed_at` (epoch seconds) and an optional `verified_commit`. Recently reviewed tasks leave the candidate batch until they age out again. Never delete a task during reconciliation.
- In DSH, a direct human message in a project workspace with open tasks ensures a weekly schedule exists for that collection (`YAPA task reconciliation: <collection>`; Mondays 09:00 local, targeting a new session in that workspace). The scheduled prompt tells the fresh session to use the skill and claim `cleanup:reconcile`; an active schedule for the collection is reused. Set `taskReconcileSchedule: false` to turn the schedule off; without the schedule service only the claimable item and skill remain.

## Recurring tasks

A task with a `recurrence_pattern` (`daily`, `weekly`, `monthly`, `quarterly` or `yearly`) repeats. Completing an occurrence creates the next one:

```
task_create  title: "file the quarterly report", recurrence_pattern: "quarterly", due: "March 31", notes: "figures, review, archive"
task_create  title: "set up the review", recurrence_pattern: "weekly", recurrence_interval: 2          # every two weeks, from today
task_complete id: alex-41
→ Completed task alex-41 → regenerated as alex-57 (recurring), due Wed, Jun 30, opens Wed, Jun 16
```

**The calendar slot is kept.** The first occurrence's due date is the series' anchor (`recurrence_anchor`), and the slots are the anchor plus k × `recurrence_interval` periods. Each occurrence remembers the slot it was scheduled for (`recurrence_slot`); moving its due date doesn't change that. The next occurrence is due at the first slot after the later of this occurrence's slot and now:
- Completed on time or early, the next one takes the following slot.
- Completed late, the series doesn't shift: a monthly task due on the 15th and done on the 20th comes back on the 15th of next month. Periods missed entirely are skipped, not piled up as overdue copies.
- Postponed, it still counts from its slot: a weekly review scheduled for Monday the 8th, moved to Wednesday the 10th and done that day, is followed by Monday the 15th. Moved past its next slot instead, to the 17th, and done then, it is followed by Monday the 22nd.
- Months, quarters and years count from the anchor's day of the month, clamped to the end of shorter months: a monthly series anchored on January 31 is due February 28 (29 in a leap year), March 31, April 30. The time of day is kept in the series' time zone (`recurrence_tz`, the zone of the machine that set the series up, kept when the series is re-anchored), across DST changes, so a teammate completing or changing it from another zone doesn't shift it.
- With no due date, a recurring task is due today, and today is its anchor.

**Upcoming occurrences stay out of the way.** An occurrence opens `lead_days` before the day it is due, at the start of that day; until then it is *upcoming*. `lead_days` defaults by pattern: daily 0 (open on its due day), weekly 2, monthly 7, quarterly 14, yearly 30. The default ignores the interval: a task every two months still opens 7 days ahead; pass `lead_days` to change it. Upcoming tasks are left out of `task_list`, session start and prompt context, the standup, `task_next` and `waiting`; the dashboard resource lists them under "Upcoming (7 days)" once they are due within a week. `task_list` says how many it left out; `include_upcoming: true` (`yapa task list --include-upcoming`) lists them with their due date and the day they open. The opening time is stored as `opens_at` whenever the due date or lead time is written, so a new `lead_days` takes effect at once, and the remote MCP server uses the same time. For a task without one (written by an older YAPA), the remote assumes an end-of-day due.

**Everyone sharing a collection should be on 1.19 or later before using the new patterns.** YAPA 1.18 and earlier completes a recurring task with its own, older rules: it only knows daily, weekly and monthly (a quarterly or yearly task it completes comes back due the same day), and it drops the interval, anchor, slot, lead time and series notes, so "every 2 weeks" comes back as plain weekly, without the template. Once 1.19 completes the next occurrence, the series picks up its pattern again from that occurrence's due date, but the interval and template are gone.

**Notes.** `recurrence_notes` is the series template: the notes as they were when recurrence was set. Each new occurrence starts with the template, not with what was added to the last one, so a closing note stays with the occurrence it was written on. `task_update` with `notes` changes only the current occurrence; `series_notes` replaces the template. A series created before 1.19 has no template: its next occurrence starts from the last one's notes, which become the template from then on.

**Links.** Every occurrence carries `recurrence_series` (the id of the series' first task) and, after the first, `previous_occurrence` (the one completed before it). A completed occurrence records `next_occurrence`, the one its completion created. `task_list` with an `id` shows all three.

**Each occurrence gets one successor**, made when it moves to complete: the successor is created first, then the completion is written. Its link back, `previous_occurrence`, is what counts; `next_occurrence` on the completed task is a pointer for reading.
- If the successor can't be created (the store is unavailable, say), nothing is written: the task stays open and completing it again is safe.
- If it was created but the completion couldn't be written, completing again finds it and creates no second one.
- On one machine an occurrence gets one successor: two sessions completing it at once create one, and reopening it and completing it again finds the one it has (also after sync re-keys either task). Two machines that complete the same shared occurrence before syncing can each create one; delete the extra.
- A task that is already complete never gets a successor, so a deleted successor stays deleted.
- When sync re-keys a task, the links and series id of your own tasks next to it in the collection follow the new id (pulled tasks naming the old id point at the remote task that has it and are left alone). A neighbour that can't be rewritten is logged and keeps a stale link.
- Occurrences completed before 1.19 aren't linked to their successors: reopening and completing one again can create a second occurrence (delete the extra).
- When the successor already existed, the reply says `next occurrence X (already created)` instead of "regenerated".

Only the series' open occurrence (its latest one that isn't complete) takes series changes: on any other, including an older one that was reopened, `task_update` with a series parameter is refused and names the open one. Reopening a completed occurrence with no open one after it makes it the open one.

**Changing a series** with `task_update`:
- `recurrence_pattern` makes a plain task recurring, or changes the period. Either way the series is re-anchored at the task's due date (today if it has none). A new pattern resets `recurrence_interval` to 1 and `lead_days` to the pattern's default unless you pass them.
- `recurrence_interval` re-anchors at the due date too; `lead_days` alone only changes when occurrences open.
- Changing just `due` moves this occurrence, not its slot: moved a few days earlier or later and completed, it is followed by the slot after the one it was scheduled for. To move the whole series, pass the pattern again with the new `due`.
- A change to `recurrence_interval`, `lead_days` or `series_notes` on a recurring task with no due date (one from before 1.19) gives it today as its due date and anchor.
- `status: complete` completes the task as `task_complete` does, with the other fields written first, so the series goes on.
- `is_recurring: false` stops the series too; `is_recurring: true` starts it again on the task's own pattern (refused when it has none).
- `recurrence_pattern: "none"` stops the series: the task stays, and completing it creates no next occurrence. It can't be combined with `recurrence_interval`, `lead_days` or `series_notes`. A recurring task can't lose its due date; stop the series first.
- An update that would be refused writes nothing: no claim is taken and no `decision_needed` decision is stored.
- Deleting an occurrence (`task_delete`) ends the series, since nothing is left to complete. Closing one for a non-done reason creates no successor either; the series continues only if an open occurrence already exists after it.

## Coordination in local-only collections

`private-*`, `local-*` and `global` never leave your machine, and every collection stays local while sync is off. Coordination works there too, served by this machine instead of the remote database, with the same rules and answers:

- **Claims** (`task_update` to `in_progress`, `task_next` with `claim`, `yapa task claim`): a second session is refused with the holder and since when, and a claim that lapsed is offered again by `task_next`.
- **Leases** (`lease`, `yapa coord acquire|heartbeat|release|list`): keys, scope overlap, TTLs, reclaim and takeovers behave as on the service. The hooks renew this session's local leases too.
- **Counters** (`counter_next`, `yapa coord counter-next`) never hand out a value twice, and **task ids** never repeat between sessions on this machine, online or not.

The state lives in `~/.local/share/yapa/coord/` (`YAPA_LOCAL_COORD_DIR`), one small file per collection, changed under a lock file that every YAPA process on the machine respects. A grant from this machine says `(this machine)`; `yapa coord` adds `"local": true` to its JSON. Shared collections with sync on still go to the service, and when it can't be reached their claims are "not shared", because a teammate may hold the work.

Turning sync on or off moves shared collections between the two: a lease taken on this machine while sync was off isn't known to the service after you turn sync on (and the reverse), so finish or release claims before switching. An `in_progress` task with no claim on record (one started before 1.10, or by an older YAPA process still running) is offered again only after it has been untouched for two hours.

## Findings, decisions and what waits on people

A memory can say what kind of knowledge it holds, so it can be listed, waited on and kept current:

| `kind` | statuses | for |
|---|---|---|
| `finding` | open, resolved (with a `disposition`: decision, task, limitation, or no-action and a reason) | a result, root cause, retraction or trap |
| `decision` | needed, proposed, accepted, superseded, rejected | a choice; `needed` (with `options`, a `recommendation` and the `owner` who decides) is one only a person can make |
| `limitation` | open, mitigated, accepted, closed (with `exit_criteria`) | something that can't be done yet |
| `question` | open, answered (with the `owner` who must answer) | a question for a person or another team |
| `idea` | proposed, adopted, dropped | a change nobody has committed to |

They are created and kept current in the normal course of work:
- **When work closes.** `task_complete` takes `learned` (typed memories linked to the task) and `follow_ups` (new tasks); the reply says when nothing was recorded. `task_update` with `decision_needed` records a choice only a person can make, and the task waits on it (pending, `waits_on`): `task_next` skips it until the decision is recorded, then offers it again by itself.
- **After each turn** (`response_capture`, on by default; always on in DSH). The aux model types what it captures, and it judges the open decisions, questions and findings the turn touches (those the session's task waits on or recorded, and those near the turn). When the person chose, answered or settled one, it is updated with a dated note, and the judge has to quote the words of the turn that settle it. Only an item's owner settles a decision that names one (record a decision for someone outside YAPA with `memory_update`), and a question for another YAPA user is answered only in that user's turn; a move the rules don't allow (a finding resolved without a disposition, reopening an item) is dropped.
- **By hand.** `memory_update` records a decision (`status: accepted`, the choice as `note`) or an answer.

### Tasks created by capture

The capture after each turn also looks for concrete follow-up work in what the
person and the assistant said. One turn starts at the human prompt and ends
when the assistant stops — it includes every tool call and file read in
between, so one response can surface several tasks. For each distinct action:

- An explicit request or commitment (the person asked for it, or committed to
  it) becomes a task tagged `auto` and `capture`: the normal ready queue may
  work it.
- An observed defect or idea the assistant merely surfaced becomes
  `needs-human` and `capture`, so it appears in `waiting` but `task_next`
  does not start it before triage.
- The title is imperative and specific, the notes carry the source session and
  turn, and the source memory is named when one was stored.

The shared creation dedupe (see [Task creation dedupe](#task-creation-dedupe))
catches the same issue mentioned twice, so it becomes one task. Capture creates at most
`YAPA_CAPTURE_MAX_TASKS` (5) tasks per turn as a circuit breaker; any overflow
is stored as a `capture-backlog` note instead of being silently dropped. Turn
the behavior off with `YAPA_CAPTURE_TASKS_ENABLED=false` (DSH:
`captureTasksEnabled`).

`waiting` (and `yapa waiting`) lists everything waiting on people; session start lists what waits on you. An `owner` is matched to a YAPA user case-insensitively (an email address by the part before the `@`); an owner who is no YAPA user (a customer, another team) is someone to ask, so the item waits on whoever recorded it (`for josh, ask Dana`). Triage tags on tasks: `auto` (an unattended session may do all of it), `needs-human` (a step only a person takes), `needs:<user>`; `task_next` never offers `needs-human` tasks, and `auto_only` offers only `auto` ones. When nothing is ready it offers cleanup items (`cleanup:triage`, `cleanup:findings`, `cleanup:compaction`, `cleanup:reconcile`), each claimable like a task; `cleanup:findings` also shows beside ready tasks once a collection holds `FINDINGS_CLEANUP_THRESHOLD` (default 20) of your open findings older than two days with no disposition. `yapa memory sweep-findings --collection C --save FILE` lists the ones that are only progress notes or superseded by a newer finding, decision or limitation, and `--apply --from FILE` resolves exactly that list as no-action once you've checked it. The `/yapa:work` skill runs the loop: take the next task, do it, record what it produced, complete it, repeat; its `cleanup:reconcile` step uses the `yapa-reconcile` skill.

Projects that keep their records elsewhere can publish the ones that matter to these views with `yapa memory put --ref <key>` (created once, updated in place afterwards); `yapa memory list` reads them back as JSON. Mark such a collection (`yapa scope records-elsewhere add C`) and only the published items are typed there; see [Projects with their own records](collections.md#projects-with-their-own-records).
