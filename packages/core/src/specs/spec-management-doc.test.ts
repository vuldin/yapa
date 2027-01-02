import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../../../../', import.meta.url);
const read = (path: string): string => readFileSync(fileURLToPath(new URL(path, root)), 'utf8');

const assessment = read('docs/spec-management-assessment.md');
const research = read('docs/spec-management-research.md');
const recommendation = read('docs/spec-management-recommendation.md');
const tasksDoc = read('docs/tasks.md');
const readme = read('README.md');
const specTargets = read('docs/spec-targets.md');

describe('spec management review documentation', () => {
  it('links the three documents from the docs index and the spec docs', () => {
    for (const doc of [assessment, research, recommendation]) {
      expect(doc).toMatch(/^# /m);
    }
    expect(tasksDoc).toContain('[Spec management assessment](spec-management-assessment.md)');
    expect(tasksDoc).toContain('[external practice](spec-management-research.md)');
    expect(tasksDoc).toContain('[recommendations](spec-management-recommendation.md)');
    expect(readme).toContain('[Spec management](docs/spec-management-assessment.md)');
    expect(readme).toContain('docs/spec-management-research.md');
    expect(readme).toContain('docs/spec-management-recommendation.md');
    expect(specTargets).toContain('[Spec management assessment](spec-management-assessment.md)');
    for (const doc of [tasksDoc, specTargets, readme]) {
      expect(doc).toContain('The owner adopted the recommendations on 2027-01-02');
      expect(doc).toContain('vuldin-1685');
    }
  });

  it('keeps every relative document link in the three documents resolvable', () => {
    const link = /\]\(([^)]+)\)/g;
    for (const doc of [assessment, research, recommendation]) {
      for (const match of doc.matchAll(link)) {
        const target = match[1].split('#')[0];
        if (!target.endsWith('.md') || target.includes('://') || target.startsWith('//')) continue;
        expect(existsSync(fileURLToPath(new URL(`docs/${target}`, root))), `${target} exists`).toBe(true);
      }
    }
  });

  it('resolves every link added to the docs index for the three documents', () => {
    const added = /\]\((?:docs\/)?(spec-management-[^)]+\.md)\)/g;
    for (const doc of [readme, tasksDoc, specTargets]) {
      for (const match of doc.matchAll(added)) {
        expect(existsSync(fileURLToPath(new URL(`docs/${match[1]}`, root))), `${match[1]} exists`).toBe(true);
      }
    }
  });

  it('records the assessment evidence and its gaps', () => {
    expect(assessment).toContain('sequence 39');
    expect(assessment).toContain('63,576');
    expect(assessment).toContain('35 clauses');
    expect(assessment).toContain('## 2. How the spec has changed over time');
    expect(assessment).toContain('### G1.');
    expect(assessment).toContain('### G9.');
    expect(assessment).toContain('baseline version 1');
    expect(assessment).toContain('YAPA-SPECS-1');
  });

  it('covers the compared tools, the standards and wasm-spec', () => {
    for (const source of [
      'https://kiro.dev/docs/specs/',
      'https://github.com/github/spec-kit',
      'https://github.com/Fission-AI/OpenSpec',
      'https://github.com/tesslio/spec-driven-development-tile',
      'https://alistairmavin.com/ears/',
      'https://www.rfc-editor.org/info/rfc2119/',
    ]) {
      expect(research).toContain(source);
    }
    expect(research).toContain('vuldin/wasm-spec');
    expect(research).toContain('ad1bc88');
    expect(research).toContain('EARS');
    expect(research).toContain('RFC 2119');
    expect(research).toContain('JSON Schema');
  });

  it('recommends requirement grammar, schemas, history and the follow-ups', () => {
    expect(recommendation).toContain('YAPA-OVERHEAD-1.R1');
    expect(recommendation).toContain('YAPA-SPECS-1.R7');
    expect(recommendation).toContain('JSON Schema');
    expect(recommendation).toContain('yapa-rules');
    expect(recommendation).toContain('yapa-lifecycle');
    for (const task of ['vuldin-1211', 'vuldin-1209', 'vuldin-1017', 'vuldin-768']) {
      expect(recommendation).toContain(task);
    }
    expect(recommendation).toContain('wasm-spec');
  });

  it('records the owner decision and its adopted scope', () => {
    const normalized = recommendation.replace(/\s+/g, ' ');
    expect(normalized).toContain('## 11. Key decisions and owner decision');
    expect(normalized).toContain(
      '**Status:** recommendation for workstream vuldin-1575 (implementation child vuldin-1581); adopted by the owner on 2027-01-02 (see section 11).',
    );
    expect(normalized).toContain('### Owner decision (2027-01-02)');
    expect(normalized).toContain('The owner adopted the recommendation (decision task `vuldin-1685`):');
    expect(normalized).toContain(
      "Adopt requirement IDs and the normative grammar as the next governed spec revision, targeting both YAPA's project clause and the baseline template.",
    );
    expect(normalized).toContain(
      'Keep the history/diff and coverage views read-only and generated under the existing spec scope.',
    );
    expect(normalized).toContain(
      "Export project-yapa's approved spec read-only into the repository as a generated artifact; the store remains the operational source.",
    );
    expect(normalized).toContain(
      'Publish and validate the current `yapa-rules`/`yapa-lifecycle` schemas first. Add `schema_version` only to future blocks.',
    );
    expect(normalized).toContain(
      'Start with the P0 items in section 9: the style guide and warning-only linter (`vuldin-1211`), the published block schemas, and baseline version/history records.',
    );
    expect(normalized).toContain(
      'Requirement IDs/EARS and the dependent changes proceed through the normal human-approved spec-change process.',
    );
  });
});
