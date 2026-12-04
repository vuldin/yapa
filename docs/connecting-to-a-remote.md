# Connecting YAPA to a remote

How to point YAPA at a remote that already exists and implements
[YAPA Sync API v1](sync-api.md): the YAPA sync service your team runs, or
another service that speaks the same API. You need its base URL from whoever
runs it, and a Google account it admits.

> **WARNING: the first sync sends your shared collections to the remote.**
> When sync is enabled and a URL is set, the next sync cycle (within seconds
> of starting Claude Code) pushes every document YAPA has not synced yet in
> every shared collection on this machine, that is every collection except
> `global`, `private-*` and `local-*`. On an install that never synced, that
> is ALL of your project and customer memories and tasks. Everyone with
> access to that remote can read them.
>
> To evaluate a remote first, use the conformance runner or a fresh data
> directory (see "Evaluating a remote safely" below), not your everyday
> install. Move anything that must not leave this machine into a `private-*`
> collection before you connect.

## 1. Configure

Plugin install: in Claude Code run `/plugin`, pick `yapa@yapa`, then
Configure options (or `claude plugin configure yapa@yapa`):

| Option | Value |
|---|---|
| `sync_enabled` | `true` |
| `sync_service_url` | the remote's base URL, e.g. `https://sync.example.com` |

The URL may include a path prefix, e.g. `https://example.com/api/yapa`: YAPA
appends `/v1/...` to whatever you give it, and ignores a trailing slash. Use
`https://` (plain `http://` only works for local testing). When a service URL
is set, `sync_database_url` is ignored.

MCP server install (no plugin): set the same values as environment variables
in your MCP host config: `YAPA_SYNC_ENABLED=true` and
`YAPA_SYNC_SERVICE_URL=<base URL>`.

### A remote served over MCP

Some remotes serve the Sync API as an MCP tool (`yapa_sync`), usually behind an
MCP gateway that signs you in, instead of over HTTPS. For those, set:

| Option | Env | Value |
|---|---|---|
| `sync_enabled` | `YAPA_SYNC_ENABLED` | `true` |
| `sync_mcp_url` | `YAPA_SYNC_MCP_URL` | the MCP server's URL on the gateway |
| `sync_mcp_token_cmd` | `YAPA_SYNC_MCP_TOKEN_CMD` | a command that prints your bearer token for the gateway |
| `sync_mcp_tool` | `YAPA_SYNC_MCP_TOOL` | optional: the sync tool's exact name, when the gateway lists several |

The MCP URL wins over `sync_service_url` and `sync_database_url`. YAPA runs
the token command when it needs a token, reuses the token until shortly
before it expires (50 minutes for a token without an expiry), and runs the
command again when the gateway rejects it. Use `https://` (`http://` only for
localhost).
Sign in to the gateway with its own tool first; there is no `gcloud` step.
`sync status` then reads `Backend: YAPA sync over MCP (<host>)`, and the
status line says `sign in to the MCP gateway` when your sign-in lapses.

## 2. Sign in

```sh
gcloud auth login            # the Google account the remote admits
gcloud auth print-identity-token >/dev/null && echo ok
```

YAPA runs `gcloud auth print-identity-token` for a short-lived (1 h) Google ID
token, refreshes it before it expires, and caches the current one in a 0600
file (`~/.local/share/yapa/id-token`; `YAPA_SYNC_ID_TOKEN_CACHE` moves it,
`off` keeps it in memory only). No database credentials are involved.

If your token has to come from somewhere else (a service account, another
OAuth client), set `YAPA_SYNC_ID_TOKEN_CMD` to a command that prints one. The
remote must accept that token's audience; plain `gcloud` user tokens have the
gcloud CLI's audience, which the remote's admin has to allow.

## 3. Verify

Restart Claude Code (quit and start again), then ask:

```
Is my YAPA sync working?
```

Claude runs the `sync` tool with `action: 'status'`. Expect:

```
Backend: YAPA sync service
Service: https://sync.example.com
Signed in as: <your-username> (<you>@<domain>)
Connection: healthy
```

Your username comes from the remote (it maps your Google account to a name);
task ids look like `<your-username>-<n>`, and the `username` option is
informational while syncing.

| You see | Meaning |
|---|---|
| `rejected the sign-in (401)` | run `gcloud auth login`, or fix `YAPA_SYNC_ID_TOKEN_CMD`; or the remote does not accept your token's audience |
| `not mapped to a YAPA user` | your account is not a member; ask the remote's admin |
| `unreachable` | wrong host, network, or VPN |
| `sync service error 404 http_404` | the URL answers but is not the API: check the path prefix |

To keep an eye on it afterwards, use the status line, which YAPA adds by
itself at the first session (option `statusline`, `YAPA_STATUSLINE`). Name the remote at install with
`claude plugin install yapa@yapa --config remote_name=<name>`. It shows
`yapa@v<version> <-> <name> ● synced 2m ago`, and turns red
(`signed out since 09:12 · run: gcloud auth login`) when your sign-in lapses;
`gcloud auth login` fixes it without a restart. See [The status line](sync.md#the-status-line).

## What syncs

- Shared collections only: anything except `global`, `private-*` and
  `local-*`. Those three never leave the machine, not even to your other
  devices.
- Memories, tasks and consolidated session journals. Journal drafts stay
  local.
- A collection syncs once you write to it or follow it: starting Claude Code
  in a project folder follows that project's collection; `sync` with
  `action: 'subscribe'` follows one you have no folder for.
- The remote decides who may do what: only the owner deletes a shared row,
  content that looks like a secret is refused (it stays local, listed in
  `sync status`), and documents the remote marks read-only cannot be edited
  or deleted from YAPA.

## Evaluating a remote safely

**Conformance runner (touches no local data).** From a clone of this
repository:

```sh
npm install
gcloud auth login
npm run conformance -- https://sync.example.com/api/yapa
```

For a remote served over MCP:
`YAPA_SYNC_MCP_TOKEN_CMD='<token command>' npm run conformance -- --mcp <MCP URL>`.

It signs in, pushes and pulls through temporary local stores, exercises
deletes and coordination, and writes only to a throwaway collection
`project-yapa-it-<run>` that it cleans up (see
[sync-api.md section 11](sync-api.md#11-conformance)).

**Fresh data directory (try it in Claude Code).** Start Claude Code from a
shell that points YAPA's local state somewhere new, so the first sync has
nothing of yours to push:

```sh
export YAPA_LOCAL_STORE_PATH=~/yapa-eval/store      # the embedded store (storage = local)
export YAPA_DEVICE_ID_PATH=~/yapa-eval/device-id    # this install's device id
export YAPA_LEASE_STATE_DIR=~/yapa-eval/leases      # lease heartbeat markers
claude
```

This relies on the `storage` option being `local` (the plugin default). With
`storage = chroma`, your data lives in the ChromaDB server instead: point
`chroma_url` at a separate, empty ChromaDB for the evaluation. Plugin options
apply to every Claude Code session, so while `sync_service_url` points at the
remote under evaluation, start Claude Code only from that shell; afterwards,
clear or restore `sync_service_url` before starting it normally.

## Remotes with stricter data rules

A remote may keep deleted documents longer than 30 days, redact instead of deleting, or never erase at all. It declares this in `GET /v1/me` (`docs/sync-api.md` section 5, "Remotes with stricter data rules"), and `sync status` shows it as `Data rules: ...`. Check that line before trusting a remote with anything that may have to be removed for good: on a remote that can't erase, a purge only deletes, and the content stays there, hidden.

## Switching from another remote

The local store remembers its last pull point, which docs are already
synced and their links to similar remote docs, and all of it belongs to the
remote it synced with before. After switching URLs, docs already synced to
the old remote are not re-sent, and collections you already follow do not
backfill the new remote's older documents.

`yapa sync repush` fixes that once the new remote is configured. It marks
every doc of yours in shared collections unsynced, drops the old remote's
links and refusals, resets the pull point, and pushes until nothing is left.
The next pull then reads the new remote from the start and follows every
collection you wrote to there. It leaves out `global`, `private-*` and
`local-*` collections, journal drafts, read-only docs, teammates' docs (each
teammate repushes their own) and raw session summaries (unless
`YAPA_SYNC_SESSION_SUMMARIES`). A teammate's doc you edited is pushed only
to a remote known to have its row: one a pull from it delivered, or that the
remote confirms. Pushing it first would insert it under your name, for good.
After a repush nothing is known to be on the new remote, so such a doc waits
until the owner's copy arrives, then goes out as an edit. The repush lists
what it held (`held`), and `sync status` shows it while it waits. After 14
days the remote is no longer asked about it every cycle: `sync status` marks
it as needing a decision (ask its owner to repush, or copy your edit into a
doc of your own).

Run `yapa sync repush` also after the remote was reset or wiped behind the
same URL. The local store remembers which teammates' docs that URL had;
until the repush clears that, an edit to one of them would be inserted on
the reset remote as yours. `--dry-run` prints what it would send per
collection. `--collection C` limits it to one collection, and then only that
collection is read again from the start on the next pull (the pull point of
the others is kept). It refuses while
a session summary in a shared collection is not harvested yet (summaries
from before 1.21 included), since its facts would never reach the new
remote: harvest them with `yapa memory harvest-summaries` first, or pass
`--allow-unharvested`.

To start clean instead, use a fresh data directory (above) and let the first
pull rebuild it.

## Disconnecting

Set `sync_enabled` to `false` (or clear `sync_service_url` or `sync_mcp_url`) and restart.
Local memories and tasks stay as they are. What was pushed stays on the
remote: delete your own documents with `memory_forget` / `task_delete` while
still connected, or ask the remote's admin.
