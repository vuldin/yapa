import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const cataloguePath = resolve(root, 'docs/use-cases.md');

describe('YAPA functionality use-case catalogue', () => {
  it('lists unique use cases and maps every one to an existing test with assertions', () => {
    const text = readFileSync(cataloguePath, 'utf8');
    const prefixes = ['MEM', 'TASK', 'FLOW', 'WS', 'SPEC', 'DSH', 'MCP', 'OPS'] as const;
    const minimumByArea: Record<(typeof prefixes)[number], number> = {
      MEM: 10, TASK: 16, FLOW: 7, WS: 6, SPEC: 5, DSH: 6, MCP: 4, OPS: 5,
    };
    const rows = text.split('\n')
      .map(line => line.trim())
      .filter(line => new RegExp(`^\\|\\s*(?:${prefixes.join('|')})-\\d+\\s*\\|`).test(line));
    expect(rows.length).toBeGreaterThanOrEqual(55);
    const ids = new Set<string>();
    const referenced = new Set<string>();
    const counts = new Map<string, number>();
    for (const row of rows) {
      const cells = row.split('|').slice(1, -1).map(cell => cell.trim());
      expect(cells.length).toBe(5);
      const [id, , , , tests] = cells;
      expect(id).toMatch(new RegExp(`^(?:${prefixes.join('|')})-\\d+$`));
      expect(ids.has(id)).toBe(false);
      ids.add(id);
      const area = id.slice(0, id.indexOf('-'));
      counts.set(area, (counts.get(area) ?? 0) + 1);
      const paths = [...tests.matchAll(/`(packages\/[^`]+\.test\.ts)`/g)].map(match => match[1]);
      expect(paths.length, `${id} must cite at least one test file`).toBeGreaterThan(0);
      for (const path of paths) {
        referenced.add(path);
        const full = resolve(root, path);
        expect(existsSync(full), `${id} cites missing test file ${path}`).toBe(true);
        const source = readFileSync(full, 'utf8');
        expect(/(?:^|\n)\s*(?:it|test)(?:\.\w+)?\s*\(/.test(source), `${path} has no test assertions for ${id}`).toBe(true);
      }
    }
    expect(ids.size).toBe(rows.length);
    expect(referenced.size).toBeGreaterThanOrEqual(55);
    // Every area must keep at least its baseline number of use cases.
    for (const prefix of prefixes) {
      expect(counts.get(prefix) ?? 0, `missing ${prefix} use cases`).toBeGreaterThanOrEqual(minimumByArea[prefix]);
    }
  });
});
