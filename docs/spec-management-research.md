# What other spec systems do: research and transferable practice

**Status:** research for workstream vuldin-1575 (implementation child vuldin-1580);
the owner adopted the recommendation on 2027-01-02 (decision task `vuldin-1685`).
**Companions:** [the assessment of YAPA's current model](spec-management-assessment.md) and
[the recommendations](spec-management-recommendation.md).

This document compares representative spec-driven-development tools and requirement
standards with YAPA's current spec model, and adds a detailed case study of a
private project that manages its own spec on top of YAPA: `vuldin/wasm-spec`.
The question is not "which tool is best" but "which practices about the spec
itself transfer to YAPA".

## 1. Snapshot

| | Unit of spec | Requirement and acceptance form | How the spec changes | Validation and views | Traceability |
|---|---|---|---|---|---|
| **Kiro** (AWS) | Feature spec directory: `requirements.md`, `design.md`, `tasks.md`; steering files for product/tech/structure | User stories + EARS statements: `WHEN <trigger> THE SYSTEM SHALL <response>`; requirements analysis before design | Requirements-first or design-first; files live in the repo; phases can iterate | "Analyze Requirements" for inconsistencies, ambiguities, conflicts and gaps; steering context always included | Tasks and design derive from requirements; no requirement-level ID scheme is documented |
| **GitHub Spec Kit** | Per-feature `spec.md`, `plan.md`, `tasks.md`, plus a project `constitution.md`; feature dirs in the repo | Prioritized user stories with an independent test, Given/When/Then acceptance scenarios, numbered `FR-001` MUST requirements, measurable `SC-001` outcomes, `[NEEDS CLARIFICATION]` markers | `/speckit.clarify`, `/speckit.plan`, `/speckit.tasks`, `/speckit.analyze` (read-only report), `/speckit.converge` (append-only tasks); a how-to for evolving existing specs | Requirements-quality checklists (`speckit.checklist`), cross-artifact analysis, converge checks implementation against spec/plan/tasks | FR IDs, acceptance scenarios, and tasks derived per user story; traceability is by artifact reference, not a graph |
| **OpenSpec** | Change folder: `proposal.md`, delta `specs/<capability>/spec.md`, optional `design.md`, `tasks.md`; main `openspec/specs/` | `### Requirement: <name>` with SHALL/MUST text; every requirement has `#### Scenario: <name>` in WHEN/THEN form | Delta operations `ADDED` / `MODIFIED` / `REMOVED` / `RENAMED`; archive merges the delta into main specs and keeps the change folder; `validate` enforces delta shape | `openspec validate` (including zero-delta changes unless `skip_specs: true`); scenario headings are exact; archive history is the change log | Capability path → requirements → scenarios; tests are potential scenarios; no explicit test links |
| **Tessl** | `.spec.md` files per target; YAML frontmatter `name`, `description`, `targets` (paths/globs) | Functional requirements, sometimes a public API contract block; `[@test]` links next to the requirements they verify | Files at targets; spec registry; not a change/approval model in the docs inspected | Required frontmatter and targets; test links; no built-in change validator or generated views documented | Requirements ↔ test file links; targets tie the spec to implementation paths |
| **wasm-spec** (private, built on YAPA) | Repository of typed records, one record per file: `SYS`, `CMP`, `CAP`, `FEAT`, `REQ`, `LIM`, `ADR`, `FIND`, `TEST`, plus a generated `RUN` index | Requirements are testable statements with permanent IDs, status, verdict (`met`/`partial`/`gap`/`unknown`/`n/a`), `tests`, `findings`, `decisions`, `evidence`; test records list `verifies` | Records edited in place; history in Git, findings, and `supersedes`/`superseded_by`; accepted ADRs are immutable; old prose docs frozen with an `archive-map` | JSON Schema (Draft 2020-12), referential link checking, lifecycle rules, evidence-provenance rules, `stale` checks, 12 generated views, `scan-public`; local validator gate | Requirement → test → latest run → finding; feature → requirements/tests/commits; generated traceability view |
| **YAPA today** | Per-project revision chain of Markdown clauses; baseline + project-specific clauses | Free-prose clause bodies with stable clause IDs and authority markers; optional `{overrides=}`; machine-readable `yapa-rules`/`yapa-lifecycle` blocks | Immutable revisions with parent and content hash; batch items; human approval; generated clause edits; revalidation | Heading/authority/duplicate/override checks; per-block TypeScript validators; no published JSON Schema, requirement IDs, grammar or lint (see the assessment) | Task spec checks cite clause IDs; no requirement-level or evidence-level traceability |

## 2. Tool notes

### Kiro

Kiro's feature specs split the spec into requirements, design and tasks, and
put behavior in EARS notation ("WHEN [condition/event] THE SYSTEM SHALL
[expected behavior]"). Its requirements document also holds user stories,
acceptance criteria, edge cases and error handling. The tool offers a
requirements-first or design-first workflow and an "Analyze Requirements" step
that looks for inconsistencies, ambiguities, conflicts and gaps before design.
Steering files (`product.md`, `tech.md`, `structure.md`) are persistent project
context included in every interaction; they are closer to YAPA's baseline than
to a project's requirements.

What is interesting for YAPA: the spec has a **small, explicit sentence grammar**
and a **separate analysis pass** on the requirements. What is missing there:
requirement-level IDs, an approval/versioning record, and generated
traceability. Sources: [Specs](https://kiro.dev/docs/specs/),
[Feature Specs](https://kiro.dev/docs/specs/feature-specs/),
[Requirements-First](https://kiro.dev/docs/specs/feature-specs/requirements-first/),
[Steering](https://kiro.dev/docs/steering/).

### GitHub Spec Kit

Spec Kit's feature specification template is the most complete public template
I found for the "what" side of a feature: prioritized user stories that are
independently testable, each with a "Why this priority", an "Independent Test"
and Given/When/Then acceptance scenarios; numbered functional requirements
(`FR-001`, `System MUST ...`); measurable success criteria (`SC-001`); explicit
`[NEEDS CLARIFICATION]` markers; assumptions and key entities. The project
constitution sits above features as the non-negotiable principles, and the
constitution itself has an amendment process (rationale, review, compatibility).

The command set shows a useful division of labor: `/speckit.clarify` asks
targeted questions and writes answers back; `/speckit.checklist` produces
"unit tests for requirements"; `/speckit.analyze` is a **read-only**
cross-artifact consistency report; `/speckit.converge` is **append-only** and
only adds remaining tasks. Its evolving-specs guide says what to do when
intent changes: decide whether the discovery changes intended behavior; make
the revised intent explicit in `spec.md`; regenerate plan/tasks; analyze;
implement; converge. It explicitly warns that "the implementation is evidence
for the discussion, not a replacement source of requirements."

What transfers: FR/SC IDs, acceptance scenarios, measurable criteria,
clarification markers, read-only analysis, and an explicit "revise the spec
first, not the code" rule. What does not: per-feature specs as the only unit;
YAPA's project spec is a durable contract across many tasks and sessions.
Sources: [repository](https://github.com/github/spec-kit),
[methodology](https://github.com/github/spec-kit/blob/main/spec-driven.md),
[spec template](https://github.com/github/spec-kit/blob/main/templates/spec-template.md),
[command reference](https://github.github.io/spec-kit/reference/agentic-sdd.html),
[evolving specs](https://github.github.io/spec-kit/how-to/evolving-specs.html).

### OpenSpec

OpenSpec is built around **deltas**: a change folder holds a proposal, delta
specs, an optional design and a task list. A delta declares `ADDED`,
`MODIFIED`, `REMOVED` or `RENAMED` requirements; each requirement has a name,
SHALL/MUST text and at least one `#### Scenario: <name>` with WHEN/THEN bullets.
`MODIFIED` must carry the entire updated requirement; a partial copy loses
detail. Validation rejects a change with no spec-level delta unless it sets
`skip_specs: true` — a deliberate "don't invent a requirement to satisfy the
tool" rule. Archiving applies the delta to the main specs and moves the change
into `openspec/changes/archive/`, so the change folder plus Git is the history.
The quickstart's review step says the spec delta is the highest-value read.

What transfers: the **delta operations and archive record**, the requirement +
scenario grammar, validation that rejects an empty or malformed change, and the
discipline of "only change specs when behavior changes". What does not: the
per-change folder is the whole model; YAPA already has a revision chain and
approval ledger, and adding a second change-history mechanism would duplicate
it. Sources: [repository](https://github.com/Fission-AI/OpenSpec),
[spec-driven schema reference](https://github.com/Fission-AI/OpenSpec/blob/9faba3272cdd07a5cb09005ec9875edf4ab86c90/docs-lab/reference/schemas/spec-driven/index.md),
[quickstart](https://openspec.dev/docs/quickstart).

### Tessl

Tessl's pinned spec format is a Markdown file ending in `.spec.md` with YAML
frontmatter (`name`, `description`, `targets` — required at least one relative
path or glob), optional public API contracts, and `[@test]` links placed next
to the requirements they verify. The format is small and file-oriented; the
test link is the traceability mechanism.

What transfers: a **declarative header that names what a spec applies to**, and
**test links next to requirements**. For YAPA, `targets` in a generic spec is
dangerous (it conflicts with `IMPLEMENTATION-1` if it names code), but the idea
of attaching verification references to a requirement — outside the normative
text — is compatible. The registry's per-tile version is not the same as a
spec change model; Tessl does not show an approval/revision history like YAPA's.
Sources: [spec format](https://github.com/tesslio/spec-driven-development-tile/blob/main/docs/spec-format.md),
[registry entry](https://tessl.io/registry/tessl-labs/spec-driven-development/1.0.5).

### A different architecture: wasm-spec

`vuldin/wasm-spec` is a private repository (read at commit `ad1bc88`, 2026-11-06,
50 commits) that manages the specification for the in-broker WASM work. It is
not a tool YAPA ships; it is a real, elaborate spec system running on YAPA's
task/lease/ID services. Its README calls it "the
system of record", and its central rule is: *each fact has exactly one home, a
typed record with a permanent ID; everything else links to that record by ID;
views are generated, never written by hand.*

**Records.** Nine hand-edited record types (system, component, capability,
feature, requirement, limitation, decision, finding, test) plus a generated run
index. Each record is a Markdown file with YAML frontmatter, a stable ID, a
status vocabulary, owner, links and evidence; a JSON Schema per type and a
common schema validate the frontmatter. The record set at the inspected commit:

| Type | Count | Notable status |
|---|---:|---|
| Requirements | 78 | 50 active, 26 proposed, 2 retired; verdicts: 21 met, 25 partial, 12 gap, 19 unknown, 1 n/a |
| Features | 109 | 44 implemented, 21 verified, 7 in-progress, 36 proposed, 1 retired |
| Decisions (ADRs) | 42 | 36 accepted, 2 proposed, 4 superseded |
| Findings | 243 | 226 dispositioned, 9 closed, 8 open |
| Tests | 50 | all active; 37 declare what they verify |
| Limitations | 37 | 31 open, 2 mitigated, 4 accepted |
| Capabilities / components | 8 / 6 | capabilities active/proposed; components active/retired |

**Requirements and acceptance.** A requirement is one testable obligation,
stored as a record with YAML frontmatter, a status, a verdict, and link fields
`capability`, `features`, `tests`, `findings`, `decisions`, `limitations` and
`evidence`. For example, `REQ-DUR-001` says "No acknowledged order is lost
from the guest's state when its broker is killed." 61 of 78 requirements name
tests; all 50 active requirements do. A test record has a `contract` (what each
level must measure and what workload must run), `verifies`, `features` and
`tasks`. A feature record carries `requirements`, `tests`, `commits` and
`tasks`. This is a link graph, not prose cross-references.

**Evidence and truth.** Every record can carry evidence of three shapes:
`{repo, sha, path, lines}` (code), `{run, metric, value}` (machine output), or
`{weak: yapa|doc|session|...}` (a lead, not proof). There are 2,393 evidence
entries: 1,246 code, 473 run, 674 weak. A finding cannot exist without
evidence. `spec.py stale` flags code evidence whose path changed since the
cited SHA and run evidence overtaken by a newer run of the same TEST; the
current `views/stale.md` has 338 stale rows. `stale --move --apply` moves a
citation only when the cited lines are unchanged; `pinned: true` plus a note
keeps a citation on the code as it was. Source precedence is explicit:
implementation at HEAD > run output > docs > YAPA > session transcripts. A
claim from the lower tiers becomes a record only after it is checked against
code or a run.

**Validation and views.** `spec.py validate` uses JSON Schema Draft 2020-12
plus referential integrity (every link target exists; every evidence repo is
in `registry.yaml`; pinned evidence has a note; refs resolve; a metric/value
cannot be a record ID), lifecycle rules (a dispositioned/closed finding needs
a disposition; an accepted decision needs `## Consequences` and rejected
alternatives; a superseded decision needs `superseded_by`; active requirements
without tests and implemented features without commits warn; a verified
feature needs tests; a `## Next steps` bullet must name a YAPA task; numbers
outside FIND records warn), and a public-name scan. The commit rule is
**0 errors and no new warnings**. Twelve views are generated from the records
and never edited: status, traceability (requirement → test → latest run →
finding), limitations, decisions, findings debt, stale, contradictions
resolved, repo map, runs, run coverage, decisions needed, and YAPA coverage.

**How change is recorded.** Records are edited in place to state what is true
now; history lives in Git, in FIND records, and in `supersedes` /
`superseded_by`. Accepted ADRs are immutable and are replaced by a new ADR
that supersedes them. A record that awaits a person carries
`## Decision needed` with question, options and recommendation; the owner is
named; `views/decisions-needed.md` collects them. YAPA's `yapa-index` publishes
those waiting records as typed memories keyed `spec:<ID>`, so they appear in
YAPA's "Waiting on you", and an answer given in YAPA is written back into the
record by the next pass. The record remains canonical; YAPA is the work
machinery.

**YAPA's place in the architecture.** Tasks are YAPA tasks in a local
collection, tagged with the record IDs they change (`spec:<ID>`) and their
repo/resource (`res:<name>`); claims are YAPA leases; `next-id` reserves IDs
from YAPA's counter; `spec.py next` ranks ready tasks using the records and
YAPA task status; `spec.py waiting` uses YAPA's waiting view. ADR-0039
explicitly **rejected moving the records into YAPA** because YAPA had no
per-kind IDs, link fields, schemas, validation, views, or Git history and
reviewable diffs. The project kept the records in Git and moved the work
machinery to YAPA. That rejection list is itself a useful requirements list for
what a spec store needs.

**Limits.** This is a high-discipline, bespoke system: 50 commits, a 3,300-line
Python tool with a `jsonschema` dependency, locally enforced validation rather
than CI, and many hand-maintained records. It uses requirement IDs and typed
records rather than a formal EARS/RFC 2119 sentence grammar; its requirement
statements are testable prose with a verdict, not a grammatical notation. It
could combine both (IDs + links + evidence + EARS).

### Standards and practice notes

- **EARS** gives five sentence templates: ubiquitous ("The `<system>` shall
  `<response>`"), event-driven ("When `<trigger>`, ..."), state-driven ("While
  `<state>`, ..."), optional-feature ("Where `<feature>`, ...") and
  unwanted-behavior ("If `<trigger>`, then ..."). It forces a named system,
  trigger and single response and is deliberately lightweight. The AWS sample
  repository's [ADR-020](https://aws-samples.github.io/sample-autonomous-cloud-coding-agents/decisions/adr-020-ears-requirements-syntax/)
  extends it with requirement IDs (`ADR-NNN-RNN`), a `[verified-by: review]`
  marker for requirements a test cannot hold, and a build check that fails a
  `shall` statement with no identifier or no test. Sources:
  [EARS](https://alistairmavin.com/ears/), ADR-020.
- **RFC 2119 / BCP 14** defines uppercase MUST, MUST NOT, REQUIRED, SHALL,
  SHALL NOT, SHOULD, SHOULD NOT, RECOMMENDED, MAY and OPTIONAL. RFC 8174
  clarifies that the significance is attached to the uppercase form. RFC 2119
  also warns that imperatives should be used "with care and sparingly", and
  that they should not impose a method on implementors where the method is not
  required for interoperability — a useful counterweight to YAPA's current
  ordinary-language "only" and "never". Sources:
  [RFC 2119](https://www.rfc-editor.org/info/rfc2119/),
  [RFC 8174](https://www.rfc-editor.org/rfc/rfc8174).
- **ISO/IEC/IEEE 29148 and INCOSE's Guide to Writing Requirements** set the
  quality bar: a single, complete, unambiguous, verifiable, feasible,
  necessary, correct requirement; one statement per requirement; a complete
  sentence with a subject and a `shall`; avoid vague quantifiers and terms such
  as "appropriate", "as needed", "etc.", "reasonable", "effective" and "if
  practicable". The OASIS keyword guidelines map IETF keywords onto the
  ISO/IEC style. Sources:
  [INCOSE GtWR v4](https://www.incose.org/docs/default-source/working-groups/requirements-wg/gtwr/incose_rwg_gtwr_v4_040423_final_drafts.pdf),
  [FHWA outline of ISO/IEC/IEEE 29148:2011](https://ops.fhwa.dot.gov/publications/fhwahop18080/ch3.htm),
  [OASIS keyword guidelines](https://www.oasis-open.org/policies-guidelines/keyword-guidelines-for-oasis-specifications-and-standards/).
- **MADR (Markdown Architectural Decision Records)** carries status, date,
  decision-makers, context, drivers, considered options, decision outcome,
  consequences and confirmation in YAML frontmatter plus Markdown sections.
  It separates "what was decided" from "what replaced it" (`superseded by`).
  This is a good template for YAPA's per-revision change record and for
  baseline rollout decisions. Sources: [MADR](https://adr.github.io/madr/),
  [template](https://github.com/adr/madr/blob/4.0.0/template/adr-template.md).
- **JSON Schema** is the format wasm-spec uses for its record schemas (Draft
  2020-12) and the obvious way to publish `yapa-rules` and `yapa-lifecycle` if
  YAPA wants editor/tool support without invention. Source:
  [json-schema.org](https://json-schema.org/).

## 3. What transfers to YAPA

| Practice seen elsewhere | Where | What YAPA could adopt | Gap in the assessment |
|---|---|---|---|
| Requirement-level identity inside a spec unit | wasm-spec `REQ-*`; Spec Kit `FR-001`; ADR-020 `ADR-NNN-RNN` | Requirement bullets with stable IDs (`<CLAUSE-ID>.R<n>`), never renumbered or reused; spec checks cite the requirement, not only the clause | G1, G2 |
| A small normative sentence grammar | Kiro EARS; EARS; RFC 2119; ISO/INCOSE | Non-normative style guide with EARS templates and defined uppercase MUST/MUST NOT/SHOULD/MAY; one obligation per bullet; vague terms warned | G2, G6 |
| Acceptance examples and measurable criteria | Spec Kit Given/When/Then and SC IDs; OpenSpec scenarios; wasm-spec tests/verdicts | Optional acceptance example on a requirement; traceability from requirement to tasks/tests/evidence; no code paths required in the spec itself | G2, G8 |
| Evidence provenance with staleness | wasm-spec repo/run/weak evidence, `stale` and `pinned`; Tessl `[@test]` | Keep evidence outside the normative clause; a generated coverage/staleness view from tasks and checks; optional project-configured verification links | G8, G3 |
| Schema validation and referential checks | wasm-spec JSON Schema + links; OpenSpec `validate` | JSON Schemas for `yapa-rules`/`yapa-lifecycle`; requirement-ID/link checks; hard structural errors, warning-only style | G6, G7 |
| Generated views, never hand-written | wasm-spec's 12 views; Spec Kit analyze/checklist | Generated spec history, traceability, coverage, decisions-needed and lint views; docs link to clauses instead of restating them | G4, G6 |
| Delta/change records | OpenSpec ADDED/MODIFIED/REMOVED + archive; Spec Kit evolve; MADR; wasm-spec FIND/ADR/supersede | Per-revision deterministic change summary and rationale; baseline records per version; no reuse of IDs; supersede old clauses explicitly | G4, G5 |
| One fact, one home; permanent IDs | wasm-spec README; ADR records | Spec is canonical; docs link; retired IDs stay retired; aliases for renamed IDs; no duplicated rule text | G1, G6 |
| Git-reviewable specification | All tools; wasm-spec's stated reason for not moving records into YAPA | Read-only export/snapshot of approved revisions for code review or release history; or records-elsewhere specs with a YAPA index | G8 |
| Explicit spec-first task links | wasm-spec `spec:<ID>` tags and coverage; Spec Kit user-story task phases | Task spec checks and tags that name requirement IDs; generated clause/requirement ↔ task ↔ evidence view | G3, G8 |
| One place for decisions waiting on a person | wasm-spec `decisions-needed` + YAPA index | YAPA already has `waiting`; add a generated spec-change/waiting view and link revisions to their source decisions | G4, G9 |
| "The implementation at HEAD wins" and verify-before-promote | wasm-spec precedence and evidence rules | A spec promise that has no evidence should be visible (coverage), not silently assumed true; YAPA's LLM check stays, but evidence is surfaced | G6, G8 |

## 4. What not to borrow

- **Per-feature specs as the only unit.** Kiro, Spec Kit and OpenSpec scope a
  spec to a change or feature. YAPA needs one durable project contract that
  outlives tasks; keep clauses/revisions as the backbone and borrow requirement
  structure inside them.
- **Whole-file regeneration from a brief.** Spec Kit and OpenSpec are built
  around an agent drafting artifacts. YAPA already stores generated clause
  edits and renders View Diff deterministically; keep that, and extend the
  edit contract rather than replacing it.
- **Code paths and test file names inside generic clauses.** Tessl's `targets`
  and wasm-spec's repo evidence are right for a project that owns those paths.
  YAPA's specs govern many projects and `IMPLEMENTATION-1` frees
  implementation; verification references must live outside the normative text
  or remain project-optional.
- **Hand-written derived views.** wasm-spec's rule "views are generated, never
  written by hand" should be copied; duplicating rule text in docs is exactly
  the drift seen with the missing style guide.
- **A record graph for every project.** wasm-spec's 243 findings and 78
  requirements are a mature bespoke system; requiring that structure from every
  small project would violate YAPA's low-ceremony, bounded-overhead stance.
  Offer the structure as an opt-in/lightweight layer, not a gate.
- **A blocking style linter.** YAPA-SPECS-1 requires an advisory linter;
  structural integrity (parse, schema, links) can fail, style cannot.

## Sources

- Kiro: [Specs](https://kiro.dev/docs/specs/) ·
  [Feature Specs](https://kiro.dev/docs/specs/feature-specs/) ·
  [Requirements-First](https://kiro.dev/docs/specs/feature-specs/requirements-first/) ·
  [Steering](https://kiro.dev/docs/steering/)
- GitHub Spec Kit: [repository](https://github.com/github/spec-kit) ·
  [methodology](https://github.com/github/spec-kit/blob/main/spec-driven.md) ·
  [spec template](https://github.com/github/spec-kit/blob/main/templates/spec-template.md) ·
  [command reference](https://github.github.io/spec-kit/reference/agentic-sdd.html) ·
  [evolving specs](https://github.github.io/spec-kit/how-to/evolving-specs.html)
- OpenSpec: [repository](https://github.com/Fission-AI/OpenSpec) ·
  [spec-driven schema](https://github.com/Fission-AI/OpenSpec/blob/9faba3272cdd07a5cb09005ec9875edf4ab86c90/docs-lab/reference/schemas/spec-driven/index.md) ·
  [quickstart](https://openspec.dev/docs/quickstart)
- Tessl: [spec format](https://github.com/tesslio/spec-driven-development-tile/blob/main/docs/spec-format.md) ·
  [registry entry](https://tessl.io/registry/tessl-labs/spec-driven-development/1.0.5)
- wasm-spec: private `vuldin/wasm-spec` at commit `ad1bc88` (2026-11-06), files
  `README.md`, `CLAUDE.md`, `schema/*.json`, `templates/*.md`, `tools/spec.py`,
  `views/*.md`, `decisions/ADR-0021*.md`, `decisions/ADR-0039*.md`.
- EARS: [official guide](https://alistairmavin.com/ears/) ·
  [ADR-020 with requirement IDs](https://aws-samples.github.io/sample-autonomous-cloud-coding-agents/decisions/adr-020-ears-requirements-syntax/)
- Keywords and quality: [RFC 2119](https://www.rfc-editor.org/info/rfc2119/) ·
  [RFC 8174](https://www.rfc-editor.org/rfc/rfc8174) ·
  [OASIS keyword guidelines](https://www.oasis-open.org/policies-guidelines/keyword-guidelines-for-oasis-specifications-and-standards/) ·
  [INCOSE GtWR](https://www.incose.org/docs/default-source/working-groups/requirements-wg/gtwr/incose_rwg_gtwr_v4_040423_final_drafts.pdf) ·
  [ISO/IEC/IEEE 29148 outline](https://ops.fhwa.dot.gov/publications/fhwahop18080/ch3.htm)
- Decision/change records: [MADR](https://adr.github.io/madr/) ·
  [MADR template](https://github.com/adr/madr/blob/4.0.0/template/adr-template.md) ·
  [JSON Schema](https://json-schema.org/)

## Method

External documentation was read on 2026-12-31. wasm-spec was cloned with the
`gh` CLI and inspected at its HEAD commit `ad1bc88`; its record counts and
statuses were computed from YAML frontmatter with a local script. Its validator
could not be run in this environment because Python's `jsonschema` package is
not installed; the validation rules were read from `tools/spec.py`. No records
were changed.
