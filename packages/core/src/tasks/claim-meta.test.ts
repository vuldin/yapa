import { describe, it, expect } from 'vitest';
import type { Lease } from '../sync/backend.js';
import {
  claimLeaseFromTask,
  claimMetadataFromLease,
  claimMetadataOf,
  localClaimsFor,
} from './claim-meta.js';

const now = 1_000_000;

function lease(overrides: Partial<Lease> = {}): Lease {
  return {
    collection: 'project-x',
    key: 'task-1',
    holder: { user: 'alice', session: 'sess-a', device: 'laptop' },
    title: null,
    scope: ['key:task-1'],
    ttl_seconds: 7200,
    acquired_at: now - 100,
    heartbeat_at: now - 10,
    expires_at: now + 100,
    expired: false,
    took_over_from: null,
    ...overrides,
  };
}

describe('task claim metadata', () => {
  it('round-trips a lease through the task document', () => {
    const metadata = { status: 'in_progress', claim: claimMetadataFromLease(lease()) };
    const back = claimLeaseFromTask({ id: 'task-1', collection: 'project-x', metadata }, now);
    expect(back).toMatchObject({
      collection: 'project-x',
      key: 'task-1',
      holder: { user: 'alice', session: 'sess-a', device: 'laptop' },
      acquired_at: now - 100,
      heartbeat_at: now - 10,
      expires_at: now + 100,
      ttl_seconds: 7200,
      expired: false,
    });
  });

  it('accepts a JSON string from a Chroma-style metadata round trip', () => {
    const raw = JSON.stringify(claimMetadataFromLease(lease()));
    expect(claimMetadataOf({ claim: raw })).toMatchObject({
      user: 'alice', session: 'sess-a', acquired_at: now - 100, expires_at: now + 100,
    });
  });

  it('ignores malformed, unshared and expired entries when listing local claims', () => {
    const live = { status: 'in_progress', claim: claimMetadataFromLease(lease()) };
    const expired = {
      status: 'in_progress',
      claim: claimMetadataFromLease(lease({ expires_at: now - 1 })),
    };
    const pending = { status: 'pending', claim: claimMetadataFromLease(lease()) };
    const malformed = { status: 'in_progress', claim: { user: 'alice' } };
    const unshared = {
      status: 'in_progress',
      claim: { ...claimMetadataFromLease(lease()), shared: false },
    };
    const claims = localClaimsFor([
      { id: 'live', collection: 'project-x', metadata: live },
      { id: 'expired', collection: 'project-x', metadata: expired },
      { id: 'pending', collection: 'project-x', metadata: pending },
      { id: 'malformed', collection: 'project-x', metadata: malformed },
      { id: 'unshared', collection: 'project-x', metadata: unshared },
    ], now);
    expect([...claims.keys()]).toEqual(['live']);
  });
});
