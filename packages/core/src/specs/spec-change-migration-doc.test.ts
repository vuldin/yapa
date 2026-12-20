import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../../../../', import.meta.url);

describe('single-batch spec-change migration documentation', () => {
  const migrationDoc = readFileSync(fileURLToPath(new URL('docs/spec-change-batch-migration.md', root)), 'utf8');
  const tasksDoc = readFileSync(fileURLToPath(new URL('docs/tasks.md', root)), 'utf8');

  it('keeps the 23-row inventory and its classification counts', () => {
    const rows = migrationDoc.split('\n').filter(line => line.startsWith('| `vuldin-'));
    expect(rows).toHaveLength(23);
    expect(rows.filter(line => line.includes('valid-for-batch'))).toHaveLength(9);
    expect(rows.filter(line => line.includes('baseline-decision'))).toHaveLength(11);
    expect(rows.filter(line => line.includes('closable'))).toHaveLength(3);
  });

  it('records the draft migration plan and the post-approval closure pass', () => {
    expect(migrationDoc).toContain('## Draft migration plan');
    expect(migrationDoc).toContain('## Post-approval closure pass');
    expect(migrationDoc).toContain('`spec-rev-f6fca03a38621d7e7c224da6960cbe6e`');
    for (const id of ['vuldin-1214', 'vuldin-1213', 'vuldin-1216', 'vuldin-792', 'vuldin-793', 'vuldin-794', 'vuldin-863', 'vuldin-1200']) {
      expect(migrationDoc).toContain(`\`${id}\``);
    }
    expect(migrationDoc).toContain('18 requests');
    expect(migrationDoc).toContain('8 valid-for-batch');
    expect(migrationDoc).toContain('10 baseline-decision');
  });

  it('keeps the single-batch model summarized in the task documentation', () => {
    expect(tasksDoc).toContain('The active spec (`YAPA-SPECS-1`) defines the single-batch model');
    expect(tasksDoc).toContain('[spec-change-batch-migration.md](spec-change-batch-migration.md)');
  });
});
