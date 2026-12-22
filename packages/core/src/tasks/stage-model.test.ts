import { describe, expect, it } from 'vitest';
import {
  TASK_STAGES,
  isTaskPaused,
  storedStatusForStage,
  taskStageFromInput,
  taskStageOf,
  taskStatusLabel,
  taskStatusText,
} from './status.js';

describe('task lifecycle stages and pause attribute', () => {
  it('maps stored statuses to exactly the five stages', () => {
    expect(TASK_STAGES).toEqual(['intake', 'ready', 'in_progress', 'verifying', 'closed']);
    expect(taskStageOf({ status: 'proposed' })).toBe('intake');
    expect(taskStageOf({ status: 'pending' })).toBe('ready');
    expect(taskStageOf({ status: 'in_progress' })).toBe('in_progress');
    expect(taskStageOf({ status: 'verifying' })).toBe('verifying');
    expect(taskStageOf({ status: 'complete' })).toBe('closed');
    expect(taskStageOf({ status: 'intake' })).toBe('intake');
  });

  it('reads a legacy blocked row as its inferred stage plus a pause', () => {
    const dor = { value: 'worth doing', acceptance: 'the check passes', size_hint: 'small' };
    expect(taskStageOf({ status: 'blocked', ...dor })).toBe('ready');
    expect(taskStageOf({ status: 'blocked' })).toBe('intake');
    expect(taskStageOf({ status: 'blocked', started_at: 10 })).toBe('in_progress');
    expect(taskStageOf({ status: 'blocked', started_at: 10, verifying_at: 20 })).toBe('verifying');
    expect(isTaskPaused({ status: 'blocked' })).toBe(true);
    expect(isTaskPaused({ status: 'pending', paused: true })).toBe(true);
    expect(isTaskPaused({ status: 'pending' })).toBe(false);
  });

  it('accepts stage names and legacy aliases as input, but not blocked', () => {
    expect(taskStageFromInput('intake')).toBe('intake');
    expect(taskStageFromInput('in progress')).toBe('in_progress');
    expect(taskStageFromInput('proposed')).toBe('intake');
    expect(taskStageFromInput('pending')).toBe('ready');
    expect(taskStageFromInput('complete')).toBe('closed');
    expect(taskStageFromInput('blocked')).toBeUndefined();
    expect(storedStatusForStage('intake')).toBe('proposed');
    expect(storedStatusForStage('ready')).toBe('pending');
    expect(storedStatusForStage('closed')).toBe('complete');
  });

  it('renders the visible stage, with pause only as an attribute', () => {
    expect(taskStatusText('proposed')).toBe('intake');
    expect(taskStatusText('pending')).toBe('ready');
    expect(taskStatusText('complete', 'duplicate')).toBe('closed (duplicate)');
    expect(taskStatusLabel({ status: 'pending', paused: true })).toBe('ready (blocked)');
    expect(taskStatusLabel({ status: 'in_progress', started_at: 1, paused: true })).toBe('in progress (blocked)');
    expect(taskStatusLabel({ status: 'complete', resolution: 'done' })).toBe('closed');
  });
});
