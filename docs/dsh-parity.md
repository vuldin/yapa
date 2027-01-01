# YAPA × DSH — feature parity and integration notes

What the DeepSeek Harness bundle covers relative to the Claude Code plugin,
what was found while making `@vuldin/yapa` a first-class DSH bundle on DSH
0.4.0-rc.1 (verified against 0.4.0-rc.2), and what is deliberately different.
Keep this current when either
frontend gains a capability: a gap here is a bug report against the bundle, not
a documentation preference.

## 1. Surface matrix

| Capability | Claude Code | DSH bundle | Status |
|---|---|---|---|
| Tools | MCP server (`mcp__yapa__*`) | `ctx.tools.register`, `yapa_*` names | Parity (names differ by prefix only) |
| Project specs and task admission | Auto-provisioned baseline; `project_spec` tool, spec check/gate fields in task tools, `yapa spec show` CLI | Auto-provisioned baseline; `yapa_project_spec` tool, spec check/gate fields in task tools, status and task cards; a Session panel **Spec → Open** action that opens the active spec with a rendered view and a Markdown editor whose save publishes a human-approved revision (editing is DSH-only by design; other frontends use spec-change requests), plus a **Changes: <batch task id>** link beside **Open** that follows the collection's open project spec-change batch while it has live change items and opens that batch's review and diff; human approval card | Read/admission parity; DSH adds the human-only approval surface |
| Human spec approval | No in-app approval path (recorded deliberate difference: frontends without a YAPA user interface change the spec through spec-change requests; a person still approves) | `yapa_spec_request` opens proactive needs as change items on the project's single open spec-change batch and, for project-yapa, on its separate baseline batch, taking exact generated clause edits per target clause; a batch/request task card lists the change items and its versioned review brief (stale saves refused with the current version/text, one drafting owner at a time) with View Diff / Cancel; batch View Diff applies the stored generated clause edits to the active project or baseline revision with no agent run (missing or non-applicable edits are refused with the reason); a legacy request or `yapa_spec_propose` freezes the batch's change set and shows the diff against the active project or baseline revision, then Approve/Reject on the diff card (Approve publishes a project revision or records a baseline approval and re-checks waiting tasks) or `yapa_spec_publish` through the DSH approval prompt for project specs; `yapa_spec_withdraw_item` / `yapa spec withdraw` withdraw a live item with a reason; the authenticated Web manual-approval form with a live changed-hunk edit diff remains a secondary path | Differences: DSH has the approval UI and interactive proposal tools; Claude Code/other MCP hosts create requests with `spec_request` and read specs, approval stays with a person |
| Always-on rules | MCP server instructions + `CLAUDE.md` block | `systemPrompt.section` order 190 | Parity |
| Prompt recall | `UserPromptSubmit` hook | `agent/pre-step` injector, `source: {kind:'yapa', form:'recall'}` | Parity |
| Session start | `SessionStart` hook | first `agent/pre-step` per scope | Parity |
| Capture after each turn | `Stop` hook → extractor | `session/event` → `turn/end` → extractor | Parity |
| Compaction capture + harvest | `PostCompact` hook | `session/event` → `compaction/summary` | Parity |
| Session end | `SessionEnd` hook → journal | `session/disposed` → journal | Parity |
| Session worktrees | `SessionStart` hook creates or reuses the session's git worktree and names it in context; `SessionEnd` removes a clean one and retains a dirty one | `agent/pre-step` creates and enters the session's git worktree (via `ctx.worktrees` or the working-directory service); the context shows it; `session/disposed` removes a clean one and retains a dirty one | Parity for DSH and Claude Code; hookless MCP hosts get the standing-rule guidance only |
| Integration lifecycle and merge gate | `act` `finish` runs the lifecycle for the session worktree, records merged PR/merge-commit evidence, or blocks with `needs-human`; calling finish again after a person merges the stored PR verifies and records that merge and continues the same path; completion refuses unmerged integration. Direct `task_integrate` is legacy and refused by hooks | `yapa_act` `finish` plus the same core policy, lifecycle guard, review task and `needs-human` blocking; direct `yapa_task_integrate` is refused by the pre-tool hook | Parity; the baseline policy defaults to a human merge, while project-yapa's spec delegates gate-passing code merges to agents |
| Skills | `/yapa:standup`, `/yapa:work`, `/yapa:statusline`, `/yapa:ready-done` | `yapa-standup`, `yapa-work`, `yapa-ready-done` (plus `yapa-reconcile`) | No statusline skill: the Session panel section is automatic |
| Status / health | `yapa statusline …` | YAPA section in the DSH Session panel (Host `/api/yapa.status` + Client section) | Information parity, different surface: version, sync (when configured), scope, release hint |
| Session tasks | not in Claude Code UI | this session's claimed tasks, then the collapsed action lists **Needs a person** and **Ready for agent**, in the same Session panel section | Other sessions' claims are not listed; the two lists hold every unclaimed visible open task, the same in every session, paged 15 entries at a time on the Host; each task row marks its lifecycle stage; program trackers are rows but not counted; the ready list uses the shared ready-queue classification and names an agent-side wait |
| Flow metrics | `yapa flow` CLI | `yapa flow` CLI (the Session panel shows no flow rows) | Same core flow report |
| Sync | background cycle + prompt-hook pull | background cycle; `yapa_sync` | Parity except the per-prompt pull (DSH pulls in its 5-minute cycle) |
| `yapa scope` | CLI + MCP scope tool | `yapa_scope` | Parity |
| `yapa task …` | CLI | `yapa_task_*` tools | Parity (CLI's JSON/exit-code contract is for scripts) |
| `yapa memory expire` | CLI | `yapa_memory_expire` | Parity (new in this change) |
| `yapa memory harvest-summaries` | CLI, `--save`/`--apply --from` | `yapa_memory_harvest_summaries`, `save`/`from` params | Parity (new in this change) |
| `yapa capture status` | CLI | `yapa_capture_status` | Parity (new in this change) |
| `yapa janitor status` | CLI | `yapa_janitor_status` | Parity (new in this change) |
| `yapa janitor run` | CLI | `yapa_janitor_now` | Parity |
| Automatic findings sweep | MCP background timer | effect-scoped native interval (lifecycle) | Parity: conservative, daily, one run per machine |
| Automatic compaction | MCP background timer | effect-scoped native interval (lifecycle) | Parity: daily, one group, recoverable |
| Tasks from capture | extractor + `capture` | extractor + `capture` | Parity: same policy, dedupe and cap |
| Task supervisor (auto create/claim/close) | `UserPromptSubmit` + `PostToolUse` + `Stop` + `SessionEnd` hooks | DSH plugin (`tasksEnabled`, default on) | Parity for session-task adoption/claim, todo and tool context, work-item application and session-end release. Claude Code has no goal or DSH flow-router signal; flow adoption uses a named workstream parent or the primary task's parent |
| Claim before work (claim gate) | `PreToolUse` hook claims the session's task and denies via `permissionDecision: deny` when no admissible claim exists; in `YAPA_CLAIM_GATE=warn` mode a warning reaches the agent through `PostToolUse` `additionalContext` | `tools/pre-execute` claims and denies; in `YAPA_CLAIM_GATE=warn` mode the warning is attached to the tool result in `tools/post-execute` | Parity: one core decision (`claimBeforeWork`), same candidates, same `YAPA_CLAIM_GATE` setting (default `deny`; explicit `warn` and `off` modes). Claude Code has no goal signal, so its candidates are the primary, prompt-named ids and the task created this turn |
| Task-backlog reconciliation | `cleanup:reconcile` cleanup item; no scheduled audit | `cleanup:reconcile` + `cleanup_key`, `reviewed`/`verified_commit`, `yapa-reconcile` skill, weekly per-workspace schedule (when `tasksEnabled`) which starts with a task-accuracy audit | DSH-first: review metadata, cleanup item and audit are core; Claude Code has the item, `task_audit` and the standup audit step, but no scheduled reconciliation/audit yet |
| Task-accuracy audit | `task_audit` tool + `yapa task audit` CLI | `yapa_task_audit` tool | Parity (new in this change) |
| `yapa sync repush` | CLI | `yapa_sync` action `repush` | Parity (new in this change) |
| `yapa waiting` | CLI + `waiting` tool | `yapa_waiting` | Parity |
| `yapa coord …` (bare leases/counters) | CLI | none | Deliberate gap: task claims cover the agent-facing need; bare leases are for scripts. Tracked below. |
| `yapa memory sweep-findings` | CLI | `yapa_memory_sweep_findings`, `save`/`from` params | Parity (new in this change); the `yapa-work` skill's `cleanup:findings` now works without the CLI |
| `yapa hooks install/uninstall/print` | CLI | none | Not applicable: DSH is a native plugin with no hook CLI. |
| Status | `status` tool | `yapa_status` | Reports the embedded store path, username and sync state |
| Display metadata | Claude Code plugin manifest | `locale/{en,zh}.json`, `icon.svg`, `docs/DETAIL.md` | Present; rendered display not verified (no browser control) |

## 2. What changed to make it a first-class bundle

- `packages/dsh/package.json` now declares `dsh.bundle.patch =
  ./cordis.patch.yml`, `engines.dsh: ^0.4.0-rc.1`, the display exports, and its
  own `repository`/`homepage`.
- `cordis.patch.yml` inserts the `yapa` row. Users no longer edit the profile
  patch by hand.
- The package is named `@vuldin/yapa` (see issue 7).
- `scripts/build-dsh-plugin.mjs` bundles `@yapa/core` into `dist/index.js`, so
  the published package needs no unpublished workspace dependency. `pg` and
  `@huggingface/transformers` stay external and are declared as dependencies.
- DSH peer ranges were moved to `^0.4.0-rc.1`, with the prerelease branch
  explicit (the guide's node-semver warning).
- The plugin was ported to the DSH 0.3 APIs (section 3) and then to 0.4, and
  five maintenance tools plus the `repush` action were added (section 1).

## 3. DSH API changes and how YAPA adapted

### DSH 0.4 (0.3.0-rc.1 → 0.4.0-rc.2)

- **Timer service moved to `std:timer`.** A hard `timer` injection would now
  prevent activation. YAPA no longer injects a timer service at all: the five
  maintenance loops (decay, janitor, findings sweep, auto-compaction, summary
  harvest) use effect-scoped native intervals, unref'd and cleared on plugin
  disposal. The unused hard `agents` injection was dropped too; the service is
  read opportunistically through `ctx.get('agents')`, so the inject list now
  contains only services YAPA requires to run.
- **LLM type maps moved to `@deepseek-ai/dsh-llm/types`.** The
  `MessageSourceMap` augmentation for YAPA's durable `yapa` messages and the
  synthetic `aux` kind now declares on that module, per the 0.4 guide; runtime
  message contents and logs are unchanged.
- **Client slots are compile-time checked.** Exact-pinned, type-only devDependencies on
  `dsh-client-ui-slots`, `-session-panel`, `-conversation`, `-tool` and
  `-plugin-manager` pull their `SlotMap` merges into the TypeScript program;
  `packages/dsh/src/client/contracts.ts` uses `PropsRuntime` for the four slots
  YAPA registers into (`conversation.session.panel.section`,
  `conversation.input.dock`, `tool.call.toolview`, `plugins.bundle.config`).
  No DSH client package is imported at runtime (the browser bundle still
  depends only on the provided React).
- **Compatibility guard.** The `@deepseek-ai/dsh-*` devDependencies are exact
  pins of the tested release; the committed lockfile pins the tree.
  `npm run check:dsh` fails when a DSH devDependency is not an exact pin or
  does not match the installed package, when `engines.dsh` or a peer range no
  longer covers the installed DSH packages, or when those packages disagree;
  it is part of `npm test`. `npm run check:dsh:latest` also requires the
  latest published `@deepseek-ai/dsh` (its `latest` dist-tag) to be inside the
  declared range; `npm run check:dsh:canary` additionally requires that newest
  release to be the tested one. Release preflight runs the strict check, and
  `.github/workflows/dsh-compat.yml` runs the canary weekly.
- **Guide items reviewed, not reaching YAPA:** Cordis boolean listener options,
  `agent/request-finish`, agent factories and `agentCarrier`, the
  auxiliary-model settings move (YAPA's own auxiliary calls still read
  `agent-default-model`), Cordis associated `:` keys, jobs detach, workspace
  environment / identity-by-id changes (YAPA passes `workspaceId` and reads the
  session cwd; the worktree and working-directory services are looked up
  dynamically), workspace files, session search, subagent fork, team mode,
  session-stop ids, transcript width variables, Forge service domains, PTC
  runtime, input-trigger composition, CUA, credentials-at-startup,
  compaction-basic, session persistence, SSH hosts, and the workflow/Ralph
  removal.
- **0.4.0-rc.2:** its guide adds only the default new-text-file mode for DSH's
  `write` / `apply_patch` tools, which YAPA does not use; the 0.4.0-rc.2 type
  packages build and test cleanly.

**Updating for a new DSH release:** bump the exact-pinned `@deepseek-ai/dsh-*`
devDependencies and the `engines.dsh` and peer ranges in
`packages/dsh/package.json`, read the new version's DSH upgrade guide for
items touching the surfaces in section 1, run
`npm install && npm run build:all && npm test`, and finish with
`npm run check:dsh:canary`. A DSH version outside `engines.dsh` is skipped by
DSH; a version inside it that has not been tested is what the canary flags,
and a loose devDependency range is refused by `check:dsh`.

### DSH 0.3

1. **Settings namespaces are gone.** `settingsNamespace` and
   `ctx.settings.register(ns, Config, {applies:'live'})` no longer exist;
   `ctx.settings` is now `SettingsForms` (native config forms). YAPA's config
   is the `yapa` row's `config:`; an ordinary field change restarts the plugin
   and re-runs `apply`. The old `~/.dsh/settings.yaml` `yapa:` section is
   imported into the row once by DSH's migration. The aux-LLM default route is
   read from `ctx.settings.describe()` (`agent-default-model`).
2. **Approval policy moved.** `effectiveApprovalPolicy(session.events)` is
   gone; the service exposes `ctx.approval.overrideOf(session)`. The fallback
   for a session without an override remains `DSH_PERMISSION_MODE`
   (`danger-full-access` = `never`), matching the base profile.
3. **Message sources are per-producer.** The shared `{kind:'plugin'}` source
   was removed. `injector.ts` augments `MessageSourceMap` with a `yapa` kind
   (`form: 'recall'`); the session validator only requires a non-empty string
   kind, so resumed sessions keep working. Existing messages written with
   `kind:'plugin'` by older versions remain readable (unknown kinds fall
   through); new injections use `yapa`.
4. **`ctx.tools.execute` is a batch API.** It takes
   `{calls: ToolCallBlock[], signal, agent?}`, not `{callId, name, arguments}`.
   The schedule bridge now mints a `ToolCallId` and JSON-encodes its arguments.
5. **`CallId` → `ToolCallId`** in `@deepseek-ai/dsh-llm`.
6. **Content blocks are readonly.** `response-capture.ts` casts now use readonly
   arrays; behavior is unchanged.
7. **The npm name `yapa` is taken** (`yapa@0.2.0` on the registry, not this
   project). The DSH package is `@vuldin/yapa`; the loader row id stays `yapa`, and
   the display title comes from `locale/en.json`.
8. **`@yapa/core` is unpublished.** The bundle build inlines it, so an npm
   install has no 404 dependency. Core stays a devDependency for types/build.
9. **Linked-peer warning from pnpm.** Installing a local `link:` prints a
   warning that peer dependencies will not resolve from the target
   `node_modules`. In this checkout the linked package resolves them from the
   workspace and loaded correctly; a published install resolves them from the
   DSH installation. Worth reporting to the guide: the warning is noisy for
   `link:` and the guide's install section could mention it.
10. **`onnxruntime-node` has a postinstall.** DSH's pnpm can report pending
    build scripts. The package ships prebuilt binaries and loads without the
    script (verified), but a profile that blocks builds may need
    `allowBuilds`. The install doc says so.

## 4. Open issues to report upstream

- **No plugin-owned hot-reloaded settings namespace in 0.3.** Restart-on-change
  is workable, but long-lived plugins that watch values (sync interval, store
  path) lost the in-place re-apply seam. A volatile-field read helper or a
  documented replacement would help; YAPA's docs now describe the restart
  behavior.
- **`ctx.tools.execute` batch migration is a breaking change** for plugins that
  dispatch one tool (the schedule bridge pattern). A single-call overload or a
  migration note in the upgrade guide would help.
- **No registered message-source vocabulary.** The augmentation works, but
  producers must edit a module augmentation to get a typed source; a runtime
  registration surface (or a documented `kind: 'plugin'` replacement) would be
  clearer. The session validator accepts unknown kinds, so this is type-only.
- **Config forms show field names, not descriptions.** Schemastery fields in
  `packages/dsh/src/config.ts` carry no descriptions, so the native form is
  less readable than the Claude Code plugin's `userConfig` labels. Add
  `.description()` if schemastery supports it, or ship a UI card once the
  client build is available.
- **Secret config fields.** The sync database URL lives in the DSH
  credentials service under `YAPA_SYNC_DATABASE_URL` (vuldin-752); a
  `syncDatabaseUrl` found in the row is moved there on start. The row field
  remains only so older profiles still load.
- **`yapa coord …`** (bare leases/counters for resources that aren't tasks) is
  intentionally not exposed. Revisit if agent workflows need non-task leases.
- **No Claude Code status line.** DSH has no terminal-style status line. Instead
  the bundle's client half registers a YAPA section in the Session panel
  (`conversation.session.panel.section`, not the live-work
  `sessionPanelActivities` island). It shows version, sync (when configured),
  and collection health, plus the session's claimed tasks, then two collapsed
  action lists: **Needs a person** and **Ready for agent**. Each row marks its
  lifecycle stage beside the task id. `yapa_status` and `yapa_capture_status` remain the detailed
  tool surfaces. Every task row's task ID is a button that opens a full-width
  task card above the composer in the current Session with the
  task's current details, including its definition-of-ready and experiment
  fields, any fields still missing for readiness, the active spec revision,
  the task's spec check, its admission gate and next actor, and any
  spec-change request. A ready task under Ready for agent and not blocked offers **Start here** and **Start in new
  session**, claiming it for the chosen Session before sending the work
  prompt. A proposed task offers **Move to ready** (acceptance in one decision
  when its current spec check conforms and its definition of ready is
  complete; new proposals get suggested value, acceptance and size_hint at
  creation, while legacy proposals missing fields show them; when a spec gate
  blocks admission, the gate and reason are shown instead), **Reject** (closes
  it as cancelled with the standard review reason), **Close**, and **Edit in
  session** / **Edit in new session** (a refinement prompt that fills missing
  details while keeping the task proposed and does not ask for acceptance or
  start work). A pending task whose check is missing, stale or non-conforming
  still offers Start when its gate is agent-side; the claim attempt runs a
  fresh check and refuses the start when the task cannot be admitted. A pending
  task behind a human-next spec gate is not offered a start action. A
  spec-change batch or legacy request task opens on a scrollable pop-up: a
  batch lists its change items (clauses, goal, detail, waiting tasks), and the
  review brief (goal plus generation detail) is editable in a field saved with
  the brief version it started from — a stale save is refused with the current
  version and text and the edit kept, and another drafting owner is named —
  with **View Diff** and **Cancel**. Editing the text saves it on the task
  (a versioned write for a batch). Agents open proactive needs with
  `yapa_spec_request`, which appends a change item to the one open batch for
  the project target (or, in project-yapa, the separate baseline batch). For a batch, View Diff
  applies its generated clause edits to the active project or baseline spec
  with no agent run (a missing or non-applicable edit is refused with its
  reason); a legacy request may ask this session's agent to propose it. It then shows only the changed sections with their clause diffs and
  additions/removals marked (or changed hunks when text outside clauses
  changes), with Approve and Reject and a stale-proposal warning when the
  active revision moved; a baseline proposal shows baseline-specific wording and
  Approve records a human baseline approval instead of publishing a project
  revision. Close dismisses that pending proposal without publishing and closes
  its diff window on every surface; a stale window whose proposal is no longer
  pending closes the same way. Cancel closes the pop-up without generating a diff.
  **Edit spec manually** remains a secondary path for a project target with a live changed-hunk edit
  diff and the human-only approval form that loads the active spec and requires
  the expected revision and evidence; baseline cards hide it. A proposal is shown in only one diff window: when the composer proposal dock already shows the same
  proposal, the task card suppresses its duplicate diff, and while the task card is showing it the composer dock hides it. The card does
  not offer an ordinary start action. An agent can instead propose the revision with `yapa_spec_propose`: the
  session shows its changed hunks in a card above the message box, with
  Approve and Reject buttons (or the agent calls `yapa_spec_publish`, which
  publishes a project revision only after the person approves that call in DSH's approval
  prompt; a baseline proposal is approved only on the card). A new Session is opened in the same
  workspace only when a new-session action is chosen. Claimed tasks show
  details only; an unclaimed verifying task under Ready for agent offers **Start**, which claims it
  in place; a task the shared classification puts under Needs a person offers no Start and
  the start route refuses it; **Close/Dismiss** closes the card.
  A parent (program) task is a tracker, counted in no list's task total. It is
  listed under Needs a person when it needs a person; otherwise, when one of
  its children is Ready for agent, it is grouped in Ready for agent with those
  children indented under it; with no agent-work child it follows its
  children's next actor, or stands in Ready for agent when it has no visible
  child. A child
  shown elsewhere carries an **Under …** parent reference labeled
  `<parent-id>: <parent-title>`. Every parent and child remains individually
  expandable.
- **A linked local bundle does not hot-reload after its `dist` changes.**
  `install_bundle` applied the first time (`application: applied`), but after
  rebuilding the linked checkout, `set_plugin` on `include:yapa` returned
  `application: restart-required` / `restartReason: "module-comparison"`
  ("DSH could not compare loaded plugins with their files"). Restart the app to
  pick up later builds of a `link:` install. A published package that changes
  version should take the normal bundle path; this is specific to a linked
  local directory whose files changed in place.

## 5. Verification log

- `npm run build` and `npm test` at the repo root after the port.
- `packages/dsh` `tsc` against DSH 0.3.0-rc.1 packages; bundle build
  (`scripts/build-dsh-plugin.mjs`).
- `packages/dsh` suite: 48 tests pass (including the new maintenance tools).
- `plugin_manager install_bundle` on `/home/vuldin/projects/yapa/packages/dsh`:
  `application: applied`, no warnings; live `Tool.listTools` showed the 34
  `yapa_*` tools available before the findings-sweep tool was added (35 in the
  rebuilt bundle); `Config.listConfigs name=@vuldin/yapa` shows the `yapa` entry
  with a projected schema; `yapa-standup` / `yapa-work` appear in the skill
  catalog; the injected context renders the `# YAPA Context` block. After the
  rebuild, `set_plugin` reported `restart-required` (section 4); after the
  restart, the updated rules and the `yapa_memory_sweep_findings` tool schema
  are live in the running session, and `Config.listConfigs name=@vuldin/yapa`
  still shows the `yapa` entry on DSH 0.3.0-rc.1.
- Rendered display (icon, locale title/description, detail page) was not
  verified: no browser control in this session. The files and declarations
  were checked directly.
- After the aux-LLM routing and capture-status wording fixes, `npm run
  build:all && npm test` passes again with the same counts, and the shared
  store's `vuldin-5` task and the two review memories are updated (task
  complete; old-source question answered; cumulative-counter finding
  resolved).
- Clean-profile install tests (temporary `DSH_HOME`, `dsh plugin --profile …
  add <tarball>`):
  - the npm tarball exits with `ERR_PNPM_IGNORED_BUILDS` for
    `onnxruntime-node`/`protobufjs`; after adding the documented
    `allowBuilds` to the profile's `pnpm-workspace.yaml` it installs and runs
    the postinstall scripts;
  - the bundled release tarball (`vuldin-yapa-1.22.0-dsh.tgz`, 153 MB)
    installs with no `allowBuilds` and its `pg`, `@huggingface/transformers`
    and `onnxruntime-node` resolve from the package's own `node_modules`.
  - the exact release URL
    `https://github.com/vuldin/yapa/releases/download/v1.22.0/vuldin-yapa-1.22.0-dsh.tgz`
    installs in a fresh profile as `@vuldin/yapa 1.22.0`.
  `@vuldin/yapa@1.22.0` is published (public) and installs from the registry
  in a fresh profile with the documented `allowBuilds`; the listing preflight
  passes.

### DSH 0.4 port (2026-12-31)

- `npm run build:all` and `npm test` pass at the repo root: core 1,347
  passed / 33 skipped, DSH 635 passed, MCP 260 passed, release-asset tests 23
  passed, and DSH-compatibility tests 17 passed; the offline `check:dsh`
  guard passes.
- The `@deepseek-ai/*` devDependencies are exact pins at 0.4.0-rc.2 (Cordis
  4.3.0, Schemastery 3.21.0), the committed lockfile pins the full tree, and
  `npm ci --ignore-scripts` succeeds.
- `packages/dsh` `tsc` and both bundles compile against DSH 0.4.0-rc.2
  packages; the type-only client slot contracts compile. The 0.4.0-rc.2
  package's upgrade guide adds only the default new-text-file mode for DSH's
  `write` / `apply_patch`, which does not apply to YAPA.
- `npm run check:dsh` and `npm run check:dsh:canary` pass: `engines.dsh:
  ^0.4.0-rc.1` covers the 14 installed DSH packages at 0.4.0-rc.2, and the
  latest published `@deepseek-ai/dsh` is 0.4.0-rc.2.
- The rebuilt bundle activated in an isolated DSH 0.4.0-rc.1 host (temporary
  `DSH_HOME` and `HOME`, a copy of the Desktop profile with YAPA linked to
  this checkout, sync disabled): `GET /api/yapa.status` returned 200 with
  `version: "1.24.0"`, `tasksEnabled: true` and `sync.state: "disabled"`. The
  isolated host reported three Desktop-only bundles missing (agent bridge,
  tokens, market); none is YAPA. The client browser section was not rendered
  in a real browser (no browser control); its bundle compiled and its slot
  names are checked against the 0.4 client type packages.
- Claude Code side rebuilt into `plugin/dist` (v1.24.0); the built MCP bundle
  answered an `initialize` request with `serverInfo: yapa 1.24.0`. The
  generated `plugin/dist` changes were restored: they are release artifacts,
  not part of this feature commit.
- Not verified in this pass: a full Desktop restart with the rebuilt bundle
  installed into the live profile (the running session cannot restart
  itself); the isolated host above is the equivalent activation check.

## 6. Deliberate differences

- **No per-prompt remote pull.** Claude Code's hook pulls the active collection
  before each prompt; DSH pulls in its background cycle, so a teammate's
  just-written memory can be up to one cycle late. This is a DSH design point,
  not a regression.
- **No Claude Code status line or hook CLI.** Those are Claude Code surfaces.
  DSH shows sync health in the Session panel's YAPA section instead.
- **Aux-LLM routing is the harness's.** Claude Code falls back to
  `claude -p --model haiku`; DSH routes through `ctx.llm` (or the configured
  default model). This is the intended platform difference.
- **Human spec approval is DSH-only for the approval surface (recorded deliberate difference).** In DSH a person approves through
  the proposal card (`yapa_spec_propose` shows the diff with Approve/Reject) or
  the approval prompt (`yapa_spec_publish`); an agent proposes but cannot approve or the authenticated task-card route. MCP tools can read specs and
  task checks but have no approval path; spec revision 3 (YAPA-SCOPE-1) makes
  this a gap to close (vuldin-765).

## 7. Registry submission (awesome-dsh-plugin)

The guide's listing is one YAML file in
[`awesome-dsh-plugin/awesome-dsh-plugin`](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin):
`data/plugins/vuldin__yapa--packages-dsh.yml` (a monorepo subpackage entry).
The listing name stays `vuldin/yapa#dsh` (the GitHub repo); the npm package is
`@vuldin/yapa`. Users find it in DSH's **Plugin Market** (`dshmarket`) by
searching for YAPA; the market installs the release pinned by the listing
(currently its prebuilt release tarball, or the npm package once the registry
mapping is live). Manual install: `dsh plugin add @vuldin/yapa`. See
[install.md](../packages/dsh/install.md) for the full method.

```yaml
url: https://github.com/vuldin/yapa/tree/main/packages/dsh
name: vuldin/yapa#dsh
category: memory
description:
  en: Durable, project-scoped memory and tasks with per-prompt recall, turn capture, summary harvest and optional team sync.
  zh: 持久、按项目归类的记忆与任务，含逐提示召回、逐轮捕获、摘要梳理与可选团队同步。
tarball: https://github.com/vuldin/yapa/releases/download/v1.24.0/vuldin-yapa-1.24.0-dsh.tgz
```

Checklist against the guide:

- `dsh.bundle` in `packages/dsh/package.json` with `cordis.patch.yml`: yes.
- Repository older than one day, real working code, actively maintained: yes.
- `dsh-plugin` topic on the GitHub repo: added (live).
- Prebuilt tarball attached to the `v1.24.0` release and install-tested from
  its release URL (live). npm `@vuldin/yapa@1.24.0` is published (public); a
  storefront install can use it (the guide's 24-hour pnpm delay applies; name
  the version to test immediately).
- Listing PRs:
  [awesome-dsh-plugin/awesome-dsh-plugin#22857](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/22857)
  added the entry (merged); #23156 updates its tarball to the `v1.24.0` release.
- Publication gate: release/tag/assets, then npm publish and verification,
  then any listing/marketplace PR. The project spec's `yapa-rules` (prepared
  in `scripts/project-yapa-rules.json`), `scripts/project-yapa-release-steps.json`
  and `scripts/release-preflight.mjs` record and enforce the order.
- Icon: optional for the listing (it needs a GitHub-hosted raster PNG/JPEG/WebP;
  the bundle's own `icon.svg` is for the DSH plugin manager, not the list).
- One entry, under the three-entry limit; `category: memory` matches what the
  plugin does.
- Release naming: tag and title are `vX.Y.Z` (`v1.24.0`); all historical
  release titles were normalized to their tags, and the release flow template
  records the convention.

## 8. Review notes (resolved or accepted)

An independent review of this change split the diff by file. Three findings
were checked against the core/DSH sources:

- **`sweepExpiredMemories(undefined, …)` is safe.** A JavaScript default
  parameter applies to an explicit `undefined`; a fresh note is not a
  candidate (verified directly against core). No change needed.
- **Saved-plan `yapa_memory_sweep_findings` follows the CLI.** It drops `keep`
  entries before `applySweep`; a newer note demoted to `keep` stays open, and
  `applySweep` re-checks the newer note and the current "already superseded"
  set. Closing the older finding therefore keeps the knowledge in the open
  newer note. This is the CLI's behavior too.
- **`Last harvest job: … 0 of 0` is cosmetic.** The line appears whenever the
  hourly job has a record, matching `yapa capture status`; it is not a failure
  signal.

Accepted as minor/no action:

- The four API keys and `syncDatabaseUrl` carry `role('secret')`; whether the
  native form round-trips a redacted secret across an unrelated edit is
  unverified here. DSH's form contract says path edits preserve fields the
  client did not receive; confirm in the UI before relying on it.
- `@deepseek-ai/dsh-compaction`, `dsh-skill` and `dsh-user-approval` are
  type-only imports and sit in `devDependencies`; add them to peers if the
  manifest policy tightens. They are provided by the host.
- `@huggingface/transformers` and `pg` stay in `dependencies` even though the
  bundle's own source never imports them: the bundled core does (a dynamic
  import and a static `pg` import), so the published package needs them.

### Aux-LLM empty-content capture failures (fixed)

A second active session reported `YAPA auxiliary LLM call finished without
content (reason: [object Object])` and extractor JSON parse failures. The
0.3 default route (`deepseek-flash`, reasoning `high`) could spend the
4,096-token aux output cap on reasoning, returning no text or truncated JSON;
the error also interpolated the finish-reason object as `[object Object]`.
This was not caused by the bundle conversion — the 0.1 plugin had the same
`ctx.llm.stream` call — but the DSH 0.3 route made it visible.

Fixed in `llm-bridge.ts`: aux calls use `reasoningEffort: 'off'`
(no per-plugin override), the output cap fallback is 8,192, and
the failure names the finish reason (`max-tokens`, `stop`, …). `tsc` and the
48 DSH tests pass; a restart applies the bridge change. The other session's
task `vuldin-5` records the same diagnosis.

### Capture-status counters are cumulative (fixed)

`yapa_capture_status` (and `yapa capture status`) summed the whole window, so
the failures from before the bridge fix kept looking current even after a
clean run. The output now labels those counts **cumulative** and always prints
`Status: OK` or `Status: FAILING`; `Last success`/`Last error` remain the
current-health signal. The same wording is in the CLI.

### Old `{kind:'plugin'}` session messages (answered)

The review lane asked whether DSH 0.3 session format V4 rejects the old
`{kind:'plugin', plugin:'yapa'}` source at admission and whether
`{kind:'yapa', form:'recall'}` survives resume. Verified against the running
DSH 0.3.0-rc.1:

- `assertMessageEventShape` only requires `source.kind` to be a non-empty
  string; it has no allowlist. Old `plugin` messages remain readable, and the
  new `yapa`/`aux` kinds pass the same check.
- `tsc` accepts the `MessageSourceMap` augmentation in `injector.ts` (module
  augmentations are program-global, so `index.ts` does not need a duplicate).
- A live session log contains `{kind:'yapa', form:'recall'}` messages across a
  resume and the session continues, so the shape is accepted.

No migration is needed for old YAPA logs on this DSH version. If a future DSH
release starts rejecting unknown source kinds, a one-time rewrite of the old
`plugin` source in stored logs would be required.
