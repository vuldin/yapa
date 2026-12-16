import { describe, expect, it } from 'vitest';
import { getTasksEnabled, setTasksEnabled, subscribeTasksEnabled } from './task-ui-state.js';
import { getTaskCard, setTaskCard } from './task-card-store.js';
import type { YapaTaskView } from '../status-types.js';

const task: YapaTaskView = { id: 'user-1', title: 'A task', status: 'pending' };

describe('client task UI state', () => {
  it('publishes tasksEnabled changes to subscribers and restores the default', () => {
    let changes = 0;
    const unsubscribe = subscribeTasksEnabled(() => { changes += 1; });
    try {
      setTasksEnabled(false);
      expect(getTasksEnabled()).toBe(false);
      expect(changes).toBe(1);
      setTasksEnabled(false);
      expect(changes).toBe(1);
      setTasksEnabled(true);
      expect(getTasksEnabled()).toBe(true);
      expect(changes).toBe(2);
    } finally {
      setTasksEnabled(true);
      unsubscribe();
    }
  });

  it('clears task cards when tasks become disabled so a stale card cannot reappear', () => {
    setTaskCard('session-a', { task, collection: 'project-a' });
    setTasksEnabled(false);
    expect(getTaskCard('session-a')).toBeUndefined();
    try {
      setTasksEnabled(true);
      expect(getTaskCard('session-a')).toBeUndefined();
    } finally {
      setTasksEnabled(true);
    }
  });
});
