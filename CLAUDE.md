# Working on YAPA

Notes for changing YAPA itself. To install or use it, see [README.md](README.md).

## Build and test

- `npm ci`, then `npm run build:all`: the workspaces (including the DSH bundle in
  `packages/dsh/dist`), then the Claude Code plugin bundle in `plugin/dist`.
- `npm test` builds first, then runs every workspace's tests: core, mcp and dsh. The mcp and DSH tests import the built `@yapa/core`. The first run downloads the embedding model. The DSH suite runs on 4 workers (`packages/dsh/vitest.config.ts`): with one worker per core, every file loading the embedder at once oversubscribed the CPU and first tests timed out.
- Under vitest, the scope file, lease and coordination state default to temp paths, and the sync health file (with the state derived from it), the status line and the update check are off. Tests set their own store and config; don't rely on the defaults for anything else.
- Suites against real databases and services are opt-in: see [docs/sync.md](docs/sync.md#testing-sync).
- Docs are part of a change. A user-visible behavior goes in the README or the page under `docs/` that covers it.

## Lean flow

The lean-flow rollout is tracked in [docs/lean-flow.md](docs/lean-flow.md) and
the YAPA program task `vuldin-269`. When a lean-flow task (Phase 2–4 or any
future related work) completes, update the note's Status table and phase notes
in the same change, and keep the program tracker's task IDs and dependencies
current.

## Pull requests

Feature and fix PRs leave `CHANGELOG.md` and `plugin/dist/` alone:
- Put the release-note entry in the PR description instead, written as it should appear under the next version.
- Don't commit rebuilt bundles. Run `npm run build:all` to test, then restore `plugin/dist/`.
- Only the release PR adds the dated CHANGELOG section, from the merged PRs' entries, and commits the rebuilt bundles.

That way open PRs don't conflict with each other and can merge in any order.

## Releasing

**Naming:** tags and GitHub release titles are both `vX.Y.Z` (for example
`v1.22.0`). Do not prefix the title with `YAPA` or drop the `v`. CHANGELOG
headings stay `## X.Y.Z (date)`. Before creating a release, run
`gh release list` and `git tag` and match the existing tag/title/notes format;
all tags have been `vX.Y.Z`.

**Publication order:** merge the release PR, tag and create the GitHub release
with its assets, publish npm and verify `npm view @vuldin/yapa@X.Y.Z version
dist.tarball`, and only then open a listing or marketplace PR. Run
`node scripts/release-preflight.mjs X.Y.Z` before the release and
`node scripts/release-preflight.mjs X.Y.Z --listing` before a listing PR; the
`--listing` check fails until the npm version and its tarball are live. A
public PR must reference only live artifacts; if a prerequisite is missing,
keep the PR draft or closed and state what is missing.

1. Bump `"version"` in the six manifests: `package.json`, `packages/{core,dsh,mcp}/package.json`, `plugin/package.json` and `plugin/.claude-plugin/plugin.json`.
2. Bump the matching five lines in `package-lock.json` by hand: the root's top-level `version`, its `packages[""]` entry, and the three workspace entries (core, dsh, mcp). Leave every dependency's version alone.
3. Run `npm run build:all` and `npm test`.
4. Run `npm run release:assets -- X.Y.Z`. It builds both release tarballs, strips onnxruntime's optional GPU provider libraries (CPU-only, ~152 MB), checks the bundle's `bundledDependencies`, and fails if a provider survives or the bundle exceeds 250 MB. Do not assemble either tarball by hand.
5. Add the dated CHANGELOG section, with an **Upgrading** note when users must do anything.
6. Open the release PR with the bumped files and the rebuilt bundles.
7. After it merges, tag the merge commit (`git tag -a vX.Y.Z`), push the tag, and publish the GitHub release titled `vX.Y.Z` with the CHANGELOG section as its notes. Upload the two assets produced by step 4 (`vuldin-yapa-X.Y.Z.tgz` and `vuldin-yapa-X.Y.Z-dsh.tgz`); with npm `bundledDependencies` they install without build scripts.

Users pick it up with `claude plugin marketplace update yapa && claude plugin update yapa@yapa`, then a restart.
