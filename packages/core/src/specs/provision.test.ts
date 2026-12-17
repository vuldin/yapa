import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { createLocalStore, getDocumentsByFilter, resetStore, setStore } from '../store/index.js';
import { ensureProjectSpec, isProjectScopedCollection } from './provision.js';
import { getActiveProjectSpec, getProjectSpecHead, PROJECT_SPEC_REVISION_TYPE } from './store.js';

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-spec-provision-'));
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_SYNC_ENABLED: 'false',
    YAPA_LOCAL_STORE_PATH: join(root, 'store'),
    YAPA_LOCAL_COORD_DIR: join(root, 'coord'),
  }));
  setStore(createLocalStore(join(root, 'store')));
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

describe('automatic project spec provisioning', () => {
  it('treats named project collections as projects and global/internal scopes as not', () => {
    expect(isProjectScopedCollection('project-yapa')).toBe(true);
    expect(isProjectScopedCollection('private-podcast')).toBe(true);
    expect(isProjectScopedCollection('customer-acme')).toBe(true);
    expect(isProjectScopedCollection('global')).toBe(false);
    expect(isProjectScopedCollection('')).toBe(false);
    expect(isProjectScopedCollection('__counters')).toBe(false);
  });

  it('installs the baseline on first introduction and is idempotent', async () => {
    const project = 'project-provision';
    const first = await ensureProjectSpec(project);
    expect(first?.sequence).toBe(1);
    const second = await ensureProjectSpec(project);
    expect(second?.id).toBe(first?.id);
    expect((await getDocumentsByFilter(project, { type: PROJECT_SPEC_REVISION_TYPE })).length).toBe(1);
  });

  it('does not create a spec for global or internal scopes', async () => {
    expect(await ensureProjectSpec('global')).toBeNull();
    expect(await ensureProjectSpec('__internal')).toBeNull();
    expect(await getActiveProjectSpec('global')).toBeNull();
    expect(await getProjectSpecHead('global')).toBeNull();
  });

  it('serializes concurrent first introductions to one head and one baseline revision', async () => {
    const project = 'project-provision-race';
    const results = await Promise.all(Array.from({ length: 4 }, () => ensureProjectSpec(project)));
    expect(new Set(results.map(r => r?.id)).size).toBe(1);
    expect((await getDocumentsByFilter(project, { type: PROJECT_SPEC_REVISION_TYPE })).length).toBe(1);
    expect((await getProjectSpecHead(project))?.activeRevisionSequence).toBe(1);
  });
});
