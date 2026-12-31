# YAPA × DSH — Architecture

How the `yapa` plugin integrates into the DeepSeek Harness, how the storage
layer works, how to run it, and how to verify it. For install steps see
[install.md](install.md); for the MCP frontend see the root README.

## Overview

```
┌──────────────────────────── DeepSeek Harness process ───────────────────────────┐
│                                                                                 │
│  yapa plugin (cordis, effect-scoped)                                            │
│  ├── 36 yapa_* tools .............. ctx.tools.register(defineTool(...))         │
│  ├── rules prompt section ......... ctx.systemPrompt.section (order 190)        │
│  ├── pre-step injector ............ ctx.on('agent/pre-step', ...) waterfall     │
│  ├── session lifecycle ............ session/disposed → journal consolidate      │
│  ├── skills ....................... ctx.skills.register ('yapa-standup')        │
│  ├── plugin config ................ yapa row `config:` / native form           │
│  ├── LLM bridge ................... aux calls (capture/janitor/etc.) via ctx.llm │
│  ├── schedule bridge .............. due tasks → schedule_create reminders       │
│  ├── compaction capture ........... compaction/summary → memory                 │
│  ├── response capture ............. turn buffer → aux extractor → memory        │
│  ├── task supervisor .............. session events/tools → claim/close tasks    │
│  ├── approval gate ................ tools/pre-execute → ask (ask-policy only)   │
│  └── timers ....................... cordis interval: decay sweep, sync cycle    │
│                          │                                                      │
│                    @yapa/core (harness-neutral)                                 │
│                          │                                                      │
│                VectorStore port                                                 │
│                          │                                                      │
│                    local adapter                                                │
└──────────────────────────┼──────────────────────────────────────────────────────┘
                           ▼
                ~/.local/share/yapa/store/*.json
```

## Integration points (what DSH gives yapa)

| YAPA need | DSH seam | Notes |
|---|---|---|
| Tools | `ctx.tools.register(defineTool)` | Structured outputs validated against `output.schema`; `render()` projects to model-facing markdown (parity with the MCP server's text); `presentCall`/`presentResult` give GUI cards; `timeoutMs`, `isConcurrencySafe` opt into scheduling. 38 tools register by default. The six DSH-only maintenance tools (`yapa_capture_status`, `yapa_memory_expire`, `yapa_memory_harvest_summaries`, `yapa_memory_sweep_findings`, `yapa_janitor_status`, `yapa_impact_digest`) and `yapa_janitor_now` / `yapa_sync` close the gap with the CLI. Task-surface tools, including `yapa_project_spec`, are hidden when tasks are disabled. |
| Standing behavioral rules | `ctx.systemPrompt.section({name: 'yapa:rules', order: 190, text})` | Replaces the CLAUDE.md/AGENTS.md install block. Includes the boundary rules vs `todo_write` / `create_goal` / `schedule_create`. |
| Per-prompt recall + task surfacing | `agent/pre-step` waterfall | Runs after the inbox claim with the turn's actual messages. Splice position: immediately after the last claimed message (same pattern as `dsh-agent-instructions`). Injected as a durable `source: {kind: 'yapa', form: 'recall'}` message; DSH 0.3 removed the shared `plugin` kind, and `injector.ts` augments `MessageSourceMap` with `yapa` on `@deepseek-ai/dsh-llm/types` (the DSH 0.4 location). Fail-open: store errors degrade to no context. **Not** `system-prompt/assemble` — the loop assembles before appending `user/message`, so the current prompt is invisible there (found in acceptance testing). |
| Session lifecycle | `session/created` / `session/disposed` | Journal drafts are keyed by DSH session id (`exec.agent.id`); consolidation runs automatically on dispose. |
| Background loops | Effect-scoped native intervals (unref'd) | Decay (hourly due-check) and the other maintenance loops replace the MCP server's process-level `setInterval`; they die cleanly with the plugin (HMR-safe). |
| User config | The row's `Config` (exported as `Config`) | Two layers: env (`YAPA_*`) < the `yapa` row's `config:`. The client registers `plugins.bundle.config` for `@vuldin/yapa`, rendering a Configuration section directly on the bundle page; the Host settings route (`GET`/`POST /api/yapa.settings`) reads the active row config and saves through the `configEditor`, which validates the full Config and restarts the plugin, re-running `apply`. DSH's settings migration imports a legacy `settings.yaml` `yapa:` section into the row once. |
| Configuration section | Client: `plugins.bundle.config`, keyed `@vuldin/yapa`. Host: `GET`/`POST /api/yapa.settings`. | The section is rendered directly on the YAPA page (between its description and rows), with every row option grouped and explained. It reads non-secret values from the Host and writes revision-free field operations through `configEditor.edit`; secrets stay Host-side (only a configured marker crosses the wire). Registration exists only while the bundle is enabled. |
| Auxiliary LLM (capture, janitor, compaction, findings sweep, harvest) | `ctx.llm.stream()` | `setHostLLMCaller` in core funnels every aux call through one override; the plugin routes to the harness default model. No separate API keys. |
| Aux-LLM default route | `ctx.settings.describe()` | DSH 0.3 has no settings namespace lookup; the `agent-default-model` entry's live value supplies the route. Reasoning effort is fixed `off` for JSON aux work. Read-only: the plugin never writes profile state. |
| Project specs | Core `ensureProjectSpec` from the injector and session collection; task admission; authenticated spec routes | On first introduction to a project-scoped collection the generic baseline is copied as revision 1 and activated; global, internal and ambiguous scopes are skipped and provisioning failures are logged. Task admission checks against the active revision at creation and, when a pending task's check is missing, stale or non-conforming, at the claim attempt. The snapshot and task card carry spec checks, gates and next actors. Human approvals use the task-card spec form and authenticated routes; agent tools never approve a human-approved revision. |
| Durable reminders | `schedule_create` tool dispatch | `tools/result` observer on `yapa_task_create`/`yapa_task_update` bridges due dates. Best-effort: absent schedule plugin or non-root agent → silent skip. |
| Task-backlog reconciliation | `session/event` (first direct human message) + schedule service | `reconcile-schedule.ts` ensures one weekly schedule per project collection (`YAPA task reconciliation: <collection>`) that opens a new session in that workspace; the prompt sends the session through the `yapa-reconcile` skill to drain up to three `cleanup:reconcile` batches, and refreshes an older stored prompt. Core `task_next` offers the bounded `cleanup:reconcile` item (including lapsed `in_progress` tasks with no live claim) and task review metadata (`reviewed_at`, `verified_commit`). Skips global scope, workspace-less sessions, and collections with no open tasks; `tasksEnabled` turns it off. |
| Knowledge surviving context compaction | `session/event` → `compaction/summary` | The harness's own distilled summary is stored as an episodic memory (salience 1.5, tagged `compaction`). |
| Capturing findings from agent responses | `session/event` → `user/message` / `assistant/message` / `turn/end` | Per-session turn buffer judged once per turn by the aux-LLM **extractor** (`curation/extractor.ts`, versioned prompt). Heuristic prefilter (min chars, skip blocked turns) gates the LLM call. Candidates then go through **retrieve-then-decide**: near neighbors are presented to the conservative **resolver** (`curation/resolver.ts`) which picks skip / add / supersede — a changed fact *replaces* the stale memory (old one archived with `superseded_by`, recoverable) instead of being lost to dedup; a mid-turn agent-side `yapa_memory_store` still dedupes to skip. Auto-captured memories are clamped (salience ≤ core `CAPTURE_MAX_SALIENCE`, default 2.0), tagged `auto-capture`, and carry provenance metadata (`session_id`, `turn`, prompt versions). The next injection surfaces a one-line capture notice. Fully async and fail-open — extraction never blocks the agent loop. |
| Task supervision | `session/event` (todo, tool, prompt) + `tools/result` (task tools, goals) | `task-supervisor.ts` adopts or creates the session's umbrella task, claims it on real work, and feeds todo/tool/owned-task context to the turn extractor. The extractor returns work items; core `tasks/supervise.ts` claims in-progress work, closes certain completions, records completed work as closed ledger tasks, leaves doubtful work open, and mutates only session-owned tasks. Session end releases claims on unfinished work. `tasksEnabled` turns it off. |
| Contradiction hygiene over time | Effect-scoped native interval (daily) + `yapa_janitor_now` tool | The **janitor** (`curation/janitor.ts`) scans for near-duplicate pairs already in the store (agent-side stores bypass the capture gate) and runs the same conservative resolver: same-fact duplicates archived (`duplicate_of`), stale memories superseded by merged updates, distinct facts kept. Bounded per run by core `JANITOR_MAX_PAIRS` (default 20), fail-open per pair. Same reversible archive contract as memory compaction (`archived: true`, filtered from recall/list by default). |
| Destructive-op safety | `tools/pre-execute` → `{kind: 'ask'}` | Gated list; only fires when the session's effective approval policy is `ask`. The policy comes from `ctx.approval.overrideOf(session)` (DSH 0.3), falling back to `DSH_PERMISSION_MODE`, which is how the base profile seeds `danger-full-access = never`. Headless without an answerer fails closed. |
| Session panel status + tasks | Host: `connection.fetch.register` (`GET /api/yapa.status`, `POST /api/yapa.task-start`, `POST /api/yapa.task-review`, `POST /api/yapa.task-spec-change`, `GET /api/yapa.spec`, `POST /api/yapa.spec-approve`). Client: a static `conversation.session.panel.section` (id `yapa`, order 150) and a `conversation.input.dock` task card (id `yapa-task-card`, order 30). | The snapshot reads the sync/update health records, plus the session's scope, tasks and their local claim metadata, including definition-of-ready and experiment fields, missing ready fields for proposed tasks, each task's spec check, admission result, gate/next actor, spec-change request metadata and single-batch spec-change metadata (change items, review-brief version/text, freeze/proposal state). Only this Session's claimed tasks are listed; claims held by other sessions/teammates are omitted. Unclaimed open tasks come in two Host-paged action lists (Needs a person, Ready for agent), collapsed, the same in every session; each row marks its lifecycle stage (intake, ready, in progress, verifying), and the ready list consumes the shared ready-queue classification and names an agent-side wait without a remote claim read. Program trackers are listed but excluded from task counts. Availability flags render an unavailable collection/task read instead of empty. Every task row's task ID is a button that opens a full-width card above the composer with the task's current details. A ready task offers Start here / Start in new session (claiming it for the chosen Session); a pending task whose check is missing, stale or non-conforming offers Start when its gate is agent-side, and the start claim runs a fresh check; an unclaimed verifying task under Ready for agent offers Start, which claims it in place; a task under Needs a person is not offered Start and the start route refuses it; a proposed task offers Move to ready only when its current spec check conforms and its definition of ready is complete (otherwise the gate and reason are shown), plus Reject, Close and Edit in session/new session; a pending task behind a human-next spec gate is not offered Start; a spec-change batch or legacy request instead opens on a scrollable pop-up listing batch change items and its versioned review brief (goal plus generation detail; saved with the expected brief version so a stale save is refused with the current version and text and the edit kept, and another drafting owner is named) with View Diff / Cancel actions; View Diff saves the text and generates or reveals a proposal against the currently active spec (from any session via the request-filtered proposals list) showing only changed sections with their clause diffs (or changed hunks when text outside clauses changes), with Approve and Reject and stale warnings, while Cancel closes without generating a diff; `yapa_spec_request` opens proactive needs as change items on the one open batch and `yapa_spec_propose` freezes the batch's change set for the proposal; the manual edit form remains a secondary path with a live changed-hunk diff preview; a proposal is shown in only one diff window: the task card suppresses its diff when the composer proposal dock already shows it, and the dock hides a proposal the task card is showing; each diff window offers Close, which dismisses the pending proposal on every surface. Claimed cards explain the blocking state. The task-start and task-review routes return intake, claim, definition-of-ready, spec-admission and person-gate errors with messages; the spec approval route refuses stale expected revisions, invalid evidence and requests that are not open spec-change requests. The card displays those errors; Close/Dismiss clears the card. When `tasksEnabled` is false the Host skips task/flow reads and the panel/dock render no task or flow UI, while no task or spec route is registered. The section is not a `sessionPanelActivities` entry: the Session island is only for ongoing work, never status. The client bundle imports no Harness Client package and uses theme tokens. |

### Session panel section

The Host half registers `GET /api/yapa.status?session=<SessionId>` on
Connection's authenticated exact Fetch route when the connection service is
present. It returns a small sanitized snapshot: version and release hint, sync
health, the session's detected collection, and the collection's
claimed/open tasks. Claim details come from the local task store: each task's
`claim` metadata (synced with the task) carries holder/session/expiry, with
this Session's local held marker as a fallback for a task that predates it. A
task is listed as claimed only when that local claim identifies the current
Session; claims held by another Session are hidden. No remote or MCP read is
needed for the panel. Claimed tasks are returned in full;
every unclaimed open task goes into `lists`: Needs a person (`needsHuman`) and
Ready for agent (`ready`), built uncapped and returned one page each
(`needsPage`/`readyPage`/`pageSize` query parameters; the panel asks for 15
entries). The ready list uses the shared ready-queue classification (with the
queue's reason for an agent-side wait) using local claims, without a remote
claim read. Each row marks its lifecycle stage. `open` keeps only the
unclaimed count. The snapshot
also marks a collection that could not be resolved and tasks that could not be
read, and the client shows those as unavailable rather than as an empty collection.
The client sends the workspace path it already has for the Environment row
(`useProjection('workingDirectory')`, session cwd, or workspace path) as `cwd`;
the Host uses it when a newly selected Session is not live in its registry yet,
so the first status request can resolve the collection.

Before building the snapshot, a status request refreshes the release check
when `update-check.json` is more than five minutes old, so a newer release
appears on the version line (`v<current> (v<latest> available)`) without
waiting for the daily background check. The refresh is throttled per
update-state file and fails open.

The Client half (`src/client/index.ts`, built to `dist/client.js` in the module
loader's factory format) registers one static section plus its `yapa` locale
dictionaries. It polls the route every 30 seconds and on focus/visibility while
the section is mounted, aborts stale requests, and cleans up listeners and the
timer. It installs no global DOM, writes no DOM outside its component, imports
only the baseline `react` module, and styles with `--dsw-alias-*` tokens. The
open-tasks toggle is stored in `localStorage` under `dsh.yapa.openTasks`.

## Storage layer

### The port (`packages/core/src/store/`)

Every core module talks to `VectorStore` via free-function delegates in
`store/index.js` (`addDocument`, `queryDocuments`, `getDocumentsByFilter`, …).
`getStore()` returns the installed store or creates the embedded local store
at `LOCAL_STORE_PATH`; hosts install explicitly with `setStore()`.

### Embedding

Embeddings are always computed **in-process** by MiniLM-L6-v2 (quantized ONNX
via `@huggingface/transformers`), cached under the HF cache dir. There is no
provider or model selection.

### cosine distance contract

Distances are cosine, in `[0, 2]` (norm-safe).

### The local (embedded) store

- **Layout**: one JSON file per collection, `~/.local/share/yapa/store/<name>.json`
  (advanced/testing override: `YAPA_LOCAL_STORE_PATH`).
- **Writes**: atomic tmp-file + rename; serialized per collection through a
  promise chain; each `updateDocumentsBatch` flushes once (decay sweeps no
  longer rewrite per document).
- **Reads**: whole collection in memory; brute-force cosine scan. Measured at
  1,000 docs: ~3ms median query including embedding; exact (no ANN error).
- **Vector-space partition**: each document records `embedding_model`;
  queries skip mismatched docs. Vectors written under the historical
  `chromadb:default` identity are the same MiniLM vectors and remain readable.
- **Multi-process freshness**: every operation stats the collection file and
  reloads when another process rewrote it (GUI + headless share safely).
  Atomic renames prevent torn reads; the residual same-instant writer race is
  accepted for the single-user design point (a lockfile is listed in
  [future work](../../docs/future-work.md)).
- **Metadata shape** round-trips through the historical `toChroma`/`fromChroma`
  adapter, so stored records remain compatible with synced documents.

### Topology decision (2026-08-19)

The local store is the single-user working set (bounded count, one user,
possibly concurrent sessions). **PostgreSQL+pgvector is exclusively the
multi-user sharing layer** (team merge point), reached through the sync
subsystem — which reads through the same `VectorStore` port. There is no
second local or shared vector backend.

## Startup

DSH plugin (desktop profile shown):

```sh
# install: DSH Plugin Market, or manually:
dsh plugin add @vuldin/yapa              # or: dsh plugin add link:/path/to/yapa/packages/dsh
# the bundle's cordis.patch.yml inserts its own `yapa` row; configure it in Plugins

dsh                                       # everything starts with the harness
```

No database or vector server to start: the plugin and the MCP server both use
the embedded local store. The MCP server is `node packages/mcp/dist/index.js`.

## Verification

1. `yapa_status` → reports the embedded store path, username and sync state.
2. `yapa_memory_store` a fact → **new session** → ask about the topic → the
   memory appears automatically in the injected `# YAPA Context` block (look
   for the `plugin/yapa` recall message in the transcript).
3. `yapa_task_create` with `due: tomorrow` → `schedule_list` shows the bridged
   reminder; `yapa_task_list` shows the task in any later session.
4. `yapa_collection_delete` (or another gated tool) → an approval prompt in
   ask-mode sessions; a clear fail-closed error headless.
5. Configuration: on **Plugins → YAPA**, use the **Configuration** section
   directly on the page (e.g. set `recallResults` to 5) → the plugin restarts
   and the next prompt uses it.
6. Data on disk: `~/.local/share/yapa/store/<collection>.json` is
   human-readable JSON (ids, content, metadata, 384-dim vectors).
7. Tests: `npm test` at the repo root (core + plugin suites).

## Tested acceptance history (branch `dsh-plugin`)

- Headless store → fresh-process auto-recall; task surfacing; skill load;
  LLM bridge through the harness route; approval-gate denial without an
  answerer. The `system-prompt/assemble` → `agent/pre-step` injector fix was
  caught by this loop.
- DSH 0.3.0-rc.1: bundle install (`application: applied`), 35 `yapa_*` tools
  visible, the `yapa` Config entry projected with a schema, `yapa-standup` /
  `yapa-work` in the skill catalog, and the `# YAPA Context` block injected —
  verified live in the Desktop profile. `tsc` against the 0.3 APIs plus the
  plugin's 47-test suite pass.
- DSH 0.4.0-rc.1: the rebuilt bundle activated in an isolated host
  (temporary `DSH_HOME`/`HOME`, copy of the Desktop profile, sync off);
  `/api/yapa.status` returned 200 with version 1.24.0 and tasks enabled. The
  build and type-check used the 0.4.0-rc.2 packages; DSH suite 635 tests and
  the root suite pass. The client slot contracts compile against the 0.4
  client packages.
