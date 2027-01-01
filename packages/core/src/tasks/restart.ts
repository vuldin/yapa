/**
 * Host restart handoff after a verified code merge (YAPA-LIFECYCLE-1,
 * YAPA-FLOW-1).
 *
 * Integration creates a needs-human child under the merged task's parent (or
 * under a delivery parent created for the change). The parent cannot complete
 * until the loaded DSH build has been verified. Normally that means the loaded
 * build is inside the installed release and the installed commit contains the
 * merge; when the host loads a development checkout linked into its DSH
 * profile, the checkout's HEAD commit is checked for the merge. The plugin
 * calls the startup verifier below; it closes only restart tasks whose
 * structural marker names a genuinely merged target, whose parent linkage is
 * intact, and whose compared commit contains the merge commit.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync, type Dirent } from 'node:fs';
import path from 'node:path';
import { withDocLock } from '../doc-lock.js';
import { metadataList } from '../metadata-adapter.js';
import { createTask, type TaskOptions } from './create.js';
import { addDependency } from './dependencies.js';
import { listTasks } from './list.js';
import { parentsOfTask } from './parent.js';
import {
  RESTART_MERGE_PREFIX, RESTART_TASK_PREFIX, RESTART_VERIFY_TAG,
  restartVerificationMarker, restartVerificationTags, type RestartVerificationMarker,
} from './restart-contract.js';
import { isTaskClosed, isTaskDone } from './status.js';
import { completeTask, getTask, type TaskResult } from './update.js';

export { RESTART_MERGE_PREFIX, RESTART_TASK_PREFIX, RESTART_VERIFY_TAG };

export interface RestartVerification {
  childId: string;
  parentIds: string[];
  created: boolean;
}

const restartSteps = [{ id: 'verification', label: 'Host restart and loaded-build verification recorded', required: true, status: 'pending' as const, source: 'YAPA-LIFECYCLE-1' }];

function deliveryParentOptions(task: TaskResult): TaskOptions {
  return {
    status: 'pending',
    program: true,
    priority: 'high',
    tags: ['program', 'delivery-parent', 'yapa-generated'],
    value: `A verified code merge for ${task.id} must not become complete while the running host still serves the old build.`,
    acceptance: `Task ${task.id} is complete and its needs-human restart/verification child is closed after the host verifies the loaded build containing the merge (the installed release or the development checkout linked in its DSH profile).`,
    size_hint: 'automatic delivery parent',
    notes: `Created automatically after the verified merge of ${task.id} (${task.title}) so the required restart/verification step has a parent that cannot close early. Do not claim this parent; close its children.`,
    non_goals: 'No extra code work; this is the delivery gate for the merged change.',
    created_by_actor: 'agent',
  };
}

function restartTaskNotes(task: TaskResult, mergeCommit: string, pullRequest?: string): string {
  const pr = pullRequest ? ` (${pullRequest})` : '';
  return `The verified merge of ${task.id} (${task.title}) is ${mergeCommit}${pr} on the project's base branch.\n\n`
    + 'To load it:\n'
    + '1. Make the build the host will load contain this merge: run `node scripts/local-dsh-install.mjs` from the YAPA checkout if needed (a project post_merge rule may already have done it) and check that installedCommit in ~/.local/share/yapa/dsh-install-state.json includes this merge commit; if the DSH profile links a development checkout, update that checkout to a commit containing this merge instead.\n'
    + '2. Restart DSH.\n'
    + '3. Open YAPA after the restart. The host-startup check compares the loaded build with the installed release; when the DSH profile links a development checkout instead, it compares that checkout\'s HEAD commit with the merge commit. It closes this task automatically when the merge is contained; the parent stays open until then.\n\n'
    + 'If the checked build/checkout does not contain the merge, leave this task open and report the mismatch.';
}

/**
 * Ensure the parent of a merged code task has an open needs-human
 * restart/verification child. Repeated/concurrent calls for the same task and
 * merge return the same child; the find-or-create runs under a target lock so
 * two local callers cannot mint duplicate gates or delivery parents. Only a
 * verified done child is reused after closing; a cancelled or superseded gate
 * does not satisfy the handoff.
 */
export async function ensureRestartVerificationTask(input: {
  taskId: string;
  mergeCommit: string;
  pullRequest?: string;
  now?: number;
}): Promise<RestartVerification> {
  const initial = await getTask(input.taskId);
  if (!initial) throw new Error(`Task ${input.taskId} not found`);
  const mergeCommit = input.mergeCommit.trim();
  if (!mergeCommit) throw new Error('a restart verification needs the verified merge commit');

  return withDocLock(initial.collection, `__restart_verification__:${initial.id}`, async () => {
    const task = await getTask(initial.id);
    if (!task) throw new Error(`Task ${input.taskId} not found`);
    const now = input.now ?? Math.floor(Date.now() / 1000);
    const matches = (await listTasks({ collection: task.collection, includeComplete: true }))
      .filter(item => {
        const marker = restartVerificationMarker(item.metadata);
        return marker?.target_task_id === task.id && marker.merge_commit === mergeCommit;
      });
    const existing = matches.find(item => !isTaskClosed(item.metadata))
      ?? matches.find(item => isTaskDone(item.metadata) && !!restartVerificationMarker(item.metadata)?.verified_at);
    const openParents = await parentsOfTask(task);
    const parentIds = new Set(openParents.map(parent => parent.id));

    if ((!existing || !isTaskClosed(existing.metadata)) && parentIds.size === 0) {
      const parentId = await createTask(
        `Deliver ${task.id}: ${task.title}`,
        deliveryParentOptions(task),
        task.collection,
        { dedupeDistance: 0 },
      );
      await addDependency(parentId, task.id);
      if (existing) await addDependency(parentId, existing.id);
      parentIds.add(parentId);
    }

    let childId = existing?.id;
    let created = false;
    if (!childId) {
      childId = await createTask(
        `Restart DSH and verify ${task.id} at merge ${mergeCommit.slice(0, 12)}`,
        {
          status: 'pending',
          priority: 'high',
          tags: ['needs-human', ...restartVerificationTags(task.id, mergeCommit)],
          value: `The running host still needs to load the verified merge ${mergeCommit} for ${task.id}.`,
          acceptance: `A fresh DSH start loads a build containing merge commit ${mergeCommit} — the installed release, or the development checkout linked in its DSH profile; the startup check records the checkout or release and commit it compared and closes this task, unblocking the parent.`,
          size_hint: 'human restart',
          notes: restartTaskNotes(task, mergeCommit, input.pullRequest),
          required_steps: restartSteps,
          restart_verification: { target_task_id: task.id, merge_commit: mergeCommit, created_at: now },
          created_by_actor: 'agent',
        },
        task.collection,
        { dedupeDistance: 0 },
      );
      created = true;
    }

    for (const parentId of parentIds) await addDependency(parentId, childId);
    return { childId, parentIds: [...parentIds], created };
  });
}

export interface HostStartupVerificationInput {
  loadedBuildPath: string;
  stateFile: string;
  now?: number;
  /** Test/host override for checking whether the compared commit contains the merge. */
  contains?: (input: { repoRoot?: string; mergeCommit: string; installedCommit: string }) => boolean;
  /** DSH profiles root scanned for a development checkout linked into a profile. */
  dshProfilesRoot?: string;
}

export interface HostStartupVerificationResult {
  status: 'no-install-state' | 'no-restart-tasks' | 'loaded-build-mismatch' | 'verified' | 'unverified';
  installedCommit?: string;
  installedRelease?: string;
  loadedBuild?: string;
  /** Which build the startup check compared: the installed release or a linked development checkout. */
  comparison?: 'installed-release' | 'dev-checkout';
  devCheckout?: string;
  devCommit?: string;
  devProfile?: string;
  closed: string[];
  open: string[];
  reason?: string;
  errors?: Array<{ taskId: string; reason: string }>;
}

function insideRelease(releaseDir: string, loadedBuild: string): boolean {
  const relative = path.relative(releaseDir, loadedBuild);
  return !!relative && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function readInstallState(stateFile: string): Record<string, any> | undefined {
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch {
    return undefined;
  }
}

function resolvedPath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

/** The @vuldin/yapa package directory containing the loaded build, if any. */
function loadedYapaPackage(loadedBuild: string): string | undefined {
  let dir = path.dirname(loadedBuild);
  for (;;) {
    const manifestPath = path.join(dir, 'package.json');
    if (existsSync(manifestPath)) {
      try {
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { name?: unknown };
        if (manifest?.name === '@vuldin/yapa') return resolvedPath(dir);
      } catch {
        // An unreadable or unrelated manifest is not the loaded YAPA package.
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

interface LinkedDevProfile {
  profile: string;
  packageDir: string;
}

/** A DSH profile whose @vuldin/yapa link resolves to the loaded package directory. */
function linkedDevProfile(packageDir: string, dshProfilesRoot: string | undefined): LinkedDevProfile | undefined {
  if (!dshProfilesRoot) return undefined;
  let entries: Dirent[];
  try {
    entries = readdirSync(dshProfilesRoot, { withFileTypes: true });
  } catch {
    return undefined;
  }
  const wanted = resolvedPath(packageDir);
  for (const entry of entries.filter(item => item.isDirectory() || item.isSymbolicLink()).sort((a, b) => a.name.localeCompare(b.name))) {
    const profileDir = path.join(dshProfilesRoot, entry.name);
    let specifier: unknown;
    try {
      const manifest = JSON.parse(readFileSync(path.join(profileDir, 'package.json'), 'utf8')) as {
        dependencies?: Record<string, unknown>;
      };
      specifier = manifest?.dependencies?.['@vuldin/yapa'];
    } catch {
      continue;
    }
    if (typeof specifier !== 'string') continue;
    const match = /^(?:link|file):(.+)$/.exec(specifier.trim());
    if (!match) continue;
    if (resolvedPath(path.resolve(profileDir, match[1])) === wanted) return { profile: entry.name, packageDir: wanted };
  }
  return undefined;
}

function gitLine(args: string[], cwd: string): string | undefined {
  try {
    const output = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).trim();
    return output || undefined;
  } catch {
    return undefined;
  }
}

interface DevCheckout {
  profile: string;
  packageDir: string;
  checkout: string;
  head?: string;
}

function readDevCheckout(linked: LinkedDevProfile): DevCheckout {
  const root = gitLine(['rev-parse', '--show-toplevel'], linked.packageDir);
  const checkout = root ? resolvedPath(root) : resolvedPath(linked.packageDir);
  const head = root ? gitLine(['rev-parse', 'HEAD'], checkout) : undefined;
  return {
    profile: linked.profile,
    packageDir: linked.packageDir,
    checkout,
    ...(head ? { head } : {}),
  };
}

function commitContains(repoRoot: string | undefined, ancestor: string, descendant: string): boolean {
  if (ancestor === descendant) return true;
  if (!repoRoot) return false;
  try {
    execFileSync('git', ['-C', repoRoot, 'merge-base', '--is-ancestor', ancestor, descendant], {
      stdio: 'ignore',
      timeout: 5000,
    });
    return true;
  } catch {
    return false;
  }
}

function includesMergeCommit(input: { repoRoot?: string; mergeCommit: string; installedCommit: string }): boolean {
  return commitContains(input.repoRoot, input.mergeCommit, input.installedCommit);
}

async function restartGateIsLinked(target: TaskResult, child: TaskResult): Promise<boolean> {
  const targetParents = await parentsOfTask(target);
  if (!targetParents.length) return false;
  const childParents = await parentsOfTask(child);
  for (const parent of targetParents) {
    if (!childParents.some(item => item.id === parent.id)) continue;
    const children = metadataList(parent.metadata.depends_on);
    if (children.includes(target.id) && children.includes(child.id)) return true;
  }
  return false;
}

/**
 * Compare the host's loaded build with the installed YAPA release, or with a
 * development checkout linked into the DSH profile when the loaded build comes
 * from that checkout, and close restart/verification children whose structural
 * marker names a merged target, a valid parent link, and a merge commit the
 * compared commit contains. A mismatch, a missing install state, a broken
 * marker, or a compared commit that does not contain a merge leaves the child
 * open and reports why.
 */
export async function verifyRestartVerificationTasks(input: HostStartupVerificationInput): Promise<HostStartupVerificationResult> {
  const open = (await listTasks({})).filter(task => restartVerificationMarker(task.metadata) !== undefined);
  const openIds = open.map(task => task.id);
  if (!open.length) return { status: 'no-restart-tasks', closed: [], open: [] };
  const state = readInstallState(input.stateFile);
  const installedCommit = state && typeof state.installedCommit === 'string' && state.installedCommit ? state.installedCommit : undefined;
  const releaseDir = state && typeof state.releaseDir === 'string' && state.releaseDir ? state.releaseDir : undefined;
  let installedRelease: string | undefined;
  if (releaseDir) {
    try { installedRelease = realpathSync(releaseDir); } catch { installedRelease = undefined; }
  }
  const missingStateReason = `the local DSH install state ${input.stateFile} was missing or unreadable; run \`node scripts/local-dsh-install.mjs\` to create the install state, then restart DSH`;
  let loadedBuild: string | undefined;
  try { loadedBuild = realpathSync(input.loadedBuildPath); } catch { loadedBuild = undefined; }
  if (!loadedBuild) {
    if (!installedCommit || !releaseDir) {
      return { status: 'no-install-state', closed: [], open: openIds, reason: missingStateReason };
    }
    return {
      status: 'loaded-build-mismatch',
      installedCommit,
      ...(installedRelease ? { installedRelease } : {}),
      closed: [],
      open: openIds,
      reason: 'the loaded build could not be resolved; check the loaded YAPA package path and restart DSH',
    };
  }
  type BuildComparison =
    | { source: 'installed-release'; installedCommit: string; installedRelease: string }
    | { source: 'dev-checkout'; profile: string; checkout: string; head: string };
  let comparison: BuildComparison;
  if (installedCommit && installedRelease && insideRelease(installedRelease, loadedBuild)) {
    comparison = { source: 'installed-release', installedCommit, installedRelease };
  } else {
    const packageDir = loadedYapaPackage(loadedBuild);
    const linked = packageDir ? linkedDevProfile(packageDir, input.dshProfilesRoot) : undefined;
    if (linked) {
      const dev = readDevCheckout(linked);
      if (!dev.head) {
        return {
          status: 'unverified',
          ...(installedCommit ? { installedCommit } : {}),
          ...(installedRelease ? { installedRelease } : {}),
          loadedBuild,
          comparison: 'dev-checkout',
          devProfile: linked.profile,
          devCheckout: dev.checkout,
          closed: [],
          open: openIds,
          reason: `DSH profile ${linked.profile} links ${linked.packageDir} as a development checkout, but its HEAD commit could not be read from ${dev.checkout}; check the checkout and restart DSH.`,
        };
      }
      comparison = { source: 'dev-checkout', profile: dev.profile, checkout: dev.checkout, head: dev.head };
    } else {
      if (!installedCommit || !releaseDir) {
        return { status: 'no-install-state', closed: [], open: openIds, reason: missingStateReason };
      }
      const releaseDetail = installedRelease
        ? `the loaded build ${loadedBuild} is outside the installed release ${installedRelease}`
        : `the installed release ${releaseDir} could not be resolved`;
      const profileDetail = input.dshProfilesRoot
        ? `no readable DSH profile under ${input.dshProfilesRoot} links the development checkout containing the build`
        : 'no DSH profile link to the development checkout containing the build was available';
      return {
        status: 'loaded-build-mismatch',
        installedCommit,
        ...(installedRelease ? { installedRelease } : {}),
        loadedBuild,
        closed: [],
        open: openIds,
        reason: `${releaseDetail}, and ${profileDetail}. Run \`node scripts/local-dsh-install.mjs\` to refresh the installed DSH release, or link the development checkout in the DSH profile, then restart DSH.`,
      };
    }
  }

  const contains = input.contains ?? includesMergeCommit;
  const now = input.now ?? Math.floor(Date.now() / 1000);
  const repoRoot = state && typeof state.repoRoot === 'string' ? state.repoRoot : undefined;
  const comparisonRoot = comparison.source === 'dev-checkout' ? comparison.checkout : repoRoot;
  const comparisonCommit = comparison.source === 'dev-checkout' ? comparison.head : comparison.installedCommit;
  const targetRoots = comparison.source === 'dev-checkout' ? [comparison.checkout, repoRoot] : [repoRoot];
  const closed: string[] = [];
  const remaining: string[] = [];
  const errors: Array<{ taskId: string; reason: string }> = [];
  for (const task of open) {
    const marker = restartVerificationMarker(task.metadata)!;
    const mergeCommit = marker.merge_commit;
    const target = await getTask(marker.target_task_id);
    if (!target) {
      remaining.push(task.id);
      errors.push({ taskId: task.id, reason: `target task ${marker.target_task_id} was not found` });
      continue;
    }
    const integration = target.metadata.integration;
    const targetMergeCommit = integration?.status === 'merged' && typeof integration.mergeCommit === 'string'
      ? integration.mergeCommit
      : undefined;
    if (!targetMergeCommit || !targetRoots.some(root => commitContains(root, mergeCommit, targetMergeCommit))) {
      remaining.push(task.id);
      errors.push({ taskId: task.id, reason: `target task ${target.id} is not recorded as merged at a commit containing ${mergeCommit}` });
      continue;
    }
    if (!(await restartGateIsLinked(target, task))) {
      remaining.push(task.id);
      errors.push({ taskId: task.id, reason: `the gate is not a child of an open parent that also covers target task ${target.id}` });
      continue;
    }
    if (!contains({ repoRoot: comparisonRoot, mergeCommit, installedCommit: comparisonCommit })) {
      remaining.push(task.id);
      errors.push({
        taskId: task.id,
        reason: comparison.source === 'dev-checkout'
          ? `development checkout ${comparison.checkout} at HEAD ${comparison.head} (linked in DSH profile ${comparison.profile}) does not contain merge commit ${mergeCommit}; update the checkout to a commit containing the merge and restart DSH`
          : `merge commit ${mergeCommit} is not included in installed commit ${comparison.installedCommit}; run \`node scripts/local-dsh-install.mjs\` to refresh the installed release to a commit containing the merge, then restart DSH`,
      });
      continue;
    }
    const evidence = comparison.source === 'dev-checkout'
      ? `DSH host startup loaded ${loadedBuild} from development checkout ${comparison.checkout} (DSH profile ${comparison.profile}); its HEAD commit ${comparison.head} contains merge commit ${mergeCommit}.`
      : `DSH host startup loaded ${loadedBuild}, inside the installed YAPA release ${comparison.installedRelease} at installed commit ${comparison.installedCommit}; merge commit ${mergeCommit} is included in that commit.`;
    const verifiedMarker: RestartVerificationMarker = {
      ...marker,
      verified_at: now,
      verified_by: 'yapa-host-startup',
    };
    try {
      await completeTask(task.id, undefined, { actor: 'supervisor', verifiedBySupervisor: true }, {}, {
        evidence,
        restart_verification: verifiedMarker,
      });
      closed.push(task.id);
    } catch (error) {
      remaining.push(task.id);
      errors.push({ taskId: task.id, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  const result: HostStartupVerificationResult = {
    status: closed.length === open.length ? 'verified' : 'unverified',
    ...(installedCommit ? { installedCommit } : {}),
    ...(installedRelease ? { installedRelease } : {}),
    loadedBuild,
    comparison: comparison.source,
    ...(comparison.source === 'dev-checkout'
      ? { devCheckout: comparison.checkout, devCommit: comparison.head, devProfile: comparison.profile }
      : {}),
    closed,
    open: remaining,
    ...(errors.length ? { errors } : {}),
  };
  return result;
}
