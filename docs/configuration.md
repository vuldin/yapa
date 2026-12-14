# Configuration

Folder rules (project roots, customers, folder → collection mappings, collections that keep their records elsewhere) aren't options: they live in one file on this machine, edited with `yapa scope`. See [Collections and folder rules](collections.md#folder-rules).

## Claude Code plugin options

Set at install (`claude plugin install yapa@yapa --config key=value`, repeatable), or later with `/plugin` → Configure options, or `echo '{"remote_name":"acme"}' | claude plugin configure yapa@yapa --values-stdin`.

| Option | Default | Meaning |
|---|---|---|
| `username` | OS login name | Name on task IDs and on everything you sync (with the sync service it comes from your Google account; this is then informational) |
| `storage` | `local` | `local` embedded store (no server) or `chroma` |
| `chroma_url` | `http://localhost:8000` | ChromaDB server when `storage` is `chroma` |
| `sync_enabled`, `sync_service_url` | off | Team sync with a remote that serves the Sync API over HTTP, such as the YAPA sync service, signed in with a Google ID token (`gcloud auth login`) |
| `sync_mcp_url`, `sync_mcp_token_cmd`, `sync_mcp_tool` | empty | Team sync with a remote that serves the Sync API as an MCP tool, signed in with the token the command prints ([Connecting to a remote](connecting-to-a-remote.md#a-remote-served-over-mcp)) |
| `sync_database_url`, `sync_ca_cert` | _(empty)_ | Advanced/self-host: direct PostgreSQL+pgvector URL (ignored when a service or MCP URL is set; stored in the system credential store) |
| `remote_name` | _(empty)_ | Your team's sync remote's name on the status line: `yapa@v<version> <-> <name>` (see [The status line](sync.md#the-status-line)) |
| `statusline` | on | Add YAPA's status line to `~/.claude/settings.json` at session start (an existing one is kept; removing YAPA's keeps it removed) |
| `status_label` | _(empty)_ | Deprecated: use `remote_name` (still read when that is empty) |
| `response_capture` | on | After each turn: capture durable findings (typed: finding, decision made, limitation, question, idea) and record what the turn settles in open decisions, questions and findings (see hooks below) |
| `janitor_enabled` | on | Once a day, judge up to 20 pairs of your near-duplicate memories and archive or merge the duplicates ([The janitor](memory.md#the-janitor)) |
| `summary_harvest_enabled` | on | After each context compaction, harvest the summary's durable facts into ordinary memories, which sync; an hourly job retries what didn't finish ([Session summaries](memory.md#session-summaries)) |
| `summary_harvest_backlog` | `review` | Session summaries stored before 1.21: `review` waits for `yapa memory harvest-summaries` (they are kept until then); `auto` lets the hourly job harvest them ([Session summaries](memory.md#session-summaries)) |
| `sync_session_summaries` | off | Also push the raw compaction summaries to the sync remote (they hold your messages, local paths and tool errors) |

### Automatic curation jobs

These run from the host's background timer, without an agent turn. Under DSH the same switches are the `yapa` row's `findingsSweepEnabled`, `autoCompaction`, `captureTasksEnabled` and `captureMaxTasks`; the intervals and limits come from the `YAPA_*` variables below. The DSH row also has `taskSupervisor` (default on), which tracks each session's tasks automatically; see [Automatic task supervision](tasks.md#automatic-task-supervision-dsh). `taskReconcileSchedule` (default on) additionally ensures a weekly unattended backlog-reconciliation schedule exists for each project workspace; see [Task-backlog reconciliation](tasks.md#task-backlog-reconciliation).

- **Findings sweep** (daily, on): closes only the open findings the curation model calls progress notes or superseded by a newer memory. `keep` findings are left alone. `capture status` reports the last run.
- **Auto-compaction** (daily, on): when a collection is over `YAPA_COMPACTION_THRESHOLD`, the aux model writes a rolling summary for one suggested group and its members are archived behind it (recoverable with `memory_update` `restore: true`). Typed, pinned, read-only and unharvested memories are never folded.
- **Tasks from capture** (on): the turn extractor also returns concrete follow-ups. Explicit requests/commitments become `auto` tasks; observed defects and ideas become `needs-human` tasks. Existing open tasks are deduped by similarity, and at most `YAPA_CAPTURE_MAX_TASKS` are created per turn (overflow is kept as a backlog note).

## Environment variables

All options use the `YAPA_` prefix and are set as environment variables in your MCP host config. Under the DSH bundle, the same values live in the `yapa` row's `config:` (camelCase: `chromaUrl`, `syncEnabled`, …), which the native **Plugins → YAPA → Configuration** form edits; an ordinary field change restarts the plugin, and `YAPA_*` environment variables stay the lowest layer. A `yapa:` section left in `~/.dsh/settings.yaml` by an earlier DSH version is imported into the row once. The DSH row also accepts `remoteName` (the Claude Code `remote_name` equivalent) for the Session panel; the Claude-only `statusline` and `status_label` options do not apply there. See `.env.example` for the full list.

| Variable | Description | Default |
|----------|-------------|---------|
| `YAPA_STORAGE` | `chroma` \| `local` (embedded store, no server) | `chroma` for a server registered by hand; the Claude Code and DSH plugins default to `local` |
| `YAPA_LOCAL_STORE_PATH` | Root dir for the embedded store | `~/.local/share/yapa/store` |
| `YAPA_CHROMA_URL` | ChromaDB server URL (when `YAPA_STORAGE=chroma`) | `http://localhost:8000` |
| `YAPA_USERNAME` | Username for task ID prefixes and sync attribution | OS login name |
| `YAPA_SCOPE_FILE` | The [folder rules](collections.md#folder-rules) file | `~/.local/share/yapa/scope.json` |
| `YAPA_EMBEDDING_PROVIDER` | Embedding provider — `chromadb` is in-process MiniLM (zero-config, no server call); `fireworks`/`openai`/`voyage`/`ollama` use HTTP APIs | `chromadb` |
| `YAPA_SALIENCE_DECAY_RATE` | Per-day decay multiplier for episodic memories (semantic: its square root) | `0.98` |
| `YAPA_SALIENCE_RANKING_WEIGHT` | How much salience influences retrieval ranking (0.0 = pure distance, higher = salience-dominant) | `0.15` |
| `YAPA_SALIENCE_BOOST_MAX_DISTANCE` | Recall hits closer than this cosine distance count as a use and boost salience | `0.5` |
| `YAPA_SALIENCE_MAX_BOOSTS_PER_DAY` | Max boosts per memory per UTC day | `3` |
| `YAPA_SESSION_SUMMARY_RETENTION_DAYS` | Days your own compaction summaries are kept; the daily decay sweep archives older ones (still reachable with `memory_list` `include_archived`, or `memory_recall` with `include_archived` and `include_sessions`). `0` keeps them forever. A summary not harvested yet is kept until it is. "Your own" means written under your username: set `YAPA_USERNAME` to the name the sync service gives you | `90` |
| `YAPA_MEMORY_EXPIRY_DAYS` | Days without a recall or change after which the daily decay sweep archives your own ordinary notes, once their salience is below `YAPA_MEMORY_EXPIRY_MAX_SALIENCE`. Typed, pinned and read-only memories, session summaries, teammates' memories and notes an open task links to are kept. `0` turns it off. See [Expiry](memory.md#expiry) | `180` |
| `YAPA_MEMORY_EXPIRY_MAX_SALIENCE` | Expiry only takes notes whose salience has decayed below this | `0.2` |
| `YAPA_SUMMARY_HARVEST_ENABLED` | Harvest each session summary's durable facts into ordinary memories, in the post-compact hook and an hourly retry job. See [Session summaries](memory.md#session-summaries) | `true` |
| `YAPA_SUMMARY_HARVEST_MAX_PER_RUN` | Summaries the hourly harvest job retries per run | `5` |
| `YAPA_SUMMARY_HARVEST_BACKLOG` | `review`: summaries stored before 1.21 wait for `yapa memory harvest-summaries`; `auto`: the hourly job harvests them too | `review` |
| `YAPA_FINDINGS_SWEEP_ENABLED` | Run the daily findings sweep (progress notes/superseded only) | `true` |
| `YAPA_FINDINGS_SWEEP_INTERVAL_MS` | Findings sweep interval | `86400000` (24 h) |
| `YAPA_FINDINGS_SWEEP_MIN_AGE_DAYS` | Only findings older than this are judged | `2` |
| `YAPA_FINDINGS_SWEEP_MAX_FINDINGS` | Findings judged per run and collection | `20` |
| `YAPA_COMPACTION_AUTO_ENABLED` | Run automatic compaction in the background | `true` |
| `YAPA_COMPACTION_AUTO_INTERVAL_MS` | Auto-compaction interval | `86400000` (24 h) |
| `YAPA_COMPACTION_AUTO_MAX_GROUPS` | Groups compacted per run | `1` |
| `YAPA_CAPTURE_TASKS_ENABLED` | Create tasks from concrete follow-ups the turn extractor sees | `true` |
| `YAPA_CAPTURE_MAX_TASKS` | Tasks created from one turn (overflow becomes a backlog note) | `5` |
| `YAPA_CAPTURE_TASK_DEDUPE_DISTANCE` | Cosine distance under which an existing open task counts as the same work (creation dedupe in every path; identical normalized titles always match) | `0.05` |
| `YAPA_TASK_RECONCILE_AGE_DAYS` | Open tasks not reviewed for this many days (or never) join the `cleanup:reconcile` batch | `14` |
| `YAPA_TASK_RECONCILE_BATCH` | Tasks named in one `cleanup:reconcile` batch | `10` |
| `YAPA_SYNC_SESSION_SUMMARIES` | Push raw session summaries to the sync remote. Off: they stay on this machine and only their harvested facts sync | `false` |
| `YAPA_TRAINING_PIPELINE` | Expose the 18 ML-ops tools (curation/buckets/training/eval/adapter) | `false` |
| `YAPA_SYNC_ENABLED` | Enable remote sync | `false` |
| `YAPA_SYNC_SERVICE_URL` | YAPA sync service URL (wins over the database URL) | _(none)_ |
| `YAPA_SYNC_ID_TOKEN_CMD` | Command printing a Google ID token for the service | `gcloud auth print-identity-token` |
| `YAPA_SYNC_MCP_URL` | MCP server that serves the Sync API as its `yapa_sync` tool, usually through an MCP gateway (wins over the service URL) | _(none)_ |
| `YAPA_SYNC_MCP_TOKEN_CMD` | Command printing the bearer token for `YAPA_SYNC_MCP_URL` (required with it) | _(none)_ |
| `YAPA_SYNC_MCP_TOOL` | The sync tool's exact name, when it is neither `yapa_sync` nor one prefixed name like `remote__yapa_sync` | _(found with tools/list)_ |
| `YAPA_SYNC_HTTP_TIMEOUT_MS` | Per-request timeout for the sync service | `15000` |
| `YAPA_SYNC_DATABASE_URL` | Advanced/self-host: direct PostgreSQL connection string (ignored when a service or MCP URL is set) | _(none)_ |
| `YAPA_SYNC_INTERVAL_MS` | Background sync interval in ms (one cycle per interval per machine, shared by every session) | `300000` (5 min) |
| `YAPA_SYNC_COORDINATE` | Share the interval cycle among every YAPA server on this machine; `false`: each server syncs on its own timer | `true` |
| `YAPA_SYNC_SIMILARITY_THRESHOLD` | Cosine similarity threshold for dedup | `0.95` |
| `YAPA_SYNC_PUSH_DEBOUNCE_MS` | Delay before a write-triggered push (`0` = interval only) | `2000` |
| `YAPA_SYNC_PULL_OVERLAP_SECONDS` | Re-read window on each pull so mid-pull pushes are never skipped | `120` |
| `YAPA_DEVICE_ID` | Stable id for this machine (else generated once at `YAPA_DEVICE_ID_PATH`) | _(generated)_ |
| `YAPA_HOOK_PULL_TIMEOUT_MS` | Cap on the hooks' pre-recall pull | `4000` |
| `YAPA_HOOK_PULL_WINDOW_MS` | The prompt hook skips its pull when any session pulled that collection this recently (`0` = always pull) | `30000` |
| `YAPA_SESSION_START_MAX_CHARS` | Character budget for the session-start context (1,000–10,000; Claude Code shows the model at most 10,000 characters of hook context). Crowded sections shrink to fit | `9000` |
| `YAPA_RESPONSE_CAPTURE` | After each turn (Stop hook): capture typed findings and record what the turn settles in open decisions and questions | `true` |
| `YAPA_CURATION_LLM_PROVIDER` | Aux model for capture/curation: `anthropic` \| `openai` \| `fireworks` \| `ollama` \| `claude-cli` | `anthropic` (the hooks and the janitor fall back to `claude-cli` without a key) |
| `YAPA_MODEL_CACHE_DIR` | Where the in-process embedder caches model weights | library default |

Empty values count as unset (Claude Code substitutes `""` for plugin options you never configured).

ML-ops configuration (curation models, bucket thresholds, training backend,
eval holdout, …) lives in
[docs/training-pipeline.md](training-pipeline.md#configuration).
