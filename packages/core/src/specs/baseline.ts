import { DEFAULT_PROJECT_SPEC_CONTENT, DEFAULT_PROJECT_SPEC_SOURCE_PATH } from './default-project-spec.generated.js';
import { hashProjectSpecContent } from './format.js';

/** Identity of the built-in baseline shipped with this YAPA build. */
export const DEFAULT_PROJECT_SPEC_ID = 'generic-project';
/** Bump this when the baseline content changes; copies already made keep their version. */
export const DEFAULT_PROJECT_SPEC_VERSION = 3;

export const DEFAULT_PROJECT_SPEC = Object.freeze({
  id: DEFAULT_PROJECT_SPEC_ID,
  version: DEFAULT_PROJECT_SPEC_VERSION,
  hash: hashProjectSpecContent(DEFAULT_PROJECT_SPEC_CONTENT),
  content: DEFAULT_PROJECT_SPEC_CONTENT,
  source: DEFAULT_PROJECT_SPEC_SOURCE_PATH,
});
