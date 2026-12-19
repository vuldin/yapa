/**
 * Sandbox write-capability helpers for DSH sessions.
 *
 * DSH owns the sandbox policy and exposes it through `ctx.sandboxPolicy`
 * (see the sandbox-policy service README in DSH). This module is YAPA's
 * documented host helper for:
 *
 * - reading the resolved policy for a live Session (`mode`, `workspaceRoot`,
 *   `additionalWritableRoots`);
 * - reporting whether a path can be written under that policy, using the same
 *   canonical-path rules DSH applies (symlinks are resolved, missing paths are
 *   resolved through their nearest existing ancestor, and `workspace-write`
 *   includes the workspace root, additional writable roots and the platform
 *   temporary roots);
 * - declaring a writable root for one live Session through
 *   `ctx.sandboxPolicy.registerWritableRoot(session, directory)`.
 *
 * The helpers are intentionally structural: YAPA does not import the host
 * package, and a host without the service reports an unknown capability rather
 * than assuming access.
 *
 * DSH's `host.sandbox.canWrite` exists inside its PTC execution host, not as a
 * Host-plugin service; the only Host-plugin policy surface is
 * `ctx.sandboxPolicy.resolve`. This mirror therefore resolves symlinks and
 * missing tails the same way and compares real paths. Filesystem
 * case-folding/Unicode normalization differences (for example APFS) remain a
 * known limitation of mirroring the policy rather than calling host canWrite;
 * a host without a sandboxPolicy service reports an unknown capability.
 */
import { readlinkSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export interface SandboxExecutionPolicyLike {
  mode: string;
  workspaceRoot: string;
  additionalWritableRoots?: readonly string[];
  sessionId?: string;
}

export interface SandboxPolicyServiceLike {
  resolve(request?: { session?: unknown; mode?: string }): Partial<SandboxExecutionPolicyLike>;
  registerWritableRoot?(session: unknown, directory: string): () => void;
}

export interface WriteCapability {
  /** True when the host policy could be read for this session. */
  known: boolean;
  /** True when the policy permits a write to the path. */
  writable: boolean;
  mode?: string;
  workspaceRoot?: string;
  additionalWritableRoots?: readonly string[];
  resolvedPath?: string;
  reason?: string;
}

export interface WritableRootRegistration {
  registered: boolean;
  directory?: string;
  reason?: string;
  dispose?: () => void;
}

/** The host's sandbox-policy service, if this host mounts one. */
export function sandboxPolicyService(ctx: unknown): SandboxPolicyServiceLike | undefined {
  if (!ctx || typeof ctx !== 'object') return undefined;
  const holder = ctx as { get?: (name: string) => unknown; sandboxPolicy?: unknown };
  let service: unknown;
  try {
    service = holder.get?.('sandboxPolicy');
  } catch {
    service = undefined;
  }
  if (!service) service = holder.sandboxPolicy;
  if (!service || typeof (service as SandboxPolicyServiceLike).resolve !== 'function') return undefined;
  return service as SandboxPolicyServiceLike;
}

/** Resolve the sandbox policy for one live session. */
export function resolveSessionSandboxPolicy(ctx: unknown, session: unknown): SandboxExecutionPolicyLike | undefined {
  const service = sandboxPolicyService(ctx);
  if (!service) return undefined;
  try {
    const policy = service.resolve(session === undefined ? {} : { session });
    if (!policy || typeof policy.mode !== 'string' || typeof policy.workspaceRoot !== 'string') return undefined;
    const additional = Array.isArray(policy.additionalWritableRoots)
      ? policy.additionalWritableRoots.filter((root): root is string => typeof root === 'string' && root.length > 0)
      : [];
    return {
      mode: policy.mode,
      workspaceRoot: policy.workspaceRoot,
      ...(additional.length ? { additionalWritableRoots: additional } : {}),
      ...(typeof policy.sessionId === 'string' ? { sessionId: policy.sessionId } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * Resolve symlinks like the sandbox policy does, including the missing tail of
 * a path that does not exist yet: the nearest existing ancestor is resolved.
 */
function canonicalPath(target: string): string {
  const absolute = resolve(target);
  let current = absolute;
  const missing: string[] = [];
  const seen = new Set<string>();
  while (true) {
    if (seen.has(current)) return absolute;
    seen.add(current);
    try {
      const real = realpathSync(current);
      return missing.length ? join(real, ...missing) : real;
    } catch {
      // Keep walking up: the path may be missing below an existing ancestor,
      // or an existing component may itself be a symlink.
    }
    try {
      const link = readlinkSync(current);
      const resolved = canonicalPath(resolve(dirname(current), link));
      return missing.length ? join(resolved, ...missing) : resolved;
    } catch {
      // Not a symlink (or missing).
    }
    const parent = dirname(current);
    if (parent === current) return absolute;
    missing.unshift(current.slice(parent.length).replace(/^[\\/]+/, ''));
    current = parent;
  }
}

function inside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function writableRoots(policy: SandboxExecutionPolicyLike): string[] {
  const configured = [policy.workspaceRoot, ...(policy.additionalWritableRoots ?? [])]
    .filter((root): root is string => typeof root === 'string' && root.length > 0)
    .map(root => canonicalPath(isAbsolute(root) ? root : resolve(root)));
  const temporary = [canonicalPath(tmpdir())];
  if (process.platform !== 'win32') temporary.push(canonicalPath('/tmp'));
  return [...new Set([...configured, ...temporary])];
}

/**
 * Whether the session's resolved sandbox policy permits writing `targetPath`.
 * This mirrors DSH's `host.sandbox.canWrite`: `danger-full-access` allows all,
 * `read-only` denies all, and `workspace-write` allows the canonical target
 * under the workspace root, an additional writable root, or a platform temp
 * root. Symlink escapes and `..` segments are resolved first.
 */
export function canPathBeWritten(policy: SandboxExecutionPolicyLike, targetPath: string): boolean {
  if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) return false;
  if (policy.mode === 'danger-full-access') return true;
  if (policy.mode !== 'workspace-write') return false;
  const target = canonicalPath(isAbsolute(targetPath) ? targetPath : resolve(policy.workspaceRoot, targetPath));
  return writableRoots(policy).some(root => inside(root, target));
}

/** Report the session's write capability for one path, or why it is unknown. */
export function sessionWriteCapability(ctx: unknown, session: unknown, targetPath: string): WriteCapability {
  const policy = resolveSessionSandboxPolicy(ctx, session);
  if (!policy) {
    return {
      known: false,
      writable: false,
      reason: 'the host exposes no sandboxPolicy service, so write capability cannot be queried',
    };
  }
  const absolute = isAbsolute(targetPath) ? targetPath : resolve(policy.workspaceRoot || process.cwd(), targetPath);
  const resolvedPath = canonicalPath(absolute);
  const writable = canPathBeWritten(policy, absolute);
  return {
    known: true,
    writable,
    mode: policy.mode,
    workspaceRoot: policy.workspaceRoot,
    ...(policy.additionalWritableRoots ? { additionalWritableRoots: policy.additionalWritableRoots } : {}),
    resolvedPath,
    ...(writable ? {} : {
      reason: policy.mode === 'read-only'
        ? 'the session sandbox is read-only'
        : 'the path is outside the session workspace and its additional writable roots',
    }),
  };
}

/**
 * Declare one physical directory writable for one live DSH session. Returns
 * the host disposer when the grant was registered, or the reason it was not.
 * Existing directories are canonicalized before registration; missing paths
 * are refused rather than guessed.
 */
export function registerSessionWritableRoot(
  ctx: unknown,
  session: unknown,
  directory: string,
): WritableRootRegistration {
  if (!session) return { registered: false, reason: 'a live session is required to register a writable root' };
  if (typeof directory !== 'string' || !directory.trim() || directory.includes('\0') || !isAbsolute(directory)) {
    return { registered: false, reason: 'the writable root must be an absolute directory path' };
  }
  const service = sandboxPolicyService(ctx);
  if (!service?.registerWritableRoot) {
    return { registered: false, reason: 'the host sandboxPolicy service cannot register writable roots' };
  }
  let canonical: string;
  try {
    const stat = statSync(directory);
    if (!stat.isDirectory()) return { registered: false, reason: `the writable root is not a directory: ${directory}` };
    canonical = realpathSync(directory);
  } catch {
    return { registered: false, reason: `the writable root does not exist: ${directory}` };
  }
  try {
    const dispose = service.registerWritableRoot(session, canonical);
    return {
      registered: true,
      directory: canonical,
      dispose: () => {
        try {
          dispose();
        } catch {
          // A disposed Cordis effect may already be gone; cleanup is best-effort.
        }
      },
    };
  } catch (error) {
    return {
      registered: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}
