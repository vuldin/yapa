import { describe, expect, it, vi } from 'vitest';
import {
  getDockProposalIds,
  getTaskCardProposalIds,
  notifyProposalRemoved,
  setDockProposalIds,
  setTaskCardProposalIds,
  subscribeDockProposals,
  subscribeProposalRemoved,
  subscribeTaskCardProposals,
} from './spec-proposal-store.js';

describe('spec proposal dock store', () => {
  it('tracks the proposal ids shown by the composer dock and notifies only on change', () => {
    const session = 'session-store-dock';
    const listener = vi.fn();
    const unsubscribe = subscribeDockProposals(session, listener);
    expect([...getDockProposalIds(session)]).toEqual([]);

    setDockProposalIds(session, ['p-1', 'p-2']);
    expect([...getDockProposalIds(session)]).toEqual(['p-1', 'p-2']);
    expect(listener).toHaveBeenCalledTimes(1);

    setDockProposalIds(session, ['p-2', 'p-1']);
    expect(listener).toHaveBeenCalledTimes(1);

    setDockProposalIds(session, []);
    expect([...getDockProposalIds(session)]).toEqual([]);
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it('delivers proposal removals only to listeners for the same session', () => {
    const mine = vi.fn();
    const other = vi.fn();
    const unsubscribeMine = subscribeProposalRemoved('session-store-mine', mine);
    const unsubscribeOther = subscribeProposalRemoved('session-store-other', other);

    notifyProposalRemoved('session-store-mine', 'p-1');
    expect(mine).toHaveBeenCalledWith('p-1');
    expect(other).not.toHaveBeenCalled();

    unsubscribeMine();
    notifyProposalRemoved('session-store-mine', 'p-2');
    expect(mine).toHaveBeenCalledTimes(1);
    unsubscribeOther();
  });

  it('tracks the proposal ids shown by a task card so the composer dock can hide them', () => {
    const session = 'session-store-card';
    const listener = vi.fn();
    const unsubscribe = subscribeTaskCardProposals(session, listener);
    expect([...getTaskCardProposalIds(session)]).toEqual([]);

    setTaskCardProposalIds(session, ['p-1']);
    expect([...getTaskCardProposalIds(session)]).toEqual(['p-1']);
    expect(listener).toHaveBeenCalledTimes(1);

    setTaskCardProposalIds(session, ['p-1']);
    expect(listener).toHaveBeenCalledTimes(1);

    setTaskCardProposalIds(session, []);
    expect([...getTaskCardProposalIds(session)]).toEqual([]);
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });
});
