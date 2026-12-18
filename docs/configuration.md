# Configuration

Folder rules (project roots, customers, folder → collection mappings, collections that keep their records elsewhere) aren't options: they live in one file on this machine, edited with `yapa scope`. See [Collections and folder rules](collections.md#folder-rules).

## Claude Code plugin options

Set at install (`claude plugin install yapa@yapa --config key=value`, repeatable), or later with `/plugin` → Configure options, or `echo '{"remote_name":"acme"}' | claude plugin configure yapa@yapa --values-stdin`.

| Option | Default | Meaning |
|---|---|---|
| `username` | OS login name | Name on task IDs and on everything you sync |
| `sync_enabled`, `sync_database_url`, `sync_ca_cert` | off / _(empty)_ | Team sync through a shared PostgreSQL+pgvector database (URL stored in the system credential store; optional server CA certificate) |
| `remote_name` | _(empty)_ | Your team's sync remote's name on the status line: `yapa@v<version> <-> <name>` (see [The status line](sync.md#the-status-line)) |
| `statusline` | on | Add YAPA's status line to `~/.claude/settings.json` at session start (an existing one is kept; removing YAPA's keeps it removed) |
| `status_label` | _(empty)_ | Deprecated: use `remote_name` (still read when that is empty) |
| `response_capture` | on | After each turn: capture durable findings (typed: finding, decision made, limitation, question, idea) and record what the turn settles in open decisions, questions and findings (see hooks below) |
| `task_verification_strict` | on | Refuse completing a task as done unless it passed through `verifying` with acceptance `evidence`; `false` warns instead of refusing |
| `janitor_enabled` | on | Once a day, judge up to 20 pairs of your near-duplicate memories and archive or merge the duplicates ([The janitor](memory.md#the-janitor)) |
| `summary_harvest_enabled` | on | After each context compaction, harvest the summary's durable facts into ordinary memories, which sync; an hourly job retries what didn't finish ([Session summaries](memory.md#session-summaries)) |
| `summary_harvest_backlog` | `review` | Session summaries stored before 1.21: `review` waits for `yapa memory harvest-summaries` (they are kept until then); `auto` lets the hourly job harvest them ([Session summaries](memory.md#session-summaries)) |
| `sync_session_summaries` | off | Also push the raw compaction summaries to the sync remote (they hold your messages, local paths and tool errors) |

### Automatic curation jobs

These run from the host's background timer, without an agent turn. Under DSH
the auto-curation jobs are always on with the `YAPA_*` intervals and limits
below. Tasks are switched by the single `tasksEnabled` row option (default on),
which also controls the task and project-spec tools, spec approval routes,
skills, supervisor, due-date reminders and
weekly reconciliation and impact-digest schedules; see [Automatic task supervision](tasks.md#automatic-task-supervision), [Task-backlog reconciliation](tasks.md#task-backlog-reconciliation) and [Impact measurement](impact.md#weekly-digest-and-release-over-release-flags). Capture task creation uses
`YAPA_CAPTURE_MAX_TASKS` (default 5).

- **Findings sweep** (daily, on): closes only the open findings the curation model calls progress notes or superseded by a newer memory. `keep` findings are left alone. `capture status` reports the last run.
- **Auto-compaction** (daily, on): when a collection is over `YAPA_COMPACTION_THRESHOLD`, the aux model writes a rolling summary for one suggested group and its members are archived behind it (recoverable with `memory_update` `restore: true`). Typed, pinned, read-only and unharvested memories are never folded.
- **Tasks from capture** (on): the turn extractor also returns concrete follow-ups with suggested `value`, `acceptance` and `size_hint` (and experiment fields when relevant). Explicit requests/commitments become `auto` tasks; observed defects and ideas become `needs-human` tasks. The extractor sees up to 100 open tasks in the collection (including other sessions'), with an explicit overflow note when more exist, so it can skip duplicate follow-ups; the shared creation guard still dedupes by similarity. At most `YAPA_CAPTURE_MAX_TASKS` are created per turn (overflow is kept as a backlog note). In DSH, capture in a subagent session does not create tasks: its candidates (up to the same cap, without an automatic `needs-human` tag) are sent to the parent session as a YAPA notification with suggested definition-of-ready fields; the parent creates clear candidates ready (`pending`) and leaves only uncertain ones proposed, adding `needs-human` only when a person must act.

## Environment variables

All options use the `YAPA_` prefix and are set as environment variables in your MCP host config. Under the DSH bundle, the same values live in the `yapa` row's `config:` (camelCase: `syncEnabled`, `recallResults`, …), which the **Configuration** section directly on **Plugins → YAPA** edits; an ordinary field change restarts the plugin, and `YAPA_*` environment variables stay the lowest layer. A `yapa:` section left in `~/.dsh/settings.yaml` by an earlier DSH version is imported into the row once. The DSH row also accepts `remoteName` (the Claude Code `remote_name` equivalent) for YAPA's other status surfaces; the Session panel no longer displays a Remote row. The Claude-only `statusline` and `status_label` options do not apply there. See `.env.example` for the full list.

Storage is always the embedded local store and embeddings always run in-process with MiniLM. The old `YAPA_STORAGE`, `YAPA_CHROMA_URL`, `YAPA_EMBEDDING_PROVIDER`, `YAPA_EMBEDDING_MODEL` and `YAPA_VOYAGE_API_KEY` settings are ignored; a ChromaDB server is no longer read. `YAPA_LOCAL_STORE_PATH` (and `YAPA_MODEL_CACHE_DIR`) remain as advanced/testing overrides.

| Variable | Description | Default |
|----------|-------------|---------|
| `YAPA_LOCAL_STORE_PATH` | Root dir for the embedded store (advanced/testing override) | `~/.local/share/yapa/store` |
| `YAPA_USERNAME` | Username for task ID prefixes and sync attribution | OS login name |
| `YAPA_SCOPE_FILE` | The [folder rules](collections.md#folder-rules) file | `~/.local/share/yapa/scope.json` |
| `YAPA_SALIENCE_DECAY_RATE` | Per-day decay multiplier for episodic memories (semantic: its square root) | `0.98` |
| `YAPA_SALIENCE_RANKING_WEIGHT` | How much salience influences retrieval ranking (0.0 = pure distance, higher = salience-dominant) | `0.15` |
| `YAPA_SALIENCE_BOOST_MAX_DISTANCE` | Recall hits closer than this cosine distance count as a use and boost salience | `0.5` |
| `YAPA_RECALL_MIN_SALIENCE` | Automatic (per-prompt) recall leaves out memories below this salience (outdated memories are always left out); explicit `memory_recall` still returns them | `0.1` |
| `YAPA_SALIENCE_MAX_BOOSTS_PER_DAY` | Max boosts per memory per UTC day | `3` |
| `YAPA_SESSION_SUMMARY_RETENTION_DAYS` | Days your own compaction summaries are kept; the daily decay sweep archives older ones (still reachable with `memory_list` `include_archived`, or `memory_recall` with `include_archived` and `include_sessions`). `0` keeps them forever. A summary not harvested yet is kept until it is. "Your own" means written under your username: set `YAPA_USERNAME` to the name you use for sync | `90` |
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
| `YAPA_TASK_RECONCILE_AGE_DAYS` | Open tasks (including lapsed `in_progress` ones with no live claim) not reviewed for this many days (or never) join the `cleanup:reconcile` batch | `14` |
| `YAPA_TASK_RECONCILE_BATCH` | Tasks named in one `cleanup:reconcile` batch | `10` |
| `YAPA_TASK_VERIFICATION_STRICT` | Require a task to pass through `verifying` with acceptance `evidence` before completion; `false` warns instead of refusing | `true` |
| `YAPA_TASK_DEPENDENCY_STRICT` | Refuse completing an ordinary task while its `depends_on` dependencies are open; `false` warns instead. Program/flow parents always refuse while required children are open | `false` |
| `YAPA_WIP_CAPS` | Opt-in per-collection, per-stage WIP caps as JSON, for example `{"project-yapa":{"in_progress":2,"verifying":1}}`. Caps count only the current user's live claims in that collection; `task_next` omits work at a full cap and says why | `{}` (off) |
| `YAPA_WIP_CAP_MODE` | What an explicit claim past a configured WIP cap does: `warn` claims with a warning, `hard` refuses before taking a lease | `warn` |
| `YAPA_CLAIM_GATE` | Claim before work: before a file-changing tool runs, claim the session's task. `warn` lets the tool run with a warning when no task can be claimed (only in projects with an active spec); `off` disables it | `warn` |
| `YAPA_CLAIM_GATE_DENY` | Collections that opted into denying file changes no task claim covers, comma-separated (`*` for all spec-governed projects); others warn | (empty) |
| `YAPA_SYNC_SESSION_SUMMARIES` | Push raw session summaries to the sync remote. Off: they stay on this machine and only their harvested facts sync | `false` |
| `YAPA_SYNC_ENABLED` | Enable remote sync | `false` |
| `YAPA_SYNC_DATABASE_URL` | Direct PostgreSQL+pgvector connection string for team sync | _(none)_ |
| `YAPA_SYNC_INTERVAL_MS` | Background sync interval in ms (one cycle per interval per machine, shared by every session) | `300000` (5 min) |
| `YAPA_SYNC_COORDINATE` | Share the interval cycle among every YAPA server on this machine; `false`: each server syncs on its own timer | `true` |
| `YAPA_SYNC_SIMILARITY_THRESHOLD` | Cosine similarity threshold for dedup | `0.95` |
| `YAPA_SYNC_PUSH_DEBOUNCE_MS` | Delay before a write-triggered push (`0` = interval only) | `2000` |
| `YAPA_SYNC_PULL_OVERLAP_SECONDS` | Re-read window on each pull so mid-pull pushes are never skipped | `120` |
| `YAPA_DEVICE_ID` | Stable id for this machine (else generated once at `YAPA_DEVICE_ID_PATH`) | _(generated)_ |
| `YAPA_HOOK_PULL_TIMEOUT_MS` | Cap on the hooks' pre-recall pull | `4000` |
| `YAPA_HOOK_PULL_WINDOW_MS` | The prompt hook skips its pull when any session pulled that collection this recently (`0` = always pull) | `30000` |
| `YAPA_SESSION_START_MAX_CHARS` | Character budget for the session-start context (1,000–10,000; Claude Code shows the model at most 10,000 characters of hook context). Crowded sections shrink to fit | `9000` |
| `YAPA_IMPACT_ENABLED` | Record the local, content-free impact ledger (tokens, YAPA context, memories, tasks). See [Impact measurement](impact.md) | `true` |
| `YAPA_IMPACT_DIR` | Directory for the monthly impact ledger files (`events-YYYY-MM.jsonl`) | `~/.local/share/yapa/impact` |
| `YAPA_RESPONSE_CAPTURE` | After each turn (Stop hook): capture typed findings and record what the turn settles in open decisions and questions | `true` |
| `YAPA_CURATION_LLM_PROVIDER` | Aux model for capture/curation: `anthropic` \| `openai` \| `fireworks` \| `ollama` \| `claude-cli` | `anthropic` (the hooks and the janitor fall back to `claude-cli` without a key) |
| `YAPA_MODEL_CACHE_DIR` | Where the in-process embedder caches model weights | library default |

Empty values count as unset (Claude Code substitutes `""` for plugin options you never configured).
