import { isSyncOnWriteTool, scheduleSyncSoon } from '@yapa/core';

type Executable = { name: string; execute: (...args: any[]) => Promise<any> };

/**
 * Schedule the debounced remote push after a successful DSH write tool call,
 * matching the MCP server's withSyncOnWrite. Without this seam a DSH write
 * waits for the background cycle (five minutes by default), so another
 * machine's sync can miss work that has already been saved locally.
 */
export function withSyncOnWrite<T extends Executable>(def: T): T {
  if (!isSyncOnWriteTool(def.name)) return def;
  const execute = def.execute;
  (def as Executable).execute = async (...args: any[]) => {
    const result = await execute.apply(def, args);
    scheduleSyncSoon();
    return result;
  };
  return def;
}
