# Collections and folder rules

Everything YAPA stores, memories and tasks alike, lives in a collection:

| Collection | For | Syncs |
|---|---|---|
| `project-{name}` | one project or codebase | yes |
| `customer-{name}` | one customer | yes |
| `global` | your personal, cross-cutting notes (preferences, writing style) | never |
| `private-{name}`, `local-{name}` | anything that must stay on this machine | never |

Any other name is shared too. Team-wide knowledge goes in a shared collection such as `project-cs-team`, not `global`.

Every user-facing collection other than `global` also gets its own copy of YAPA's generic project specification the first time YAPA uses it. The specification and its approved revisions live in that collection and govern task admission for work there; see [Project specifications and task admission](tasks.md#project-specifications-and-task-admission).

## Folder rules

Which collection a session uses is decided by its folder: the folder rules below, plus an automatic workspace scope in Claude Code and DSH. The rules live in one file on this machine, `~/.local/share/yapa/scope.json` (`YAPA_SCOPE_FILE`), shared by the Claude Code hooks and tools, the CLI and the DSH plugin. A change applies on the next hook or tool call, with no restart.

- **Project roots:** folders whose subfolders are projects. A session in `~/work/api` (root `~/work`) uses `project-api`, or `customer-api` when that collection exists or `api` is a listed customer. The root itself, and anything outside every root, is `global`.
- **Customers:** folder names under a root that are customers.
- **Folder mappings:** a folder and everything below it uses one named collection, ahead of the roots. The longest matching folder wins. This is how a folder gets a private collection (see [Private collections](#private-collections)).
- **Automatic workspace scopes (Claude Code and DSH):** a Claude Code session's project folder (`CLAUDE_PROJECT_DIR`, else the hook's folder) and a DSH session's workspace folder get a mapping to a local-only `private-{folder name}` when no rule above covers them. Such a folder is outside every project root, and only folders under a project root are shared automatically; to share one, map it to a `project-*` (or other shared) name yourself. YAPA writes that mapping into this file on first use; the collection is created on the first write. DSH's first-use workspace (`<Documents>/deepseek-harness/default-workspace`) is the exception: it maps to `global` automatically. The home folder, filesystem roots, hidden folders and names that cannot form a valid collection stay `global`. An explicit rule always wins; to opt out for a folder, map it to `global`. Automatic mappings are ordinary `collection_map` entries: `yapa scope` shows them, and a removed entry is added again the next time a host session starts in that folder. Mappings recorded by earlier YAPA versions may still name a shared `project-*` collection; remap the folder (and merge the collection) yourself if it should be private.

The same file also lists the collections whose project [keeps its records elsewhere](#projects-with-their-own-records).

**New shared collections only come from project scopes.** A write through the tools (`memory_store`, `memory_update`, `task_create`, `journal_append`, `journal_consolidate`, `compaction_apply`, `collection_create`, follow-ups that name a collection, `yapa memory put`) that would create a new shared collection is refused unless the session's folder is at or under a project root, is mapped to exactly that collection, or the collection is itself mapped to a project folder on this machine. The refusal suggests a `private-` name. Writes to shared collections that already exist here work from anywhere, and so does following one (`sync subscribe`). Automatic workspace mappings are always `private-*`, so they never allow a new shared collection. With no project roots and no shared mapping you made, no new shared collection is created anywhere. The session's folder is the Claude Code project folder (`CLAUDE_PROJECT_DIR`), the DSH session's folder, or the CLI's current folder.

To put a memory or task in another project's scope, pass `collection` on the tool call (for example `project-dsh` while working in `project-yapa`). The write goes there; an existing shared collection is writable from anywhere, and one mapped to a project folder can be created from another session too. A task belongs to the workspace whose work it is (`project-<name>`), not the session's workspace: when work for another project is uncovered, determine the owning project from paths/repos, project docs/spec, task or memory references or the project named in the request, then create/update it in that project's collection. Ask the person when ownership is ambiguous, and keep cross-project reads/claims permission-limited (see [Workspaces, routing and access](tasks.md#workspaces-routing-and-access)).

Edit the rules with `yapa scope`, or the `scope` tool (`yapa_scope` in DSH), which the agent uses only when you ask it to:

```
yapa scope list                          # the rules, and what they mean for this folder
yapa scope add-root ~/work               # its subfolders are projects; sessions there may create shared collections
yapa scope remove-root ~/work
yapa scope add-customer acme             # ~/work/acme uses customer-acme
yapa scope map ~/notes/acme private-acme # this folder (and below) uses private-acme
yapa scope unmap ~/notes/acme
yapa scope records-elsewhere add private-acme     # see "Projects with their own records"
yapa scope records-elsewhere remove private-acme
```

**Upgrading from 1.15 or earlier:** the folder rules used to be the `project_roots`, `customers` and `collection_map` options (`YAPA_PROJECT_ROOTS`, `YAPA_CUSTOMERS`, `YAPA_COLLECTION_MAP`; `projectRoots`, `customers`, `collectionMap` in DSH). The first YAPA process after the update moves them into the file, once, while it doesn't exist yet. After that the old options are ignored, and YAPA warns on stderr until you remove them. The plugin no longer declares them, so `/plugin` can't: delete `project_roots`, `customers` and `collection_map` from `pluginConfigs["yapa@yapa"].options` in `~/.claude/settings.json` (or the `-e YAPA_*` values of a `claude mcp add` install, or the DSH `yapa` row's `config:`). Check the result with `yapa scope list`.

A relative folder resolves against the current folder. In the file itself, folders must be absolute or start with `~`. If the file can't be read or isn't valid, every folder is `global` until it's fixed (YAPA says so on stderr), and `yapa scope` refuses to edit it.

`yapa scope [--cwd DIR]` prints the collection YAPA uses for a folder as JSON, `{collection, local_only, mapped}`, or with `--text` as `private-acme (local only)`. A project's own scripts should ask it rather than name a collection themselves, so the folder's collection is set in one place. A script that must stay private can refuse to run unless `local_only` is true.

## Projects with their own records

Some projects keep their findings, decisions and questions as files in their own repo, and treat those files as the record. YAPA's per-turn capture doesn't read the project's instructions, so without this setting it keeps storing typed copies of the same things. Those copies then show in "Waiting on you" and the findings backlog, and an answer given there never reaches the project's files.

Mark the collection: `yapa scope records-elsewhere add private-acme` (or ask the agent, which uses the `scope` tool's `add_records_elsewhere`). In a marked collection, a memory is typed only when it carries an external ref, which is what `yapa memory put --ref` gives it. Everything else is stored as a plain note, task links kept:

- **Per-turn capture** stores notes. Dedupe and recall work as before.
- **`learned` items** on `task_complete` and `task_update` are stored as notes, and the reply lists them.
- **`memory_store` with a kind** stores a note, and the reply says the kind was dropped and why.
- **`memory_update`** refuses to give an untyped memory a kind. Status changes on published memories still work, so a person's answer is recorded as usual.
- **`decision_needed`** on `task_update` is refused: record the decision in the project's files, then pause the task (`paused: true` with a `blocked_reason`) at its current stage.

So `waiting`, session start's "Waiting on you" and the findings backlog show only what the project published there. The mark follows a merge: when a marked collection is merged into another, writes that land in the target are checked the same way. Like the other folder rules, the setting is this machine's: in a shared collection, typed memories a teammate (or you, on another machine without the mark) stores still sync in typed. The follow-through after each turn still settles those: when you answer a published question in a session, its status and a dated note are recorded on the memory.

The project's side of the contract:

1. Publish each item that waits on a person with `yapa memory put --collection C --ref <prefix>:<id>`, with a kind, status and owner. Putting the same ref again updates it in place, so the export can run after every change.
2. When an item is settled in the project's files, put it again with its new status.
3. Read answers back with `yapa memory list --collection C --kind question` (or `decision`): an item answered in YAPA has its status and the dated note. Copy the answer into the record. Don't put the old status again over an answer recorded in YAPA; report it until the record has it.
4. Get the collection from `yapa scope --cwd DIR --text`, never a hard-coded name.

**Cleaning up earlier copies.** Marking a collection doesn't change what's already stored. `yapa memory untype --collection private-acme --dry-run` lists your typed memories there without an external ref, with counts by kind. Without `--dry-run` it turns them into notes: kind, status, owner and the kind's fields are dropped, task links stay, and each gets a dated line saying why. A task that waited on one of them no longer does. Published memories, archived ones and teammates' are left alone. The command refuses a collection that isn't marked.

## Private collections

Collections prefixed with `private-` or `local-`, and `global`, are never synced. Use these for personal notes, credentials, or anything that should stay on one machine.

A doc in a private collection never keeps a shared copy: if one of **your** docs ends up there (moved, restored, or synced by an older YAPA version), the next sync deletes its shared row. Only the same doc is removed (matched by id and creation time), never a different shared task that happens to reuse the id. A private copy of a **teammate's** doc is just a personal copy; their shared row stays. Each private doc is checked once per version, so steady-state syncs make no extra remote lookups.

**A folder with a private collection.** Project roots only produce `project-*` and `customer-*` scopes. To give a folder a private one, map it: `yapa scope map ~/work/acme private-acme`, and `yapa scope map ~/work/acme/shared-docs project-acme` for a shared subfolder. A session in a mapped folder, or anywhere below it, uses that collection; the longest matching folder wins, and mappings are checked before project roots. The hooks (session start, prompt recall, response capture, compaction capture) and the DSH plugin all follow it, and the scope line says so: ``**Scope:** `private-acme` (local only, never synced)``.

- Paths must be absolute or start with `~`. Paths are compared after resolving `..` and through symlinks (a folder reached through a link matches its real path, and the other way round), on separator boundaries (`~/work/acme` never claims `~/work/acme-old`), and case-insensitively on Windows.
- A collection name that looks meant to be private but is not (`Private-acme`, `privat-acme`, `local_acme`) is used as written and syncs, so `yapa scope map` warns and the scope line says `(shared: this name syncs ...)`. Local-only names start with lowercase `private-` or `local-`.
- A mapping beats the project roots for its whole subtree. A broad one such as `~` → `local-me` therefore overrides every project root under your home folder; put specific entries next to it (the longest path wins) for folders that should stay shared.

**The recall fence.** The prompt hook adds a few strongly relevant hits from other collections. Those extras never come from a `private-*` or `local-*` collection, so a private note does not surface while you work in a shared project. With sync configured, a shared collection's session is linked to the remote, and its extras come only from other shared collections: `global` is your personal collection and stays out too, so nothing personal reaches a session whose captures go to the team's database. Without sync, and in `global` or private scopes, extras may still come from `global`. Recall in the private collection itself (its folder, or `memory_recall` with that `collection`) finds it as usual. Session start's "Waiting on you" is fenced the same way: in a shared scope, decisions, questions and tasks from private collections are only counted, not listed (the `waiting` tool still lists them). With sync configured, `global` items are only counted too, and the compaction candidates list leaves out the names of `global`, `private-*` and `local-*` collections.

**Explicit reads in a synced project.** With sync configured, a session whose folder maps to a shared collection does not read `global`, `private-*` or `local-*` at all, even when asked. `memory_recall`, `memory_list`, `task_list`, `task_search` and `waiting` called with no collection search only shared collections, and naming one of the others (or fetching a task in one by id) is refused with a message. The same holds for every other tool: one that names a personal or local-only collection to work on (`compaction_suggest`, `journal_consolidate`, a merge's source, ...) or a record in one by id (`memory_update`, `memory_forget`, `task_update`, a `supersedes`, a link in `task_ids` or `disposition_ids`, ...) is refused before it runs. Maintenance tools that otherwise scan every collection (`memory_expire`, `memory_harvest_summaries`, `janitor_now`, listing the trash) must name a shared collection, and `collection_list` only counts the personal and local-only collections instead of naming them. Writing follows the same line: a session in a synced project writes only to collections on its remote (not `global` or a private one), a session in a personal scope writes to no shared collection, and a session stays on the side it started on (see [Several remotes](connecting-to-a-remote.md#several-remotes)). There is no override: to read your personal notes, work in a personal scope (the DSH default workspace, `global`, or a folder mapped to a `private-*` collection). Sessions in a personal scope, or with sync off, read everything as before.

What is not fenced: `memory_recall` with no collection (an explicit search of everything, private collections included), `global` (your personal cross-cutting scope, surfaced everywhere), and tools you call with a private collection by name. None of these reaches the remote database, but each can put private text in front of an agent working in a shared project; keep secrets out of `global`.

**Moving a shared collection into a private one.** `collection_merge from=project-acme into=private-acme` moves every doc. At the next push your own shared rows are retracted; teammates' docs stay shared in `project-acme`, and you keep a private copy. The merge also unsubscribes `project-acme` (with sync off too) and leaves a local redirect `project-acme -> private-acme` (in `global`, never synced):

- A session in the old folder scopes to `private-acme` (the scope line notes "merged from `project-acme`").
- A write that names `project-acme` (`memory_store`, `task_create`, `journal_append`, `memory_update`, `compaction_apply`, `yapa memory put`) lands in `private-acme`, and the reply says so. A CLAUDE.md or script that still names the old collection never recreates it.
- Neither the prompt hook, a pull (recovery or a leftover subscription) nor push auto-subscribe brings `project-acme` back from teammates' rows.
- `sync subscribe project-acme` follows it again and drops the redirect; so does `collection_create project-acme`.
- `global` itself can't be merged into anything: it holds the sync state and these redirects.

**The redirect is per machine.** Your other devices still follow `project-acme` until you run the same merge on each of them. Until then such a device drops its unedited copies of your docs when the retraction reaches it (your private copy exists only where you merged), and a copy it had edited is pushed back into the shared `project-acme`. The machine that merged checks each private doc once per version, so it does not retract that pushed-back row again. Merge on every device, ideally before it syncs again.
