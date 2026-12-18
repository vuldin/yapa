# DSH work items and YAPA tasks: findings and options

Status: research note for user review (no upstream proposal or code change).
Inspected against the installed DeepSeek Harness 0.3.0-rc.1 runtime and the
package references for `dsh-goal`, `dsh-tool-goal`,
`dsh-goal-round-driver`, `dsh-tool-todo`, and `dsh-agent-team`, plus the live
Host service directory.

## Question

Can DSH expose a session/goal/todo work-item abstraction that YAPA tasks are a
view or provider of? How should goals, todos and durable YAPA tasks map, and
where should lifecycle authority live?

## What DSH provides today

There is no generic, replaceable "work item" service or provider interface.
The nearby concepts are distinct and deliberately have different ownership:

| Concept | Storage and scope | Lifecycle and identity | Fit for YAPA tasks |
|---|---|---|---|
| **Goal** (`ctx.goals`, `dsh-goal`, `tool-goal`, `goal-round-driver`) | Event-sourced in one session log; at most one current goal per session; survives resume, fork and restart; continuation arming is process-local | One objective; `active`/`paused`/`blocked`/`complete`; round budget; exact compare-and-set `{id, revision}`; direct-human authority for create/edit/pause/resume; completion/blocking are goal lifecycle, not task state | A **driver** for one long-running objective. Not a durable cross-session task record, and deliberately not parallel work items |
| **Todo** (`todo_write`, `dsh-tool-todo`) | `todo/write` snapshots in one agent session log; `todos` projection; single-owner and not shared between agents | Whole-list replacement; minimal `{content, status}` items with no stable id, priority, dependency, claim or evidence; optional advisory reminders | A session-local **plan/checklist**. Cannot represent durable tasks without losing identity and concurrent-edit safety |
| **Agent Teams task board** (`ctx.agentTeams`, `dsh-agent-team`) | Durable `team/task` records in the Lead Session log; one root Session tree; `agentTeam` projection | Versioned task snapshots with CAS revision, owner, title/details, dependencies, advisory write scopes, pending/in-progress/completed/deleted; not cross-session or cross-process; no automatic ownership release | Closest DSH-native **shared task board**, but scoped to one session tree and not a provider API. Suitable for delegating subagent work, not as YAPA's cross-session ledger |
| **Session projections and log** (`ctx.sessions`, `ctx.sessionProjections`) | Event-sourced session history and derived projections | Session-local replay state; no work-item semantics of its own | A transport/state mechanism, not a work-item authority |
| **Schedules and jobs** | Session-log-owned reminders / host jobs | Time or background execution, not work ownership | Adjacent scheduling surfaces; not task records |

The runtime's service directory exposes `goals`, `agentTeams`,
`sessions`/projections, `tools`, `skills`, `schedule` and `jobs`. It exposes no
work-item registry, provider slot or shared board for external task systems.

## Answers

1. **Can DSH expose a session/goal/todo work-item abstraction?**
   Not without a new upstream extension point. DSH's goal is a same-session
   objective service, its todo is a minimal session checklist, and its Agent
   Teams board is tree-scoped. YAPA could implement a provider only after
   DSH defines what a provider may read and mutate, how identities and
   revisions work, and which authority checks apply. Existing DSH services do
   not constitute that contract.

2. **How should goals, todos and durable tasks map?**
   - **Goal → one objective/driver.** A goal can name a YAPA workstream parent
     or task ids (as the flow integration already does). A goal normally drives
     one flow or one coherent batch of work, not every open YAPA task.
   - **Todo → session plan.** Todos can mirror a small set of next steps while
     working, and can be derived for display from YAPA tasks in the session,
     but they should not become a second durable task store. Whole-list
     replacement plus no stable ids makes bidirectional syncing lossy.
   - **YAPA task → durable commitment and record.** Collections, sync, claims,
     dependencies, DoR, verification/evidence, flows and reconciliation remain
     YAPA's. A task can optionally reference an external objective/goal
     (for example a driven goal id) without giving up task identity.

3. **Where should lifecycle authority live?**
   Split by domain, with explicit gates on cross-domain transitions:

   | Transition | Authority |
   |---|---|
   | Create/edit/pause/resume/complete/block a goal; run continuation rounds | DSH goal service and goal tools (including direct-human authority and round policy) |
   | Write a todo list, mark a todo completed | DSH session/todo tool (one owner, whole-list replacement) |
   | Create/claim/update/close a YAPA task, record evidence, verify, sync | YAPA core (including claim leases and flow/verification gates) |
   | Goal completion with linked flow/tasks | DSH requests completion; YAPA may refuse or report an open flow/required evidence. Completion should not silently rewrite durable task state |
   | Arm a goal or close a task from the other domain | Explicit, user-authorized action through a narrow defined bridge, not an implicit side effect |

   The existing one-way safety rule (a goal cannot complete while a named
   workstream flow is open) is a good precedent. The supervisor's
   `update_goal complete` closing its primary task is also an explicit
   one-way bridge, not proof that the stores should be unified.

## Options

### A. Explicit references and gates (recommended near-term)

Keep DSH goals/todos and YAPA tasks as separate authorities. Document and
test the references that already exist: goal objective names a flow/task id,
the flow goal gate refuses premature goal completion, and the supervisor
closes its primary task only when the goal is explicitly completed. Do not
auto-create goals from capture/supervisor background work, and do not mirror
todos into YAPA tasks.

Pros: preserves proven ownership, no upstream API change, works with current
human-authority rules and sync/offline claims. Cons: cross-domain links are
mostly text/id references and a goal's task set is not a first-class field.

### B. Opt-in DSH goal ↔ external work reference (possible later)

If real usage needs a stronger link, DSH could add a narrow optional goal
reference (one or more external work ids with a provider capability declaring
read/validate/mutate permissions). YAPA would expose a small provider for
listing/validating linked tasks and checking a completion gate; DSH still
owns goal phase/rounds and YAPA still owns task status/evidence. Creating a
goal from a task or arming a task from a goal remains an explicit user
action.

Pros: better UI/continuation semantics without merging stores. Cons:
requires an upstream contract, human-authority design, revision handling and
sync-aware validation; not justified until the simple reference path is
observed to be insufficient.

### C. Generic DSH work-item provider abstraction

Add an upstream work-item service/session projection where a provider can
list/create/update/claim work items and YAPA implements it. This would make
YAPA tasks a view provider, with a unified panel/tool surface.

Pros: one conceptual model and potentially one DSH UI/tool for work. Cons:
large upstream surface; goals, tree-local Team tasks, todos and YAPA's
durable tasks have incompatible identity, lifecycle, authority, sync and
ownership models. It risks duplicating YAPA's claims/evidence/sync or
weakening DSH's human-authority rules. Not recommended as a first step.

### D. Use the Agent Teams board as a complementary delegation surface

For subagent work inside one root tree, DSH's shared board already offers
durable assignment, dependencies, CAS and write-scope warnings. YAPA should
remain the cross-session task ledger; if a YAPA task is delegated to a team,
an explicit link/mapping could be added later rather than mirroring two task
systems. Team board limitations (single tree, no automatic ownership release,
no cross-session sharing) make it a poor replacement for YAPA tasks.

## Recommendation

Take **Option A** now: no upstream proposal or code change. Formalize the
existing contract in documentation and tests:

- DSH goal = one same-session objective/continuation driver, with human
  authority for lifecycle mutations.
- DSH todo = ephemeral session checklist, never a durable task mirror.
- YAPA task = durable cross-session commitment, with YAPA as lifecycle
  authority for status, claims, dependencies, evidence, verification, flows
  and sync.
- The only cross-domain effects are explicit gates/commands; the current
  goal flow gate and supervisor goal-complete close stay one-way.

Revisit Option B only if users need a first-class goal-to-task list or
automatic task progress from goal rounds. Option C should wait until multiple
real work-item providers and a clear authority model justify an upstream
contract.

## Remaining questions for the user / upstream

- Is a first-class goal-to-many-tasks association needed, or is the stable
  flow/task pointer in the objective sufficient?
- Should a goal-complete action be able to mark linked YAPA tasks complete,
  or only refuse while they remain open (the current safe direction)?
- For subagent delegation, should YAPA create/link Agent Teams tasks, or
  should subagent tasking remain independent of the durable ledger?
- Who owns a future work-item provider contract if DSH adds one, and how
  should direct-human authority and offline/local-only tasks be represented?
