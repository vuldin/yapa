import { describe, expect, it } from 'vitest';
import type { YapaTaskView } from '../status-types.js';
import {
  clearTaskCard,
  getTaskCard,
  setTaskCard,
  subscribeTaskCard,
} from './task-card-store.js';

const task: YapaTaskView = {
  id: 'user-1',
  title: 'A task',
  status: 'pending',
};

describe('session task card store', () => {
  it('keeps one card per session and notifies subscribers', () => {
    let changes = 0;
    const unsubscribe = subscribeTaskCard('session-a', () => { changes += 1; });
    setTaskCard('session-a', { task, collection: 'project-a' });
    expect(getTaskCard('session-a')).toEqual({ task, collection: 'project-a' });
    expect(getTaskCard('session-b')).toBeUndefined();
    clearTaskCard('session-a');
    expect(getTaskCard('session-a')).toBeUndefined();
    expect(changes).toBe(2);
    unsubscribe();
  });
});
