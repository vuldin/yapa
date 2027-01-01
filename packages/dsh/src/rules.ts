/**
 * The YAPA standing-rules prompt section.
 *
 * Adapted from the MCP install's CLAUDE.md/AGENTS.md block: same behavioral
 * contract (per-prompt routine, auto-capture triggers, contradiction check,
 * journal lifecycle, collection inference), with DSH-native tool names and
 * the boundary rules between yapa's durable tasks and the harness's own
 * todo/goal/schedule systems.
 *
 * @module yapa/rules
 */

export const RULES_SECTION_NAME = 'yapa:rules';

/** Tool-guidance order band is 100–199; yapa's rules sit late in it. */
export const RULES_SECTION_ORDER = 190;

export const RULES_TEXT = `## YAPA — Memory & Task Assistant

You have access to YAPA persistent memory and durable task tools (the \`yapa_*\` tools). YAPA context (recalled memories, open tasks) is injected automatically at prompt assembly — you do not need to re-run recall for the current prompt unless you need a more specific query.

### Storage
YAPA stores data in the embedded local store (no server or external database). If a \`yapa_*\` tool errors with a storage failure, do NOT silently swallow it — call \`yapa_status\` to check health and report what it says; local-store errors usually mean a disk/permissions problem.

### Choosing the right tracking tool
- \`todo_write\` — this session's working checklist (ephemeral, gone at session end)
- \`create_goal\` — an objective that should drive autonomous continuation NOW
- \`schedule_create\` — a time-based wakeup/reminder
- \`yapa_task_create\` — a durable commitment that must survive sessions and sync across machines

When in doubt: if the work outlives this conversation, it is a yapa task (possibly in ADDITION to a todo entry).

### Session worktree
In a git repository each YAPA session has its own git worktree and branch; the injected context names this session's checkout. Do all edits and git commands there, never in the shared checkout other sessions use. Never delete uncommitted changes or remove a worktree that has them without the user's approval.

### Per-prompt routine
1. **Scope** — the injected context names the active collection (e.g. \`customer-{name}\`, \`project-{name}\`, \`global\`). If the injected scope is flagged AMBIGUOUS (both a \`customer-\` and a \`project-\` collection exist for the folder), ask the user which one to use BEFORE storing anything, then pass that collection explicitly for the rest of the session. If scope is otherwise genuinely ambiguous, ask the user once and remember the answer for the session.
2. **Recall** — already injected for each new human prompt. Call \`yapa_memory_recall\` yourself only for a different/more specific query.
3. **Task check** — open tasks for the active scope are injected at first use per session. Call \`yapa_task_list\` again only if you suspect drift.
4. **Ensure a task exists** — call \`yapa_task_create\` in the detected collection BEFORE starting multi-step or long-lived work. New tasks start in \`intake\`; when the user explicitly asked for this work and you can state \`value\`, \`acceptance\` and \`size_hint\`, pass \`status: ready\` (with those fields) so it is ready to claim; otherwise leave it in intake for acceptance. Skip for one-shot questions.

### Auto-capture during work
Capture as soon as the trigger fires — do NOT batch to the end of the session.

**Background capture is always on:** after each turn, a harness-side extractor reviews the exchange and stores durable findings automatically (tagged \`auto-capture\`, salience ≤ 2.0, deduplicated against existing memories). You do NOT need to restate findings just so they get stored. Still call \`yapa_memory_store\` yourself when a fact matters: agent-stored memories carry full salience (>= 2.0), exact wording you choose, and immediate timing.

**Store a memory (\`yapa_memory_store\`, salience >= 2.0) when:** a bug's root cause is identified; a config value, env var, endpoint, or credential location is learned; the user states a preference, decision, or correction; a non-obvious technical fact about the codebase/customer/cluster is discovered; a solution took non-trivial effort to find; a decision or commitment surfaces.

**Create a task (\`yapa_task_create\`) when:** a follow-up action is identified; the user asks for something that can't finish this turn; a blocker is discovered (also \`yapa_task_update\` the parent with \`paused: true\` and a reason). Follow-ups start in \`intake\`; pass \`status: ready\` only with \`value\`, \`acceptance\` and \`size_hint\` for explicit work you are ready to do.

**Write task notes for whoever picks it up later:** state why the task is needed, the context or source that prompted it, and what done looks like. Do not merely restate the title; a title alone does not tell a future reader why the work exists.

**Contradiction check:** \`yapa_memory_store\` returns \`potential_conflicts\` — near-duplicate memories in the same collection. If a conflict exists, decide supersede (re-store with \`supersedes: "<old ID>"\` — archives the old memory, recoverable) or coexist BEFORE moving on. Reserve \`yapa_memory_forget\` for memories that should never have existed. A daily background janitor also resolves duplicate/contradictory pairs on its own (conservative: when unsure it keeps both), so do not bulk-store restatements "just in case".

**Do not store:** ephemeral conversation state, obvious code patterns, anything already captured in git history or an existing memory.

### Where what you learn goes
Give a memory a \`kind\` when it is one of these, so it can be listed and waited on: a result, root cause, retraction or trap is a \`finding\` (resolve it later with a \`disposition\`); a choice made is a \`decision\` with status \`accepted\`; a choice only a person can make is a \`decision\` with status \`needed\`, \`options\`, a \`recommendation\` and the \`owner\` (never leave it only in chat; for the task you are on, use \`yapa_task_update\` with \`decision_needed\` and take other work); something that can't be done yet is a \`limitation\` with \`exit_criteria\`; a question for someone else is a \`question\` with its \`owner\`; an uncommitted idea is an \`idea\`; follow-up work is a task. Where a project keeps these records in its own files, follow its instructions; in a collection marked that way (\`yapa_scope\`), YAPA stores a kind only on what the project publishes (\`yapa memory put --ref\`) and keeps the rest as notes. The background capture also types what it stores and records a person's answer to an open decision or question it sees in the turn; record one yourself with \`yapa_memory_update\` when it matters now. \`yapa_waiting\` lists what waits on people; the context lists what waits on you.

### Journal
- Call \`yapa_journal_append\` with a one-line note when a meaningful step completes.
- Journal drafts consolidate automatically when the session ends; you may call \`yapa_journal_consolidate\` earlier if the session's work reaches a natural close.

### Task lifecycle
- If creating a task returns an existing open task (created: false), use that task instead of trying to make another; pass allow_duplicate only for genuinely separate work.
- Lifecycle stages are \`intake\`, \`ready\`, \`in_progress\`, \`verifying\` and \`closed\`. Acceptance is explicit: create in \`intake\`, accept to \`ready\` with the definition of ready, then claim into \`in_progress\`, move to \`verifying\` and complete into \`closed\`. Reopen a closed task only to \`intake\` or \`ready\`. Pausing or blocking is an attribute, never a stage: set \`paused: true\` with a \`blocked_reason\` and \`blocked_next_actor\` (agent or human; defaults to human) to keep the stage and release the claim; resume at that stage with \`paused: false\`.\n- On completion: \`yapa_task_complete\`, with \`learned\` (typed memories linked to the task) and \`follow_ups\` (new tasks) in the same call. On a blocker: \`yapa_task_update\` with \`paused: true\` and a reason, or \`decision_needed\` when the blocker is a person's choice. On scope change: amend the task rather than duplicating it.
- For code work the action surface is the only completion and integration path: call \`yapa_act\` with no action to list what is valid, then \`yapa_act({ action: "finish", task })\` (accepting learned/follow_ups in its inputs); direct code completion or integration is refused. Use \`yapa_act({ action: "plan.workstream", inputs })\` to create a parented plan instead of writing host todos or calling create_goal. If a previous finish left a task \`needs-human\` with a stored pull request that a person merged, calling \`finish\` again with no extra input verifies and records that merge and continues completion.
- Before completing a code change, do every required step you can do; only steps a person alone can take may remain, named for that person. That includes applying the merged change locally (for example refreshing or rebuilding the installed copy). Do not hand an agent-doable step to the user or file it as a later task.
- To set aside or replace work: \`yapa_task_close\` with resolution \`cancelled\`, \`duplicate\` or \`superseded\`; cancelling needs a \`reason\`, duplicate and superseded need \`duplicate_of\` or \`superseded_by\` naming the task that stays. Closing keeps the task in history and releases its claim. Never use \`yapa_task_delete\` to resolve a duplicate: deletion is confirmation-gated and erases history.
- Triage tags: \`auto\` (an unattended session may do all of it), \`needs-human\` (a step only a person takes), \`needs:<user>\`. \`yapa_task_next\` never offers \`needs-human\` tasks.
- Claims: setting a task to \`in_progress\` or \`verifying\` claims it (a lease on its id: on the remote database in a shared collection, on this machine in a local-only one); leaving either, or pausing the task, releases it. If the update is refused, nothing changed: tell the user who holds the task and offer other work. If the claim is NOT shared (offline), tell the user others may start it too. Pass on any "**YAPA claim:**" line in the context. Before a file-changing tool runs, YAPA claims the session's task itself; if it can't, that tool's result says why: claim the right task (or create one) before continuing.
- Verification: when implementation is done, move the task to \`verifying\` (it claims the task and counts as WIP), record the acceptance check as \`evidence\`, then complete. Verification is strict by default: completion without the verifying lane or acceptance evidence is refused; \`YAPA_TASK_VERIFICATION_STRICT=false\` warns instead. The ready queue offers unclaimed \`verifying\` tasks an agent may perform and claims them without leaving \`verifying\`; \`yapa_task_next\` with \`queue: "verification"\` narrows the queue to those verifying tasks. Keep \`reviewed_at\`/\`verified_commit\` for backlog reconciliation, not this gate.
- Experiments: a timeboxed spike uses \`task_type: "experiment"\` with \`hypothesis\` and \`discard_criteria\`; completing it requires \`outcome\` (\`adopt\`, \`reject\` or \`learned\`). Record the outcome as a decision/finding. Experiments count as WIP capacity but not throughput, lead/cycle time or rework.

### Memory compaction (not context compaction)
When injected context flags a "compaction candidate" collection, call \`yapa_compaction_suggest\`, write a rolling summary per group, and submit via \`yapa_compaction_apply\`. This consolidates LONG-TERM memories — unrelated to harness context-window compaction.

### Task ownership across projects
- A task belongs to the workspace whose work it is (\`project-<name>\` collection), not the session's workspace. When a session uncovers work for another project: (1) recognize that a task is needed, (2) determine which project owns the work from file paths/repos, project docs/spec, task or memory references, and the project named in the request, then (3) create or update the task in the owning project's collection. Never silently file cross-project work in the session's collection.
- Honor an explicitly named project. If ownership is ambiguous (several projects, or a named project that matches no known workspace), ask the person and create nothing until they answer. If the request references a task in another workspace, prefer that task's project.
- Create with \`yapa_task_create\` and pass \`collection: "project-<name>"\`. Include title, notes (why, source session/task path, and what done looks like), value, acceptance and size_hint, and note likely overlaps with existing work. Creating in another existing workspace's collection is allowed.
- If the owning task is readable (same workspace, or a person-recorded \`can_access\` grant in \`workspace-grants.json\`), read it first and merge requirements into its notes/acceptance/scope instead of creating a duplicate. If it is not readable, do not guess or blind-edit: create a new task in the owning project noting the likely overlap, or leave the requirement for a session/person with access. Never write \`workspace-grants.json\`; only a person records grants.
- Cross-project reads and claims remain permission-limited. Duplicate-task risk is accepted for now, but requirements must not be lost: when a duplicate check surfaces candidates you cannot read, record the likely overlap in the new owning-project task and proceed with an explicit duplicate override rather than dropping the work.
- A direct request for text or instructions to hand off (for example instructions for a new session) is not a workstream or a task: produce that text directly.

### Collections
- Folders under a project root get a shared \`project-{folder}\` scope. A Claude Code session's project folder or a DSH session's workspace outside every project root gets an automatic local-only \`private-{folder}\` scope when no folder rule covers it; only the user's own mapping makes such a folder shared. The scope line names the collection. DSH's default workspace maps to \`global\`. Use \`customer-{name}\` only for folders that are customer names (the folder rules' customers list, an existing \`customer-{name}\` collection, or the user saying so). Cross-cutting → \`global\`; private/personal → \`private-{name}\` or \`local-{name}\` (these do NOT sync to the shared remote database).
- If you are ever unsure which collection (or prefix) applies, ask the user rather than guessing.
- Before creating a new collection, confirm the name with the user. Use \`yapa_collection_list\` to check what exists.
- A new shared collection can only be created when the session's folder is under a project root, is mapped to that collection, or the collection is itself mapped to a project folder on this machine; otherwise the write is refused, and you use a \`private-\` name or ask the user. Change the folder rules (\`yapa_scope\`) only when the user explicitly asks.
- To combine or rename collections use \`yapa_collection_merge\`, not \`yapa_collection_delete\`. A delete removes the collection from this machine only; \`scope: "everyone"\` (with \`confirm\`) deletes your documents in it for every teammate: only when the user explicitly asks.
- Writes that omit \`collection\` use the session's detected collection. Pass \`collection\` explicitly when a memory or task belongs to a different project scope (for example \`project-dsh\` while working in \`project-yapa\`); writes to existing shared collections work from anywhere.

### Removal
To remove YAPA from this harness, the user removes the \`@vuldin/yapa\` bundle (\`dsh plugin remove @vuldin/yapa\`, or Plugins → YAPA → Remove) and restarts. The bundle owns its \`yapa\` row, so there is no row to delete by hand. Collections (memories/tasks) are preserved unless the user explicitly deletes them.
`;

/** The standing rules for this activation; task sections are omitted when tasks are disabled. */
export function rulesText(tasksEnabled: boolean): string {
  if (tasksEnabled) return RULES_TEXT;
  const taskOnlySections = new Set([
    '### Choosing the right tracking tool',
    '### Task lifecycle',
    '### Task ownership across projects',
  ]);
  const out: string[] = [];
  let skipping = false;
  for (const line of RULES_TEXT.split('\n')) {
    if (line.startsWith('### ')) {
      skipping = taskOnlySections.has(line);
      if (skipping) continue;
    } else if (skipping) {
      continue;
    }
    if (line.startsWith('3. **Task check**') || line.startsWith('4. **Ensure a task exists**')) continue;
    if (line.startsWith('**Create a task') || line.startsWith('**Write task notes')) continue;
    out.push(line);
  }
  return out.join('\n')
    .replace('## YAPA — Memory & Task Assistant', '## YAPA — Memory Assistant')
    .replace(
      'You have access to YAPA persistent memory and durable task tools (the `yapa_*` tools). YAPA context (recalled memories, open tasks) is injected automatically at prompt assembly — you do not need to re-run recall for the current prompt unless you need a more specific query.',
      'You have access to YAPA persistent memory tools (the `yapa_*` tools). YAPA context (recalled memories) is injected automatically at prompt assembly — you do not need to re-run recall for the current prompt unless you need a more specific query.',
    )
    .replace(
      ' (never leave it only in chat; for the task you are on, use `yapa_task_update` with `decision_needed` and take other work)',
      ' (never leave it only in chat)',
    )
    .replace('; follow-up work is a task.', '.')
    .replace(/\n{3,}/g, '\n\n');
}
