import { DEFAULT_PROJECT_SPEC_CONTENT, DEFAULT_PROJECT_SPEC_SOURCE_PATH } from './default-project-spec.generated.js';
import { hashProjectSpecContent } from './format.js';

/** Identity of the built-in baseline shipped with this YAPA build. */
export const DEFAULT_PROJECT_SPEC_ID = 'generic-project';
/** Bump this when the baseline content changes; copies already made keep their version. */
export const DEFAULT_PROJECT_SPEC_VERSION = 3;

/** Whether a baseline change offers the upgrade to existing project copies. */
export type BaselineRollout = 'not-offered' | 'offered';

/** What a baseline change records about itself: its content hash and rollout choice. */
export interface BaselineChangeRecord {
  /** Content hash of the baseline at this version. */
  hash: string;
  /** Rollout choice for existing copies; not-offered is the default. */
  rollout: BaselineRollout;
}

/**
 * One record per baseline change. Changing the baseline content requires
 * bumping DEFAULT_PROJECT_SPEC_VERSION and adding that version's hash and
 * rollout choice here; the test fails otherwise. Existing copies are offered
 * an upgrade only when the record's rollout is `offered`.
 */
export const BASELINE_CHANGE_RECORDS: Readonly<Record<number, BaselineChangeRecord>> = Object.freeze({
  3: Object.freeze({
    hash: '543dc2eb7a4f69b3217c823508a097b4f25ed73f30a7701638c952452674455a',
    rollout: 'not-offered',
  }),
});

export const DEFAULT_PROJECT_SPEC = Object.freeze({
  id: DEFAULT_PROJECT_SPEC_ID,
  version: DEFAULT_PROJECT_SPEC_VERSION,
  hash: hashProjectSpecContent(DEFAULT_PROJECT_SPEC_CONTENT),
  content: DEFAULT_PROJECT_SPEC_CONTENT,
  source: DEFAULT_PROJECT_SPEC_SOURCE_PATH,
});

/** A person's approval of an exact baseline spec-change batch proposal. */
export const BASELINE_SPEC_APPROVAL_TYPE = 'baseline_spec_approval';

/**
 * The revision identifier a baseline spec-change batch records while it is
 * open. The built-in baseline is product code rather than a stored project
 * revision, so this stable id (version-pinned to the shipped baseline) is the
 * baseline counterpart of a project revision id.
 */
export function baselineSpecRevisionId(version = DEFAULT_PROJECT_SPEC_VERSION): string {
  return `baseline:${DEFAULT_PROJECT_SPEC_ID}@v${version}`;
}
