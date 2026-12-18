/**
 * Outdated memories (YAPA-MEMORY-1): a memory known to be wrong or outdated
 * is demoted, not deleted or silently rewritten. Its text stays as it was;
 * metadata records why, what replaces it, who or what demoted it and when,
 * and its salience goes to the floor. Use never promotes it again (recall
 * does not boost it), and the state is reversible: clearing it restores the
 * salience it had.
 *
 * Memories demoted by hand before this state existed (salience at the floor
 * plus an appended "<date> <user>: OUTDATED…" note) count as outdated too,
 * unless they were explicitly restored since.
 *
 * @module @yapa/core/memory/outdated
 */
import { SALIENCE_FLOOR, SALIENCE_START } from '../config.js';

/** Metadata keys the outdated state writes; clearing it removes them. */
export const OUTDATED_KEYS = ['outdated_reason', 'outdated_replaced_by', 'outdated_by', 'outdated_at', 'outdated_prev_salience'] as const;

export interface OutdatedMark {
  /** Why it is wrong or outdated. Required. */
  reason: string;
  /** The memory (id) that replaces it, when there is one. */
  replaced_by?: string;
  /** Who or what demoted it: a user, `agent:<session>`, `capture`, `janitor`. Defaults to the local user. */
  by?: string;
}

export interface OutdatedInfo {
  reason: string;
  replaced_by?: string;
  by?: string;
  at?: number;
  /** Recognized from a hand-written "OUTDATED" note, not from the outdated state. */
  legacy?: boolean;
}

/** A hand demotion note: "2026-12-17 vuldin: OUTDATED: <reason>" or "… OUTDATED (<context>). <reason>". */
const LEGACY_NOTE = /(?:^|\n)\d{4}-\d{2}-\d{2} [^:\n]+: OUTDATED\b[:.\s(]*([^\n]*)/;
/**
 * Hand demotions set salience to the floor, but recall kept boosting them
 * (mem-…-adg2qg rose from 0.05 to 0.15 within a day), so anything still well
 * below the starting salience with an OUTDATED note counts.
 */
const LEGACY_MAX_SALIENCE = 0.5;

/** Whether a memory is outdated: the explicit state, or a hand demotion not restored since. */
export function isOutdated(metadata: Record<string, any> | undefined | null, content?: string): boolean {
  if (!metadata) return false;
  if (metadata.outdated === true) return true;
  if (metadata.outdated === false) return false;
  return isLegacyOutdated(metadata, content);
}

function isLegacyOutdated(metadata: Record<string, any>, content?: string): boolean {
  const salience = Number(metadata.salience ?? SALIENCE_START);
  return Number.isFinite(salience) && salience <= LEGACY_MAX_SALIENCE && !!content && LEGACY_NOTE.test(content);
}

/** Why a memory is outdated and what replaces it, or undefined when it is current. */
export function outdatedInfo(metadata: Record<string, any> | undefined | null, content?: string): OutdatedInfo | undefined {
  if (!isOutdated(metadata, content)) return undefined;
  const m = metadata!;
  if (m.outdated === true) {
    return {
      reason: String(m.outdated_reason ?? '').trim() || 'outdated',
      ...(m.outdated_replaced_by ? { replaced_by: String(m.outdated_replaced_by) } : {}),
      ...(m.outdated_by ? { by: String(m.outdated_by) } : {}),
      ...(Number.isFinite(Number(m.outdated_at)) && Number(m.outdated_at) > 0 ? { at: Number(m.outdated_at) } : {}),
    };
  }
  const reason = (content ?? '').match(LEGACY_NOTE)?.[1]?.trim().replace(/^[:.)\s]+/, '') ?? '';
  const replaced = reason.match(/\b(?:current decisions?|see|superseded by|replaced by|replacement)[:\s]+(mem-[\w-]+)/i)?.[1];
  return { reason: reason || 'outdated', ...(replaced ? { replaced_by: replaced } : {}), legacy: true };
}

/** One line for showing an outdated memory: "outdated: <reason> (see <replacement>)". */
export function outdatedLabel(info: OutdatedInfo): string {
  const reason = info.reason.length > 160 ? `${info.reason.slice(0, 159)}…` : info.reason;
  return `outdated: ${reason}${info.replaced_by ? ` (see ${info.replaced_by})` : ''}`;
}

/** The metadata change that marks a memory outdated, from its current metadata. */
export function outdatedPatch(current: Record<string, any>, mark: OutdatedMark, by: string, now: number): Record<string, any> {
  const already = current.outdated === true;
  return {
    outdated: true,
    outdated_reason: mark.reason.trim(),
    ...(mark.replaced_by ? { outdated_replaced_by: mark.replaced_by } : { outdated_replaced_by: '' }),
    outdated_by: mark.by?.trim() || by,
    outdated_at: now,
    // The salience to give back on restore: kept from the first demotion.
    outdated_prev_salience: already
      ? Number(current.outdated_prev_salience ?? SALIENCE_START)
      : Number(current.salience ?? SALIENCE_START),
    salience: SALIENCE_FLOOR,
    decayed_at: now,
  };
}

/**
 * The metadata change that clears the outdated state: `outdated: false`
 * (which also overrides a hand demotion note) and the salience it had before
 * (or the starting salience for a hand demotion).
 */
export function clearOutdatedPatch(current: Record<string, any>, now: number): Record<string, any> {
  const prev = Number(current.outdated_prev_salience);
  return {
    outdated: false,
    salience: Number.isFinite(prev) && prev > SALIENCE_FLOOR ? prev : Math.max(Number(current.salience ?? 0), SALIENCE_START),
    decayed_at: now,
  };
}

/** The outdated label for a memory, or '' when it is current: shown wherever it is listed. */
export function outdatedLabelFor(metadata: Record<string, any> | undefined | null, content?: string): string {
  const info = outdatedInfo(metadata, content);
  return info ? `[${outdatedLabel(info)}]` : '';
}
