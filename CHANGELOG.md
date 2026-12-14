# Changelog

## 1.24.0 (2026-12-14)

Tasks gain a lifecycle (close without deleting, dedupe on create) and the DSH
plugin supervises each session's work. The DSH Session panel gets a YAPA
section, workspaces map themselves to project scopes, direct PostgreSQL
collections coordinate claims, and due-date reminders work again with current
DSH schedule tools.

**Upgrading:** update and restart DSH (or every open Claude Code session).
There is no schema change; existing tasks, memories and scope rules remain.
Automatic workspace mappings are written to `scope.json` on first use, and
explicit rules still win. DSH's task supervisor and weekly reconciliation
schedule are on by default (`taskSupervisor`, `taskReconcileSchedule`).

### Features
- **Close tasks without deleting them.** `task_close` closes work in place as
  `cancelled`, `duplicate` or `superseded`, with a reason and a link to the
  surviving/replacement task. History, notes, tags and links are kept, claims
  are released, and closed tasks are hidden from open views unless
  `include_complete`; reopening clears the closure. `task_complete` records
  `resolution: done`.
- **No silent duplicate tasks.** Creating a task returns an existing open task
  when its normalized title matches or its wording is near-identical; pass
  `allow_duplicate` for genuinely separate work. The check runs atomically
  across sessions and paths, and skips explicit `exactCollection` writes. The
  default similarity distance is now `0.05`.
- **Task claims that travel with the task.** A granted claim's holder, session
  and expiry are written to the task's `claim` metadata and synced with it, so
  local views such as the DSH panel show the claim without asking a remote
  service. Offline claims use `claim_unshared`; expired local claims show as
  open. Claiming a task also claims its direct `blocks` dependents.
- **Direct PostgreSQL coordination.** The direct PostgreSQL backend creates
  `leases`, `lease_log` and `counters` tables on first use, giving shared
  collections atomic task claims and task-id allocation without the sync
  service.
- **DSH task supervision.** The DSH plugin tracks each session's task
  automatically (on by default): adopts or creates the session task, claims it
  when work starts, turns the turn's work items into claimed, closed or planned
  tasks, closes only certain completions with evidence, records completed
  untracked work as closed ledger tasks, leaves doubtful work open, and
  releases unfinished claims at session end. Turn off with
  `taskSupervisor: false`; it fails open and never deletes. Claude Code hooks
  do not pass tool/todo context or apply work items yet.
- **Task-backlog reconciliation.** `task_next` offers a claimable
  `cleanup:reconcile` batch of unreviewed or aged open tasks; the
  `yapa-reconcile` skill verifies them against code, tests and git history,
  closes only with evidence, and marks each inspected task reviewed
  (`reviewed_at`, optional `verified_commit`). DSH also ensures a weekly audit
  schedule per project workspace, titled
  `YAPA task reconciliation: <collection>`; set `taskReconcileSchedule: false`
  to turn it off.
- **DSH Session panel YAPA section.** The bundle's client half adds
  version/release-hint, sync/remote, collection, capture-health and task status
  to the DSH Session panel, with this session's claimed tasks and up to 12
  unclaimed open tasks behind a toggle. It reads local data via
  `GET /api/yapa.status`; 30-second polling plus focus/visibility refresh,
  English and Chinese copy. Set `remoteName` on the DSH row to name the remote.
- **Automatic workspace scopes.** Claude Code project folders and DSH
  workspaces auto-map to `project-{folder name}` on first use when no rule
  covers them; DSH's `<Documents>/deepseek-harness/default-workspace` maps to
  `global` instead. Home, filesystem roots, hidden folders and invalid names
  stay `global`; explicit rules win, and mapping a folder to `global` opts out.
  New shared collections can be created from a project-mapped collection.

### Fixes
- **Due-date DSH reminders work again.** The schedule bridge now calls the
  current `schedule_create` tool with `title`, `prompt`, a one-time `rrule` at
  the task's due time, and `target: 'this_session'`, instead of the obsolete
  `{ prompt, at }` arguments that failed with `INVALID_ARGS`.
- **Expired local claims stay open.** Expired claim metadata no longer hides an
  `in_progress` task from the open group, and legacy held markers still work.
- **Claim metadata is cleared correctly.** A status change that does not grant
  a shared claim removes the task's `claim` metadata, and offline/unshared
  retries are tracked separately.
- **Closed task handling in memory and recurrence.** Expiry, trash and
  recurring-task paths treat cancelled/duplicate/superseded closures as
  terminal like completions.

### Configuration
- `YAPA_TASK_RECONCILE_AGE_DAYS` (default `14`),
  `YAPA_TASK_RECONCILE_BATCH` (default `10`).
- `YAPA_CAPTURE_TASK_DEDUPE_DISTANCE` default is now `0.05` (was `0.20`).
- DSH row options: `taskSupervisor` (default on), `taskReconcileSchedule`
  (default on), `remoteName`.

## 1.23.0 (2026-12-13)

Automatic curation: the findings backlog and memory compaction now run as
background jobs, and the capture after each turn can create tasks from
concrete follow-ups.

**Upgrading:** update and restart DSH (or every open Claude Code session).
All three jobs are on by default. There is no schema change; archived
memories remain restorable with `memory_update` `restore: true`.

### Features
- **Daily findings sweep.** A background job judges your open findings older
  than two days and closes only the ones the curation model calls progress
  notes or superseded by a newer finding, decision or limitation. `keep`
  findings stay open, and the manual `yapa memory sweep-findings` /
  `yapa_memory_sweep_findings` review path is unchanged.
- **Automatic memory compaction.** When a collection is over
  `YAPA_COMPACTION_THRESHOLD`, the daily job asks the aux model for a rolling
  summary of one suggested group and archives its members behind it. Typed,
  pinned, read-only and unharvested memories are never folded; every archived
  member can be restored.
- **Tasks from capture.** The turn extractor now returns concrete follow-ups
  in the same aux call. Explicit requests and commitments become `auto`
  tasks, observed defects and ideas become `needs-human` tasks, and the
  caller dedupes against existing open tasks. The per-turn cap is 5 by
  default; overflow is kept as a `capture-backlog` note instead of being
  dropped. Works under DSH and the Claude Code Stop hook.
- **Maintenance status.** `yapa_capture_status` (`yapa capture status`) now
  reports the last findings sweep and auto-compaction run.

### Fixes
- **Claude Code capture parity.** The Stop hook now passes the task-capture
  options, so tasks from capture are created there as well as under DSH.

### Configuration
- `YAPA_FINDINGS_SWEEP_ENABLED` (on), `YAPA_FINDINGS_SWEEP_INTERVAL_MS`
  (24 h), `YAPA_FINDINGS_SWEEP_MIN_AGE_DAYS` (2),
  `YAPA_FINDINGS_SWEEP_MAX_FINDINGS` (20).
- `YAPA_COMPACTION_AUTO_ENABLED` (on), `YAPA_COMPACTION_AUTO_INTERVAL_MS`
  (24 h), `YAPA_COMPACTION_AUTO_MAX_GROUPS` (1).
- `YAPA_CAPTURE_TASKS_ENABLED` (on), `YAPA_CAPTURE_MAX_TASKS` (5),
  `YAPA_CAPTURE_TASK_DEDUPE_DISTANCE` (0.20). DSH exposes the same switches
  as `findingsSweepEnabled`, `autoCompaction`, `captureTasksEnabled` and
  `captureMaxTasks`.

### Packaging
- The bundled DSH tarball is built CPU-only: onnxruntime's optional GPU
  provider libraries are removed, keeping it at the same ~152 MB shape as
  1.22.0. `npm run release:assets -- X.Y.Z` builds both assets, verifies
  `bundledDependencies`, and fails on a leaked provider library or an
  oversized bundle.

## 1.22.1 (2026-12-13)

Fixes two DeepSeek Harness defects found in 1.22.0 and closes the DSH/MCP parity gaps from the same audit.

**Upgrading:** update to 1.22.1 and restart DSH. `@vuldin/yapa@1.22.0` should not be used for DSH task coordination. There is no schema change.

### Fixes
- **`yapa_collection_list` no longer fails DSH output validation.** The tool's result exposes `name` and `documentCount`; the internal collection id no longer leaks into the validated output.
- **DSH task claims use the DSH session id.** The task tools now pass `exec.agent.id` to `updateTask`, `completeTask`, `requestDecision`, `nextTasks` and `deleteTask`, instead of falling back to `deviceId:pid`. Concurrent DSH sessions in one process no longer share a claim identity, and `yapa_task_next` names this session or the other session correctly.
- **Session holders are compared sanitized.** `describeHolder` normalizes the caller's session id the same way claim storage does, so a session id with a non-safe character is recognized as this session.
- **DSH/MCP parity.** `yapa_task_update` exposes `reclaim` and `claim_scope`; `yapa_task_next` exposes `include_cleanup` and `limit`; the `learned` field description explains the finding `disposition` requirement.

## 1.22.0 (2026-12-13)

YAPA installs in the DeepSeek Harness as a first-class npm bundle, `@vuldin/yapa`. The bundle inserts its own `yapa` row, ships display metadata, targets DSH 0.3, and adds the maintenance tools that bring the DSH surface to parity with the Claude Code CLI. Aux-LLM capture no longer loses turns to a reasoning budget.

**Upgrading:** DSH users install `@vuldin/yapa` once it is published (or the bundled release tarball now) and restart. On a clean profile, approve the `onnxruntime-node` and `protobufjs` build scripts (`allowBuilds` in the profile's `pnpm-workspace.yaml`) before `dsh plugin add`, or use the tarball, which needs no build scripts. The old local `yapa-dsh` link is retired. Claude Code users update and restart as usual. There is no schema change.

### Features
- **A first-class DSH bundle.**
  - `packages/dsh` is `@vuldin/yapa`: it declares `dsh.bundle.patch`, inserts its own `cordis.patch.yml` row, pins `engines.dsh: ^0.3.0-rc.1`, and ships locale metadata, an icon, and a detail page.
  - Install with `dsh plugin add @vuldin/yapa`; the bundle owns the `yapa` row, so the profile patch is not edited by hand.
  - A release tarball bundles the runtime dependencies, so a clean profile needs no build-script approval.
- **DSH 0.3 support.** The removed settings namespace is replaced by the row's config and the native configuration form; approval policy comes from `ctx.approval.overrideOf`; injected messages declare `yapa`/`aux` source kinds; the schedule bridge uses the batch `ctx.tools.execute`. The bundle inlines `@yapa/core`, so it has no unpublished workspace dependency.
- **DSH tool parity with the Claude Code CLI.**
  - `yapa_capture_status`, `yapa_memory_expire`, `yapa_memory_harvest_summaries` (with `save`/`from` review), `yapa_memory_sweep_findings` (with `save`/`from`), and `yapa_janitor_status`.
  - `yapa_sync` gains the `repush` action; `yapa-work`'s `cleanup:findings` uses the native sweep.

### Fixes
- Aux-LLM calls default to `reasoningEffort: off` (overridable with `auxReasoningEffort`), use an 8,192-token output cap, and name the finish reason. A reasoning budget could previously consume the cap and leave no text or truncated extractor JSON.
- `yapa capture status` and the DSH `yapa_capture_status` label the failure counters as cumulative and always print `Status: OK` or `Status: FAILING`.
- API keys and `syncDatabaseUrl` are marked secret in the configuration schema.

## 1.21.0 (2026-12-04)

Session summaries now stay on your machine, and the facts in them become ordinary memories that sync. A context-compaction summary holds your own messages, local file paths and tool errors, and it also holds facts that the capture after each turn never sees. YAPA now reads each new summary, keeps what lasts, and makes sure no summary is removed before that is done. `yapa sync repush` sends your shared data to a new remote.

**Upgrading:** update the plugin and restart every open Claude Code session. A session still running an older version keeps syncing raw summaries. There's no schema change.
- Session summaries you already have are not harvested automatically. They wait for you to review them once, and nothing removes them meanwhile. Session start tells you how many are waiting. To review them:
  1. Run `yapa memory harvest-summaries --save review.json`.
  2. Check the file: edit or delete the entries you don't want to keep.
  3. Run `yapa memory harvest-summaries --apply --from review.json`. Every summary listed in the file counts as reviewed, even one where you deleted every entry.

  Run `yapa memory harvest-summaries --apply` to keep everything it finds without reviewing. To have the background job work through them instead, set `summary_harvest_backlog` to `auto` (`YAPA_SUMMARY_HARVEST_BACKLOG=auto`).
- Summaries that older versions already synced stay on the remote as they are; nothing deletes them.

### Features
- **Session summaries stay local.** They no longer sync to the team remote. Turn on the `sync_session_summaries` option (`YAPA_SYNC_SESSION_SUMMARIES=true`) to keep syncing them.
- **Their facts are kept as memories.**
  - After each compaction, YAPA reads the new summary with a small model and stores its lasting facts as ordinary memories, which sync: root causes, settings, decisions, commitments and their owners.
  - Facts you already have are skipped, and a changed fact replaces the old one.
  - Harvested memories say where they came from (`source: summary-harvest`, `harvested_from`).
  - If harvesting doesn't finish, an hourly background job retries it, up to 5 summaries a run. DSH does the same.
  - Turn it off with `summary_harvest_enabled` (`YAPA_SUMMARY_HARVEST_ENABLED=false`).
- **No summary is lost before it is harvested.** Retention, expiry, compaction, the janitor, the trash sweep, purge, collection delete and deletes pulled from the remote leave an unharvested summary alone. Deleting one with `memory_forget` needs `force`.
- **`yapa capture status`, `sync status` and session start** tell you how many summaries are waiting, and why.
- **`yapa memory harvest-summaries`** previews what would be kept from your summaries.
  - `--save FILE` lets you review and edit the list, and `--apply --from FILE` keeps exactly what the file says.
  - Entries you keep are stored as written, nothing is replaced unless the entry says so, and no model is asked.
  - Reviewing is safe to repeat: the same fact found in several summaries is stored once, and applying the same file again never stores an entry twice.
- **`yapa sync repush`** sends everything of yours in shared collections to a new remote after you switch, or after your remote is reset. `--dry-run` shows what it would send. It refuses while any summary is unharvested. A teammate's document you edited is pushed only once the remote has that teammate's copy, so it is never added under your name; `sync status` lists any that are waiting.

### Fixes
- Push no longer stalls when a collection holds many documents it can't send: it leaves those out before applying its batch limit.
- Summaries saved by older versions with only their tags are now recognised as summaries.
- The sync service no longer refuses memories in which a password or token is set to a templated placeholder such as `${secrets.NAME}` or `{{.Values.password}}`. Memories already refused this way sync once the service is redeployed.

## 1.20.0 (2026-11-23)

Memories now leave when they stop mattering and stay when you say so. You can set a memory's salience after storing it, pin it so it never fades, and restore one that was archived. Your own notes that go unused for 180 days are archived by the daily sweep. The duplicate janitor now runs once a day in Claude Code too, and only ever changes your own memories.

**Upgrading:** update the plugin and restart Claude Code. There's no schema change. Two things start running on their own after the update:
- **Expiry.** The first daily sweep archives your own ordinary notes that nobody has recalled or changed for 180 days and that have faded below salience 0.2. They aren't deleted. Run `yapa memory expire` before restarting to see what it will take. `memory_update` with `restore: true` brings any of them back, and pinning keeps a memory as it is. Set `YAPA_MEMORY_EXPIRY_DAYS=0` to turn expiry off.
- **The janitor.** Once a day it judges up to 20 pairs of your near-duplicate memories with Haiku, through `claude -p` when there's no API key. A large store takes a couple of weeks to work through its backlog. Turn it off with the `janitor_enabled` plugin option.

Archiving syncs, so teammates on any version stop seeing what you archived. Only clients on 1.20 run expiry and the janitor themselves.

### Features
- **Set salience after storing.**
  - `memory_update` takes `salience`, clamped to 0.05–5, and decay counts from the edit.
  - From a shell: `yapa memory update ID --salience 3`.
- **Pin a memory.**
  - `pinned: true` on `memory_store` or `memory_update` (`--pin`, `--unpin`).
  - A pinned memory never decays, and compaction, the janitor and expiry leave it alone.
  - Recall and list labels show `pinned`.
- **Restore an archived memory.**
  - `memory_update` with `restore: true` (`--restore`) un-archives a memory archived by compaction, a supersede, the janitor or expiry.
  - A copy whose owner deleted it is refused; `trash` keeps those.
  - `memory_list` takes `include_archived` to find them.
- **Salience and pins are shared, like tags.** Setting either is an edit, so it syncs and teammates see the new value.
- **Expiry.** The daily decay sweep archives your own ordinary notes that are inactive for `YAPA_MEMORY_EXPIRY_DAYS` (180) and below `YAPA_MEMORY_EXPIRY_MAX_SALIENCE` (0.2). These are kept:
  - typed, pinned, read-only and teammates' memories;
  - memories a project publishes (`external_ref`);
  - session summaries;
  - notes an open task links to.

  A long memory is decided as a whole. An expired memory gets `expired: "age"`. `yapa memory expire` lists what the next sweep would archive; `--apply` archives it now.
- **The janitor runs daily in Claude Code.**
  - It runs once per machine a day across all sessions, with a shared record and lock beside the sync health file.
  - The first check comes 10 minutes after a session starts, then hourly.
  - Configure it with the plugin option `janitor_enabled` (default on), or `YAPA_JANITOR_ENABLED`, `YAPA_JANITOR_MAX_PAIRS` (20) and `YAPA_JANITOR_INTERVAL_MS`.
  - DSH uses the same scheduler, so restarts no longer reset its day.
- **`yapa janitor status`** shows the last run and when the next is due. **`yapa janitor run`** runs it now. `janitor_now` also reports the last automatic run.
- **Incremental janitor runs.**
  - Only memories created or changed since the last complete run look for neighbors.
  - Pairs judged distinct aren't judged again.
  - A run that used its budget or hit an error starts from the same point next time.
  - The closest pairs go first, across all collections.

### Fixes
- The janitor no longer archives or supersedes a teammate's memory. When a pair is yours and theirs, yours is the copy that can go.
- The janitor no longer pairs pinned or published (`external_ref`) memories, session summaries, or pieces of long memories. Compaction skips pinned and published memories too.
- When the janitor merges two of your memories, it archives both into the merged one, instead of leaving one beside it.
- `janitor_now` works without an API key; it uses `claude -p` like the capture after each turn.
- Unpinning a memory doesn't apply the decay it skipped while pinned.
- `memory_list` takes `include_archived`, as the docs said.
- The docs no longer say salience doesn't sync; it travels with the memory.

## 1.19.0 (2026-11-08)

Recurring tasks now keep their place in the calendar, stay out of the way until they're nearly due, and start each occurrence from the series' own notes. They can repeat quarterly, yearly or every N periods, and `task_update` can set, change and stop a series.

**Upgrading:** update the plugin and restart Claude Code. There's no schema change. Existing recurring tasks keep working: each one's next occurrence is anchored at its current due date and starts from its current notes, which become the series template.

Everyone sharing a collection should be on 1.19 before using quarterly or yearly tasks, or `recurrence_interval`. YAPA 1.18 and earlier completes recurring tasks with its old rules: a quarterly or yearly task comes back due the same day, and the interval, lead time and series notes are dropped. The next completion on 1.19 picks the pattern back up, but not the interval or the notes.

### Features
- **Patterns.** Recurring tasks can be `daily`, `weekly`, `monthly`, `quarterly` or `yearly`. `recurrence_interval` repeats them every N periods, for example every 2 weeks.
- **A series keeps its calendar slot.**
  - Each occurrence remembers the slot it was scheduled for (`recurrence_slot`). The next one is due at the first slot after the later of that slot and now.
  - A late completion doesn't shift the series, and missed periods are skipped instead of piling up as overdue copies. A postponed occurrence is followed by the slot after its own.
  - Month, quarter and year steps clamp to month ends: Jan 31, then Feb 28, Mar 31, Apr 30.
  - Slots are counted in the series' time zone (`recurrence_tz`), so a teammate in another zone doesn't move the series.
  - A recurring task created without a due date is due at the end of today.
- **Upcoming occurrences stay out of the way.**
  - An occurrence opens `lead_days` before its due day. The defaults are daily 0, weekly 2, monthly 7, quarterly 14 and yearly 30.
  - Until it opens, it's left out of `task_list`, session start and prompt context, the standup, `task_next` and `waiting`.
  - `task_list` says how many it hid. `include_upcoming: true` (`yapa task list --include-upcoming`) shows them, with the day each one opens.
  - The dashboard's "Upcoming (7 days)" section lists them, and the remote MCP server applies the same rule.
- **Series notes and links.**
  - Each new occurrence starts from the series template (`recurrence_notes`). `task_update` with `notes` changes only the current occurrence; `series_notes` replaces the template.
  - Occurrences carry `recurrence_series` and `previous_occurrence`, and a completed occurrence records `next_occurrence`.
- **`task_update` sets, changes and stops recurrence.**
  - It takes `recurrence_pattern` (`"none"` stops the series), `recurrence_interval`, `lead_days`, `series_notes` and `is_recurring`.
  - Only the series' open occurrence takes series changes. On any other occurrence the change is refused, and the reply names the open one.
  - With `status: complete` it completes the task as `task_complete` does, in the same write.
  - The DSH tools work the same way.
- **Completion replies.**
  - `task_complete` gives the next occurrence's due date and the day it opens. If the next occurrence already existed because the task was reopened and completed again, it says "next occurrence X (already created)".
  - `yapa task release --status complete` keeps its first line and adds the next-occurrence line. Its JSON has `regenerated` and `existing_next`.

### Fixes
- A monthly task due on the 31st no longer jumps to the 3rd of the month after next.
- A recurring task completed late no longer comes back already overdue.
- Closing notes no longer pile up from one occurrence to the next.
- Completing an occurrence creates its successor before the completion is written, under the task's lock. So:
  - a failed create writes nothing;
  - two sessions completing the task at once create one successor;
  - reopening and completing again doesn't create a second one.
- When sync re-keys a task, the links on your own neighbouring tasks follow the new id.
- An update that would be refused writes nothing: no claim is taken, and no `decision_needed` decision is left behind.
- Metadata text that looks like JSON stays text: a title such as "[2026] plan", a notes template, a project name.
- Linking a memory to a task whose `memory_ids` was stored as "a, b" no longer appends a duplicate.

### Known limitations
- **Unlinked pre-1.19 occurrences.** Occurrences completed before 1.19 aren't linked to their successors, so reopening one and completing it again can create a second occurrence. Delete the extra.
- **Two unsynced machines.** If two machines complete the same shared occurrence before syncing, each can create a successor. Delete the extra.
- **Due-date labels in `yapa-mcp`.** It labels due dates by their UTC date, so an end-of-day due date west of UTC shows as the next day.

## 1.18.0 (2026-11-07)

A project that keeps its findings, decisions and questions in its own files can now stop YAPA from making typed copies of them.

**Upgrading:** update the plugin and restart Claude Code. There's no schema change, and nothing changes until you mark a collection. To mark one, run `yapa scope records-elsewhere add C`, then `yapa memory untype --collection C --dry-run` to review the typed copies made before, and the same command without `--dry-run` to turn them into notes.

### Features
- **Collections that keep their records elsewhere.** `yapa scope records-elsewhere add C` (or the `scope` tool, `yapa_scope` in DSH) marks a collection whose project keeps its findings, decisions and questions in its own files. There, only memories the project publishes with `yapa memory put --ref` are typed. Capture, `learned` items and other writes are stored as plain notes, with task links kept, and the replies say so. "Waiting on you" and the findings backlog then show the project's items, not copies of them. Answers to published items are still recorded, by hand or by the follow-through after each turn. `memory_update` won't give a note a kind there, and `decision_needed` is refused (record the decision in the project's files and set the task to blocked). The mark follows merges, and it applies only on this machine, like the other folder rules. See [Projects with their own records](docs/collections.md#projects-with-their-own-records).
- **`yapa memory untype --collection C [--dry-run]`** turns your typed memories in a marked collection that have no external ref into notes, each with a dated line saying why. Published memories, archived ones and teammates' are left alone.

## 1.17.0 (2026-11-07)

YAPA's context costs fewer repeated tokens and now reaches the model in full. Both changes came from measuring YAPA's token cost on real sessions, now written up in [Token cost](docs/cost.md).

**Upgrading:** update the plugin and restart Claude Code. There's no schema change. `YAPA_HOOK_INJECT_RULES` no longer does anything; you can remove it from a `claude mcp add` entry. If that install also has a YAPA block in CLAUDE.md written by `setup_instructions`, you can remove that too: the server's instructions replace it. New setting: `YAPA_SESSION_START_MAX_CHARS` (default 9,000).

### Features
- **Session start reaches the model in full.** YAPA's standing rules are now the MCP server's instructions, loaded once at session start in every MCP host, Cursor and OpenCode included. The session-start context (open tasks, what waits on you, top memories) is kept under Claude Code's 10,000-character hook limit (`YAPA_SESSION_START_MAX_CHARS`, default 9,000), shrinking the least useful sections first. Before, it often ran over, and the model saw only a 2,000-character preview of the rules.
- **Prompt recall no longer repeats what's already in context.** A memory hit shown earlier in the session is named with a short preview instead of being injected again; in measured sessions that was nearly half of all recall text. An edited memory is shown again, ending with the edit, and everything is shown in full again after a compaction or `/clear`. Same in Claude Code and DSH.

### Fixes
- A state folder that can't be written no longer stops the prompt hook (the capture notice lookup now fails open).

### Docs
- A new [Token cost](docs/cost.md) page: what YAPA adds to a session's tokens, measured from real sessions, and when it can save more than it costs.

## 1.16.0 (2026-11-06)

Which collection a folder uses is now set in one file on this machine, and new shared collections can only be created from sessions under a project root.

**Upgrading (breaking):** `project_roots`, `customers` and `collection_map` are no longer plugin options or `YAPA_*` variables, and DSH's `projectRoots`, `customers` and `collectionMap` settings are gone too. They now live in `~/.local/share/yapa/scope.json`. Update the plugin and restart Claude Code. The first YAPA process after the update moves your old values into the file, once, while it doesn't exist yet. Check the result with `yapa scope list`, then delete the old values: `pluginConfigs["yapa@yapa"].options` in `~/.claude/settings.json` (`/plugin` can't, since the plugin no longer declares them), the `-e YAPA_*` values of a `claude mcp add` install, or the DSH settings. Until you do, YAPA warns on stderr that they're ignored. There's no schema change.

### Features
- **Folder rules in one file.** `~/.local/share/yapa/scope.json` (`YAPA_SCOPE_FILE`) holds the project roots, customer folder names and folder → collection mappings. It's the only source, shared by the Claude Code hooks and tools, the CLI and DSH, and a change applies on the next hook or tool call with no restart. Edit it with `yapa scope list | add-root | remove-root | add-customer | remove-customer | map | unmap`, or the `scope` tool (`yapa_scope` in DSH), which the agent uses only when you ask. A file that isn't valid turns every rule off (every folder is `global`) until it's fixed, and edits refuse to touch it.
- **New shared collections only come from project roots.** A tool write that would create a new shared collection is refused unless the session's folder is at or under a project root, or is mapped to exactly that collection. This covers `memory_store`, `memory_update`, `task_create`, `journal_append`, `journal_consolidate`, `compaction_apply`, `collection_create`, follow-ups that name a collection, and `yapa memory put`. The session's folder is the Claude Code project folder, the DSH session's folder, or the CLI's current folder. The refusal names the folder and suggests a `private-` name, and the CLI exits 3. Writes to shared collections that already exist here, and `sync subscribe`, work from anywhere. With no project roots, no new shared collection is created anywhere.

### Fixes
- Closing a task that recorded follow-ups but no memories no longer says "Nothing was recorded".

## 1.15.0 (2026-11-06)

Hook-written memories reach teammates right away, merges keep your claims, old compaction summaries are archived, and background curation leaves records the remote owns alone.

**Upgrading:** update the plugin and restart Claude Code. There's no schema change. New option: `SESSION_SUMMARY_RETENTION_DAYS` (default 90; `0` keeps compaction summaries forever). Keep `YAPA_USERNAME` set to the name the sync service gives you, so your own summaries and findings are recognized as yours.

### Features
- **Old compaction summaries are archived.** Since 1.14.0 they stay out of recall and memory compaction, so nothing pruned them. The daily decay sweep now archives your own summaries older than `SESSION_SUMMARY_RETENTION_DAYS` (default 90; `0` keeps them forever), a chunked one whole. Teammates' summaries and read-only ones are left alone. Archived summaries stay reachable with `memory_list` `include_archived`, or with `memory_recall` `include_archived` plus `include_sessions`. Your summaries count as yours under the configured username too, after the sync service's username replaces it; the findings sweep uses the same rule.

### Fixes
- **Captured memories reach teammates right away.**
  - The Stop hook's auto-captures (and the memories they supersede), the items it settles, and the PostCompact hook's summary were written locally and waited for the MCP server's next sync cycle, up to five minutes, before teammates saw them.
  - The hook now pushes exactly what it wrote, to each shared collection it wrote to. It skips this while sync was seen signed out or offline in the last ten minutes.
  - It waits at most five seconds, and anything it doesn't push stays for the next cycle.
- **A merge keeps your claims.** `collection_merge` used to leave the source collection's leases behind, so another session could claim a moved task in the target.
  - Now your live claims on the moved tasks move with them: same session, title, scope and remaining time. The merge report says how many moved, or that they couldn't be checked when the sync service didn't answer.
  - Other leases, such as a project's own `yapa coord` leases, stay in the collection they name. So do teammates' claims.
- **Sync subscriptions, merge redirects, left collections and pending backfills no longer lose an entry to a concurrent write.** Their read-modify-writes take a per-document lock, and every subscription change goes through locked add and remove helpers, so a prompt's subscribe and the server's auto-subscribe at the same moment keep both.
- **Background curation leaves documents the remote owns alone.** A remote can serve records it owns with `metadata.read_only: true`. Edits by hand were already refused, but curation still touched them. Now:
  - the janitor never pairs or archives them as duplicates;
  - `compaction_suggest` never groups them, and `compaction_apply` never archives one;
  - the decay sweep and the recall salience boost leave their salience as served;
  - the classifier never sends one to the curation model or scores it, so none is selected or promoted for training;
  - `compaction_apply` refuses a group whose members are all read-only, instead of writing a summary that compacts nothing.
- A compaction summary in a folder whose collection was removed from this machine is now skipped quietly instead of showing as a capture failure.

## 1.14.1 (2026-11-06)

Follow-through settles what a turn answers again in sessions that have worked one task for a while.

**Upgrading:** update the plugin and restart Claude Code. There's nothing else to do.

### Fixes
- **Follow-through judges what a turn is about.**
  - It used to list every open item linked to the tasks the session holds before any item near the turn, then cut the list at eight. Auto-capture links each typed memory to the held task, so a session working one task for a while ended up judging that task's oldest eight records on every turn. A question the turn answered was never shown.
  - Now the list is up to four items the held tasks wait on, then the items nearest the turn (task-linked records win near-ties but always leave two slots for others), then, if there's room, the remaining waits and the tasks' most recently linked records.
  - Capture health also counts the open items judged, so `yapa capture status` can tell "nothing to judge" from "the judge said no".

## 1.14.0 (2026-11-06)

Automatic capture holds up over time:
- questions and decisions for people outside YAPA reach whoever has to ask them;
- follow-through closes only what a turn settles;
- progress notes no longer pile up as open findings;
- compaction summaries stay out of recall;
- you can see when capture is failing.

**Upgrading:** update the plugin and restart Claude Code. There's no schema change and no migration.
- Items for someone outside YAPA now show in `waiting` for whoever recorded them (`ask <owner>`).
- A collection with 20 or more of your stale findings shows a backlog line at session start, and `yapa memory sweep-findings` clears it. That's a dry run unless you apply a saved list.
- Redeploying a self-hosted `yapa-mcp-remote` is optional. It brings the same owner rule and keeps compaction summaries out of its recall.

### Features
- **You can tell when capture is failing.** The per-turn capture and the compaction capture run in hook processes whose errors used to go only to a stderr nobody sees, so a broken aux model, a missing `claude` CLI or a bad `CURATION_MODEL` failed silently.
  - Each run is now counted in `capture-health.json`, beside `sync-health.json`. That covers turns judged, memories stored, those skipped as known, items settled, and extraction, store, follow-through and compaction failures per day, plus the last error, with the model's reply and any token removed. The Claude Code hooks and DSH both record.
  - `yapa capture status [--days N]` prints the counts and the last error.
  - The status line adds `· capture ✗` when the latest run failed within the hour (a follow-through failure alone doesn't count, since memories were still stored), or when more runs failed than succeeded today.
  - Session start says when capture failed in the last day and hasn't succeeded since, and what that means: memories missing, some not stored, open items not updated, or session summaries missing.
  - Recording never fails or slows a turn.

### Fixes
- **Questions and decisions for people outside YAPA no longer disappear from `waiting`.** An owner is matched to a YAPA user case-insensitively (`Josh`, `josh@example.com` and `josh` are one person). An owner who is no YAPA user (`Dana`, `the platform team`) is someone to ask: the item waits on whoever recorded it and reads `[question, for josh, ask Dana, 2d]`. Existing items are read the same way, with no migration. The same rule applies in session start, DSH and the reference remote's `waiting`.
- **Follow-through no longer settles items a turn doesn't settle.** The judge must quote the words of the turn that settle an item, and a change whose quote is not in the turn is dropped, as is one whose note says the turn doesn't address the item. A question for another YAPA user is answered only in that user's turn, and a question for someone outside YAPA only by their reported answer, not by the person's own plan (follow-through prompt v2).
- **Open findings no longer pile up unseen.**
  - Capture stops recording progress as findings (extractor prompt v3). A review round, a push, a merge, a release or tests passing is never a finding, and a release or a merge is never a decision. When such an update is worth keeping, it's stored as an ordinary episodic note.
  - `task_next` used to offer `cleanup:findings` only when no task was ready, which in an active collection meant never. It now offers it beside ready tasks once a collection holds `FINDINGS_CLEANUP_THRESHOLD` (default 20) open findings older than two days with no disposition. Session start (and DSH) says so too.
- **`yapa memory sweep-findings --collection C`** works through that backlog, for your own findings only (`--all-owners` for everyone's).
  - The curation model reads each open finding older than `--min-age-days` (default 2) in full, with chunks joined. Next to it is the newest similar typed finding, decision or limitation (journals and compaction summaries don't count).
  - It calls each one a progress note, superseded or kept. A finding too long to show whole is kept, and so is one whose newer note is being closed in the same sweep, or anything the model doesn't judge.
  - It's a dry run that lists the verdicts (`--save FILE` keeps them). `--apply --from FILE` (optionally `--ids a,b`) resolves exactly the reviewed list as no-action with the reason, after checking each one is still an open finding of yours. `--apply` alone judges and resolves in one step. Read-only documents are skipped.
- The backlog count, the `cleanup:findings` item and the session-start line cover only your own findings.
- **Compaction summaries no longer crowd recall.**
  - Each `PostCompact` summary is long, so it's stored in many chunks, and they made up about a third of a busy store. Their mid-sentence fragments surfaced in the prompt hook's recall ahead of real findings: 6 of 28 hits across eight sample prompts in a real store, and all three hits on one prompt.
  - Recall now leaves them out by default, fetching more until it has the number asked for. That covers the prompt hook, `memory_recall`, DSH `yapa_memory_recall` and the reference remote's `memory_recall`, including its "latest" candidates. Session start's top memories skip them too.
  - Pass `include_sessions: true` to search them. Journals, and ordinary memories tagged `compaction` (log compaction, say), stay in recall.
  - A summary is known by `source: compaction`, or by carrying both the `compaction` and `journal` tags. DSH's compaction capture now also sets `source`.
  - The summaries are still stored (`CAPTURE_COMPACTION`), and they no longer count toward `COMPACTION_THRESHOLD` or get grouped by `compaction_suggest`.
- Capture in a folder whose collection was removed from this machine (`collection_delete`) now does nothing, without calling the aux model. Before, it ran the model and then failed to store.
- When one captured memory is refused (an invalid typed memory, say), the turn's other memories are still stored.

## 1.13.0 (2026-11-06)

YAPA can sync with a remote that serves the Sync API as an MCP tool behind a gateway, and with remotes that have stricter rules about deleting data.

**Upgrading:** update the plugin and restart Claude Code. To sync over MCP, set `sync_mcp_url` and `sync_mcp_token_cmd` (and `sync_mcp_tool` if the gateway lists more than one sync tool). A self-hosted sync service should be redeployed for the purge fixes; there's no migration.

### Features
- **Sync over MCP.** A remote can serve YAPA Sync API v1 as one MCP tool, `yapa_sync`, usually behind an MCP gateway that signs each person in, instead of over HTTPS. Set `sync_mcp_url` (`YAPA_SYNC_MCP_URL`) to its MCP URL and `sync_mcp_token_cmd` (`YAPA_SYNC_MCP_TOKEN_CMD`) to a command that prints your bearer token for the gateway; the MCP URL wins over `sync_service_url`, which wins over `sync_database_url`. Every request is one tool call carrying the HTTP request (method, path, body, device, idempotency key), and its `{status, body, headers}` result is handled exactly as the HTTP response, so errors, paging, soft delete and coordination behave the same. The token is cached until shortly before it expires and refreshed once on a 401 from the gateway or the tool. A single gateway-prefixed tool name (`remote__yapa_sync`) is found too; when there are several, `sync_mcp_tool` (`YAPA_SYNC_MCP_TOOL`) names the one to use. `sync status` reads `Backend: YAPA sync over MCP (<host>)`, and the status line says `sign in to the MCP gateway` when signed out. DSH: `syncMcpUrl`, `syncMcpTokenCmd`. See `docs/sync-api.md` section 3, "Over MCP", and `docs/connecting-to-a-remote.md`.
- `npm run conformance -- --mcp <MCP URL>` runs the conformance suite against a remote served over MCP.
- **Remotes with stricter data rules work too.** A sync remote declares in `GET /v1/me` how long it keeps deleted documents (`deleted_retention_days`, `null` for until purged) and how it erases a retracted or purged document (`erasure`: `delete`, `redact`, or `none`). The client adapts and says what matters: `sync status` shows the rules, `trash list` says how long deleted documents stay restorable, and a purge or a move into a private collection on a remote that cannot erase says the content stays there, hidden. A remote that declares nothing is treated as the reference service.

### Sync API
- **Erasure keeps no content; a stub may stay.** A retract or purge removes the content, metadata and embedding of the row, its deleted copies and every earlier version a remote keeps. A remote may keep an audit stub (id, collection, owner, timestamps, reason, who erased it), never served. A remote that can't erase declares `erasure: "none"`, keeps the content hidden, and offers no purge route. The reference service keeps full control (30-day restore, rows deleted) and now declares `erasure: "delete"`. See `docs/sync-api.md` section 5, "Remotes with stricter data rules".

### Fixes
- **Service: a write that waited on a purge is refused.** An upsert racing a purge of the same id could write it again; the two are now serialized per id, and so is a restore.
- **Service: overlapping purges, restores and deletes no longer deadlock.** Two requests with the same ids in different orders could fail with a 500; every request now locks ids in one order.

## 1.12.0 (2026-11-06)

Deleted documents can be recovered: the sync service keeps your deleted documents restorable for 30 days, teammates' machines archive their copies instead of dropping them, and a new `trash` tool lists, restores, keeps and purges them.

**Upgrading:** update the plugin and restart Claude Code. A self-hosted sync service needs migration 07 applied before its new version is deployed (see Service below). Ask teammates to update too: until they do, a purge doesn't remove copies they have edited.

### Features
- **Nothing a teammate deletes is lost on your machine.** When a document's owner deletes it on the sync service, your copy is archived instead of dropped: it is hidden from recall, task lists, the ready queue and `waiting`, never pushed back (even if you edit it), and removed after 30 days (`YAPA_DELETED_RETENTION_DAYS`). If the owner restores it, the live document comes back on the next pull. A teammate's retract (they moved the document into a private collection) still drops a clean copy, so no shared copy stays; your own retract is archived on your other machines, where it may be your only copy.
- **`trash` tool (DSH `yapa_trash`):**
  - `list`: copies kept after their owner deleted them, and your own deleted documents on the sync service.
  - `restore`: bring yours back for everyone.
  - `keep`: turn a copy someone else deleted into a document of your own.
  - `purge`: remove documents of yours for good, for mistakes such as a leaked secret. No restorable copy remains, teammates' copies are dropped even with local edits, and the id can never be written again. A memory stored in chunks is purged whole, by its id or any chunk's. The purge is sent to the service at once; a temporary failure stays queued and is retried on every sync. An older service without purge gets an ordinary delete instead. DSH asks for approval before a purge.
  - `list` shows your own documents deleted on another machine separately from teammates' deletions.
- **`memory_forget` deletes a chunked memory whole**, by its id or any chunk's. It removed only the one chunk named, so the other chunks stayed here and on the sync service.
- `memory_forget` and `task_delete` say that one of your documents in a shared collection is deleted for teammates too, and how to restore it.

### Service
- **Deletes are soft: the owner can list, restore and purge deleted rows.** `documents:batchDelete` now moves a row into `deleted_documents` instead of dropping it; its owner can list their deleted rows (`GET /v1/me/deleted`), restore one (`POST /v1/documents:restore`, back as an update with a new `updated_at`; `id_taken` when the id is live again) or remove an id for good (`POST /v1/documents:purge`, after which any upsert of it is refused with the permanent item error `purged`; if the id is now another user's live document, only your deleted copies go and the answer is `purged_copies`). Deleted rows stay restorable for `YAPA_DELETED_RETENTION_DAYS` (default 30). A retract (an author taking a document out of the team copy, as in a shared-to-private merge) keeps no copy: the author still has it locally. Pull deletion entries now carry `reason` (`delete` or `retract`) and `purged`; older clients ignore them. The client library has the matching optional `listDeleted`/`restore`/`purge` backend methods; an older service answers them with `UnsupportedByRemoteError`. See `docs/sync-api.md` section 5, "Soft delete".
- **Deploy order:** apply `infra/cloudsql/sql/07_soft_delete.sql` (schema v4, by hand with psql, see `infra/cloudsql/README.md`) BEFORE deploying a `yapa-service` or `yapa-mcp` built from this release: the new pull reads the new `deletions` columns. Clients must not rely on restore or purge until both are done.
- **A purge fully works only once teammates update.** A client on 1.11.0 or older treats a purged id in the deletions feed as an ordinary delete: it drops a clean copy but keeps one it has edited, and tries to push that copy on every sync (refused with `purged` each time) until it updates.

## 1.11.0 (2026-11-06)

Deleting a collection no longer deletes it for the team unless you ask: by default it is removed from this machine only, after everything only this machine has is pushed.

**Upgrading:** update the plugin and restart Claude Code. Nothing to deploy. Note the behavior change: `collection_delete` now removes a shared collection from this machine only, unless you pass `scope: "everyone"`.

### Features
- **Deleting a collection no longer deletes it for the team by default.** `collection_delete` (and DSH `yapa_collection_delete`) takes `scope`:
  - `local` (the default): a shared collection is removed from this machine only. Everything only this machine has (your new docs, and your edits to teammates' docs) is pushed first, and the delete is refused if any of it can't be; docs the service refused (a secret, a bad embedding) are named as existing only here and need `confirm`. Teammates and the sync service keep everything. This machine stops following it (no backfill, pull, recovery or push auto-subscribe), and writes to it are refused (the Scope line says so) rather than bringing it back pushed but never pulled. `sync subscribe` or `collection_create` follows it again, with its whole history on the next pull.
  - `everyone`: needs `confirm: "<name>"`, and deletes your documents in it from the sync service and from every teammate's machine (as `collection_delete` did before). Teammates' own documents stay shared.
  - The reply says exactly what was removed where.

### Fixes
- **Deleting a collection that has no other copy needs `confirm`.** A non-empty local-only collection (`private-*`, `local-*`, `global`), or any collection while sync is off, was deleted without confirmation, and that is permanent.
- A claim in a local-only collection says "this machine: your other sessions see it as yours" instead of "teammates see it as yours".

## 1.10.3 (2026-11-03)

The status line always says which collection a session writes to and whether it stays on this machine, and `yapa scope` tells a project's scripts which collection their folder uses.

**Upgrading:** update the plugin and restart Claude Code. Nothing to deploy.

### Features
- **The status line always says where a session writes, and whether that is private.** Before a session's first write it shows the collection its hooks detected for the folder (`collection_map`, then `project_roots`), so a session that only reads still shows one. A collection that never leaves this machine is tagged: `| private-acme (local only)`. Leases and counters (`lease`, `counter_next`, `yapa coord`) now count as writes.
- **`yapa scope [--cwd DIR]`** prints the collection YAPA uses for a folder, with `local_only` and `mapped`, so a project's scripts can ask instead of naming a collection themselves. `collection_map` stays the one place a folder's collection is set.

## 1.10.2 (2026-11-03)

No false "restart" note on the status line while a resumed session's YAPA server starts.

**Upgrading:** update the plugin and restart Claude Code. Nothing to deploy.

### Fixes
- **No false "restart" note when a session resumes.** A resumed session's transcript is old, so for the few seconds before its new YAPA server reported, the status line showed `yapa (restart for v...)`. The session-start hook (which also runs on resume) now notes each start (`sessions/<id>.starting`), and the status line waits a minute from then before concluding that no new server is running.

## 1.10.1 (2026-11-03)

The status line now shows the YAPA each session actually runs, and says when a session needs a restart to load the installed one.

**Upgrading:** update the plugin and restart Claude Code, including old sessions (they then show `(restart for v1.10.1)` until restarted). Nothing to deploy.

### Fixes
- **The status line shows the YAPA this session runs.** It showed the installed script's version, so a session still running an older YAPA after an update looked current and silently lacked newer features (such as the last-written collection). Each MCP server now records its version for its session at start (`~/.local/share/yapa/sessions/<session id>.json`, removed at exit), and the status line shows that version, with `(restart for v<installed>)` when it is older. A session that has run a minute without any server record (older than 1.10.1, or no YAPA server) shows `yapa (restart for v<installed>)`.

## 1.10.0 (2026-11-02)

Private and local-only collections work fully on one machine: claims, leases, counters and task ids are coordinated there, a project folder can be mapped to a private collection, private memories stay out of other projects' recall, and sessions on one machine no longer lose each other's writes.

**Upgrading:** restart every Claude Code session after updating. Older YAPA processes don't take the new locks.

### Features
- **Local-only collections coordinate on this machine.** `private-*`, `local-*` and `global` (and every collection while sync is off) now get what the sync service gives shared ones, served from `~/.local/share/yapa/coord/` (`YAPA_LOCAL_COORD_DIR`) under a lock file every YAPA process respects:
  - **Claims:** `task_update` to `in_progress`, `task_next` with `claim` and `yapa task claim` refuse a second session with the holder and since when, and a claim that lapsed is offered again by `task_next`. Until now claims were skipped there, so two sessions could both start the same task.
  - **Leases:** `lease` and `yapa coord acquire|heartbeat|release|list` work with the service's rules (key and scope overlap, TTL, reclaim, takeovers); they used to fail with `local_only_collection`. The hooks renew local leases, also with sync off. A local grant says `(this machine)`, and `yapa coord` adds `"local": true`.
  - **Counters and task ids:** `counter_next` / `yapa coord counter-next` never repeat a value, and task ids minted without the service come from a counter on this machine instead of "highest seen + 1", so two sessions can no longer mint the same id and overwrite each other's task. `task_create` also skips an id some document already uses.
- **Session-start presence** lists live claims in a local-only collection too.
- **After upgrading:** an `in_progress` task in a local-only collection (or any, with sync off) has no claim on record yet, so `task_next` offers it again only once it has been untouched for two hours, not at once. A busy lock on this machine refuses a claim plainly ("try again"), and `yapa task` exits 4. An unreadable coordination file names the command that moves it aside. A heartbeat the service can't answer is retried on the next prompt and reported as "NOT renewed on the sync service".
- **Folder to collection map (`collection_map`, `YAPA_COLLECTION_MAP`).** `path=collection` entries separated by `;` or newlines (commas and colons stay part of the path, so Windows paths work), `~` expanded, e.g. `~/work/acme=private-acme`. A session in a mapped folder, or below it, uses that collection; the longest matching path wins (on separator boundaries, through symlinks, case-insensitively on Windows), ahead of `project_roots`, and a mapped scope is never ambiguous. Relative entries and entries without `=` are ignored with a warning; a mapped name that looks private but syncs (`Private-acme`, `privat-acme`) gets a warning and a note on the scope line. It is the only way a folder gets a `private-*` or `local-*` scope, so Stop and PostCompact capture no longer write a private project's notes into a shared collection. The scope line reads ``**Scope:** `private-acme` (local only, never synced)``. The DSH plugin takes the same option as `collectionMap`.
- **Recall fence.** Cross-collection recall extras (the prompt hook's hits from other collections) never come from `private-*`/`local-*` collections, and session start's "Waiting on you" (hooks and DSH) only counts their items in a shared scope. Recalling in that collection, or with no collection at all, still finds them; `global` is unchanged.
- **Merging a shared collection into a private one says what happens remotely.** `collection_merge` (and DSH `yapa_collection_merge`) reports up to how many of your docs the next push retracts from the shared copy, how many teammates' docs stay shared in the source, that the source won't come back, and that the redirect is for this machine only (merge on your other devices too). The description no longer claims nothing is deleted remotely.

### Fixes
- Lease markers and claim notices are written atomically under a lock, so a hook and the MCP server acting for one session can't drop each other's watched leases or notices.
- **No lost writes between sessions on one machine.**
  - **Embedded store** (`storage: local`): every change now happens under its collection file's lock, against a fresh read. Two sessions writing at once could lose one's change, or crash on a shared temp file.
  - **Read-modify-writes** (both stores): `task_update`, task dependencies, links from memories to tasks, `memory_update` notes, `yapa task release` notes and tags, and `yapa memory put` now run under a per-document lock and merge into the current document. Concurrent edits all land, and a ref put twice at once makes one memory.
  - **Push:** it marks a doc synced only if the doc is unchanged since it was pushed. An edit made during a push stays unsynced and goes out next, instead of being reverted.
  - **Recurring tasks:** completing one twice at once creates its next occurrence once, and the first close time is kept.
  - **Field patches** (new store operation `patchDocuments`, which merges into the document as it is now; `null` removes a key): the recall salience boost, decay, archiving (supersede, compaction, janitor), selection and promotion, classification, and locked updates now write only the fields they change. A boost after another session's edit no longer reverts it, and an edit no longer reverts a boost.
  - **Merges, re-keys and pull links:** a merge re-copies a doc edited while it ran; a task re-keyed on push carries edits made during the upsert; pull links a similar local doc under that doc's own lock, and calls the remote after releasing it.
- **A merged collection stays merged.** A merge records a local redirect `from -> into` (in `global`, never synced) and unsubscribes `from`, with sync off too. Scope detection follows it, so the old folder lands in the target (the scope line notes "merged from ..."; the DSH injector re-detects after a merge), writes that name the old collection (`memory_store`, `task_create`, `journal_append`, `memory_update`, `compaction_apply`, `yapa memory put`) land in the target and say so, and no pull (prompt hook, recovery, a leftover subscription) or push auto-subscribe recreates and re-follows the source from teammates' rows. `sync subscribe` on the old name, or `collection_create` of it, drops the redirect.
- **`global` can't be merged away.** `collection_merge from=global` is refused: `global` holds this machine's sync subscriptions, pull point and merge redirects.

## 1.9.0 (2026-11-02)

The status line now names the collection this session last wrote to.

**Upgrading:** update the plugin and restart Claude Code. Nothing to deploy.

### Features
- **The status line names the collection you last wrote to:** `yapa@v1.8.0 <-> acme ● synced 1m ago | project-acme`. Every write through the YAPA tools or the `yapa memory` / `yapa task` CLI (memories stored, updated or forgotten, tasks created, updated, claimed, completed or deleted, dependencies, journal entries, compaction, merges) notes its collection for the session in `~/.local/share/yapa/last-write/<session id>.json`; the status line reads the session id Claude Code sends it. Nothing shows before the session's first write, and sync pulls, decay and the janitor never change it. Records untouched for a week are removed.

## 1.8.0 (2026-11-01)

One sync cycle per interval for the whole machine, however many sessions are open. Each Claude Code session runs its own YAPA server, and each used to run its own full push and pull of every collection every 5 minutes.

**Upgrading:** update the plugin and restart Claude Code, including old sessions: servers older than 1.8.0 keep syncing on their own timer. Nothing to deploy.

### Features
- **Shared sync cycle.** The servers on one machine share a record of the last cycle and a lock beside the sync health file, keyed by remote, local store and username. A timer tick (now jittered ±10%) skips when another server synced within the interval or holds the lock; a lock whose holder died, or that is older than twice the interval, is taken over. Startup still syncs at once for a store that has never pulled and for a server newer than the last one that synced. A manual `sync now` always runs. `YAPA_SYNC_COORDINATE=false` turns it off. `sync status` shows the shared record and the ticks this server skipped.
- **A write pushes only.** The sync 2 seconds after a write no longer pulls every collection as well; pulls come from the shared cycle and the prompt hook.
- **Prompt-hook pull shared too.** The prompt hook skips its pull of the active collection when any session pulled it, or a full cycle finished, in the last 30 seconds (`YAPA_HOOK_PULL_WINDOW_MS`, `0` to always pull). Session start and a collection's first visit (its full backfill) always pull.

## 1.7.0 (2026-11-01)

The status line now says which YAPA you run, what your team's remote is called, and when a newer YAPA is out, and it sets itself up from the install command.

**Upgrading:** update the plugin and restart Claude Code. If you named the status line with "Status line name" (`status_label`), that name carries over; set it from now on with `remote_name`. Nothing to deploy.

### Features
- **`yapa@v<version> <-> <remote> ● synced 2m ago`.** The status line starts with the YAPA version running. The new option `remote_name` (`YAPA_REMOTE_NAME`) names your team's sync remote; the name, and the `<->` before it (printed as is, so ligature fonts draw one arrow), appear only when it is set. Set it at install: `claude plugin install yapa@yapa --config remote_name=acme`; change it with `claude plugin configure yapa@yapa --values-stdin` or `/plugin`. `status_label` is deprecated and still read when `remote_name` is empty.
- **New releases on the status line.** The MCP server checks once a day for a newer release (the plugin manifest on `main`; `YAPA_UPDATE_SOURCE`, `YAPA_UPDATE_CHECK=false`), and the status line shows `(v1.8.0 available)` right after the version. The next session start tells Claude the update command once; the note clears itself after updating.
- **The status line sets itself up.** New option `statusline` (on by default): the session-start hook adds YAPA's status line to `~/.claude/settings.json`, keeping one you already have, so the two install commands are all it takes. Removing it (`--uninstall`, or by hand) keeps it removed; `/yapa:statusline` adds it back.

### Fixes
- The status line's install and uninstall recognize their script wherever it lives (a custom `YAPA_SYNC_HEALTH_FILE` folder), so an install never wraps YAPA's own status line again.
- The MCP server reports YAPA's real version instead of 0.1.0.

## 1.6.0 (2026-11-01)

Working in YAPA now leaves findings, decisions, questions and follow-ups behind on its own, keeps them current as people answer, and shows each person what waits on them.

**Upgrading:** no schema change. The new metadata keys are opaque to the remote (listed in [docs/sync-api.md](docs/sync-api.md) section 7); older clients keep them on pull. `response_capture` is now on by default (one or two small-model calls per turn, through `claude -p --model haiku` without an API key). An install that saved `false` for it keeps that: turn it on in the plugin settings to get the per-turn capture and follow-through.

### Features
- **Typed memories.** `memory_store` takes `kind` (finding, decision, limitation, question, idea) with a per-kind `status`, `owner`, `task_ids`, `options`, `recommendation`, `disposition`, `exit_criteria`; validated (a needed decision lists two options; a resolved finding says what became of it). `memory_update` changes one in place with a dated note. `memory_recall` and `memory_list` filter on kind and status and label each hit `[decision, needed, for josh]`.
- **Waiting on a person.** `waiting` (and `yapa waiting`) lists decisions to make, questions to answer, task steps only a person can take (`needs-human`, `needs:<user>`) and blocked tasks; session start shows what waits on you across collections.
- **Capture when work closes.** `task_complete` takes `learned` and `follow_ups`; `task_update` takes `decision_needed`, which records the decision and makes the task wait on it (`waits_on`) until it is recorded. A memory linked to a task is listed on the task (`memory_ids`); a task closed with nothing recorded gets a one-line nudge. `yapa task release` takes `--learned-file`, `--follow-ups-file`, `--decision-needed-file` and `--waits-on`.
- **Follow-through after each turn, on by default.** Response capture (now on unless `response_capture` / `YAPA_RESPONSE_CAPTURE` is `false`) (extractor prompt v2) types what it stores and links it to the session's task, then judges the open items the turn touches and records what it settles: a person's choice, an answer, a finding's disposition. Only the owner settles a decision that names one.
- **Triage and cleanup in the queue.** `task_next` skips tasks that wait on an open decision or need a person, takes `auto_only`, and offers cleanup items (`cleanup:triage`, `cleanup:findings`, `cleanup:compaction`) when nothing is ready. New `/yapa:work` skill (DSH: `yapa-work`) runs the loop. DSH gains `yapa_task_next`, `yapa_memory_update` and `yapa_waiting`.
- **`yapa memory list|put|update`** for project tooling; `put --ref` indexes a record kept outside YAPA (created once, updated in place).
- Reference remote: `yapa-mcp-remote` labels typed memories, shows task triage and waits, and adds `waiting`; the service and conformance suites check that typed metadata round-trips and a status-only update is served.

### Fixes
- `task_list`, `yapa task list` and the open tasks at session start missed most open tasks in a busy collection: only the first 100 task documents per collection were read, completed ones included. Every task is read now; `task_list` shows the first 100 and says how many more there are.
- `yapa task`, `yapa memory`, `yapa waiting`, `yapa coord` and the hooks could cut their output off at 64 KiB when stdout was a pipe; they now exit only after stdout drains.
- A task's blocked reason now syncs on its own and is cleared when the task leaves blocked.
- `memory_list` with a tag filter no longer misses matches past the first `limit` memories.
- Typed memories are never folded into a compaction summary or merged by the janitor, and response capture never replaces one.

## 1.5.0 (2026-11-01)

Two people (or two of your own sessions) can no longer start the same task without knowing: claiming a task is a lease the sync service grants or refuses on the spot.

**Upgrading:** deploy the sync service (or a remote that implements the section 9 changes below) before or with the client; an older service still grants ordinary claims, it just doesn't keep a renewal's scope or support `reclaim`.

### Features
- **Task claims.** In a shared collection, setting a task to `in_progress` (`task_update`, `task_next` with `claim`, `yapa task claim`) takes a lease on its id first. Someone else's live claim refuses the change (nothing is written; the reply names the holder and since when); a granted claim is pushed at once instead of after the debounce; leaving `in_progress` (complete, blocked, pending, delete) releases it. Offline or signed out, the status changes locally with a "not shared" warning, the claim is retried after the next good sync, and a clash found then is reported on the next prompt. A session that loses a claim to a takeover hears about it on its next prompt. A task created offline is pushed before it is claimed, so a re-keyed id cannot leave the lease on the wrong key. Works the same in the DSH plugin, which now also renews its claims each turn.
- **Who holds what.** `task_list`, session-start open tasks and the DSH open-tasks block show `claimed by <who> since <time>`, or `no live claim` for an `in_progress` task nobody holds. Your own other sessions are shown with their full id.
- **`task_next`: the ready queue.** Pending tasks whose dependencies are complete and that nobody holds, ordered by priority, due date, how many open tasks each unblocks, then age, with the reason every other open task was skipped; tag filters; `claim: true` claims the first one and moves on if someone got there first. An `in_progress` task whose claim lapsed is offered again. New task field `claim_scope` (soft scope) ranks tasks near live claims last.
- **`yapa task list|next|claim|release|show`** for scripts and project tooling: the same claims, JSON output, `yapa coord` exit codes (0 done, 3 refused, 4 not shared). `release --status pending|blocked|complete` sets the status, appends `--note`, adds `--tag`s and pushes before exiting.
- **Lease renewal keeps scope and TTL.** Re-acquiring your own lease (same user and session, live or expired) without `scope` now keeps the stored scope, and without `ttl_seconds` keeps the stored TTL, the way `title` already did; the overlap check uses the kept scope. A value that is sent still replaces the stored one (`scope: []` leaves just `key:<key>`). A fresh acquire or a takeover without them still gets `key:<key>` and 7200 s. The client no longer sends `scope: []` when none was given ([docs/sync-api.md](docs/sync-api.md) section 9).
- **`reclaim` on lease acquire.** `POST /v1/leases:acquire` takes `reclaim: true` (non-boolean: `400 invalid_request`): live leases of your own other sessions stop being conflicts, so a resumed or restarted session can take its work back. A live lease on the same key held by your other session is taken over (`took_over_from.reclaim: true`, logged as `takeover`); your leases on other keys stay. Another user's overlapping lease still refuses, and `conflicts` then lists only theirs. Exposed as `yapa coord acquire --reclaim` and the `lease` tool's `reclaim` parameter ("took over from <session> (your other session)").
- Conformance: the live suite checks a renewal without `scope` and `reclaim` over your own other session.

## 1.4.0 (2026-11-01)

You can see whether team sync is working without asking: a status line segment under the prompt shows synced, signed out (with the fix), offline or local only.

**Upgrading:** update the plugin and restart Claude Code, then run `/yapa:statusline` once (with `claude mcp add`: `yapa statusline install`). There is no schema change and nothing to deploy.

### Features
- **Sync health in the Claude Code status line.** An expired `gcloud` sign-in used to stop sync silently: errors went to stderr and an in-memory "last error" that was never cleared. Every sync outcome (the MCP server's cycles, the hooks' pulls, and sign-in failures on lease calls, which were not recorded at all) now goes to `~/.local/share/yapa/sync-health.json` (`YAPA_SYNC_HEALTH_FILE`), with when the outage started and how many local writes are waiting. `/yapa:statusline` (or `yapa statusline install`) adds a status line segment that reads it: `yapa ● synced 2m ago`, `yapa ● signed out since 09:12 · run: gcloud auth login`, `yapa ● offline since 09:12`. An existing status line is kept and restored on uninstall. New option `status_label` (`YAPA_STATUS_LABEL`) renames the segment. `yapa statusline show` prints it.
- While sync is down, the session-start and prompt hooks add one line telling Claude that writes are staying local and why.
- `sync status` shows the health record (status, since, last ok, to push).

### Fixes
- A successful sync now clears the "last error" `sync status` reported; it used to stay until the server restarted.

## 1.3.0 (2026-10-30)

Other services can now be a YAPA client's remote: the sync API is written down as a contract, with a conformance runner to check an implementation.

**Upgrading:** update the plugin. There is no schema change and nothing to deploy; `yapa-mcp` picks up the dependency bumps on its next deploy.

### Features
- **YAPA Sync API v1 spec** ([docs/sync-api.md](docs/sync-api.md)): the HTTP contract the client depends on (auth and identity, headers, idempotency, errors and how the client treats them, every endpoint and the fields the client reads, pull cursors and the deletions feed, document shapes, server rules, coordination), plus hints for implementers (durable vs volatile metadata, read-only documents). `packages/service` is the reference implementation.
- **Conformance runner.** `npm run conformance -- <url>` runs the live suite (`packages/core/src/sync/live.test.ts`) against any remote: sign-in, push/pull across two devices, ownership lookups, deletes and the deletions feed, leases with two sessions, counters, task ids, JSON 404s. Throwaway collection, temporary local stores; skipped without a URL.
- **Read-only documents.** Docs a remote serves with `metadata.read_only: true` are pulled as usual but cannot be forgotten, updated, completed, deleted or superseded ("read-only: owned by the remote service"), and are never pushed or queued for a remote delete. The client never mints `read_only` itself.
- **Connecting to a remote** ([docs/connecting-to-a-remote.md](docs/connecting-to-a-remote.md)): configure, sign in, verify, what syncs, and how to evaluate a remote without pushing your data to it. Linked from the README, pilot onboarding, `.env.example`, the plugin option and the install wizard (new option "Yes - existing sync service (URL)").

### Fixes
- Docs: `embedding_dimension` / `embedding_invalid` are `422`, not `400` (service design); the ID token is cached in a 0600 file, not kept in memory only (README, pilot onboarding); `.env.example` now covers the sync service URL.
- **The prompt hook ignores background-task notifications.** Claude Code delivers each finished background command and each Monitor event through the UserPromptSubmit hook, as a prompt made of `<task-notification>` blocks. The hook treated these as the user's prompts: it ran a recall on the notification text (injecting unrelated matches under every build-log line) and recorded it as the user's turn, so response capture judged the notification instead of what the user asked. A notification-only prompt now gets no recall and isn't recorded, and the pending capture notice waits for the next real prompt. Its leases are still renewed, so a session waiting hours on a long job keeps them. A prompt that mixes user text with notifications gets recall on the user text only.
- Dependencies: fast-uri 3.1.9, body-parser 2.4.0, ip-address 10.7.5, zod 4.6.7, qs 6.17.1 (#38-#42); the plugin bundle is rebuilt with them (#45).

## 1.2.0 (2026-10-29)

Multi-session coordination on the sync service, for any project whose tooling runs several sessions or people on one shared collection. Nothing changes for people who don't use it, except that task ids now come from the service.

**Upgrading:** apply `infra/cloudsql/sql/06_coordination.sql` (schema v3), then deploy the service, then update the plugin. A 1.2.0 plugin against an older service works as before: task ids fall back to local numbering and the "Work in progress" list is skipped.

### Features
- **Leases.** `POST /v1/leases:acquire`, `:heartbeat`, `:release` and `GET /v1/leases`: take a lease on a key with a scope and a TTL. It is granted only if no live lease (anyone else's, or your own other sessions) has the same key or an overlapping scope. Answered synchronously from Postgres under a per-collection advisory lock. Expired leases can be taken over (recorded in `lease_log`); the listing doubles as presence.
- **Atomic counters.** `POST /v1/counters:next` hands out strictly increasing values per collection and name, above a caller-supplied floor (for numbered record ids).
- **Task ids from the service.** `POST /v1/me/task-ids:next` gives each user one sequence across all collections, so two sessions (or machines) of one user no longer mint the same `<user>-N`. `task_create` uses it and falls back to the local max + 1 when the service is unreachable or older.
- **Hands-off leases.** One session identity for the tool, the CLI, the hooks and scripts (Claude Code's session id unless `YAPA_SESSION` or `--session` says otherwise); the prompt and turn-end hooks renew a session's leases automatically while it is active (only sessions that hold leases make the call); session start lists live leases in the active collection under "Work in progress"; the standing rules tell the agent how to react to refusals, takeovers and offline fallbacks without leasing on its own.
- **Plugin: `lease` and `counter_next` MCP tools, and the `yapa coord` CLI** (`acquire`, `heartbeat`, `release`, `list`, `counter-next`, `task-id`) with stable exit codes for scripts: 0 done, 3 refused, 4 service unavailable (fall back locally), 2 bad input. The CLI reads the plugin options from Claude Code `settings.json`.

## 1.1.1 (2026-10-14)

`yapa-mcp` recall now knows what is recent. Asking an agent for "details from the most recent meeting with Acme" returned older, higher-salience notes instead of the meeting synced minutes earlier: ranking had no time signal, and salience on the service is a snapshot that favors old, much-used memories. No plugin changes.

### Fixes
- **Recency in `memory_recall` ranking.** Every recall gives recently updated memories a small boost (fading over about a month). Questions about what is recent ("latest", "recent", "last", "new", "this week", "yesterday", ...) get a much stronger boost, and the named customer's newest memories are always considered, so the latest meeting surfaces even when older notes match the wording better.
- **Fresh follow-ups first.** The open follow-ups appended to recall list tasks updated in the last 14 days first (newest first), then the rest by priority, and each line shows its updated date, so action items from the latest meeting aren't crowded out by older high-priority tasks.

## 1.1.0 (2026-10-14)

Adds `yapa-mcp`, a remote MCP server so people who don't use Claude Code (for example through an agent platform such as Redpanda's Agentic Data Plane, or other MCP clients) can ask the team's shared memory questions. Read-only. No plugin behavior changes.

### Features
- **`yapa-mcp` remote MCP service (`packages/mcp-remote`, `infra/mcp-remote`).** Stateless Streamable HTTP at `POST /mcp`, deployed as its own Cloud Run service that does its own authentication (the Cloud Run invoker IAM check is off because MCP clients can't present a Google ID token for our audience). The sync service and its database access are unchanged.
- **Two ways to sign in.**
  - **Static keys** (`yapa_sk_<kid>_<secret>`): only a sha256 is stored (Secret Manager); each key acts as a read-only service identity such as `svc-adp`. `scripts/new-static-key.mjs` generates one; rotation adds a second key id.
  - **Per-user Google OAuth**: Google ID tokens, or access tokens checked with tokeninfo (the token must be issued to an allowed OAuth client, with a verified email in the company domain) plus userinfo. The caller is the real colleague, with the same username mapping and "by <user>" attribution as the plugin. RFC 9728 protected-resource metadata and `WWW-Authenticate` let clients discover the sign-in.
- **One tool by default: `memory_recall`.** Users ask in plain words. The customer or project the question names ("what's new with Acme?") is detected and boosted (never used as a filter), each result is a whole memory (chunks are stitched back together) with its customer, author and date, and the customer's open follow-ups are appended, highest priority first. `collection` is optional and also accepts plain names ("Acme CT"). Blank form fields are treated as unset. `memory_list`, `task_list`, `task_search`, `collection_list` and `collection_changes` can be enabled per deployment (`YAPA_MCP_TOOLS`, Terraform `tools`).
- **Server-side embeddings.** The same model as the plugin (all-MiniLM-L6-v2, q8, 384-d) is baked into the image and loaded offline; the core embedder was extracted as `createLocalEmbedder` with unchanged behavior.
- **Database role for the MCP service.** `infra/cloudsql` adds a runtime service account and IAM database user; `sql/05_mcp_runtime.sql` grants SELECT (plus first-sign-in user creation) and a row-level-security read policy limited to shared collections. No update or delete rights.
- **Limits and logging.** Per-identity rate limits, size caps per item and per result, a 256 KB request cap, and one `mcp_call` log line per call (never arguments or tokens). Alerts for 5xx rate and auth failures.

### Fixes
- **Cloud Build source uploads no longer include local-only files.** gcloud's default ignore only reads the root `.gitignore`, so `gcloud builds submit .` uploaded gitignored `infra/*/terraform.tfvars`, Terraform backend state and similar files. A `.gcloudignore` now excludes them for every image built from the repo.

### Docs
- `docs/adp-onboarding.md`: register YAPA in an agent platform, static keys, the Google OAuth client, example prompts.

## 1.0.2 (2026-10-14)

Patch release: a safe way to merge collections, a guard on shared collection deletes, and two task-tool gaps. Motivation: a request to merge two collections could only be done with `collection_delete`, which hard-deletes the shared collection for every teammate.

### Features
- **`collection_merge` (`from`, `into`, optional `dry_run`).** Moves every document (memories, tasks, journals) into an existing collection with ids and metadata intact, marks each one unsynced so the next push moves the shared row in place (nothing is deleted remotely; other devices relocate their copy on pull), verifies the target, then removes the empty source. The target must already exist. Private (`private-*`, `local-*`, `global`) into shared is refused, since it would publish private notes; shared into private retracts your shared copies as any move into a private collection does. Also in the DSH plugin as `yapa_collection_merge`.
- **`task_remove_dependency`.** Removes a depends-on/blocks edge from both tasks, and clears a dangling edge when the other task is gone. Core: `removeDependency`.
- **`task_update` takes `title`.** Renaming a task also rewrites its document content, so search matches the new title.

### Fixes
- **`collection_delete` refuses a non-empty shared collection** unless `confirm` repeats its exact name. The refusal gives the document count, says the delete reaches every teammate on the sync service, and points to `collection_merge`. Local-only and empty collections delete as before. The uninstall steps pass `confirm`.
- **Deploy smoke test uses `/health`.** Cloud Run reserves `/healthz` from outside, so `infra/service/deploy.sh` always got a 404.

## 1.0.1 (2026-10-14)

Service-only release: adds read-only reader principals so a team task dashboard can read shared collections as a service account. No plugin or client changes. This is the version for security review.

### Features
- **Read-only reader principals for the sync service.** `YAPA_READER_PRINCIPALS` (`sa@project.iam.gserviceaccount.com=svc-name`, comma-separated) lets a service account, such as a team task dashboard, read every shared collection. Service-account tokens have no `hd` claim, so listed accounts are matched by exact email instead. They need no `users` row and may only call GET routes; anything else returns `403 read_only_principal`. Each one also needs `roles/run.invoker` (the `domain:` binding doesn't cover service accounts), and its tokens use the service URL as audience. Off by default; nothing changes for existing users. Sign-up never auto-creates a `svc-*` username for a person, so a reader is never confused with a teammate in logs.

## 1.0.0 (2026-10-12)

First team-ready release. This is the version that goes to security review and to the pilot.

### Features
- **Claude Code plugin.** Install with `claude plugin marketplace add vuldin/yapa && claude plugin install yapa@yapa`. Options are prompted (username, storage, project roots, customers, sync service URL). The embedded local store is the default; ChromaDB is optional. Hooks run on session start, every prompt, stop, compaction and session end. Includes the `/yapa:standup` skill.
- **YAPA sync service.** Team sync goes through a Cloud Run service. You sign in with your company Google account; anyone in the company domain can use it, and an account is created on first sign-in. The server enforces the sharing rules: owner-only deletes, authorship can't be changed, local-only collections are rejected, task-id namespaces are per user, secret-looking content and invalid embeddings are rejected. Teammate edits are attributed and audited. The database has row-level security and is reachable only over a private IP.
- **Team sync model.**
  - Each device stamps what it writes, so it doesn't re-pull its own changes.
  - Teammates' updates reach you.
  - Deletes propagate through a deletions feed.
  - Collection moves are handled.
  - A new or wiped store rebuilds itself on first sync (recovery pull).
  - Subscribing to a collection backfills its history.
  - Pull uses an overlap window, so nothing is missed between cycles.
  - Changes are pushed shortly after each write.
  - The first time you open a shared project or customer folder, its full history is pulled and the collection is followed from then on; local-only collections never call the service from the hooks.
- **Cross-account recall.** Each prompt's recall includes a few strong hits from other customers or projects, labeled with their collection. Teammates' items are labeled "by <user>".
- **Salience model.** Importance decays with real elapsed time, boosts are gated on relevance (and capped per day), and ranking blends distance with salience.
- **Data integrity.**
  - Reused task ids never overwrite a different task.
  - Your docs in private collections never keep a shared copy.
  - Archives and journal drafts are handled correctly.
  - TLS everywhere.
- **Production infrastructure as code.** `infra/cloudsql`: private-IP Cloud SQL with backups, point-in-time recovery, pgaudit, and a tested restore runbook. `infra/service`: Cloud Run behind IAM, with alerts.

### Breaking changes
- `global` is local-only: it never syncs, not even between your own devices. The share-global option is removed; put team-wide knowledge in a shared collection such as `project-cs-team`.
- Syncing directly to a database (`sync_database_url`) is now an advanced, self-host option. Teams use `sync_service_url`.
- With the service, your username comes from your Google account (the email local part). The `username` option is informational.

### Upgrade notes
1. Update the plugin, then set `sync_service_url` and clear `sync_database_url`.
2. Run `gcloud auth login` with your company account.
3. Set `project_roots` (and `customers`) so each folder maps to its collection.
4. Restart Claude Code and ask "Is my YAPA sync working?"; it should show "Signed in as" and a healthy connection.
5. Open Claude Code in your project folders as usual; each one backfills its collection on first visit.

### Docs
- [docs/pilot-onboarding.md](docs/pilot-onboarding.md) (install, configure, verify, privacy, troubleshooting, rollback), [docs/second-user-test.md](docs/second-user-test.md) (two-person runbook) and [docs/pilot-feedback-template.md](docs/pilot-feedback-template.md).
- `npm test` builds first, so it works from a fresh clone.
