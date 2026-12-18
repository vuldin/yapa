/**
 * The session read fence at the DSH tool layer (core memory/session-fence.ts,
 * vuldin-852/854): every YAPA tool call is judged against the scope of the
 * session's folder (its header cwd) before it runs.
 */
import { assertToolMayTouch, detectCollection } from '@yapa/core';

type ExecLike = { agent?: { session?: { id?: string; header?: { cwd?: string } } } } | undefined;

/** The scope a read is fenced by: the session folder's collection. No session folder, no fence. */
export async function readScope(exec: ExecLike): Promise<string | undefined> {
  const folder = exec?.agent?.session?.header?.cwd;
  if (!folder) return undefined;
  return (await detectCollection(folder).catch(() => undefined))?.collection;
}

/** Wrap a tool definition so its call is fenced before it executes. */
export function fenceTool<T extends { name?: unknown; execute?: (...a: any[]) => any }>(def: T): T {
  const execute = def?.execute;
  if (typeof execute !== 'function' || typeof def.name !== 'string') return def;
  const name = def.name;
  return {
    ...def,
    async execute(args: any, exec: any, ...rest: any[]) {
      await assertToolMayTouch(name, args, await readScope(exec), exec?.agent?.session?.id);
      return execute.call(def, args, exec, ...rest);
    },
  };
}
