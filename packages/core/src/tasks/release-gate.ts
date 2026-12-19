/**
 * Ordered release steps and the gate before public release actions
 * (vuldin-1150).
 *
 * A release is represented as tasks tagged `release-flow`,
 * `release-version:<X.Y.Z>` and `release-step:<id>`, one per step, with
 * dependencies linking the steps. The gate before `git tag`,
 * `gh release create`, `npm publish` or a listing PR checks that the required
 * prior steps are complete with evidence and that steps reserved to a person
 * were completed by a person (`verified_by_actor: "user"`). It then runs the
 * step's version-dependent check. Refusals leave the host permission model
 * untouched: the tool call is denied, nothing is published by YAPA.
 *
 * @module yapa/tasks/release-gate
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { metadataList } from '../metadata-adapter.js';
import { commandOf, isStateChangingCommand } from './claim-gate.js';
import { listTasks } from './list.js';

export interface ReleaseStepDefinition {
  id: string;
  title: string;
  dependsOn: string[];
  human: boolean;
  /** Version-dependent check run before the step's public action, when present. */
  check?: 'assets' | 'preflight' | 'listing';
}

export const RELEASE_STEPS: readonly ReleaseStepDefinition[] = [
  { id: 'version', title: 'Bump the six manifests and five package-lock lines', dependsOn: [], human: false },
  { id: 'build-test', title: 'Run npm run build:all and npm test', dependsOn: ['version'], human: false },
  { id: 'assets', title: 'Build the release assets', dependsOn: ['build-test'], human: false },
  { id: 'changelog', title: 'Add the dated CHANGELOG section', dependsOn: ['version'], human: false },
  { id: 'release-pr', title: 'Open and merge the release PR', dependsOn: ['build-test', 'assets', 'changelog'], human: true },
  { id: 'tag-release', title: 'Tag and publish the GitHub release with both assets', dependsOn: ['release-pr'], human: true, check: 'assets' },
  { id: 'publish', title: 'Publish npm and verify the live tarball', dependsOn: ['tag-release'], human: true, check: 'preflight' },
  { id: 'listing', title: 'Open the listing/marketplace PR', dependsOn: ['publish'], human: true, check: 'listing' },
];

export const RELEASE_FLOW_TAG = 'release-flow';
export const RELEASE_VERSION_TAG_PREFIX = 'release-version:';
export const RELEASE_STEP_TAG_PREFIX = 'release-step:';

export type ReleasePublicAction = 'tag' | 'github-release' | 'npm-publish' | 'listing';

export interface ReleaseCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type ReleaseCommandRunner = (command: string, args: string[], cwd: string) => Promise<ReleaseCommandResult>;

export const defaultReleaseCommandRunner: ReleaseCommandRunner = (command, args, cwd) =>
  new Promise(resolvePromise => {
    execFile(command, args, { cwd, timeout: 600_000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error
        ? typeof (error as NodeJS.ErrnoException).code === 'number' ? (error as NodeJS.ErrnoException).code as unknown as number : 1
        : 0;
      resolvePromise({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') || (error ? error.message : '') });
    });
  });

export interface ReleaseGateInput {
  collection: string;
  sessionId: string;
  toolName: string;
  args?: unknown;
  /** Session working directory / worktree root. */
  cwd?: string;
  /** Injectable runner for tests. */
  run?: ReleaseCommandRunner;
}

export type ReleaseGateResult =
  | { action: 'allow' }
  | { action: 'deny'; reason: string };

const VERSION = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/;

interface DetectedAction {
  action: ReleasePublicAction;
  label: string;
  version?: string;
  requiredSteps: string[];
  check?: ReleaseStepDefinition['check'];
}

function tagsOf(task: { metadata: Record<string, any> }): string[] {
  return metadataList(task.metadata.tags);
}

function packageVersion(cwd?: string): string | undefined {
  if (!cwd) return undefined;
  try {
    const version = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'))?.version;
    return typeof version === 'string' && version.trim() ? version.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** Detect a public release action in a shell command. */
export function detectReleaseAction(toolName: string, args: unknown, cwd?: string): DetectedAction | undefined {
  if (!isStateChangingCommand(toolName, args)) return undefined;
  const command = commandOf(args);
  if (!command) return undefined;
  const before = (id: string) => RELEASE_STEPS.findIndex(step => step.id === id);
  const stepsBefore = (id: string) => RELEASE_STEPS.slice(0, before(id)).map(step => step.id);
  const tag = VERSION.exec(command)?.[1];
  if (/\bgit\b[^;&|]*\btag\b/.test(command) && !/\btag\s+(?:-l|--list)\b/.test(command)) {
    return {
      action: 'tag',
      label: 'git tag',
      ...(tag ? { version: tag } : {}),
      requiredSteps: stepsBefore('tag-release'),
      check: 'assets',
    };
  }
  if (/\bgh\b[^;&|]*\brelease\s+create\b/.test(command)) {
    return {
      action: 'github-release',
      label: 'gh release create',
      ...(tag ? { version: tag } : {}),
      requiredSteps: stepsBefore('tag-release'),
      check: 'assets',
    };
  }
  if (/\bnpm\b[^;&|]*\bpublish\b/.test(command)) {
    const version = packageVersion(cwd);
    return {
      action: 'npm-publish',
      label: 'npm publish',
      ...(version ? { version } : {}),
      requiredSteps: stepsBefore('publish'),
      check: 'preflight',
    };
  }
  if (/\bgh\b[^;&|]*\bpr\s+create\b/.test(command) && /(?:awesome-dsh-plugin|dsh-market|marketplace)/i.test(command)) {
    const version = packageVersion(cwd);
    return {
      action: 'listing',
      label: 'listing PR',
      ...(version ? { version } : {}),
      requiredSteps: stepsBefore('listing'),
      check: 'listing',
    };
  }
  return undefined;
}

/**
 * Gate a public release action on its ordered release flow. Never throws: a
 * read failure is reported as a denial.
 */
export async function releaseActionBeforeWork(input: ReleaseGateInput): Promise<ReleaseGateResult> {
  try {
    const detected = detectReleaseAction(input.toolName, input.args, input.cwd);
    if (!detected) return { action: 'allow' };
    if (!detected.version) {
      return { action: 'deny', reason: `YAPA: ${detected.label} needs a release version (vX.Y.Z in the command or package.json) to match a release flow.` };
    }
    const version = detected.version;
    const tasks = await listTasks({ collection: input.collection, includeComplete: true });
    const versionTag = `${RELEASE_VERSION_TAG_PREFIX}${version}`;
    const flow = tasks.filter(task => tagsOf(task).includes(RELEASE_FLOW_TAG) && tagsOf(task).includes(versionTag));
    if (!flow.length) {
      return {
        action: 'deny',
        reason: `YAPA: ${detected.label} requires a release flow for v${version} (tasks tagged ${RELEASE_FLOW_TAG} and ${versionTag}); none exists in ${input.collection}.`,
      };
    }
    const completedStep = (stepId: string) => {
      const stepTag = `${RELEASE_STEP_TAG_PREFIX}${stepId}`;
      return flow.find(task => tagsOf(task).includes(stepTag)
        && task.metadata.status === 'complete'
        && String(task.metadata.evidence ?? '').trim());
    };
    for (const stepId of detected.requiredSteps) {
      const done = completedStep(stepId);
      const definition = RELEASE_STEPS.find(step => step.id === stepId)!;
      if (!done) {
        return {
          action: 'deny',
          reason: `YAPA: ${detected.label} for v${version} is out of order: release step "${stepId}" (${definition.title}) is not complete with evidence.`,
        };
      }
      if (definition.human && done.metadata.verified_by_actor !== 'user') {
        return {
          action: 'deny',
          reason: `YAPA: ${detected.label} for v${version} needs a person: release step "${stepId}" was not completed by a person (verified_by_actor is ${String(done.metadata.verified_by_actor ?? 'unset')}).`,
        };
      }
    }
    if (detected.check && input.cwd) {
      const script = join(input.cwd, 'scripts', 'release-check.mjs');
      if (existsSync(script)) {
        const run = input.run ?? defaultReleaseCommandRunner;
        const result = await run(process.execPath, [script, detected.check], input.cwd);
        if (result.code !== 0) {
          const detail = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n').slice(-400);
          return {
            action: 'deny',
            reason: `YAPA: release check "${detected.check}" for v${version} failed before ${detected.label}${detail ? `: ${detail}` : ''}`,
          };
        }
      }
    }
    return { action: 'allow' };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { action: 'deny', reason: `YAPA: could not check the release flow: ${message}.` };
  }
}
