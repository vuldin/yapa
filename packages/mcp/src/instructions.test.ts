import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setupInstructions } from './instructions.js';

describe('installed project instructions', () => {
  it('tell a new session the cross-project task ownership default', () => {
    const dir = mkdtempSync(join(tmpdir(), 'yapa-instructions-block-'));
    try {
      const result = setupInstructions(dir, 'claude', 'project');
      expect(result.action).toBe('created');
      const text = readFileSync(result.file, 'utf8');
      expect(text).toContain('### Task Ownership Across Projects');
      expect(text).toContain('project-<name>');
      expect(text).toContain('workspace-grants.json');
      expect(text).toMatch(/ask the person and create nothing/i);
      expect(text).toMatch(/not a workstream/i);
      const flat = text.replace(/\s+/g, ' ');
      expect(flat).toContain('Before completing a code change, do every required step you can do; only steps a person alone can take may remain, named for that person.');
      expect(flat).toContain('Do not hand an agent-doable step to the user or file it as a later task.');
      expect(flat).toContain('applying the merged change locally');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
