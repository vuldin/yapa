# Impact measurement

`yapa impact` reports what YAPA cost and did over a window, from a local,
content-free ledger. It is the continuous counterpart to [Token cost](cost.md),
which measured one user's Claude Code sessions by hand. Use it to watch a
change after it ships, to spot regressions, and to share what YAPA adds and
saves.

## Using it

```
yapa impact                      # the last 30 days
yapa impact --since 7d --md      # markdown, for a doc or chat
yapa impact --since all --json   # the raw report
yapa impact --since 2026-11-01 --until 2026-11-30
yapa impact --digest             # weekly digest vs the previous equal window
yapa impact --digest --since 7d --md
yapa impact --export             # shareable aggregate JSON (no ledger path)
yapa impact backfill --dry-run   # preview reconstructed pre-ledger events
yapa impact backfill             # opt-in, idempotent one-time backfill
yapa impact --features           # settings and tool usage, with never-used items
yapa usage                       # alias for `yapa impact --features`
```

`--since` and `--until` take `Nh`, `Nd`, `Nw`, `all`, or a UTC date. A
date-only `--until` includes that whole day. The report is built from what the
host has already recorded; there is nothing to turn on. Disable recording with
`YAPA_IMPACT_ENABLED=false`; `YAPA_IMPACT_DIR` moves the ledger.

For WIP, blocked work, throughput and lead/cycle time, see [Flow
measurement](flow.md), which combines the same task events with the current
task store.

## Weekly digest and release-over-release flags

`yapa impact --digest` (default window: 7 days) compares the window with the
previous window of the same length. It reports current-period estimates and
four trend flags:

- **Estimated YAPA context cost share** — higher is worse;
- **Recall reuse rate** — lower is worse;
- **Capture yield per active hour** — lower is worse;
- **Task closures per active hour** — lower is worse.

A metric is flagged as a regression when it worsens by at least 10% against
the previous window (cost share also needs at least a 1 percentage point
increase when its previous value was zero). Both windows are half-open
`[since, until)`, so a boundary event belongs to one period. The digest groups
token, context, reuse, created-memory
and closed-task counts by YAPA version and host for release-over-release
comparison. Recommendations are suggestions only: every tuning change
requires human approval, and the digest never applies settings automatically.
The same figures are available in DSH through `yapa_impact_digest`; when tasks
and impact measurement are enabled, DSH ensures one weekly new-session digest
schedule (Mondays 09:30 local) whose unattended run files findings/tasks for
real regressions and records tuning proposals as needed decisions for a
person.

`--export` prints a content-free aggregate JSON (the report without its local
ledger path; `--digest --export` prints the digest JSON). It contains no
collection names, session ids, prompts, paths or memory/task text. All
savings, cost shares and break-even figures are labelled estimates, not
measured dollars.

## Backfilling pre-ledger history

The ledger starts at its first recorded event, so documents that existed
before YAPA wrote impact events are missing from early reports. An explicit,
opt-in one-time backfill reconstructs only `memory.created` and
`task.created`/`task.closed` events from existing store metadata
(`created_at`, `closed_at`/`completed_at`, resolution, actors, sizes and task
fields):

```
yapa impact backfill --dry-run   # counts only; writes nothing
yapa impact backfill             # appends the missing events
yapa impact backfill --json
```

It scans all collections, counts a chunked memory as one `memory.created`
with its chunk count and total characters, skips documents without a usable
timestamp, and never stores content. Every synthetic event is marked
`backfilled: true`; reports say how many events were reconstructed, and these
counts are estimates from stored metadata rather than measurements made at
the time. If a collection exceeds the scan limit, the command fails instead of
silently truncating, and a store read failure is reported. Re-running the command is idempotent: an existing ledger event with
the same kind, collection and timestamp (real or from an earlier backfill) is
left alone, so nothing is counted twice. Turn memory recall, session tokens,
auxiliary calls and tool usage cannot be reconstructed and remain unmeasured
before the ledger.

## What is recorded

| Area | Recorded | Source |
|---|---|---|
| Session tokens | input, output, cache read, cache write and reasoning tokens per model call, with provider and model | DSH reports exact usage on each `assistant/message` event; Claude Code hooks read the session transcript JSONL incrementally, deduped by request/message id |
| YAPA context | characters and estimated tokens YAPA injected, by form, plus recall hits shown in full and as a repeat line | the DSH prompt injector; Claude Code hooks for session start and prompt recall; YAPA MCP tool result payloads |
| Auxiliary calls | calls, failures, duration and measured tokens, by purpose (`capture`, `resolver`, `follow_through`, `janitor`, `findings_sweep`, `compaction`, ...) | auxiliary calls routed through DSH's model bridge |
| Memories | created (source: agent, capture, harvest, compaction, janitor; chunks; characters), recalled (events, hits, characters, estimated tokens, hit distances) | core memory store and recall |
| Recall reuse (estimated) | recalled hits visibly referenced later by an assistant message or tool call (memory id or three shared long preview words), active session hours (gaps capped at 5 minutes), reuse per active hour, and a break-even estimate | DSH event stream (`assistant/message`, `tool/call`); Claude Code transcripts |
| Tasks | created (source, priority), accepted into ready / refused (source, intake age), duplicate creation attempts skipped, started (source, wait), blocked/unblocked (source, duration), closed (resolution, actor, age, cycle), reopened | core task create and update |
| Settings | keys that differ from defaults at activation (source: row, settings) and settings changes (source: settings page); key and source only, never values; secret settings are excluded | DSH config resolution and settings route |
| Tool calls | call counts by tool name and last activity; tool names only, never arguments or output | DSH `tools/result` and the MCP tool wrapper |
| Feature availability | the settings keys and tools a host exposes, so the feature report can list never-used items | DSH activation and MCP tool registration |

Every event also carries its timestamp, the YAPA version and the host. Events
contain only counts, sizes, durations, outcomes, categories, provider/model
names and opaque session and collection names — never memory text, task
titles, prompts or tool output.
Events reconstructed by the explicit backfill also carry `backfilled: true`.

### Event reference

One JSON object per line, schema version `v: 1`:

| `kind` | Fields |
|---|---|
| `session.usage` | `tokens: {input, output, cache_read, cache_write, reasoning}`, `provider`, `model`, `session` |
| `context.injected` | `form` (`session_start`, `recall`, `prompt_context`, `tool_result`), `chars`, `tokens_est`, `hits`, `fresh`, `repeats`, `session`, `collection` |
| `aux.call` | `purpose`, `provider`, `model`, `tokens`, `ok`, `duration_ms` |
| `memory.created` | `source`, `chunks`, `chars`, `salience`, `sector`, `collection` |
| `memory.recalled` | `hits`, `chars`, `tokens_est`, `distances`, `collection` |
| `memory.reused` | `hits`, `chars`, `tokens_est`, `via` (`id` or `preview`), `session`, `collection` |
| `task.created` | `source`, `priority`, `collection` |
| `task.accepted` | `source`, `age_seconds`, `collection` |
| `task.refused` | `source`, `age_seconds`, `collection` |
| `task.started` | `source`, `wait_seconds`, `collection` |
| `task.blocked` | `from`, `source`, `collection` |
| `task.unblocked` | `to`, `source`, `blocked_seconds`, `collection` |
| `task.deduped` | `source`, `collection` |
| `task.closed` | `resolution`, `source`, `age_seconds`, `cycle_seconds`, `collection` |
| `task.reopened` | `source`, `collection` |
| `settings.active` | `key`, `source` |
| `settings.changed` | `key`, `source` |
| `settings.available` | `keys`, `source` |
| `tool.called` | `tool` |
| `tools.available` | `tools`, `source` |

## Where the data lives

`~/.local/share/yapa/impact/events-YYYY-MM.jsonl` (UTC months), append-only,
one event per line. The ledger stays on this machine and is not synced.
Recording is best-effort: a failed write never breaks the action it measures.
The report distinguishes a genuinely empty ledger from one it could not use:
it warns when the directory cannot be read or written, when a ledger file is
unreadable, and when malformed lines were skipped (also shown in `--json` as
the `ledger` diagnostics).

Share the report (`--md` or `--json`), not the ledger: reports contain no
collection names, memory text, task titles or session ids. The ledger itself
does contain collection names and session ids.

The feature report (`--features` / `yapa usage`) lists each recorded setting or
tool with its last activity and shows available items with no usage in the
window. Availability lists come from hosts that report them; zero use is not
by itself a reason to prune a brand-new feature — review over a full monthly
period before removing anything.

## How the numbers are computed

- **Session tokens are measured** from what the host reports for each model
  call. The counters are disjoint: `input` is uncached input, cached input is
  reported separately.
- **Input-token equivalents** put the token kinds on one scale, as in
  [Token cost](cost.md): input ×1, cache write ×1.25 (5-minute cache), cache
  read ×0.1, output ×5. Reasoning tokens are shown separately and not added
  again.
- **YAPA context is estimated** from the injected characters at 2.34
  characters per token, the ratio measured in [Token cost](cost.md).
- **Recall reuse is a conservative proxy:** a shown hit counts as used when a
  later assistant text or tool call names its id or shares at least three
  long, non-generic words with its shown preview. Reuse per active hour uses
  gaps between session-scoped ledger events capped at five minutes. The
  break-even estimate compares the estimated YAPA context cost (priced with
  the measured prompt cache mix) against the documented estimate of ~130k
  input-token equivalents to rediscover one remembered fact (~105k per median
  turn) from [Token cost](cost.md). These are labelled estimates, not
  measured dollars or proof of causality.
- **Counts are counted**: memory and task events increment their counters;
  task close age is the close time minus creation time.

## What it does not cover yet

- **Other auxiliary calls.** Auxiliary model calls made directly (provider
  HTTP APIs or `claude -p`) do not report usage to YAPA yet; only calls routed
  through DSH's bridge are counted.
- **Backfill.** Measurement starts when a host begins recording events; older
  memories and tasks are not backfilled. On Claude Code, transcripts are read
  incrementally from a per-session byte offset once the hooks are installed.
- **Savings.** Recall reuse and the break-even comparison are conservative
  proxies; whether a reused memory actually saved that work, and its dollar
  value, is not measured. [Token cost](cost.md) has the underlying analysis.
- **Causality.** Grouping by version, host or model shows what changed in
  practice, not what a change caused: sessions and models differ.

## Comparing releases

Events carry the YAPA version and host, so reports group measured usage by
version and by host. Run `yapa impact --since all --md` after a release to see
the before/after tables, or narrow the window with `--since 7d` around the
change. A weekly digest and automated regression flags (cost share up, recall
use down, capture yield down, task closure down) are the next step; so is
feeding recall-reuse and cost metrics back into YAPA's tuning
pipeline.
