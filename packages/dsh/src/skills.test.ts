import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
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
    const standup = registered.find(s => s.name === 'yapa-standup')?.content ?? '';
    for (const metric of [
      'WIP and aging',
      'Throughput',
      'Lead and cycle time',
      'Blocked and queue wait',
      'Rework',
    ]) {
      expect(standup).toContain(metric);
    }
    expect(registered.find(s => s.name === 'yapa-ready-done')?.content).toContain('Definition of ready');
    expect(registered.find(s => s.name === 'yapa-ready-done')?.content).toContain('Definition of done');
    const ready = registered.find(s => s.name === 'yapa-ready-done')?.content ?? '';
    const work = registered.find(s => s.name === 'yapa-work')?.content ?? '';
    for (const phrase of ['human-decision', 'spec-change', 'spec-check', 'spec-clarity', 'human-approved revision']) {
      expect(ready).toContain(phrase);
    }
    expect(work).toContain('spec-change request');
    expect(work).toContain('human-decision');
    expect(work).toContain('spec-clarity');
    expect(work).toContain('human-approved revision');
    expect(standup).toContain('spec-gated');
    const completionRule = 'Before completing a code change, do every required step you can do; only steps a person alone can take may remain, named for that person.';
    const flat = (text: string) => text.replace(/\s+/g, ' ');
    expect(flat(ready)).toContain(completionRule);
    expect(flat(work)).toContain(completionRule);
    expect(flat(ready)).toContain('Do not hand an agent-doable step to the user or file it as a later task.');
    expect(flat(work)).toContain('That includes applying the merged change locally');
  });

  it('registers nothing when tasksEnabled is false', () => {
    const registered: string[] = [];
    registerSkills(
      { skills: { register: (skill: { name: string }) => { registered.push(skill.name); return () => {}; } } } as any,
      () => ({ tasksEnabled: false }) as any,
    );
    expect(registered).toEqual([]);
  });

  it('mirrors the project-spec guidance in the Claude Code skill files', () => {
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
    const dshReady = registered.find(s => s.name === 'yapa-ready-done')?.content ?? '';
    const dshWork = registered.find(s => s.name === 'yapa-work')?.content ?? '';
    const dshStandup = registered.find(s => s.name === 'yapa-standup')?.content ?? '';
    const read = (name: string) =>
      readFileSync(fileURLToPath(new URL(`../../../plugin/skills/${name}/SKILL.md`, import.meta.url)), 'utf8');
    const ready = read('ready-done');
    const work = read('work');
    const standup = read('standup');
    const normalized = (text: string) => text.replace(/yapa_/g, '').replace(/\s+/g, ' ').trim();
    const paragraph = (text: string, startsWith: string) => {
      const start = text.indexOf(startsWith);
      if (start < 0) return '';
      const end = text.indexOf('\n\n', start);
      return text.slice(start, end < 0 ? text.length : end);
    };
    const specLine = (text: string) =>
      text.split('\n').find(line => line.includes("If the task's spec check")) ?? '';
    for (const phrase of ['human-decision', 'spec-change', 'spec-check', 'spec-clarity', 'human-approved revision']) {
      expect(ready).toContain(phrase);
    }
    expect(work).toContain('spec-change request');
    expect(work).toContain('human-decision');
    expect(work).toContain('spec-clarity');
    expect(work).toContain('human-approved revision');
    expect(standup).toContain('spec-gated');
    expect(ready).toContain('dependency cascade claims are refused');
    expect(dshReady).toContain('dependency cascade claims are refused');
    for (const content of [ready, work]) {
      expect(normalized(content)).toContain('Before completing a code change, do every required step you can do; only steps a person alone can take may remain, named for that person.');
      expect(normalized(content)).toContain('Do not hand an agent-doable step to the user or file it as a later task.');
    }

    const dshReadySpec = normalized(paragraph(dshReady, 'When the collection has an active project spec'));
    const pluginReadySpec = normalized(paragraph(ready, 'When the collection has an active project spec'));
    expect(dshReadySpec).not.toBe('');
    expect(dshReadySpec).toBe(pluginReadySpec);

    const dshWorkSpec = normalized(specLine(dshWork));
    const pluginWorkSpec = normalized(specLine(work));
    expect(dshWorkSpec).not.toBe('');
    expect(dshWorkSpec).toBe(pluginWorkSpec);

    const dshStandupSpec = normalized(paragraph(dshStandup, 'Where a collection has an active project spec'));
    const pluginStandupSpec = normalized(paragraph(standup, 'Where a collection has an active project spec'));
    expect(dshStandupSpec).not.toBe('');
    expect(dshStandupSpec).toBe(pluginStandupSpec);
  });
});
