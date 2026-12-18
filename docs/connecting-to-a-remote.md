# Connecting YAPA to a remote database

YAPA syncs directly to a PostgreSQL+pgvector database. You need its connection
string from whoever runs it (and the server CA certificate if its TLS uses a
private CA). There is no YAPA sync server, HTTP API, or Google sign-in.

> **WARNING: the first sync sends your shared collections to the database.**
> When sync is enabled and a database URL is set, the next sync cycle (within
> seconds of starting Claude Code) pushes every document YAPA has not synced
> yet in every shared collection on this machine, that is every collection
> except `global`, `private-*` and `local-*`. On an install that never synced,
> that is ALL of your project and customer memories and tasks. Everyone with
> access to that database can read them.
>
> To evaluate a database first, use a fresh data directory (see
> "Evaluating a database safely" below), not your everyday install. Move
> anything that must not leave this machine into a `private-*` collection
> before you connect.

## 1. Configure

Plugin install: in Claude Code run `/plugin`, pick `yapa@yapa`, then Configure
options (or `claude plugin configure yapa@yapa`):

| Option | Value |
|---|---|
| `sync_enabled` | `true` |
| `sync_database_url` | the PostgreSQL connection string, e.g. `postgres://user:pass@host:5432/yapa` |
| `sync_ca_cert` | optional PEM file with the server CA for `verify-ca` TLS |

The URL should include the database name. Use TLS (`sslmode=verify-ca` with a
CA, or the deployment's normal TLS settings); a local container can use a
plain local connection. YAPA creates its schema and coordination tables on
first use, so the role needs DDL rights once or the schema must be provisioned
by the database administrator.

MCP server install (no plugin): set the same values as environment variables
in your MCP host config: `YAPA_SYNC_ENABLED=true` and
`YAPA_SYNC_DATABASE_URL=<connection string>` (plus `YAPA_SYNC_CA_CERT` if
needed).

Under DeepSeek Harness, turn on `syncEnabled` and enter the sync database URL
on Plugins → YAPA → Configuration. The URL carries the database password, so
YAPA keeps it in the DSH credential store (`~/.dsh/.credentials.yaml`, readable
only by you) under the name `YAPA_SYNC_DATABASE_URL`, never in the profile's
`cordis.patch.yml`. An exported `YAPA_SYNC_DATABASE_URL` works too, as a
fallback when nothing is stored. A URL that an older YAPA wrote into the
`yapa` row as `syncDatabaseUrl` moves into the credential store on the next
start and is removed from the row.

### Naming the remote

A machine can also name its remote in the folder-rules file
(`~/.local/share/yapa/scope.json`), with the username you use there:

```json
{ "remotes": [{ "name": "home", "username": "alex" }] }
```

The remote's database URL never goes in that file: it comes from
`YAPA_REMOTE_HOME_DATABASE_URL` (the name in upper case), or, with a single
remote, from the usual `YAPA_SYNC_DATABASE_URL` or the DSH credential store.
A named remote's username replaces `YAPA_USERNAME` for its task ids and
ownership, its status shows under its name, and its health is kept in
`sync-health-home.json`, so another YAPA install on the same machine syncing
somewhere else no longer overwrites it. `ca_cert` and `interval_ms` may be set
per remote too.

### Several remotes

A machine can sync to several databases at once, for example a personal one
and a team's. List each remote with the username you use there (two remotes
may not share one) and the project roots whose projects sync to it:

```json
{
  "remotes": [
    { "name": "home", "username": "alex", "project_roots": ["~/projects"] },
    { "name": "work", "username": "alex.w", "project_roots": ["~/work"] }
  ]
}
```

A folder under a remote's root is a project (`project-<folder>`, or
`customer-<name>` for a customer folder) and syncs to that remote: listing the
root is your consent for the shared projects under it. When roots nest, the
innermost one decides. The first session in a project records the assignment
in `collection_remotes`, so it stays when the folder moves later. A root may
belong to one remote only, and a folder you mapped to a `private-*` or
`local-*` collection stays on this machine wherever it lies.

A collection can also be assigned explicitly, which wins over the roots
(`"collection_remotes": { "project-api": "work" }`).

**Upgrading:** as soon as any remote lists `project_roots`, even a single
remote, a shared collection syncs only when its folder is under one of those
roots or it is assigned in `collection_remotes`. A shared collection that is
neither stays on this machine and is kept on its own, so assign your existing
shared collections (or check that their folders are under a root) before you
add the roots. A shared collection with no remote assigned is also kept on its
own on setups with several remotes; earlier it could draw on every collection.
Assign by hand with `yapa scope assign-remote COLLECTION REMOTE` or the scope
tool (`assign_remote`). Each remote's URL comes from `YAPA_REMOTE_<NAME>_DATABASE_URL`.
Under DeepSeek Harness, Plugins → YAPA → Configuration shows one write-only
URL field per remote listed in the folder rules; the URL goes to the DSH
credential store under that same name, never into the profile file.
Then:

- each collection syncs only to its remote, each remote on its own cycle and
  health record, so one being down never stops the other;
- a shared collection with no remote (assigned by neither a root nor by hand,
  for example a project under a top-level `project_roots` folder) stays on
  this machine and sync status lists it; a collection first pulled from a
  remote is assigned to it;
- a project with no remote is kept on its own until it gets one: nothing from
  any other collection enters its recall or context, and its sessions write
  nowhere else, so nothing reaches a remote through it once it is assigned;
- records, task ids and claims in a collection use that remote's username,
  and every one of your remote usernames counts as you (what waits on you,
  your claims, your own records);
- a remote remembers which collections are its own, and a collection another
  remote you know claims is never pushed to the wrong one;
- moving a collection to another remote, and merging or linking across
  remotes, is refused.

A session works on one side only: in a project on a remote, YAPA reads and
writes only that remote's collections (never `global` or a private one); in a
personal scope it reads anything but writes no shared collection; and a
session stays on the side it started on.

## 2. Check the connection

Restart Claude Code (quit and start again), then ask:

```
Is my YAPA sync working?
```

Claude runs the `sync` tool with `action: 'status'`. Expect:

```
Sync: enabled (interval: 300s)
Backend: direct database (advanced/self-host)
Remote: postgres://user:***@host:5432/yapa
Connection: healthy
TLS: encrypted, server verified
Identity: user `you`, device `...`
```

Your username is the local `username` option (default: your OS login name);
task ids look like `<your-username>-<n>`. Use the same username on every machine
you sync. The password is redacted in status output.

| You see | Meaning |
|---|---|
| `Connection: error - ...` | wrong host/port/database, credentials, TLS/CA, or network/VPN |
| `TLS: encrypted, server NOT verified` | no CA was configured for a private-CA server; set `sync_ca_cert` |
| `relation ... does not exist` | the schema could not be created; apply it or grant DDL rights |

There is no sign-in step and no token command. After fixing a connection or
TLS problem, the next sync cycle retries by itself.

## What syncs

- Shared collections only: anything except `global`, `private-*` and
  `local-*`. Those three never leave the machine, not even to your other
  devices.
- Memories, tasks and consolidated session journals. Journal drafts stay
  local.
- A collection syncs once you write to it or follow it: starting Claude Code
  in a project folder follows that project's collection; `sync` with
  `action: 'subscribe'` follows one you have no folder for.
- The database has no server-side authorization: everyone with the connection
  string can read and write every shared collection. There is no secret
  screening, no deletion feed, and no server-side soft delete. Deletions reach
  the database when pushed but other machines do not receive deletion notices;
  protect credentials and use `private-*`/`local-*` for anything sensitive.

## What syncs with a team

- Teammates' items are labeled `by <user>`.
- Claims and task ids are coordinated through the database's `leases`,
  `lease_log` and `counters` tables (created on first use), so two sessions
  sharing the database cannot claim the same task or allocate the same id.
- Deleting one of your documents in a shared collection queues a delete for the
  database; deleting a teammate's document only removes it locally.

## Evaluating a database safely

Use a fresh data directory and a throwaway database/role, or a database you are
willing to write test data to. The integration suite uses unique throwaway
usernames and collections and cleans up after itself:

```
YAPA_IT_DATABASE_URL=postgres://user:pass@host:5432/yapa npm run test:integration -w packages/core
```

For a manual check, start with an empty `YAPA_LOCAL_STORE_PATH` and a scratch
database, set `sync_enabled` and the URL there, and confirm the first push
before pointing your everyday install at it.

## Removing or changing the connection

Set `sync_enabled` to `false` (or clear `sync_database_url`) and restart. The
local store keeps working offline. If you change to a different database,
unsubscribed collections stay local until you `sync subscribe` them on the new
target; review the first sync before connecting a populated install.
