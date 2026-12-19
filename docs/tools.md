# Tools and hooks

## Tools

The table below lists the **MCP** tool names. The DSH bundle has the same
tools with a `yapa_` prefix (`memory_recall` → `yapa_memory_recall`), plus
`yapa_status` and the maintenance tools below, and
minus `lease`, `counter_next`, `setup_instructions` and `uninstall`: 39 with
tasks enabled. Task tools, including `yapa_project_spec`, are hidden when
tasks are disabled. See [dsh-parity.md](dsh-parity.md) for the full matrix.

A write that omits `collection` uses the session's detected collection (the
Claude Code project folder or DSH workspace, through the [folder
rules](collections.md#folder-rules)). Pass `collection` to put a memory or
task in another scope.

| Tool | Description |
|------|-------------|
| `setup_instructions` | Generate behavioral instructions for CLAUDE.md / AGENTS.md |
| `memory_store` | Store memory with content, tags, salience, sector, collection, `pinned`; optionally typed (`kind`: finding, decision, limitation, question, idea, with status, owner, options, links; see [Findings, decisions and what waits on people](tasks.md#findings-decisions-and-what-waits-on-people)) |
| `memory_update` | Change a memory in place: status, owner, links, a dated note (records a decision, answers a question, resolves a finding); `salience`, `pinned`, `outdated` (a reason, with optional `replaced_by`) to demote a wrong or outdated memory, or `restore` to un-archive it or clear the outdated state |
| `memory_recall` | Semantic search ranked by distance + salience, with optional collection/tag filters |
| `memory_forget` | Delete memory by ID. A session summary not harvested yet needs `force: true` (`task_delete` refuses one) ([Session summaries](memory.md#session-summaries)) |
| `memory_list` | List memories with metadata filters (tag, sector, kind, status, owner); `include_archived` lists archived ones too |
| `waiting` | Everything waiting on a person: decisions to make, questions to answer, steps only a person can take, blocked tasks (default: what waits on you) |
| `compaction_suggest` | Group similar non-archived memories for rolling-summary consolidation |
| `compaction_apply` | Replace a group with a summary memory and archive the originals |
| `journal_append` | Append a one-line draft entry to the current session's journal |
| `journal_consolidate` | Roll session drafts into a single `journal`-tagged memory at session end |
| `janitor_now` | Run the contradiction janitor now: resolve near-duplicate pairs of your memories (archive duplicates, supersede stale memories, keep distinct facts). It also runs daily ([The janitor](memory.md#the-janitor)) |
| `project_spec` | Read the active project spec revision for a collection: revision identity and provenance, each clause's id, title, authority and body, the parsed `yapa-rules` (or a rules error), and the full content; read-only. Also `yapa_project_spec` in DSH and `yapa spec show [--collection C]` in the CLI (`--text` prints the readable form) |
| `task_create` | Create task with title, priority, due date, tags, collection. Without an explicit `collection`, routes the target workspace from the request and referenced repositories/files (never merely the session folder), shows the chosen workspace in the result, and asks the user when the request names more than one workspace ([workspaces, routing and access](tasks.md#workspaces-routing-and-access)). New tasks start `proposed` (intake) with suggested `value`, `acceptance` and `size_hint` filled when omitted (aux LLM with deterministic fallback; explicit fields preserved), ready to review and accept in the task card; pass `status: pending` with those fields to start ready ([intake gate](tasks.md#intake-and-definition-of-ready)). With an active project spec, creation records a spec check when trustworthy and gates non-conforming work with the named spec gate; a ready request that does not conform is stored as proposed ([project specifications and admission](tasks.md#project-specifications-and-task-admission)). `task_type: experiment` adds `hypothesis`, `discard_criteria` and an outcome recorded at completion ([experiments](tasks.md#experiments-and-spikes)). `program: true` marks a workstream parent tracker ([program parents](tasks.md#program-parents)). `recurrence_pattern` (`daily`, `weekly`, `monthly`, `quarterly`, `yearly`), `recurrence_interval` and `lead_days` make it [recurring](tasks.md#recurring-tasks). Returns an existing open task or close candidates instead of making a near-copy unless `allow_duplicate: true` ([creation dedupe](tasks.md#task-creation-dedupe)) |
| `task_list` | List tasks with filters; pass `id` for a single task with full detail (notes, dependencies, recurrence). Open task rows and detail include the spec revision, check outcome/clauses, admission gate and next actor, and spec-change request metadata. Closed tasks (cancelled/duplicate/superseded) are hidden unless `include_complete`, and show their resolution; recurring occurrences that haven't opened yet are left out (and counted) unless `include_upcoming` |
| `task_audit` | Read-only task-accuracy audit for a collection (`yapa task audit --collection C --md`; DSH `yapa_task_audit`): proposed intake age, overdue review, tasks missing definition of ready, duplicate open titles, missing dependency references and decision-like titles. Lists the task ids behind each drift class |
| `task_update` | Update task fields (including renaming via `title`); accept a `proposed` task by setting `status: pending` with `value`, `acceptance` and `size_hint`, which also requires a current conforming spec check when the collection has an active spec; `status: in_progress` claims a task in a shared collection and, for a pending task whose spec check is missing, stale or non-conforming, runs a fresh check before deciding the claim (see [Task claims](tasks.md#task-claims) and [Project specifications and task admission](tasks.md#project-specifications-and-task-admission)); the claim checks workspace access and raises the host approval prompt when worktree files or git metadata are not writable ([workspaces, routing and access](tasks.md#workspaces-routing-and-access)); move finished work to `status: verifying` (claims it and counts as WIP); pass `evidence` for the [definition of done](tasks.md#verification-and-definition-of-done); experiment fields include `task_type`, `hypothesis`, `discard_criteria` and `outcome` ([experiments](tasks.md#experiments-and-spikes)); `decision_needed` records a person's choice the task then waits on; `learned` / `follow_ups` record what it produced; `recurrence_pattern` (or `none`), `recurrence_interval`, `lead_days` and `series_notes` set, change or stop [recurrence](tasks.md#recurring-tasks); `status: complete` completes the task as `task_complete` does |
| `task_next` | The ready queue for a collection: what to start next (skipping `proposed` intake, pending tasks behind a human-next spec gate, `verifying` tasks awaiting evidence, tasks that wait on an open decision or need a person, and recurring occurrences that haven't opened yet), why other tasks were skipped (including the spec check and gate), cleanup items when nothing is ready; a pending task that needs a spec check is surfaced and `claim: true` runs the check before admitting it; a claim also checks workspace access and asks the host approval prompt when the worktree files/git metadata are not writable ([workspaces, routing and access](tasks.md#workspaces-routing-and-access)); `auto_only` for unattended work. `queue: "verification"` reads the separate verification queue of unclaimed `verifying` tasks and claims them without leaving `verifying`. `parent` scopes the queue to one parent task's open children that no other session holds (parents themselves are never claimed) |
| `task_complete` | Mark done; a recurring task's next occurrence is created in its calendar slot, and the reply gives its due date and the day it opens; `learned` (typed memories linked to the task), `follow_ups` (new tasks), `evidence` (the acceptance check) and, for experiments, `outcome` (`adopt`/`reject`/`learned`, required) record what it produced in the same call. Warns without `verifying` + evidence by default; strict mode refuses |
| `task_integrate` | Run the task's session worktree through the project integration lifecycle: commit, push, open a PR (optional `body`), evaluate gates (the task's spec check, `tests_passed`, `review_passed`, conflicts, protected paths and the active project's `yapa-rules`; command rules run in the worktree and results are recorded on the task), merge when the project policy allows an agent merge, and verify the merge commit on the remote base branch. Records merged PR/merge-commit evidence, or blocks the task with `needs-human` and a reason. A task with unmerged integration cannot complete |
| `task_close` | Close without completing: `resolution` `cancelled` (needs `reason`; this is how a `proposed` intake task is refused), `duplicate` (needs `duplicate_of`) or `superseded` (needs `superseded_by`). Keeps the task in history, records the resolution/actor/reason and link, releases the claim; reopening clears it. See [Closing tasks](tasks.md#closing-tasks-without-deleting-them) |
| `task_delete` | Remove a task permanently (DSH asks for approval). Use `task_close` for duplicates or abandoned work — deleting erases history |
| `task_search` | Semantic search across tasks |
| `task_add_dependency` | Add depends-on/blocks relationship. When `task_id` is a workstream program parent, the target is attached as an implementation child through the flow attachment path (wires the final children and moves plan → execute) |
| `task_remove_dependency` | Remove a depends-on/blocks relationship (both sides, dangling edges too) |
| `lease` | Bare leases for non-task resources (on the remote database in a shared collection, on this machine in a local-only one or with sync off): `acquire` / `heartbeat` / `release` / `list` (also `yapa coord`) |
| `counter_next` | Next value of a shared counter (ids that must not collide across people) |
| `collection_list` | List all collections with doc counts |
| `scope` | This machine's [folder rules](collections.md#folder-rules): `show` them and what they mean for this session's folder, or change one (`add_root`, `remove_root`, `add_customer`, `remove_customer`, `map`, `unmap`, `add_records_elsewhere`, `remove_records_elsewhere`), only when the user asks |
| `collection_create` | Create a new collection (a new shared one only from a project scope; see [folder rules](collections.md#folder-rules)) |
| `collection_merge` | Move every document of one collection into another (ids and metadata kept, synced as a move), then remove the empty source |
| `collection_delete` | Remove a collection from this machine (`scope: "local"`, the default: a shared one stays with teammates, everything only this machine has is pushed first, and writes to it are refused until `sync subscribe` follows it again), or delete your documents in it for everyone (`scope: "everyone"`, needs `confirm: "<name>"`). A non-empty collection with no other copy (local-only, or sync off) needs `confirm` too. Not a merge |
| `trash` | Deleted documents: `list` them, `restore` your own on the remote database, `keep` a copy someone else deleted, or `purge` one of yours for good (a leaked secret; a session summary not harvested yet needs `force: true`); see [Deleting, restoring and purging](sync.md#deleting-restoring-and-purging) |
| `decay_sweep` | Manually trigger salience decay |
| `sync` | Sync control via `action`: `status` (health, last pull, pending), `now` (push+pull cycle), `collections` (remote list + subscriptions), `subscribe` / `unsubscribe` (local data preserved); the DSH tool also takes `repush` (`collection`, `dryRun`, `allowUnharvested`) |
| `uninstall` | Remove YAPA from your system |

### DSH-only maintenance tools

These close the gap with the Claude Code CLI; the MCP server and CLI expose
the same operations as commands instead of tools.

| DSH tool | Description |
|---|---|
| `yapa_capture_status` | Capture health over 1–14 days: turns judged, memories stored, items settled, failures by stage, last error, and session summaries not harvested yet (`yapa capture status`) |
| `yapa_memory_expire` | Preview (`dryRun` default) or apply age-based archiving of old, low-salience notes (`yapa memory expire`) |
| `yapa_memory_harvest_summaries` | Dry-run/save, then apply a reviewed harvest plan (`save` / `from`), or harvest directly with `apply: true` (`yapa memory harvest-summaries`) |
| `yapa_memory_sweep_findings` | Judge open findings for progress-note/superseded verdicts; `save` → `from`, or `apply: true` (`yapa memory sweep-findings`) |
| `yapa_janitor_status` | Last janitor run, next due, interval and max-pairs (`yapa janitor status`; `yapa_janitor_now` runs it) |
| `yapa_impact_digest` | Compare the last N days of the local impact ledger with the previous equal window and flag regressions (`yapa impact --digest`, `--md` or `--json`) |

## Always-on hooks (Claude Code)

> Under the DSH plugin this section does not apply: recall and task surfacing
> are built into the turn seam (`agent/pre-step`) with nothing to register —
> see `packages/dsh/architecture.md`. Cursor and OpenCode have no hooks.

The `yapa` CLI (`plugin/dist/yapa.mjs`, or `packages/mcp/dist/cli/index.js`)
implements YAPA's Claude Code hooks. The plugin registers them automatically;
`yapa hooks install` registers the same set for `claude mcp add` installs.

| Hook | What it does |
|------|--------------|
| `SessionStart` | Detects scope from Claude Code's project folder (`CLAUDE_PROJECT_DIR`, else the hook's folder) and the [folder rules](collections.md#folder-rules), adds an automatic workspace scope when none covers it, pulls teammates' latest writes for that collection, injects open tasks + what waits on you (decisions, questions, person-only steps, across collections) + top memories + compaction candidates, kept under Claude Code's 10,000-character limit for hook context (`YAPA_SESSION_START_MAX_CHARS`, default 9,000; crowded sections shrink to fewer items or a pointer, and the top memories and compaction candidates can drop out). The standing rules are the MCP server's instructions, not part of this. Re-injects after context compaction (`source: compact`). Rolls up journal drafts left by crashed sessions. |
| `UserPromptSubmit` | Pulls the active collection from the shared DB (bounded by `YAPA_HOOK_PULL_TIMEOUT_MS`, fail-open), then injects the top 3 recall matches for the prompt. A match already shown earlier in the session is listed by id with a 60-character preview. An edited one is shown again, ending with the edit; a compaction or `/clear` shows everything in full again, and a resume keeps the list. Teammates' items are marked `by <user>`; hits from other collections `from <collection>`. It also resumes the session's live claim or adopts an open task named with a continuation cue or one strong semantic match, and injects the active task and claim. |
| `PostToolUse` | Feeds the session task supervisor: records this turn's tool activity (name, short summary, ok/failed), reads `TodoWrite` input as the current todo list, and watches YAPA task tools plus mutating/shell tools. An active todo list creates and claims a supervisor umbrella when there is no primary task; a task created or selected by the agent becomes primary and is claimed on the next work tool. See [Automatic task supervision](tasks.md#automatic-task-supervision). |
| `Stop` (async) | Unless `YAPA_RESPONSE_CAPTURE=false`: judges the finished turn (the buffered prompt + Claude Code's `last_assistant_message`) with an aux model: it stores durable findings as `auto-capture` memories (salience ≤ 2.0, deduplicated, typed when they are a finding, a decision made, a limitation, a question or an idea, except in a collection that [keeps its records elsewhere](collections.md#projects-with-their-own-records), and linked to the task the session holds), and it records what the turn settles in the open items it touches (a person's choice on a needed decision, an answer to a question, a finding's disposition), so a task waiting on a decision comes back by itself. It also passes the session supervisor context (todos, tool trace, session tasks, flow) to the shared extractor and applies its work items through `applyWorkItems`: completed certain work closes, in-progress work is claimed, planned work stays proposed intake. Uses `claude -p --model haiku` when no curation API key is configured, so subscription users need no key. The result shows as a one-line notice on the next prompt. |
| `PostCompact` (async) | Stores Claude Code's compaction summary as an episodic `compaction` memory on this machine, so it outlives the context window, then harvests its durable facts into ordinary memories that sync (within four minutes; the rest is retried hourly). The raw summary never syncs unless `YAPA_SYNC_SESSION_SUMMARIES`. Recall and session start's top memories leave these summaries out unless asked (`memory_recall` with `include_sessions: true`), and they don't count toward memory compaction. See [Session summaries](memory.md#session-summaries). |
| `SessionEnd` | Releases the session's task claims and returns unfinished supervisor-owned work to pending with a note, then cleans up the session's hook state except the list of recall hits already shown, which a resume needs (lists older than a week are swept at startup). Journal consolidation and the final sync push happen in the MCP server's own shutdown (it owns the journal session); released task writes are pushed right away when sync is on. |

Every hook fails open: on error it emits `{}` and the session continues.
