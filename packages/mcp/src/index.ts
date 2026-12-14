#!/usr/bin/env node

import { YAPA_VERSION } from './version.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { registerTools } from './tools.js';
import { SERVER_INSTRUCTIONS } from './rules.js';
import { adoptLegacyScope } from './cli/env.js';
import { registerResources } from './resources.js';
import { registerPrompts } from './prompts.js';

import {
  getConfig,
  detectChromaVersion,
  markDecayRun,
  runDecaySweep,
  shouldRunDecay,
  startCuration,
  startSync,
  startUpdateChecks,
  stopSync,
  runJanitorIfDue,
  runFindingsSweepIfDue,
  runCompactionIfDue,
  runSummaryHarvestIfDue,
  normalizeAllSummaries,
  scheduleSyncSoon,
  flushPendingSync,
  consolidateSessionEverywhere,
  recordSessionStart,
  removeSessionRecord,
} from '@yapa/core';

const server = new McpServer({
  name: 'yapa',
  version: YAPA_VERSION,
}, { instructions: SERVER_INSTRUCTIONS });

registerTools(server);
registerResources(server);
registerPrompts(server);

async function healthCheck(): Promise<{healthy: boolean, error?: string, version?: string}> {
  const versionCheck = await detectChromaVersion();
  
  if (!versionCheck.isV2) {
    return {
      healthy: false,
      version: versionCheck.version,
      error: versionCheck.error || 'ChromaDB v2 required'
    };
  }
  
  // Verify heartbeat works
  try {
    const response = await fetch(`${getConfig().CHROMA_URL}/api/v2/heartbeat`);
    if (!response.ok) {
      return {
        healthy: false,
        version: versionCheck.version,
        error: `ChromaDB v2 (${versionCheck.version}) is not responding to heartbeat`
      };
    }
  } catch (e) {
    return {
      healthy: false,
      version: versionCheck.version,
      error: `Cannot connect to ChromaDB v2: ${e}`
    };
  }
  
  return {
    healthy: true,
    version: versionCheck.version
  };
}

async function startupDecay(): Promise<void> {
  try {
    if (await shouldRunDecay()) {
      const count = await runDecaySweep();
      await markDecayRun();
      if (count > 0) {
        process.stderr.write(`[yapa] Decay sweep: ${count} documents updated\n`);
      }
    }
  } catch (e) {
    process.stderr.write(`[yapa] Decay sweep skipped: ${e}\n`);
  }
}

async function main(): Promise<void> {
  adoptLegacyScope();
  // Which YAPA this session runs, for the status line (sessions/<id>.json).
  recordSessionStart(YAPA_VERSION);
  if (getConfig().STORAGE === 'local') {
    // Embedded store: no server to health-check.
    process.stderr.write(`✅ YAPA started with the embedded local store at ${getConfig().LOCAL_STORE_PATH} (embeddings: ${getConfig().EMBEDDING_PROVIDER})\n`);
  } else {
    const health = await healthCheck();

    if (!health.healthy) {
      process.stderr.write(`\n❌ YAPA failed to start:\n`);
      process.stderr.write(`   ${health.error}\n\n`);
      process.stderr.write(`To upgrade ChromaDB:\n`);
      process.stderr.write(`  • Docker: docker pull chromadb/chroma:latest && docker restart chromadb\n`);
      process.stderr.write(`  • pip: pip install --upgrade chromadb && chroma run --host 0.0.0.0 --port 8000\n`);
      process.stderr.write(`  • NixOS: Update to latest chromadb package\n\n`);
      process.stderr.write(`  • Or skip the server entirely: YAPA_STORAGE=local\n\n`);
      process.stderr.write(`ChromaDB URL: ${getConfig().CHROMA_URL}\n`);
      process.exit(1);
    }

    process.stderr.write(`✅ YAPA started with ChromaDB v${health.version} at ${getConfig().CHROMA_URL} (embeddings: ${getConfig().EMBEDDING_PROVIDER})\n`);
  }
  
  // Run decay in background, don't block startup — and keep checking hourly,
  // since a server can stay up for days (decay is wall-clock, so checking
  // often never over-decays; the 24h gate just bounds write volume).
  startupDecay();
  setInterval(() => { startupDecay(); }, 3600_000).unref();

  // Start background curation if enabled
  if (getConfig().CURATION_ENABLED) {
    startCuration().catch(e => process.stderr.write(`[yapa] Curation startup error: ${e}\n`));
  }

  // Start remote sync if enabled
  if (getConfig().SYNC_ENABLED) {
    startSync({ version: YAPA_VERSION }).catch(e => process.stderr.write(`[yapa] Sync startup error: ${e}\n`));
  }

  // Is a newer YAPA out? Daily, in the background (update-check.json, read by the status line).
  startUpdateChecks(YAPA_VERSION);

  // The duplicate janitor: one run a day across all sessions (a shared record
  // and lock). The first check waits, so short sessions and startup stay
  // light; a `claude -p` the hooks start never runs it.
  if (getConfig().JANITOR_ENABLED && process.env.YAPA_HOOK_CHILD !== '1') {
    const janitor = () => {
      runJanitorIfDue({
        version: YAPA_VERSION,
        onChange: () => { if (getConfig().SYNC_ENABLED) scheduleSyncSoon(); },
      }).catch(e => process.stderr.write(`[yapa] Janitor skipped: ${e}\n`));
    };
    setTimeout(() => { janitor(); setInterval(janitor, 3600_000).unref(); }, 10 * 60_000).unref();
  }

  // Findings sweep: daily, conservative (progress notes and superseded only).
  if (getConfig().FINDINGS_SWEEP_ENABLED && process.env.YAPA_HOOK_CHILD !== '1') {
    const sweep = () => {
      runFindingsSweepIfDue({
        version: YAPA_VERSION,
        onChange: () => { if (getConfig().SYNC_ENABLED) scheduleSyncSoon(); },
      }).catch(e => process.stderr.write(`[yapa] Findings sweep skipped: ${e}\n`));
    };
    setTimeout(() => { sweep(); setInterval(sweep, 3600_000).unref(); }, 14 * 60_000).unref();
  }

  // Automatic compaction: daily, one group at a time, only over the threshold.
  if (getConfig().COMPACTION_AUTO_ENABLED && process.env.YAPA_HOOK_CHILD !== '1') {
    const compact = () => {
      runCompactionIfDue({
        version: YAPA_VERSION,
        onChange: () => { if (getConfig().SYNC_ENABLED) scheduleSyncSoon(); },
      }).catch(e => process.stderr.write(`[yapa] Auto-compaction skipped: ${e}\n`));
    };
    setTimeout(() => { compact(); setInterval(compact, 3600_000).unref(); }, 16 * 60_000).unref();
  }

  // Stamp every legacy session summary soon after start, so dedupe, recall
  // and session start see them as summaries (session start's own check has a
  // short budget). Not in a hook's aux child.
  if (process.env.YAPA_HOOK_CHILD !== '1') {
    setTimeout(() => { normalizeAllSummaries().catch(e => process.stderr.write(`[yapa] Summary normalization skipped: ${e}\n`)); }, 5_000).unref();
  }

  // Session summaries still awaiting their harvest (the post-compact hook
  // ran out of time, failed, or they predate harvesting): a few an hour.
  if (getConfig().SUMMARY_HARVEST_ENABLED && process.env.YAPA_HOOK_CHILD !== '1') {
    const harvest = () => {
      runSummaryHarvestIfDue({
        version: YAPA_VERSION,
        onChange: () => { if (getConfig().SYNC_ENABLED) scheduleSyncSoon(); },
      }).catch(e => process.stderr.write(`[yapa] Summary harvest skipped: ${e}\n`));
    };
    setTimeout(() => { harvest(); setInterval(harvest, 3600_000).unref(); }, 12 * 60_000).unref();
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const SHUTDOWN_BUDGET_MS = 8000;
let shuttingDown = false;

/**
 * One MCP server process == one Claude Code session, so its exit is the
 * reliable session-end seam: roll this session's journal drafts into a memory
 * and push anything still waiting on the sync debounce, within a fixed budget.
 * (Claude Code's SessionEnd hook can't do this — it runs in another process
 * that doesn't know this server's journal session id.)
 */
async function shutdown(reason: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  const work = (async () => {
    try {
      const rolled = await consolidateSessionEverywhere();
      if (rolled.length) process.stderr.write(`[yapa] ${reason}: consolidated ${rolled.length} session journal(s)\n`);
    } catch (e) {
      process.stderr.write(`[yapa] journal consolidation at shutdown failed: ${e}\n`);
    }
    if (getConfig().SYNC_ENABLED) {
      await flushPendingSync(SHUTDOWN_BUDGET_MS / 2).catch(() => undefined);
      await stopSync().catch(() => undefined);
    }
  })();
  await Promise.race([work, new Promise(resolve => setTimeout(resolve, SHUTDOWN_BUDGET_MS).unref())]);
  removeSessionRecord();
  process.exit(0);
}

process.stdin.on('end', () => void shutdown('stdin closed'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

main().catch((e) => {
  process.stderr.write(`[yapa] Fatal: ${e}\n`);
  process.exit(1);
});
