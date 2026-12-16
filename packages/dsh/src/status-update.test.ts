import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '@yapa/core';
import { resolveConfig } from './config.js';
import { __testing, registerStatusRoute } from './status.js';
import { VERSION } from './version.js';

const ENV_KEYS = [
  'YAPA_SYNC_HEALTH_FILE',
  'YAPA_UPDATE_CHECK',
  'YAPA_UPDATE_SOURCE',
  'YAPA_SYNC_ENABLED',
  'YAPA_USERNAME',
  'YAPA_SCOPE_FILE',
] as const;

let server: Server;
let sourceUrl: string;
let hits = 0;
let dir: string;
let previousEnv: Record<string, string | undefined>;

beforeAll(async () => {
  server = createServer((_request, response) => {
    hits++;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ version: '999.0.0' }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  sourceUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/plugin.json`;
});

afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
});

beforeEach(() => {
  hits = 0;
  dir = mkdtempSync(join(tmpdir(), 'yapa-dsh-status-update-'));
  previousEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  process.env.YAPA_SYNC_HEALTH_FILE = join(dir, 'sync-health.json');
  process.env.YAPA_UPDATE_CHECK = 'true';
  process.env.YAPA_UPDATE_SOURCE = sourceUrl;
  process.env.YAPA_SYNC_ENABLED = 'false';
  process.env.YAPA_USERNAME = 'tester';
  process.env.YAPA_SCOPE_FILE = join(dir, 'scope.json');
  setConfig(createConfig({
    YAPA_SYNC_HEALTH_FILE: join(dir, 'sync-health.json'),
    YAPA_UPDATE_CHECK: 'true',
    YAPA_UPDATE_SOURCE: sourceUrl,
    YAPA_SYNC_ENABLED: 'false',
    YAPA_USERNAME: 'tester',
    YAPA_SCOPE_FILE: join(dir, 'scope.json'),
  }));
});

afterEach(() => {
  __testing.reset();
  resetConfig();
  for (const key of ENV_KEYS) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
  rmSync(dir, { recursive: true, force: true });
});

function makeRoute(): any {
  const routes: any[] = [];
  const ctx = {
    sessions: { get: () => undefined },
    inject: (_deps: string[], callback: (child: any) => void) => {
      callback({
        connection: {
          fetch: {
            register: (route: any) => {
              routes.push(route);
              return () => {};
            },
          },
        },
      });
    },
  };
  registerStatusRoute(ctx as any, () => resolveConfig({}));
  return routes[0];
}

const updateStatePath = () => join(dir, 'update-check.json');

describe('Session panel release check', () => {
  it('refreshes a stale update-check and returns the newer release beside the version', async () => {
    writeFileSync(updateStatePath(), JSON.stringify({ current: VERSION, checked_at: 1 }));
    const route = makeRoute();

    const first = await (await route.fetch(new Request('http://localhost/api/yapa.status'))).json() as any;
    expect(hits).toBe(1);
    expect(first.version).toBe(VERSION);
    expect(first.latest).toBe('999.0.0');
    expect(JSON.parse(readFileSync(updateStatePath(), 'utf8')).latest).toBe('999.0.0');

    // Polling again within the refresh window does not re-check the network.
    const second = await (await route.fetch(new Request('http://localhost/api/yapa.status'))).json() as any;
    expect(second.latest).toBe('999.0.0');
    expect(hits).toBe(1);
  });

  it('trusts a fresh update-check record without a network request', async () => {
    writeFileSync(updateStatePath(), JSON.stringify({ current: VERSION, checked_at: Date.now() }));
    const route = makeRoute();

    const body = await (await route.fetch(new Request('http://localhost/api/yapa.status'))).json() as any;
    expect(hits).toBe(0);
    expect(body.latest).toBeUndefined();
  });

  it('does not call the network when update checks are disabled, while a known release still shows', async () => {
    process.env.YAPA_UPDATE_CHECK = 'false';
    setConfig(createConfig({
      YAPA_SYNC_HEALTH_FILE: join(dir, 'sync-health.json'),
      YAPA_UPDATE_CHECK: 'false',
      YAPA_UPDATE_SOURCE: sourceUrl,
      YAPA_SYNC_ENABLED: 'false',
      YAPA_USERNAME: 'tester',
      YAPA_SCOPE_FILE: join(dir, 'scope.json'),
    }));
    writeFileSync(updateStatePath(), JSON.stringify({ current: VERSION, latest: '999.0.0', checked_at: 1 }));
    const route = makeRoute();

    const body = await (await route.fetch(new Request('http://localhost/api/yapa.status'))).json() as any;
    expect(hits).toBe(0);
    expect(body.latest).toBe('999.0.0');
  });

  it('can clear the panel refresh throttle state between tests', async () => {
    writeFileSync(updateStatePath(), JSON.stringify({ current: VERSION, checked_at: 1 }));
    const route = makeRoute();
    await route.fetch(new Request('http://localhost/api/yapa.status'));
    expect(hits).toBe(1);

    writeFileSync(updateStatePath(), JSON.stringify({ current: VERSION, checked_at: 1 }));
    __testing.reset();
    await route.fetch(new Request('http://localhost/api/yapa.status'));
    expect(hits).toBe(2);
  });
});
