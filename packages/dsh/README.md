# YAPA for DeepSeek Harness

`@vuldin/yapa` is the native DeepSeek Harness bundle for YAPA: durable memory and
tasks that the harness injects into every prompt, captures from every turn, and
can share with a team.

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

- 35 always-on `yapa_*` tools (memory, tasks, collections, journal, sync,
  maintenance) plus `yapa_capture_status`, `yapa_memory_expire`,
  `yapa_memory_harvest_summaries`, `yapa_memory_sweep_findings`,
  `yapa_janitor_status`, and the manual triggers `yapa_janitor_now` /
  `yapa_decay_sweep`.
- Recall and open tasks injected at the turn seam, capture after each turn,
  compaction-summary harvest, and a daily contradiction janitor.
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
  configured), the session's collection, this session's
  claimed tasks, open tasks behind a toggle split into lifecycle sections
  (Proposed — needs acceptance, Ready, In progress — unclaimed, Blocked,
  Verifying), each split into those opened by this session and all others (up to
  12 rows per leaf group), last-seven-day flow metrics, and a read-only
  cross-project flow list. Every lifecycle heading is
  collapsible; Proposed starts collapsed.
  Claims held by other sessions are not
  listed. The open-tasks preference
  lives in the browser. Claimed tasks
  come from the local task store (each task carries its claim metadata), not
  from a remote/MCP reader. Every task row has one **Expand** control.
  Expanding opens a full-width task card above the composer in the current
  Session with the task's current details (notes, tags, dependency titles,
  recurrence, origin session, linked memory context, etc.). The card carries
  the actions: a ready task offers **Start here** and **Start in new session**,
  claiming it for the chosen Session and sending the work prompt; a proposed
  task offers **Review here** and **Review in new session**, starting the
  guided review. A new Session is opened in the same workspace only when one of
  the new-session actions is chosen. Verifying and already-claimed tasks show
  details without a start or review action; **Dismiss** closes the card. The
  review agent explains the task, lets the user accept or reject, recommends
  the missing definition-of-ready answers, writes confirmed fields while
  keeping the task proposed, and moves it to ready only after final
  confirmation; an explicit rejection closes it as cancelled, and an abandoned
  review leaves it proposed. With
  `tasksEnabled: false`, the panel hides the flow and task rows and the task
  card dock while keeping the version, sync and collection rows. A failed
  action shows the actual intake/claim/session error, not only a generic retry
  line.
  Task rows are two lines: the title, then a fixed priority glyph column
  (`⇑` critical, `↑` high,
  `–` medium, `↓` low), an ID column sized to the longest visible ID, and a
  stable action column. A task ID is never truncated or ellipsized.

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
