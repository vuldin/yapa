/** Per-session project spec opened from the Session panel and rendered above the composer (read-only). */
import type { ActiveSpecView } from './task-start.js';

export interface SpecViewState {
  readonly collection: string;
  readonly spec: ActiveSpecView;
  /** 'view' renders the spec (or the unsaved draft); 'edit' shows the Markdown editor. */
  readonly mode?: 'view' | 'edit';
  /** Unsaved edit of `spec.content`; kept here so it survives the dock unmounting. */
  readonly draft?: string;
}

const views = new Map<string, SpecViewState>();
const listeners = new Map<string, Set<() => void>>();

function notify(sessionId: string): void {
  for (const listener of listeners.get(sessionId) ?? []) listener();
}

export function getSpecView(sessionId: string | undefined): SpecViewState | undefined {
  return sessionId ? views.get(sessionId) : undefined;
}

export function setSpecView(sessionId: string, view: SpecViewState): void {
  views.set(sessionId, view);
  notify(sessionId);
}

export function updateSpecView(sessionId: string, patch: Partial<Pick<SpecViewState, 'mode' | 'draft'>>): void {
  const view = views.get(sessionId);
  if (!view) return;
  views.set(sessionId, { ...view, ...patch });
  notify(sessionId);
}

/** True when the open spec has an edit that differs from the revision it started from. */
export function specViewDirty(view: SpecViewState | undefined): boolean {
  return !!view && typeof view.draft === 'string' && view.draft !== view.spec.content;
}

/** True when any session holds an unsaved spec edit (used to warn before the page unloads). */
export function anySpecViewDirty(): boolean {
  for (const view of views.values()) if (specViewDirty(view)) return true;
  return false;
}

export function clearSpecView(sessionId: string): void {
  if (views.delete(sessionId)) notify(sessionId);
}

export interface SpecSaveRequest {
  collection: string;
  expectedRevision: string;
  content: string;
  note?: string;
}

export interface SpecSaveResult {
  revision: string;
  sequence?: number;
  rechecked?: number;
  spec?: ActiveSpecView;
}

export class SpecSaveError extends Error {
  constructor(message: string, readonly code?: string, readonly activeRevision?: string) {
    super(message);
    this.name = 'SpecSaveError';
  }
}

/** Save a person's edit through the Host's human-only edit route (a new human-approved revision). */
export async function saveSpecEdit(input: SpecSaveRequest): Promise<SpecSaveResult> {
  const response = await fetch('api/yapa.spec-edit', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(input),
  });
  let body: any;
  try { body = await response.json(); } catch { /* no JSON body */ }
  if (!response.ok) {
    throw new SpecSaveError(
      typeof body?.message === 'string' && body.message
        ? body.message
        : typeof body?.error === 'string' && body.error ? body.error : `Could not save the spec (${response.status})`,
      typeof body?.code === 'string' ? body.code : undefined,
      typeof body?.activeRevision === 'string' ? body.activeRevision : undefined,
    );
  }
  return body as SpecSaveResult;
}

export function subscribeSpecView(sessionId: string, listener: () => void): () => void {
  const bucket = listeners.get(sessionId) ?? new Set<() => void>();
  bucket.add(listener);
  listeners.set(sessionId, bucket);
  return () => {
    bucket.delete(listener);
    if (bucket.size === 0) listeners.delete(sessionId);
  };
}

/** One line describing the revision: sequence, id and clause count. */
export function specRevisionLine(
  spec: Pick<ActiveSpecView, 'revision' | 'sequence' | 'clauses'>,
  t: (key: string, params?: Record<string, string | number>) => string,
): string {
  const parts = [
    typeof spec.sequence === 'number'
      ? t('spec.revisionSequence', { sequence: spec.sequence, revision: spec.revision })
      : t('spec.revision', { revision: spec.revision }),
  ];
  if (spec.clauses?.length) parts.push(t('spec.clauses', { count: spec.clauses.length }));
  return parts.join(' · ');
}
