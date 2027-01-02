# YAPA spec management: current state and evolution

**Status:** assessment for workstream vuldin-1575 (implementation child vuldin-1579);
the owner adopted the recommendation on 2027-01-02 (decision task `vuldin-1685`).
**Evidence date:** 2026-12-31, measured against `project-yapa`'s active spec revision
`spec-rev-9b2856f1bd1bb3fe6114fb6b49261e9d` (sequence 39). Counts come from the live
`project-yapa` local store (`~/.local/share/yapa/store/project-yapa.json`); the
same chain is observed by `yapa spec show`. The other companion documents are
[external practice](spec-management-research.md) and
[recommendations](spec-management-recommendation.md).

YAPA's spec model is already unusually rich compared with typical
spec-driven-development tools: revisions are immutable and content-addressed,
changes are attributed to a person, a project's own clauses are kept apart from
the baseline it inherited, tasks are admitted against the active revision, and
machine-readable rules inside the spec are enforced at merge. The evidence below
is about how well that model holds up as the spec is used: 5.9k characters and
14 clauses at its first revision grew to 63.6k characters and 35 clauses in 15
days.

## 1. The model today

### Two targets

| | Baseline | Project spec |
|---|---|---|
| Where it lives | `packages/core/specs/default-project-spec.md`; generated copy in `packages/core/src/specs/default-project-spec.generated.ts`; version/hash/rollout in `packages/core/src/specs/baseline.ts` | Revision documents in the project's collection, headed by one pointer |
| What it governs | how any project governs itself: purpose, admission, evidence, lifecycle defaults, change rules | that project's commitment; for `project-yapa`, the `YAPA-*` product contract |
| How it changes | baseline batch in a `project-yapa` session, person-approved, then product code; rollout choice decides whether existing copies are offered an upgrade | human-approved revision, driven by a spec-change batch item or a direct edit |
| Versioning today | version `3`, content hash pinned by a test; records exist only for version 3 (`BASELINE_CHANGE_RECORDS`) | sequence 1..39, parent revision id and content hash per revision; no version number beyond the sequence |

The split is defined in [Spec targets](spec-targets.md). `project-yapa`'s
revision 1 copied baseline version 1 (14 clauses, `baseline_version: 1`,
`baseline_hash` recorded on the revision). It is now at sequence 39 and still
records baseline version 1.

### Clause and document format

A clause is a Markdown heading carrying a stable ID, a title and an authority
marker (`packages/core/src/specs/format.ts:25`):

```md
### YAPA-SPECS-1 — Spec changes name their target {authority=human-only}
```

An optional `{overrides=<BASELINE-ID>}` marker lets a project clause explicitly
depart from a baseline clause. The parser (`format.ts:55`) validates the
heading shape, the authority value, duplicate IDs and the override marker's
shape; it does not validate the body, section order, line format or clause
length. A heading that looks like a clause but is malformed is an error, never
silently skipped. Text outside clauses (preamble, section headings, prose) is
kept as `nonClauseContent`.

The baseline has 16 clauses and a fixed section layout (Project contract,
Protected commitments, Work and decisions, Spec changes, Project-specific
clauses). `project-yapa` has 35 clauses: the 14 baseline clauses from revision
1, `WORKTREE-1` and `LIFECYCLE-1` added in revisions 10 and 12 (before the
baseline path existed), and 19 `YAPA-*` clauses. All 35 currently carry
`{authority=human-only}`.

Two kinds of fenced JSON blocks sit inside clauses:

- `yapa-rules` — project rules of kind `paths`, `command` or `pull_request`,
  with `warn`/`block` modes, task-tag conditions and globs
  (`packages/core/src/specs/rules.ts:96`, parsed at `rules.ts:241`);
  `project-yapa` carries 12 rules.
- `yapa-lifecycle` — the ordered lifecycle steps and which steps/categories
  need a person (`packages/core/src/specs/lifecycle.ts:93`, parsed at
  `lifecycle.ts:102`); the baseline provides the default and the project
  `YAPA-LIFECYCLE-1` delegates merge of gate-passing code to agents.

Both are validated in TypeScript with unknown-field rejection and fail-safe
errors. There is no published JSON Schema for either block.

### Revisions and authorization

A revision is an immutable document (`packages/core/src/specs/store.ts:50`)
with a sequence, optional parent revision id, content hash, origin/authority
basis, evidence, optional approval id and request id. Its document id is
derived from project, parent and content hash (`store.ts:173`). All revisions
of a project are listable (`store.ts:420`) and the store keeps one active head.

Publication always derives from the active revision, never overwrites it
(`store.ts:661`). A person's approval is a separate, content-bound record
(`store.ts:344`) naming the parent, the exact content hash, the request and the
human channel. Three lanes exist in code: `human-approved`, `agent-delegated`,
`editorial` and `generated` (`change-policy.ts:18`), with agent-side guards
against structural changes, authority changes, protected prefixes and titles
(`change-policy.ts:255`). In the current `project-yapa` spec,
`YAPA-AUTHORITY-1` forbids agent publication entirely; every revision 2..39 is
`human-approved`.

A project revision is refused if it adds, changes or removes a clause derived
from revision 1's baseline copy, or adds a clause without the project prefix,
or changes an override without human approval
(`change-policy.ts:121`, `change-policy.ts:170`). The baseline has its own
open batch, available only in a `project-yapa` session, and a person approves
its frozen proposal (`docs/spec-targets.md` sections 3 and 4).

### Requests, batches, proposals

A spec check on a task records an outcome, `clauses` (basis of the decision)
and `revise` (clauses the task would change), plus generated clause edits for
needs-spec-change checks (`packages/core/src/specs/assess.ts`). The assessor is
an auxiliary model; the system prompt (`assess.ts:23`) defines six outcomes and
the routing rule. `defect-fix` and `conforms` admit a task; the others carry a
gate.

Needs join a single open spec-change batch per target (or the separate baseline
batch). A batch collects change items, has one drafting owner, a review brief, a
frozen change set while a proposal is pending, deterministic View Diff built
from generated clause edits, withdrawal with retained history, and one
person-approved publication that re-checks waiting tasks. On publication,
every open task subject to spec admission is revalidated against the new
revision; a stale check is updated and a task that no longer conforms is gated
(`revalidateOpenTasks` in `change.ts`, called from the publication paths).
The generated clause edits are proposed clause text, not a precomputed diff.

### What works well

These parts should survive any format change:

1. **Immutable, content-addressed history with a parent.** A revision cannot be
   edited or forked; approval is bound to the exact parent and content hash.
   This is stronger than the file-in-git model used by most tools: a Git branch
   can be rewritten, while a stored revision cannot.
2. **A person is the approver, record included.** The approval record is
   separate from the task, names the channel and content hash, and no agent
   path can approve a protected clause. All 38 approvals are attributable.
3. **Baseline and project clauses are separate.** The prefix rule, baseline
   hash pin, baseline batch, upgrade offer and override marker prevent the
   common failure where one project's convenience becomes global policy.
4. **Basis and revision are different lists.** Separating `clauses` from
   `revise`, and adding `defect-fix`, fixed the earlier problem where
   "cites SCOPE-2" looked like "wants to change SCOPE-2" (see
   [Spec targets](spec-targets.md), "Why").
5. **Review is of the proposed text, not a later regeneration.** View Diff
   applies stored generated edits to the active revision with no agent run;
   the batch freezes while a proposal is pending; a stale proposal is refused.
6. **Admission is event-driven.** Creation, edits, reopens, stage entries and
   revision activation re-check; a new revision revalidates open tasks without
   a cleanup sweep.
7. **Machine-readable rules are parsed fail-safe.** Unsupported kinds, fields
   or values throw rather than silently disabling a gate; `yapa-rules` and
   `yapa-lifecycle` are part of the human-approved revision.
8. **Rejected and withdrawn work leaves a trail.** Items keep dispositions,
   batches record their change set, and withdrawn items remain in history.

## 2. How the spec has changed over time

Measured from the `project-yapa` store, revisions 1..39, 2026-12-16 22:31 to
2026-12-31 14:38 local time. The `project-yapa` collection is the only one with
deep history; project-dsh has 3 revisions, project-podcasts 2, and the remaining
five collections are still at their baseline copy.

| Metric | Revision 1 | Revision 39 |
|---|---:|---:|
| Clauses | 14 | 35 |
| Characters | 5,949 | 63,576 |
| Words | ~830 | 9,711 |
| Lines | 64 | 546 |
| Clauses over 2,000 characters | 0 | 11 |
| Median clause body | — | 552 characters |
| Largest clause | 952 characters (`LIFECYCLE-1`) | 7,809 characters (`YAPA-SPECS-1`) |

Change activity:

- **39 revisions** (1 baseline copy + 38 human-approved revisions), matching the
  38 approval records. Every approval is by `vuldin`; 37 used the `dsh-web`
  channel and 1 used `dsh-chat`.
- **21 clauses added, 0 removed.** 8 of the 38 approved revisions added or
  removed a clause; 33 edited at least one existing clause body; 2 changed text
  outside clauses (revisions 2 and 6). The categories overlap.
- **Most-edited clauses:** `YAPA-SCOPE-1` 15 times, `YAPA-FLOW-1` 10,
  `YAPA-QUALITY-1` 8, then `YAPA-DATA-1`, `YAPA-SPECS-1`,
  `YAPA-LIFECYCLE-1` and `YAPA-SPECS-2` 5 each.
- **Cadence:** 11 revisions on 12-17, 8 on 12-19, 9 on 12-22; the median gap
  between revisions over the window is about 2.2 hours, with a longest gap of
  about 92 hours. The spec was still changing during this assessment: revision
  39 was published at 14:38 on 12-31 (request `vuldin-1570`) and edited only
  the body of `YAPA-LIFECYCLE-1`.
- **Every revision is tiny or body-only relative to the clause count.** Of 38
  approved revisions, 33 touched existing clause bodies and 0 removed a clause;
  the clause-ID structure has been stable while the prose inside clauses keeps
  changing.
- **Language:** about 270 sentences, with 21 lowercase `must` (6 of them `must not`),
  37 `may`, 1 `should`, 102 `only` and 35 `never`. Normative force is carried
  mostly by ordinary words, not a defined requirement vocabulary.
- **Clause bodies dominate.** 11 clauses exceed 2,000 characters; 4 exceed
  5,000 (`YAPA-SPECS-1` 7,809, `YAPA-FLOW-1` 7,707, `YAPA-SCOPE-1` 6,442,
  `YAPA-SPECS-2` 5,006). The remaining 24 clauses are much smaller (median
  552).
- **Schema blocks can dominate a clause.** `YAPA-RULES-1` is 3,554 characters,
  mostly the JSON `yapa-rules` block; the longest line in the document is a
  2,993-character line from that block.

### Baseline history is thin and partly implicit

The baseline is YAPA product code, so its own history is Git history rather
than a revision chain:

- `38bc12a` (12-17) added the baseline with 14 clauses and version 1.
- `6aa72e9` (12-18) added `WORKTREE-1` and `LIFECYCLE-1` and set the version to
  3. The version number jumped from 1 to 3; there is no version 2 record.
- `BASELINE_CHANGE_RECORDS` currently holds only version 3
  (`baseline.ts:26`); the guard test checks the current version's hash, not
  that every earlier version is recorded.

`project-yapa`'s copy shows the same two clauses arriving independently: its
revisions 10 and 12 added `WORKTREE-1` and `LIFECYCLE-1` on 12-17, hours before
the baseline added them, and its revision metadata still says
`baseline_version: 1`. The copy and the current baseline therefore agree on the
clause set by two different routes, while the baseline version recorded on the
copy does not reflect it.

New collections receive baseline version 3 (16 clauses, 7,512 characters),
including private collections and the projects without human revisions.

### How tasks use the spec

At the same snapshot, 575 tasks have a recorded spec check:

| Outcome | Tasks |
|---|---:|
| `conforms` | 390 |
| `defect-fix` | 101 |
| `needs-spec-change` | 46 |
| `unclear` | 29 |
| `conflict` | 9 |

Checks are stamped with the revision they judged; 83 are on the active
revision (39), 75 on the immediately previous revision (38), and the rest on
older revisions because closed tasks keep their historical check. 85 tasks
carry a spec gate. There are 20 spec-change batch tasks (19 complete, 1 in
progress) with 59 items: 38 published, 20 withdrawn, 1 open; 81 legacy
request tasks remain from before the single-batch model. The largest batch
collected 26 items; most batches collect one or two.

Only three collections have any human-approved spec revision (project-yapa 38,
project-dsh 2, project-podcasts 1). project-desktop and four private collections
hold only their baseline copy; the remaining three collections have no spec
revision yet. Spec-driven development is, in practice, most active for YAPA's
own product contract.

## 3. Gaps and risks

### G1. Clauses are coarse review units

The spec is 35 clauses for about 9,700 words, with 11 clauses over 2,000
characters. A one-sentence change inside `YAPA-SPECS-1` or `YAPA-FLOW-1`
requires replacing a 7.7k–7.8k-character clause body, and the review diff is a
whole-clause replacement. Task checks cite clause IDs, mostly three or four at
a time (1: 19 tasks, 2: 113, 3: 214, 4: 156, 5: 55, 6: 13, 7: 5), so a task's
basis does not say which obligation inside a 41-sentence clause it is about.
Most revisions (33 of 38) are body edits inside these coarse units. As long as
clauses stay this large, approvals, diffs, task checks and LLM prompts all work
on oversized units.

### G2. There is no requirement grammar or requirement-level identity

Clause bodies are prose. There are no requirement IDs, no defined statement
grammar, and no consistent deontic vocabulary: `must` appears 21 times, `may`
37, `should` 1, while `only` (102) and `never` (35) carry much of the binding
force in ordinary language. A reviewer or an agent cannot cite "the second
sentence of YAPA-SPECS-1"; a task check can only cite `YAPA-SPECS-1`. There is
no place to attach an acceptance example or a verification link to a single
obligation. This is the gap that external practice most directly addresses
(EARS + RFC 2119 keywords + requirement IDs + scenarios; see the research
document).

### G3. Whole-spec LLM assessment does not scale

`assessTaskSpec` puts the complete spec into every assessment prompt
(`assess.ts:147-149`). At revision 39 that is 63,576 characters — roughly
16,000 tokens per check at a four-characters-per-token approximation, before
the system prompt and task fields. 575 checks have been recorded, so the spec
text alone is on the order of several million tokens, and every check gets all
35 clauses regardless of the task. The spec grew 10.7× in 15 days; the only
size limit is 200,000 characters (`spec-publish.ts:76`), which at the recent
rate of growth is not a comfortable margin. There is no requirement index, no
clause selection and no deterministic pre-filter; the model is asked to choose
clause IDs from the full text. There are already 46 `needs-spec-change` and 29
`unclear` checks, and a 45-second timeout with two attempts. The same full
text is also what the spec-change assessor returns edits against, so bigger
clauses mean bigger generated replacements.

### G4. History and diff are not exposed as part of the product

The CLI has `yapa spec show`, `request`, `withdraw` and `migrate-batches`
(`packages/mcp/src/cli/spec.ts:21`), and the read view exposes revision
identity, provenance, clauses, rules and content (`projectSpecReadView`,
`packages/core/src/specs/surface.ts:68`). There is no `spec history`, no
`spec diff` for two published revisions, and no per-revision summary beyond
the free-text evidence string. Answering "how did this spec change over time?"
required reading the local store directly, as this assessment did. The
revision documents contain the data, but the product does not expose the
history view the data justifies.

### G5. Baseline history is not complete or visible

The baseline version jumped 1 → 3, the version-2 record is absent, and the
record table contains only version 3. `project-yapa` still advertises baseline
version 1 while containing the two clauses that later became baseline v3.
`projectSpecReadView` has no baseline-version field, so a project cannot see
"you are on baseline v1; the shipped baseline is v3" or what differs. The
`baseline-upgrade` offer path is implemented but no collection has used it and
rollout defaults to `not-offered`. This is a governance record that should be
complete by construction; today it can only be reconstructed from Git and the
store.

### G6. The promised style guide and linter do not exist

`YAPA-SPECS-1` ends with "YAPA provides a non-normative spec style guide and a
warning-only linter over proposed spec revisions; linter findings are advisory
and never block a revision, an approval or a task gate." A repository search
finds no style guide, no `lintSpecRevision` and no warning-only lint step;
`vuldin-1211` ("Write a YAPA spec style guide and warning-only spec linter")
is still open. This is the clearest spec-to-implementation drift in the model:
the clause that requires a quality bar has no code or document behind it. The
same drift risk applies to docs that restate the spec: [Spec targets](spec-targets.md)
describes rules also written in `YAPA-SPECS-1` and still lists `vuldin-1017`
as open.

### G7. Format validation is shallow and formatting is not stable

The parser validates headings, authority values, duplicate IDs and override
markers, and nothing else (`format.ts:55`). Bodies, sections, requirement
grammar, length, vague language, line wrapping and non-clause prose are
unconstrained; the machine blocks have TypeScript validators but no published
JSON Schema. The longest line is 2,993 characters, and prose is hard-wrapped
mid-sentence in places, so a one-word edit can rewrap a paragraph. There is no
documented format version for the content itself (the revision record's
`schema_version` versions the record, not the clause/body format). Non-clause
text can change in a human-approved revision; `analyzeSpecRevision` reports
`nonClauseChanged`, but clause-driven spec-change requests cannot target it
except through the direct-edit path.

### G8. The product spec is outside normal code review

The baseline Markdown is in Git. The `project-yapa` product contract is not: it
is a store revision chain, visible through the YAPA UI, View Diff and the
store's API, but not in a pull request or repository diff. The immutable-chain
model is a strength, but there is no read-only snapshot/export artifact that
puts the approved against-revision in code review or release history. Reviewers
who do not have the YAPA store open cannot see contract changes in the usual
context.

### G9. One person is the only approver, by design

This is not a format defect, but it shapes the evidence: all 38 approvals are
by one person, in 15 days, at ~2.5 revisions/day, while only one project has
meaningful revision volume. `YAPA-AUTHORITY-1` forbids agent publication until
a bounded lane is designed; `vuldin-768` is that design task. A format that
makes clauses smaller and requirements explicit lowers the cost of each human
review and makes a future bounded lane easier to audit; it does not remove the
need for the owner decision.

## 4. What this means for improvement

The model's governance layer is strong: immutable revisions, content-bound
human approvals, baseline/project separation, batch review, generated edits,
revalidation and enforced machine rules. The weak layer is inside the clause:
there is no requirement-level structure, no normative grammar, no history/diff
surface beyond the raw store, no format schema and no spec-quality lint despite
the clause that promises one. External tools are weaker on governance but
stronger on exactly that layer: requirement statements, scenarios, delta
operations, validation and test links.

The research also examines a private project, `wasm-spec`, that manages a typed
record graph in Git while using YAPA for tasks, leases and waiting items. Its
requirement IDs, JSON Schemas, evidence checks and generated views are the
strongest available model for the layer YAPA is missing.

The concrete proposal is in
[recommendations](spec-management-recommendation.md): keep the clause,
authority, revision and approval model, and add a small requirements layer,
a warning-only style guide/linter, JSON Schemas for the machine blocks,
complete baseline records, and history/diff surfaces — then let task checks
cite requirement-level IDs and avoid sending the whole spec to every
assessment.

## Method

Counts were computed from `~/.local/share/yapa/store/project-yapa.json` on
2026-12-31: revision documents of type `project_spec_revision`, their
`metadata.clauses` and content, task `spec_check` and `spec_change_batch`
metadata, and approval documents of type `project_spec_approval`. Clause bodies
were parsed with the same heading rule as `format.ts` but with a simple
line-based splitter, so characters are content characters and numbers are
approximate for prose-level metrics (sentence and word counts). Baseline
history was read from Git (`git log -p` on `packages/core/specs/default-project-spec.md`
and `packages/core/src/specs/baseline.ts`). The figures are a snapshot; the spec
changed at revision 39 while this assessment was being written.
