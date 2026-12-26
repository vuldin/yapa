# YAPA for DeepSeek Harness

`@vuldin/yapa` is the native DeepSeek Harness bundle for YAPA: durable memory,
tasks and project specs that the harness injects into every prompt, captures
from every turn, and can share with a team.

## Install

The usual install is from DSH's **Plugin Market** (`dshmarket`): open
**Plugins → Plugin Market**, search for **YAPA** (`yapa#dsh`), and choose
**Install**. On DSH Desktop, choose **dsh-market** under **Plugin market** on
the Plugins page first (only one market can be enabled at a time); on other DSH
installs, add `dshmarket` from **Plugins → Add plugin** if the Plugin Market
tab is missing. A manual install, if the listing offers an older release than
you need or you prefer a terminal:

```sh
# Published package:
dsh plugin add @vuldin/yapa

# No build scripts (release tarball):
dsh plugin add https://github.com/vuldin/yapa/releases/download/v1.24.0/vuldin-yapa-1.24.0-dsh.tgz

# From the repo root:
npm install && npm run build:all
dsh plugin add link:/absolute/path/to/yapa/packages/dsh
```

On DSH Desktop, use the app's **Plugins → Add plugin** for the same package,
tarball URL or local directory. The bundle inserts its own `yapa` row; do not
edit the profile's `cordis.patch.yml` by hand.

On a clean profile, an install from npm or source needs the embedder's build
scripts (`onnxruntime-node`, `protobufjs`) approved in the install prompt or in
the profile's `pnpm-workspace.yaml` `allowBuilds`; the release tarball needs
none. See
[install.md](install.md#clean-profile-build-approval-required-for-pnpm).

Configure the row in the **Configuration** section directly on **Plugins →
YAPA** (an ordinary field change restarts the plugin), or pass options at
activation. The defaults
need no database: memories and tasks live in `~/.local/share/yapa/store`.

## What it adds

- 40 `yapa_*` tools (memory, tasks, collections, journal, project specs, scope,
  waiting, status, decay, maintenance, impact and sync), including the DSH-only
  `yapa_capture_status`, `yapa_memory_expire`,
  `yapa_memory_harvest_summaries`, `yapa_memory_sweep_findings`,
  `yapa_janitor_status`, `yapa_impact_digest`, and `yapa_janitor_now`.
- Project specs: each project-scoped collection gets a copy of the generic
  baseline, task admission is checked against its active revision, and the
  task card shows spec checks and gates and, for a spec-change batch or
  legacy request, a scrollable pop-up with its change items, the versioned
  review brief (saved with the version it started from; a stale save is
  refused and the edit kept) and View Diff / Cancel; View Diff shows only the
  changed sections/hunks as a diff when a proposal exists (from any session),
  and a proposal pending against the batch freezes its change set. Agents
  open proactive needs with `yapa_spec_request`, which appends a change item
  to the one open batch for the project target. The manual approval form shows a
  live changed-hunk edit diff. Read it with `yapa_project_spec`; agent
  tools never approve a
  human-approved revision.
- Per-session git worktrees: a session in a git repository works in its own
  worktree and branch, named in the injected context, and its clean worktree
  is removed at session end (a dirty, locked or detached one is retained and
  reported).
- Integration lifecycle and merge gate: the action surface's `yapa_act` with
  action `finish` runs the checks, requires the YAPA review task, commits and
  pushes the session worktree branch, opens a PR, evaluates gates, merges when
  the project spec's lifecycle policy allows, and verifies the merged commit;
  a human-required or failed merge blocks the task and tags it `needs-human`.
  Direct `yapa_task_integrate` calls are legacy and refused by the hook.
- Recall and open tasks injected at the turn seam, capture after each turn,
  compaction-summary harvest, and a daily contradiction janitor.
  Capture in a subagent session does not create follow-up tasks itself; its
  task candidates (without an automatic `needs-human` tag) are sent to the
  parent session as a YAPA notification with suggested definition-of-ready
  fields. The parent creates clear, acceptable work ready and uses proposed
  only for uncertain tasks, adding `needs-human` only when a person must act.
- Automatic task supervision (when `tasksEnabled` is on, the default): adopts or
  creates the session task, claims it when work starts, records completed work
  as closed ledger tasks, closes only certain completions, and releases
  unfinished claims at session end.
- Task-backlog reconciliation (`cleanup:reconcile` + the `yapa-reconcile`
  skill): verifies open tasks against the actual repository/tests and marks
  each reviewed. With `tasksEnabled` on, a weekly unattended audit session is
  ensured per project workspace when the schedule service is available.
- Optional team sync through a shared PostgreSQL+pgvector database.
- The `yapa-standup`, `yapa-work`, `yapa-reconcile`, and `yapa-ready-done` skills.
- A **Configuration** section directly on the YAPA page
  (**Plugins → YAPA**), covering all row options with a per-option
  explanation and value descriptions; secret values are write-only.
- A **YAPA** section in the DSH Session panel: version, sync (when sync is
  configured), the session's collection, then **Claimed by this session**,
  then two collapsed action lists in this order: **Needs a person** (blocked,
  tagged `needs-human` or `needs:<user>`, waiting on an open decision or
  question, behind a spec gate that waits on a person, or an open spec-change
  request awaiting approval, including a spec-change batch, or a spec change a
  person must approve), and **Ready for agent** (every other unclaimed visible
  open task where the agent is the next actor: accepting intake, claiming or
  doing the work, verifying, or clearing an agent-side gate or dependency; a
  task the agent cannot claim yet stays here and names the wait; `auto`-tagged
  rows show an **auto** badge). Every visible open task appears in exactly one
  list, the same in every session, paged 15
  entries at a time on the Host. Claims held by other sessions are not
  listed. Each task row marks its lifecycle stage beside the task id: four
  open-stage marks (intake, ready, in progress, verifying), with the current
  stage filled. The ready list consumes the same classification as `task_next`
  (including the wait reason for a task not offered yet);
  the panel does not make a remote/MCP claim read. If the wait lookup or the
  shared ready classification cannot be read, the panel shows an unavailable
  notice for the lists instead of guessing a section; claimed tasks stay
  visible. Claimed tasks
  come from the local task store (each task carries its claim metadata), not
  from a remote/MCP reader. Every task row's task ID is a button that opens a
  full-width task card above the composer in the current
  Session with the task's current details (definition-of-ready and experiment
  fields, missing ready fields, notes, tags, dependency titles, recurrence,
  origin session, linked memory context, spec revision/check/gate, and any
  spec-change request). The card carries the actions:
  a ready task under Ready for agent offers **Start here** and **Start in new session**, claiming it
  for the chosen Session and sending the work prompt; a proposed task offers
  **Move to ready** (one-click acceptance when the current spec check conforms
  and the definition of ready is complete; new proposals arrive with suggested
  value, acceptance and size_hint filled at creation, while legacy proposals
  missing fields show them as missing; a spec gate shows its reason instead of
  offering acceptance), **Reject** (closes it as cancelled with the standard
  review reason), **Close**, and **Edit in session** / **Edit in new
  session**. Editing sends a refinement prompt so the agent can fill
  missing or unclear fields with recommended answers and write confirmed
  changes while keeping the task proposed; it does not move the task to
  pending or ask for acceptance, which the user does directly from the card.
  A pending task whose check is missing, stale or non-conforming still offers
  Start when its gate is agent-side; the start attempt runs a fresh check and
  refuses it when the task cannot be admitted. A pending task behind a
  human-next spec gate does not offer a start action. A spec-change batch or
  request task opens on a scrollable pop-up: a batch lists its change items
  (clauses, goal, detail, waiting tasks) and its review brief, saved with the
  brief version it started from (stale saves are refused with the current
  version and text, keeping the edit; another drafting owner is named), with
  **View Diff** / **Cancel** actions. View Diff saves the text and
  generates the diff against the currently active spec (asking this session's
  agent, or showing a current pending proposal when the text is unchanged),
  then shows only the changed sections/hunks (also for a proposal made in
  another session), with Approve, Reject and a stale-proposal warning. An open
  diff window also offers **Close**, which dismisses the pending proposal
  without publishing and closes it on every surface; a stale window whose
  proposal is no longer pending closes the same way.
  Cancel closes the pop-up without generating a diff. **Edit spec manually**
  remains a secondary path with a live changed-hunk edit diff leading to the
  human-only approval form (expected revision and evidence required). The card has no ordinary start
  action. A proposal is shown in only one diff window: when the composer
  proposal dock already shows the same proposal, the task card suppresses its
  duplicate diff, and while the task card is showing it the composer dock hides
  it. A new Session
  is opened in the same workspace only when one of the new-session actions is
  chosen. Already-claimed tasks show details without a start or review action;
  an unclaimed verifying task under Ready for agent offers **Start**, which claims it in place;
  a task under Needs a person offers no Start and the start route refuses it;
  **Close/Dismiss** closes the card. With
  `tasksEnabled: false`, the panel hides the task rows and the task
  card dock while keeping the version, sync and collection rows. A failed
  action shows the actual intake/claim/session error, not only a generic retry
  line.
  A parent (program) task is a tracker, never work and never counted in a
  list's task total. It is listed by its next action: a parent that needs a
  person is listed alone under **Needs a person**; otherwise, when one or
  more children are **Ready for agent**, it is one entry in that list with
  its Ready for agent children indented under it; with no agent-work child it
  follows its children's next actor or, if it has no visible child, stands in
  Ready for agent. Children that need a person stand on their own in Needs a
  person, and a child shown without its parent
  carries an **Under …** reference labeled `<parent-id>: <parent-title>`.
  Parent and child rows each have their own clickable task ID and card. A
  nested program gets its own entry, never a child row.
  Task rows are two lines: the title, then a fixed priority glyph column
  (`⇑` critical, `↑` high,
  `–` medium, `↓` low), an ID column sized to the longest visible ID, and a
  stable column for claim state. The task ID is a link-like button; it is
  never truncated or ellipsized.

## Limits

- No Claude Code style status line: DSH shows the same health in the Session
  panel's YAPA section. `yapa_status` and `yapa_capture_status` remain the
  detailed tool output.
- GUI settings cards are not built; edit the `yapa:` settings section, which
  applies live.
- Do not load this bundle and the YAPA MCP server into the same profile: memory
  writes would register twice.

Install, configuration, verification, and uninstall details:
[install.md](install.md). Architecture and integration points:
[architecture.md](architecture.md). Feature parity and known issues:
[../../docs/dsh-parity.md](../../docs/dsh-parity.md).
