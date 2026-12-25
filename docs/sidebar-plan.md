# YAPA in the DSH right sidebar: split, task-view routing, and implementation plan

Status: planning deliverable for **vuldin-1276** (which absorbed **vuldin-1293**). Planning only — no
sidebar code is implemented by this task. The investigation part of this document evaluates the new
task-link visualization option requested on 2026-12-20: clicking a task link in the Session panel opens
the appropriate task view in the DSH right sidebar instead of the current pop-up above the composer.

## Summary and recommendation

Proceed with the right-sidebar tab approach as an **opt-in task visualization option**, not as an
immediate replacement for the current task card. The installed DSH exposes a public right-sidebar
extension point that can register YAPA tab types, open them on click, expand the sidebar, persist tab
identity per Session, and let a YAPA tab render a task view. No DSH core changes are required.

The work is mostly on the YAPA side: extract the existing task-card body into a shared view, register
YAPA right-sidebar tabs, add a `popup`/`sidebar` visualization setting with pop-up fallback, add a
single-task read route for restored or refreshed sidebar tabs, and update the Session panel click path.
Moving the Spec UI or spec-change task review out of the Session panel/composer dock is a product
interface change and needs a human-approved project spec revision first; task-detail opening can ship
behind the option without moving those spec surfaces initially.

Two DSH limits shape the comparison: the sidebar exists only while a Session is on screen (so not on
global non-Session panels), and side-by-side use is only in the normal presentation on a wide viewport —
fullscreen/narrow screens cover the conversation, and two task views side by side need the two-pane
split (or a floating panel). The pop-up remains useful as the fallback and as the overlay presentation.

## Verified DSH sidebar capabilities

Checked against the running installation: DSH `0.3.0-rc.1` (Desktop package `dsh-desktop-next`
`2.0.27-next`). Sources: `@deepseek-ai/dsh-client-ui-sidebar-right` `README.md` and
`src/client/{service.ts,tab-registry.ts,contract/slots.ts,contract/params.ts}`,
`@deepseek-ai/dsh-client-ui-conversation` `README.md` (blank-Session behavior), plus live
`cordis_inspect` results for the `sidebar.right.pane.tab` slot and the `layout` client service.

| Capability | What the installed DSH provides | Implication for YAPA |
| --- | --- | --- |
| Surface | One right-sidebar docking surface per Session, in the frame's right column, with normal (push, conversation makes room) and fullscreen presentations. On viewports below 768px an expanded panel opens fullscreen automatically. | A task view can sit next to the conversation on wide screens; on narrow screens it covers the conversation. |
| Tab-type registration | `ctx.sidebarRightTabs.register({ id, kind, patterns?, priority?, canOpen?, multiple?, title, guide?, keepMounted? })` registers the type; `ctx.slots.register({ name: 'sidebar.right.pane.tab', key: definition.id }, Body)` registers its body. Both live in the plugin's `ctx.effect`. | YAPA can register its own tab types from its existing client bundle; no Harness Client package import is needed. |
| Body context | The body is a `sidebar.right.pane.tab` keyed slot body with the standard Session props and `useTabInfo()` giving `sidebar` (`expanded`, `fullscreen`), `panel` (`id`, `isFloating`), and `tab` (`id`, `visible`, `navigation`, `signal`, `actions.openTab/close`). | The YAPA view can use the same `taskActions` and Session/workspace hooks as the current panel and dock; `tab.actions` can close the tab for Cancel/Dismiss. |
| Opening | `ctx.sidebarRight.openTab(kind, { params?, paneId?, preferNewPane?, replaceTab?, revealIfOpened? })` opens a page kind. `openResource(address, { kind?, params?, destination? })` opens a `dsh-resource://` address and reveals an existing tab with the same kind/content id. `openContent(kind, content, { key?, destination? })` sends typed transient content. Opening expands the sidebar; a docked tab expands the column in the same step. | A click handler can call the navigation controller directly. Resource addresses are the best identity for per-task tabs (see below). |
| Persistence | The per-Session layout, tab records, selection, split ratios, floats and presentation persist in local storage (`dsh.sidebar-right.v1.<sessionId>`). Navigation params and live connections are **not** layout state; content tabs opened with `openContent` close on reload. Resource-tab addresses are retained and providers refetch their content. | Encode task identity in the tab address (a resource address), not only in navigation params, or a reload leaves a task tab with no task id. Tabs must refetch by id. |
| Splitting and space | Docked panes are limited to two horizontal panes with 20%–80% divider ratios; splitting requires enough room, otherwise the split is disabled. Tabs in one pane are shown one at a time. Floating panels are available. | Two tasks can be compared side by side only with the two-pane split or by floating; multiple task tabs in one pane switch, not compare. |
| Guide | A tab type that declares `guide` entries appears as a card on the sidebar guide page; picking it opens that type. The guide is the built-in no-tab page. | Register a `yapa.tasks` guide entry so tasks are reachable from the sidebar opener (needed on a blank Session where the Session panel is hidden). |
| Titles | A tab's title is captured from `title(address)` at open time; a live title can be supplied by registering `sidebar.right.pane.tab.title` under the same key. | Register a live title (task id/title) for the task tab so a title change does not go stale. |
| Availability | There is no sidebar surface without an on-screen Session (`ctx.sidebarRight` commands throw when no Session is on screen or its store is unminted). A **blank Session** keeps the header's leading and corner controls, including the right-sidebar opener, while hiding its title, actions, utilities and View tabs; the first message is not required once a Workspace is selected. Without a selected Session (the no-Session start/hero state) the right column shows nothing. | Feature-detect the service and keep the pop-up fallback; never let a sidebar failure break the Session. Verify the blank-Session opener live during implementation. |
| Plugin dependency | The right-sidebar package is shipped with the running DSH (`dsh-client-ui-sidebar-right`). YAPA's client manifest currently injects only `dsh-client-ui-session-panel`. | Treat the service as optional in the client (or declare it only after checking the loader's missing-package behavior), so older/incompatible hosts keep the pop-up. |

## Current YAPA behavior

- The Session panel (`conversation.session.panel.section`, id `yapa`, order 150) polls
  `GET /api/yapa.status` and renders status, the Spec row, claimed tasks, and the
  paged action lists (Needs a person, Ready for agent), with each task row
  marking its lifecycle stage. Every task row's task ID is a button
  (`packages/dsh/src/client/index.ts`, `YapaSection`).
- Clicking the task ID calls `taskActions.open`, which stores `{ task, collection, workspaceId }` in the
  per-session task-card store (`task-card-store.ts`). The task card is a `conversation.input.dock` entry
  (id `yapa-task-card`, order 30, `YapaTaskDock`) rendered full-width above the composer. The spec view
  and spec-proposal docks are separate composer-dock entries. The user calls this the pop-up.
- The card renders a task-state-dependent body: proposed review (Move to ready, Reject, Close, Edit in
  session/new session, missing definition-of-ready fields and spec-gate reason), start (Start here /
  Start in new session; a fresh spec check on claim for ready work), blocked/claimed explanations, and
  the spec-change batch/request review (change items, versioned review brief, View Diff, Cancel, Edit
  spec manually, proposal Approve/Reject with stale warnings). All task mutations go through the existing
  host routes (`/api/yapa.task-start`, `/api/yapa.task-review`, `/api/yapa.task-spec-change`,
  `/api/yapa.spec`, `/api/yapa.spec-approve`, `/api/yapa.spec-edit`) and `createTaskStartActions`.
- The task card is in-memory only for the current Session: no URL identity, not restored on reload, and
  cleared on Close/start/decision. The status snapshot carries full task views for the current Session's
  claims and the current pages of the open lists, but there is no single-task read route, so a restored
  or refreshed sidebar tab needs a new read path.

## Functionality split (Session panel vs sidebar)

The right-sidebar approach is committed (see vuldin-1276 notes): the sidebar hosts multiple YAPA views.
The split below assigns every candidate responsibility explicitly.

| Responsibility | Session panel | Right sidebar | Rationale |
| --- | --- | --- | --- |
| Version, sync health, collection/scope, unavailable/retry notices | **Primary (stays here)** | Only per-view error/empty states | Status is ambient health tied to the Session, not a task visualization; keeping it here avoids duplicating health rows. |
| Task list (claimed by this Session; Needs a person, Ready for agent), lifecycle-stage marks, collapse/pagination | **Primary compact list** (keeps status + rows) | **`yapa.tasks` Tasks view** (browse/select/start; can show the same grouped lists) | The Session panel currently exists mainly to list tasks and must stay useful while working. The sidebar Tasks view is the full task surface available on a blank new-session page where the Session panel is hidden; it also absorbs the need behind vuldin-1275. Share the list component/data source rather than fork behavior. |
| Task link click (task ID / title) | Row links route to the sidebar task view in sidebar mode; fall back to the current card when the sidebar is unavailable or the option is pop-up | Opens/focuses `yapa.task` view for the task | The requested visualization option; the panel remains the list/navigation surface. |
| Task details (view) | Compact row only (id, title, priority, claim/status meta) | **`yapa.task` Task view** — all current detail lines, linked tasks/memories, spec check/gate, claim, notes, origin session | Dedicated non-overlapping place for detail; no height limit above the composer. |
| Task actions (viewing and updating) — propose review, Move to ready, Reject, Close, Edit in session/new session, Start here/Start in new session, blocked explanation | No state-changing task actions in the list; links only | **`yapa.task` view** carries the same actions with unchanged semantics and hosts calls (existing routes/prompts) | One home for task decisions; avoids split-brain card vs sidebar state and duplicate controls. |
| Spec view/edit (active project spec; YAPA-SPECS-2) | Keeps the Spec open affordance until the spec revision allows moving it; the view itself can render in a sidebar `yapa.spec` tab | **`yapa.spec` tab** (read rendered / edit Markdown, save publishes a human-approved revision) | Larger editor belongs in a resizable panel, but YAPA-SPECS-2 currently names the YAPA Session-panel section as the interface; moving it requires a human-approved revision. |
| Spec-change batch/request review (brief edit, View Diff, Approve/Reject, manual edit) | Spec-change task links route to the sidebar task view | **`yapa.task` view, spec variant** (same content as today's spec-change card) | This is the "appropriate view" for a spec-change task. It is an interface change under YAPA-SPECS-2's Session-panel wording; gate it with the spec revision. |
| Agent-initiated proposal dock (composer dock, `yapa_spec_propose`) | Unchanged | None | That dock is attached to an agent tool action/proposal, not a task link; keep it and keep the duplicate-diff suppression when the same proposal is shown in a task view. |
| Task details form / editing task fields in the sidebar | Not in the list | Task view (read + actions as today; richer inline editing is a later enhancement) | The planning task asks to evaluate richer viewing/updating; start by reusing the current action set, then consider inline editing. |
| Project activity (sessions/users on a project and claimed tasks) | None | **`yapa.activity` tab** (phase 5) | Project-level overview, not tied to one task; fits the sidebar's multi-view model. Needs host data across Sessions, so not in the first cut. |
| Velocity/flow visualization (formerly in the Session panel) | None | **`yapa.flow` tab** (phase 5) | Larger analytical visualization belongs in the sidebar; no task-link routing need. |
| Task lineage (which Sessions created/completed which work) | Origin/holder appears in the task view | **Section in `yapa.task` first; optional `yapa.lineage` tab later** | Task fields already carry `createdBySession`, `closedBySession`, `linkedTasks`, `linkedMemories`; a task-scoped lineage section is immediately useful. A project-wide graph is a separate later view. |
| New-session page task surface (vuldin-1275) | Hidden on blank Sessions | **`yapa.tasks` view via the sidebar guide/header-corner opener** (plus optionally a `conversation.hero.options` control that opens it) | The sidebar is reachable from a blank Session and carries task list + start work, so it absorbs vuldin-1275 rather than adding a second hero task UI. Coordinate with vuldin-1275's spec gate (it is waiting on the same kind of scope revision). |
| Visualization option setting | Entry point / docs reference | Governs task-link routing (`popup` vs `sidebar`) | Make the new behavior an option, with the current pop-up as the fallback and initial default. |

## Task-link routing option and per-task view selection

This is the evaluation requested by vuldin-1293 (acceptance item 5).

### Feasibility

Feasible with no DSH core change:

1. YAPA's client `apply` registers a resource tab type `id: '@vuldin/yapa/task'`, `kind: 'yapa-task'`,
   patterns for its address scheme, and a body in `sidebar.right.pane.tab` keyed by that id. It also
   registers `yapa.tasks` as a page type with a guide entry.
2. The task link calls a new client route helper instead of `taskActions.open`. In sidebar mode the
   helper calls the right-sidebar navigation controller, e.g.
   `openResource('dsh-resource://yapa-task/<encodeURIComponent(collection)>/<encodeURIComponent(taskId)>', { params: { collection, taskId } })`.
   The identity is in the address so the same task reveals/focuses its existing tab, a different task
   gets its own tab, and the address survives reload. `openResource` expands the sidebar. A robust
   helper catches a missing service or a thrown open error and falls back to the existing task card.
3. The tab body reads the task id/collection from the tab address/params, requests the task's current
   view from YAPA, and renders the same state-dependent content the card renders today.

The routing helper can be shared by the Session panel, the sidebar `yapa.tasks` list, and links inside a
task view (linked tasks, parent/children), so every YAPA task link behaves consistently.

### Choosing the appropriate view per task

Use one resource tab type (`yapa-task`) with an address per task. The body chooses the variant from the
task's current state using the existing `taskCardAction` logic, rather than choosing a different tab type
per state:

| Task state / kind | Sidebar view opened | Notes |
| --- | --- | --- |
| Unpublished spec-change batch or legacy spec-change request | Spec-change review variant of the task view: batch change items, editable versioned review brief, View Diff, Cancel/Dismiss, Edit spec manually, generated-changes diff with Approve/Reject and stale-proposal warning; suppress duplicate when the composer proposal dock already shows it | Same content and routes as today; this is the "appropriate view" for spec-change tasks. Moving it to the sidebar needs the YAPA-SPECS-2 revision; until then keep this variant reachable through the existing card when the spec option is off. |
| Proposed task | Review variant: full details, missing definition-of-ready fields, spec check/gate and reason, Move to ready when admitted, Reject, Edit in session/new session, Close | Reuses the card's decision rules; no new behavior. |
| Pending (ready) or unclaimed verifying task under Ready for agent | Start variant: details plus Start here / Start in new session; a ready task's start route runs a fresh spec check and refuses non-admitted tasks, while a verifying task claims in place | The claim and prompt behavior is unchanged. |
| A task under Needs a person / blocked / claimed / complete | Detail variant: all details and an explanation of the blocking state/claim/holder/evidence, with the same actions the card offers | Prevent an invalid Start action from appearing. |
| Parent/program task | Detail variant with parent information and children; no claim action | Parent is selected as Session scope, not claimed. |
| Active spec (from the Session panel Spec row or a spec link) | Separate `yapa.spec` resource tab keyed by collection: rendered/edited active spec | Requires the YAPA-SPECS-2 update before moving the Spec UI off the Session panel; can stay on the current dock until then. |

If the task disappears, the collection access fails, or the task becomes disabled/ambiguous while the tab
is open, the view shows an unavailable/load-failed state with Retry instead of blank content
(YAPA-QUALITY-1). Task actions refresh the view and status revision; a status change updates every open
YAPA tab.

### What it takes in YAPA and the Session panel

**YAPA client (`packages/dsh/src/client`)**

- Extract the current `YapaTaskDock` body into a shared, self-contained task view component that takes
  the Session, `taskActions`, and task identity; keep the composer dock as a thin wrapper around it for
  the pop-up/fallback path.
- Add a small sidebar integration module: feature-detect `ctx.sidebarRight` /
  `ctx.sidebarRightTabs` (optional, with fallback), register the `yapa.task` resource tab type, the
  `yapa.tasks` page/guide type, and later `yapa.spec`; register the tab bodies and the live tab-title
  seat; register the locale strings and any close handler for unsaved spec edits.
- Add a route helper used by `YapaSection`'s task-ID click (`showTask`), the sidebar list, and linked
  task links. In sidebar mode, call the sidebar navigation and clear/avoid the old card; on any failure
  fall back to `setTaskCard`. In pop-up mode keep today's path.
- Add the visualization option (recommended: a `tasks` setting, e.g. `taskView: 'popup' | 'sidebar'`,
  default `popup` until the sidebar path is verified). Read the effective value into the client (status
  snapshot or settings route); document it in settings docs. A client-only preference is an option, but
  a host setting matches the existing settings page and multi-window behavior.
- Keep `tasksEnabled` and scope-ambiguity handling: no task/sidebar view or route work when tasks are
  disabled.
- Build: the existing esbuild client bundle continues to import only React from the baseline table; the
  DSH services arrive through the plugin context. Check whether the client manifest must add
  `@deepseek-ai/dsh-client-ui-sidebar-right` to `dsh.client.inject` for load ordering; if that would make
  older hosts fail, use optional lookup and keep the fallback.

**YAPA Host (`packages/dsh/src`)**

- Add an authenticated single-task read route (e.g. `GET /api/yapa.task?collection=...&id=...`) that
  returns a `YapaTaskView` with the same visibility, workspace and tasks-enabled checks as the status
  route. It is needed for a restored/reloaded sidebar tab and for refreshing a view after actions; the
  existing status snapshot only contains the current Session's claims and one page of each list.
- Include the visualization option's effective value in whatever the client already fetches (status
  snapshot or the settings route); the existing task-start/review/spec/spec-approve/spec-edit routes
  stay the mutation paths.
- No new sync/data model is needed; the sidebar view is another presentation of existing task data.

**Session panel (`YapaSection`)**

- Keep status, Spec row, task lists, counts and pagination. Change the task-ID click from
  `taskActions.open` (which sets the card) to the shared route helper; in sidebar mode the card is not
  set, and in pop-up/fallback mode behavior is unchanged.
- Keep the list row compact; no action buttons are added to rows. The task view owns details and
  updates. If the option is exposed in the panel, add a small control or point at the YAPA settings
  page; avoid two competing option UIs.
- In sidebar mode, suppress/hide the composer task-card dock for tasks opened through the route; keep it
  for fallback and for the spec/proposal surfaces that have not moved. The existing duplicate-proposal
  suppression stays.
- When tasks are disabled or the collection is ambiguous, keep the current unavailable notice/no-task UI
  and do not open a sidebar tab.

**Spec impact (human approval required)**

The sidebar task surface and the visualization option are new user-visible YAPA interfaces/behavior, so
they need an explicit recorded scope: a project spec revision updating **YAPA-SCOPE-1** (expose the
right-sidebar task surface and task-view visualization option through the DSH frontend) and
**YAPA-SPECS-2** if/when the Spec view and spec-change task selection are moved off the YAPA Session
panel section. Agents cannot publish that revision (YAPA-AUTHORITY-1); open the spec-change request for
the owner's approval before enabling the interface. Until the revision lands, implement internal
plumbing/shared component work and keep the new option disabled/not user-visible, or keep the public
surface behind the existing panel/dock. The plan's implementation phase 1 should start with that
request; coordinate with vuldin-1275, which is already gated on a scope change for a new task surface.

### Pop-up vs sidebar: comparison and side-by-side limits

| Dimension | Current pop-up (composer dock) | Right-sidebar task view |
| --- | --- | --- |
| Feasibility | Already works; one renderer per task state | Public DSH tab API; needs shared view extraction, a single-task read route, registration and option/fallback |
| Relation to conversation | Overlays/occupies the composer area above the input; conversation stays full width | Normal presentation pushes the conversation narrower; fullscreen hides it; on <768px automatically fullscreen |
| Space for details | Bounded height above the composer; scrolls inside a card | Resizable column, full height, two docked panes max; each task is its own tab and can be kept open |
| Side-by-side comparison | Task above the composer while conversation is visible; cannot compare two tasks at once | Wide viewport: task beside conversation. Two tasks: split into two panes (20%–80% divider, requires room) or float one; multiple tabs in one pane are not visible together |
| Persistence | In-memory per Session; closed on reload; cleared on decisions | Layout/tab identity per Session persists in local storage; body refetches by task address; not synced across devices/windows' live layouts (Windows at the same origin share the last saved layout per Session; each active window keeps its own until reload) |
| State coupling | One task card per Session; a second click replaces it | One tab per task (address identity) reveals/focuses an already-open task; a different task opens another tab; sidebar expands on open |
| Availability | Always where the panel is | No surface without an on-screen Session; global panels replace the Session view; service missing on older/incompatible hosts → fallback needed |
| Titles/close | Card heading and Close/Dismiss | Tab chip; fixed title unless live title seat; Cancel/Dismiss closes the tab; unsaved spec edit needs a close handler/confirmation |
| Risk | Familiar, no new surface | New public surface needs spec revision; layout shifts on every click if the sidebar was collapsed; tab proliferation needs a policy (one resource tab per task) |

Side-by-side comparison with the conversation is a real advantage on a wide desktop but is not available
in narrow/fullscreen layouts; comparing two tasks needs the split view/floating panel and enough width.
The pop-up stays the safer overlay for quick checks and the fallback everywhere.

## Candidate sidebar views evaluated

| Candidate view | Does it belong in the sidebar? | How it fits the split | Data/effort |
| --- | --- | --- | --- |
| Task details (viewing + updating) | **Yes — core first view** | The `yapa.task` resource tab opened by task links; owns task actions; Session panel stays the list. This is the primary requested visualization option. | Existing task view data + new single-task read route; shared component extraction; option and fallback. Moderate. |
| Project activity (Sessions/users on a project and their claimed tasks) | **Yes, as a separate project-level tab, phase 5** | Not tied to one task link; complements the task list with who is working on what. The task view already shows the task's holder; activity adds the project-wide cross-Session view. | Needs a Host query for project/Session claims and Session titles (the current status snapshot exposes only this Session's claims and the open lists); new route + view. Medium/large. |
| Velocity / flow visualization (formerly in the Session panel) | **Yes, as a project-level tab, phase 5** | Fits the sidebar's multi-view model and gets the space a visualization needs; no Session-panel duplication. | Needs flow/task-history data already in YAPA core; new view and any aggregation route. Larger; evaluate after the task views and split are stable. |
| Task lineage (which Sessions created/completed which tasks/work) | **Yes — start as a section of `yapa.task`, optional project lineage tab later** | Task-scoped lineage (origin Session title, creator/actor, closer, linked tasks/memories) belongs in the detail view. A project-wide graph/trace is a separate later tab. | Task view data already has the fields; a project graph needs history/session lookups. Small for the task section; larger for the standalone view. |

## Task-details view: viewing and updating actions

The sidebar task view starts by moving the **entire existing task card surface** without changing action
semantics:

- **Viewing:** all `taskDetailLines` fields (id, collection, status, priority, due, claim, value,
  acceptance, size hint, non-goals, experiment fields, missing ready fields, spec revision/check/gate,
  spec-change request/batch metadata, notes, tags, linked tasks/memories, origin Session title/actor,
  parent/dependencies/blocks/waits, blocked reason, recurrence, reviewed/verified/claim scope/timestamps),
  plus the state-specific explanations. This is already the information the card renders.
- **Updating actions in the sidebar (same as today's card):**
  - Proposed: **Move to ready** (only when the current spec check admits and definition of ready is
    complete, showing missing fields or gate/reason otherwise), **Reject** (closes cancelled with the
    existing reason), **Edit in session / Edit in new session** (refinement prompt, keeps proposed),
    **Close** (dismiss).
  - Pending/ready when Ready for agent and not blocked: **Start here / Start in new session** (claim via
    `/api/yapa.task-start` with a fresh spec check and refusal messages; the same prompt), or the
    blocked explanation when a person gate applies.
  - Unclaimed verifying under Ready for agent: **Start here / Start in new session** (claims in place
    without leaving verifying); claimed/complete, or a task under Needs a person: read-only
    explanation/evidence; no start.
  - Spec-change batch/request: editable review brief (versioned save, stale-write refusal and current
    text, drafting-owner name), **View Diff** (generate/reveal proposal against the active revision),
    **Approve/Reject** on a pending proposal (publish one revision / reject; stale-proposal warning),
    **Edit spec manually** as the secondary human-approval form, **Cancel/Dismiss**; no ordinary start.
  - Active spec tab: rendered read view / Markdown edit, save publishes a human-approved revision,
    conflict refusal keeps the edit, unsaved-edit confirmation on close/discard.
- **Not in the Session panel list:** no task action buttons or detail fields in the list rows; the
  panel's task ID is the route to the sidebar view. Keeping actions out of the list also avoids the
  panel and sidebar offering different state-transition controls.
- **Later enhancement (not first cut):** inline editing of task fields (definition-of-ready, notes,
  tags) directly in the sidebar, beyond today's action set; agent-driven **Edit in session/new session**
  remains the path first. Any new editing capability is additional scope to evaluate separately.

## Interaction with the new-session page (vuldin-1275)

vuldin-1275 wants a YAPA task surface on the new-session (blank Session) page because the Session panel
is hidden there. The right-sidebar `yapa.tasks` view is the natural home: the sidebar is reachable from a
blank Session via the header-corner opener, the blank Session carries workspace/cwd/sessionId, and the
same task list/start-work flow serves it. Therefore:

- Provide a sidebar guide entry ("YAPA Tasks") that opens `yapa.tasks`; optionally contribute a compact
  `conversation.hero.options` control that opens the same sidebar view so users can find it before
  discovering the sidebar opener. Do not build a separate popover/list implementation for the hero.
- Verify live that the sidebar opener works on a blank Session and that task actions resolve the Session,
  collection, cwd and workspace correctly there.
- Once verified, vuldin-1275 can be closed as superseded/absorbed by this sidebar work (it is currently
  gated on a scope revision for a new task surface; the same spec revision can record both).

## Ordered implementation plan (sidebar side)

No implementation is part of vuldin-1276; this is the order for the implementation tasks that follow it.

1. **Spec authorization (human gate).** Open the project spec-change request to add the right-sidebar
   task surface and the task-view visualization option to YAPA-SCOPE-1, and revise YAPA-SPECS-2 for
   sidebar Spec view/spec-change task review if those move. Coordinate with vuldin-1275. Do not enable the
   user-visible option until approved/admitted.
2. **Shared task view and state selection (no new surface yet).** Extract `YapaTaskDock`'s body into a
   reusable task view; keep the dock and Session panel behavior byte-for-byte; add tests that the view
   selection matches `taskCardAction` for every task state (proposed, start, blocked, verifying, claimed,
   spec-change, parent, complete/missing task). Add the task-id route helper with a disabled/absent
   sidebar fallback.
3. **Host single-task read route.** Add and test the authenticated single-task route with the same
   workspace/visibility/tasks-enabled rules as task listing/claiming. Make the task view refreshable
   (status revision/action refresh, load-failed/retry states, disappeared task handling).
4. **Right-sidebar registration and option.** Feature-detect/inject the DSH sidebar services; register
   the `yapa.task` resource tab type + body + live title, and `yapa.tasks` page + guide entry; add
   localization and any close handler; add the `tasks` visualization setting (default `popup`). Wire the
   Session panel task link to open the sidebar tab when the option is `sidebar`, with a try/catch pop-up
   fallback and no duplicate task card. Build/test the client bundle; add tests for registration, routing,
   fallback, option values and disabled/ambiguous scope.
5. **Task-surface cutover behind the option.** Put the sidebar task view into use for task links and the
   sidebar list; keep the pop-up mode and fallback. Verify live on the loaded DSH bundle (wide/narrow,
   sidebar closed → opens, existing tab reveal/focus, reload/restore, starting work in current/new
   Session, proposed decisions, disabled tasks). Update docs for the new option/surface after the spec
   revision (the flow documentation child owns the cross-doc pass).
6. **New-session page (absorbs vuldin-1275).** Add/confirm the sidebar Tasks entry on a blank Session
   and the optional hero option that opens it; verify task resolution there, then close/reconcile
   vuldin-1275.
7. **Spec surfaces (separate, after spec revision).** Move the active Spec view/editor and spec-change
   task review into the sidebar `yapa.spec`/`yapa.task` variants; keep the agent proposal dock and its
   duplicate suppression; handle unsaved-edit close confirmation.
8. **Project-level views (phase 5, separate tasks).** Project activity (`yapa.activity`), velocity/flow
   (`yapa.flow`), and project-wide lineage (`yapa.lineage`) as independent sidebar tabs after the task
   views are stable, each with its own host data route and tests. Task-scoped lineage starts in the task
   view in step 2–4.

## Recommendation

Proceed with the right-sidebar approach, as an opt-in visualization option with the current pop-up as the
default/fallback. The DSH extension points are sufficient, the main work is a disciplined YAPA client
refactor plus one task-read route and a spec revision, and the sidebar gives task details a dedicated
place while the Session panel stays the task list. Do not make the sidebar the only task surface in the
first cut, and do not move the Spec view/editor or spec-change task review without the YAPA-SPECS-2
revision. Treat the activity/flow/lineage views as follow-on work, not prerequisites for the task-link
routing option.
