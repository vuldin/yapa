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

## What is recorded

| Area | Recorded | Source |
|---|---|---|
| Session tokens | input, output, cache read, cache write and reasoning tokens per model call, with provider and model | DSH reports exact usage on each `assistant/message` event |
| YAPA context | characters and estimated tokens YAPA injected, by form, plus recall hits shown in full and as a repeat line | the DSH prompt injector |
| Auxiliary calls | calls, failures, duration and measured tokens, by purpose (`capture`, `resolver`, `follow_through`, `janitor`, `findings_sweep`, `compaction`, ...) | auxiliary calls routed through DSH's model bridge |
| Memories | created (source: agent, capture, harvest, compaction, janitor; chunks; characters), recalled (events, hits, characters, estimated tokens, hit distances) | core memory store and recall |
| Tasks | created (source, priority), accepted into ready / refused (source, intake age), duplicate creation attempts skipped, started (source, wait), blocked/unblocked (source, duration), closed (resolution, actor, age, cycle), reopened | core task create and update |
| Settings | keys that differ from defaults at activation (source: row, settings) and settings changes (source: settings page); key and source only, never values; secret settings are excluded | DSH config resolution and settings route |
| Tool calls | call counts by tool name and last activity; tool names only, never arguments or output | DSH `tools/result` and the MCP tool wrapper |
| Feature availability | the settings keys and tools a host exposes, so the feature report can list never-used items | DSH activation and MCP tool registration |

Every event also carries its timestamp, the YAPA version and the host. Events
contain only counts, sizes, durations, outcomes, categories, provider/model
names and opaque session and collection names — never memory text, task
titles, prompts or tool output.

### Event reference

One JSON object per line, schema version `v: 1`:

| `kind` | Fields |
|---|---|
| `session.usage` | `tokens: {input, output, cache_read, cache_write, reasoning}`, `provider`, `model`, `session` |
| `context.injected` | `form`, `chars`, `tokens_est`, `hits`, `fresh`, `repeats`, `session`, `collection` |
| `aux.call` | `purpose`, `provider`, `model`, `tokens`, `ok`, `duration_ms` |
| `memory.created` | `source`, `chunks`, `chars`, `salience`, `sector`, `collection` |
| `memory.recalled` | `hits`, `chars`, `tokens_est`, `distances`, `collection` |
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
- **Counts are counted**: memory and task events increment their counters;
  task close age is the close time minus creation time.

## What it does not cover yet

- **Claude Code token usage.** The Claude Code plugin records YAPA's memory
  and task counters, but host token usage and injected-context sizes are not
  wired into the ledger yet. On Claude Code, the token, context and
  auxiliary-call sections stay empty.
- **Other auxiliary calls.** Auxiliary model calls made directly (provider
  HTTP APIs or `claude -p`) do not report usage to YAPA yet; only calls routed
  through DSH's bridge are counted.
- **Backfill.** Measurement starts when a host begins recording events; older
  memories and tasks are not backfilled.
- **Savings.** Cost and activity are measured; whether YAPA saved more than it
  cost needs the recall-reuse signal, which is not measured yet. [Token
  cost](cost.md) has the current break-even analysis.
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
