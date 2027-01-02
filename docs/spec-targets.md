# Spec targets: the baseline vs a project's own spec

**Status: implemented.** Design approved by vuldin on 2026-12-17 (vuldin-812,
decision mem-vuldin-1797545374-bmf2yb), with the owner decisions below;
implemented by vuldin-820, vuldin-822, vuldin-823, vuldin-825 and vuldin-827
(see the implementation follow-ups at the end).

The current state, its evolution, external practice and recommendations are in
[Spec management assessment](spec-management-assessment.md),
[external practice](spec-management-research.md) and
[recommendations](spec-management-recommendation.md).
The owner adopted the recommendations on 2027-01-02 (decision task `vuldin-1685`).

YAPA deals with two kinds of spec. When it asks a person to change one, it has to
say which. This page sets out the rule for choosing, and the changes to spec
checks, spec-change requests and approval prompts that make the target explicit.

## Why

In vuldin-809 (a folder outside the project root was auto-scoped to a shared
collection), the spec check returned `needs-spec-change` and YAPA opened
spec-change request vuldin-808 against project-yapa's spec. The request listed
`SCOPE-1` and `SCOPE-2` (copied from the baseline) next to `YAPA-SCOPE-1` and
`YAPA-DATA-1`, and the approval prompt said "a new revision of the project-yapa
spec" without saying what kind of change that was. The owner rejected it: the
work was a bug fix, and the request mixed up three different things.

This came from two gaps in the current code:

- **Citations became revision targets.** `createSpecChangeRequest`
  (`packages/core/src/specs/change.ts`) takes its clause list from the waiting
  tasks' checks. A check's `clauses` are the clauses it *cites as its basis*, and
  `SCOPE-2` ("spec silence is not permission") is cited by almost every
  `needs-spec-change` result. So every such request also asks to revise a
  baseline governance clause.
- **The check has no "this is a defect fix" answer.** The assessor's outcomes are
  `conforms`, `auto-amendable`, `needs-spec-change`, `conflict` and `unclear`.
  A fix that restores what an existing clause already intends has no outcome of
  its own. Under "silence is not permission" it tends to land in
  `needs-spec-change`.

## The three things

| | Baseline | YAPA's own spec (project-yapa) | Another project's spec |
|---|---|---|---|
| What it is | The template every managed project starts from: `packages/core/specs/default-project-spec.md`, built in as `DEFAULT_PROJECT_SPEC` with `DEFAULT_PROJECT_SPEC_VERSION` | project-yapa's revision chain: its baseline copy plus `YAPA-*` clauses | That project's revision chain: its baseline copy plus its own clauses |
| What it governs | How *any* project governs itself: purpose belongs to people, admission, evidence, no self-approval, change rules | What YAPA *the product* does, for every project it manages: scoping, privacy, sync, frontends, curation | That project's purpose, scope and commitments |
| Clause ids | Unprefixed: `PURPOSE-1`, `SCOPE-2`, `ADMISSION-1`… | `YAPA-*` | Prefixed by that project |
| How it changes | Its own open baseline batch, worked only in a project-yapa session; a person approves the frozen proposal on the spec card, recording a baseline approval and rollout; the approved change is then YAPA code (below) | `yapa_spec_propose` (diff in the session), then the card Approve or `yapa_spec_publish` with the approval prompt | Same as project-yapa |

project-yapa has two roles. It is a managed project like any other, with its own
baseline copy. Its `YAPA-*` clauses are also the product contract for behavior
that applies to every project. "Applies to every project YAPA manages" therefore
does **not** mean "baseline". The baseline holds rules each project follows
about itself. YAPA's behavior toward projects lives in project-yapa's `YAPA-*`
clauses.

## 1. Routing rule

Ask these in order, for any change that seems to need a spec change:

1. **Does it restore what an existing clause already intends, or fix behavior
   that contradicts it?** Then it's a *defect fix*: no spec change. Example:
   vuldin-809, where auto-scoping leaked a folder outside the project root into
   a shared collection, against the local-first intent of `YAPA-DATA-1`.
2. **Is it a rule every managed project should follow about its own
   governance** (how work is admitted, approved, evidenced, delegated)? Then
   it's a *baseline* change.
3. **Is it new or changed behavior of YAPA the product** (what YAPA does to,
   for, or with projects)? Then it changes *project-yapa's* `YAPA-*` clauses.
4. **Is it about one project's own purpose, scope or commitments?** Then it
   changes *that project's* spec.

When the assessor can't tell 1 from 3, it answers `unclear` with that question.
It never guesses `needs-spec-change`.

## 2. Every request carries an explicit target

A spec-change request records a `target`:

- `project:<collection>`: a new revision of that project's spec.
- `baseline`: a change to the built-in template (section 4).

The target is set when the request is created and never inferred later. The
approval prompt, the request task's title and the waiting tasks' gate text all
start with it, in plain words:

```
YAPA spec approval — target: project-yapa's own spec (YAPA product contract)
Changes: YAPA-DATA-1 (Local-first data handling). Adds: none. Removes: none.
Baseline-derived clauses: unchanged.
```

```
YAPA baseline change — target: the default spec every new project copies
(baseline v1 → v2). Existing projects keep their copy unless offered and accepted.
```

The task title follows the same pattern, for example "Revise project-yapa's
spec: YAPA-DATA-1" vs "Change the baseline spec: ADMISSION-1".

## 3. Project requests revise only the project's own clauses

- A spec check gains a separate `revise` list (clause ids to add, change or
  remove), next to `clauses` (the ids it cites as its basis). Requests are
  built from `revise`, never from `clauses`. Citing `SCOPE-2` stays normal;
  asking to revise it through a project request does not.
- A project's *baseline-derived clauses* are the clause ids in its revision 1
  (origin `baseline`). That revision is immutable and records `baseline_id`,
  `baseline_version` and `baseline_hash`, so this works for any baseline
  version, not just the one in the running build.
- `createSpecChangeRequest` and `yapa_spec_publish` refuse a `project:` target
  whose revision adds, changes or removes a baseline-derived clause. The refusal
  says the change needs a baseline change (section 4), or, if the project truly
  needs to differ, a local override (decision 1 below).
- A project's own clauses keep its prefix (`YAPA-` for project-yapa). New
  clauses without a prefix are refused in a project revision, so an id alone
  shows whether a clause came from the baseline.

### Local overrides

A project that truly needs to differ may override one baseline clause with a
project clause whose heading carries `{overrides=<BASELINE-ID>}` and
`{authority=human-only}`:

```
### DEMO-SCOPE-1 — Local scope {authority=human-only} {overrides=SCOPE-2}
This project keeps its data on this machine.
```

The target must be an existing baseline-derived clause and the overriding
clause must be human-only; publication refuses an unknown target or another
authority. Only a human-approved project revision may add or change an
override clause — not an implicit change, an agent lane or an agent-delegated
revision. Every spec check that cites the overridden clause shows the
override (for example `SCOPE-2 (overridden by DEMO-SCOPE-1)`) in DSH, MCP and
CLI output and the DSH task card, and a baseline-upgrade offer that lists the
overridden clause shows the conflict with the override clause. The offer
helper returns only the differing baseline clauses plus those conflicts;
upgrades are never applied automatically.

## 4. The baseline-change path

The baseline is YAPA code, so changing it is YAPA product work in project-yapa.
Its needs are collected in a **separate baseline spec-change batch** (the
`baseline` target): at most one open baseline batch exists, in the project-yapa
collection, with change items, one drafting owner, a versioned review brief,
a frozen pending proposal and waiting-task gating, like a project batch. A
baseline target request or batch is available only in a project-yapa session;
a baseline need raised from any other project stays a human-decision need. The
person approves the batch's revision, not a spec-check result:

Only the project-yapa collection can create or work a baseline batch; a
baseline need raised by another project's task stays a human-decision record
there. A baseline batch proposal is approved only by a person through the
baseline approval record (approver, channel, exact content hash, evidence and
rollout choice); neither `yapa_spec_publish` nor any other agent path can
publish it as a project spec revision. Approval records the accepted baseline
change and rollout decision, and the approved change is then implemented as
YAPA product code (baseline Markdown, generated copy, baseline version,
hash/rollout record), after which the batch's waiting tasks are re-checked.

1. **Owner decision first.** A task that changes baseline content always gets a
   `human-decision` gate. The decision (owner vuldin) states the clause change
   and why it belongs in the baseline rather than in project-yapa. In
   project-yapa the need joins the open baseline batch; in another project it
   records the decision without creating a baseline change there.
2. **Code change.** Edit `packages/core/specs/default-project-spec.md`,
   regenerate `default-project-spec.generated.ts`, and bump
   `DEFAULT_PROJECT_SPEC_VERSION`. A test pins the hash to the version, so
   changing the content without bumping the version fails.
3. **Rollout decision, recorded with the change.** New projects get the new
   version automatically. For existing copies, the decision picks one of:
   - **Not offered** (default): existing copies keep their version.
     `ensureProjectSpec` already never refreshes an existing copy.
   - **Offered**: each project gets a `target: baseline-upgrade` request listing
     only the baseline clauses that differ between its recorded
     `baseline_version` and the new one. A person approves it per project in the
     approval prompt. It's never applied automatically, and a project with a
     local override on that clause is shown the conflict.
4. **Release.** It ships with a CHANGELOG entry saying the baseline version
   changed and whether existing projects are offered the upgrade.

## 5. A spec-check outcome for defect fixes

Add the outcome **`defect-fix`**: the task restores or enforces behavior that
existing clauses already require, and adds no new externally visible behavior.

- The check must cite the clause or clauses whose intent the fix restores, and
  its rationale must say which current behavior contradicts them.
- Admission treats `defect-fix` like `conforms`: it goes to ready with no gate.
  The ready queue and task card show it as a fix, so a wrong classification is
  visible.
- Guardrails: if the fix also changes a documented interface, default or
  data-sharing scope *beyond* restoring the clause, the answer is
  `needs-spec-change` (or `unclear`), not `defect-fix`. A person can always
  re-open the classification. Their decision is recorded like any other.

The assessor prompt gains the routing rule (section 1) and the
`defect-fix`/`revise` distinctions. `docs/tasks.md` lists the new outcome.

## Owner decisions

1. **Local overrides: allowed, explicit and human-approved only.** A project may
   override a baseline clause for itself with a clause marked
   `{overrides=<BASELINE-ID>}`, published as a human-approved `project:` revision.
   Every spec check that relies on the overridden clause, and any baseline
   upgrade offer touching it, shows the override.
2. **Baseline rollout: not offered by default.** Existing project copies keep
   their baseline version. Each baseline change records whether to offer it to
   existing projects; offering is the exception.
3. **`defect-fix` is admitted automatically,** like `conforms`, and shown as a
   fix in the ready queue and task card, so a wrong classification is visible
   and a person can re-open it.

## Implementation follow-ups

Implemented and merged:

- **vuldin-820** (PR #153): spec check `revise` list and `defect-fix` outcome
  (admission, assessor prompt, validation, docs).
- **vuldin-822** (PR #154): spec-change requests — required `target`; clause
  lists built from `revise`; baseline-derived clauses refused on `project:`
  targets; prefix rule for new project clauses.
- **vuldin-823** (PR #155): approval prompt, request titles and gate wording
  show the target first.
- **vuldin-825** (PR #158): baseline path — hash/version pin, the
  baseline-change human-decision gate, recorded rollout choice and the
  CHANGELOG convention.
- **vuldin-827** (PR #159): local `{overrides=<BASELINE-ID>}` clauses —
  validation, human-approved-only changes, spec-check annotations and
  baseline-upgrade offer conflicts.

Still open (deferred until first needed): **vuldin-1017** — per-project
`baseline-upgrade` requests when a baseline change records rollout `offered`.
