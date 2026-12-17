import { afterEach, describe, expect, it, vi } from 'vitest';

const checkRemoteHealth = vi.hoisted(() => vi.fn());
vi.mock('./postgres.js', async importOriginal => ({
  ...(await importOriginal<any>()),
  checkRemoteHealth,
}));

import { createConfig, resetConfig, setConfig } from '../config.js';
import { PostgresBackend } from './postgres-backend.js';

afterEach(() => {
  checkRemoteHealth.mockReset();
  resetConfig();
});

describe('PostgresBackend.describe', () => {
  it('redacts a credential-bearing health error in the display output', async () => {
    setConfig(createConfig({
      YAPA_SYNC_DATABASE_URL: 'postgres://user:password@db.example.com:5432/yapa',
    }));
    checkRemoteHealth.mockResolvedValueOnce({
      ok: false,
      error: 'connect to host postgres user u password p at postgres://user:password@db.example.com:5432/yapa',
    });

    const text = (await new PostgresBackend().describe()).join('\n');

    expect(text).toContain('Connection: error - connect to host postgres user u password ***');
    expect(text).toContain('postgres://***@db.example.com:5432/yapa');
    expect(text).not.toContain('password p');
    expect(text).not.toContain('user:password');
  });
});
