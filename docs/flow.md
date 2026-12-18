# Flow measurement

`yapa flow` reports how work moves through YAPA: current WIP and blocked
tasks, aging, throughput, lead and cycle time, and rework. It combines the
content-free task events in the [impact ledger](impact.md) with a snapshot of
the open task store.

## Using it

```
yapa flow                                # last 30 days, all collections
yapa flow --since 7d --md                # markdown, for a weekly review
yapa flow --collection project-acme      # one project only
yapa flow --since all --json             # raw report
```

`--since` and `--until` accept `Nh`, `Nd`, `Nw`, `all`, or a UTC date, like
`yapa impact`. A date-only `--until` includes that whole day. The window
controls the ledger-derived metrics; the WIP and blocked counts are always the
snapshot at the moment the report runs.

In DSH, the YAPA Session panel shows the current collection's last-seven-day
flow and a read-only cross-project portfolio with the same summary; it uses
the same core report and does not impose a cross-project cap. Each portfolio
row and the portfolio itself are stamped with the time they were actually
read; collections whose report fails are named in `failedCollections` and an
unreadable collection list is marked `unavailable`, rather than presenting a
partial result as empty. Flow and portfolio data whose `generatedAt` is more
than five minutes old are marked as not refreshed since that time.

## What the report shows

- **WIP:** open tasks with status `in_progress` or `verifying`, total and per
  collection, with the split by stage. Experiments/spikes count here because
  they use the same capacity. Blocked tasks are reported separately, as in the
  [lean flow design](lean-flow.md).
- **Aging:** time since `started_at` for in-progress WIP, since `verifying_at`
  for verification WIP, and since `blocked_at` for blocked tasks, as p50/p85
  and count. Tasks created before these timestamps were recorded fall back to
  `updated_at` (then `created_at`).
- **Blocked:** open tasks with status `blocked`, total and per collection.
- **Intake:** proposed tasks accepted into ready (or accepted directly by the
  session supervisor when recording work already underway or done) and
  proposed tasks refused (closed as cancelled) in the window.
  `acceptance_rate = accepted / (accepted + refused)`; `n/a` when there were
  no intake outcomes.
- **Throughput:** tasks closed with resolution `done` in the window, by the
  UTC week (Monday) of the close. Cancelled, duplicate and superseded closures
  are not throughput; experiment/spike closures and program/flow parent
  trackers (`program: true`) are excluded from delivery throughput.
- **Lead time:** created → close for non-experiment `done` closures in the
  window.
- **Cycle time:** first start → close for non-experiment `done` closures in the
  window.
- **Start wait:** created → first start, from `task.started` events.
- **Blocked time:** blocked → unblocked, from `task.unblocked` events.
- **Rework:** `done`, `reopened`, `duplicate` and `superseded` counts,
  excluding experiments/spikes.
  `rate = (reopened + duplicate + superseded) / (done + duplicate + superseded)`;
  it is `n/a` when there were no done, duplicate or superseded closures. A
  task reopened more than once counts once per reopening.

Percentiles are linear-interpolated over the observations in the window,
rounded to the nearest second. Counts (`n`) show how many observations are
behind each percentile.

## Where the data comes from

`yapa flow` needs no separate setup. It records task events in the impact
ledger (`task.created`, `task.accepted`, `task.refused`, `task.started`,
`task.blocked`, `task.unblocked`, `task.closed`, `task.reopened`,
`task.deduped`) and reads the current task store for the snapshot. Keep
`YAPA_IMPACT_ENABLED` on (the default) if you want window metrics; the snapshot
still works when recording is disabled.

The report contains collection names, counts, durations and outcomes. It does
not contain task titles, notes, memory text, prompts or tool output. If you
share a report outside the machine, remove collection names first.

## Reading the baseline

Use the report as a baseline before changing claims, WIP caps or the intake
flow. A high p85 lead time with a low blocked count points at queue wait; a
high cycle p85 with low throughput points at work in progress; a rework rate
above zero shows completed work that came back or was replaced. Compare
windows, not single days: the default window is 30 days.
