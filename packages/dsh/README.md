# YAPA for DeepSeek Harness

`@vuldin/yapa` is the native DeepSeek Harness bundle for YAPA: durable memory and
tasks that the harness injects into every prompt, captures from every turn, and
can share with a team.

## Install

```sh
# Published package (once released):
dsh plugin add @vuldin/yapa

# No build scripts (release tarball):
dsh plugin add /path/to/vuldin-yapa-1.22.0-dsh.tgz

# From the repo root:
npm install && npm run build:all
dsh plugin add link:/absolute/path/to/yapa/packages/dsh
```

In the Desktop app, **Plugins → Add plugin** accepts the same local directory.
The bundle inserts its own `yapa` row; do not edit the profile's
`cordis.patch.yml` by hand.

On a clean profile, approve the embedder's build scripts (`onnxruntime-node`,
`protobufjs`) in the profile's `pnpm-workspace.yaml` `allowBuilds` before
installing, or `dsh plugin add` exits with `ERR_PNPM_IGNORED_BUILDS`; see
[install.md](install.md#clean-profile-build-approval-required-for-pnpm).

Configure the row through **Plugins → YAPA → Configuration** (an ordinary
field change restarts the plugin), or pass options at activation. The defaults
need no database: memories and tasks live in `~/.local/share/yapa/store`.

## What it adds

- 35 always-on `yapa_*` tools (memory, tasks, collections, journal, sync,
  maintenance) plus `yapa_capture_status`, `yapa_memory_expire`,
  `yapa_memory_harvest_summaries`, `yapa_memory_sweep_findings`,
  `yapa_janitor_status`, and the manual triggers `yapa_janitor_now` /
  `yapa_decay_sweep`.
- Recall and open tasks injected at the turn seam, capture after each turn,
  compaction-summary harvest, and a daily contradiction janitor.
- Optional team sync through any remote implementing YAPA Sync API v1.
- The `yapa-standup` and `yapa-work` skills.

The 18 ML-ops tools (curation, buckets, training, eval, adapters) register only
with `trainingPipeline: true`.

## Limits

- No status line: DSH has no Claude Code style status line. Version and sync
  health are available from `yapa_status`.
- GUI settings cards are not built; edit the `yapa:` settings section, which
  applies live.
- Do not load this bundle and the YAPA MCP server into the same profile: memory
  writes would register twice.

Install, configuration, verification, and uninstall details:
[install.md](install.md). Architecture and integration points:
[architecture.md](architecture.md). Feature parity and known issues:
[../../docs/dsh-parity.md](../../docs/dsh-parity.md).
