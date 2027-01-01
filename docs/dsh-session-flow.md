# YAPA × DSH — Session Flow

How every default-visible `yapa_*` tool (36) and every automatic plugin hook
fits into a normal agent–human session inside the DeepSeek Harness. Source of
truth: `packages/dsh/src/{index,tools,tools-advanced,injector,lifecycle,
response-capture,compaction-capture,schedule-bridge,approval-gate}.ts`.

## The flow

```mermaid
flowchart LR
    subgraph START["① Session start (once per session)"]
        direction TB
        A1["Human sends first prompt"] --> A2["<b>agent/pre-step injector</b>:<br/>scope detection"]
        A2 --> A3["Injected <b># YAPA Context</b> block:<br/>• recalled memories<br/>• open tasks for the scope<br/>• compaction candidates"]
    end

    subgraph PROMPT["② Every subsequent prompt"]
        direction TB
        B1["Human prompt"] --> B2["<b>agent/pre-step injector</b>:<br/>auto recall on the new prompt<br/>(tasks not re-surfaced)"]
        B4["Auto-capture notice<br/>(if prior turn captured)"] -.-> B2
    end

    subgraph TURN["③ Agent's turn — tools the agent calls"]
        direction LR
        subgraph READ["Read / orient"]
            direction TB
            C1["yapa_memory_recall<br/><i>more specific query</i>"]
            C3["yapa_task_list /<br/>yapa_task_search"]
            C3b["yapa_task_audit<br/><i>read-only drift report</i>"]
            C2["yapa_memory_list"]
            C4["yapa_collection_list"]
            C5["yapa_status<br/><i>after any storage error</i>"]
        end
        subgraph WRITE["Capture / commit"]
            direction TB
            C6["yapa_memory_store<br/><i>conflicts → supersede<br/>or coexist</i>"]
            C8["yapa_task_create"]
            C9["yapa_task_update<br/><i>stage / paused+reason</i>"]
            C10["yapa_task_complete<br/><i>regenerates if recurring</i>"]
            C15["yapa_task_close<br/><i>cancelled / duplicate /<br/>superseded, keeps history</i>"]
            C12["yapa_task_add_dependency /<br/>yapa_task_remove_dependency"]
            C13["yapa_journal_append<br/><i>one line per milestone</i>"]
            C7["yapa_memory_forget ⛨"]
            C11["yapa_task_delete ⛨"]
            C14["yapa_collection_create /<br/>yapa_collection_merge /<br/>yapa_collection_delete ⛨"]
        end
        READ ~~~ WRITE
    end

    subgraph TURNEND["④ Turn end (automatic)"]
        direction TB
        D1["<b>turn/end</b> event"] --> D2["Response-capture extractor<br/>(aux LLM)"]
        D2 --> D3["Resolver: skip /<br/>add / supersede"]
        D3 --> D4["Auto-stored memories<br/><i>auto-capture, salience ≤ 2.0</i>"]
    end

    subgraph END["⑥ Session end (automatic)"]
        direction TB
        F1["<b>session/disposed</b>"] --> F2["Journal drafts → one<br/>memory tagged <i>journal</i><br/><i>or yapa_journal_consolidate early</i>"]
    end

    subgraph BRIDGES["⑤ Bridges (tools/result observers)"]
        direction TB
        E1["task create/update<br/>+ future due date"] --> E2["<b>schedule_create</b><br/>reminder"]
        E3["<b>compaction/summary</b><br/>(context window)"] --> E4["Summary stored as<br/>episodic memory"]
    end

    subgraph BG["⑦ Background timers"]
        direction TB
        G1["Hourly decay sweep<br/><i>manual: yapa_decay_sweep</i>"]
        G2["Daily contradiction janitor<br/><i>manual: yapa_janitor_now</i>"]
        G3["Sync loop when enabled<br/><i>manual: yapa_sync</i>"]
        G4["Daily findings sweep<br/><i>manual: yapa_memory_sweep_findings</i>"]
        G5["Daily auto-compaction<br/><i>manual: compaction_suggest/apply</i>"]
    end

    subgraph MAINT["⑧ Occasional maintenance"]
        direction TB
        H1["Candidate flagged in ① (manual fallback)"] --> H2["yapa_compaction_suggest"] --> H3["yapa_compaction_apply<br/><i>summary + members archived</i>"]
    end

    START ==> TURN
    PROMPT ==> TURN
    TURN ==> TURNEND
    TURNEND ==> END
    TURN -.-> BRIDGES
    TURN -.-> MAINT
    D4 -.->|"notice on next prompt"| B4
    END ~~~ BG

    classDef gated fill:#fee,stroke:#c00
    class C7,C11,C14 gated
```

⛨ = approval-gated (`tools/pre-execute` → `ask`) when the session policy is
`ask`; headless without an answerer fails closed.

## Tool-by-tool placement

| # | Tool | Phase | Who calls it | Trigger |
|---|------|-------|--------------|---------|
| 1 | `yapa_status` | ③ | agent | Any `yapa_*` tool fails with a storage error |
| 2 | `yapa_memory_store` | ③ | agent | Root cause found, decision/preference stated, config learned, non-obvious fact discovered (salience ≥ 2.0) |
| 3 | `yapa_memory_recall` | ③ | agent | Only for a *different/more specific* query — the prompt's recall is already auto-injected in ①/② |
| 4 | `yapa_memory_forget` ⛨ | ③ | agent | Memory should never have existed (prefer `supersedes` for corrections) |
| 5 | `yapa_memory_list` | ③ | agent | Browse with metadata filters instead of semantic search |
| 6 | `yapa_compaction_suggest` | ⑧ | agent (optional) | Manual review of a flagged group; the daily job compacts automatically |
| 7 | `yapa_compaction_apply` | ⑧ | agent (optional) | After drafting a rolling summary for each suggested group |
| 8 | `yapa_journal_append` | ③ | agent | A meaningful step completes (decision, finding, task closed) |
| 9 | `yapa_journal_consolidate` | ⑥ | agent (optional) | Natural close before session end; otherwise runs automatically on `session/disposed` |
| 10 | `yapa_task_create` | ③ | agent | Before starting multi-step/long-lived work; follow-up identified; can't finish this turn |
| 11 | `yapa_task_list` | ③ | agent | Suspected drift; `id` param fetches full detail (notes, dependencies, definition-of-ready fields) |
| 12 | `yapa_task_update` | ③ | agent | Status change, `blocked` + reason, scope amendment, due-date change |
| 13 | `yapa_task_complete` | ③ | agent | Work done; recurring tasks regenerate automatically |
| 14 | `yapa_task_close` | ③ | agent | Redundant or abandoned work: `cancelled` (reason), `duplicate` (`duplicate_of`) or `superseded` (`superseded_by`); keeps history and releases the claim |
| 15 | `yapa_task_delete` ⛨ | ③ | agent | Permanent removal |
| 16 | `yapa_task_search` | ③ | agent | Semantic lookup across tasks |
| 17 | `yapa_task_add_dependency` | ③ | agent | depends-on / blocks relationship |
| 18 | `yapa_task_remove_dependency` | ③ | agent | Drop a depends-on / blocks relationship (both sides) |
| 19 | `yapa_collection_list` | ③ | agent | Before creating a collection; scope sanity check |
| 20 | `yapa_collection_create` | ③ | agent | New scope needed — after confirming the name with the user |
| 21 | `yapa_collection_merge` | ③ | agent | Combine or rename collections: moves every doc, then removes the empty source (never use delete for this) |
| 22 | `yapa_collection_delete` ⛨ | ③ | agent | Deletes collection + all contents for every teammate — confirm with user first; a non-empty shared one needs `confirm: "<name>"` |
| 23 | `yapa_decay_sweep` | ⑦ | agent (rare) | Manual salience decay; normally the hourly timer handles it |
| 24 | `yapa_janitor_now` | ⑦ | agent/user | Manual contradiction sweep; daily timer runs it otherwise |
| 25 | `yapa_sync` | ⑦ | agent/user | `status` / `now` / `collections` / `subscribe` / `unsubscribe` against the remote pgvector DB |
| 26 | `yapa_capture_status` | ⑦ | agent/user | Capture looks wrong, or the injected context warns it is failing; also lists summaries not harvested yet (Claude Code: `yapa capture status`) |
| 27 | `yapa_memory_expire` | ⑦ | agent/user | Preview or apply age-based archiving of old, low-salience notes (Claude Code: `yapa memory expire`) |
| 28 | `yapa_memory_harvest_summaries` | ⑧ | agent/user | Review/apply the session-summary harvest; `save` → review → `from` maps the CLI's `--save`/`--apply --from` flow (Claude Code: `yapa memory harvest-summaries`) |
| 29 | `yapa_janitor_status` | ⑦ | agent/user | Last janitor run, next due, and the enabled/interval/max-pairs settings (Claude Code: `yapa janitor status`) |
| 30 | `yapa_memory_sweep_findings` | ⑦ | agent/user | The `cleanup:findings` step: judge open findings for progress-note/superseded verdicts; `save` → review → `from` (Claude Code: `yapa memory sweep-findings`) |
| 31 | `yapa_task_audit` | ③ | agent | Read-only task-accuracy report for the weekly flow review and scheduled reconciliation; lists drift counts and task ids |
| 32 | `yapa_task_integrate` | ③ | agent | Legacy direct lifecycle call; hosts with hooks refuse it in favor of `yapa_act` `finish`. The finish action creates a review task, runs checks, commits/pushes the worktree after the active project's pre-push local-branch gate passes, opens the PR, evaluates gates, merges when allowed, and records merged evidence or blocks with `needs-human`. Calling finish again after a person merges the stored PR verifies and records that merge and continues the same path |

## Automatic hooks that never appear as tool calls

| Hook (DSH event) | What it does | Surfacing |
|---|---|---|
| `agent/pre-step` (flow-router) | Runs before the injector/model step: clears a completed active flow, classifies the direct human prompt as answer/change/workstream, routes a new flow to the workspace that owns the work — from paths/repos, project docs/spec, task or memory references, or an explicitly named project — rather than the session cwd, creates or reuses the durable task/flow (`change` one task, `workstream` parent + required children) in that workspace, restores the session's active flow across workspaces, claims the flow parent, arms/keeps the pointer goal; while a workstream is in `clarify` it asks one missing brief question at a time (multiple-choice suggestions with a recommendation plus the host's free-text answer field), extracts brief answers from the user's message, consumes timed-mode `user-question-reply` answers, and once per clarify flow recovers an already-given question-card answer from session history (ignoring cards that predate the flow). Direct text/instructions requests to hand off are answers, not workstreams. Classification failure fails open; an ambiguous or unknown-owner workspace creates nothing and leaves a notice for the user. | `## Active flow` in the `# YAPA Context` injection; tasks appear in the task tools/panel |
| `tools/result` (flow-router) | On a successful `ask_user_question` result for the active session, maps selected labels and custom text to the missing brief fields of the active `clarify` workstream (immediate, without a second direct message) and activates the flow once the brief is complete. Only questions matching a missing brief field (field-name id or canonical question text) are applied; malformed/failed/unrelated results and results without a matching active clarify flow are ignored. | `## Active flow` advances/arms its goal; no extra flow is created |
| `agent/pre-step` (session-worktree) | Creates or reuses this session's git worktree and enters it before the first step; in a multi-repository workspace it creates/reuses a per-session view containing one worktree per repository; declares the session's worktree/view directories and repository git metadata writable through the host sandbox policy, and applies writable roots inherited from the workspace grants file; no-op outside git except those inherited grants; failures are logged and shown in the injected context | `## Session worktree` in `# YAPA Context`; workspace root moved by the host worktree or working-directory service |
| `agent/pre-step` (injector) | Scope detection, the task-ownership default on the session's first task context (a task belongs to the workspace whose work it is, not the session workspace; file cross-project work in its owning `collection`, ask when ambiguous, keep reads/claims permissioned), auto-recall per human prompt (a hit already shown in the session is named with a short preview instead of repeated), open tasks once per scope per session, the active task's remaining required completion steps, capture notices, compaction candidates | `# YAPA Context` plugin message spliced after the prompt |
| `tools/pre-execute` (flow-enforcement) | While a workstream flow is in `plan`, denies file-mutating tools and shell/command tools; read-only and YAPA task tools stay available | Tool call refused with the plan/attach next action |
| `tools/pre-execute` (flow-goal-gate) | Denies `update_goal` action `complete` while the goal objective names a flow parent/child or an ordinary task that is still open or has pending required completion steps | Tool call refused; goal stays active |
| `tools/pre-execute` (workspace-access) | Before a claim (`yapa_task_update` to `in_progress`/`verifying`, `yapa_task_next` with `claim: true`), resolves the required worktree/view and repository git metadata paths and queries the host sandbox capability; if missing, calls `ctx.approval.request` with the paths, policy mode, options and git-hook warning, registers the roots for the live session on `allowed-once`, records the decision in `workspace-access-decisions.json`, and adds a live-session workspace visibility grant; rejection/cancellation denies the claim. Standing grants and writable roots in `workspace-grants.json` are inherited by new sessions. | Host approval prompt; `allowed-once` claim proceeds, otherwise the tool is denied with the reason |
| `agent/turn-stopping` (flow-enforcement) | Steers an otherwise finished turn back to a ready or still-open workstream flow obligation, and to the remaining required completion steps of an active change-flow task or the session's primary claimed task; a closed task/parent stops steering and a person-gated task is never steered; when every task remaining for the active goal is human-gated, blocks that goal so automatic continuation stops; bounded to two steers per session turn | Model-facing YAPA flow/task steering message naming the missing step and next action, or a blocked goal until a person resolves the gate |
| `session/event` → `user/message` + `assistant/message` + `turn/end` (response-capture) | Buffers the turn, aux-LLM extractor, resolver decides skip/add/supersede. Captured follow-up tasks are routed per task to the workspace owning their work (paths/repos, project docs/spec, task or memory references, explicit project name); ambiguous/unknown owners create nothing and leave a notice plus a capture-backlog note; a task routed to another workspace records its source session workspace and, when unreadable, the likely overlap. | Auto-stored memories and tasks; one-line notice on the next injection |
| `session/event` → `compaction/summary` (compaction-capture) | Stores the harness's context-compaction summary as an episodic memory (local only) and harvests its durable facts into memories that sync | Recalled by future sessions |
| `session/event` → `compaction/summary` or `compaction/prune` (injector) | Forgets which recall hits this session was shown, so they appear in full again | Next injection |
| `tools/result` on task create/update (schedule-bridge) | Future due date → `schedule_create` reminder | `schedule_list` shows the bridged wake-up |
| `tools/pre-execute` (approval-gate) | `ask` verdict for gated tools under ask-policy | GUI approval prompt / fail-closed headless |
| `session/disposed` (lifecycle) | Consolidates the session's journal drafts into one `journal` memory | Recalled by future sessions |
| `session/disposed` (session-worktree) | Removes the session's worktree (or all worktrees in its multi-repository view) and its record when clean; retains a dirty, locked or detached checkout and reports why; disposes writable-root grants registered for the session | stderr log; retained checkout remains for the user |
| effect-scoped native interval hourly (lifecycle) | Salience decay sweep when due | — |
| effect-scoped native interval daily (lifecycle) | Contradiction janitor (bounded, conservative); `yapa_janitor_status` reports it | — |
| effect-scoped native interval daily (lifecycle) | Findings sweep (progress notes/superseded only) and automatic compaction; `yapa_capture_status` reports both | — |
| core `startSync` interval (lifecycle) | Push/pull against remote PostgreSQL+pgvector when enabled | — |
| `systemPrompt.section` order 190 (rules) | Standing behavioral rules (replaces the CLAUDE.md install block), including the task-ownership default across projects: owning workspace collection, routing from references/project names, explicit `collection` for cross-project work, readable-task merge vs unreadable-task new task/handoff, permissioned cross-workspace reads/claims, accepted duplicate risk without losing requirements, and direct text/instructions requests not becoming workstreams | Always in system prompt |

## DSH ↔ Claude Code parity

The maintenance tools above mirror the Claude Code CLI, and `yapa_sync` adds
the `repush` action so `yapa sync repush` has a tool equivalent. The full
matrix, and the DSH issues found while closing it, are in
[dsh-parity.md](dsh-parity.md).
