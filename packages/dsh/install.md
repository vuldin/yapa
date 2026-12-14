# Installing the YAPA DeepSeek Harness plugin

YAPA runs natively inside DSH as the `@vuldin/yapa` bundle. It inserts its own
`yapa` plugin row, registers the `yapa_*` tools, injects recall and open tasks
at the turn seam, captures every turn, and runs its background jobs. No hooks,
no CLAUDE.md/AGENTS.md block, no MCP subprocess.

## Prerequisites

- DSH 0.3.0-rc.1 or later (`@vuldin/yapa` declares `engines.dsh: ^0.3.0-rc.1`)
- Node.js 20+
- **Storage, one of:**
  - **Embedded (the plugin default)** — nothing to install. Documents + vectors
    live in `~/.local/share/yapa/store` (override with `localStorePath`).
  - **ChromaDB v2** (opt-in via `storage: chroma`):
    - Docker: `docker run -d --name chromadb --restart unless-stopped -p 8000:8000 -v chromadb_data:/data chromadb/chroma`
    - pip: `pip install chromadb && chroma run --host 0.0.0.0 --port 8000`

## Install

`@vuldin/yapa` is a DSH bundle: its `package.json` declares
`dsh.bundle.patch = ./cordis.patch.yml`, and the patch inserts the `yapa` row.
You do not edit the profile's `cordis.patch.yml` by hand.

### From the published package (once released)

```sh
dsh plugin add @vuldin/yapa
```

Name the version (`@vuldin/yapa@1.23.0`) when installing a release published in the
last 24 hours: pnpm resolves to releases at least a day old.

### No build scripts: release tarball

The release also carries a tarball with the runtime dependencies bundled. It
needs no `allowBuilds`, so it works on a clean profile that does not want to
run the embedder's postinstall scripts. Download it from the release, then:

```sh
dsh plugin add /path/to/vuldin-yapa-1.23.0-dsh.tgz
```

The tarball includes `@huggingface/transformers`, `pg`, and their transitive
dependencies under the package's own `node_modules`. The Storefront/DETAIL
`tarball:` field points at the same asset.

### From this checkout

```sh
npm install && npm run build:all          # builds packages/dsh/dist
dsh plugin add link:/absolute/path/to/yapa/packages/dsh
```

In the Desktop app, **Plugins → Add plugin** accepts the same local directory.
After installation the bundle is selected automatically and its `yapa` row is
enabled; restart or let the profile recompose.

### Clean-profile build approval (required for pnpm)

The bundle depends on `@huggingface/transformers` (in-process embeddings) and
`pg`. On a clean profile, pnpm 11/12 installs the embedder's transitive
`onnxruntime-node` and `protobufjs` packages but refuses their postinstall
scripts, and `dsh plugin add` exits with `ERR_PNPM_IGNORED_BUILDS`. Before
installing, add this to the profile's `pnpm-workspace.yaml`:

```yaml
allowBuilds:
  onnxruntime-node: true
  protobufjs: true
```

Or run `pnpm approve-builds` in the profile and select those two packages.
The Desktop **Plugins** UI may offer the same approval when it reports pending
builds. A linked local checkout resolves both from its own `node_modules`, so
the local-development install needs no approval. A release tarball with the
runtime dependencies bundled avoids the build scripts entirely, if one is
published.

## Configure

The plugin reads, lowest to highest precedence:

1. **Environment** — the historic `YAPA_*` variables (for example
   `YAPA_CHROMA_URL`).
2. **The `yapa` row's `config:`** in the profile. The native **Plugins →
   YAPA → Configuration** form edits it. An ordinary field change restarts the
   plugin, which re-runs `apply` with the new values.

On DSH 0.3, a `yapa:` section left in `~/.dsh/settings.yaml` by an earlier
install is imported once into the row by the settings migration; after that the
row is the source. Secrets belong in the row's config or the environment, as
with any plugin config.

```yaml
- insert:
    - id: yapa
      name: '@vuldin/yapa'
      config:
        username: YOUR_USERNAME            # used for task ID prefixes
        # storage: local                   # default; or chroma
        # chromaUrl: http://localhost:8000
        # syncEnabled: false
        # syncServiceUrl: https://…        # optional remote sync
        # syncMcpUrl: https://…            # or a remote serving the Sync API over MCP
        # syncMcpTokenCmd: '…'             # command printing its bearer token
        # syncMcpTool: remote__yapa_sync   # only if the tool name is ambiguous
        # remoteName: acme                 # the remote's name in the Session panel
```

Folder rules (project roots, customers, folder → collection mappings) are not
settings: they live in `~/.local/share/yapa/scope.json`, shared with the Claude
Code plugin and the `yapa` CLI, and are edited with `yapa scope` or the
`yapa_scope` tool (see [Collections and folder rules](../../docs/collections.md#folder-rules)).
New shared collections are only created from sessions under a project root.

Plugin-only knobs (row config only): `injectRecall`, `injectTasks`,
`recallResults`, `maxContextBytes`, `autoJournalConsolidate`, `decayOnStartup`,
`scheduleBridge` (due-dated tasks become `schedule_create` reminders),
`captureCompaction` (harness compaction summaries are stored as memories),
`captureResponses` (every completed turn is judged by the aux-LLM extractor and
durable findings are auto-stored, tagged `auto-capture`, salience-capped — see
`captureMinChars`, `captureMaxMemories`, `captureMaxSalience`,
`captureDedupeDistance`; candidates that collide with existing memories go
through the conservative resolver, which can supersede — archive — a stale
memory when a fact has changed), `janitorEnabled` / `janitorMaxPairs` (daily
contradiction sweep; manual trigger: `yapa_janitor_now`, status:
`yapa_janitor_status`), `trainingPipeline` (expose the 18 ML-ops tools —
curation/buckets/system-prompt/training/eval/adapter — default off; flipping it
restarts the plugin and re-registers the catalog), `promotedSection`
(system-prompt-bucket memories render as a live prompt section),
`standupSkill` (registers the `yapa-standup`, `yapa-work` and `yapa-reconcile` skills),
`auxProvider` / `auxModel` (route for curation/synthesis/judge/extractor LLM
calls; defaults to the harness's configured default model), and
`auxReasoningEffort` (default `off`: aux calls produce JSON and should not
spend the output cap on reasoning; set a route effort such as `low`/`high` if
the aux model rejects `off`).

### Local dev note (no pnpm)

If `dsh plugin add` cannot run, point the profile at the checkout directly.
The plugin then resolves its dependencies from the checkout's `node_modules`:

```sh
mkdir -p ~/.dsh/profiles/<profile>/node_modules
ln -sfn /absolute/path/to/yapa/packages/dsh ~/.dsh/profiles/<profile>/node_modules/yapa-dsh
```

…and add the `cordis.patch.yml` row shown above to the profile. This is the
fallback; `dsh plugin add` is the supported path.

## Verify

In any session:

- `yapa_status` — storage backend (embedded store path or ChromaDB health),
  embedding provider, sync state.
- `yapa_capture_status` — turns judged, memories stored, failures by stage,
  session summaries not harvested yet.
- Store something with `yapa_memory_store`, start a **new** session, ask about
  the topic: the recalled memory appears in the injected context.
- `yapa_task_create` with a due date → it also becomes a `schedule_create`
  reminder (`scheduleBridge`).
- Open the **Session panel** (its toggle is the first Session header utility).
  The **YAPA** section shows the version, sync/remote/capture health, the
  session's collection, this session's claimed tasks, and an **Open tasks**
  toggle for the collection's unclaimed open tasks.
- Destructive calls (`yapa_collection_delete`, `yapa_memory_forget`,
  `yapa_task_delete`, training/promotion tools, `yapa_storage_import`) trigger
  the harness approval prompt in ask-policy sessions (`approvalGate`, default
  on). Under `never` policy no prompts are shown and calls proceed; the
  `confirm: true` params remain as a second gate where money is spent.
- `yapa_memory_expire` previews age-based archiving; `yapa_memory_harvest_summaries`
  previews the session-summary harvest; `yapa_memory_sweep_findings` judges
  open findings; `yapa_sync` with `action: repush` re-sends shared data to a
  new remote. These are the DSH equivalents of the Claude Code CLI's
  `yapa memory expire`, `yapa memory harvest-summaries`,
  `yapa memory sweep-findings`, `yapa janitor status`, and `yapa sync repush`.

## Uninstall

```sh
dsh plugin remove @vuldin/yapa
```

Removing the bundle removes its `yapa` row and all registrations. Collections
(memories and tasks) are preserved — in `~/.local/share/yapa/store` (local
store) or ChromaDB, per your `storage` setting. Delete a collection first with
`yapa_collection_delete` if you want a clean removal (a non-empty shared
collection needs `confirm` set to its name, and is deleted for every teammate).

## Coexistence note

Do not load BOTH this bundle and the MCP server (`yapa-mcp` via DSH's
`mcp-client`, tools named `mcp__yapa__*`) into the same profile — memory
writes would double-register. Pick one: the bundle for DSH-native use, the MCP
server for Claude Code / Cursor / OpenCode.
