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

Under DeepSeek Harness, set `syncEnabled: true` and `syncDatabaseUrl` in the
`yapa` plugin row's config (Plugins → YAPA → Configuration).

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
