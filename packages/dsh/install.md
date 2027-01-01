# Installing the YAPA DeepSeek Harness plugin

YAPA runs natively inside DSH as the `@vuldin/yapa` bundle. It inserts its own
`yapa` plugin row, registers the `yapa_*` tools, injects recall and open tasks
at the turn seam, captures every turn, and runs its background jobs. No hooks,
no CLAUDE.md/AGENTS.md block, no MCP subprocess.

## Prerequisites

- DSH 0.4.0-rc.1 or a compatible 0.4.x release (`@vuldin/yapa` declares
  `engines.dsh: ^0.4.0-rc.1`; DSH skips the bundle when the running version is
  outside the declared range)
- Node.js 20+
- **Storage** — nothing to install. The embedded local store and in-process
  MiniLM embeddings are the only storage path; documents and vectors live in
  `~/.local/share/yapa/store`. An advanced/testing install can point
  `YAPA_LOCAL_STORE_PATH` at another directory.

## Install

`@vuldin/yapa` is a DSH bundle: its `package.json` declares
`dsh.bundle.patch = ./cordis.patch.yml`, and the patch inserts the `yapa` row.
You do not edit the profile's `cordis.patch.yml` by hand.

### From DSH's Plugin Market (recommended)

1. In DSH, open **Plugins → Plugin Market**. On DSH Desktop, choose **dsh-market**
   under **Plugin market** on the Plugins page first (only one market can be
   enabled at a time). On other DSH installs, add `dshmarket` from **Plugins →
   Add plugin** if the Plugin Market tab is missing, then enable it.
2. Search for **YAPA** (`yapa#dsh`) and choose **Install**. The market takes the
   entry from the
   [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin)
   catalog; the confirmation shows the exact release it will install.
3. If the install asks to allow build scripts, allow `onnxruntime-node` and
   `protobufjs`. If it installs the catalog's prebuilt release tarball, no
   build scripts are needed. Restart if DSH asks; otherwise new sessions pick
   up the plugin.

The listing pins a release. If it offers an older version than the npm latest,
use a manual install below. Installing over an existing copy, or switching
between npm, the tarball and a local link, replaces only the package: the
`yapa` row config in the profile's `cordis.patch.yml` and the memories and
tasks under `~/.local/share/yapa/store` stay.

On DSH Desktop, use **Plugins → Add plugin** (or the Plugin Market) rather than
`dsh plugin --profile web add ...` in a terminal: that command installs into
the separate `web` profile, not the Desktop profile.

### Manual install from npm

```sh
dsh plugin add @vuldin/yapa
```

Name the exact version (`@vuldin/yapa@1.24.0`) when installing a release
published in the last 24 hours: pnpm resolves to releases at least a day old.

### Manual install without build scripts: release tarball

The release also carries a tarball with the runtime dependencies bundled. It
needs no `allowBuilds`, so it works on a clean profile that does not want to
run the embedder's postinstall scripts. Download it from the release, or pass
its URL directly:

```sh
dsh plugin add https://github.com/vuldin/yapa/releases/download/v1.24.0/vuldin-yapa-1.24.0-dsh.tgz
# or a file you downloaded:
dsh plugin add /path/to/vuldin-yapa-1.24.0-dsh.tgz
```

The tarball includes `@huggingface/transformers`, `pg`, and their transitive
dependencies under the package's own `node_modules`. The Storefront/DETAIL
`tarball:` field points at the same asset.

### Manual install from this checkout

```sh
npm install && npm run build:all          # builds packages/dsh/dist
dsh plugin add link:/absolute/path/to/yapa/packages/dsh
```

In the Desktop app, **Plugins → Add plugin** accepts the same local directory
(or the package or tarball URL). After installation the bundle is selected
automatically and its `yapa` row is enabled; restart or let the profile
recompose.

### Clean-profile build approval (required for npm and source installs)

The bundle depends on `@huggingface/transformers` (in-process embeddings) and
`pg`. On a clean profile, pnpm 11/12 installs the embedder's transitive
`onnxruntime-node` and `protobufjs` packages but refuses their postinstall
scripts, and the install exits with `ERR_PNPM_IGNORED_BUILDS`. Before installing
from npm or source, add this to the profile's `pnpm-workspace.yaml` (the
Plugin Market's install prompt offers the same approval when it installs the
npm package):

```yaml
allowBuilds:
  onnxruntime-node: true
  protobufjs: true
```

Or run `pnpm approve-builds` in the profile and select those two packages.
The Desktop **Plugins** UI may offer the same approval when it reports pending
builds. A linked local checkout resolves both from its own `node_modules`, so
the local-development install needs no approval. A release tarball with the
runtime dependencies bundled avoids the build scripts entirely.

## Configure

The plugin reads, lowest to highest precedence:

1. **Environment** — the historic `YAPA_*` variables (for example
   `YAPA_RECALL_RESULTS`).
2. **The `yapa` row's `config:`** in the profile. The **Configuration**
   section directly on **Plugins → YAPA** edits it. An ordinary field change
   restarts the plugin, which re-runs `apply` with the new values. The section
   shows every supported option with an explanation of its values; secret
   fields are write-only. A secret supplied only through the environment is
   not shown as configured: the configured marker reflects the row config or
   a user override.

On DSH 0.3, a `yapa:` section left in `~/.dsh/settings.yaml` by an earlier
install is imported once into the row by the settings migration; after that the
row is the source. The sync database URL is the exception: it carries the
database password, so it is kept in the DSH credential store (entered on
Plugins → YAPA → Configuration, or `YAPA_SYNC_DATABASE_URL` in the
environment), never in the row. A `syncDatabaseUrl` left in the row by an
older YAPA moves into the credential store on the next start.

```yaml
- insert:
    - id: yapa
      name: '@vuldin/yapa'
      config:
        username: YOUR_USERNAME            # used for task ID prefixes
        # syncEnabled: false
        # remoteName: acme                 # the remote's name in the Session panel
```

Folder rules (project roots, customers, folder → collection mappings) are not
settings: they live in `~/.local/share/yapa/scope.json`, shared with the Claude
Code plugin and the `yapa` CLI, and are edited with `yapa scope` or the
`yapa_scope` tool (see [Collections and folder rules](../../docs/collections.md#folder-rules)).
New shared collections are only created from sessions under a project root.

Plugin-only knobs (row config only): `tasksEnabled` (default on; the single
switch for all durable-task features — task tools, task skills, open-task and
task-waiting injection, capture task creation and work tracking, the task
supervisor, due-date reminders, weekly reconciliation schedules, the
task-start, task-review and spec-approval routes and task standing rules),
`taskVerificationStrict` (default on; require the verifying lane and
acceptance evidence before a done completion), `recallResults`, `maxContextBytes`,
`captureMinChars`, and `captureMaxMemories`.

Capture (every completed turn through the aux-LLM extractor, plus harness
compaction summaries), semantic recall injection and the approval gate are
always on; their old toggles are ignored with a warning. Captured candidates
still go through the conservative resolver (a changed fact supersedes and
archives the stale memory); the salience ceiling and resolver distance are the
core `CAPTURE_MAX_SALIENCE` / `CAPTURE_DEDUPE_DISTANCE` settings (defaults
2.0 / 0.25), not user-facing plugin options.

Maintenance jobs (janitor, findings sweep, automatic compaction, summary
harvest, journal consolidation and salience decay) are always on with their
core defaults and environment settings; there is no per-row maintenance
toggle, and the core `YAPA_*` environment variables are the only kill
switches. The manual maintenance tools remain for diagnosis. Auxiliary LLM
calls always use the harness's configured default model route, with reasoning
off; the removed maintenance and advanced settings are ignored with warnings.

With `tasksEnabled: false`, no task documents or events are created, no task
tools or skills are registered, and task actions/blocked items are omitted
from the injected context and `yapa_waiting`; memory capture, recall and
memory-derived waiting still work, and existing task data is preserved and
restored when re-enabled. Existing YAPA-created schedules — titles
`YAPA task reconciliation: …` and `YAPA task due: …` — are not removed
automatically; pause or delete them in the harness schedule list when
disabling tasks so they cannot wake a session that lacks task tools.

### Local dev note (no pnpm)

If `dsh plugin add` cannot run, point the profile at the checkout directly.
The plugin then resolves its dependencies from the checkout's `node_modules`:

```sh
mkdir -p ~/.dsh/profiles/<profile>/node_modules
ln -sfn /absolute/path/to/yapa/packages/dsh ~/.dsh/profiles/<profile>/node_modules/yapa-dsh
```

…and add the `cordis.patch.yml` row shown above to the profile. This is the
fallback; `dsh plugin add` is the supported path.

### Refreshing a local DSH development install

When a DSH profile links this repository's `packages/dsh` checkout, use the
repository command after changes are merged to `main`:

```sh
node scripts/local-dsh-install.mjs
```

It fetches `origin/main`, builds it in a dedicated git worktree under
`~/.local/share/yapa/dsh-releases`, and atomically points
`~/.local/share/yapa/dsh-current` at the new build only after it succeeds. A
failed build removes that attempt and leaves `dsh-current` and the recorded
install state on the last good release. Concurrent refreshes serialize on a
lock.

When the profile links this repository's `packages/dsh` checkout, the command
migrates it once to the stable `dsh-current` path (backing up `package.json`
and `pnpm-lock.yaml`) and updates the known DSH launcher hook
`~/.local/bin/dsh-next-launch` to call the repository command. It never installs
the development checkout or a session worktree as the release: the build comes
from the fetched `origin/main` commit. On a device with no local DSH profile
that links YAPA it is a successful no-op.

Run it once after this version is merged on a host with a dev-linked profile;
the installed release is then refreshed through the launcher hook at DSH
starts. A project's `yapa-rules` block can also run the command as a
`post_merge` rule after the merge is verified; project-yapa enables that rule
in a later owner-approved revision. After a refresh, restart DSH to load the
new `installedCommit` recorded in `~/.local/share/yapa/dsh-install-state.json`.
Use `--help` for the path options (`--repo`, `--state-root`,
`--dsh-profiles-root`, `--launcher`) and `--quiet`.

For project-yapa's own development, verify changes from the local `main`
checkout before pushing; see
[Local-main verification](../../docs/local-development.md).

## Verify

In any session:

- `yapa_status` — embedded store path, username, sync state.
- `yapa_capture_status` — turns judged, memories stored, failures by stage,
  session summaries not harvested yet.
- Store something with `yapa_memory_store`, start a **new** session, ask about
  the topic: the recalled memory appears in the injected context.
- `yapa_task_create` with a due date → when `tasksEnabled` is on, it also
  becomes a `schedule_create` reminder.
- Open the **Session panel** (its toggle is the first Session header utility).
  The **YAPA** section shows the version, sync (when configured),
  the session's collection, this session's claimed tasks, then the collapsed
  action lists **Needs a person** and **Ready for agent**, with each task row
  marking its lifecycle stage. With
  `tasksEnabled: false` the task UI and the task card are hidden.
- Destructive calls (`yapa_collection_delete`, `yapa_memory_forget`,
  `yapa_task_delete`) trigger
  the harness approval prompt in ask-policy sessions. Under `never` policy no
  prompts are shown and calls proceed; the
  `confirm: true` params remain as a second gate where money is spent.
- `yapa_memory_expire` previews age-based archiving; `yapa_memory_harvest_summaries`
  previews the session-summary harvest; `yapa_memory_sweep_findings` judges
  open findings; `yapa_sync` with `action: repush` re-sends shared data to a
  new remote. These are the DSH equivalents of the Claude Code CLI's
  `yapa memory expire`, `yapa memory harvest-summaries`,
  `yapa memory sweep-findings`, `yapa janitor status`, and `yapa sync repush`.

## Uninstall

In DSH, uninstall it from **Plugins → Plugin Market → Installed** (or the
Plugins page). From the CLI:

```sh
dsh plugin remove @vuldin/yapa
```

Removing the bundle removes its `yapa` row and all registrations. Collections
(memories and tasks) are preserved in `~/.local/share/yapa/store`. Delete a collection first with
`yapa_collection_delete` if you want a clean removal (a non-empty shared
collection needs `confirm` set to its name, and is deleted for every teammate).

## Coexistence note

Do not load BOTH this bundle and the MCP server (`yapa-mcp` via DSH's
`mcp-client`, tools named `mcp__yapa__*`) into the same profile — memory
writes would double-register. Pick one: the bundle for DSH-native use, the MCP
server for Claude Code / Cursor / OpenCode.
