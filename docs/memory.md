# Memory: salience, chunking, conflicts, journals and compaction

A memory is context, not an enforcement gate: an open decision that blocks work is carried by a human-decision task ([tasks](tasks.md#findings-decisions-and-what-waits-on-people)), and the decision memory is its audit record.

## Salience

Not all memories are equally important. YAPA scores each memory by salience (0.05 floor to 5.0 max), boosts it when it's actually used, and decays it with wall-clock time. Salience also weights retrieval ranking, so higher-salience memories surface ahead of lower-salience ones at similar vector distance. Low-salience memories surface less often, and your own long-inactive notes are eventually archived (see [Expiry](#expiry)); nothing is deleted.

- **Decay** is time-based: `salience × rate^days` since the memory was last decayed (`decayed_at`), with `rate` = 0.98/day for episodic memories (half-life ~34 days) and √0.98 for semantic facts (~69 days). Sweeps run at most once per 24h (checked hourly), and re-running one decays nothing extra, so the curve doesn't depend on how often you open a session.
- **Kind and status set the pace.** A memory that still governs work or waits on someone does not decay: an accepted, needed or proposed decision, an open or accepted limitation, an open question. Finished work fades three times as fast: a finding resolved with no action, a superseded or rejected decision, a closed limitation, a dropped idea. Everything else (notes, open findings, answered questions, findings resolved by a task or decision) decays at the normal rate. Ending what a typed memory was about (resolving a finding, superseding or rejecting a decision, closing a limitation, dropping an idea) also halves its salience at that moment, unless the same call sets a salience.
- **Boosts** (+0.1) happen only when a recall hit is relevant (cosine distance < `YAPA_SALIENCE_BOOST_MAX_DISTANCE`, default 0.5) — merely being surfaced by the per-prompt hook doesn't count — and at most `YAPA_SALIENCE_MAX_BOOSTS_PER_DAY` (3) times per memory per day.
- **Ranking**: `cosine distance − 0.15 × normalized salience`, so salience breaks ties between similarly relevant memories rather than overriding relevance. Recall ranks a candidate pool of four times the requested count (the closest by distance, after dropping archived memories, session summaries and tag misses) and then returns the best of it, so a salient memory just outside the closest few can surface and a demoted one can drop out. Archived memories never take a result slot: asking for five returns five when five exist.
- **Setting it yourself:** `memory_store` takes `salience` (default 1.0). Later, `memory_update` with `salience` changes it, clamped to 0.05-5, and decay counts from that moment. From a shell: `yapa memory update ID --salience 3`.
- **Pinning:** `pinned: true` on `memory_store` or `memory_update` (`yapa memory update ID --pin`, `--unpin`) marks a memory as one to keep. It never decays (after unpinning, decay counts from then), and compaction, the janitor and expiry leave it alone. Labels in recall and lists show `pinned`.
- **Restoring:** `memory_update` with `restore: true` (`--restore`) un-archives a memory archived by compaction, the janitor, a supersede or expiry, so recall and lists show it again. A copy whose owner deleted it is kept with `trash` instead. `restore` also clears the outdated state (below).
- **Outdated memories:** a memory that turns out to be wrong or no longer true is demoted, not deleted or rewritten. `memory_update` with `outdated: "<reason>"` and, when there is one, `replaced_by: "<memory id>"` (`yapa memory update ID --outdated REASON --replaced-by ID`) keeps its text as it was and records the reason, the replacement, who demoted it (`agent:<session>` for an agent, else your user name) and when. Its salience drops to the floor (0.05), and recall never boosts it again; raising its salience by hand is refused while it stays outdated. The change is an ordinary edit, so it syncs. `restore: true` clears the state and gives back the salience it had before. Memories demoted by hand before this state existed (an appended `<date> <user>: OUTDATED …` note, with salience still below 0.5: recall had kept boosting some of them) count as outdated too, until they are restored.
- **What recall does with them:** the per-prompt recall YAPA injects (DSH and Claude Code) never includes an outdated memory, nor any memory whose salience has fallen below `YAPA_RECALL_MIN_SALIENCE` (0.1), so neither is presented as current knowledge and neither takes a slot. Explicit `memory_recall` (and `memory_list`) still returns them: an outdated memory ranks after every current hit and is labelled `[outdated: <reason> (see <replacement>)]`. The ranking weight stays 0.15: with the candidate pool ranked before slicing, and outdated memories excluded or ranked last, salience no longer has to carry demotion by itself.
- **Sharing:** salience and the pin travel with a memory when it syncs. A boost or decay changes only your copy until the memory is next pushed for another reason. Setting salience or pinning is an edit: it pushes, so teammates see the new value.

## Expiry

The daily decay sweep also archives your own ordinary notes that are no longer used: nobody has recalled or changed them for `YAPA_MEMORY_EXPIRY_DAYS` (default 180) and their salience has decayed below `YAPA_MEMORY_EXPIRY_MAX_SALIENCE` (default 0.2). An episodic note starting at 1.0 gets there after about 80 days of decay, a semantic one after about 160. These are kept:
- typed memories (findings, decisions, limitations, questions, ideas);
- pinned ones;
- session summaries, which have their own retention (`YAPA_SESSION_SUMMARY_RETENTION_DAYS`, see [Session summaries](#session-summaries));
- read-only memories, and teammates' memories;
- notes an open task links to (`memory_ids` or `waits_on`).

A long memory is decided as a whole, across its chunks. An expired memory gets `archived: true` and `expired: "age"`. It syncs, so teammates' copies hide too. `memory_list` and `memory_recall` with `include_archived` still find it, and `memory_update` with `restore: true` brings it back.

`yapa memory expire [--collection C]` lists what the next sweep would archive. `--apply` archives it now. Set `YAPA_MEMORY_EXPIRY_DAYS=0` to turn expiry off.

## Chunking

Long content is split into 2000-character chunks with 200-character overlap, each independently searchable. Meeting notes, documentation, lengthy explanations — all stored and retrievable.

## Contradiction detection

`memory_store` runs a similarity check against the destination collection
before each write. Memories within `YAPA_CONTRADICTION_DISTANCE_THRESHOLD`
(default `0.25`, normalized cosine) are returned as `potential_conflicts`. The
agent decides:

- **Supersede** — re-store with `supersedes: "<conflicting ID>"`: the old
  memory is **archived** (`archived: true` + a `superseded_by` link) instead
  of hard-deleted — filtered from `memory_recall`/`memory_list` by default,
  recoverable anytime with `include_archived: true`.
- **Coexist** — leave the older memory in place; the new one is already stored.

`memory_forget` (hard delete) is reserved for memories that should never have
existed.

Contradiction handling is also automatic. The capture after each turn routes
every auto-captured candidate with near neighbors through a conservative LLM
resolver (skip / add / supersede). The resolver only supersedes when a fact
clearly changed; when unsure it keeps both. When the memory a candidate
updates is typed (a finding, decision, limitation or question), it is never
replaced: the candidate is stored on its own and the typed memory is marked
outdated, pointing at it (see [Outdated memories](#salience)).

### Automatic demotion

Memories that later knowledge made outdated are demoted without anyone
reviewing them one by one:
- **Completing a task** resolves the open findings that led to it: findings
  linked to the task (its `memory_ids` or `waits_on`) and recorded before
  work on it started get status `resolved` with disposition `task`. Findings
  recorded while the task was worked, or with its completion, keep their own
  status. The completion reply names them.
- **The daily janitor run** also looks for outdated memories, typed ones
  included. Memories created or changed since the last run look for older
  neighbours (cosine distance under 0.45), each older memory gathers its own
  closest newer neighbours, and a memory that names a task completed as done
  since the last run gets that task and its evidence. The model then judges,
  once per older memory, whether a newer item makes it outdated, partly
  outdated or neither. Only "outdated" demotes it (marked outdated with the
  reason and the newer memory, by `yapa:demotion-sweep`); partly outdated,
  unsure or an error keeps it. Only your own memories are demoted, never
  pinned, read-only or project-published ones, and judgements that kept a
  memory are not repeated. Up to `YAPA_JANITOR_MAX_DEMOTIONS` (20) judgements
  a run; 0 turns it off. `yapa janitor status` and `janitor_now` report what
  it demoted, and `memory_update` `restore: true` undoes any of it.

### The janitor

Once a day, in Claude Code and under DSH, the **janitor** resolves duplicate
pairs already in the store:
- **Pairs:** it pairs ordinary notes closer than
  `YAPA_CONTRADICTION_DISTANCE_THRESHOLD`, closest first across all
  collections, and judges up to `YAPA_JANITOR_MAX_PAIRS` (20) a day with the
  same resolver.
- **Verdicts:** the same fact twice archives the weaker copy
  (`duplicate_of`); an update stores a merged memory and archives both of
  yours (`superseded_by`); distinct facts stay.
- **What it changes:** only your own memories. When the pair is yours and a
  teammate's, yours is the one that can go. Typed, pinned, read-only and
  published (`external_ref`) memories, session summaries and pieces of long
  memories are never paired.
- **Runs are incremental:** only memories created or changed since the last
  complete run look for neighbors, and pairs judged distinct aren't judged
  again. A run that used its whole budget or hit an error starts from the
  same point next time.
- **One run per machine:** every session shares a record and a lock beside
  the sync health file, so there is one run a day however many sessions are
  open. The first check comes 10 minutes after a session starts, then hourly.
- **Model:** without an API key it uses `claude -p` with Haiku, like the
  capture after each turn.

`yapa janitor status` shows the last run and when the next is due, and
`yapa janitor run` runs it now. `janitor_now` (`yapa_janitor_now` under DSH)
runs a sweep on demand. Turn the daily run off with the `janitor_enabled`
plugin option (`YAPA_JANITOR_ENABLED=false`). Archived memories can be
restored with `memory_update` `restore: true`.

Tunables:

| Env var | Default | Meaning |
|---------|---------|---------|
| `YAPA_CONTRADICTION_DISTANCE_THRESHOLD` | `0.25` | Distance under which two memories are considered conflicting |
| `YAPA_CONTRADICTION_MAX_RESULTS` | `3` | Max conflicts surfaced per write |
| `YAPA_JANITOR_ENABLED` | `true` | Run the janitor daily in the background |
| `YAPA_JANITOR_MAX_PAIRS` | `20` | Pairs the janitor judges per run |
| `YAPA_JANITOR_MAX_DEMOTIONS` | `20` | Outdated-memory judgements per janitor run (0 turns automatic demotion off) |
| `YAPA_JANITOR_INTERVAL_MS` | `86400000` | Time between janitor runs (at least an hour) |

### Automatic findings sweep

Once a day, in the background, YAPA asks the curation model which of your open
findings older than `YAPA_FINDINGS_SWEEP_MIN_AGE_DAYS` (2) are only progress
notes or are superseded by a newer finding, decision or limitation. It closes
those as `no-action`; findings the model says to keep stay open. It uses the
same conservative judgment as `yapa memory sweep-findings` / `yapa_memory_sweep_findings`,
but runs without an agent turn. One run per machine, under a lock and with a
record beside the sync health file, at most `YAPA_FINDINGS_SWEEP_MAX_FINDINGS`
(20) a collection.

The manual tool remains for review (`save` a dry run, then `apply` `from` the
file, optionally `ids`). Turn the daily run off with
`YAPA_FINDINGS_SWEEP_ENABLED=false`; under DSH the job runs always-on with
that core environment setting. `capture status` reports the last run and its
counts.

### Automatic compaction

Once a day, when a collection is past `YAPA_COMPACTION_THRESHOLD`, YAPA
compacts one suggested group without an agent turn: the aux model writes the
rolling summary, then the members are archived behind it
(`compacted_into`, recoverable with `memory_update` `restore: true`). Typed
memories (findings, decisions, questions, limitations, ideas), pinned,
read-only and unharvested summaries are never folded, and a group must meet
`YAPA_COMPACTION_MIN_GROUP_SIZE`. If the summary call fails, the group is
left for the next run.

The manual path still works and is useful when you want to review or edit the
summary first: `compaction_suggest`, write the summary, then
`compaction_apply`. Turn the automatic run off with
`YAPA_COMPACTION_AUTO_ENABLED=false`; under DSH the job runs always-on with
that core environment setting. `capture status` reports the last run.

## Session summaries

When Claude Code or DSH compacts a conversation, YAPA stores the compaction
summary as an episodic memory (`source: "compaction"`, tags `compaction` and
`journal`) in the session's collection. Recall and session start's top
memories leave summaries out unless asked (`memory_recall` with
`include_sessions: true`).

**Raw summaries stay on this machine.** A summary holds your own messages,
local file paths and tool errors, so it is never pushed to the sync remote,
not even in a shared collection. Set `YAPA_SYNC_SESSION_SUMMARIES=true`
(plugin option `sync_session_summaries`) to push them anyway. A summary
already pushed by an older version stays on the remote as it is: nothing here
deletes it, and pulling one from a teammate's older version is harmless.
Harvest state and retention never mark a raw summary for push, so one
already on the remote stays in step with it. After upgrading, restart every
Claude Code session: a server still running an older version keeps pushing
raw summaries.

**Harvesting.** The per-turn capture only judges the prompt and the final
reply, so a summary often holds facts found nowhere else. Right after it
stores a summary, the post-compact hook (under DSH, the compaction capture)
harvests it:
- the summary is split into windows of up to 12,000 characters, at section
  headings, then paragraphs, then lines;
- a small model reads each window with a prompt of its own (up to 15
  candidates a window): it keeps durable
  facts about customers, projects and systems, root causes, settings,
  decisions and commitments with their owners, and leaves out quoted
  messages, tool and parameter mistakes, local paths, session bookkeeping
  (pending tasks, current work, next steps) and workflow instructions. It
  never copies a credential. A reply that can't be read (cut short, say) is
  retried on the window split in two;
- each candidate goes through the same retrieve-then-decide as the capture
  after each turn: a fact an existing memory already holds is skipped, a
  changed one supersedes the stale memory. The raw summary itself (or any
  other summary, legacy chunks included) is never a neighbor, and the same
  candidate is never stored twice for one summary;
- what is kept is stored as an ordinary memory (tag `auto-capture`,
  `source: "summary-harvest"`, `harvested_from: <summary id>`, salience at
  most `YAPA_CAPTURE_MAX_SALIENCE`), which syncs like any other.

Every chunk of the summary records the outcome: `harvest` (`pending`, `done`
or `failed`), `harvest_attempts`, `harvested_at`, `harvest_prompt_version`
and `harvested_ids`. A summary is done only when every window was judged and
every kept fact was stored.

**Summaries from before 1.21 wait for your review.** A summary with no
`harvest` state was stored before harvesting existed. YAPA marks it
`harvest: "backlog"` (at session start, in the hourly job or the daily
sweep) and leaves it for you: neither the hook nor the job harvests it, and
it is kept as it is meanwhile. Harvest it once with
`yapa memory harvest-summaries` (see Backfill and review below). Session
start, `yapa capture status` and `sync status` say how many are waiting:
"N session summaries from before 1.21 are waiting for review". To let the
hourly job harvest them instead, set the `summary_harvest_backlog` plugin
option to `auto` (`YAPA_SUMMARY_HARVEST_BACKLOG=auto`; default `review`).

The hook has four minutes. Whatever doesn't finish there (time ran out, the
model was down, a store failed) is retried by a background job (summaries
stored since harvesting existed, and the backlog only with
`summary_harvest_backlog: auto`): hourly,
across all sessions on the machine (one run at a time, like the janitor), up
to `YAPA_SUMMARY_HARVEST_MAX_PER_RUN` (5) summaries a run, oldest first. A
summary that failed waits longer after each attempt (1 hour, 2, 4, ... up to
a day). Only your own summaries written on this machine are harvested here:
a teammate's, or one pulled from your other machine, is harvested where it
was written. Which machine that is lives in a local marker
(`harvest_device`) that is never pushed and survives pulls, so a remote
that rewrites the last writer's device can't change it. A summary of yours
without the marker counts as this machine's only when this copy was written
here; when that can't be told, it is held for its own machine: protected
from deletes here, counted on its own line, and harvested here only if you
name it (`yapa memory harvest-summaries --ids ...`). It is a copy of a
remote row, not the only copy, so the retention sweep archives it (never
deletes it) like a harvested one, and it is no longer counted after that.

A summary purged upstream (on another of your machines; usually a leaked
secret) is kept here, archived, so nothing is lost, but it is never
harvested on its own: not by the hook, the job or a plain
`harvest-summaries --apply`. Status lines count it ("N purged upstream, kept
locally, not harvested"); harvest one on purpose with `--ids`, and it is
removed once its harvest is done. Harvesting it can store, as a memory that
syncs, whatever it was purged for. YAPA has no secret check of its own, and the direct PostgreSQL
database does not refuse secrets, so read the dry run before applying. Turn harvesting off with the `summary_harvest_enabled` plugin
option (`YAPA_SUMMARY_HARVEST_ENABLED=false`).

**Nothing drops a summary before its harvest.** Until a summary is `done`
(pending, failed or backlog):
- the retention sweep, expiry, compaction, the janitor and the trash sweep
  leave it alone, and `trash purge` skips it;
- `collection_delete` refuses the collection without `confirm`, and
  `yapa sync repush` refuses (unless raw summaries sync);
- `memory_forget` needs `force: true` (`yapa memory forget ID --force`), and
  `task_delete` refuses it (it takes no `force`: use `memory_forget`);
- a pull that brings a purge or delete of it from your other machine keeps
  it here, archived as deleted upstream, until it is harvested (a purged one
  is then removed); one whose remote row moved to a collection you don't
  follow stays until it is harvested.

The exceptions are the ones you ask for: `force`, `confirm`,
`--allow-unharvested`, or turning harvesting off, which keeps summaries
unharvested (and kept) indefinitely.

`yapa capture status`, `sync status` and (once one has waited over a day)
session start say how many summaries the hook and job have not harvested
yet: "N session summaries not yet harvested (oldest D days)". The backlog is
counted on its own line.

**Backfill and review.** `yapa memory harvest-summaries [--collection C]
[--ids a,b] [--limit N]` is a dry run: for each summary this machine
harvests that is not harvested yet (backlog, pending or failed; `--ids` for
any other) it lists the
candidates, what the resolver decided and the nearest existing memory, and
`--save FILE` writes them as JSON. Edit the file (change a candidate's
`content`, drop entries, set a `decision.action` of `skip` to `add`, or drop a
summary from `summaries` to leave it unharvested), then `--apply --from FILE`
writes exactly what is left and marks every summary the file names
harvested, including one whose candidates you all removed (reviewed, nothing
to keep). The file decides, and no model is asked: an `add` is stored as
written (one you turned from `skip` to `add` too), a `supersede` replaces its
`target_id` (and nothing else ever does), a `skip` is left out. An entry is
dropped only as a repeat: the same text, case and spacing aside, already
stored from a summary, or near-identical to something this apply already
wrote. So a fact repeated across summaries is stored once, and applying a
file twice (say after a failure partway) never stores an entry twice. A
backlog summary whose apply failed stays in the review queue, with the
error. `--apply` alone harvests in one
step, as the background job does; a summary the post-compact hook stored in
the last 15 minutes is left to the hook unless `--force`. Both take the
harvest job's lock, so they never run alongside it.

A summary older than `YAPA_SESSION_SUMMARY_RETENTION_DAYS` (90) is archived
by the daily decay sweep once it is harvested.

Older versions stored some summaries with only the tags. One counts as a
summary when it has `source: "compaction"`, or a `compaction` tag and
content starting with `# Conversation compaction summary`; YAPA then marks
every chunk with the source. The tag alone isn't enough: notes about log or
storage compaction carry it too.

## End-of-session journal

Two tools record what happened during a session so the next session has continuity:

- `journal_append({ entry, collection? })` — append a one-line note. Drafts are scoped to the current MCP server process via a per-process `SESSION_ID`.
- `journal_consolidate({ collection?, summary? })` — roll the session's drafts into a single memory tagged `journal` at salience 1.5, then delete the drafts. If no `summary` is provided, the drafts are concatenated chronologically.

Consolidation also happens automatically: the MCP server rolls up its session's drafts when it shuts down (one server process per Claude Code session), and the `SessionStart` hook rolls up drafts older than a day left behind by sessions that crashed.

## Periodic compaction

When a collection grows past `YAPA_COMPACTION_THRESHOLD` non-archived memories
(default `50`), the daily background job compacts it automatically (see
[Automatic compaction](#automatic-compaction)). The SessionStart hook still
flags the collection, and the manual path remains for when you want to review
the summary first. The agent can:

1. Calls `compaction_suggest({ collection })` — returns groups of ≥`YAPA_COMPACTION_MIN_GROUP_SIZE` similar memories (similarity gated by `YAPA_COMPACTION_SIMILARITY_DISTANCE`, default `0.30`).
2. For each group, drafts a one-paragraph rolling summary.
3. Calls `compaction_apply({ collection, member_ids, summary })` — writes the summary at salience 2.0 with tag `compacted`, then marks each member with `archived: true` and `compacted_into: <summary-id>`. Pinned memories are never suggested or archived.

`memory_recall` and `memory_list` filter `archived: true` out by default. Pass `include_archived: true` to inspect them.

Tunables:

| Env var | Default | Meaning |
|---------|---------|---------|
| `YAPA_COMPACTION_THRESHOLD` | `50` | Collection size at which compaction is suggested |
| `YAPA_COMPACTION_MIN_GROUP_SIZE` | `3` | Minimum members a compaction group must have |
| `YAPA_COMPACTION_SIMILARITY_DISTANCE` | `0.30` | Distance under which two memories belong to the same group |
| `YAPA_COMPACTION_AUTO_ENABLED` | `true` | Run one group of automatic compaction a day |
| `YAPA_COMPACTION_AUTO_INTERVAL_MS` | `86400000` | Time between automatic compaction runs |
| `YAPA_COMPACTION_AUTO_MAX_GROUPS` | `1` | Groups compacted per automatic run |

## Embeddings

Embeddings always run **in-process** with the quantized all-MiniLM-L6-v2 ONNX
model (`@huggingface/transformers`), 384 dimensions, no server and no API key.
There is no provider or model selection: every stored vector comes from this
model. Set `YAPA_MODEL_CACHE_DIR` to keep the downloaded weights somewhere
persistent (the plugin uses its data dir).

The embedded local store is the only storage backend. It records
`embedding_model` on each document; vectors written before this change under
the historical `chromadb:default` identity are the same MiniLM vectors and
remain readable, while vectors from other former providers are skipped.
