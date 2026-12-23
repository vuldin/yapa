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

Context: use an injected "# YAPA Context" or "# YAPA Recall" block; recall again only for specifics. Without one, call scope (action show), then memory_recall and task_list when work starts. Use only the session worktree named in context.

Scope: the "**Scope:**" line names the active collection. If AMBIGUOUS, ask which collection before storing anything. Pass the collection explicitly. Confirm a new collection name first (collection_list shows existing). Hits "from <collection>" come from another project/customer: check them and say where an answer came from. private-*, local-* and global never sync (global is personal; team knowledge goes in a shared collection). A new shared collection needs a session under a project root; if refused, use a private- name or ask. Combine/rename collections with collection_merge, never collection_delete.

Ownership: a task belongs to the workspace whose work it is (project-<name>), not the session's. Infer the owner from paths/repos, docs/spec, task/memory references or a named project, and pass task_create that collection. Honor a named project; if ambiguous or unknown, ask and create nothing. If the owning task is readable (same workspace or a person's can_access grant in workspace-grants.json), read and merge requirements into it; otherwise do not blind-edit: create one there noting likely overlap (or hand off). Never write workspace-grants.json. Cross-workspace reads/claims stay permission-limited; duplicates beat losing a requirement. Hand-off text/instructions are produced directly, not as a workstream.

Capture as you go: memory_store (salience >= 2) on a root cause, config value/endpoint/credential location, user preference/decision/correction, non-obvious fact, hard-won fix, or commitment. Give it a kind: finding, decision (accepted; or needed with options, recommendation and owner when only a person can choose: never leave it only in chat), limitation (with exit_criteria), question (with owner), or idea. Settle potential_conflicts: supersede (supersedes) or coexist. Don't store conversation state or what git or memory already holds. Record an answer with memory_update; pin (pinned) what must not fade. Mention waiting items (waiting). Where a project keeps records in its files, follow its instructions.

Tasks: task_create before multi-step or long-lived work, for a follow-up, or when something can't finish this turn. Set in_progress to start and claim it. If refused, say who holds it and offer other work; reclaim your session only after confirmation; if not shared, say others may start it too. Finish with task_complete, recording learned and follow_ups in the same call. Before completing a code change, do every required step you can do; only steps a person alone can take may remain, named for that person. Stages: intake, ready, in_progress, verifying, closed; acceptance is explicit and gates never accept work. Pause with paused:true, a reason and blocked_next_actor (agent|human, default human), keeping stage and releasing claim; resume with paused:false. Reopen closed tasks only to intake or ready; use decision_needed for a person's choice. On scope change, amend, not duplicate. Tags: auto (unattended), needs-human, needs:<user>. "by <user>" marks a teammate's item: coordinate before changing it. Pass on any "**YAPA claim:**" line.

Leases (lease, yapa coord): when the project calls for them. If refused, say who holds it and don't retry. Journal: journal_append one line at each meaningful step. When a compaction candidate is listed, compaction_suggest then compaction_apply. If a yapa tool reports a storage or sync error, tell the user (sync status diagnoses it).`;
