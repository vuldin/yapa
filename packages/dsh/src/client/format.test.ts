import { describe, it, expect } from 'vitest';
import type { YapaTaskClaim, YapaTaskView } from '../status-types.js';
import {
  captureView,
  claimView,
  collectionView,
  formatAgo,
  formatDate,
  formatSince,
  remoteView,
  syncView,
  taskMeta,
  versionView,
} from './format.js';
import { en, zh } from './locales.js';

const t = (key: string, params?: Record<string, string | number>): string => {
  let value = (en as Record<string, string>)[key] ?? key;
  for (const [name, replacement] of Object.entries(params ?? {})) {
    value = value.replaceAll(`{${name}}`, String(replacement));
  }
  return value;
};

const now = 2_000_000_000_000;
const claim = (over: Partial<YapaTaskClaim>): YapaTaskClaim => ({ kind: 'mine', shared: true, ...over });
const task = (over: Partial<YapaTaskView>): YapaTaskView => ({
  id: 'user-7', title: 'A task', status: 'pending', priority: 'medium', ...over,
});

describe('relative and absolute time', () => {
  it('formats compact ago strings', () => {
    expect(formatAgo(now, now, t)).toBe('just now');
    expect(formatAgo(now - 120_000, now, t)).toBe('2m ago');
    expect(formatAgo(now - 2 * 3_600_000, now, t)).toBe('2h ago');
    expect(formatAgo(now - 3 * 86_400_000, now, t)).toBe('3d ago');
  });

  it('formats a clock and date in another locale', () => {
    expect(formatSince(now - 60_000, now, 'en')).toMatch(/\d/);
    expect(formatDate(now + 86_400_000, now, 'zh')).toBeTruthy();
  });
});

describe('sync state', () => {
  it('shows a healthy sync, the last wall time and the to-push count', () => {
    expect(syncView({
      state: 'ok', configured: true, at: now - 120_000, lastOkAt: now - 120_000, unpushed: 3,
    }, now, 'en', t)).toEqual({ tone: 'success', text: 'Synced 2m ago · 3 to push' });
  });

  it('shows the sign-in hint when signed out', () => {
    const view = syncView({
      state: 'signed_out', configured: true, at: now, signIn: 'run: gcloud auth login',
    }, now, 'en', t);
    expect(view).toMatchObject({ tone: 'error', detail: 'run: gcloud auth login' });
    expect(view.text.startsWith('Signed out')).toBe(true);
  });

  it('shows local-only and unknown states without inventing a time', () => {
    expect(syncView({ state: 'disabled', configured: false }, now, 'en', t)).toEqual({
      tone: 'idle', text: 'Local only',
    });
    expect(syncView({ state: 'unknown', configured: true }, now, 'en', t)).toEqual({
      tone: 'idle', text: 'Status unknown',
    });
    expect(syncView({ state: 'unknown', configured: true, at: now - 300_000 }, now, 'en', t).text)
      .toBe('Status unknown (last checked 5m ago)');
  });
});

describe('claims and task metadata', () => {
  it('names this session, another session of the same user, and a teammate', () => {
    expect(claimView(claim({ kind: 'mine', mine: true }), now, 'en', t)).toBe('you (this session)');
    expect(claimView(claim({ kind: 'other', mine: false, sameUser: true, session: '12345678-abcd' }), now, 'en', t))
      .toBe('you (another session, 12345678)');
    expect(claimView(claim({ kind: 'other', mine: false, sameUser: false, user: 'alex', session: '87654321-abcd' }), now, 'en', t))
      .toBe('alex (session 87654321)');
  });

  it('marks offline claims, unclaimed in-progress work and unknown claim state', () => {
    expect(claimView(claim({ kind: 'unshared', shared: false, mine: true }), now, 'en', t))
      .toBe('you (this session) · claim not shared yet');
    expect(claimView(claim({ kind: 'none' }), now, 'en', t)).toBe('no live claim');
    expect(claimView(claim({ kind: 'unknown' }), now, 'en', t)).toBe('claim status unavailable');
    expect(claimView(undefined, now, 'en', t)).toBe('');
  });

  it('omits the holder when the claimed group already says whose claims they are', () => {
    expect(claimView(claim({ mine: true }), now, 'en', t, false)).toBe('');
    expect(claimView(claim({ mine: true, since: now - 60_000 }), now, 'en', t, false))
      .toMatch(/^since /);
    expect(claimView(claim({ kind: 'unshared', shared: false, mine: true, since: now - 60_000 }), now, 'en', t, false))
      .toMatch(/^claim not shared yet · since /);
  });

  it('builds a claimed task line and an open in-progress line', () => {
    const claimed = task({
      priority: 'high', dueDate: now + 86_400_000,
      claim: claim({ mine: true }),
    });
    expect(taskMeta(claimed, 'claimed', now, 'en', t)).toMatch(/^high · due .+ · user-7$/);
    const claimedSince = task({
      priority: 'high',
      claim: claim({ mine: true, since: now - 60_000 }),
    });
    const claimedSinceLine = taskMeta(claimedSince, 'claimed', now, 'en', t);
    expect(claimedSinceLine).toMatch(/^since .+ · high · user-7$/);
    expect(claimedSinceLine).not.toContain('you (this session)');
    const open = task({
      status: 'in_progress', priority: 'low', dueDate: now - 86_400_000,
      claim: claim({ kind: 'none' }),
    });
    expect(taskMeta(open, 'open', now, 'en', t)).toMatch(/^in progress · no live claim · low · overdue .+ · user-7$/);
  });
});

describe('other panel rows', () => {
  it('formats collection, remote, capture and version', () => {
    expect(collectionView({ collection: 'project-acme', localOnly: true, ambiguous: true }, t))
      .toBe('project-acme (local only) (ambiguous)');
    expect(collectionView(undefined, t)).toBe('none');
    expect(remoteView({ state: 'ok', configured: true, remote: 'acme' }, t)).toBe('acme');
    expect(remoteView({ state: 'ok', configured: true }, t)).toBe('configured');
    expect(remoteView({ state: 'disabled', configured: false }, t)).toBe('none');
    expect(remoteView({ state: 'disabled', configured: false, remote: 'acme' }, t)).toBe('acme (sync off)');
    expect(captureView({ enabled: false, failing: false, known: true }, t)).toEqual({ tone: 'idle', text: 'off' });
    expect(captureView({ enabled: true, failing: false, known: false }, t)).toEqual({ tone: 'idle', text: 'unknown' });
    expect(captureView({ enabled: true, failing: true, known: true }, t)).toEqual({ tone: 'error', text: 'failing' });
    expect(versionView({ version: '1.2.3', latest: '1.4.0' }, t)).toBe('v1.2.3 (v1.4.0 available)');
    expect(versionView({ version: '1.2.3' }, t)).toBe('v1.2.3');
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
  });
});
