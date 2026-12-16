import { describe, expect, it } from 'vitest';
import { registerSkills } from './skills.js';

describe('YAPA skill registration', () => {
  it('registers the standup, work, reconcile and ready-done skills', () => {
    const registered: Array<{ name: string; content: string }> = [];
    const ctx = {
      skills: {
        register: (skill: { name: string; content: string }) => {
          registered.push(skill);
          return () => {};
        },
      },
    };
    registerSkills(ctx as any, () => ({ tasksEnabled: true }) as any);
    expect(registered.map(s => s.name)).toEqual(['yapa-standup', 'yapa-work', 'yapa-reconcile', 'yapa-ready-done']);
    expect(registered.find(s => s.name === 'yapa-standup')?.content).toContain('Weekly flow review');
    expect(registered.find(s => s.name === 'yapa-ready-done')?.content).toContain('Definition of ready');
    expect(registered.find(s => s.name === 'yapa-ready-done')?.content).toContain('Definition of done');
  });

  it('registers nothing when tasksEnabled is false', () => {
    const registered: string[] = [];
    registerSkills(
      { skills: { register: (skill: { name: string }) => { registered.push(skill.name); return () => {}; } } } as any,
      () => ({ tasksEnabled: false }) as any,
    );
    expect(registered).toEqual([]);
  });
});
