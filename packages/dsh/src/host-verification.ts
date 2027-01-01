/**
 * Verify the host's loaded YAPA build against the installed DSH release when
 * DSH starts. This closes the needs-human restart/verification children
 * created by verified code merges (YAPA-LIFECYCLE-1). When the profile links
 * a development checkout instead, the checkout's HEAD commit is compared.
 */
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyRestartVerificationTasks, type HostStartupVerificationResult } from '@yapa/core';

export function defaultInstallStateFile(env: Record<string, string | undefined> = process.env): string {
  const stateRoot = env.YAPA_DSH_STATE_ROOT
    ? path.resolve(env.YAPA_DSH_STATE_ROOT)
    : path.join(homedir(), '.local', 'share', 'yapa');
  return path.join(stateRoot, 'dsh-install-state.json');
}

/** The DSH profiles directory whose package.json files can link a development checkout. */
export function defaultDshProfilesRoot(env: Record<string, string | undefined> = process.env): string {
  const dshHome = env.DSH_HOME ? path.resolve(env.DSH_HOME) : path.join(env.HOME || homedir(), '.dsh');
  return path.join(dshHome, 'profiles');
}

export async function verifyHostBuildOnStartup(options: {
  loadedBuildPath?: string;
  stateFile?: string;
  dshProfilesRoot?: string;
} = {}): Promise<HostStartupVerificationResult> {
  return verifyRestartVerificationTasks({
    loadedBuildPath: options.loadedBuildPath ?? fileURLToPath(import.meta.url),
    stateFile: options.stateFile ?? defaultInstallStateFile(),
    dshProfilesRoot: options.dshProfilesRoot ?? defaultDshProfilesRoot(),
  });
}
