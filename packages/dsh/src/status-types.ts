/**
 * The JSON snapshot the DSH client half reads from the Host status route.
 *
 * This is deliberately display data, not a second store: sync health, capture
 * health, scope and tasks all come from @yapa/core. Times are epoch
 * milliseconds so the browser can format them with the active locale.
 */

/** The effective sync state shown in the Session panel. */
export type YapaSyncState = 'ok' | 'signed_out' | 'unreachable' | 'error' | 'disabled' | 'unknown';

export type YapaClaimKind = 'mine' | 'other' | 'unshared' | 'unknown' | 'none';

export interface YapaTaskClaim {
  kind: YapaClaimKind;
  /** False for an offline claim that has not reached the coordination service. */
  shared: boolean;
  /** The holder is this Session. */
  mine?: boolean;
  /** The holder belongs to this machine's YAPA user. */
  sameUser?: boolean;
  user?: string;
  session?: string;
  /** Epoch ms. */
  since?: number;
}

export interface YapaTaskView {
  id: string;
  title: string;
  status: string;
  priority?: string;
  /** Epoch ms. */
  dueDate?: number;
  claim?: YapaTaskClaim;
}

export interface YapaTaskGroup {
  /** Group count; the open group's rows may be capped below this. */
  total: number;
  tasks: YapaTaskView[];
}

export interface YapaStatusSnapshot {
  version: string;
  /** A newer release known to the local update check, when there is one. */
  latest?: string;
  sync: {
    state: YapaSyncState;
    configured: boolean;
    at?: number;
    since?: number;
    lastOkAt?: number;
    intervalMs?: number;
    unpushed?: number;
    remote?: string;
    signIn?: string;
    message?: string;
  };
  capture: {
    enabled: boolean;
    failing: boolean;
    /** False when capture is enabled but its health record could not be read. */
    known: boolean;
  };
  /** False when the session or its collection could not be resolved. */
  scopeKnown: boolean;
  /** False when the collection's tasks could not be read. */
  tasksKnown: boolean;
  scope?: {
    collection: string;
    localOnly: boolean;
    ambiguous: boolean;
  };
  /** Only this Session's claims; claims held by other Sessions are omitted. */
  claimed: YapaTaskGroup;
  open: YapaTaskGroup;
  refreshedAt: number;
}
