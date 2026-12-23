# Sync

Sync lets several machines, or teammates, share memories and tasks through a
shared PostgreSQL+pgvector database. It's optional: YAPA works fully offline,
and local features keep working when the database is unreachable. `global`,
`private-*` and `local-*` collections never sync.

## Connecting

YAPA syncs directly to PostgreSQL (`sync_database_url`,
`YAPA_SYNC_DATABASE_URL`). There is no YAPA sync server, HTTP API, Google
sign-in or token command. Turn on `sync_enabled` and set the connection
string; an optional `sync_ca_cert` verifies the database server certificate.
[Connecting to a remote database](connecting-to-a-remote.md) walks through
configuring and checking it. Read it first: **the first sync pushes every
shared collection on this machine to the database.** Then check with the
`sync` tool (`action: status`): the backend, target, TLS mode, identity,
connection health, last error and pending work.

Your username is the local `username` (`YAPA_USERNAME`) option on every
machine; task ids use it. The database has no server-side access control,
secret check, or deletion feed: everyone with the connection string can read
and write every shared collection. Use `private-*`/`local-*` for anything
that must stay on this machine, and protect the database credentials.

## The status line

Sync fails quietly by design (local work never waits on the database), so the
MCP server and hooks record every sync outcome in
`~/.local/share/yapa/sync-health.json` (`YAPA_SYNC_HEALTH_FILE`; `off`
disables it), and a small script turns it into a Claude Code status line
segment:

```
yapa@v1.7.0 (v1.8.0 available) <-> acme ● synced 2m ago | project-acme
└ YAPA's version  └ a newer release  └ your remote  └ sync health  └ last written
```

`<->` is printed as is, so a font with programming ligatures (Fira Code,
JetBrains Mono, Cascadia Code, ...) draws it as one arrow. It and the name
appear only when `remote_name` is set. The sync states:

| Segment | Meaning |
|---|---|
| `● synced 2m ago · 3 to push` (green) | healthy; local writes waiting for the next push, if any |
| `● offline since 09:12` (yellow) | the database is unreachable |
| `● sync error since 09:12: ...` (yellow) | any other failure; `sync status` has details |
| `○ local only` / `○ sync status unknown` (dim) | sync is off / no recent check |
| `· capture ✗` (red, after any state) | the per-turn capture is failing: its latest run failed within the hour (a follow-through failure alone doesn't count), or more runs failed than succeeded today; a successful run after the last recorded error clears the daily ratio; `yapa capture status` has the error |

- **Install:** automatic. With the option `statusline` on (the default), the
  session-start hook writes `statusLine` in `~/.claude/settings.json`, pointing
  at a stable copy of the script (`~/.local/share/yapa/statusline.mjs`,
  refreshed by the session-start hook so plugin updates reach it). A status
  line you already had keeps running, with the YAPA segment as a line beneath
  it. `node ~/.local/share/yapa/statusline.mjs --uninstall` (or
  `yapa statusline uninstall`) restores it, and YAPA then leaves it removed;
  `/yapa:statusline` or `yapa statusline install` adds it back.
- **Which YAPA this session runs:** the version is the one this session's own
  MCP server reported when it started
  (`~/.local/share/yapa/sessions/<session id>.json`), not the installed
  script's. A session still running an older YAPA after an update shows
  `yapa@v1.8.0 (restart for v1.10.1)`; one whose server never reported (older
  than 1.10.1, or no YAPA server) shows `yapa (restart for v1.10.1)` once it
  has run a minute.
- **Where this session writes:** after ` | `, the collection this session last
  wrote to through the YAPA tools, the `yapa memory` / `yapa task` CLI or a
  lease or counter (`lease`, `counter_next`, `yapa coord`); before its first
  write, the collection its hooks detected for the folder (its
  [folder rules](collections.md#folder-rules)). A collection that never
  leaves this machine is tagged `(local only)`, e.g.
  `| private-acme (local only)`. Reads, sync pulls and background sweeps never
  change it. Each session keeps its own, in
  `~/.local/share/yapa/last-write/` and `sessions/`.
- **Name:** the option `remote_name` (`YAPA_REMOTE_NAME`). The older
  `status_label` is still read when `remote_name` is empty.
- **New releases:** the MCP server checks once a day (the plugin manifest on
  `main`, `YAPA_UPDATE_SOURCE`; `YAPA_UPDATE_CHECK=false` turns it off) and
  keeps the answer in `~/.local/share/yapa/update-check.json`. The status line
  shows `(v1.8.0 available)`, and the next session start tells Claude the
  update command (`claude plugin marketplace update yapa && claude plugin
  update yapa@yapa`, then restart). The note clears itself once you run the
  new version.
- **Capture health:** every per-turn capture and compaction capture is counted
  in `~/.local/share/yapa/capture-health.json`, beside `sync-health.json`.
  `yapa capture status [--days N]` prints the counts and the last error.
- **Cost:** the script reads a few small local files; no network.
- **Recovery:** after a database outage or bad configuration is fixed, the
  next cycle retries by itself; no restart is needed. The segment turns green
  at the next sync cycle or prompt.
- While sync is down, the hooks also tell Claude, so it doesn't claim your
  writes reached teammates.

**In DeepSeek Harness** there is no Claude Code style status line. The
bundle's client half shows the same signals in the **YAPA** section of the
Session panel: version, sync state and time, the name of the one remote the
session's collection syncs to (with several remotes; "Local only" when it
syncs to none), the session's
collection, capture health and a release hint. Opening or polling the panel
refreshes the release check when the cached check is more than five minutes
old, so a newer release appears on the version line as
`v1.23.0 (v1.24.0 available)`. The section also lists the tasks claimed by
this session, then every unclaimed open task in the collapsed action lists
**Needs a person**, **Ready for agent**, **Agent work needed**,
**Awaiting acceptance**, and **Verifying**, paged 15 entries at a time; claims
held by other sessions are not listed. It reads the same local files; the
`yapa statusline` commands and the `statusline` / `status_label` options stay
Claude Code surfaces. Under DSH the remote name is the row's `remoteName`
option.

## How it works

When sync is enabled, YAPA runs a background push/pull cycle every 5 minutes
(configurable via `YAPA_SYNC_INTERVAL_MS`), and two faster paths keep
teammates current within seconds:

- **Push on write** — every write tool (`memory_store`, `task_update`, …)
  schedules a debounced push (`YAPA_SYNC_PUSH_DEBOUNCE_MS`), and the MCP server
  flushes pending pushes on shutdown. A write pushes only; pulls come from the
  cycle and the hooks.
- **Pull before recall** — the Claude Code hooks pull the active collection
  right before injecting context, so a teammate's memory from seconds ago
  shows up on your next prompt. A prompt skips the pull when any session on
  this machine pulled that collection in the last 30 seconds
  (`YAPA_HOOK_PULL_WINDOW_MS`); session start and the first visit to a
  collection always pull.

**One cycle per machine.** Every Claude Code session runs its own YAPA
server, and all of them share one local store, so one cycle per interval is
enough for all of them. The servers keep a small record of the last cycle and
a lock beside the sync health file (`sync-cycle-<key>.json`, `.lock`; the key
is a hash of the remote, the local store and the username, so different
installs never sync for each other). A server's timer (jittered ±10%) skips
when another server finished a cycle within the interval or is running one; a
lock whose holder died or is older than twice the interval (at least 10
minutes) is taken over. Anything unreadable means "go ahead", so the worst
case is the old behavior of every server syncing. A manual `sync now` always
runs. `sync status` shows the shared record and how many ticks this server
skipped. Servers older than 1.8.0 don't take part: restart old sessions after
updating.

The cycle itself:

1. **Push** — Local documents flagged as unsynced are uploaded, stamped with
   this machine's `origin_device`. Collections you push to are automatically
   subscribed for pull. Journal drafts stay local; only consolidated journals
   sync. Raw session summaries stay local too (unless
   `YAPA_SYNC_SESSION_SUMMARIES=true`): their durable facts sync as harvested
   memories ([Session summaries](memory.md#session-summaries)).
2. **Pull** — Documents from subscribed collections are downloaded, skipping
   only rows **last written by this device** (so your other machines still
   receive your work). A newly subscribed collection backfills its full
   history. The stored pull point is the cycle *start* minus an overlap
   window, so a document pushed while a pull is running is never skipped.
3. **Updates** — When a remote document is newer than the local copy and the
   local copy has no unpushed edits, the remote version replaces it (a
   teammate completing a task, a corrected memory). A local copy with unpushed
   edits wins and is pushed on the next cycle.

## Multi-user semantics

- **Attribution** — documents keep their original author (`origin_user`);
  injected context marks teammates' items `by <user>`.
- **What never syncs** — `global`, `private-*` and `local-*` collections,
  journal drafts, and raw session summaries (unless
  `YAPA_SYNC_SESSION_SUMMARIES`). A summary an older version already pushed
  stays on the remote; nothing deletes it.
- **`global` is local-only** — like `private-`/`local-` collections it never
  leaves your machine (not even to your other devices). Put team-wide
  knowledge in a shared collection such as `project-cs-team`.
- **Same user, several machines**: use the same `YAPA_USERNAME` everywhere;
  each install has its own device id.
- **Access control**: everyone with the database URL can read every shared
  collection. Use `private-`/`local-` collections for anything that must not
  leave your machine, and protect the database credentials.

You can also trigger a sync manually with `sync` (`action: 'now'`), check
status with `action: 'status'`, and manage subscriptions with
`action: 'subscribe'` / `'unsubscribe'`.

## Deduplication

Both push and pull compare document embeddings against existing data using
cosine similarity:

- **On push**: each local document's embedding is compared against the remote
  database. If a match exceeds the similarity threshold (default 0.95), the
  documents are linked via `related_ids` in both local and remote metadata.
  The document is still pushed — nothing is discarded.
- **On pull**: each remote document is compared against the local store.
  Matches above the threshold are linked the same way. The remote document is
  still inserted locally.

This means near-duplicates coexist but are cross-referenced, so you can trace
where related knowledge came from without losing data. Adjust the threshold
with `YAPA_SYNC_SIMILARITY_THRESHOLD` — lower values link more aggressively,
higher values require near-exact matches.

## Deleting, restoring and purging

- `collection_delete` removes a collection from this machine only, unless you
  pass `scope: "everyone"` (with `confirm`). Your documents in it are queued
  for deletion from the shared database; teammates' own documents stay.
- Deleting one of your documents in a shared collection queues the remote
  row's deletion; it is processed on the next push. The direct database has no
  deletion feed, so other machines do not remove their copies of a deleted
  row.
- `trash list`/`trash restore` remote soft-delete features require a backend
  that supports them; the direct PostgreSQL backend has no server-side soft
  delete. Local trash/retention still applies to copies on this machine.
- `trash purge` removes a document here and queues a permanent delete on the
  shared database; the id is not written again. There is no server-side secret
  check, so anything that reaches the shared database stays there unless you
  delete or purge it.
- A direct database cannot declare stricter retention/erasure rules; YAPA's
  own data-rules reporting shows the reference rules.

## Testing sync

From a fresh clone: `npm ci && npm test` (`npm test` builds first, since the
`yapa-mcp` and DSH tests import the built `@yapa/core`). The first run
downloads the embedding model, so give it a minute.

`npm test` mocks the remote (Postgres seam).

Under vitest, the scope file, lease state, coordination state and impact
directory default to temporary paths, and the sync health file (with the state
derived from it), the status line and the update check are off. Tests set their
own store and config rather than relying on those defaults.

Backend contract suite against the direct-database backend on a throwaway
pgvector container:

```
docker run -d --rm --name yapa-ct -e POSTGRES_PASSWORD=ct -p 127.0.0.1:55433:5432 pgvector/pgvector:pg17
YAPA_CONTRACT_DB_URL=postgres://postgres:ct@127.0.0.1:55433/postgres npx vitest run src/sync/contract.test.ts   # in packages/core
docker rm -f yapa-ct
```

Direct-database end-to-end suite (multi-user model, collection moves, task-id
collisions) against a real PostgreSQL+pgvector database:

```
YAPA_IT_DATABASE_URL=postgres://user:pass@host:5432/yapa npm run test:integration -w packages/core
```

Each run uses unique throwaway usernames and collections and deletes every row
it wrote afterwards; other users' rows are never touched.
