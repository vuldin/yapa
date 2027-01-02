# Recommendations for YAPA's spec format and management

**Status:** recommendation for workstream vuldin-1575 (implementation child vuldin-1581);
adopted by the owner on 2027-01-02 (see section 11).
**Inputs:** [the assessment](spec-management-assessment.md) and
[the research](spec-management-research.md). This document proposes changes; it
does not change the active spec. Any normative change still needs a
person-approved spec revision (or a baseline revision through a baseline batch).

## 1. Recommendation in brief

Keep YAPA's governance layer — immutable revision chains, content-bound human
approvals, baseline/project separation, batches, generated clause edits,
revalidation and enforced machine rules. It is stronger than what the external
tools surveyed offer.

Add the layer it lacks, inside the clause: **a small requirements grammar with
stable requirement IDs**, a **warning-only style guide and linter**, and
**published JSON Schemas** for the machine-readable blocks. Then make
requirement-level links usable by the spec check and generate history,
traceability and coverage views from data YAPA already holds. Learn from
`wasm-spec`'s typed records and generated views, but do not make a record graph
mandatory or move implementation paths into generic clauses.

The smallest first step is not a spec revision. It is the style guide and
warning-only linter already required by `YAPA-SPECS-1` and tracked as
`vuldin-1211`; this document supplies the concrete rules for it. Adopting
requirement IDs/syntax into the normative format is the next step and needs a
person-approved `YAPA-SPECS-1` revision (and, if the baseline template changes,
a baseline batch).

## 2. Add a requirements layer inside clauses

### 2.1 Proposed clause shape

Keep the current clause heading and authority metadata. Inside a clause, put
**each normative obligation on its own requirement bullet**; the rest of the
body is informative (rationale, examples, notes):

```md
### YAPA-OVERHEAD-1 — Bounded overhead {authority=human-only}

- **YAPA-OVERHEAD-1.R1** What YAPA adds to a host session MUST stay a small, measured share of its cost.
- **YAPA-OVERHEAD-1.R2** YAPA MUST perform recall search locally, without model tokens.
- **YAPA-OVERHEAD-1.R3** The context YAPA injects into a model step MUST have a fixed upper bound that does not grow with the number of stored records.
- **YAPA-OVERHEAD-1.R4** When content is left out of an injected context to stay within the bound, YAPA MUST say so.

> Rationale: the share and its measurement keep YAPA's cost visible and
> predictable; this split makes each obligation independently reviewable.
> Whether “small” should become a number is the owner's call.
```

Ellipsis from the current text is replaced by explicit requirements without
inventing a new obligation. A split of an existing clause is an editorial
rewrite if it preserves the meaning; changing the obligation still needs the
clause's authority.

Suggested format rules:

- **Requirement ID:** `<CLAUSE-ID>.R<n>`, with `n` starting at 1 and increasing
  inside the clause. For example `YAPA-SPECS-1.R7`.
- **Requirement grammar:** one of the EARS patterns, with the response using
  one of the RFC 2119/8174 keywords (`MUST`, `MUST NOT`, `SHOULD`,
  `SHOULD NOT`, `MAY`). EARS patterns: ubiquitous ("<actor> MUST ..."),
  event-driven ("When ..., ... MUST ..."), state-driven ("While ..., ... MUST
  ..."), optional-feature ("Where ..., ... MUST ..."), unwanted-behavior ("If
  ..., then ... MUST ..."). Use the patterns for behavioral requirements; a
  pure constraint may be a direct "`<actor>` MUST NOT ..." bullet.
- **One obligation per bullet**, one sentence, one observable response. Split
  compound rules instead of joining them with "and"/"or".
- **One actor, named.** Use `YAPA`, `YAPA's host`, or a named person/team; do
  not use "we", "the system" when the actor is ambiguous.
- **Requirement IDs are permanent.** Never renumber; append new IDs; a removed
  requirement's ID stays retired and is never reused. (Keep aliases for old
  external IDs if needed, as wasm-spec does.)
- **Normative text only in requirement bullets.** Preamble, rationale and
  examples do not carry `MUST`/`SHOULD`/`MAY`.
- **Definitions and examples** may live in the same clause as informative text,
  or in a separate clause. A clause kind marker is optional and can be added
  later; it is not needed for the first step.

For an existing large clause, the migration is incremental: new or edited
clauses use requirements; an untouched clause stays valid (the linter warns).
Split oversized clauses when they are next edited, not in one mass rewrite.
`YAPA-SCOPE-1` (6.4k characters), `YAPA-SPECS-1` (7.8k), `YAPA-SPECS-2`
(5.0k) and `YAPA-FLOW-1` (7.7k) are the obvious split candidates.

### 2.2 Why this shape

It gives a reviewer, an agent and a task check one stable thing to cite: a
single obligation. It makes the normative part scannable and testable. It
reduces the review unit without changing the authority unit (a clause still
carries one authority and one approval). It is also the floor for what a
requirement-level tool needs: `wasm-spec` demonstrates the value of permanent
requirement IDs and links, and Spec Kit/OpenSpec/ADR-020 show numbering and
`shall`/MUST statements at work. EARS plus RFC 2119 keywords add the sentence
grammar `wasm-spec` lacks.

## 3. Style guide and warning-only linter

### 3.1 Rules

Structural rules belong in the parser/schema (they break citations or tools, so
fail closed as today):

| ID | Rule | Enforcement |
|---|---|---|
| S1 | Clause heading: existing `### ID — Title {authority=...}` and optional `{overrides=...}`; valid authority; unique clause ID | Existing hard error |
| S2 | Requirement bullet starts `- **<CLAUSE-ID>.R<n>** ` inside the owning clause; IDs unique across the document | Hard error |
| S3 | `yapa-rules` and `yapa-lifecycle` blocks validate against their JSON Schema | Hard error |
| S4 | A clause or requirement ID removed in history is retired and not reused; a revision records retired IDs | Check on revision history |

Style rules are **advisory warnings** (`YAPA-SPECS-1` requires warning-only
lint; findings never block a revision, approval or task gate):

| ID | Rule (warning) | Example / check |
|---|---|---|
| L1 | Use uppercase RFC 2119 keywords in requirement bullets; define them in the preamble | `must` → `MUST`; no lowercase modal in a requirement bullet |
| L2 | Use an EARS pattern for behavioral requirements; avoid compound triggers | "When A and B, ..." suggests two requirements or a named state |
| L3 | One obligation per requirement; no `and/or` joining independent obligations | split "does X and Y" |
| L4 | Name the actor and an observable response; avoid vague terms | warn on "appropriate", "reasonable", "as needed", "etc.", "effective", "where possible", "if practicable", "sufficient", "adequate" |
| L5 | No implementation details in a generic clause | warn on code identifiers, file paths or test names outside fenced machine blocks (unless the clause is explicitly a machine/rule clause) |
| L6 | Normative keywords only in requirement bullets | warn on `MUST`/`SHOULD`/`MAY` in prose, rationale or headings |
| L7 | Keep a clause small enough to review | warn over ~1,500 characters or ~12 requirements; suggest splitting |
| L8 | Semantic line breaks: one sentence per line, no hard-wrapped sentences | a line ending without punctuation inside prose; long single-line JSON blocks are exempt |
| L9 | Stable order: append new requirements; don't reorder existing IDs | warn on reordering an unchanged requirement |
| L10 | One fact, one home: don't restate a requirement; reference its ID | warn on a near-duplicate requirement text |
| L11 | Requirements should be verifiable | warn when a requirement has no observable response or when a clause has no requirement at all but contains a modal keyword |
| L12 | "only", "never" do not replace a defined modal | warn when they carry an obligation that should be `MUST`/`MUST NOT` |

The linter should report a rule ID, clause/requirement ID, line and a short
message, and should not rewrite text. The existing parser's hard errors stay
hard; the style guide remains a non-normative document linked from the spec
read view. `vuldin-1211` can start from this table; its acceptance already asks
for 10–15 rules with before/after examples drawn from YAPA's clauses.

### 3.2 JSON Schema for the machine blocks

Publish JSON Schema (Draft 2020-12 is a reasonable default; `wasm-spec` uses
it) for:

- `yapa-rules`: required `rules` array; each rule with `id`, `kind`, `mode`;
  kind-specific required fields; allowed conditions; no unknown fields (the
  current TypeScript validators already reject unknown fields — the schema
  documents the same contract for editors and other tools).
- `yapa-lifecycle`: required/allowed `steps`, `human`, `agent`, `always_human`,
  `protected_paths`, `pre_push_local_branch`; enum values for steps/categories;
  safe-path rule.

Publish and validate the current blocks first. As decided in section 11, add a
`schema_version` only to future blocks, and make the schema files the reference
from `docs/tasks.md`. Keep the fail-safe TypeScript validation as the
enforcement path; publishing and testing the schemas needs no new runtime
dependency unless the project decides to validate through a schema library.
Tests should cover one valid and one invalid example for each block, including
the unknown-field and malformed-path cases.

## 4. Revision records, history and the baseline

### 4.1 Per-revision change summary

At publication, store a deterministic `change_summary` on the revision
metadata (the same facts already computed for the change line): clause IDs
added/changed/removed, requirement IDs added/changed/removed,
`nonClauseChanged`, and counts. Add the source request/task, approval and
authority basis (already present) and a short `reason` from the batch item or
direct edit. This is a record, not an LLM summary; the text remains the exact
approved content.

This is the YAPA counterpart of wasm-spec's FIND/ADR records and of OpenSpec's
delta + archive: it makes "what changed and why" available without diffing
whole documents. Backfill it from the existing 39 revisions if a migration is
wanted (the analysis in the assessment shows it is computable).

### 4.2 A read-only history and diff surface

Add, for a collection:

- `yapa spec history [--collection C] [--limit N]` (CLI), the matching MCP/DSH
  read tool, and a History tab in the session panel: each revision with
  sequence, date, parent, origin/approval, source request, change summary and
  links to the tasks it re-checked.
- `yapa spec diff <from> [to]` (defaults to the active revision as `to`):
  clause-level plus requirement-level diff, rendered from stored content, never
  from a new agent call.
- `yapa spec baseline` / a baseline section in the read view: current baseline
  version and content, and, for this project, its recorded baseline version and
  the differences.

This is a read surface over existing data. Whether it is a defect-fix/extend
under the existing spec read tools or needs a small `YAPA-SPECS-1` revision
should be decided by the owner; the recommendation is to keep it read-only and
out of the approval path.

### 4.3 Complete baseline history and visibility

- Record every baseline version with content hash, date, rollout choice and a
  short change note, contiguous from the first version. `BASELINE_CHANGE_RECORDS`
  currently has only version 3 while the version jumped 1 → 3; backfill version
  1 from `project-yapa` revision 1's baseline hash and document version 2 as
  skipped (or remove the gap by an explicit decision), and make the test reject
  a gap.
- Show the project's recorded `baseline_version` and whether the active content
  still carries the project's baseline clauses; today `projectSpecReadView` has
  no baseline field and `project-yapa` says version 1 while it already has
  `WORKTREE-1` and `LIFECYCLE-1`.
- Use the existing `baseline-upgrade` work (`vuldin-1017`) for per-project
  offers; with or without offers, the read view should say what differs.

## 5. Traceability and coverage from what YAPA already records

YAPA already has 575 task spec checks, each citing clause IDs, and 59 change
batch items. A generated **spec traceability view** can show, without new
manual data:

- For each clause: tasks whose check cites it, check outcome and revision, task
  stage, and the latest acceptance/evidence; revisions that changed it; open
  decisions/batches.
- For each requirement (once requirement IDs exist): the same, with the
  smallest citation available.
- Gaps: clauses with no task citing them, or only `unclear`/`conflict` checks,
  or no task with merged evidence; requirements without verification.

This is the most direct transfer from `wasm-spec`'s `views/traceability.md` and
`run-coverage.md`, and from wasm-spec's task tags `spec:<ID>`. It also gives
YAPA's own product spec a way to make drift visible: a clause promising the
style guide or linter with no task or evidence would appear as a gap.

Two complementary pieces, both optional and outside the normative clause:

1. **Requirement-level links.** Once requirement IDs exist, let a task's spec
   check record requirement IDs in addition to (or instead of) clause IDs. Keep
   the clause ID for compatibility; validate that the requirement exists. Task
   tags are not required, but `spec:<requirement-id>` tags would let a session
   find work by requirement, as wasm-spec does.
2. **Verification references.** A project that wants evidence-level staleness
   (wasm-spec's `repo`/`run`/`weak` entries) can maintain an evidence index
   outside the generic spec — in YAPA task evidence for a project, or in its
   own repository as `wasm-spec` does. YAPA must not require code paths in
   generic clauses; `IMPLEMENTATION-1` keeps implementation free. The generated
   coverage view can still show "no task with merged evidence" without any
   paths.

Do not make the coverage view a gate for ordinary tasks; a requirement may be
governance that no task claims. Use it to surface gaps and to feed human
priorities, like a quality report.

## 6. Assessment without a whole-spec prompt

`assessTaskSpec` currently puts the full 63.6k-character spec in every prompt
(`assess.ts:147-149`). Requirement IDs make a cleaner path possible; do it in
two stages:

1. Once requirements exist, build a **requirement catalog** (clause ID, title,
   requirement IDs, one-line statement) and have the assessor return
   requirement IDs as the basis and revision targets, not just clauses. This
   alone improves citation precision and gives the traceability view its
   smallest link.
2. Prototype **selective context**: use the local embedding/recall machinery to
   shortlist candidate requirements, send the catalog plus only the selected
   clauses/requirements to the assessor, and fall back to the full spec when
   the model says it is unsure. Measure cost, latency and outcome agreement on
   a set of real tasks before adopting it. `vuldin-1209`'s clause-edit-plan
   experiment is adjacent but not the same thing; this one is about the
   assessment prompt.

Keep the current full-spec fallback until a selective path proves itself;
never let a retrieval miss silently turn into `conforms`.

## 7. One fact, one home, and a reviewable artifact

wasm-spec's strongest rule is that each fact has one home and everything else
links to it; its views are generated. YAPA has a live example of the opposite:
`YAPA-SPECS-1` requires a style guide and linter, and neither exists; docs and
clauses restate the same rules and can drift.

- Make the spec the only normative home. In `docs/tasks.md`,
  `docs/spec-targets.md` and the README, replace rule restatements with a link
  to the clause ID (with a short explanatory lead if needed). Keep generated
  summaries labelled and never hand-edit them.
- Keep `archive-map`-style history: frozen docs map to the records/clauses that
  replaced them.
- Consider a **read-only export** of approved project-yapa revisions into the
  repository (or a release artifact) for normal code review. It must be
  marked generated, never a second source of truth, and should carry the
  revision ID/sequence so reviewers can match it to the store. wasm-spec's
  ADR-0039 rejected moving records into YAPA because YAPA had no per-kind IDs,
  link fields, schemas, validation, views, or Git history/reviewable diffs;
  the export addresses the reviewability part without moving the live spec out
  of the store. For projects that keep their own records, the existing
  `records_elsewhere` contract is the right integration; do not force them into
  YAPA's clause store.

## 8. What wasm-spec specifically teaches

| wasm-spec mechanism | Lesson for YAPA |
|---|---|
| One record per fact, permanent ID, typed status | Split requirement-level units inside clauses; never reuse retired IDs; status/verdict can be generated alongside the record, not written into the normative text |
| Requirements linked to tests, features, findings, decisions | Requirement-level citations and a generated traceability/coverage view; tasks and evidence are the link, not prose |
| Evidence with repo/run/weak provenance, `stale`, `pinned` | Optional project-side evidence can be checked for staleness; generic YAPA keeps verification references outside the normative clause |
| JSON Schema + link integrity + lifecycle rules, 0 errors/no new warnings | Publish block schemas; validate structure hard; make style advisory |
| Findings need a disposition, decisions need options/recommendation, records waiting on a person are indexed | YAPA's `waiting` and typed decisions already cover much of this; link spec-change items to the revision records and generate decisions-needed views |
| Generated views (traceability, status, stale, decisions-needed, coverage) | Generate history, traceability, coverage and lint reports; never hand-write derived views |
| `spec:<ID>` task tags and YAPA leases/IDs/waiting | YAPA already has the work machinery; add requirement IDs to spec checks/tags so the same link graph can be generated |
| Records live in Git with reviewable diffs; YAPA holds the work machinery | Add a read-only export for YAPA's product spec; keep the live source in the store; do not duplicate records |
| Precedence: implementation at HEAD > runs > docs > YAPA > sessions; verify before promote | Make a spec promise's lack of evidence visible; do not treat model judgment alone as evidence of a promise being implemented |

Adopt the structure, not the whole bespoke system: a record graph per project,
a 3,300-line Python validator, or mandatory per-record files would violate
YAPA's low-ceremony and implementation-free commitments. Use the record model
as an optional external mode or as a source of view/schema ideas.

## 9. Priority and follow-ups

**P0 — no normative change; can proceed under the existing spec (starting with
`vuldin-1211`)**

1. Write the non-normative style guide and implement the warning-only linter;
   use the rules in section 3.1. (Existing: `vuldin-1211`.)
2. Publish and test JSON Schemas for `yapa-rules` and `yapa-lifecycle`; make
   the docs reference them. (New follow-up; no overlap in existing tasks.)
3. Backfill baseline version records and expose the project's baseline version
   and difference in the read view; make the version-history test contiguous.
   (New follow-up; relate to `vuldin-1017`.)

**P1 — small, human-approved spec revision**

4. Add requirement IDs and the normative grammar to the spec format; decide
   the exact target (YAPA product clause and/or baseline template). Feed the
   change through the normal spec-change batch and a person's approval.
   (Existing related: `vuldin-1262` on which clauses move to the baseline.)
5. Record a deterministic change summary per revision and add history/diff
   read surfaces (section 4). (New follow-up; the history surface may need a
   small `YAPA-SPECS-1` revision if it is treated as new externally visible
   behavior.)
6. Let spec checks cite requirement IDs and generate the clause/requirement
   traceability and coverage views from tasks and checks (section 5). (New
   follow-up; depends on 4.)
7. Make baseline upgrades visible and usable per project; the existing
   `baseline-upgrade` request path is `vuldin-1017`. (Existing.)

**P2 — experiment, decision, or opt-in**

8. Prototype requirement-level selective assessment and compare it with the
   full-spec prompt (section 6). (Adjacent to `vuldin-1209`; distinct prompt
   question. Timebox it and record cost/agreement.)
9. Read-only generated export of project-yapa's active spec into Git for
   review (section 7). (Needs an owner decision; small implementation.)
10. Optional external record-graph support: index a project-owned records spec
    (for example wasm-spec) for requirement IDs and waiting items, using the
    existing `records_elsewhere` contract. (Product idea/decision, not a
    prerequisite.)
11. A bounded agent spec-change lane remains `vuldin-768`; smaller clauses and
    requirement IDs make any eventual lane more auditable but do not replace
    that owner decision.

Do not duplicate `vuldin-1211` or `vuldin-1209`: this recommendation should be
linked from their notes, and `vuldin-1211` can take the rule table as its
starting style guide.

## 10. Risks, costs and decisions

- **Authoring cost.** Requirement bullets and EARS make authors work harder.
  Keep the linter advisory, allow pure constraints as direct MUST bullets, and
  migrate new/changed clauses incrementally. Do not archive or rewrite all 35
  clauses at once.
- **Grammar fit.** EARS handles conditional behavior well and complex logic
  awkwardly; governance clauses are often declarative constraints. Use EARS
  only where there is a trigger/state/condition; "One fact, one obligation,
  one ID" delivers most of the value regardless of the pattern.
- **Review unit.** Requirement IDs do not change authority; a clause still has
  one approval. If the owner later wants requirement-level approvals, that is a
  separate, larger change to `CHANGE-1`/`YAPA-SPECS-1` and is not recommended
  now.
- **Linter noise.** Start warning-only, collect findings on the baseline and
  project-yapa specs, tune rules, and never block a human-approved revision on
  style. Structural schema errors can fail as they already do.
- **Spec change authority.** Adding requirement IDs/grammar to the format and
  changing spec checks/tags are externally visible behavior; they need the
  normal human-approved revision and must not be implemented by an agent on its
  own authority (`YAPA-AUTHORITY-1`, `CHANGE-1`, `DELEGATION-1`).
- **Evidence boundaries.** Do not put code paths or test-file references in
  generic clauses; `IMPLEMENTATION-1` and cross-project portability make that a
  trap. Keep evidence in tasks, project-owned records, or opt-in external
  indexes.
- **Moving target.** The spec changed to revision 39 during this assessment;
  open tasks are revalidated on each revision. The recommendation should be
  applied to the active revision at the time of approval, not to the snapshot
  quoted here.
- **No new dependencies required for the first step.** The style guide/linter
  and schema files can be authored, tested and published with the existing
  toolchain; adding a JSON Schema runtime is a separate implementation choice.

## 11. Key decisions and owner decision

1. Adopt requirement IDs and the normative grammar in the spec format? (The
   recommendation is yes; the target — project clause, baseline template, or
   both — needs the owner's decision.)
2. Should the history/diff and coverage views be a read-only extension under
   the existing spec scope, or a new documented capability? (The recommendation
   is read-only and generated; decide the target so the spec check is honest.)
3. Should project-yapa's approved spec be exported read-only into the
   repository for code review? (The recommendation is yes as a generated
   artifact; the store remains the operational source.)
4. Do we add a `schema_version` to `yapa-rules`/`yapa-lifecycle` now or only to
   future blocks? (Either is compatible; publishing the schema and validating
   current blocks is the first step.)

The owner's decision is recorded below. The P0 items remain the place to start;
each still goes through the normal spec check.

### Owner decision (2027-01-02)

The owner adopted the recommendation (decision task `vuldin-1685`):

1. Adopt requirement IDs and the normative grammar as the next governed spec
   revision, targeting both YAPA's project clause and the baseline template.
2. Keep the history/diff and coverage views read-only and generated under the
   existing spec scope.
3. Export project-yapa's approved spec read-only into the repository as a
   generated artifact; the store remains the operational source.
4. Publish and validate the current `yapa-rules`/`yapa-lifecycle` schemas
   first. Add `schema_version` only to future blocks.

Start with the P0 items in section 9: the style guide and warning-only linter
(`vuldin-1211`), the published block schemas, and baseline version/history
records. Requirement IDs/EARS and the dependent changes proceed through the
normal human-approved spec-change process.
