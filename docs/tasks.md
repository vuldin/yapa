# Tasks, claims, and what waits on people

## Lifecycle stages and pause

Every durable task has one lifecycle stage: `intake`, `ready`, `in_progress`,
`verifying` or `closed`. Acceptance is explicit: work starts in `intake`; a
person or agent accepts it into `ready` with a complete definition of ready;
a ready task is claimed into `in_progress`, then moved to `verifying`, and
finally closes as done, cancelled, duplicate or superseded. Reopening a closed
task returns it to `intake` or `ready` as requested, and it follows the same
rules from there.

A pause or block is an attribute of the task, never a stage: set `paused: true`
with a `blocked_reason` and `blocked_next_actor` (`agent` or `human`; defaults
to `human` when a pause starts), and the task keeps its stage, represented as
blocked/paused. Clear it with `paused: false` and the
task resumes at that same stage. Pausing releases the claim; an in-progress
task resumes unclaimed, so claim it again with `status: in_progress` (or the
host's start action) to continue, while a ready task returns to the ready queue. Gates, dependencies and decisions are also
attributes on the stage; none of them accepts a task or changes its stage on
its own. A task waiting on a decision keeps its stage and any held claim (pause
it when the claim should be released while it waits). A task's pause reason and
next actor are shown with it in task details and lists.
The visible status in the tools, the CLI and host surfaces uses these five stages; the stored compatibility
values `proposed`, `pending`, `complete` and legacy `blocked` rows are read as
their stages, with legacy blocked rows migrated to a stage plus a pause.

`yapa task migrate-stages [--collection C] [--apply]` is the one-time data
migration for legacy `blocked` rows. It infers the stage from the task's
recorded progress — `verifying` when `verifying_at` is present, `in_progress`
when it was started, `ready` only when its definition of ready was complete,
and otherwise `intake`. (`started_at` is not cleared when work returns to
ready, so such a row is inferred as in progress.) It sets `paused: true`, keeps
a recorded next actor (default `human`), and preserves the reason; without
`--apply` it is a dry run. Hosts also run this
idempotent conversion once as they start on this version. It is not a periodic
sweep or validation timer.

## Intake and definition of ready

Work starts in `intake`. Capture, planned supervisor work items, follow-ups and
`task_create`/`yapa_task_create` create `intake` tasks by default; the DSH
session umbrella tracks the user's explicit session work and starts ready. An
unblocked intake task whose definition of ready is complete is offered by
`task_next`; claiming it accepts it into `ready` first and then claims it. A
direct status update cannot skip acceptance (intake → in progress is refused),
and an intake task cannot be completed as done without acceptance.

Newly created intake tasks arrive with a reviewable definition of ready:
missing `value`, `acceptance` and `size_hint` (and `hypothesis` /
`discard_criteria` for experiments) are filled at creation from auxiliary-LLM
suggestions when that route is available, with a deterministic fallback that
never blocks creation. Fields supplied by the caller or the turn extractor
(prompt v12) are preserved. The task stays in `intake`; the person reviews the
filled details in the task card (or `task_list`) and accepts it in one step.
Proposals that already exist without these fields (legacy or manually written
rows) keep showing them as missing and still require the definition of ready
before they can become ready.

To accept an intake task, update it to `status: ready` with the definition of
ready:

- `value` — the problem or why the work is worth doing (required);
- `acceptance` — the check that proves the work is done (required);
- `size_hint` — a size hint such as `<= 1 day` (required; split larger work);
- `non_goals` — explicit exclusions (recommended, and important when refusing
  scope).

Creating a task explicitly as ready (status `ready` in the task API or
`task_create`) requires the same fields; an intake task created without them
gets suggestions filled in automatically as described above. Omitting the
status in the core task API also creates `intake`, never a ready task.
When the collection has an active project spec, the task also needs a current
admitting spec check (`conforms` or `defect-fix`); its admission gate and next actor appear in the task
card and task output. See
[Project specifications and task admission](#project-specifications-and-task-admission).
To refuse an intake task, close it as
`cancelled` with a reason; that is how the refusal is recorded instead of
accepting or abandoning it. `yapa flow` reports accepted and refused intake
outcomes.

The session supervisor goes through the same intake gate as every other actor.
When the current session is working on, or has finished, an intake task it
owns, the supervisor first accepts it into ready through the normal path
(definition of ready and spec admission); only then does it claim it, or close
it as done when the turn's evidence confirms it finished. When admission
refuses (incomplete definition of ready, a spec gate, a human decision), the
task stays in intake with its gate and the supervisor logs why; it never starts
or completes work the spec did not admit. Planned work still starts and stays
in intake. When the supervisor creates a new intake task, the normal
creation-time suggestions fill its definition of ready, and these stay
reviewable rather than accepted specifications.

Other paths that can produce ready work keep the same rule: flow tasks carry
their route's value/acceptance/size; a recurring successor copies the
occurrence's value/acceptance/non_goals/size, and a legacy series without those
fields starts its next occurrence in intake with the creation-time suggestions;
the session umbrella carries a minimal session definition of ready; and a task kept after upstream deletion
is restored to ready only when its stored definition of ready is complete,
otherwise to intake. Completed session-work ledger entries also carry
minimal provenance fields. Completed ledger entries are history, not work:
they are recorded without spec admission, so they cannot get a spec gate or
add a spec-change item, and cannot invalidate a pending spec proposal.

The `yapa-ready-done` skill (`/yapa:ready-done` in Claude Code) walks through
these readiness and done checks. The weekly review is the [Weekly flow-review
checklist](flow-review-checklist.md), integrated into `yapa-standup`.

## Project specifications and task admission

YAPA gives every user-facing collection other than `global` its own project
specification. The built-in baseline is generic: it supplies governance, protected commitments,
human-only actions, change policy and verification expectations, while leaving
the project's purpose, users, outcomes, scope, non-goals and specific
commitments to project-specific clauses. The generic baseline is
`packages/core/specs/default-project-spec.md`; project specs are copies of it,
not edits to it. A proposed design for keeping baseline changes and a
project's own spec changes apart is in [Spec targets](spec-targets.md).
The current model, its evolution, external practice and recommendations for
improving it are in [Spec management assessment](spec-management-assessment.md),
[external practice](spec-management-research.md) and
[recommendations](spec-management-recommendation.md).
The owner adopted the recommendations on 2027-01-02 (decision task `vuldin-1685`).
The baseline's `WORKTREE-1` clause requires concurrent sessions on a
git-backed project to work in separate git worktrees and branches;
`YAPA-WORKTREE-1` records YAPA's session-worktree behavior (see
[Concurrent sessions and git worktrees](../README.md#concurrent-sessions-and-git-worktrees)).

The baseline's `LIFECYCLE-1` defines the integration lifecycle: per-session
worktree, commit, push, pull request, gates (spec check, tests/CI, independent
review, protected-path check), merge, verify merged and cleanup. By default a
person performs the merge. A project's own spec can add a machine-readable
`yapa-lifecycle` block selecting which steps require a person; specs, releases
and protected paths always require a person. Project-yapa's
`YAPA-LIFECYCLE-1` delegates the merge of gate-passing code to agents.
The action surface's `finish` action (`yapa_act` in DSH, `act` in MCP) is the
supported path that runs this lifecycle for the session worktree. It requires
the YAPA-created independent-review task to be closed done with evidence and
refuses direct completion/integration in hosts with hooks. Tests/CI evidence
comes from the project command rules YAPA executes in the worktree, not from
agent-supplied booleans. A spec-governed change must have at least one
applicable block-mode command rule; if none applies, YAPA refuses the merge
instead of accepting agent-reported tests. A merged PR records its commit and merge
commit on the task, while a human-required, conflicted or failed merge blocks
the task with `needs-human` and a reason. A task with unmerged integration
state cannot complete.
When a human-merge gate left the task `needs-human` after finish opened its PR,
a person can merge that PR outside YAPA and the agent calls finish again. No
new input is needed: finish reads the stored PR, requires its head to still be
the commit YAPA recorded and its merge commit to be on the remote base branch,
records the merge evidence, runs the applicable `post_merge` rules, clears
`needs-human`, and continues the same post-merge path (including the
restart-verification child). An open PR leaves the task `needs-human`; a
closed, mismatched or off-base PR is refused.

A project's `yapa-lifecycle` block may also set `pre_push_local_branch` to a
local branch name. When set, the finish action refuses to push unless the
repository-root checkout is on that branch, has a clean working tree, and is at
the session branch HEAD. Project-yapa sets it to `main`, so every change is
built and verified from local main before a push; see
[Local-main verification](local-development.md).

### Project rules (`yapa-rules`)

A project spec may add machine-readable `yapa-rules` fenced blocks next to its
clauses, like `yapa-lifecycle`. The block is part of the human-approved
revision that carries it. YAPA parses and validates it and shows the parsed
rules with the active spec (`project_spec`, `yapa_project_spec` and
`yapa spec show`); a malformed block is reported with the read view instead of
being silently ignored.

Each block is a JSON object with one field, `rules`, whose value is an array.
Multiple blocks accumulate, and rule ids must be unique across them. A rule
carries:

- `id` — a stable identifier without whitespace;
- `kind` — `paths`, `command` or `pull_request`;
- `mode` — `warn` or `block`, deciding whether a failing check warns or
  refuses when a gate evaluates the rule;
- optional `when` and `unless` conditions. A condition may set `tags` (the
  task carries every listed tag), `anyTags` (the task carries at least one) or
  `categories` (at least one of the change's lifecycle categories — `code`,
  `spec`, `release`, `protected_paths`). A `when` condition must hold; a
  matching `unless` condition skips the rule.

The rule kinds are:

- `paths` — `forbid`, `require` and/or `requireAny`, each a list of
  repository-relative globs. `forbid` means no changed path matches any
  listed glob; `require` means every listed glob matches at least one changed
  path; `requireAny` means at least one changed path matches one of the listed
  globs.
- `command` — `command` (the executable), optional `args`, `trigger`
  (`integration`, the default, or `post_merge`) and optional `timeoutMs`
  (default 600000, maximum 3600000). Rules are argv-based: `command` names the
  executable and `args` are passed as separate arguments, never through a
  shell. The command is run in the session worktree at its trigger. A
  `post_merge` rule must use `warn` mode and is rejected if declared `block`:
  it is skipped by the pre-merge gates, then runs synchronously only after the
  merge commit is verified on the remote base branch. Its result and output
  are recorded with the merged integration state and surfaced to the session;
  a failure is a warning and neither unmerges nor blocks completion.
- `pull_request` — `bodyIncludes` (literal fragments) and/or `bodySections`
  (Markdown heading titles, matched at any heading level). Both must be
  present in the PR body.

Unknown fields, malformed values, duplicate rule ids and a rules block that is
not valid JSON are errors; YAPA does not guess at what was meant.

A command rule can invoke project-local code. For example, project-yapa's
prepared `scripts/project-yapa-rules.json` block runs
`node scripts/check-release-versions.mjs`, which checks that the six manifests
and five `package-lock.json` version lines agree and that dependency versions
are unchanged from the base branch, and declares `npm run build:all` and
`npm test` as integration checks. The block is added to project-yapa's spec by
the owner-approved revision that introduces those rules.

At integration, YAPA evaluates each applicable rule: path rules against the
branch's changed paths, pull-request rules against the body YAPA opens the PR
with (pass `body` to `finish` to supply it), and command rules in the
session worktree using the executable and arguments directly (no shell). The
results are stored on the task's integration state. A failing `block` rule
fails the merge gates and leaves the task paused at its stage with the rule id
and reason;
a failing `warn` rule is recorded and surfaced without blocking. After the
merge commit is verified on the remote base branch, applicable `post_merge`
command rules run and their results/output are recorded with the merged
outcome; their failures are warnings only. They do not run when YAPA opens a
PR for a person to merge (`needs-human`); when finish later records that
person-performed merge from the stored PR, they run after the merge commit is
verified, as for an agent merge. Task tags and the change's lifecycle
categories (including `protected_paths`) select which rules apply.

Where the host has hooks (DeepSeek Harness and Claude Code), YAPA also
evaluates path rules before file edits and before git commit or push: a
`block` violation denies the tool call with the rule id and reason, and a
`warn` violation surfaces a warning with the tool result. Read-only tools and
ordinary test or build commands are not gated; command and pull-request rules
remain at integration. Hosts without hooks rely on the integration gate, which
is a recorded deliberate difference. A bounded summary of the active rules
(a fixed character budget, with a count for rules omitted past it) is injected
into the session context; the full parsed rules are available through the
project spec read tools and CLI.

### Release flows and public actions

A release is represented as one task per step, tagged `release-flow`,
`release-version:<X.Y.Z>` and `release-step:<id>`. The ordered steps are
`version` (six manifests and five package-lock lines), `build-test`, `assets`,
`changelog`, `release-pr` (human merge), `tag-release` (tag and GitHub release
with both assets), `publish` (npm publish and live verification) and `listing`
(listing/marketplace PR). Steps reserved to a person carry `needs-human` and
must be completed by a person: their completed task must have
`verified_by_actor: "user"` and evidence. The template is
`scripts/project-yapa-release-steps.json`; dependencies between the step
tasks follow its `dependsOn` lists.

Before `git tag`, `gh release create`, `npm publish`, or a listing PR
(`gh pr create` naming `awesome-dsh-plugin` or `dsh-market`), the DSH
`tools/pre-execute` gate and the Claude Code `PreToolUse` hook require every
earlier step to be complete with evidence and every person-reserved step to
have been completed by a person. They then run the action's version-dependent
check in the worktree: `scripts/release-check.mjs assets` (which runs
`npm run release:assets -- <version>`), `preflight` (`release-preflight
<version>` before npm publish) or `listing` (`release-preflight <version>
--listing` before a listing PR). The version comes from the tag/command or
`package.json`. A missing step, an agent-completed human step, or a failed
check denies the command with the missing precondition. Prepared project-yapa
command rules run the same checks on the matching release-step tasks. Hosts
without hooks rely on those task/integration gates.

### Migrating a project's instruction files

To move guidance out of a project's `CLAUDE.md` or `AGENTS.md` into YAPA:
put the mechanically enforceable rules (path policies, commands, PR-body
requirements) in the project spec's `yapa-rules` block and have the project
owner approve that revision; move factual notes to the docs page or code
comment that covers them; leave material that is already duplicated elsewhere
in its canonical place; then remove the covered instructions from the
instruction files. The active rules are shown in session context and enforced
at integration and host pre-tool gates without those files. YAPA's own
migration uses `scripts/project-yapa-rules.json` and the release template in
`scripts/project-yapa-release-steps.json`.

### Changing the baseline

The baseline is YAPA product code; changing it is not a project spec revision.
A task whose spec check revises a baseline-derived clause (a clause id in the
project's revision 1, origin `baseline`) gets a `human-decision` gate owned by
the configured YAPA user (vuldin for this project) instead of a project
spec-change request. The decision states the clause change and why it belongs
in the baseline rather than in the project's own spec. On the owner's
decision, the change is made in YAPA:

1. Edit `packages/core/specs/default-project-spec.md`.
2. Run `node scripts/build-default-spec.mjs` (the build does this too) to
   regenerate `packages/core/src/specs/default-project-spec.generated.ts`.
3. Bump `DEFAULT_PROJECT_SPEC_VERSION` in
   `packages/core/src/specs/baseline.ts` and add that version's `{ hash, rollout }`
   record to `BASELINE_CHANGE_RECORDS`; the record's `hash` pins the baseline
   content hash to the version, so changing the Markdown without the bump and
   record fails the test.
4. Record the rollout choice in that record: `not-offered` (the default;
   existing copies keep their baseline version) or `offered` (each project
   gets a per-project `baseline-upgrade` request listing only the baseline
   clauses that differ from its recorded version, approved by a person in the
   approval prompt; never applied automatically, and a project with a local
   override on a changed clause is shown the conflict). Offering upgrades to
   existing copies can be a follow-up when first needed; `ensureProjectSpec`
   never refreshes an existing copy.
5. In the release notes, the CHANGELOG entry for a release that changes the
   baseline says that the baseline version changed and whether existing
   projects are offered the upgrade.

### Revisions and authority

When YAPA first meets such a collection, it copies the generic baseline into
that collection as revision 1 and makes that copy active. YAPA does not
provision `global` or internal scopes, and skips an ambiguous scope rather
than guessing. A project with no active spec has no spec admission and its
tasks are not spec-checked.

A spec is Markdown. A normative clause is a heading with a stable id and an
authority marker, for example:

```
### SCOPE-2 — Spec silence is not permission {authority=human-only}
```

The authority marker says who may change that clause:

- `human-only` — only a person may approve a change;
- `agent-delegated` — a bounded class of changes explicitly delegated to
  agents by a human-approved clause;
- `editorial` / `generated` — explicitly designated non-normative or generated
  content.

Each change is an immutable revision with a parent. A revision records its
sequence, content hash, clauses, origin, authority basis and evidence, plus
the approval, delegation or spec-change request it resolves. The active head
moves to the newest revision; older revisions stay for audit. Every spec
check is bound to the exact revision it assessed.

### Checks and admission

When a task is created in a collection with an active spec, YAPA records a
task spec check when a trustworthy assessment is available. The check has the
project-spec revision, an outcome, the cited clause ids (`clauses`), an
optional `revise` list of the clause ids the task would add, change or remove,
a rationale, an assessor and the assessment time. Both clause lists are
validated against the active revision. The outcomes are:

- **conforms** — the active spec permits the work;
- **defect-fix** — the task only restores behavior an existing clause already
  requires, and cites the clause or clauses it restores; it adds no new
  externally visible behavior and needs no spec change. A `defect-fix`
  admission is shown as a fix in the ready queue and task card, so a wrong
  classification is visible and a person can re-open it;
- **auto-amendable** — the work needs a change inside an explicit delegation;
- **needs-spec-change** — the work needs a spec revision not yet recorded;
- **conflict** — the work contradicts a protected clause or non-goal;
- **unclear** — the spec does not let YAPA decide without guessing.

Only a current `conforms` or `defect-fix` check admits a task to ready.
Admission also needs a complete definition of ready and no unresolved gate.
`defect-fix` is admitted like `conforms`, with no gate. Different other
outcomes name different gates and next actors:

- a missing, malformed or stale check gets a `spec-check` gate;
- `auto-amendable` and `needs-spec-change` get a `spec-change` gate and point
  at a spec-change batch (or a legacy spec-change request task);
- `conflict` gets a `human-decision` gate and waits on a named decision. While
  the decision is open, accepting or claiming the task is refused without
  re-running the check; a pending task refused at claim time for that gate is
  returned to intake (proposed) with the gate. Once a person settles it (accepted, rejected or
  answered), typically after reshaping the task, the next accept or claim
  judges the task again against the active spec: an admitting result admits
  it, another conflict records a new decision. A decision record that can't be
  found does not count as settled;
- `unclear` gets a `spec-clarity` gate for refining the task or spec;
- an intake task with incomplete definition-of-ready gets a
  `definition-of-ready` gate.

A check describes the task as it was worded when it was recorded: its title,
value, acceptance, non-goals, notes, priority, type and tags. When any of
them changes on an open task, that edit revalidates the task immediately
against the active spec and records the new check and gate; the task keeps its
lifecycle stage. The same happens when the spec-change request a task waits on is closed
without a revision (cancelled, duplicate or superseded), for example because
the owner reshaped the task, and when a closed task is reopened. An open
person's decision or an open spec-change batch keeps its gate and is judged
again once settled or published. A task whose assessed content did not change
keeps its recorded check, and the model is not asked again.

Program parents and spec-change batch/request tasks are internal gates, so they are
exempt from spec admission. Creation as a ready task goes through the same
check: if the check does not admit, the task is stored in intake with its
gate. An intake task whose automatic check conforms stays in intake until it
is accepted; the check records admission, not acceptance. Creating a task with `paused: true` at ready runs the same check: a
conforming task with a complete definition of ready stays ready and paused,
while one that does not admit is stored in intake with its gate. Every entry
into `ready`, `in_progress` or `verifying` validates admission for the task as
it will be written: an intake task needs a complete definition of ready and a
current admitting check, and a ready, paused, reopened or returned task gets a
fresh assessment when its check is missing or stale and is refused (left at
its prior stage with the recorded gate) when it still does not admit.

Claiming a ready task (through `task_next`, a direct task update/claim, the
DSH start card, or a supervisor claim) is the second admission checkpoint.
When a task is about to be claimed, YAPA first checks whether it has a current
admitting check. If the check is missing, stale or non-admitting, YAPA runs
a fresh assessment against the active revision and the current task text,
records the resulting check and gate, and proceeds with the claim only if the
result admits and the definition of ready is complete. A non-admitting or
unavailable assessment result refuses the claim and leaves the accepted task
at its stage with its typed gate, except that an unresolved `human-decision`
gate returns it to intake (proposed) with that gate. If the project spec
itself cannot be read while accepting or claiming, the task is returned to
proposed with a `spec-check` gate naming the read failure. The check never
changes acceptance. A current admitting check is not assessed again. When a
recheck changes or clears a spec-change gate, YAPA keeps the task's dependency
on the batch or request in step; if adding or removing that link fails, the
operation is refused with the failure rather than leaving a one-sided edge. A ready task
already waiting on an open spec-change batch is not reassessed and creates no
new change item; it stays gated on that batch; the same holds for entry to
active work from a pause or a reopened task.

Publishing a revision makes earlier checks stale. As part of activation,
YAPA revalidates every open task subject to spec admission in that project
against the new revision (YAPA-SPEC-REVALIDATION-1): each task keeps its
lifecycle stage and acceptance, its recorded check and gate are updated to
the new revision, and a task that no longer conforms stays at its stage with
the failing gate and next actor. A task whose check admits is left at its
stage and unblocked by the revision; an intake waiting task therefore stays
in intake with its fresh check and still needs acceptance to become ready.
An open human decision keeps its target when the new judgment still needs
that decision, and an open spec-change gate keeps its target unless it was
waiting on the request being resolved. Completed tasks, internal gate tasks
and program parents are not revalidated. Before recording an unavailable
assessment, a transient assessor failure (timeout, empty answer, or a 429/5xx
response) is retried once after a short backoff. An unavailable assessment
records a spec-check gate without changing the task's stage; accepting,
claiming, editing, reopening or a later revision activation retries it. Revalidation
is event-driven and idempotent per revision: it runs on publication and is
not kept current by a periodic sweep or maintenance task.

Ready tasks created before the project spec was first provisioned are no
longer grandfathered. The first claim attempt checks them; if no claim is
attempted they stay unchecked. Their pre-spec creation history is informational
only and does not admit them.

Accepting an intake task (`status: ready`) runs the same check when the
task has no check for the active revision, its check is stale, or the same call
changes its title, notes, value, acceptance, non-goals, priority, type or tags.
A `spec-check` gate left by an unavailable assessment is therefore retried by
accepting the task again; a `spec-clarity` gate clears when the task's content
is refined in the accepting call. A current, valid check stands as recorded:
a non-admitting one refuses with its own gate without calling the model. A
check supplied by the caller is validated, not re-run. A task already waiting
on an open spec-change batch is not reassessed on acceptance and receives no
new change item. Resuming a paused task at its stage, returning to ready from
active work, and reopening a closed task use the same admission rules; a move
that does not admit is refused and the task keeps its stage with the gate
recorded.

### Spec-change requests

The active spec (`YAPA-SPECS-1`) defines the single-batch model for a project
target: YAPA keeps at most one open spec-change batch task, new needs add
change items to it, the batch has one drafting owner at a time with versioned
review-brief writes, the change set is frozen while a proposal is pending, and
approving publishes one revision and revalidates the project's open tasks.
Baseline changes stay separate. This model is implemented (workstream
`vuldin-1231`); the inventory of legacy open requests, the closure pass, the
migration plan and the migration dry-run report are in
[spec-change-batch-migration.md](spec-change-batch-migration.md) and
[spec-change-batch-migration-dry-run.md](spec-change-batch-migration-dry-run.md).

A **spec-change batch** is an ordinary durable task with the internal
spec-change-request role plus batch metadata. For each target (a project's own
spec or, in project-yapa, the separate baseline) there is
at most one open batch task; when more than one exists YAPA stops and reports
instead of choosing one. A need for a change — from a task's spec check, an
agent-opened request through the `yapa_spec_request` tool or the `yapa spec
request` CLI/MCP tool, or an explicit caller — adds a **change item** to that
batch instead of creating another open spec-change request task, creating the
batch when none is open. A change item records its source (the trigger key
used for dedupe), target clauses (including proposed new clause ids a
revision would add), the change goal and generation detail, the tasks waiting
on it and its disposition (`open`, `pending`, `published`, `withdrawn`,
`rejected`). Duplicate needs from the same source merge into one item
(clause sets and links are unioned); an item closed by a publication or a
withdrawal/rejection is never resurrected by a later need, which opens a new
batch instead. Contribution appends are serialized across processes and
machines (a coordination lease plus the local document lock), and a
per-collection lock prevents two concurrent writers from creating two open
batches. A live item can be withdrawn with a reason through exposed runtimes
(`yapa_spec_withdraw_item` in DSH, `yapa spec withdraw` in the CLI); its
history stays in the batch and it leaves the active brief, clause scope and any
frozen proposal.

Each change item records its **generated clause edits** when the change is
added: the complete replacement body for each existing clause it changes, the
full definition for each clause it adds, and the ids of clauses it removes.
The edits cover every live item and carry one edit per affected clause; they
are proposed clause text, not a precomputed diff. Agent-facing requests —
`yapa_spec_request`, MCP `spec_request`, and `yapa spec request` — require the
generated edits and refuse a request without them. An automatic spec check
must also supply them for a `needs-spec-change` or `auto-amendable` answer with
a revise list; missing or invalid edits are retried, and when the assessment
cannot supply them it opens no change item. View Diff applies the batch's
generated edits to the currently active revision (or the active baseline for
a baseline batch) at review time. A missing edit, an edit that no longer
applies, or duplicate edits for a clause are refused with the reason, and
there is no agent fallback.

A task already waiting on an open spec-change batch is gated on that batch.
Accepting or claiming it does not run another spec assessment or add another
change item for the same need; publication revalidates every open task
against the new revision without changing acceptance.

The batch's **proposed-change text is the review brief** for everything it
collects. Until someone edits it, the brief is generated deterministically
from the change items; an explicit write is versioned — a write carries the
version it started from, and a stale write is refused (carrying the current
version and text so the edit is kept for reload or merge) rather than
silently overwriting another writer's text. A batch has **one drafting owner
at a time** through its task claim/lease: only that owner may edit the review
brief or submit a proposal, while other sessions can still add change items
and wait. An unowned batch takes the claim for the first writer; the claim is
released back to pending or by publishing/withdrawing the batch.

The change set is **frozen while a proposal is pending**: submitting a
proposal (`prepareSpecChangeProposal`, reached from `yapa_spec_propose`)
records the pending proposal bound to the parent revision, its content hash
and the brief version. A proposal must change only clauses listed by the
batch's change items (or non-clause text) and must address every open change
item, so partial or out-of-scope proposals are refused. A new need or a brief
edit during that time invalidates the pending proposal (its id is recorded in
`invalidatedProposalIds` and the batch returns to `collecting`); re-submitting
the invalidated proposal is refused and a fresh proposal must cover the
updated batch. A different proposal replaces the pending one and invalidates
it; moving the spec forward re-bases the batch and invalidates any frozen
proposal when a proposal is generated. Approving publishes **one** revision
that names the batch, closes the batch, marks its open items `published` and
revalidates every open task subject to spec admission against the new
revision, leaving each at its stage with an updated check and gate. Rejecting
or withdrawing publishes nothing
and leaves its waiting tasks gated at their stage with a gate that says the
request was withdrawn or rejected and what is needed next.

A batch records its `target`: `project:<collection>` for a change to that
project's own spec, or `baseline` for a change to the built-in template. The
target is set when the batch/request is created and never inferred later. A
batch's clauses come from the waiting tasks' checks' `revise` lists, never
from the clauses those checks cite as their basis; when a check has no
`revise` list, no project batch item is created and the waiting task says
why. A `project:<collection>` item whose clauses include a baseline-derived
clause is refused: baseline-derived clauses are the clause ids in the
project's revision 1 (origin `baseline`), and changing one needs a baseline
change (or a local `{overrides=<BASELINE-ID>}` clause; see Local overrides
below). In a project revision, a new clause id must carry a project prefix
(for example `YAPA-...`); a new unprefixed, baseline-style id is refused.
Baseline needs are collected in a separate open baseline-target batch in the
project-yapa collection, with the same change-item, review-brief, drafting-owner,
freeze and waiting-task behavior as a project batch. Only a project-yapa
session may create or work a baseline-target request or batch; a baseline need
raised in another project stays a human-decision need. Baseline targets are
never folded into a project batch. A baseline batch is approved only by a person
through a baseline approval record carrying the approver, human channel, exact
content hash, evidence and rollout choice; the project spec publication path
refuses a baseline batch, and no agent path can approve or publish one. The
approved change is applied as YAPA product code (baseline Markdown, generated
copy, version, hash/rollout record) and its waiting tasks are re-checked. A legacy
project request task (title `Revise <collection>'s spec: <clauses>`) remains
publishable until the migration folds it into the batch and closes it as
superseded; a waiting task's gate text names the target in plain words
(`target: project-yapa's own spec (YAPA product contract)` or `target: the
default spec every new project copies`). Waiting tasks depend on the batch,
and the batch records them on its change items. The batch task itself is
exempt from spec admission and can be claimed and worked like other work,
but it can complete as done only after a revision that names it is published.

Publication records the batch (or legacy request) on the revision, completes
that task with the publication evidence and revalidates the open tasks. The
store also requires an open batch/request whose base revision and clause
scope (the union of its change items' clauses) cover the changed clauses for
agent publications, so a direct store call cannot skip the workflow. Every
published project revision is also checked against the project's
baseline-derived clauses and the project-prefix rule, including
human-approved revisions and direct edits. The one-time migration of legacy
open requests is `yapa spec migrate-batches [--collection C] [--apply]`
(dry run by default, idempotent, nothing deleted): it folds valid requests
into the one open batch as change items, re-points their waiting tasks'
gate/dependency to the batch with status and definition of ready preserved,
closes folded requests as superseded (or duplicate when the contribution
already exists), cancels closable requests with no open waiting tasks, and
leaves baseline-decision requests for the baseline path. Rerunning the tool
repairs already-migrated items whose goal or generation detail is missing or
stale from their source request's structured proposed-change text or task
notes (an unedited generated brief follows the repaired items); a withdrawn
item stays in history with its disposition but leaves the active clause
scope, generated brief and pop-up item list.

### Local overrides of baseline clauses

A project that truly needs to differ from a baseline clause may override it
for itself with a project clause whose heading carries `{overrides=<BASELINE-ID>}`
and `{authority=human-only}`:

```
### DEMO-SCOPE-1 — Local scope {authority=human-only} {overrides=SCOPE-2}
This project keeps its data on this machine.
```

- The marker must name an existing baseline-derived clause (a clause id in the
  project's revision 1, origin `baseline`), and the overriding clause must be
  human-only. Publication refuses an unknown target
  (`override-unknown-baseline`) or another authority
  (`override-not-human-only`).
- Only a human-approved project revision may add or change an override clause;
  implicit overrides, agent lanes and agent-delegated revisions cannot
  (`override-not-human-approved`, and the ordinary agent lane rules already
  refuse adding clauses and changing human-only clauses).
- A spec check that cites the overridden clause shows the override wherever the
  check is shown (DSH tools and task card, MCP/Claude Code and CLI), for
  example `SCOPE-2 (overridden by DEMO-SCOPE-1)`.
- A baseline-upgrade offer that touches an overridden clause lists that clause
  among the differing baseline clauses and shows the conflict with the
  overriding clause (`baselineUpgradeOfferFor` returns the differing clauses
  and the conflicts). Upgrading is never applied automatically.

### Human approval and agent lanes

Human-approved revisions require a separate approval record bound to the
parent revision, content hash, request id and evidence, and record the
approver and channel. A task status or memory cannot stand in for an
approval. In DSH a person approves a revision in one of two ways:

- **On the proposal card in the session.** An agent proposes the complete
  revised spec with `yapa_spec_propose` (request id, content, evidence). That
  publishes nothing: YAPA diffs it against the active revision it reads
  itself, and the session shows a card above the message box with the
  before/after diff (line numbers, added and removed lines, changed words
  highlighted, unchanged stretches folded) and **Approve** and **Reject**
  buttons. The `yapa_spec_propose` call in the transcript keeps the same diff.
  The approval prompt and proposal text start with the target in plain words
  (`YAPA spec approval — target: ...` or `YAPA baseline change — target: ...`),
  list changes, additions and removals (never cited clauses), and state
  `Baseline-derived clauses: unchanged.` or list the baseline-derived clauses
  the revision touches.
  Approve publishes the revision through an authenticated Web route that
  records the local YAPA user and the `dsh-web` channel; Reject discards the
  proposal. Either way the card then sends your decision to the session as
  your message (`[YAPA spec card] I approved …` or `… I rejected …`), so the
  agent learns it and continues without being told. Like the task card's form, no agent tool reaches that route. A
  proposal is bound to the revision it was diffed against, its content and its
  evidence: if the active spec moved since, or DSH restarted (proposals live in
  the DSH process), Approve is refused and the agent proposes again. The
  approval card shows live progress while it publishes and revalidates open
  tasks — the number checked out of the total, with a progress bar —
  instead of only an indeterminate Publishing label. The action button stays
  plain `Publishing…` (or `Approving…` for a baseline) and does not repeat the
  count. If the
  person prefers DSH's approval prompt, the agent can instead call
  `yapa_spec_publish` with the proposal id; that prompt only asks for approval
  (target, proposal, clauses added, changed and removed) and points to the
  card, and only an `allowed-once` answer for that exact call publishes it, on
  the `dsh-approval-prompt` channel. It fails closed, and in a session that
  never asks for approvals it refuses instead of running. An agent can propose
  a revision but cannot approve it.
- **In the task card.** A spec-change request task opens on a scrollable spec
  pop-up rather than the generic task details. It shows the task's
  proposed-change text (the goal of the change plus enough detail for an agent
  to generate the revision, recorded when the request was created and falling
  back to the task notes for older requests) in an editable field, with
  **View Diff** and **Cancel** actions. Changing the text saves it on the task.
  For a batch, View Diff applies the batch's generated clause edits to the
  active project or baseline spec with no agent run; a missing or
  non-applicable generated edit is refused with its reason. Legacy per-request
  tasks may still ask this session's agent to propose from the text. The diff
  displays only the
  changed sections with their before/after clause diffs and additions and
  removals marked, or only the changed hunks with surrounding context when text
  outside clauses also changes. It warns when a project request or proposal is older
  than the active revision, and offers Approve and Reject on a pending
  proposal (a baseline proposal is approved as a baseline change, not a project
  revision). **Close** dismisses that pending proposal without publishing and
  closes its diff window on every surface; a stale window whose proposal is no
  longer pending closes the same way. **Cancel** closes the pop-up without
  generating a diff. **Edit spec
  manually** remains a secondary path for a project target and opens
  the human-only approval form: it loads the active spec, requires the revision
  the form was loaded against and evidence, and submits through an authenticated
  Web route that records the local YAPA user and the `dsh-web` channel, not
  values supplied by a caller. A proposal is shown in only one diff window:
  when the composer proposal dock above the message box already shows the same
  pending proposal, the task card suppresses its duplicate diff and points to
  that card, and while the task card is showing the diff the composer dock hides
  it.

Both paths are reachable only by the DSH owner: the Web route sits behind
DSH's authentication (401 without credentials, 403 for non-owner peers), and
an agent's sandboxed shell holds no owner credential. The limit: DSH cannot
tell a person from another holder of the owner credential, and the approval
prompt does not report who answered it, so an answerer configured to approve
automatically counts as the person. MCP agent tools have no approval
operation.

Agents publish only through their authorized lanes. An `agent-delegated`
revision may change existing clauses whose authority is `agent-delegated`
within their grant; `generated` and `editorial` revisions may change existing
clauses carrying that authority. Agents may not add or remove clauses, retitle
clauses, change authority markers, change text outside clauses, or change
protected categories such as purpose, scope and non-goals, permissions,
authority and approval rules, delegations, admission or conflicts. Evidence
and the authorization basis are recorded on every revision.

### Reading the spec and task state

`project_spec` (MCP), `yapa_project_spec` (DSH) and
`yapa spec show [--collection C]` (CLI) read the active revision with its
clause ids, authorities, bodies and full content. `task_list` detail and rows,
the `task_next` skip reasons, and the DSH task card show the spec revision,
the task's check, the gate, its next actor and any spec-change request. When
the active spec or its head cannot be read, these views name the spec as
unavailable and show the read failure instead of reporting "no spec"; the
admission view fails closed. A pending task created before the project's first
spec copy is marked as a legacy pre-spec task (it still needs a spec check).

In DSH, the YAPA section of the Session panel has a **Spec** row under
**Collection** with an **Open** action. It opens the session collection's
active spec above the composer, with its revision and clause count, and
**Close** (or **Hide** on the row) to dismiss it. When the collection has no
active spec, the row says so instead; when the spec can't be read, it names
the failure. The row is not shown while the collection is ambiguous or
unknown.

Beside **Open**, when the collection has an open project spec-change batch
task with live change items, the row shows **Changes:** followed by that
batch task's id as a link. Selecting the id opens the batch task's review
card, where its change items and **View Diff** show the proposed change; the
link is hidden when no open batch has live changes or when tasks are
disabled. The Host resolves the single open project-target batch from the
same task snapshot it already reads (baseline-target batches are not shown
there), and the Client replaces the link on the panel's normal status refresh
without a page reload, so a closed batch replaced by a new one is followed
automatically.

The card has a **View / Edit** toggle (YAPA-SPECS-2). **View** renders the
Markdown (headings, lists, emphasis, code; authority markers as badges).
**Edit** shows the Markdown source; switching back to **View** previews the
unsaved edit. **Save as new revision** is the person's approval of exactly
that content: the Host's human-only route (`POST /api/yapa.spec-edit`, not an
agent tool) opens or reuses the spec-change request for the clauses the edit
touches and publishes a new human-approved revision whose parent is the
revision the edit started from, recorded as approved by the local YAPA user
via `dsh-web`. The earlier revision is kept, and open tasks are revalidated
as with any revision. If the spec changed after editing began, the save is
refused and the edit stays in the editor. **Discard changes**, **Close** and
**Hide** ask before dropping an unsaved edit, and the page warns before it
unloads with one. Claude Code, other MCP hosts and the CLI have no editor:
they read the spec through `project_spec` / `yapa spec show` and change it
through spec-change requests (a deliberate difference).

## Verification and definition of done

When implementation is done, move the task to `verifying`. Moving into
`verifying` claims the task with the same lease semantics as `in_progress`,
counts it as WIP (in `yapa flow`, not in the ready queue), and records
`verifying_at`. Complete it with the acceptance check recorded as `evidence`
(a commit/PR, test output, review note, or other check that proves the
`acceptance` field). Completion with evidence records `verified_at`,
`verified_by_actor` and `verified_by_session`.

Before completing a code change, every required step the agent can do must be
done: build, test, merge, and apply the merged change locally (for example
refresh or rebuild the installed copy). Only steps a person alone can take
(for example restarting the host) may remain, and the agent names them for
that person. The agent must not hand an agent-doable step to the user or file
it as a later task.

The **verification queue** narrows the ready queue to verification work:
`yapa task next --queue verification` (the `task_next` tool's
`queue: "verification"`) offers unclaimed `verifying` tasks an agent may
perform whose dependencies are complete, and claiming one keeps it in
`verifying`. The default ready queue also offers those tasks and claims them
in place.

The same task carries the verification state; a separate review task is only
needed when a different owner must verify. `reviewed_at` and `verified_commit`
remain backlog-reconciliation metadata and are not this gate.

The definition-of-done gate is strict by default: completing without the
verification pass or acceptance evidence is refused with a clear message.
Set `YAPA_TASK_VERIFICATION_STRICT=false` to warn instead of refusing.
Evidence can be supplied with `task_update` / `task_complete` (`evidence`) or
`yapa task release --status closed --evidence "..."`; the CLI accepts
`--status verifying` to move a task into the lane.

## Required completion steps

Every ordinary delivery task carries a machine-checkable `required_steps`
checklist, derived when the task is created (and for legacy tasks when it is
first started or completed) from the active project spec:

- the project's lifecycle policy steps (`worktree`, `commit`, `push`,
  `pull_request`, `gates`, `merge`, `verify_merged`);
- an independent-review step (`review`, from `YAPA-LIFECYCLE-1`);
- every applicable block-mode project `yapa-rules` entry (`rule:<id>`);
- the universal verification step (acceptance evidence recorded in the
  verifying lane), plus the experiment `outcome` step for spikes.

Collections without an active project spec still require verification (and
an outcome for experiments). Program parents and spec-change requests keep
their existing dedicated child/spec gates. Human-decision and independent-review
tasks require only verification; a supervisor-completed ledger entry has no
completion steps. These non-delivery tasks, and restart-verification tasks, do
not require an integration record.

The code lifecycle, review and project-rule steps apply to a task that changes
tracked repository files. A task that changes none is recognised from its
session worktree: the worktree must exist, record a base commit, have no
tracked or untracked changes, and have existed when the task was first started
(or the task has no recorded start). When such a task enters `verifying` (or
is completed as done) and has no integration record, those code steps are
recorded as **waived** with the evidence that no tracked repository files
changed; verification (and an experiment's outcome) still apply. A task with
a changed session worktree, an earlier-session start, or an integration record
keeps the full step set, and completion still refuses unintegrated changes.
That integration guard applies to ordinary delivery tasks; the non-delivery
tasks above have no code to merge and complete from their dedicated gates.

Tasks that were created and already in the `verifying` lane before the
completion checklist feature (commit c152c9f, Task vuldin-1301, 2026-12-20)
are legacy. A legacy task that is completing from `verifying` with recorded
acceptance or merge evidence and no unmerged integration does not replay the
checklist: pending code lifecycle, review and project-rule steps are recorded
as **waived** with a legacy note, while the recorded evidence satisfies
verification. This also waives any pending review or rule step on a legacy
task whose integration is already merged. The unintegrated-worktree guard
above still applies, and a task that first reached `verifying` after that
commit keeps the normal integration requirements.

Step status is reconciled from recorded facts, not agent prose: verification
becomes done from the verifying lane and evidence; lifecycle and rule steps
become done from the task's merged `integration` state and its recorded rule
results; independent review is a YAPA-created review task, linked to the code
task and closed done with evidence, which finish verifies before integrating
and marks the review step done. Completion in strict mode is refused with the pending steps
when `task_complete` / `task_update status: closed` runs while any required
step is still pending.

The checklist is not just displayed: the DSH flow enforcer steers at turn end
for active change-flow tasks and the session's primary claimed task as well
as workstreams, naming the missing step and next action; goal completion is
denied while a goal names an open task or its required steps are pending; and
the injected `# YAPA Context` and task detail output show the remaining
steps. The existing workstream final-child gate remains the required-step
mechanism for program parents.
The enforcer never steers a task that waits on a person — paused for a human
(including a pause with no recorded next actor, which defaults to a person),
tagged `needs-human` or `needs:<user>`, waiting on an open decision, or
human-gated through a spec gate or an open dependency — and when every task
remaining for an active goal is human-gated it blocks the goal at turn end so
automatic goal rounds stop instead of repeating. The goal stays blocked until
a person resolves the gate and resumes it.

## Experiments and spikes

A timeboxed spike uses `task_type: "experiment"` with:

- `hypothesis` — what the spike is testing (required once it is ready);
- `discard_criteria` — when to stop or reject it (required once it is ready);
- `outcome` — `adopt`, `reject` or `learned` (required before a done
  completion).

Intake experiments may be accepted into ready only once the hypothesis and
discard criteria are set. The outcome is recorded with `task_update` /
`task_complete` (tool field `outcome`) or `yapa task release --status closed
--outcome ...`; completion without a valid outcome is refused. Record the
outcome as a decision or finding through `learned` so the history stays
searchable.

Experiments count toward WIP and paused/blocked capacity because they use the same
agents and queues. Their closures are excluded from throughput, lead/cycle
time and rework, and they are not treated as release commitments. `task_type`
and the experiment fields are carried in task lists, JSON detail and the
`yapa flow` ledger (`task.closed` events).

## Task claims

Writes reach the remote seconds after they happen, but a status change is still an ordinary last-writer-wins write: two people could both mark the same task `in_progress` and neither would know. So setting a task to `in_progress` or `verifying` **claims** it first, through a lease on its id that is granted atomically: by the remote database, or by the direct PostgreSQL backend's coordination tables, in a shared collection, and by this machine in a local-only one (`private-*`, `local-*`, `global`) or with sync off (see [Local-only collections](#coordination-in-local-only-collections)):

- **Granted:** the status changes and is pushed at once. Teammates' task lists, session-start context and `task_next` show `claimed by you (this session) since 09:12 UTC`.
- **Refused:** someone else (or another of your own sessions) holds it. Nothing changes, and the reply names the holder and since when. For your own other session (after `--resume`, say), `task_update` with `reclaim: true` takes it over once you confirm.
- **Not shared** (a shared collection while offline or unavailable): the status changes locally and the reply says others may start it too. The claim is retried when sync is back; if someone claimed the task meanwhile, the next prompt says so.

The task document also carries a shared claim's holder, session and expiry in its `claim` metadata, synced with the task. Local views, including the DSH Session panel, read that local copy instead of asking the remote database or a remote/MCP reader; the coordination lease is still what grants and refuses a claim. The session heartbeat refreshes the carried expiry. An offline/unshared retry uses `claim_unshared`.

Completing, closing, pausing, resetting to ready or deleting the task releases the claim. Moving between `in_progress` and `verifying` keeps or renews the claim. The hooks renew this session's claims while it is active, and a claim lapses one TTL (2 h by default) after the session goes quiet. Its task then shows `no live claim` and is offered again by the ready or verification queue. If another session takes a claim over, the next prompt says so.

Claiming a task also claims its **direct blocking tasks**: if A blocks B (B depends on A), claiming B claims A as well (both tasks show in the claim list). It never claims the tasks that depend on it, so working on a child does not claim its umbrella. A prerequisite that is already in progress, closed, missing, paused, claimed elsewhere, or a parent task is left alone. The cascade is direct only, not recursive, and comes from the task's `depends_on` list. The claim is the same lease a caller would get from claiming that prerequisite directly, so an ordinary refusal does not undo the successful claim on B.

A parent task is never claimed at all: see [Parent tasks are scopes, not claims](#parent-tasks-are-scopes-not-claims).

Opt-in **WIP caps** can limit a collection's `in_progress` or `verifying` stage through `YAPA_WIP_CAPS` (for example `{"project-yapa":{"in_progress":2,"verifying":1}}`). A cap counts only the current user's live claims in that collection across sessions; other users' claims, paused tasks and program parents do not count, and renewing or reclaiming a held task does not use another slot. `task_next` omits work when the cap is full and says why. An explicit claim still succeeds with a warning in the default `YAPA_WIP_CAP_MODE=warn`; `hard` refuses it before taking a lease. Dependency-cascade claims are subject to the same cap and do not overflow it even in warn mode. When live claims cannot be read (offline or unavailable), the cap cannot be counted and the claim proceeds as an explicitly reported unshared claim.

`task_next` is the ready queue: unclaimed tasks whose next step an agent may take, best first (priority, due date, how many tasks each unblocks, age). That includes ready tasks whose dependencies are complete, unblocked intake whose definition of ready is complete and whose admission permits acceptance, lapsed in-progress reclaims, and verifying tasks an agent may perform. `parent` scopes it to one parent task's children (in DSH a session that selected a parent is scoped to it by default; `parent: ""` reads the whole collection). Paused tasks are skipped until unpaused; a ready or intake task that needs a spec check (a missing or stale `spec-check` gate) is offered, and the claim attempt runs the check. Tasks behind any other unresolved spec gate, tasks that wait on an open decision or question, and tasks that need a person (including a spec change a person must approve) are skipped, and why is reported. `queue: "verification"` narrows the queue to unclaimed, unpaused `verifying` tasks. Claiming an intake task accepts it into `ready` first, then claims it; claiming a verifying task claims it in place without leaving `verifying`. A task's `claim_scope` (soft scope such as `repo:infra`) ranks it last while something overlapping is claimed. The MCP and DSH tools' `limit` caps only the rendered ready rows; the full queue is still evaluated (including claim selection), and the "…N more" line counts what was hidden. Scripts get the same through `yapa task list|next|claim|release|show` (JSON output; exit 0 done, 3 refused, 4 not shared). To accept an intake task explicitly from the CLI, use `yapa task release ID --status ready --value ... --acceptance ... --size-hint ...`. For resources that are not tasks, use bare leases (`lease` / `yapa coord`).

**Direct Postgres coordinates too.** The direct PostgreSQL backend creates the same `leases`, `lease_log` and `counters` tables on first use, so claims and task-id allocation are coordinated across sessions and machines sharing that database. These tables are separate from the remote database's schema migrations; no remote database is required.

## Closing tasks without deleting them

Finishing work is a completion: `task_complete` (or `task_update` with `status: closed`) writes `resolution: done`, sets `completed_at`, and keeps a recurring series going.

Work that ends without being done is **closed in place** with `task_close` (`yapa_task_close` in DSH, `yapa task close` on the CLI):

| `resolution` | means | required |
|---|---|---|
| `cancelled` | it was abandoned or is no longer needed | `reason` |
| `duplicate` | another task already covers it | `duplicate_of` (the task that stays) |
| `superseded` | another task replaces it | `superseded_by` (the task that replaces it) |

Closing keeps the task in history. It sets the terminal stage (`closed`; stored as `complete` for compatibility), so older YAPA clients and every open view — `task_list`, `task_next`, `waiting` and session-start context — treat it as closed. It also records `resolution`, `closed_at`, `closed_by_session` / `closed_by_actor`, the link (`duplicate_of` / `superseded_by`), and any `close_reason` you supply. The task keeps its notes, tags, links and memories, and its claim is released. Closed tasks are hidden from `task_list` unless `include_complete` is true; listing or fetching one shows it as `closed (duplicate)` (or cancelled/superseded) with its link and reason.

Reopening a closed task with `task_update` (`status: intake` or `ready`) clears the closure fields, after which it is an ordinary open task again and follows the same acceptance and admission rules. Closing a recurring occurrence for a non-done reason creates no next occurrence; the series continues only if an open occurrence already exists after it.

Use closing instead of deleting for anything that ended for a reason. `task_delete` still permanently removes a task (in DSH it is gated by the approval prompt), but it is a last resort, not how duplicates are resolved. Close-as-duplicate is also how the capture and lifecycle helpers record a redundant task.

## Task creation dedupe

Every creation path — `task_create`/`yapa_task_create`, `task_complete` follow-ups, turn capture, and later the session supervisor — shares one duplicate check in core. Against the other **open** tasks in the same collection, a candidate matches when its normalized title is identical (case, punctuation and spacing ignored), or its title embedding is within `YAPA_CAPTURE_TASK_DEDUPE_DISTANCE` (default `0.05`) **and** the two titles share meaningful wording without differing numbers. The guard matters: "dep 0" and "dep 1", or "waits on (1)" and "(2)", have almost identical embeddings but are separate tasks; so are different cadence words and deliverables. Closed tasks never block new work, and archived copies are ignored.

Turn capture also gives the extractor up to 100 open tasks in the collection, including tasks created by other sessions, with an explicit overflow note when more exist, so it can avoid paraphrased duplicates before asking the shared guard to create anything. The guard remains the final, conservative fallback for wording the extractor did not recognize as the same work.

In DSH, capture in a subagent session does not create tasks. The subagent still captures memories; its deduplicated task candidates (up to the per-turn cap) are sent to the parent session as a YAPA notification with suggested definition-of-ready fields. The parent agent creates clear, acceptable candidates ready and leaves only genuinely uncertain ones in intake; it adds `needs-human` only when a person must act. Their provenance names the subagent, and tasks the parent creates are owned by the parent session.

When it matches, the create returns the existing task (`created: false` in the DSH/MCP result and `existing` with its id/title/match) instead of writing a copy; the tool reply says the task already exists. Pass `allow_duplicate: true` to create a genuinely separate task anyway. The check and write happen under one per-collection lock, so two sessions or processes creating the same work at the same time get one task, not two. Capture uses the same decision function before applying its per-turn cap, so known duplicates do not consume its task budget.

Creation dedupe is only the first line of defence: it catches the same work stated the same or almost the same way. Related-but-different work (the evaluation task and its "test on one feed" step) stays separate; when it turns out to be redundant, close it as a duplicate instead of deleting it.

Creation also surfaces close candidates before creating: when no strict duplicate matched, `task_create`/`yapa_task_create` looks for other open tasks whose embedding is within the loose create-time distance (default `0.65`) and that share at least two meaningful title tokens, or that are named by task id in the request, and returns them with `created: false` while creating nothing. Reuse one of them (for a flow, attach it with `task_add_dependency` from the parent) or pass `allow_duplicate: true` only for genuinely separate work. A flow can adopt an existing open task from another flow as its implementation child instead of creating a duplicate: the same task keeps its id and moves into the workstream, with its old flow identity cleared. A workflow or goal-policy instruction is never treated as a new work item.

When creation targets another workspace that this session cannot read, the duplicate check may still surface candidate titles, but the candidate cannot be read to reuse or merge. In that case pass `allow_duplicate: true`; the new task is created in the owning workspace's collection and its notes record the surfaced candidate titles as likely overlaps. Duplicate-task risk is accepted for now; losing a requirement is not. If the check itself cannot read the target, creation proceeds in the owning workspace without dropping the request.

## Workspaces, routing and access

A YAPA **workspace** is the unit of task permission and visibility; a project or repository inside it remains the unit of task definition. A workspace's collection is the one its session folder maps to (see [Configuration](configuration.md)), and a workspace may contain more than one repository: a multi-repository workspace gets per-repo worktrees inside a per-session view, and work spanning projects is represented by a workspace-level parent with per-project children.

**Ownership default and new-session instructions.** A task belongs to the workspace whose work it is (its `project-<name>` collection), not to the session's workspace. This is YAPA's default for every new session: the DSH standing rules and injected `# YAPA Context` block, the MCP server instructions and installed `CLAUDE.md`/`AGENTS.md` block, and the work skill all tell a fresh session to (1) recognize that a task is needed, (2) determine which project owns the work, and (3) create or update the task in that owning project's collection. A session does this without ad-hoc correction; cross-project reads and claims remain permission-limited.

**Create in the owning workspace.** Without an explicit `collection`, task creation (`task_create`/`yapa_task_create`), auto-capture task creation, and DSH's prompt-created change/workstream flows route the new task from the work and its references, not merely from the session's current folder:

- file paths and repositories (absolute paths, `~/...`, relative paths and repo slugs; paths under a project root map through the folder rules);
- project docs or spec paths and ordinary project names (`the YAPA project`, `project yapa`, `YAPA's docs`, `in YAPA`);
- a task or memory reference in another workspace (the referenced record's collection wins);
- an explicitly named workspace/collection or project, which wins over incidental paths. A direct workspace/collection declaration (for example "workspace `project-yapa`") is the primary owner even when background prose mentions another project; two distinct declarations are ambiguous and ask.

The chosen workspace is shown in the result (`workspace` in the structured result, "in workspace ..." in the reply). If the request points at two or more workspaces, or names a project that matches no known workspace, nothing is created: the agent asks the person which workspace to use and retries with `collection` set. A session can therefore file YAPA work in `project-yapa` from a `project-dsh` session with an explicit `collection` and full notes, value, acceptance, size_hint, source context, and likely overlaps.

**Updating an existing task.** If the owning task is readable (the same workspace, or a person-recorded `can_access` grant in `workspace-grants.json` beside the local store), read it first and merge the new requirements into its notes, acceptance and scope (or update/close/claim it normally) instead of creating a duplicate. If it is not readable, do not guess or blind-edit it: create a new task in the owning project recording the likely overlap, or leave the requirement for a session or person with access. Agents never write `workspace-grants.json`; only a person records a grant.

**Use cases and paths.** The default covers these cases explicitly:

| Case | What the session does |
|---|---|
| Session workspace owns the work | Normal create, update and claim in the session's collection. |
| Different workspace, new task | Calls `yapa_task_create` with the owning `collection`; reading that project's tasks may fail, a duplicate check may surface candidate titles only. Pass `allow_duplicate: true` when needed, record the likely overlap in the new task's notes, and proceed in the owning collection. |
| Different workspace, existing task to update/close/claim | Needs access: a session in that workspace or a standing `can_access` grant. Without it, do not blind-edit; file a new task in the owning project noting the overlap, or leave a handoff for a session/person with access. |
| Same session uncovers work for more than one project | File each task in its own project's collection; keep the current work going. |
| Owner is ambiguous | Ask the person; create nothing until answered. |
| Request explicitly names another project | Use that project's collection even though the session is elsewhere. |
| Request references a task in another workspace | Prefer that task's project (and its collection). |
| Auto-capture or flow-router creates a task/change flow | Route it to the owning project. Honor an explicit project name or task reference; if the owner cannot be determined, ask or show a notice rather than defaulting to the session workspace. Direct text/instructions requests are answers, not workstreams. |
| New session start | The injected YAPA context and standing instructions state this default; the session can file cross-project tasks without ad-hoc correction while reads/claims in other workspaces stay permissioned. |

Worked example: a session rooted in `~/projects/dsh` (workspace `project-dsh`) uncovers work on the YAPA project in `~/projects/yapa`, or a prompt names "the YAPA project", references `yapa/docs/tasks.md`, or points at a task in `project-yapa`. The session determines `project-yapa` owns the work and calls `yapa_task_create` with `collection: "project-yapa"`, a clear title, notes explaining why and what done looks like, `value`, `acceptance`, `size_hint`, and the source session/task path. Trying to list `project-yapa` from that session is refused unless a person has recorded a `can_access` grant. If the create-time duplicate check surfaces a `project-yapa` candidate title that the session cannot read, it passes `allow_duplicate: true`; the new task stays in `project-yapa` and its notes name the likely overlap. If an existing `project-yapa` task must be updated and cannot be read, the session files the requirement as a new task there (with the overlap noted) or leaves a handoff for a session/person with access instead of editing blindly or filing it in `project-dsh`. A direct request to write instructions for a new YAPA session is answered with that text, not turned into a workstream.

**See and claim only your workspace.** Task listing, search, update, audit and claiming tools, and the DSH Session panel, apply the same workspace rule: a session lists and claims tasks only in its own workspace, and naming or resolving a task in another workspace is refused. `global` is the personal collection, not a workspace. A person can record a standing access grant connecting two workspaces in the local-only `workspace-grants.json` file beside the local store; no cross-workspace grant exists by default.

**Claim-time access check.** Before a claim (`task_update` to `in_progress` or `verifying`, `task_next` with `claim: true`), YAPA resolves the worktree/view files and repository git metadata the task needs and asks the host sandbox policy whether the live session can write them. The DSH helper (`packages/dsh/src/sandbox-access.ts`) reads `ctx.sandboxPolicy.resolve({ session })` and reports write capability for the session workspace root, registered/additional writable roots, repository git metadata and platform temporary roots, resolving symlinks and missing paths through their nearest existing ancestor; where the host has no such service the capability is reported unknown rather than assumed. If the paths are writable and the workspace is permitted, the claim proceeds. If not, YAPA raises the host's real approval prompt (`ctx.approval.request`), never a task flag an agent can set, describing the workspace, the policy mode, the paths and capability result, the choice to grant this live session write access, and the warning that granting a shared `.git` directory exposes hooks and config to later git operations. Allowing once registers the required roots for that live session and records the decision in `workspace-access-decisions.json` beside the local store; rejection or cancellation leaves the task unclaimed. Session grants are live-session only and are not saved, so later sessions ask again. A person's standing workspace grant in `workspace-grants.json` records `can_access` workspace pairs and/or `writable_roots` directories and is inherited automatically by new sessions in that workspace (as are the repository git dirs of a multi-repository workspace view).

## Program parents

A workstream parent is an ordinary task with `program: true`. It is a tracker
for its child tasks, not work: `task_next` never offers it (in either the ready
or verification queue), even when its dependencies are complete. The flag is
accepted by `task_create`/`task_update` (DSH and MCP), and the flow engine sets
it on the parents it creates. Program parents stay in the task store and in
the task lists, but `yapa flow` excludes them from WIP, paused counts,
throughput, lead/cycle time, intake outcomes and rework so a long-lived
tracker cannot distort the delivery metrics.

Legacy tasks tagged `program` (from before the explicit marker) are treated
as program parents too, including workstream flow reuse, final-child gating
and the same plan/clarify handling as an explicit `program: true` parent.

### Restart verification after a verified merge

After a verified merge of a code task, YAPA adds a needs-human
restart/verification child under the task's parent. A task without a parent
gets an automatic delivery parent, so no merged change can close without the
host handoff. The child records the merge commit and exact restart
instructions; the parent cannot complete until the child is closed. A task
that is already under a parent gets the restart child alongside its siblings.

The child carries a YAPA-written structural marker (not a user-settable tag)
naming the merged task and merge commit, and that marker makes it an
operational spec-exempt gate. Gate creation is serialized per target task, so
concurrent local calls share one child and one delivery parent; a cancelled or
superseded gate does not satisfy the handoff even if it was closed out of band,
and ordinary completion, cancellation or supersession of an unverified gate is
refused. An older gate stays verifiable when the target's later merged commit
contains its merge commit. If the handoff write is missed, retrying integration or
completing the merged target repairs it first.

On DSH startup, the plugin compares the loaded YAPA build with the installed
release recorded in `~/.local/share/yapa/dsh-install-state.json`. When the
running host loads a build outside that release from a development checkout
linked into its DSH profile (the profile's `@vuldin/yapa` dependency is a
`link:` or `file:` path to the loaded package), it compares that checkout's
HEAD commit with the merge commit instead and names the checkout and commit in
the result. A linked development checkout supplies that comparison even when
the install state is missing. A restart child closes with recorded evidence
when the target task is stored as merged at the marker's commit, the child is
linked under an open parent that also covers the target, and the installed
commit or the linked checkout's HEAD contains that merge commit. A mismatch
under either comparison, a linked checkout without a readable HEAD, a stale
install, a broken marker or a missing/unreadable state with no linked
development checkout leaves the child and parent open and logs the reason,
including the open child ids; when only an installed-release match is possible,
the report also says how to refresh the install or link the development
checkout. The only required completion step is the recorded host verification.

## Parent tasks are scopes, not claims

A parent task (a program or flow parent, including a legacy task tagged
`program`) is a tracker, not a work item. This is YAPA's default in every
project; no project spec needs to restate it.

- **Never claimed.** Setting a parent to `in_progress` or `verifying` is
  refused with a message saying to select it as a scope instead, and nothing
  is written. Claiming other work never claims a parent (the dependency
  cascade skips parents), and selecting a parent claims none of its children.
- **Selected as a scope.** A session selects a parent (in DSH, a prompt that
  names it with a continuation cue such as "work on vuldin-269", starting it
  from the Session panel's task card, or a new workstream). In DSH this links the parent to the session's goal (the stable
  pointer goal described below) and scopes the session's `yapa_task_next` to
  the parent's children. With MCP tools and the CLI, pass `parent` /
  `--parent` to `task_next`.
- **Shared.** Selecting a parent is not exclusive. Several sessions may select
  the same parent and work its children at the same time. Each child is
  claimed on its own, one session per child, and each session's scoped queue
  offers only the parent's open, workable children that no other session
  holds. When work starts (a file-changing tool) under a parent scope, the
  claim gate claims the next such child rather than the parent.
- **Children cover the parent.** A parent's children are its direct
  `depends_on` tasks, and together they must cover all of its acceptance, so
  that "every child is closed" means "the parent is done". When a parent is
  selected, the session is shown its acceptance and child count and asked to
  add a child for any part no child covers; a parent with no children is
  called out and never completes on its own.
- **Continuing.** When a session completes or closes a child, the reply names
  the next open child nobody holds. When the remaining children are held by
  other sessions, or cannot be taken (blocked, needs a person, waiting on a
  dependency), the reply lists them and says the parent is not finished; they
  are not skipped silently.
- **Completing.** When every child is closed, whichever session closes the
  last one, the parent completes as done on its own. Each child completed as
  done must carry recorded evidence (otherwise the parent stays open and the
  reply names the children missing it), and at least one child must be done
  (a parent whose children were all cancelled stays open). The parent's
  evidence is the record of its children: each child's id, resolution and
  evidence or close reason. Because a parent is never claimed, it has no
  verification lane of its own; its children's verified evidence satisfies
  strict verification. A parent that is itself a child completes its own
  parent the same way.
- **Goals end with the parent.** In DSH, every session whose goal points at
  the parent completes that goal on its next step after the parent completes,
  and its scope is released.

Claude Code has no host goal API, so there the parent is the session's
supervised task and scope (it is not claimed), and continuation is driven by
the tool replies above rather than by a goal.

A parent made by hand (`program: true`, not created as a workstream flow, and
without documentation/tests/verification children) is a plain parent: it has
no brief to clarify and no required final children, since its own children
carry their docs and tests. The injected Active flow context shows it as the
session's scope with its children; a workstream flow keeps its brief, phases
and final children as described below.

## Workstream flows

Core can create and maintain a workstream flow so the parent/child structure
does not have to be assembled by hand. `ensureWorkstreamFlow` creates (or, by
key, reuses) a `program: true` parent with `flow_kind: "workstream"` and
creates the required final children: documentation, tests and verification.
Each final child is an ordinary task with `flow_role` and generated
definition-of-ready fields; the parent depends on all of them, and the
verification child additionally depends on documentation and tests. The
parent starts in the `plan` phase, where the final children are not pullable.

A new workstream starts in `clarify` instead when its brief is incomplete.
The brief (`flow_brief`) records six fields: outcome, acceptance, non_goals,
constraints, access and human-only actions. The flow router's classifier
supplies what the request states; YAPA asks the user only for the missing
fields, one question at a time. Each question is a host question card with
optional suggested answers rendered as a multiple-choice list, the
recommended answer first and labelled "(Recommended)", and the host's
free-text answer field; the suggestions never duplicate the host's own
free-text option. Each question
states that it is part of generating the parent task and includes the parent's
id/title and the plan details already known (outcome, acceptance, non-goals and
any other collected brief fields), so the answer is given with the plan in
view. The next missing question is shown after the previous answer. A skipped
or empty answer fills an explicit safe default for that field instead of
dead-ending the flow, and a later answer replaces the default. Then
`extractFlowBriefAnswers`/`updateWorkstreamBrief` merge the answers and move
the flow to `plan` once all are present. Answers are consumed from either a
normal direct message or an `ask_user_question` question card: a successful
card result is applied immediately by the flow router's `tools/result`
listener, a timed-mode answer arriving as a `user-question-reply` message is
consumed in the same way, and on the next pre-step the router also recovers an
already-given card result or timed reply from the session history, so the user
never has to answer the same clarification twice. Only cards whose question
ids are the missing brief field names (the injector asks YAPA to use them) or
whose question text contains YAPA's canonical brief question are treated as
clarify answers; unrelated cards are ignored. Until then file/shell mutations
are refused and implementation children cannot be attached. This keeps vague parent requests from turning into guessed,
unfinishable work while still allowing a fully specified request to proceed
without a questionnaire. If a clarify-phase message yields no brief answers,
it still goes through normal ask classification, so an unrelated new request
is not swallowed while clarification is pending.

Implementation children are added with `attachImplementationChild`. That adds
the parent → child dependency and also makes every final child depend on the
new implementation child, so the final documentation/tests/verification work
cannot run before the implementation it must cover; the first implementation
child moves the parent to the `execute` phase. Attaching is idempotent and
refuses a cycle or a final child used as implementation. Existing flow parents
can be read with `getWorkstreamFlow`, and a task's workstream parents are
available with `workstreamParentsOfTask`.

While the parent is in `clarify` or `plan`, `task_next` skips its final-role
children with the reason `waiting on flow plan or clarification`. Completing a program/workstream parent as
done is refused while any of its `depends_on` children is still open. An
ordinary task completed with open dependencies gets a dependency warning;
`YAPA_TASK_DEPENDENCY_STRICT=true` turns that into a refusal (see
[Configuration](configuration.md)). Non-done closures (cancelled, duplicate,
superseded) are not blocked by this gate.

Tasks discovered while work progresses can join the flow automatically. The
turn extractor receives the active workstream in its work context and marks a
new follow-up task or supervisor work item `flow_required` only when it is
needed for the flow parent's outcome/acceptance. Required items created by
capture or the supervisor are attached with `attachImplementationChild`;
optional items stay standalone. A required child added after the final
documentation/tests/verification pass completed reopens those completed final
children so they cover the new work. Existing-task dedupe leaves the existing
task alone unless the flow explicitly adopts it; adoption of an existing open
task from another flow moves that task into the workstream and clears its old
flow identity. Attachment refuses cycles and a closed flow parent. `flow_required` is the extractor's
judgement, not a proof; a wrongly marked task can cause a final pass to be
redone, so the expected-done checks still apply. While a flow is still in
`clarify`, discovered tasks stay standalone until the brief is complete and
attachment is allowed again.

Automatic attachment is forward-looking: a proposal created by capture before
or outside an active flow is not retroactively closed or linked merely because
later work resolves the same subject. Such a proposal stays in intake until a
reconciliation pass verifies it with concrete evidence (`yapa-reconcile`, the
`cleanup:reconcile` queue item); a later change is a clue, not proof that the
original task's acceptance was satisfied. This is why old flow follow-ups can
outlive the flow that spawned the issue they describe.

In DSH the flow is also enforced during the session. The flow router creates
the flow before the model step; the injector shows the active workstream
(phase, required final children and next action) every step; while the parent
is in `plan` a tool gate denies file-mutating tools and shell/command tools
(read-only and YAPA task tools remain available). Adding a dependency from a
workstream parent with `yapa_task_add_dependency` (DSH/MCP) uses
`attachImplementationChild`, so the planning child is wired to the final
children and moves the flow to `execute` in one step. At turn end,
`agent/turn-stopping` steers back to ready or still-open flow work, at most
twice per session turn, so the flow cannot loop forever. It does not steer to
a task waiting on a person; when all work remaining for the session's active
goal is human-gated, it blocks that goal instead, stopping automatic
continuation until a person resolves the gate and resumes the goal.

When a session works a workstream, its active flow parent is the canonical
session task: the task supervisor adopts that parent as the session's scope
instead of creating a duplicate session umbrella. It does not claim the
parent; the session claims the parent's children one at a time.

Choosing/working a flow parent (for example a prompt naming the parent with a
continuation cue) or creating a workstream flow selects the parent as the
session's scope and arms a DSH goal whose objective is the stable pointer to
that parent. An
already active/armed goal for the same flow is reused, a disarmed same-flow
goal is resumed, and a paused/blocked one resumes when the parent is selected.
An unrelated active goal is never replaced (a notice says so); a completed
goal can be replaced. A flow still in `clarify` waits to arm the goal until
the brief is complete.

Goal completion is gated as well: an `update_goal` with action `complete`
whose current objective names a workstream parent (or one of its children) is
refused while that parent or any required child is still open. Close the
remaining children with evidence first; the parent completes with the last one. A stable flow pointer that cannot
be resolved to its parent is refused rather than silently allowed.

## Ask classification and change flows

`classifyFlowRequest` sends a direct human prompt through the auxiliary LLM
and returns `answer`, `change` or `workstream`, with a title, value,
acceptance, size hint and optional non-goals for the two work kinds. An
answer creates nothing; a change is one durable ready task
(`ensureChangeFlow`, `flow_kind: "change"`); a workstream goes through
`ensureWorkstreamFlow`. A new flow is routed to the workspace that owns the
work — from paths/repos, project docs/spec, task or memory references and an
explicitly named project, not the session folder — and an ambiguous or unknown
owner creates nothing and leaves a notice. The DSH flow router calls this before the model step,
before the YAPA context is assembled: the direct prompt is classified, the
flow is created or reused by a key tied to the session and prompt message, and
the session records the active flow (`## Active flow` in the next injected
context). Classification failure fails open (the step proceeds with no flow),
surfaces a visible flow notice, and a flow is never duplicated when the same
prompt is processed again. After a restart the session's active flow is
restored from its durable flow key, and the classifier receives it as context.
Direct requests for text or instructions to hand off (for example instructions
for a new session) are answers: the assistant produces that text directly, and
a deterministic guard (`isDirectTextRequest`) plus the classifier prompt keep
them from becoming a change or a workstream parent with documentation, tests
and verification children. The classifier prompt also treats an idea, candidate
or scope detail added to an active flow as a continuation of that flow, not a
new task.
Workflow and goal-policy instructions — rules for how to prioritize, pick,
skip, claim, release or update tasks — are answers, not new deliverables. A
conservative deterministic guard (`isWorkflowInstruction`) leaves them out of
the classifier, and the flow router creates no task and keeps the current
active flow unchanged. The classifier also receives an active goal's
objective as context, and its prompt tells it that rules for carrying out the
goal are not new tasks.

## Task notes

A task title names the work; its notes must tell a future reader why the work exists. Task creation asks for the concrete problem or decision that prompted it, the context or constraints needed to act on it, and what done looks like (for example, the evidence to collect). Auto-capture gives the extractor the same guidance for extracted tasks and work items, and also links each captured task to the memories from that turn; the DSH task supervisor records the starting user request on an umbrella task.

The Session panel's task card shows those notes, the definition-of-ready fields (value, acceptance, size_hint, non_goals), experiment fields (hypothesis, discard criteria), any fields still missing for an intake task (normally none for newly created intake rows), the origin session's title, readable titles and statuses for linked tasks/blockers, and the readable content of memories the task links to or waits on, not just ids, so a task can be understood and decided without the conversation that created it.

Each task row's task ID is a button that opens the task card, and the card carries the actions. It shows the active spec revision, the task's spec check, its gate and next actor, and any spec-change batch or request; a failed spec read is shown as a named spec-unavailable state (not "no spec"), and a pre-spec pending task is marked legacy. An intake task can be moved directly from the card: **Move to ready** accepts it into `ready` in one decision when its current spec check admits and its definition of ready is complete (missing fields are listed; when a spec gate blocks admission, the gate and reason are shown and this action is not offered), **Reject** closes it as cancelled with the reason "Rejected at task review", and **Close** dismisses the card without changing it. **Edit in session** and **Edit in new session** send a refinement prompt: the agent helps edit the task's details and fills missing or unclear definition-of-ready answers in one pass with a recommended answer for each, writes confirmed changes while keeping the task in intake, shows the updated details, and stops. It does not ask for acceptance or rejection, move the task to ready, or start work; the user makes that single decision from the card once the details are ready. A ready task whose check is missing, stale or non-admitting can still be started: the start attempt runs a fresh check and refuses it if the task cannot be admitted. A ready task behind a person gate (including a spec-change gate) is shown with that gate and is not offered a start action. An unclaimed verifying task under Ready for agent offers Start, which claims it in place without leaving verifying; a verifying task under Needs a person is not offered Start. The start route refuses any task the shared classification puts under Needs a person. A spec-change batch or legacy request task instead opens on a scrollable pop-up: a batch lists its open change items (clauses, goal, detail, waiting tasks), and the review brief (goal plus generation detail) is editable in a field saved with the brief version it started from — a stale save is refused with the current version and text and the edit is kept, and another drafting owner is named — with **View Diff** and **Cancel**. Editing the text saves it on the task (a versioned write for a batch). For a batch, View Diff applies its generated clause edits to the active project or baseline spec with no agent run (a missing or non-applicable edit is refused with its reason); a legacy request may ask this session's agent to propose it. It then displays only the changed sections with their before/after clause diffs and additions and removals marked (or only the changed hunks with surrounding context when the proposal changes text outside clauses), with Approve and Reject and a stale-proposal warning when a project request's active revision moved. Cancel closes the pop-up without generating a diff. **Edit spec manually** remains a secondary path for a project target; it shows a live changed-hunk diff preview while editing and submits to the human-only approval form (which loads the active spec and requires the expected revision and evidence). A baseline request card uses baseline wording, hides manual project-spec editing, and its Approve records a human baseline approval instead of publishing a project revision. When the composer proposal dock already shows the same proposal, the task card suppresses its duplicate diff. The card does not offer an ordinary start action, and no agent tool can submit that approval.

The Session panel's task area shows, in order:

1. **Claimed by this session**: this session's own claims.
2. **Needs a person** (collapsed): open tasks that a person must move: paused tasks with a person next (or with no recorded next actor, which defaults to a person), tasks tagged `needs-human` or `needs:<user>`, tasks waiting on an open decision or question, tasks behind a spec gate whose next actor is a person, a spec change that a person must approve, or an open spec-change request awaiting approval. A task blocked by one of these through an open dependency chain also belongs here, so an agent cannot be handed work that is waiting on a person.
3. **Ready for agent** (collapsed): every other unclaimed visible open task, where the agent is the next actor — accepting intake, claiming or doing the work, verifying it when an agent may verify, or clearing an agent-side gate or dependency. A task the agent cannot claim yet stays here and names the agent-side condition it waits for. A task tagged `auto` shows an **auto** badge here so unattended work is identifiable; acceptance and verification need a person only where the spec must change or the active spec otherwise requires that person's approval.

The two lists hold every visible unclaimed open task, ranked by priority, then due date, then age, and are the same in every session; the Host returns each 15 entries per page. Each task row shows its lifecycle stage beside the task id: four open-stage marks for intake, ready, in progress and verifying, with the current stage filled. The ready list consumes the same classification as `task_next`, so a human-blocked task or an open spec-change request never appears as Ready for agent; a waiting Ready for agent row names why the queue does not offer it yet. A parent (program) task is a tracker, not work, and is not counted toward a list's task total. It is listed under Needs a person when it itself needs a person; otherwise, when one or more of its children are Ready for agent, it is one entry in Ready for agent with those children indented under it; with no agent-work child it follows its children's next actor or, when it has no visible child, stands in Ready for agent. A parent nested under another parent always has its own entry. A child shown without its parent carries an **Under …** reference whose parent label is `<parent-id>: <parent-title>` (for example, `Under vuldin-1218: Migrate spec change tasks…`), with the parent ID first so a truncated title never hides it. A child this session has claimed is listed under Claimed by this session, not in its parent's tree. Every parent and child has its own clickable task ID and task card.

If the wait lookup or the shared ready classification cannot be read, the panel keeps the claimed tasks but replaces the two lists with an unavailable notice instead of guessing who acts next.

## Automatic task supervision

Both hosts run a task supervisor for each session: the DSH plugin when tasks are enabled (the `yapa` row's `tasksEnabled` setting, default on), and the Claude Code hooks through `UserPromptSubmit`, `PostToolUse`, `Stop` and `SessionEnd`. It does not wait for the agent to remember the task tools:

- **Claim before work.** Agents never have to remember to claim: claiming follows from the work. Before a file-changing tool runs (edit, write, patch), or a shell command that records or publishes work (`git commit`, `push`, `merge`, `rebase`, `cherry-pick`, `tag`, `revert`, `reset`, `stash push/pop`, `gh pr create/merge`; read-only commands such as `git status`, `git diff` or a test run are never gated), YAPA claims the session's task through the normal path (intake, definition of ready and the claim-time spec check; nothing is bypassed): the session's primary task, its active workstream parent, a task its goal or the prompt names, or the task the agent created this turn. Creating a task is not starting it: a task is claimed when work starts on it, so follow-ups created after the work, or in an earlier turn, are never claimed by guess. In a project with an active spec, when no admissible task can be claimed the tool is denied by default; the denial says why and names any task the session created or how to claim one. `YAPA_CLAIM_GATE=warn` explicitly lets the tool run with one warning per turn instead, and `YAPA_CLAIM_GATE=off` disables the gate ([Configuration](configuration.md)). DSH and Claude Code enforce the same core decision: DSH at `tools/pre-execute` (warnings attach to the tool result through `tools/post-execute`), Claude Code at `PreToolUse` (warnings through `PostToolUse`).
- **Project rules before work.** In DSH and Claude Code (the hosts with hooks), YAPA evaluates the project's `yapa-rules` path rules before file edits and before git commit or push. A `block` violation denies the call with the rule id and reason; a `warn` violation adds a warning to the tool result. Read-only tools and ordinary test or build commands are not gated. Command and pull-request rules stay at integration; hosts without hooks rely on the integration gate. A bounded summary of the active rules is injected into the session context.
- **Completing claims too.** An agent that completes a task it never claimed gets it claimed for its session first, through the same path, and the reply says the work was not claimed while it was worked (a refused claim is reported, and the completion goes on). Closing a task also ends a lease one of your other sessions still held on it, and replies name a holder's full session id.
- **A session task exists.** A goal that names a task, or a parent, makes that task the session's task. Otherwise the first ready task the agent creates in a turn is the session's candidate, unless the agent files several tasks in that turn: a batch is a plan or backlog, and none of it is claimed by guess. The candidate becomes the session task when work starts in that turn (a file-changing tool, a todo list or a goal), not on creation, and it expires with the turn. After a process restart it first resumes the session's existing live claim: if exactly one in-progress task is still claimed by this session, that task becomes the session task again — no prompt wording needs to match it. Otherwise it adopts an existing open task from a direct human prompt only when either (a) the prompt names a task id together with a continuation cue such as continue/resume/work on, or (b) without an id, one task is a very strong semantic match — embedding distance under 0.35 and at least 0.20 ahead of the runner-up. A bare mention of a task id (for example, a question about it) is not adoption, and a prompt that names task ids is never matched semantically to some other task. If an active workstream flow parent exists (the flow router's active flow, a goal naming it, or the primary task's parent) it is adopted and claimed instead of creating a session umbrella (see [Workstream flows](#workstream-flows)). Otherwise, if there is no adopted or agent-created task, a todo list with at least one active (`in_progress`/`pending`) item or a created goal creates an umbrella/session task and claims it. It is titled from the goal, else the person's request, else the active todo item; a short status or acknowledgement message ("restarted DSH", "proceed") never names it. A fully completed todo list never starts a new umbrella after the agent's own task has closed. It never creates an umbrella merely from a mutating tool; a session with no plan still gets work-item tasks from turn capture.
- **Real work is claimed.** The session's primary task is claimed for the session when work begins; a mutating tool, todo list, goal or agent task update is the signal, and a prompt-matched task is claimed as soon as the match is made. When the primary task is explicitly moved to a non-active stage (intake/ready/closed), or paused, or completed/closed/deleted through the task tools, the supervisor drops its in-memory primary, so a later work signal does not re-claim it. The current active task and its claim are injected into the next prompt's YAPA context.
- **The ledger is filled from the turn.** The same per-turn auxiliary call that extracts memories and follow-ups now also returns work items: done, in progress or planned, with a certainty flag and a short evidence note. It receives the session's goal (in DSH), latest todo list, this turn's tool activity, session-relevant tasks (ones it created, tasks it holds a claim on, the adopted primary, and spec-change batch/request tasks the session created or worked through the spec-change tools), recently closed session tasks, and all open tasks in the collection (including other sessions' tasks) so it can avoid duplicate follow-ups across sessions. Closed tasks are marked `(CLOSED)` so the extractor treats them as already-recorded history and does not create a duplicate ledger task for the same work. The supervisor applies these in core:
  - in-progress work on an owned ready task is claimed by the session; an owned intake task is first accepted through intake and spec admission and claimed only if admitted (otherwise it stays in intake with its gate); new in-progress work is created, accepted the same way and claimed, while planned work stays in intake;
  - work marked done **and certain** is closed as done, with the evidence recorded as the close reason; an owned intake task is closed this way only after it is admitted, and completed work with no task becomes a closed ledger task (tagged `supervisor` and `ledger`), recorded without spec admission so it cannot add spec gates or spec-change items;
  - work marked done without certainty stays open and claimed for verification, with a verification note;
  - planned work becomes an intake task and is not claimed.
  It mutates tasks this session owns (`created_by_session`) and an existing task it explicitly adopted from the prompt (the matched primary), which is presented to the extractor as a session task; a matching task that was not adopted is left alone. It never deletes.
  The primary task is marked in that context, and the extractor returns a separate verdict for it (`done`, `certain`, `evidence`). A certain `done` closes the primary task itself, even when the turn's deliverable work items are sealed into separate ledger tasks; a doubtful verdict leaves it open.
  Creating a task, editing its notes, acceptance, tags or dependencies, linking tasks or making journal entries is bookkeeping, not completion evidence. When the turn's only tool activity is that bookkeeping, turn capture records no supervisor work — so no work-ledger task is created — and does not close the primary, including a primary created in an earlier turn. Follow-up tasks the extractor finds in the turn's prose are still captured normally. A task created during the current turn is not auto-closed by that turn's work items or primary verdict even when other work happened. An explicit close or later evidence can still close it.
  An explicit `update_goal {action: complete}` is an intentional close: it closes the primary task, including one created in the same turn. It is a goal-completion signal, not creation bookkeeping.
- **Session end releases claims.** When the session ends, tasks the supervisor (or this session) left in progress are returned to ready with a note that the session ended, and the claim is released. Unfinished work therefore stays in the ready queue (or in intake, if it was intake) instead of dangling as `in_progress`.

In Claude Code, `PostToolUse` observes `TodoWrite`, mutating or shell tools, and YAPA task tools. A non-empty todo list with an active item creates and claims a supervisor umbrella when there is no primary task; an agent-created or selected task becomes the primary and is claimed on the next real work tool. `UserPromptSubmit` resumes a session's existing live claim, adopts a task named with a continuation cue or one strong semantic match, and injects the active task into the prompt context. The `Stop` hook passes the turn context (todos, this turn's tool activity, owned/primary/recently closed session tasks, and the active workstream flow when known) to the shared core capture, which adds all open collection tasks and applies the extractor's work items through `applyWorkItems`. `SessionEnd` releases the session's claims and returns unfinished supervisor-owned work to ready. There is no created-goal signal or active flow-router state in Claude Code; flow adoption uses a workstream parent named in the prompt or reached from the primary task.

The supervisor fails open: capture and follow-up work continue when the aux call or a task write fails. Turn off tasks and the supervisor together with the DSH row's `tasksEnabled: false`; existing task data is preserved, and the task tools, skills and schedules are not advertised while it is off. In Claude Code, `YAPA_RESPONSE_CAPTURE=false` turns off turn extraction and work-item application; the prompt/tool/claim part of the supervisor still runs in the hooks.

## Task-backlog reconciliation

The supervisor reacts to work in a session; it does not audit old open tasks. Reconciliation verifies the backlog against the current repository, tests and git history, and closes a task only with evidence.

- `task_next` offers a claimable `cleanup:reconcile` item when open tasks that are not claimed have never been reviewed, or were last reviewed more than `TASK_RECONCILE_AGE_DAYS` (default 14) days ago. This includes `in_progress` tasks whose claim has lapsed (the same lapsed rule `task_next` uses for the ready queue); a task with a live claim is left alone. The item carries a batch of up to `TASK_RECONCILE_BATCH` (default 10) task ids, oldest review first. The DSH `yapa_task_next` tool can target it with `cleanup_key: "cleanup:reconcile"`; without a key it is offered when nothing is ready, after triage.
- The `yapa-reconcile` skill is the procedure: read each task, verify what actually happened in the code, tests and git history, close only with concrete evidence (`task_complete` for done, `task_close` with resolution + link/reason for duplicate/superseded/cancelled), and leave doubtful or waiting tasks open (recording a decision or `needs-human` when a person must act). A named task that is `in_progress` has a lapsed claim: a still-wanted task is returned to `ready` (releasing the stale claim) unless the update reports someone now holds it. When the run is an automated weekly audit or the user asks to drain the backlog, the skill repeats the claim for the next batch while one is offered, up to three batches per run.
- Every inspected task is marked reviewed, including tasks left open: `yapa_task_update` with `reviewed: true` stores `reviewed_at` (epoch seconds) and an optional `verified_commit`. Recently reviewed tasks leave the candidate batch until they age out again. Never delete a task during reconciliation.
- In DSH, when tasks are enabled, a direct human message in a project workspace with open tasks ensures a weekly schedule exists for that collection (`YAPA task reconciliation: <collection>`; Mondays 09:00 local, targeting a new session in that workspace). The scheduled prompt starts with a task-accuracy audit, then tells the fresh session to use the skill and drain up to three `cleanup:reconcile` batches (a session renews its own cleanup lease for the next batch, bounded by the lease's original TTL and heartbeat age, not extending its deadline), stopping when none remain. It saves the audit summary and what it closed or left tracked to `.cache/task-audit-<collection>-<date>.md`; an active schedule for the collection is reused, and its stored prompt is refreshed when the wording changes. Set `tasksEnabled: false` to turn task features off; existing YAPA schedules must be paused or removed manually, and without the schedule service only the claimable item and skill remain.

### Task-accuracy audit

`yapa task audit --collection C --md` (MCP `task_audit`, DSH `yapa_task_audit`) is a read-only snapshot of the drift classes that make a backlog hard to trust:

- intake: count, oldest age and how many are unreviewed;
- open tasks overdue for review: last reviewed before the cutoff, or never reviewed and created/updated before it;
- ready/active tasks (not intake, not program parents) missing definition-of-ready fields;
- duplicate open titles (case and punctuation normalized);
- open tasks whose `depends_on` or `blocks` names a task that does not exist;
- decision-like titles (`Decide…`, `Choose…`, `Review whether…`) — a review hint to verify, not proof.

The report lists the task ids behind every count; `needs_attention` is true when any drift class has an item (review hints are reported separately and do not set it). Upcoming recurring occurrences that have not opened yet are outside the audited open set, so their readiness, review age and references are checked when they open rather than while they are parked; this also keeps a future occurrence from being reported as dangling before it is active. The weekly flow review runs the audit and saves its report, and the weekly DSH reconciliation session records `.cache/task-audit-<collection>-<date>.md`. Together they are the ongoing verification that automatic task maintenance is keeping the backlog accurate without manual cleanup.

## Recurring tasks

A task with a `recurrence_pattern` (`daily`, `weekly`, `monthly`, `quarterly` or `yearly`) repeats. Completing an occurrence creates the next one:

```
task_create  title: "file the quarterly report", recurrence_pattern: "quarterly", due: "March 31", notes: "figures, review, archive"
task_create  title: "set up the review", recurrence_pattern: "weekly", recurrence_interval: 2          # every two weeks, from today
task_complete id: alex-41
→ Completed task alex-41 → regenerated as alex-57 (recurring), due Wed, Jun 30, opens Wed, Jun 16
```

**The calendar slot is kept.** The first occurrence's due date is the series' anchor (`recurrence_anchor`), and the slots are the anchor plus k × `recurrence_interval` periods. Each occurrence remembers the slot it was scheduled for (`recurrence_slot`); moving its due date doesn't change that. The next occurrence is due at the first slot after the later of this occurrence's slot and now:
- Completed on time or early, the next one takes the following slot.
- Completed late, the series doesn't shift: a monthly task due on the 15th and done on the 20th comes back on the 15th of next month. Periods missed entirely are skipped, not piled up as overdue copies.
- Postponed, it still counts from its slot: a weekly review scheduled for Monday the 8th, moved to Wednesday the 10th and done that day, is followed by Monday the 15th. Moved past its next slot instead, to the 17th, and done then, it is followed by Monday the 22nd.
- Months, quarters and years count from the anchor's day of the month, clamped to the end of shorter months: a monthly series anchored on January 31 is due February 28 (29 in a leap year), March 31, April 30. The time of day is kept in the series' time zone (`recurrence_tz`, the zone of the machine that set the series up, kept when the series is re-anchored), across DST changes, so a teammate completing or changing it from another zone doesn't shift it.
- With no due date, a recurring task is due today, and today is its anchor.

**Upcoming occurrences stay out of the way.** An occurrence opens `lead_days` before the day it is due, at the start of that day; until then it is *upcoming*. `lead_days` defaults by pattern: daily 0 (open on its due day), weekly 2, monthly 7, quarterly 14, yearly 30. The default ignores the interval: a task every two months still opens 7 days ahead; pass `lead_days` to change it. Upcoming tasks are left out of `task_list`, session start and prompt context, the standup, `task_next` and `waiting`; the dashboard resource lists them under "Upcoming (7 days)" once they are due within a week. `task_list` says how many it left out; `include_upcoming: true` (`yapa task list --include-upcoming`) lists them with their due date and the day they open. The opening time is stored as `opens_at` whenever the due date or lead time is written, so a new `lead_days` takes effect at once, and the remote MCP server uses the same time. For a task without one (written by an older YAPA), the remote assumes an end-of-day due.

**Everyone sharing a collection should be on 1.19 or later before using the new patterns.** YAPA 1.18 and earlier completes a recurring task with its own, older rules: it only knows daily, weekly and monthly (a quarterly or yearly task it completes comes back due the same day), and it drops the interval, anchor, slot, lead time and series notes, so "every 2 weeks" comes back as plain weekly, without the template. Once 1.19 completes the next occurrence, the series picks up its pattern again from that occurrence's due date, but the interval and template are gone.

**Notes.** `recurrence_notes` is the series template: the notes as they were when recurrence was set. Each new occurrence starts with the template, not with what was added to the last one, so a closing note stays with the occurrence it was written on. `task_update` with `notes` changes only the current occurrence; `series_notes` replaces the template. A series created before 1.19 has no template: its next occurrence starts from the last one's notes, which become the template from then on.

**Links.** Every occurrence carries `recurrence_series` (the id of the series' first task) and, after the first, `previous_occurrence` (the one completed before it). A completed occurrence records `next_occurrence`, the one its completion created. `task_list` with an `id` shows all three.

**Each occurrence gets one successor**, made when it closes as done: the successor is created first, then the completion is written. Its link back, `previous_occurrence`, is what counts; `next_occurrence` on the completed task is a pointer for reading.
- If the successor can't be created (the store is unavailable, say), nothing is written: the task stays open and completing it again is safe.
- If it was created but the completion couldn't be written, completing again finds it and creates no second one.
- On one machine an occurrence gets one successor: two sessions completing it at once create one, and reopening it and completing it again finds the one it has (also after sync re-keys either task). Two machines that complete the same shared occurrence before syncing can each create one; delete the extra.
- A task that is already closed never gets a successor, so a deleted successor stays deleted.
- When sync re-keys a task, the links and series id of your own tasks next to it in the collection follow the new id (pulled tasks naming the old id point at the remote task that has it and are left alone). A neighbour that can't be rewritten is logged and keeps a stale link.
- Occurrences completed before 1.19 aren't linked to their successors: reopening and completing one again can create a second occurrence (delete the extra).
- When the successor already existed, the reply says `next occurrence X (already created)` instead of "regenerated".

Only the series' open occurrence (its latest one that is not closed) takes series changes: on any other, including an older one that was reopened, `task_update` with a series parameter is refused and names the open one. Reopening a closed occurrence with no open one after it makes it the open one.

**Changing a series** with `task_update`:
- `recurrence_pattern` makes a plain task recurring, or changes the period. Either way the series is re-anchored at the task's due date (today if it has none). A new pattern resets `recurrence_interval` to 1 and `lead_days` to the pattern's default unless you pass them.
- `recurrence_interval` re-anchors at the due date too; `lead_days` alone only changes when occurrences open.
- Changing just `due` moves this occurrence, not its slot: moved a few days earlier or later and completed, it is followed by the slot after the one it was scheduled for. To move the whole series, pass the pattern again with the new `due`.
- A change to `recurrence_interval`, `lead_days` or `series_notes` on a recurring task with no due date (one from before 1.19) gives it today as its due date and anchor.
- `status: closed` completes the task as `task_complete` does, with the other fields written first, so the series goes on.
- `is_recurring: false` stops the series too; `is_recurring: true` starts it again on the task's own pattern (refused when it has none).
- `recurrence_pattern: "none"` stops the series: the task stays, and completing it creates no next occurrence. It can't be combined with `recurrence_interval`, `lead_days` or `series_notes`. A recurring task can't lose its due date; stop the series first.
- An update that would be refused writes nothing: no claim is taken and no `decision_needed` human-decision task or audit decision memory is created or changed.
- Deleting an occurrence (`task_delete`) ends the series, since nothing is left to complete. Closing one for a non-done reason creates no successor either; the series continues only if an open occurrence already exists after it.

## Coordination in local-only collections

`private-*`, `local-*` and `global` never leave your machine, and every collection stays local while sync is off. Coordination works there too, served by this machine instead of the remote database, with the same rules and answers:

- **Claims** (`task_update` to `in_progress`, `task_next` with `claim`, `yapa task claim`): a second session is refused with the holder and since when, and a claim that lapsed is offered again by `task_next`.
- **Leases** (`lease`, `yapa coord acquire|heartbeat|release|list`): keys, scope overlap, TTLs, reclaim and takeovers behave as on the remote database. The hooks renew this session's local leases too.
- **Counters** (`counter_next`, `yapa coord counter-next`) never hand out a value twice, and **task ids** never repeat between sessions on this machine, online or not.

The state lives in `~/.local/share/yapa/coord/` (`YAPA_LOCAL_COORD_DIR`), one small file per collection, changed under a lock file that every YAPA process on the machine respects. A grant from this machine says `(this machine)`; `yapa coord` adds `"local": true` to its JSON. Shared collections with sync on still go to the remote database, and when it can't be reached their claims are "not shared", because a teammate may hold the work.

Turning sync on or off moves shared collections between the two: a lease taken on this machine while sync was off isn't known to the remote database after you turn sync on (and the reverse), so finish or release claims before switching. An `in_progress` task with no claim on record (one started before 1.10, or by an older YAPA process still running) is offered again only after it has been untouched for two hours.

## Findings, decisions and what waits on people

A memory can say what kind of knowledge it holds, so it can be listed, waited on and kept current:

| `kind` | statuses | for |
|---|---|---|
| `finding` | open, resolved (with a `disposition`: decision, task, limitation, or no-action and a reason) | a result, root cause, retraction or trap |
| `decision` | needed, proposed, accepted, superseded, rejected | a choice; `needed` (with `options`, a `recommendation` and the `owner` who decides) is one only a person can make |
| `limitation` | open, mitigated, accepted, closed (with `exit_criteria`) | something that can't be done yet |
| `question` | open, answered (with the `owner` who must answer) | a question for a person or another team |
| `idea` | proposed, adopted, dropped | a change nobody has committed to |

They are created and kept current in the normal course of work:
- **When work closes.** `task_complete` takes `learned` (typed memories linked to the task) and `follow_ups` (new tasks); the reply says when nothing was recorded. `task_update` with `decision_needed` records a choice only a person can make as a human-decision task carrying the question, `options`, `recommendation` and `owner`: YAPA creates or reuses that task (tagged `needs-human`, so the ready queue never offers it), the task keeps its stage and depends on it, and the needed decision memory stays the audit record. A ready task is skipped by `task_next` while its decision task is open, then offered again by itself once the task is completed. A task that waits on a needed decision memory — including one that background capture or the supervisor linked to several tasks — is migrated to depend on a single decision task for that decision; a spec conflict's explicit human-decision gate keeps its memory target. The decision task is exempt from spec admission and code lifecycle steps; only verification applies when it is completed.
- **After each turn** (`response_capture`, on by default; always on in DSH). The aux model types what it captures (a finding only when someone must still act on it: a result that is simply known now, a fix that was made or an observation is stored as an ordinary memory tagged `finding`, so an open finding always means someone must act), and it judges the open decisions (human-decision tasks as well as decision memories), questions and findings the turn touches (those the session's task waits on or recorded, and those near the turn). When the person chose, answered or settled one, it is updated with a dated note, and the judge has to quote the words of the turn that settle it. For a human-decision task the choice is also recorded on its audit memory and the task is completed, so blocked work can proceed. Only an item's owner settles a decision that names one (record a decision for someone outside YAPA with `memory_update`), and a question for another YAPA user is answered only in that user's turn; a move the rules don't allow (a finding resolved without a disposition, reopening an item) is dropped.
- **By hand.** `memory_update` records a decision (`status: accepted`, the choice as `note`) or an answer.

### Tasks created by capture

The capture after each turn also looks for concrete follow-up work in what the
person and the assistant said. One turn starts at the human prompt and ends
when the assistant stops — it includes every tool call and file read in
between, so one response can surface several follow-ups. Each follow-up becomes
its own intake task:

- An explicit request or commitment (the person asked for it, or committed to
  it) becomes an intake task tagged `auto` and `capture`: after acceptance,
  the normal ready queue may work it.
- An observed defect or idea the assistant merely surfaced becomes an intake
  task with `needs-human` and `capture`, so it appears in `waiting` but
  `task_next` does not start it before triage and acceptance.
- The title is imperative and specific, the notes carry the source session and
  turn, and the source memory is named when one was stored.
- A candidate that already tracks an existing open task — for example its
  notes say “Tracked as vuldin-318” — or whose title is a near-copy of the
  referenced task is skipped instead of creating a duplicate. A distinct
  follow-up that merely mentions another task as context is still created.
- A captured task candidate with the same title as work the supervisor recorded
  in the current turn is not created as a second proposal.

The shared creation dedupe (see [Task creation dedupe](#task-creation-dedupe))
catches the same issue mentioned twice, so it becomes one task. Capture creates at most
`YAPA_CAPTURE_MAX_TASKS` (5) tasks per turn as a circuit breaker; any overflow
is stored as a `capture-backlog` note instead of being silently dropped. Turn
the behavior off with `YAPA_CAPTURE_TASKS_ENABLED=false` (DSH: `tasksEnabled: false`).

`waiting` (and `yapa waiting`) lists everything waiting on people; session start lists what waits on you. An `owner` is matched to a YAPA user case-insensitively (an email address by the part before the `@`); an owner who is no YAPA user (a customer, another team) is someone to ask, so the item waits on whoever recorded it (`for josh, ask Dana`). Triage tags on tasks: `auto` (an unattended session may do all of it), `needs-human` (a step only a person takes), `needs:<user>`; `task_next` never offers `needs-human` tasks, and `auto_only` offers only `auto` ones. Program parents are trackers, not work, so they are not triaged. When nothing is ready it offers cleanup items (`cleanup:triage`, `cleanup:findings`, `cleanup:compaction`, `cleanup:reconcile`), each claimable like a task; `cleanup:findings` also shows beside ready tasks once a collection holds `FINDINGS_CLEANUP_THRESHOLD` (default 20) of your open findings older than two days with no disposition. `yapa memory sweep-findings --collection C --save FILE` lists the ones that are only progress notes or superseded by a newer finding, decision or limitation, and `--apply --from FILE` resolves exactly that list as no-action once you've checked it. The `/yapa:work` skill runs the loop: take the next task, do it, record what it produced, complete it, repeat; its `cleanup:reconcile` step uses the `yapa-reconcile` skill.

Projects that keep their records elsewhere can publish the ones that matter to these views with `yapa memory put --ref <key>` (created once, updated in place afterwards); `yapa memory list` reads them back as JSON. Mark such a collection (`yapa scope records-elsewhere add C`) and only the published items are typed there; see [Projects with their own records](collections.md#projects-with-their-own-records).
