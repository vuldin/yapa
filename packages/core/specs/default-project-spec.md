# Default project specification

This is the generic starting specification for a project managed under YAPA. Every new project receives a copy of it. It is normative, outcome-focused, and technology-neutral. It defines how the project is governed; approved project revisions add the project-specific contract described below.

Clause headings carry a stable identifier and an authority marker. `human-only` means changing the clause requires human approval through the spec framework. `agent-delegated` means a human-approved clause explicitly grants agents bounded authority to change it. `editorial` and `generated` are reserved for explicitly designated non-normative or generated content. An agent may never change an authority marker.

## Project contract

### PURPOSE-1 — Purpose belongs to the project owner {authority=human-only}
The project's purpose, intended users, and desired outcomes are recorded in approved project-specific clauses. Agents must not infer, invent, widen, or replace them from code, documents, or convenience.

### SCOPE-1 — Scope and non-goals are explicit {authority=human-only}
The project records what is in scope, what is out of scope, and what is deferred. Deferred does not mean never. A project-specific claim that has not been recorded is undefined and must not be treated as conforming.

### SCOPE-2 — Spec silence is not permission {authority=human-only}
New externally visible behavior, capabilities, interfaces, integrations, data categories, or audiences require an explicit clause or an approved spec revision. The absence of a prohibition is not permission. Internal, reversible implementation choices that preserve specified behavior are not scope changes.

## Protected commitments

### SAFETY-1 — No silent loss or irreversible change {authority=human-only}
The project must not silently lose, corrupt, or irreversibly alter user data. Destructive or hard-to-reverse changes need explicit human approval unless a narrower approved delegation covers them.

### HUMAN-1 — External and irreversible actions need a person {authority=human-only}
Unless a bounded delegation states otherwise, only a person may publish, deploy, release, spend money, delete shared resources, make external commitments, or take other actions outside the project's direct control.

### AUTHORITY-1 — No self-approval {authority=human-only}
An agent may not approve its own protected change, grant itself authority, alter the authority markers in this spec, or substitute a task status, memory, file edit, or implementation decision for a required human approval.

### DELEGATION-1 — Delegations are explicit and bounded {authority=human-only}
An agent may change this spec without prior human approval only where a human-approved clause explicitly delegates that class of change within stated limits. A delegation cannot be created or widened by an agent. Delegations must never cover purpose, scope, non-goals, this authority scheme, or the approval framework.

### IMPLEMENTATION-1 — Implementation is free {authority=human-only}
This spec defines required outcomes, constraints, and external contracts. It does not prescribe programming language, runtime, dependencies, storage engine, internal data structures, module layout, build tooling, or internal interfaces. The implementation may change or be replaced whenever the specified obligations continue to hold.

## Work and decisions

### WORKTREE-1 — Concurrent sessions use isolated worktrees {authority=human-only}
When more than one session works on a git-backed project at the same time, each session works in its own git worktree and branch, so no session's edits, commits, or branch and checkout operations change another session's files or branch. Sessions outside a git repository are unaffected. A session's worktree is cleaned up when the session ends; uncommitted work is never silently discarded, and deleting it needs a person's approval.

### LIFECYCLE-1 — Changes follow an explicit integration lifecycle {authority=human-only}
Every change to a project's tracked files is integrated through these steps: a per-session git worktree and branch, commit, push, pull request, gates (spec check, tests/CI, independent review, protected-path check), merge, verification that the merged commit is on the remote main branch, and cleanup. By default a person must perform the merge; a project's own clauses may delegate the merge of gate-passing code to an agent, but changes to specs, releases, or protected paths always require a person. A task is complete only when its change is merged; a change that cannot be merged leaves the task incomplete and routed to a person. The lifecycle policy is machine-readable:

```yapa-lifecycle
{"steps":["worktree","commit","push","pull_request","gates","merge","verify_merged","cleanup"],"human":["merge"],"agent":["worktree","commit","push","pull_request","gates","verify_merged","cleanup"],"always_human":["spec","release","protected_paths"]}
```

### CONFLICT-1 — Conflicts need the owner's decision {authority=human-only}
A task that conflicts with a protected clause cannot be approved by an agent or resolved by unilaterally editing the spec. A person must decide to reject it, reshape it, or revise the spec. A revision resolving a conflict must be a general rule at the right level, not a one-off exception for one task.

### ADMISSION-1 — Work is ready only when admitted {authority=human-only}
A task becomes ready only when its spec check conforms to the active spec revision, its definition of ready is complete, and it has no unresolved gate. A task needing a spec change waits for an approved revision; a task needing a human decision waits on that decision. A proposed task always names the unresolved gate.

### HUMAN-2 — Human involvement must be named {authority=human-only}
A person is involved only for authority reserved to a person, a decision reserved to a person, an action only a person can perform, or verification assigned to a person. Uncertainty about the spec is handled through clarification or a spec check, not by treating the task as inherently human-only.

### DONE-1 — Completion is evidenced {authority=human-only}
Work is complete only when its acceptance check is satisfied and recorded as evidence against the specified outcome. Evidence for an earlier spec revision does not by itself prove conformance to a later one.

## Spec changes

### CHANGE-1 — Spec changes are revisions {authority=human-only}
Every spec change is an immutable revision with a parent. Changing clauses requires the authority their markers declare; an agent may never mark its own protected change approved. Publishing a revision makes earlier spec checks stale, and affected tasks are checked again before they proceed. A completed task or amended implementation is not approval of a spec change.

### CHANGE-2 — Some updates are routine {authority=human-only}
An agent may publish a revision that only records a rule a person already explicitly approved, or makes an editorial or generated update with no normative effect, where the framework allows it and the revision cites the source, approval, or generator. Such a revision cannot create a new obligation or widen scope.

## Project-specific clauses

Add this project's purpose, users, outcomes, scope, non-goals, deferred work, domain constraints, verification requirements, and any bounded delegations here through approved revisions. Project-specific clauses follow the same identifier and authority format.
