import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfig, resetConfig, setConfig } from '../config.js';
import { addDocument, deleteDocument, getDocumentsByFilter, resetStore, setStore } from '../store/index.js';
import { DEFAULT_PROJECT_SPEC } from './baseline.js';
import { hashProjectSpecContent } from './format.js';
import {
  getActiveProjectSpec,
  getProjectSpecHead,
  getProjectSpecRevision,
  installBaselineProjectSpec,
  listProjectSpecRevisions,
  PROJECT_SPEC_HEAD_TYPE,
  PROJECT_SPEC_REVISION_TYPE,
  ProjectSpecConflictError,
  ProjectSpecError,
  publishProjectSpecRevision,
  projectSpecHeadDocumentId,
  recordHumanSpecApproval,
  type NewProjectSpecRevision,
} from './store.js';
import { createLocalStore } from '../store/index.js';

let root: string;
let storeDir: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'yapa-spec-store-'));
  storeDir = join(root, 'store');
  setConfig(createConfig({
    YAPA_USERNAME: 'tester',
    YAPA_SYNC_ENABLED: 'false',
    YAPA_LOCAL_STORE_PATH: storeDir,
    YAPA_LOCAL_COORD_DIR: join(root, 'coord'),
  }));
  setStore(createLocalStore(storeDir));
});

afterAll(() => {
  resetStore();
  resetConfig();
  rmSync(root, { recursive: true, force: true });
});

const withExtraClause = (id: string, text: string) =>
  `${DEFAULT_PROJECT_SPEC.content}\n### ${id} — Project addition {authority=human-only}\n${text}\n`;

/** Publish through the human lane with a real approval record bound to this content. */
async function publishHuman(
  input: Omit<NewProjectSpecRevision, 'origin' | 'evidence' | 'approvalId'> & { evidence?: string },
  approvedBy = 'tester',
  channel = 'store-test-human',
) {
  const evidence = input.evidence ?? 'owner approved in store test';
  const approval = await recordHumanSpecApproval({
    project: input.project,
    content: input.content,
    parentRevisionId: input.parentRevisionId,
    requestId: input.requestId,
    evidence,
    approvedBy,
    channel,
  });
  return publishProjectSpecRevision({
    ...input,
    origin: 'human-approved',
    evidence,
    approvalId: approval.id,
  });
}

describe('project spec revision store', () => {
  it('installs a verbatim baseline copy as revision 1 with provenance and an active pointer', async () => {
    const project = 'private-spec-install';
    const installed = await installBaselineProjectSpec(project);
    expect(installed.installed).toBe(true);
    expect(installed.revision).toMatchObject({
      project,
      sequence: 1,
      content: DEFAULT_PROJECT_SPEC.content,
      contentHash: hashProjectSpecContent(DEFAULT_PROJECT_SPEC.content),
      origin: 'baseline',
      baseline: {
        id: DEFAULT_PROJECT_SPEC.id,
        version: DEFAULT_PROJECT_SPEC.version,
        hash: DEFAULT_PROJECT_SPEC.hash,
      },
    });
    expect(installed.revision.parentRevisionId).toBeUndefined();
    expect(installed.revision.clauses.map(c => c.id)).toContain('SCOPE-2');
    expect(installed.head).toMatchObject({
      project,
      activeRevisionId: installed.revision.id,
      activeRevisionSequence: 1,
      activeRevisionHash: installed.revision.contentHash,
    });
    expect(await getActiveProjectSpec(project)).toEqual(installed.revision);
    expect(await getProjectSpecHead(project)).toEqual(installed.head);
  });

  it('takes no action when a project already has a spec, including after customization', async () => {
    const project = 'private-spec-existing';
    const first = await installBaselineProjectSpec(project);
    const again = await installBaselineProjectSpec(project);
    expect(again.installed).toBe(false);
    expect(again.revision.id).toBe(first.revision.id);
    expect((await getDocumentsByFilter(project, { type: PROJECT_SPEC_REVISION_TYPE })).length).toBe(1);
    expect((await getDocumentsByFilter(project, { type: PROJECT_SPEC_HEAD_TYPE })).length).toBe(1);

    const custom = await publishHuman({
      project,
      parentRevisionId: first.revision.id,
      content: withExtraClause('TEST-PROJECT-1', 'This project is a podcast about local-first tools.'),
      authorityBasis: 'owner approved decision mem-1',
      createdBy: 'tester',
    });
    const later = await installBaselineProjectSpec(project);
    expect(later.installed).toBe(false);
    expect(later.revision.id).toBe(custom.id);
    expect((await getProjectSpecHead(project))?.activeRevisionId).toBe(custom.id);
    expect((await getDocumentsByFilter(project, { type: PROJECT_SPEC_REVISION_TYPE })).length).toBe(2);
  });

  it('publishes immutable revisions, advances the pointer, and leaves older revisions untouched', async () => {
    const project = 'private-spec-publish';
    const first = await installBaselineProjectSpec(project);
    const content = withExtraClause('TEST-PROJECT-1', 'This project records local weather.');
    const second = await publishHuman({
      project,
      parentRevisionId: first.revision.id,
      content,
      authorityBasis: 'owner conversation',
      createdBy: 'tester',
    });
    expect(second).toMatchObject({
      project, sequence: 2, parentRevisionId: first.revision.id, content,
      contentHash: hashProjectSpecContent(content), origin: 'human-approved',
      authorityBasis: 'owner conversation', createdBy: 'tester',
    });
    expect(second.clauses.some(c => c.id === 'TEST-PROJECT-1')).toBe(true);
    expect((await getProjectSpecHead(project))).toMatchObject({
      activeRevisionId: second.id,
      activeRevisionSequence: 2,
      activeRevisionHash: second.contentHash,
    });
    const old = await getProjectSpecRevision(project, first.revision.id);
    expect(old).toEqual(first.revision);
    expect((await listProjectSpecRevisions(project)).map(r => [r.sequence, r.id])).toEqual([[1, first.revision.id], [2, second.id]]);
    expect((await getActiveProjectSpec(project))?.id).toBe(second.id);
  });

  it('refuses to fork from a stale parent and never moves the active pointer on that error', async () => {
    const project = 'private-spec-stale';
    const first = await installBaselineProjectSpec(project);
    const firstContent = withExtraClause('TEST-PROJECT-1', 'First revision.');
    const secondContent = withExtraClause('TEST-PROJECT-2', 'Competing revision.');
    const firstApproval = await recordHumanSpecApproval({
      project, content: firstContent, parentRevisionId: first.revision.id,
      evidence: 'owner approval 1', approvedBy: 'tester', channel: 'store-test-human',
    });
    const secondApproval = await recordHumanSpecApproval({
      project, content: secondContent, parentRevisionId: first.revision.id,
      evidence: 'owner approval 2', approvedBy: 'tester', channel: 'store-test-human',
    });
    const second = await publishProjectSpecRevision({
      project,
      parentRevisionId: first.revision.id,
      content: firstContent,
      origin: 'human-approved',
      authorityBasis: 'owner approval 1',
      evidence: 'owner approval 1',
      approvalId: firstApproval.id,
    });
    await expect(publishProjectSpecRevision({
      project,
      parentRevisionId: first.revision.id,
      content: secondContent,
      origin: 'human-approved',
      authorityBasis: 'owner approval 2',
      evidence: 'owner approval 2',
      approvalId: secondApproval.id,
    })).rejects.toBeInstanceOf(ProjectSpecConflictError);
    expect((await getProjectSpecHead(project))?.activeRevisionId).toBe(second.id);
    expect((await listProjectSpecRevisions(project)).length).toBe(2);
  });

  it('serializes concurrent revisions from the same parent so only one can win', async () => {
    const project = 'private-spec-concurrent';
    const first = await installBaselineProjectSpec(project);
    const raceA = withExtraClause('TEST-RACE-1', 'First candidate.');
    const raceB = withExtraClause('TEST-RACE-2', 'Second candidate.');
    const approvalA = await recordHumanSpecApproval({
      project, content: raceA, parentRevisionId: first.revision.id,
      evidence: 'owner approval A', approvedBy: 'tester', channel: 'store-test-human',
    });
    const approvalB = await recordHumanSpecApproval({
      project, content: raceB, parentRevisionId: first.revision.id,
      evidence: 'owner approval B', approvedBy: 'tester', channel: 'store-test-human',
    });
    const results = await Promise.allSettled([
      publishProjectSpecRevision({
        project,
        parentRevisionId: first.revision.id,
        content: raceA,
        origin: 'human-approved',
        authorityBasis: 'owner approval A',
        evidence: 'owner approval A',
        approvalId: approvalA.id,
      }),
      publishProjectSpecRevision({
        project,
        parentRevisionId: first.revision.id,
        content: raceB,
        origin: 'human-approved',
        authorityBasis: 'owner approval B',
        evidence: 'owner approval B',
        approvalId: approvalB.id,
      }),
    ]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(r => r.status === 'rejected')).toHaveLength(1);
    expect((results.find(r => r.status === 'rejected') as PromiseRejectedResult).reason).toBeInstanceOf(ProjectSpecConflictError);
    const revisions = await listProjectSpecRevisions(project);
    expect(revisions).toHaveLength(2);
    expect((await getProjectSpecHead(project))?.activeRevisionSequence).toBe(2);
  });

  it('requires a baseline copy before publishing and validates content/authority', async () => {
    const project = 'private-spec-missing';
    await expect(publishProjectSpecRevision({
      project,
      parentRevisionId: 'missing',
      content: withExtraClause('TEST-PROJECT-1', 'No baseline.'),
      origin: 'human-approved',
      authorityBasis: 'owner approval',
      evidence: 'owner approval',
      approvalId: 'missing-approval',
    })).rejects.toBeInstanceOf(ProjectSpecError);

    const noClauses = 'A spec without any clause headings.';
    await expect(publishProjectSpecRevision({
      project: `${project}-x`,
      parentRevisionId: 'missing',
      content: noClauses,
      origin: 'human-approved',
      authorityBasis: 'owner approval',
      evidence: 'owner approval',
      approvalId: 'missing-approval',
    })).rejects.toMatchObject({ code: 'project_spec_no_clauses' });
  });

  it('returns null before first install', async () => {
    expect(await getActiveProjectSpec('private-spec-never-installed')).toBeNull();
    expect(await getProjectSpecHead('private-spec-never-installed')).toBeNull();
  });

  it('repairs a baseline copy that was written without its head, creating exactly one head', async () => {
    const project = 'private-spec-partial-head';
    const first = await installBaselineProjectSpec(project);
    await deleteDocument(project, projectSpecHeadDocumentId(project));
    await expect(getProjectSpecHead(project)).resolves.toBeNull();

    const repaired = await installBaselineProjectSpec(project);
    expect(repaired.installed).toBe(true);
    expect(repaired.revision.id).toBe(first.revision.id);
    expect((await getDocumentsByFilter(project, { type: PROJECT_SPEC_HEAD_TYPE })).length).toBe(1);
    expect((await getDocumentsByFilter(project, { type: PROJECT_SPEC_REVISION_TYPE })).length).toBe(1);
    expect((await getProjectSpecHead(project))?.activeRevisionId).toBe(first.revision.id);
  });

  it('refuses a foreign document occupying the head id instead of overwriting it', async () => {
    const project = 'private-spec-foreign-head';
    await addDocument(project, projectSpecHeadDocumentId(project), 'not a spec head', { type: 'memory' });
    await expect(installBaselineProjectSpec(project)).rejects.toMatchObject({ code: 'project_spec_invalid_head' });
    await expect(getProjectSpecHead(project)).rejects.toMatchObject({ code: 'project_spec_invalid_head' });
    expect((await getDocumentsByFilter(project, { type: PROJECT_SPEC_HEAD_TYPE })).length).toBe(0);
  });

  it('reports corrupt or partial spec documents as typed format errors', async () => {
    const project = 'private-spec-corrupt';
    const headId = projectSpecHeadDocumentId(project);
    await addDocument(project, headId, 'partial head', { type: PROJECT_SPEC_HEAD_TYPE, project });
    await expect(getProjectSpecHead(project)).rejects.toMatchObject({ code: 'project_spec_invalid_head' });

    const content = DEFAULT_PROJECT_SPEC.content;
    await addDocument(project, 'bad-revision', content, {
      type: PROJECT_SPEC_REVISION_TYPE,
      project,
      sequence: 1,
      content_hash: hashProjectSpecContent(content),
      clauses: [],
      origin: 'human-approved',
      authority_basis: 'test',
    });
    await expect(getProjectSpecRevision(project, 'bad-revision')).rejects.toMatchObject({ code: 'project_spec_invalid_revision' });

    await addDocument(project, 'bad-hash', content, {
      type: PROJECT_SPEC_REVISION_TYPE,
      project,
      sequence: 1,
      content_hash: hashProjectSpecContent('different content'),
      clauses: [],
      origin: 'human-approved',
      authority_basis: 'test',
    });
    await expect(getProjectSpecRevision(project, 'bad-hash')).rejects.toMatchObject({ code: 'project_spec_invalid_revision' });
  });
});
