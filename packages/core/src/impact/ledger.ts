/**
 * The impact ledger: a local, append-only, content-free record of what YAPA
 * costs and what it does over time.
 *
 * Every event is one JSON line under `IMPACT_DIR` in monthly files
 * (`events-YYYY-MM.jsonl`, UTC). Events carry counts, sizes, token usage,
 * timing and opaque ids — never memory content, task titles or prompt text.
 * The ledger is local to the machine and is not synced.
 *
 * Recording is best-effort and synchronous: an impact write must never fail
 * the action it measures, and it must survive a short-lived hook/CLI process
 * exiting. Disable with `IMPACT_ENABLED=false`; tests default it off.
 *
 * @module @yapa/core/impact/ledger
 */
import { accessSync, appendFileSync, constants, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { getConfig } from '../config.js';

/** Bump when an existing event's fields change meaning. Readers skip unknown versions. */
export const IMPACT_SCHEMA_VERSION = 1;

/**
 * Measured in docs/cost.md on real calls and across 1,574 tool results: YAPA's
 * injected text is converted to estimated tokens at this ratio.
 */
export const CHARS_PER_TOKEN = 2.34;

/** Token counts for one measured model call (all optional except in practice input/output). */
export interface ImpactTokens {
  input?: number;
  output?: number;
  cache_read?: number;
  cache_write?: number;
  reasoning?: number;
}

export interface ImpactEnvelope {
  /** Schema version of the event line. */
  v: typeof IMPACT_SCHEMA_VERSION;
  /** Unix seconds (UTC) the event was recorded. */
  ts: number;
  /** Harness that recorded it: `dsh`, `claude-code`, `cli`, `test`, ... */
  host?: string;
  /** YAPA version that recorded it. */
  version?: string;
  /** Host session id (opaque, never content). */
  session?: string;
  /** YAPA collection the action touched, when there is one. */
  collection?: string;
  /** Reconstructed from existing store timestamps by an explicit backfill. */
  backfilled?: true;
}

/**
 * One ledger record. All kinds share the envelope; each carries only counters,
 * sizes and opaque identifiers.
 */
export type ImpactEvent = ImpactEnvelope & (
  | {
      kind: 'memory.created';
      /** Who stored it: `agent`, `capture`, `harvest`, `compaction`, `janitor`, ... */
      source?: string;
      /** Logical documents written (one store call). */
      chunks?: number;
      /** Characters of memory text stored (not stored). */
      chars?: number;
      salience?: number;
      sector?: 'semantic' | 'episodic';
    }
  | {
      kind: 'memory.recalled';
      /** Hits returned to the caller. */
      hits: number;
      /** Total characters of hit text (not stored). */
      chars?: number;
      /** Estimated tokens of hit text (`chars / CHARS_PER_TOKEN`). */
      tokens_est?: number;
      /** Hit distances, rounded to 3 places, closest first. */
      distances?: number[];
    }
  | {
      kind: 'memory.reused';
      /** Recalled hits visibly referenced later in assistant text or a tool call. */
      hits: number;
      /** Characters of the recalled memories that were reused. */
      chars?: number;
      /** Estimated tokens of those recalled memories (`chars / CHARS_PER_TOKEN`). */
      tokens_est?: number;
      /** How the match was found: the memory id or shared preview words. */
      via?: 'id' | 'preview';
    }
  | {
      kind: 'task.created';
      /** Who created it: `agent`, `capture`, `supervisor`, `recurrence`, ... */
      source?: string;
      priority?: string;
      /** `task` (or omitted) or `experiment`; experiments do not count as delivery throughput. */
      task_type?: string;
      /** A program/flow parent tracker; excluded from flow metrics. */
      program?: boolean;
    }
  | {
      kind: 'task.started';
      source?: string;
      /** Seconds from task creation to the first start. */
      wait_seconds?: number;
      program?: boolean;
    }
  | {
      kind: 'task.blocked';
      /** The status the task had before it became blocked. */
      from?: string;
      source?: string;
      program?: boolean;
    }
  | {
      kind: 'task.unblocked';
      /** The status the task moved to after being blocked. */
      to?: string;
      source?: string;
      /** Seconds the task spent blocked. */
      blocked_seconds?: number;
      program?: boolean;
    }
  | {
      kind: 'task.accepted';
      source?: string;
      /** Seconds from creation to acceptance into ready. */
      age_seconds?: number;
      program?: boolean;
    }
  | {
      kind: 'task.refused';
      source?: string;
      /** Seconds from creation to refusal. */
      age_seconds?: number;
      program?: boolean;
    }
  | {
      kind: 'task.deduped';
      /** A create found an existing open task instead of adding a duplicate. */
      source?: string;
    }
  | {
      kind: 'task.closed';
      resolution?: string;
      /** Who closed it: `agent`, `supervisor`, `user`, `script`, ... */
      source?: string;
      /** Seconds from creation to the close. */
      age_seconds?: number;
      /** Seconds from the first start to the close, when the task was started. */
      cycle_seconds?: number;
      /** `task` (or omitted) or `experiment`; experiments are excluded from delivery metrics. */
      task_type?: string;
      program?: boolean;
    }
  | {
      kind: 'task.reopened';
      source?: string;
      /** `task` (or omitted) or `experiment`. */
      task_type?: string;
      program?: boolean;
    }
  | {
      kind: 'session.usage';
      provider?: string;
      model?: string;
      /** Measured usage reported by the harness for one model step. */
      tokens: ImpactTokens;
    }
  | {
      kind: 'context.injected';
      /** What was added: `recall`, `session_start`, `tasks`, `rules`, `prompt_section`, ... */
      form: string;
      /** Characters YAPA added to the model's context (not stored). */
      chars: number;
      tokens_est?: number;
      /** Recall hits carried in the injection, when applicable. */
      hits?: number;
      /** Hits shown in full vs. as a short repeat line. */
      fresh?: number;
      repeats?: number;
    }
  | {
      kind: 'aux.call';
      /** `capture`, `resolver`, `follow_through`, `harvest`, `janitor`, `sweep`, `compaction`, ... */
      purpose: string;
      provider?: string;
      model?: string;
      tokens?: ImpactTokens;
      ok?: boolean;
      duration_ms?: number;
    }
  | {
      kind: 'settings.active';
      /** Setting key only, never its value (secrets included). */
      key: string;
      /** Where the non-default value came from: `row`, `settings`, ... */
      source?: string;
    }
  | {
      kind: 'settings.changed';
      /** Setting key only, never its value (secrets included). */
      key: string;
      /** Who changed it: `settings-page`, ... */
      source?: string;
    }
  | {
      kind: 'settings.available';
      /** Setting keys the host exposes; no values. */
      keys: string[];
      source?: string;
    }
  | {
      kind: 'tool.called';
      /** Tool name only; never arguments or output. */
      tool: string;
    }
  | {
      kind: 'tools.available';
      /** Tool names the host exposes. */
      tools: string[];
      source?: string;
    }
);

/** Input shape for `recordImpact`: the envelope's version/timestamp/host/version are supplied. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type ImpactEventInput =
  DistributiveOmit<ImpactEvent, 'v' | 'ts' | 'host' | 'version'>
  & { ts?: number; host?: string; version?: string };

export interface ImpactContext {
  host?: string;
  version?: string;
}

let context: ImpactContext | undefined;

/**
 * Set the host/version stamped onto this process's events. Hosts call this at
 * startup; core-only callers get the core package version and no host.
 */
export function setImpactContext(ctx: ImpactContext | undefined): void {
  context = ctx;
}

export function getImpactContext(): ImpactContext {
  return context ?? {};
}

let cachedVersion: string | undefined;

/** The YAPA release this core build belongs to (package version). */
export function coreVersion(): string {
  if (cachedVersion) return cachedVersion;
  try {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: unknown };
    cachedVersion = typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    cachedVersion = '0.0.0';
  }
  return cachedVersion;
}

function monthKey(ts: number): string {
  const d = new Date(ts * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** The monthly JSONL file an event at `ts` belongs to. */
export function impactFile(ts: number, dir: string = getConfig().IMPACT_DIR): string {
  return join(dir, `events-${monthKey(ts)}.jsonl`);
}

/**
 * Append one event. Never throws: if the directory is unwritable or the
 * config is missing, the measured action still succeeds.
 */
export function recordImpact(input: ImpactEventInput, now: number = Math.floor(Date.now() / 1000)): void {
  try {
    const config = getConfig();
    if (!config.IMPACT_ENABLED || !config.IMPACT_DIR) return;
    const { ts, host, version, ...rest } = input;
    const at = ts ?? now;
    const resolvedHost = host ?? context?.host;
    const resolvedVersion = version ?? context?.version ?? coreVersion();
    const event: ImpactEvent = {
      v: IMPACT_SCHEMA_VERSION,
      ts: at,
      ...(resolvedHost ? { host: resolvedHost } : {}),
      ...(resolvedVersion ? { version: resolvedVersion } : {}),
      ...rest,
    } as ImpactEvent;
    mkdirSync(config.IMPACT_DIR, { recursive: true, mode: 0o700 });
    appendFileSync(impactFile(at, config.IMPACT_DIR), JSON.stringify(event) + '\n', { mode: 0o600 });
  } catch {
    // Measurement is best-effort by design.
  }
}

export interface ImpactReadOptions {
  /** Unix seconds; inclusive. */
  since?: number;
  /** Unix seconds; inclusive. */
  until?: number;
  /** Treat `until` as exclusive (the boundary belongs to the next window). */
  untilExclusive?: boolean;
  /** Override the configured ledger directory (tests, exports). */
  dir?: string;
}

/** What a ledger read could not use, so an empty report is distinguishable from a broken ledger. */
export interface ImpactReadDiagnostics {
  files_read: number;
  files_unreadable: number;
  lines_skipped: number;
  /** The directory itself could not be read or is not writable. */
  directory_error?: string;
}

export interface ImpactReadResult {
  events: ImpactEvent[];
  diagnostics: ImpactReadDiagnostics;
}

const EVENT_FILE = /^events-(\d{4})-(\d{2})\.jsonl$/;

/** Monthly ledger files in `dir`, oldest first. */
export function impactEventFiles(dir: string = getConfig().IMPACT_DIR): string[] {
  if (!dir) return [];
  try {
    return readdirSync(dir)
      .filter(n => EVENT_FILE.test(n))
      .sort()
      .map(n => join(dir, n));
  } catch {
    return [];
  }
}

/**
 * Read events in a time window, in timestamp order. Corrupt lines and files
 * are skipped: one bad write must not hide the rest of the ledger. The
 * diagnostics say what was skipped for reports and exports.
 */
export function readImpactEventsDetailed(opts: ImpactReadOptions = {}): ImpactReadResult {
  const dir = opts.dir ?? getConfig().IMPACT_DIR;
  const diagnostics: ImpactReadDiagnostics = { files_read: 0, files_unreadable: 0, lines_skipped: 0 };
  if (!dir) return { events: [], diagnostics };
  let names: string[];
  try {
    names = readdirSync(dir).filter(n => EVENT_FILE.test(n)).sort();
  } catch (e) {
    if ((e as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return { events: [], diagnostics };
    diagnostics.directory_error = `impact ledger directory could not be read: ${e instanceof Error ? e.message : String(e)}`;
    return { events: [], diagnostics };
  }
  try {
    accessSync(dir, constants.W_OK);
  } catch (e) {
    diagnostics.directory_error = `impact ledger directory is not writable: ${e instanceof Error ? e.message : String(e)}`;
  }
  const sinceMonth = opts.since !== undefined ? monthKey(opts.since) : undefined;
  const untilMonth = opts.until !== undefined ? monthKey(opts.until) : undefined;
  const out: ImpactEvent[] = [];
  for (const name of names) {
    const key = name.slice('events-'.length, -'.jsonl'.length);
    if (sinceMonth && key < sinceMonth) continue;
    if (untilMonth && key > untilMonth) continue;
    let body: string;
    try {
      body = readFileSync(join(dir, name), 'utf8');
    } catch {
      diagnostics.files_unreadable++;
      continue;
    }
    diagnostics.files_read++;
    for (const line of body.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let event: unknown;
      try {
        event = JSON.parse(trimmed);
      } catch {
        diagnostics.lines_skipped++;
        continue;
      }
      if (!event || typeof event !== 'object') {
        diagnostics.lines_skipped++;
        continue;
      }
      const e = event as Partial<ImpactEvent>;
      if (typeof e.kind !== 'string' || typeof e.ts !== 'number' || e.v !== IMPACT_SCHEMA_VERSION) {
        diagnostics.lines_skipped++;
        continue;
      }
      if (opts.since !== undefined && e.ts < opts.since) continue;
      if (opts.until !== undefined) {
        if (opts.untilExclusive ? e.ts >= opts.until : e.ts > opts.until) continue;
      }
      out.push(event as ImpactEvent);
    }
  }
  return { events: out.sort((a, b) => a.ts - b.ts), diagnostics };
}

export function readImpactEvents(opts: ImpactReadOptions = {}): ImpactEvent[] {
  return readImpactEventsDetailed(opts).events;
}
