# YAPA — Yet Another Personal Assistant

YAPA gives your AI agent memory and tasks that last across sessions. It remembers what you decided, what you found and what's left to do, keeps that knowledge organized by project or customer, and can share it with your team. It works offline first: everything lives on your machine, and sync is optional.

- **Memory** — findings, decisions, preferences and fixes, stored with semantic search and surfaced when they're relevant.
- **Tasks** — priorities, due dates, dependencies, recurring tasks, and claims so two sessions (or two people) don't start the same work.
- **Project specs** — each project gets its own copy of a generic baseline spec; task admission is checked against the project's active spec, and changes are immutable, authorized revisions.
- **Session worktrees** — in a git project each session works in its own git worktree and branch, so concurrent sessions don't change each other's files or branches; a clean worktree is removed when its session ends.
- **Integration lifecycle** — a session's branch can be pushed, turned into a pull request and merged through a declared lifecycle: by default a person merges; a project's spec can let agents merge code that passes every gate, while specs, releases and protected paths stay human; project-yapa verifies changes from the local `main` checkout before pushing.
- **Collections by folder** — a session's folder decides where its notes go (`project-api`, `customer-acme`, `private-notes`, `global`), from rules you set once.
- **Capture as you work** — after each turn YAPA stores what was learned, and records answers to open decisions and questions.
- **Team sync** (optional) — shared collections sync with a remote; private ones never leave your machine.

YAPA has two frontends over the same core:

- **Claude Code plugin** — the MCP server, the always-on hooks, the status line and skills in one install. The same server also runs under other MCP hosts (Cursor, OpenCode, `claude mcp add`).
- **DeepSeek Harness (DSH) bundle** — a native cordis plugin: the tools with a `yapa_` prefix (including capture status, age expiry, summary-harvest review, findings sweep, janitor status and sync repush; all but bare leases/counters and the CLI-only hook/status-line commands), context injected at the turn seam, capture of every turn, automatic findings sweep and compaction, and task creation from captured follow-ups, plus the daily contradiction janitor (which the Claude Code plugin runs too). Its client half adds a Configuration section directly on the YAPA Plugins page and a **YAPA** section to the DSH Session panel with version, sync (when configured), collection, an **Open** action that shows the collection's active project spec rendered and lets you edit and save it as a new revision, and the session's claimed and open tasks. No hooks and no MCP subprocess.

## Install

### Claude Code

```
claude plugin marketplace add vuldin/yapa
claude plugin install yapa@yapa
```

That's all: Claude Code installs the runtime dependencies, and the plugin brings the MCP server (with YAPA's standing rules as its instructions), the hooks, the status line and the `/yapa:standup`, `/yapa:work`, `/yapa:ready-done` and `/yapa:statusline` skills. Storage is the embedded local store, so no database server is needed. Options can be set at install with `--config key=value` (for example `--config remote_name=acme`), or later with `/plugin` → Configure options. See [Configuration](docs/configuration.md).

For a whole team, add the marketplace and enable the plugin in managed or repo settings (`extraKnownMarketplaces` and `enabledPlugins: {"yapa@yapa": true}`).

### DeepSeek Harness

`@vuldin/yapa` is a DSH bundle. The usual install is from DSH's **Plugin Market** (`dshmarket`): open **Plugins → Plugin Market**, search for **YAPA** (`yapa#dsh`), and choose **Install**. On DSH Desktop, choose **dsh-market** under **Plugin market** on the Plugins page first (only one market can be enabled at a time); on other DSH installs, add `dshmarket` from **Plugins → Add plugin** if the Plugin Market tab is missing. The confirmation shows the release pinned by the [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) catalog. The installed bundle inserts its own `yapa` row; the embedded store is the default, so there's nothing else to run.

If the listing offers an older release than you need, or you prefer a terminal, install manually (the release tarball needs no build scripts):

```sh
# published package:
dsh plugin add @vuldin/yapa

# prebuilt release tarball (no build scripts):
dsh plugin add https://github.com/vuldin/yapa/releases/download/v1.24.0/vuldin-yapa-1.24.0-dsh.tgz

# from this checkout instead:
npm install && npm run build:all && dsh plugin add link:/absolute/path/to/yapa/packages/dsh
```

On DSH Desktop, use the app's **Plugins → Add plugin** for the same package, tarball URL or local directory; installing with `--profile web` from a terminal goes into the separate `web` profile, not Desktop's. Reinstalling or switching the source preserves the `yapa` row configuration and your memories/tasks. Configure the `yapa` row in the **Configuration** section directly on **Plugins → YAPA** (ordinary changes restart the plugin), or with `YAPA_*` environment variables. Steps and settings: [packages/dsh/install.md](packages/dsh/install.md). How it plugs into DSH: [packages/dsh/architecture.md](packages/dsh/architecture.md). Feature parity and known DSH issues: [docs/dsh-parity.md](docs/dsh-parity.md).

On a clean profile, an install from npm or source needs the embedder's build scripts approved (`onnxruntime-node` and `protobufjs`, in the install prompt or in the profile's `pnpm-workspace.yaml` `allowBuilds`) or pnpm exits with `ERR_PNPM_IGNORED_BUILDS`; the release tarball needs none. The exact snippet is in [install.md](packages/dsh/install.md#clean-profile-build-approval-required-for-pnpm).

### Other MCP hosts (`claude mcp add`, Cursor, OpenCode)

Run the prebuilt server from a clone:

```
git clone https://github.com/vuldin/yapa && cd yapa/plugin && npm install --omit=dev
claude mcp add -s user -t stdio -e YAPA_USERNAME=you yapa -- node "$PWD/dist/yapa-mcp.mjs"
node dist/yapa.mjs hooks install      # Claude Code only: the always-on hooks, in ~/.claude/settings.json
```

- The hooks read the same `-e` settings from the `yapa` entry in `~/.claude.json`, so they always agree with the server. YAPA's standing rules come with the server, as its MCP instructions, so every host that loads them gets them. `hooks install` replaces YAPA hooks from an older install instead of adding a second set, and `hooks uninstall` removes only YAPA's.
- **Cursor and OpenCode:** register the same command, `node <clone>/plugin/dist/yapa-mcp.mjs`, as a local (stdio) MCP server in their config, with `YAPA_USERNAME` in its environment. These hosts have no hooks, so the per-prompt recall, the capture after each turn and the session-start context don't run there. The agent works from the standing rules (the server's instructions, where the host loads them) and the tools. YAPA takes the session's folder from the server's working directory; if the host starts the server somewhere else, scope and new-shared-collection checks use that folder instead of your project.

## Getting started

1. **Add a project root for shared projects.** Folders under a project root use shared `project-{folder}` collections: ask the agent ("make `~/work` a YAPA project root"), or run `yapa scope add-root ~/work`. A Claude Code session's project folder or a DSH workspace outside every root gets a local-only `private-{folder}` collection automatically; map it to a shared name yourself to share it.
2. **Work as usual.** A session in `~/work/api` reads and writes `project-api`. The scope line at the top of the injected context names the collection.
3. **Keep a folder private** if it needs to be: `yapa scope map ~/work/acme-notes private-acme`.
4. **Connect a team remote** (optional): see [Sync](#sync).

## How it works

### Collections and folder rules

A session's folder decides its collection, from these rules in one file on this machine, `~/.local/share/yapa/scope.json`:

- **Project roots:** `~/work` makes `~/work/api` use `project-api` (or `customer-api`, when that collection exists or `api` is a listed customer). The root itself, and anything outside every root, uses `global`.
- **Customers:** folder names under a root that are customers.
- **Folder mappings:** a folder and everything below it uses one named collection, ahead of the roots. This is how a folder gets a `private-*` collection.
- **Automatic workspace scopes:** Claude Code's project folder and DSH's workspace folder are mapped to a local-only `private-{folder name}` on first use when no rule above covers them (so they sit outside every project root: only folders under a root are shared automatically). DSH's first-use workspace (`<Documents>/deepseek-harness/default-workspace`) maps to `global` instead. Explicit rules win: map a folder to a `project-*` name to share it, or to `global` to opt out.

The file is the only place the rules are configured; YAPA also records automatic workspace mappings there. The Claude Code hooks and tools, the CLI and DSH all read it, and a change applies on the next hook or tool call, with no restart. Edit it with `yapa scope`, or ask the agent, which uses its `scope` tool only when you ask:

```
yapa scope list                          # the rules, and what they mean for this folder
yapa scope add-root ~/work               # its subfolders are projects
yapa scope add-customer acme             # ~/work/acme uses customer-acme
yapa scope map ~/notes/acme private-acme # this folder (and below) uses private-acme
yapa scope unmap ~/notes/acme            # also: remove-root, remove-customer
yapa scope records-elsewhere add private-acme  # its project keeps its own records
```

**Projects with their own records.** A project that keeps its findings, decisions and questions in its own files can mark its collection with `yapa scope records-elsewhere add`. There, only what the project publishes with `yapa memory put --ref` is typed. Capture, `learned` items and other writes are stored as plain notes, so "Waiting on you" shows the project's items, not copies of them. See [Projects with their own records](docs/collections.md#projects-with-their-own-records).

**New shared collections only come from project scopes.** An agent can name any collection on a write. One that would create a new shared collection is refused unless the session's folder is under a project root, is mapped to that collection, or the collection is itself mapped to a project folder on this machine; the refusal suggests a `private-` name. Shared collections that already exist here can be written from anywhere. Automatic workspace mappings are always `private-*`, so with no roots and no shared mappings you made, nothing new is shared.

More, including symlinks, mappings inside roots and merging a shared collection into a private one: [Collections and folder rules](docs/collections.md).

### Each turn

In Claude Code the hooks do this; in DSH the plugin does it at the turn seam, with its standing rules in the system prompt.

- **Session start** injects the open tasks, what waits on you (decisions to make, questions to answer, steps only a person can take) and the top memories. It's kept under Claude Code's 10,000-character limit for hook context (longer, and the model would see only a 2,000-character preview): when a store is crowded, the least useful sections shrink (to fewer items, a pointer to the tool that lists them, or nothing for the top memories and compaction candidates). `YAPA_SESSION_START_MAX_CHARS` sets the budget (default 9,000). The standing rules aren't part of it: they're the MCP server's instructions, loaded once with the tools.
- **Every prompt** gets the top recall matches for what you asked, from the active collection plus a few strongly relevant hits from other collections, each labeled with where it came from. Those extra hits never come from a `private-*` or `local-*` collection. A hit already shown earlier in the session is named by its id with a short preview instead of being repeated, since it's still in context. It's shown again if it was edited (its end, where edits and notes land), and in full after a compaction or `/clear` and in a new session; a resumed session keeps the list, since it keeps the conversation. In Claude Code the hooks first pull the collection from the remote, so a teammate's write from seconds ago is included; DSH gets it from its background sync.
- **After each turn** an aux model judges the turn. It stores durable findings as typed memories (finding, decision, limitation, question, idea), deduplicated and linked to the task the session holds, and it records what the turn settled in open decisions and questions. A ready task waiting on a decision is offered again once it's made; a task in another stage keeps its stage. In Claude Code, without a curation API key it uses `claude -p --model haiku`; DSH uses its own model routing. `yapa capture status` shows whether this is working.
- **Context compaction** stores Claude Code's or DSH's compaction summary as a memory on this machine, so it outlives the context window, and harvests its durable facts into ordinary memories. The raw summary never syncs (it holds your own messages, local paths and tool errors); the harvested facts do. See [Session summaries](docs/memory.md#session-summaries).

Every hook fails open: on error the session continues without YAPA's context.

### Concurrent sessions and git worktrees

In a git-backed project each YAPA session gets its own git worktree and branch under the repository's `.agents/worktrees/` pool, so sessions working on the same project at the same time do not change each other's files or branches. A session already inside a worktree reuses it instead of creating a nested one, and sessions outside a git repository are unchanged. A multi-repository workspace (for example a Drasil folder containing several repos) gives each session its own view containing one worktree per repository, so concurrent sessions stay isolated while each still sees all sibling repositories.

In DSH the plugin creates and enters the session's worktree before its first step and shows the path and branch in the injected context; it also declares the session's worktree/view directories and repository git metadata writable through the host sandbox policy, so fetches, commits and merges do not need per-operation approval. Workspace-level standing grants recorded in YAPA's local `workspace-grants.json` are inherited by new sessions in that workspace (for example a one-time grant for all repositories in a Drasil workspace), and a claim that still lacks write access raises the host's real approval prompt with the paths, options and a git-hook warning. In Claude Code the `SessionStart` hook creates or reuses the worktree and names it in the context, and the `SessionEnd` hook cleans it up. At session end a worktree is removed only when it has no uncommitted or untracked changes and is not locked or detached; a dirty worktree is retained and its path and reason are reported. Branches are merged only through the project's integration lifecycle and are never deleted automatically. Other MCP hosts have no session hooks: YAPA's standing rules tell their agent to work in its own worktree and branch, but YAPA does not create or remove it automatically.

### Integration lifecycle and merge gate

The baseline spec's `LIFECYCLE-1` defines the integration lifecycle: per-session worktree, commit, push, pull request, gates (spec check, tests/CI, independent review, protected-path check), merge, verify merged, cleanup. By default a person performs the merge. A project's own spec can add a machine-readable `yapa-lifecycle` block selecting which steps require a person; specs, releases and protected paths always require a person, and a project cannot delegate those. A project's spec can also add a `yapa-rules` block declaring machine-readable path, command and pull-request rules; YAPA validates it and shows the parsed rules with the active spec (see [Project rules](docs/tasks.md#project-rules-yapa-rules)).

Project-yapa's `YAPA-LIFECYCLE-1` requires local-main verification before any push. Its `yapa-lifecycle` block sets `pre_push_local_branch` to `main`, so `finish` refuses to push unless the repository-root checkout is clean, on `main`, and at the session branch HEAD. The pushed branch therefore contains exactly the commits built and verified from local main. The end-to-end workflow is in [Local-main verification](docs/local-development.md).

Project-yapa opts in to agent merge for code that passes every gate (`YAPA-LIFECYCLE-1` lists its protected paths). Use the action surface (`yapa_act` in DSH, `act` in MCP/Claude Code) with action `finish`: it runs the project checks, creates and requires the YAPA review task, commits and pushes the session worktree branch, opens a pull request, evaluates the gates (including the project's `yapa-rules` path, command and pull-request checks), merges when the project policy allows, and verifies the merge commit on the remote base branch. A merged result records the PR and merge commit on the task; a human-required, conflicted or failed merge leaves the task paused at its stage, tags it `needs-human`, and records the reason. A task with integration state cannot complete until it is merged. Direct `yapa_task_integrate`/`task_integrate` calls are legacy and refused by hosts with hooks.
When a human-merge gate leaves a task `needs-human` after finish opened its PR, a person can merge that PR outside YAPA and the agent then calls `finish` again. No extra input is needed: finish reads the stored PR, verifies its recorded head and merge commit on the remote base branch, records the merge, clears `needs-human`, and continues the same post-merge and completion path.

### Memory

Each memory has a salience score that rises when it's used and decays with time, and it weights recall ranking. Your ordinary notes that nobody has recalled or changed for 180 days and that have faded to low salience are archived, never deleted, and can be restored. Pin a memory to keep it as it is. Long content is split into overlapping chunks that are searched on their own. A write that comes close to an existing memory returns it as a possible conflict, and the agent supersedes it (the old one is archived, recoverable) or keeps both. When a collection grows large, YAPA suggests compacting groups of similar memories into rolling summaries. Embeddings run in-process with MiniLM (no API key). Details: [Memory](docs/memory.md).

### Tasks and what waits on people

- **Claims and workspaces:** setting a task to `in_progress` claims it; claiming a task also claims its direct blocking tasks (`depends_on`), so the chain it needs shows as this session's, but claiming a child never claims the umbrella that depends on it. A workspace is the permission and visibility unit for tasks: a session lists and claims only tasks in its own workspace by default, while a task belongs to the workspace whose work it is — new task creation, auto-capture and prompt-created flows route from paths/repos, project docs/spec, task or memory references and any project named in the request, not merely the session folder. Cross-project creation uses an explicit owning `collection`; readable owning tasks are merged into, unreadable ones get a new task noting likely overlap (or a handoff), and ambiguous or unknown owners are asked about instead of guessed. The standing rules and injected session context tell every new session this default. Before a claim, YAPA checks that the live session can write the required worktree/view files and repository git metadata; if not, it raises the host approval prompt (with a standing grant and workspace grant inheritance supported). See [Workspaces, routing and access](docs/tasks.md#workspaces-routing-and-access). A parent task (a program or flow parent) is never claimed: a session selects it as its scope, claims its children one at a time (several sessions may share one parent), and the parent completes on its own, with its children's evidence, when the last child closes. See [Parent tasks are scopes, not claims](docs/tasks.md#parent-tasks-are-scopes-not-claims). In a shared collection the claim is a lease in the remote PostgreSQL database's coordination tables, so a teammate's session is refused with who holds it and since when. In a local-only collection, or with sync off, this machine coordinates, so your own sessions don't collide. A claim lapses two hours after its session goes quiet.
- **Lifecycle stages and pause:** every task has one stage — `intake`, `ready`, `in_progress`, `verifying` or `closed`. Acceptance is explicit; gates and checks never accept work. Pausing or blocking is an attribute (`paused: true` with a reason) that keeps the stage and releases the claim; resuming with `paused: false` returns to that stage. Reopening a closed task returns it to `intake` or `ready`. See [Lifecycle stages and pause](docs/tasks.md#lifecycle-stages-and-pause).
- **Intake gate:** capture, supervisor work items, follow-ups and `task_create` start tasks in `intake`; acceptance is explicit (a person, or an agent acting on the task) and requires `value`, `acceptance` and `size_hint` with a conforming spec check. The ready queue offers unblocked intake with those fields and accepts it on claim. `non_goals` is recommended. Refusing an intake task closes it as cancelled with a reason.
- **Project spec admission:** a project-scoped collection gets a copy of the generic baseline on first use. New and changed tasks are checked against its active revision; entering ready also requires a conforming check with a complete definition of ready and no unresolved gate, and work the check cannot admit carries a named gate and next actor. An intake task stays in intake until accepted, even when its check conforms. A ready task whose check is missing, stale or does not admit it is checked when claimed; the claim proceeds only if the fresh check conforms. Spec changes are immutable revisions; human approval happens from the DSH task card, while agents may publish only in the lanes the active spec authorizes. Read the active spec with `project_spec` (MCP), `yapa_project_spec` (DSH) or `yapa spec show` (CLI). See [Project specifications and task admission](docs/tasks.md#project-specifications-and-task-admission).
- **Verification and definition of done:** finished work moves to `verifying`, which claims the task and counts as WIP. Record the acceptance check as `evidence`, then complete; verification is strict by default (a missing lane or evidence refuses completion), and `YAPA_TASK_VERIFICATION_STRICT=false` makes it a warning. The ready queue offers unclaimed verifying tasks an agent may perform; `queue: "verification"` narrows it to those tasks. Before completing a code change, do every required step the agent can do; only steps a person alone can take may remain, named for them. `reviewed_at`/`verified_commit` stay for backlog reconciliation.
- **Experiments and spikes:** set `task_type: experiment` with a `hypothesis` and `discard_criteria`; completing requires an `outcome` (`adopt`/`reject`/`learned`). They count as WIP capacity but are excluded from throughput, lead/cycle time and rework, and are not release commitments.
- **The ready queue:** `task_next` offers what to start next: unclaimed tasks an agent may move — accepted work, intake whose definition of ready is complete, lapsed in-progress reclaims, and verifying work an agent may perform — ranked by priority, due date and how much each unblocks. A person-blocked task is never offered; a ready or intake task that needs a spec check is offered and its claim attempt runs the check. Claiming intake accepts it first; claiming a verifying task keeps it verifying. `/yapa:work` runs the loop: take the next task, do it, record what it produced, complete it, repeat.
- **No silent duplicates:** creating a task returns an existing open task when its normalized title matches or the wording is near-identical, and surfaces close candidates (including reworded titles and task ids named in the request) without creating anything; pass `allow_duplicate` for genuinely separate work. A flow can adopt an existing open task from another flow instead of duplicating it. Closing (cancelled/duplicate/superseded) keeps history instead of deleting.
- **Request flows:** in DSH the system classifies each direct prompt as answer/change/workstream before the model step and routes a new flow to the workspace that owns the work — from paths/repos, project docs/spec, task or memory references and any explicitly named project, not merely the session cwd; ambiguous or unknown owners create nothing and ask. A change is one durable task; a workstream is a program parent with required documentation, tests and verification children, kept in a `clarify` phase until a structured brief (outcome, acceptance, scope, constraints, access, human-only actions) is complete. Clarification asks one missing question at a time with optional multiple-choice suggestions, a visible recommendation and the host's free-text answer field; skipped answers get safe defaults instead of dead-ending the flow. Workflow and goal-policy instructions (how to prioritize, pick, skip, claim or update tasks) are answers: a deterministic guard and the classifier context prevent them from creating tasks or replacing the active flow. Direct requests for text or instructions to hand off are also answers and are produced directly, not turned into workstreams. Choosing or working a parent claims it (the normal claim cascades to direct children) and arms a goal pointing at the parent; tasks discovered during the work can attach as required children, reopening completed final passes. DSH gates plan-phase mutations, goal completion and turn ending on flow obligations. See [Workstream flows](docs/tasks.md#workstream-flows).
- **Closing work records it:** `task_complete` takes `learned` (typed memories linked to the task) and `follow_ups` (new tasks). A choice only a person can make is recorded with `decision_needed` as a human-decision task the work depends on; the needed decision memory is its audit record. Work that ends without being done is closed in place with `task_close` — cancelled, duplicate (linked to the task that stays) or superseded — so it stays in history instead of being deleted.
- **The session supervises its own tasks (DSH and Claude Code hooks):** it matches the prompt to an existing open task or adopts/creates the session task, claims it when work starts, adopts an active flow parent as the session's scope (without claiming it) instead of creating a duplicate session umbrella in DSH, turns the turn's work items into intake tasks or closed ledger entries (completed work becomes ledger history, doubtful work stays open, unknown ownership is left alone), and releases unfinished claims at session end. See [Automatic task supervision](docs/tasks.md#automatic-task-supervision).
- **Task-backlog reconciliation:** `task_next` offers a bounded `cleanup:reconcile` batch for open tasks not reviewed recently; the `yapa-reconcile` skill verifies them against the actual code, tests and git history, closes only with evidence, and marks each reviewed. DSH ensures a weekly unattended audit schedule per project workspace. See [Task-backlog reconciliation](docs/tasks.md#task-backlog-reconciliation).
- **`waiting`** lists everything waiting on a person, and session start shows what waits on you.
- **Recurring tasks** (daily, weekly, monthly, quarterly, yearly, or every N of those) come back in their calendar slot when completed, start from the series' notes, and stay out of task lists until a few days before they are due.

Details: [Tasks, claims, and what waits on people](docs/tasks.md).

### Sync

Shared collections sync directly to a PostgreSQL+pgvector database you run (`sync_database_url`, `YAPA_SYNC_DATABASE_URL`). There is no YAPA sync server or sign-in: turn on `sync_enabled`, set the connection, and YAPA uses it as the single remote backend. Then:

- Writes push within seconds.
- In Claude Code, the hooks pull the active collection before each prompt, so a teammate's memory from a minute ago shows up on your next one.
- A background cycle runs every 5 minutes, one per machine.

Teammates' items are labeled `by <user>`. Everyone with the database connection can read and write the shared collections; there is no server-side access control, secret check, or deletion feed, so use `private-*`/`local-*` for anything that must stay on this machine.

The status line under the prompt shows the version, the remote and sync health, for example `yapa@v1.16.0 <-> acme ● synced 2m ago | project-api`. Under DeepSeek Harness the same health appears in the Session panel's YAPA section, which also lists the tasks this session has claimed, then the collection's unclaimed open tasks in two action lists: **Needs a person** and **Ready for agent** (collapsed). Each task row marks its lifecycle stage beside the task id.

Before connecting, read [Connecting to a remote](docs/connecting-to-a-remote.md): the first sync pushes every shared collection on this machine. How sync works: [Sync](docs/sync.md).

### Token cost

In one user's measured sessions, YAPA added about 4.5–5% to a session's token cost. That's mostly the recall hits and tool results that stay in context, plus a few cents an hour of Haiku for the capture after each turn. Finding relevant memories costs no tokens, since semantic search runs locally with MiniLM. It can save more than it costs when work keeps returning to the same projects and problems, because a recalled memory replaces re-discovering it, but the data can't show how much each reuse saved. The measurements and their limits: [Token cost](docs/cost.md).

### Privacy

- `private-*`, `local-*` and `global` collections never sync, not even to your other machines.
- A private collection's notes stay out of the extra hits other collections' recall adds, and session start in a shared collection only counts its open items. A search with no collection, or one that names the private collection, still finds them, and `global` shows up everywhere: keep secrets out of it.
- Nothing reaches a remote unless you turn sync on, and then only shared collections do.
- When one of your documents moves into a private collection, it's retracted from the remote; teammates' documents stay shared.

## The `yapa` CLI

The CLI ships with the plugin as `dist/yapa.mjs` (Claude Code keeps the plugin under `~/.claude/plugins/cache/yapa/yapa/<version>/`; in a clone it's `plugin/dist/yapa.mjs`). Run it with `node`, or alias it: `alias yapa='node <path>/dist/yapa.mjs'`. Inside a session you rarely need it, since the agent has the same operations as tools.

| Command | What it does |
|---|---|
| `yapa scope …` | Show or change the folder rules; `yapa scope --cwd DIR --text` prints the collection a folder uses (for scripts) |
| `yapa task list\|next\|audit\|claim\|release\|close\|show` | Tasks and claims for scripts, as JSON (exit 0 done, 3 refused, 4 not shared) |
| `yapa spec show [--collection C]` | Read the active project spec revision, its clauses and its full content |
| `yapa memory list\|put\|update\|sweep-findings\|untype` | Typed memories for scripts; `put --ref` publishes a record kept elsewhere; `untype` turns earlier copies into notes |
| `yapa waiting` | Decisions, questions and steps waiting on a person |
| `yapa coord …` | Bare leases and counters for resources that aren't tasks |
| `yapa capture status` | Whether the per-turn capture is working |
| `yapa statusline install\|uninstall\|show` | The status line |
| `yapa hooks install\|uninstall\|print` | The Claude Code hooks, for a `claude mcp add` install |

## Configuration

The settings most people touch:

| Plugin option (env var) | Default | Meaning |
|---|---|---|
| `sync_enabled`, `sync_database_url` | off | Team sync with a shared PostgreSQL database (see [Sync](#sync)) |
| `remote_name` | empty | Your remote's name on the status line |
| `response_capture` | on | Capture and record after each turn |
| `statusline` | on | Add YAPA's status line to Claude Code |
| `username` (`YAPA_USERNAME`) | OS login | Your name on task ids and synced documents |

Folder rules aren't options: they're in the scope file above. Everything else, including the DSH settings: [Configuration](docs/configuration.md).

## Upgrading and uninstalling

- **Upgrade:** `claude plugin marketplace update yapa && claude plugin update yapa@yapa`, then restart Claude Code. The status line says when a new release is out, and when a session still runs an older one. [CHANGELOG.md](CHANGELOG.md) lists what changed and any upgrade steps.
- **Uninstall:** first `node ~/.local/share/yapa/statusline.mjs --uninstall`, which removes YAPA's status line (and restores one it wrapped). Then `claude plugin uninstall yapa@yapa`; for a `claude mcp add` install, `node <clone>/plugin/dist/yapa.mjs hooks uninstall`, `claude mcp remove yapa`, then delete the clone. Your data stays in `~/.local/share/yapa` unless you delete it.

## Documentation

- [Collections and folder rules](docs/collections.md): folder rules, private collections, the recall fence, merging and redirects
- [Memory](docs/memory.md): salience, chunking, contradictions, journals, compaction, embeddings
- [Tasks, claims, and what waits on people](docs/tasks.md): claims, ready-queue and spec admission, project specs, recurring tasks, local coordination, typed memories
- [Local-main verification](docs/local-development.md): the project-yapa workflow that verifies changes from local main before pushing
- [Spec management](docs/spec-management-assessment.md): the current spec model, its evolution, [external practice](docs/spec-management-research.md) and [recommendations](docs/spec-management-recommendation.md). The owner adopted the recommendations on 2027-01-02 (decision task `vuldin-1685`).
- [Functionality use cases](docs/use-cases.md): the canonical catalogue of YAPA use cases and the tests covering each one
- [Sync](docs/sync.md): connecting, the status line, how a cycle works, deletes and purges, a direct database, testing
- [Connecting to a remote database](docs/connecting-to-a-remote.md)
- [Tools and hooks](docs/tools.md): every tool and hook
- [Configuration](docs/configuration.md): every option and variable
- [Token cost](docs/cost.md): what YAPA adds to a session's tokens, and what it can save
- [Impact measurement](docs/impact.md): the local ledger and `yapa impact` report of tokens, memories and tasks over time
- [Flow measurement](docs/flow.md): `yapa flow`, WIP, aging, throughput, lead/cycle time and rework from task events
- [Lean flow](docs/lean-flow.md): pull, intake, WIP limits, verification and flow metrics (design note)
- [Weekly flow-review checklist](docs/flow-review-checklist.md): the five metrics, the weekly review and one countermeasure
- DSH: [install](packages/dsh/install.md), [architecture](packages/dsh/architecture.md), [session flow](docs/dsh-session-flow.md), [future work](docs/future-work.md)

## Repository layout

- `packages/core` (`@yapa/core`): all the logic (memory, tasks, collections, folder rules, capture, sync, curation), backed by the embedded local store and in-process MiniLM embeddings.
- `packages/mcp` (`yapa-mcp`): the MCP server and the `yapa` CLI, which also runs the Claude Code hooks.
- `packages/dsh` (`@vuldin/yapa`): the DeepSeek Harness bundle.
- `plugin/`: the Claude Code plugin, a prebuilt bundle of `packages/mcp` (`plugin/dist`), its manifest, hooks and skills, built by `npm run build:all`.

Building, testing and releasing are governed by the project's YAPA `yapa-rules`
and release flow: see [Project rules](docs/tasks.md#project-rules-yapa-rules)
and [Release flows and public actions](docs/tasks.md#release-flows-and-public-actions).
