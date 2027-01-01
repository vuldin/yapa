import { existsSync, readFileSync, appendFileSync, writeFileSync, mkdirSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';

const INSTRUCTIONS_BLOCK = `
## YAPA — Memory & Task Assistant

You have access to YAPA memory and task tools via MCP. Follow these rules:

### Storage
YAPA stores memories and tasks in an embedded local store on this machine; no database server is required. Do NOT silently swallow storage errors from YAPA tools — if a tool reports a storage error, tell the user and check the local store/disk before continuing.

### Session worktree
In a git repository each session works in its own git worktree and branch. If the YAPA context names a session worktree, do all edits and git commands there; without one, create a worktree and branch for this session before changing files. Never delete uncommitted changes or remove a worktree that has them without the user's approval, and clean up clean worktrees when the session ends.

### Per-Prompt Routine (run on EVERY user message)
Run these steps in order, in parallel where possible, before drafting your response:

1. **Detect scope** — infer the project/customer from the prompt + cwd. Pick the
   collection (\`customer-{name}\`, \`project-{name}\`, or \`global\`). Folder scopes
   default to \`project-{name}\` — most folders are projects; use \`customer-{name}\`
   only for folders known to be customer names. If the injected scope is flagged
   AMBIGUOUS (both collections exist), or you are otherwise genuinely unsure,
   ask the user once and remember the answer for the session.
2. **Recall** — call \`memory_recall\` against the detected collection with a
   semantic query derived from the prompt.
3. **Task check** — call \`task_list\` filtered to the detected collection at
   session start AND whenever the detected scope changes. Skip on subsequent
   prompts within the same scope (rely on in-conversation state instead).
4. **Ensure a task exists for the active work** — call \`task_create\` in the
   collection that owns the work (normally the detected collection; see Task
   Ownership Across Projects) BEFORE starting work when the prompt implies multi-step
   work, work that will take time, or work that will outlive the current turn
   (investigations, code changes, bug fixes, meeting prep, ongoing initiatives).
   New tasks start in \`intake\`; when the user explicitly asked for this work
   and you can state \`value\`, \`acceptance\` and \`size_hint\`, create it with
   \`status: ready\` (and those fields) so it is ready; otherwise leave it in
   intake for acceptance. Skip for one-shot questions, lookups, or
   single-turn answers.

### Task Ownership Across Projects
- A task belongs to the workspace whose work it is (\`project-<name>\`
  collection), not the session's workspace. When a session uncovers work for
  another project: (1) recognize that a task is needed, (2) determine which
  project owns it from file paths/repos, project docs/spec, task or memory
  references, and any project named in the request, then (3) create or update
  the task in that owning project's collection using an explicit \`collection\`.
  Do not silently file cross-project work in the session's collection.
- Honor an explicitly named project. If ownership is ambiguous, or a named
  project matches no known workspace, ask the person and create nothing until
  they answer. If the request references a task in another workspace, prefer
  that task's project.
- Include \`title\`, \`notes\` (why, source session/task or path, and what done
  looks like), \`value\`, \`acceptance\` and \`size_hint\`, and note likely
  overlaps with existing work. Creating in another existing workspace's
  collection is allowed.
- If the owning task is readable (same workspace, or a person-recorded
  \`can_access\` grant in \`workspace-grants.json\` beside the local store), read
  it first and merge requirements into its notes/acceptance/scope instead of
  creating a duplicate. If it is not readable, do not guess or blind-edit:
  create a new task in the owning project noting the likely overlap, or leave
  the requirement for a session/person with access. Never write
  \`workspace-grants.json\`; only a person records grants.
- Cross-workspace reads/claims stay permission-limited. Duplicate-task risk is
  accepted for now, but requirements must not be lost: when a duplicate check
  surfaces candidates you cannot read, record the likely overlap in the new
  owning-project task and proceed with an explicit duplicate override.
- A direct request for text or instructions to hand off (for example
  instructions for a new session) is answered directly with that text; it is
  not a workstream and not a multi-child task tree.

### Auto-Capture During Work
Capture as soon as the trigger fires — do NOT batch to the end of the session.

**Triggers that create a memory (salience >= 2.0):**
- A bug's root cause is identified
- A configuration value, env var, endpoint, or credential location is learned
- The user states a preference, decision, or correction
- A non-obvious technical fact about the codebase/customer/cluster is discovered
- A solution that took non-trivial effort to find (likely to recur)
- A meeting or Slack thread surfaces a decision or commitment

**Triggers that create a task (in addition to any memory):**
- A follow-up action is identified ("we should also...", "TODO", "next time...")
- The user asks for something that can't be finished this turn
- A blocker is discovered (also: \`task_update\` the parent task with \`paused: true\` and a reason)
- An action item shows up in a customer meeting or Slack thread

Follow-ups start in \`intake\`; pass \`status: ready\` only with \`value\`,
\`acceptance\` and \`size_hint\` for explicit work you are ready to do.

**Contradiction check:** \`memory_store\` returns a \`potential_conflicts\` field
listing near-duplicate memories in the same collection. Read it — if a conflict
exists, decide supersede (re-store with \`supersedes: "<old ID>"\` — archives the
old memory, recoverable via include_archived) or coexist (proceed as-is) BEFORE
moving on. Reserve \`memory_forget\` for memories that should never have existed.

**Do not store:** ephemeral conversation state, obvious code patterns, anything
already captured in git history or in an existing memory.

### End-of-Session Journal
- During the session, call \`journal_append\` with a one-line note whenever a
  meaningful step completes (decision made, finding confirmed, task closed).
- Drafts are consolidated into a single memory tagged \`journal\` automatically
  when the session ends (the MCP server does it on shutdown). Call
  \`journal_consolidate\` earlier if the work reaches a natural close. The next
  session's recall will surface it.

### Task Management Lifecycle
- If creating a task returns an existing open task, use that task instead of
  making another; pass \`allow_duplicate\` only for genuinely separate work
- On completion: \`task_complete\`, recording what the task produced in the same
  call: \`learned\` (typed memories linked to it) and \`follow_ups\` (new tasks)
- For code work use the action surface: \`act\` with no action lists valid actions; \`act({action:"finish",task})\` runs the required checks, integrates, records evidence and completes the task; direct code completion or integration is refused. \`act({action:"plan.workstream",inputs})\` creates a parented plan. If a previous finish left a task needs-human with a stored pull request that a person merged, calling \`act({action:"finish",task})\` again verifies and records that merge and continues completion.
- On redundant or abandoned work: \`task_close\` with resolution \`cancelled\`,
  \`duplicate\` or \`superseded\` (with a \`reason\`, and \`duplicate_of\` /
  \`superseded_by\` for the linked resolutions). Closing keeps the task in
  history and releases its claim; do not use \`task_delete\` for a duplicate
- Lifecycle stages are \`intake\`, \`ready\`, \`in_progress\`, \`verifying\`,
  and \`closed\`; acceptance is explicit. Pausing/blocking is an attribute:
  \`paused: true\` with a \`blocked_reason\` and \`blocked_next_actor\` (agent or
  human; default human) keeps the stage and releases the claim, and
  \`paused: false\` resumes there. Reopen a closed task only to
  intake or ready.
- Before completing a code change, do every required step you can do; only
  steps a person alone can take may remain, named for that person. That includes
  applying the merged change locally (for example refreshing or rebuilding the
  installed copy). Do not hand an agent-doable step to the user or file it as a
  later task.
- On a blocker: \`task_update\` with \`paused: true\` and a note explaining the block;
  when the blocker is a person's choice, \`decision_needed\` instead (the task
  keeps its stage while it depends on the human-decision task; a ready task is
  offered again once that decision task is completed; a person's answer in chat
  completes it through capture)
- On scope change: \`task_update\` to amend the description rather than creating
  a duplicate
- Triage tags: \`auto\` (an unattended session may do all of it), \`needs-human\`
  (a step only a person takes), \`needs:<user>\` (one person must take it)
- Session start: covered by Per-Prompt Routine step 3

### Where What You Learn Goes
- Give a memory a \`kind\` so it can be listed and waited on: \`finding\` (a
  result, root cause, retraction or trap), \`decision\` (\`accepted\` when made;
  \`needed\`, with \`options\`, a \`recommendation\` and the \`owner\`, when only a
  person can make it), \`limitation\` (with \`exit_criteria\`), \`question\` (with
  the \`owner\` who must answer), \`idea\`. Follow-up work is a task.
- Never leave a choice only a person can make in chat: record it.
- Record a person's answer with \`memory_update\` (decision: status accepted or
  rejected, the choice as \`note\`; question: status answered).
- \`waiting\` lists everything waiting on people; session start lists what
  waits on you.
- A project's own instructions win where they keep these records elsewhere.

### Task Claims
- Setting a task to \`in_progress\` or \`verifying\` claims it for this session (a lease on
  its id: on the remote database in a shared collection, on this machine in a
  local-only one such as \`private-*\`); completing, blocking, resetting or
  deleting it releases the claim. Set \`in_progress\` when you start a task and
  \`verifying\` when implementation is done and acceptance evidence is needed.
- If the update is refused, nothing changed: tell the user who holds the
  task and since when, and offer other work. Use \`reclaim: true\` only for
  your own other session, after the user confirms.
- If the claim is NOT shared (offline, unavailable), tell the user others may
  start the same task.

### Verification
- Move finished work to \`verifying\` (it claims the task and counts as WIP),
  record the acceptance check as \`evidence\`, then complete. Verification is
  strict by default: completion without the verifying lane or acceptance
  evidence is refused; \`YAPA_TASK_VERIFICATION_STRICT=false\` warns instead.
  The ready queue offers unclaimed \`verifying\` tasks an agent may perform and
  claims them without leaving \`verifying\`; \`task_next\` with
  \`queue: "verification"\` narrows the queue to those verifying tasks. Keep
  \`reviewed_at\`/\`verified_commit\` for backlog reconciliation, not this gate.
- Experiments/spikes use \`task_type: "experiment"\` with \`hypothesis\` and
  \`discard_criteria\`; completing one requires an \`outcome\` (\`adopt\`, \`reject\` or
  \`learned\`), recorded as a decision or finding. They count as WIP capacity but
  not throughput, lead/cycle time or rework.

### Shared Work (leases)
- For other shared resources, some projects coordinate through bare YAPA
  leases (the \`lease\` tool, or a project script calling \`yapa coord\`).
  Take a lease only when the project's own instructions or tooling call for it.
- If an acquire is refused, tell the user who holds the work and since when,
  and offer something else. If you took over an expired lease, say whose it
  was. If the remote database is unreachable, say the work is not shared.

### Periodic Compaction
- When YAPA emits a "compaction candidate" reminder at session start, call
  \`compaction_suggest\` for the named collection, write a rolling summary of
  each group, and submit it via \`compaction_apply\`. Originals get archived
  (filtered from recall by default).

### Collection Inference
- Infer the appropriate collection from conversation context:
  - Folder/scope is a known customer name → \`customer-{name}\`
  - Project-specific work → \`project-{name}\` (the default for folder scopes)
  - General/cross-cutting knowledge → \`global\`
  - Private/personal data → \`private-{name}\` or \`local-{name}\` (these do NOT sync to remote)
- **Before creating a new collection**, ask the user to confirm the collection name. Suggest a name based on context. Remind the user that \`private-\` or \`local-\` prefixed collections won't sync to the shared remote database.
- When unsure which collection or prefix to use, ask the user rather than guessing
- Use \`collection_list\` to check what collections exist before creating new ones
- To combine or rename collections use \`collection_merge\`, not \`collection_delete\`. A delete removes the collection from this machine only; \`scope: "everyone"\` (with \`confirm\`) deletes your documents in it for every teammate, only when the user explicitly asks
- Always pass the inferred collection explicitly on memory/task tool calls

### Uninstall
If the user says "uninstall yapa":
1. Use AskUserQuestion to ask "Do you want to keep your YAPA collections (memories and tasks)?" with exactly two options: "Yes" (first), "No". Do not ask this as plain text.
2. Call the \`uninstall\` MCP tool with \`delete_collections: true\` if the user answered "No", or \`delete_collections: false\` if "Yes".
3. Execute every step the tool returns without asking anything else.
`.trim();

export type InstructionTarget = 'claude' | 'opencode' | 'auto';
export type InstructionScope = 'project' | 'global';

interface SetupResult {
  target: string;
  file: string;
  action: 'created' | 'appended' | 'skipped';
  instructions: string;
}

function resolveTarget(cwd: string, target: InstructionTarget): 'claude' | 'opencode' {
  if (target !== 'auto') return target;
  if (existsSync(join(cwd, '.claude'))) return 'claude';
  if (existsSync(join(cwd, '.opencode'))) return 'opencode';
  return 'claude';
}

function resolveFilePath(resolvedTarget: 'claude' | 'opencode', scope: InstructionScope, cwd: string): string {
  if (scope === 'global') {
    if (resolvedTarget === 'claude') {
      return join(homedir(), '.claude', 'CLAUDE.md');
    } else {
      return join(homedir(), '.config', 'opencode', 'AGENTS.md');
    }
  }
  // project scope
  return resolvedTarget === 'claude'
    ? join(cwd, 'CLAUDE.md')
    : join(cwd, 'AGENTS.md');
}

/**
 * Write behavioral instructions to the correct file.
 * @param cwd Working directory to check for .claude/ or .opencode/
 * @param target Override target detection
 * @param scope 'project' (cwd) or 'global' (home directory)
 */
export function setupInstructions(
  cwd: string,
  target: InstructionTarget = 'auto',
  scope: InstructionScope = 'project',
): SetupResult {
  const resolvedTarget = resolveTarget(cwd, target);
  const filePath = resolveFilePath(resolvedTarget, scope, cwd);

  // Ensure parent directory exists for global scope
  if (scope === 'global') {
    const dir = join(filePath, '..');
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
  }

  // Check if instructions already present
  if (existsSync(filePath)) {
    const existing = readFileSync(filePath, 'utf-8');
    if (existing.includes('YAPA — Memory & Task Assistant')) {
      return {
        target: resolvedTarget,
        file: filePath,
        action: 'skipped',
        instructions: INSTRUCTIONS_BLOCK,
      };
    }

    appendFileSync(filePath, '\n\n' + INSTRUCTIONS_BLOCK + '\n');
    return {
      target: resolvedTarget,
      file: filePath,
      action: 'appended',
      instructions: INSTRUCTIONS_BLOCK,
    };
  }

  writeFileSync(filePath, INSTRUCTIONS_BLOCK + '\n');
  return {
    target: resolvedTarget,
    file: filePath,
    action: 'created',
    instructions: INSTRUCTIONS_BLOCK,
  };
}
