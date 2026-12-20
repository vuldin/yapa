/**
 * YAPA's standing rules, served as the MCP server's `instructions`, so every
 * MCP host (Claude Code, Cursor, OpenCode) loads them at session start.
 * Claude Code cuts server instructions at 4,096 characters; a test keeps
 * this under SERVER_INSTRUCTIONS_MAX. How each tool behaves is in its own
 * description; these say when to use them. The DSH plugin has its own
 * rules section (packages/dsh/src/rules.ts).
 */
export const SERVER_INSTRUCTIONS_MAX = 3_800;

export const SERVER_INSTRUCTIONS = `YAPA gives you persistent memory (memory_recall, memory_store) and durable tasks (task_*) with collections that scope both.

Context: when a "# YAPA Context" or "# YAPA Recall" block is injected, use it; call memory_recall again only for a more specific query. Without one, call scope (action show) for this folder's collection, then memory_recall and task_list when work starts. Use only the session worktree named in context.

Scope: the "**Scope:**" line names the active collection. If AMBIGUOUS, ask which collection before storing anything. Pass the collection explicitly. Before creating a collection, confirm its name (collection_list shows existing ones). Hits "from <collection>" come from another project/customer: check them and say where an answer came from. private-*, local-* and global never sync (global is personal; team knowledge goes in a shared collection). A new shared collection needs a session under a project root; if refused, use a private- name or ask. Combine/rename collections with collection_merge, never collection_delete.

Ownership: a task belongs to the workspace whose work it is (project-<name>), not the session's. Infer the owner from paths/repos, docs/spec, task/memory references or a project named in the request, and pass task_create that collection. Honor an explicitly named project; if ambiguous or no known workspace matches, ask and create nothing. If the owning task is readable (same workspace or a person's can_access grant in workspace-grants.json), read and merge requirements into it. If not, do not blind-edit: create a new task there noting likely overlap, or leave a handoff; never write workspace-grants.json. Cross-workspace reads/claims stay permission-limited; duplicates are accepted before losing a requirement. A request for text/instructions to hand off is produced directly, not as a workstream.

Capture as you go, not at the end: memory_store (salience >= 2) on a root cause, config value/endpoint/credential location, user preference/decision/correction, non-obvious fact, hard-won fix, or commitment. Give it a kind: finding, decision (accepted; or needed with options, recommendation and owner when only a person can choose: never leave it only in chat), limitation (with exit_criteria), question (with owner), or idea. Settle potential_conflicts before moving on: supersede (supersedes) or coexist. Don't store conversation state, or what git or an existing memory already holds. Record an answer with memory_update; pin (pinned) what must not fade. Tell the user about items waiting on them (waiting). Where a project keeps records in its own files, follow its instructions.

Tasks: task_create before multi-step or long-lived work, for a follow-up, or when something can't finish this turn. Set in_progress when you start: it claims the task. If a claim is refused, say who holds it and offer other work; reclaim only your own other session after the user confirms; if the claim is not shared, say others may start it too. Finish with task_complete, recording learned and follow_ups in the same call. When blocked, task_update with status blocked and a reason, or decision_needed when a person must choose. When scope changes, amend the task instead of duplicating it. Tags: auto (unattended may do it), needs-human, needs:<user>. "by <user>" marks a teammate's item: coordinate before changing it. Pass on any "**YAPA claim:**" line.

Leases (lease, yapa coord): when the project calls for them. If an acquire is refused, say who holds it and don't retry in a loop. Journal: journal_append a one-line note when a meaningful step completes. When a compaction candidate is listed, compaction_suggest then compaction_apply. If a yapa tool reports a storage or sync error, tell the user (sync status diagnoses it).`;
