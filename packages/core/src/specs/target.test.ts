import { describe, expect, it } from 'vitest';
import {
  projectSpecChangeTarget,
  specChangeApprovalHeading,
  specChangeRequestTitle,
  specChangeTargetPlainText,
} from './target.js';

describe('spec-change target wording', () => {
  it('names the target in plain words first', () => {
    expect(specChangeTargetPlainText('project-yapa', 'project:project-yapa'))
      .toBe("project-yapa's own spec (YAPA product contract)");
    expect(specChangeTargetPlainText('project-yapa', 'baseline'))
      .toBe('the default spec every new project copies');
    expect(specChangeApprovalHeading('project:project-yapa', 'project-yapa'))
      .toBe("YAPA spec approval — target: project-yapa's own spec (YAPA product contract)");
    expect(specChangeApprovalHeading('baseline', 'project-yapa'))
      .toBe('YAPA baseline change — target: the default spec every new project copies');
    expect(specChangeRequestTitle('project-yapa', ['YAPA-DATA-1'], projectSpecChangeTarget('project-yapa')))
      .toBe("Revise project-yapa's spec: YAPA-DATA-1");
    expect(specChangeRequestTitle('project-yapa', ['ADMISSION-1'], 'baseline'))
      .toBe('Change the baseline spec: ADMISSION-1');
  });
});
