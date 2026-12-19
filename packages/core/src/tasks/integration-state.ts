/** State recorded on a task once its code changes go through the integration lifecycle. */
import type { ProjectRuleResult } from '../specs/rules.js';

export type TaskIntegrationStatus = 'required' | 'merged' | 'needs-human' | 'blocked';

export interface TaskIntegrationState {
  status: TaskIntegrationStatus;
  branch?: string;
  worktree?: string;
  /** The session commit containing the task's changes. */
  commit?: string;
  /** The merge commit verified on the remote base branch. */
  mergeCommit?: string;
  /** Pull request URL. */
  pullRequest?: string;
  /** Why the task is blocked or needs a person. */
  reason?: string;
  /** Evaluated project-rule results for the change (passed, warn or block). */
  ruleResults?: ProjectRuleResult[];
  /** Epoch seconds when the state was recorded. */
  updatedAt?: number;
}
