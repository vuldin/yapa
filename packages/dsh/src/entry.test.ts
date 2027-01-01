import { describe, expect, it } from 'vitest';
import { inject, name } from './index.js';

describe('DSH plugin entry', () => {
  it('requires only the services the host always composes', () => {
    expect(name).toBe('yapa');
    expect(inject).toEqual(['tools', 'systemPrompt', 'settings', 'sessions', 'llm', 'skills', 'approval']);
    expect(inject).not.toContain('timer');
    expect(inject).not.toContain('agents');
  });
});
