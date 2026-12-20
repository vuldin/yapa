import { createHash } from 'node:crypto';
import { getConfig } from '../config.js';
import { withDocLock } from '../doc-lock.js';
import {
  addDocument,
  getDocumentsByFilter,
  getDocumentsByIds,
  updateDocument,
  type DocumentResult,
} from '../store/index.js';
import { DEFAULT_PROJECT_SPEC } from './baseline.js';
import {
  hashProjectSpecContent,
  parseSpecClauses,
  type SpecClause,
} from './format.js';
import {
  AGENT_SPEC_REVISION_ORIGINS,
  assertAgentSpecRevisionAllowed,
  baselineUpgradeOffer,
  checkProjectRevisionContent,
  checkSpecOverrides,
  projectRevisionIssueMessage,
  specOverrideIssueMessage,
  SpecChangeAuthorizationError,
  type BaselineUpgradeOffer,
} from './change-policy.js';

export const PROJECT_SPEC_HEAD_TYPE = 'project_spec';
export const PROJECT_SPEC_REVISION_TYPE = 'project_spec_revision';
export const PROJECT_SPEC_APPROVAL_TYPE = 'project_spec_approval';

/** How a spec revision came to exist. Admission authority is enforced separately. */
export const SPEC_REVISION_ORIGINS = [
  'baseline',
  'human-approved',
  'agent-routine',
  'agent-delegated',
  'generated',
  'editorial',
] as const;
export type SpecRevisionOrigin = (typeof SPEC_REVISION_ORIGINS)[number];

export interface ProjectSpecBaselineOrigin {
  id: string;
  version: number;
  hash: string;
}

/** A complete, immutable project-spec revision. Its content is the spec itself. */
export interface ProjectSpecRevision {
  id: string;
  /** Project/collection this spec belongs to. */
  project: string;
  /** 1 for the initial copy; +1 for every successor on the active lineage. */
  sequence: number;
  parentRevisionId?: string;
  content: string;
  contentHash: string;
  clauses: SpecClause[];
  origin: SpecRevisionOrigin;
  /** What authorized this revision (baseline copy, human approval ref, delegation id, generator). */
  authorityBasis: string;
  /** Present on a project's initial copy: the baseline it was copied from. */
  baseline?: ProjectSpecBaselineOrigin;
  /** Why this revision was authorized, and the evidence recorded for that authorization. */
  evidence?: string;
  /** Human approval record used for a human-approved revision. */
  approvalId?: string;
  /** Agent-delegated clause(s) changed by an agent-delegated revision. */
  delegationClauses?: string[];
  /** Spec-change request this revision resolves (the revision supersedes that request). */
  requestId?: string;
  createdAt: number;
  createdBy?: string;
}

/** A human approval record. Written only by the human approval surface, never by a task status or memory. */
export interface ProjectSpecApproval {
  id: string;
  project: string;
  requestId?: string;
  parentRevisionId: string;
  contentHash: string;
  evidence: string;
  approvedBy: string;
  channel: string;
  createdAt: number;
}

export interface NewProjectSpecApproval {
  project: string;
  /** Exact content being approved; publication must match this hash. */
  content: string;
  parentRevisionId: string;
  requestId?: string;
  evidence: string;
  approvedBy: string;
  channel: string;
}

/** The durable pointer to a project's single active spec revision. */
export interface ProjectSpecHead {
  project: string;
  activeRevisionId: string;
  activeRevisionSequence: number;
  activeRevisionHash: string;
  /** When this project first received its spec copy; used to identify pre-spec pending tasks for display. */
  createdAt: number;
  updatedAt: number;
}

export interface InstallBaselineProjectSpecResult {
  /** True only when this call created revision 1; false when the project already had a spec. */
  installed: boolean;
  head: ProjectSpecHead;
  revision: ProjectSpecRevision;
}

export interface NewProjectSpecRevision {
  project: string;
  content: string;
  /** Must equal the current active revision: publishing cannot fork or overwrite a spec. */
  parentRevisionId: string;
  origin: SpecRevisionOrigin;
  authorityBasis: string;
  /** The authorization evidence recorded for a new revision. */
  evidence?: string;
  /** Human approval record, for a human-approved revision. */
  approvalId?: string;
  /** Spec-change request resolved by this revision. */
  requestId?: string;
  createdBy?: string;
}

export class ProjectSpecError extends Error {
  readonly code: string;
  constructor(message: string, code = 'project_spec_error') {
    super(message);
    this.name = 'ProjectSpecError';
    this.code = code;
  }
}

export class ProjectSpecConflictError extends ProjectSpecError {
  constructor(message: string) {
    super(message, 'project_spec_conflict');
    this.name = 'ProjectSpecConflictError';
  }
}

export class ProjectSpecAuthorizationError extends ProjectSpecError {
  constructor(
    message: string,
    readonly reason?: string,
    readonly clauseIds: string[] = [],
  ) {
    super(message, 'project_spec_authorization');
    this.name = 'ProjectSpecAuthorizationError';
  }
}

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32);
}

/** The deterministic document id of a project's active-spec pointer. */
export function projectSpecHeadDocumentId(project: string): string {
  return `spec-head-${shortHash(project)}`;
}

/** A revision id determined by its project, parent and content (never overwritten by coincidence). */
export function projectSpecRevisionDocumentId(project: string, parentRevisionId: string | undefined, contentHash: string): string {
  return `spec-rev-${shortHash(`${project}\u0000${parentRevisionId ?? ''}\u0000${contentHash}`)}`;
}

function revisionFromDocument(doc: DocumentResult, project: string): ProjectSpecRevision {
  const m = doc.metadata;
  const invalid = (why: string): never => {
    throw new ProjectSpecError(`project spec revision ${doc.id} is invalid: ${why}`, 'project_spec_invalid_revision');
  };
  const contentHash = typeof m.content_hash === 'string' ? m.content_hash : '';
  if (!contentHash || contentHash !== hashProjectSpecContent(doc.content)) invalid('content does not match content_hash');
  const sequence = Number(m.sequence);
  if (!Number.isInteger(sequence) || sequence < 1) invalid('sequence is not a positive integer');
  if (typeof m.origin === 'string' && !(SPEC_REVISION_ORIGINS as readonly string[]).includes(m.origin)) {
    invalid(`unknown origin ${m.origin}`);
  }
  if (typeof m.origin !== 'string') invalid('origin is missing');
  if (typeof m.authority_basis !== 'string' || !m.authority_basis.trim()) invalid('authority_basis is missing');
  if (!Array.isArray(m.clauses)) invalid('clauses are missing');
  if (m.parent_revision_id !== undefined && typeof m.parent_revision_id !== 'string') invalid('parent_revision_id is not a string');
  const hasBaseline = m.baseline_id !== undefined || m.baseline_version !== undefined || m.baseline_hash !== undefined;
  if (hasBaseline) {
    if (typeof m.baseline_id !== 'string' || typeof m.baseline_hash !== 'string'
      || !Number.isInteger(Number(m.baseline_version)) || Number(m.baseline_version) < 1) {
      invalid('baseline provenance is incomplete');
    }
  }
  const baseline = hasBaseline
    ? { id: String(m.baseline_id), version: Number(m.baseline_version), hash: String(m.baseline_hash) }
    : undefined;
  for (const key of ['evidence', 'approval_id', 'request_id'] as const) {
    if (m[key] !== undefined && typeof m[key] !== 'string') invalid(`${key} is not a string`);
  }
  if (m.delegation_clauses !== undefined && (!Array.isArray(m.delegation_clauses)
    || !m.delegation_clauses.every((id: unknown) => typeof id === 'string' && id.trim()))) {
    invalid('delegation_clauses is not a list of clause ids');
  }
  return {
    id: doc.id,
    project: typeof m.project === 'string' && m.project ? m.project : project,
    sequence,
    ...(m.parent_revision_id ? { parentRevisionId: String(m.parent_revision_id) } : {}),
    content: doc.content,
    contentHash,
    clauses: m.clauses as SpecClause[],
    origin: m.origin as SpecRevisionOrigin,
    authorityBasis: m.authority_basis,
    ...(baseline ? { baseline } : {}),
    ...(m.evidence ? { evidence: String(m.evidence) } : {}),
    ...(m.approval_id ? { approvalId: String(m.approval_id) } : {}),
    ...(m.delegation_clauses?.length ? { delegationClauses: m.delegation_clauses as string[] } : {}),
    ...(m.request_id ? { requestId: String(m.request_id) } : {}),
    createdAt: Number(m.created_at ?? 0),
    ...(m.created_by ? { createdBy: String(m.created_by) } : {}),
  };
}

function approvalFromDocument(doc: DocumentResult, project: string): ProjectSpecApproval {
  const m = doc.metadata;
  const invalid = (why: string): never => {
    throw new ProjectSpecError(`project spec approval ${doc.id} is invalid: ${why}`, 'project_spec_invalid_approval');
  };
  if (m.type !== PROJECT_SPEC_APPROVAL_TYPE) invalid('document type is not project_spec_approval');
  if (typeof m.project !== 'string' || m.project !== project) invalid('project is missing or does not match');
  if (typeof m.parent_revision_id !== 'string' || !m.parent_revision_id.trim()) invalid('parent_revision_id is missing');
  if (typeof m.content_hash !== 'string' || !/^[a-f0-9]{64}$/.test(m.content_hash)) invalid('content_hash is missing or malformed');
  if (typeof m.evidence !== 'string' || !m.evidence.trim()) invalid('evidence is missing');
  if (typeof m.approved_by !== 'string' || !m.approved_by.trim()) invalid('approved_by is missing');
  if (typeof m.channel !== 'string' || !m.channel.trim()) invalid('channel is missing');
  if (m.request_id !== undefined && (typeof m.request_id !== 'string' || !m.request_id.trim())) invalid('request_id is malformed');
  return {
    id: doc.id,
    project,
    ...(m.request_id ? { requestId: String(m.request_id) } : {}),
    parentRevisionId: String(m.parent_revision_id),
    contentHash: String(m.content_hash),
    evidence: String(m.evidence),
    approvedBy: String(m.approved_by),
    channel: String(m.channel),
    createdAt: Number(m.created_at ?? 0),
  };
}

function headFromDocument(doc: DocumentResult): ProjectSpecHead {
  const m = doc.metadata;
  const invalid = (why: string): never => {
    throw new ProjectSpecError(`project spec head ${doc.id} is invalid: ${why}`, 'project_spec_invalid_head');
  };
  if (typeof m.project !== 'string' || !m.project.trim()) invalid('project is missing');
  if (typeof m.active_revision_id !== 'string' || !m.active_revision_id) invalid('active_revision_id is missing');
  const sequence = Number(m.active_revision_sequence);
  if (!Number.isInteger(sequence) || sequence < 1) invalid('active_revision_sequence is not a positive integer');
  if (typeof m.active_revision_hash !== 'string' || !/^[a-f0-9]{64}$/.test(m.active_revision_hash)) {
    invalid('active_revision_hash is missing or malformed');
  }
  return {
    project: m.project,
    activeRevisionId: String(m.active_revision_id),
    activeRevisionSequence: sequence,
    activeRevisionHash: m.active_revision_hash,
    createdAt: Number(m.created_at ?? 0),
    updatedAt: Number(m.updated_at ?? 0),
  };
}

async function readHeadDocument(project: string): Promise<DocumentResult | undefined> {
  const [doc] = await getDocumentsByIds(project, [projectSpecHeadDocumentId(project)]);
  if (!doc) return undefined;
  if (doc.metadata.type !== PROJECT_SPEC_HEAD_TYPE) {
    throw new ProjectSpecError(
      `document ${doc.id} occupies the project spec head id but has type ${String(doc.metadata.type)}`,
      'project_spec_invalid_head',
    );
  }
  return doc;
}

/** The current active-spec pointer for a project, or null if it has no spec. */
export async function getProjectSpecHead(project: string): Promise<ProjectSpecHead | null> {
  const doc = await readHeadDocument(project);
  return doc ? headFromDocument(doc) : null;
}

/** One immutable revision by document id, or null when it does not exist. */
export async function getProjectSpecRevision(project: string, revisionId: string): Promise<ProjectSpecRevision | null> {
  const [doc] = await getDocumentsByIds(project, [revisionId]);
  if (!doc || doc.metadata.type !== PROJECT_SPEC_REVISION_TYPE) return null;
  return revisionFromDocument(doc, project);
}

/** The project's active spec revision, or null before its first copy exists. */
export async function getActiveProjectSpec(project: string): Promise<ProjectSpecRevision | null> {
  const head = await getProjectSpecHead(project);
  if (!head) return null;
  const revision = await getProjectSpecRevision(project, head.activeRevisionId);
  if (!revision) {
    throw new ProjectSpecError(
      `project ${project} points at active spec revision ${head.activeRevisionId}, but that revision is missing`,
      'project_spec_missing_revision',
    );
  }
  return revision;
}

/** Deterministic id for a human approval record. */
function projectSpecApprovalDocumentId(
  project: string, parentRevisionId: string, contentHash: string, requestId: string | undefined,
  approvedBy: string, channel: string, evidence: string,
): string {
  return `spec-approval-${shortHash([project, parentRevisionId, contentHash, requestId ?? '', approvedBy, channel, evidence].join('\u0000'))}`;
}

/** One human approval record by its id, or null. */
export async function getProjectSpecApproval(project: string, approvalId: string): Promise<ProjectSpecApproval | null> {
  const [doc] = await getDocumentsByIds(project, [approvalId]);
  if (!doc) return null;
  return approvalFromDocument(doc, project);
}

/**
 * Record a person's approval of an exact future spec revision. This function
 * is the human-only approval surface primitive: it is called by an
 * authenticated human surface, never by agent task tools. A task status,
 * memory, or free-text note is not an approval and cannot substitute for this
 * immutable record.
 *
 * The record binds the approval to the project, current parent revision,
 * exact content hash and (when present) the spec-change request. Publication
 * consumes it only for that content. The caller must pass the human channel
 * identity; the application decides which surfaces may call it.
 */
export async function recordHumanSpecApproval(input: NewProjectSpecApproval): Promise<ProjectSpecApproval> {
  if (!input.project.trim()) throw new ProjectSpecError('a spec approval needs a project/collection name');
  if (!input.content.trim()) throw new ProjectSpecError('a spec approval needs the exact content being approved');
  if (!input.parentRevisionId.trim()) throw new ProjectSpecError('a spec approval needs a parent revision');
  if (!input.evidence.trim()) throw new ProjectSpecError('a human spec approval needs evidence');
  if (!input.approvedBy.trim()) throw new ProjectSpecError('a human spec approval needs the approver');
  if (!input.channel.trim()) throw new ProjectSpecError('a human spec approval needs its channel');
  const contentHash = hashProjectSpecContent(input.content);
  const requestId = input.requestId?.trim() || undefined;
  const approvalId = projectSpecApprovalDocumentId(
    input.project, input.parentRevisionId, contentHash, requestId, input.approvedBy, input.channel, input.evidence,
  );
  return withDocLock(input.project, projectSpecHeadDocumentId(input.project), async () => {
    const headDoc = await readHeadDocument(input.project);
    if (!headDoc) throw new ProjectSpecError('project has no project spec yet; install the baseline copy first', 'project_spec_not_initialized');
    const head = headFromDocument(headDoc);
    if (head.activeRevisionId !== input.parentRevisionId) {
      throw new ProjectSpecConflictError(
        `active spec revision is ${head.activeRevisionId}, not ${input.parentRevisionId}; re-read the spec before approving`,
      );
    }
    clausesFor(input.content);
    const parent = await getProjectSpecRevision(input.project, input.parentRevisionId);
    if (!parent) {
      throw new ProjectSpecError(
        `project ${input.project} points at active spec revision ${input.parentRevisionId}, but that revision is missing`,
        'project_spec_missing_revision',
      );
    }
    if (parent.contentHash === contentHash) {
      throw new ProjectSpecError('a human approval must be for a revision that changes the spec', 'project_spec_no_change');
    }
    const [existing] = await getDocumentsByIds(input.project, [approvalId]);
    if (existing) {
      if (existing.metadata.type !== PROJECT_SPEC_APPROVAL_TYPE) {
        throw new ProjectSpecError(`document ${approvalId} occupies the spec approval id with another type`, 'project_spec_invalid_approval');
      }
      const prior = approvalFromDocument(existing, input.project);
      if (
        prior.parentRevisionId !== input.parentRevisionId
        || prior.contentHash !== contentHash
        || (prior.requestId ?? undefined) !== requestId
        || prior.evidence !== input.evidence
        || prior.approvedBy !== input.approvedBy
        || prior.channel !== input.channel
      ) {
        throw new ProjectSpecError(
          `spec approval ${approvalId} already exists with different authorization fields`,
          'project_spec_approval_conflict',
        );
      }
      return prior;
    }
    const now = Math.floor(Date.now() / 1000);
    await addDocument(input.project, approvalId, input.evidence, {
      type: PROJECT_SPEC_APPROVAL_TYPE,
      schema_version: 1,
      project: input.project,
      username: getConfig().USERNAME,
      parent_revision_id: input.parentRevisionId,
      content_hash: contentHash,
      ...(requestId ? { request_id: requestId } : {}),
      evidence: input.evidence,
      approved_by: input.approvedBy,
      channel: input.channel,
      created_at: now,
      updated_at: now,
      is_synced: false,
    });
    const [made] = await getDocumentsByIds(input.project, [approvalId]);
    if (!made) throw new ProjectSpecError(`failed to read back spec approval ${approvalId}`, 'project_spec_invalid_approval');
    return approvalFromDocument(made, input.project);
  });
}

/** Every immutable revision for the project, oldest first. */
export async function listProjectSpecRevisions(project: string): Promise<ProjectSpecRevision[]> {
  const docs = await getDocumentsByFilter(project, { type: PROJECT_SPEC_REVISION_TYPE }, 1000);
  return docs
    .map(doc => revisionFromDocument(doc, project))
    .sort((a, b) => a.sequence - b.sequence || a.createdAt - b.createdAt);
}

/**
 * The clause ids of a project's revision 1 (origin baseline). A project
 * revision may not add, change or remove these; the ids come from the
 * project's recorded baseline copy, so this works for any baseline version.
 */
export async function baselineDerivedClauseIds(project: string): Promise<string[]> {
  const revisions = await listProjectSpecRevisions(project);
  const base = revisions.find(revision => revision.sequence === 1 && revision.origin === 'baseline');
  return base ? base.clauses.map(clause => clause.id) : [];
}

/** A baseline-upgrade offer for one project, including override conflicts. */
export interface ProjectBaselineUpgradeOffer extends BaselineUpgradeOffer {
  project: string;
  fromVersion: number;
  toVersion: number;
}

/**
 * Compare a project's baseline copy with a target baseline version and list
 * only the baseline clauses that differ, plus any local override on one of
 * those clauses as a conflict. Returns null when the project has no baseline
 * copy or is not behind the target baseline version. The offer is read-only:
 * nothing is applied or offered automatically.
 */
export async function baselineUpgradeOfferFor(
  project: string,
  target: { version?: number; content?: string } = {},
): Promise<ProjectBaselineUpgradeOffer | null> {
  const active = await getActiveProjectSpec(project);
  if (!active) return null;
  const revisions = await listProjectSpecRevisions(project);
  const baseline = revisions.find(revision => revision.sequence === 1 && revision.origin === 'baseline');
  if (!baseline) return null;
  const fromVersion = baseline.baseline?.version ?? 1;
  const toVersion = target.version ?? DEFAULT_PROJECT_SPEC.version;
  if (fromVersion >= toVersion) return null;
  const offer = baselineUpgradeOffer(
    baseline.content,
    target.content ?? DEFAULT_PROJECT_SPEC.content,
    active.content,
  );
  return { project, fromVersion, toVersion, ...offer };
}

function clausesFor(content: string): SpecClause[] {
  const clauses = parseSpecClauses(content);
  if (!clauses.length) {
    throw new ProjectSpecError(
      'A project spec needs at least one clause heading with an id and {authority=...} marker.',
      'project_spec_no_clauses',
    );
  }
  return clauses;
}

function assertOrigin(origin: SpecRevisionOrigin): void {
  if (!(SPEC_REVISION_ORIGINS as readonly string[]).includes(origin)) {
    throw new ProjectSpecError(`unknown spec revision origin: ${String(origin)}`, 'project_spec_origin');
  }
}

/** Revision metadata written once; the revision document is never edited afterward. */
function revisionMetadata(
  project: string,
  revision: Omit<ProjectSpecRevision, 'id'>, now: number, synced = false,
): Record<string, any> {
  return {
    type: PROJECT_SPEC_REVISION_TYPE,
    schema_version: 1,
    project,
    username: getConfig().USERNAME,
    sequence: revision.sequence,
    ...(revision.parentRevisionId ? { parent_revision_id: revision.parentRevisionId } : {}),
    content_hash: revision.contentHash,
    clauses: revision.clauses,
    origin: revision.origin,
    authority_basis: revision.authorityBasis,
    ...(revision.evidence ? { evidence: revision.evidence } : {}),
    ...(revision.approvalId ? { approval_id: revision.approvalId } : {}),
    ...(revision.delegationClauses?.length ? { delegation_clauses: revision.delegationClauses } : {}),
    ...(revision.requestId ? { request_id: revision.requestId } : {}),
    ...(revision.baseline ? {
      baseline_id: revision.baseline.id,
      baseline_version: revision.baseline.version,
      baseline_hash: revision.baseline.hash,
    } : {}),
    ...(revision.createdBy ? { created_by: revision.createdBy } : {}),
    created_at: now,
    updated_at: now,
    is_synced: synced,
  };
}

function headMetadata(
  project: string, activeRevisionId: string, sequence: number, hash: string, now: number, createdAt: number,
): Record<string, any> {
  return {
    type: PROJECT_SPEC_HEAD_TYPE,
    schema_version: 1,
    project,
    username: getConfig().USERNAME,
    active_revision_id: activeRevisionId,
    active_revision_sequence: sequence,
    active_revision_hash: hash,
    created_at: createdAt,
    updated_at: now,
    is_synced: false,
  };
}

/**
 * Give a project its first spec: a verbatim copy of the built-in baseline.
 * Never changes an existing spec, even when the baseline file has since moved
 * on. Safe to call repeatedly (the local head lock serializes callers).
 */
export async function installBaselineProjectSpec(project: string): Promise<InstallBaselineProjectSpecResult> {
  if (!project.trim()) throw new ProjectSpecError('a project spec needs a project/collection name');
  return withDocLock(project, projectSpecHeadDocumentId(project), async () => {
    const existingHead = await readHeadDocument(project);
    if (existingHead) {
      const head = headFromDocument(existingHead);
      const revision = await getProjectSpecRevision(project, head.activeRevisionId);
      if (!revision) {
        throw new ProjectSpecError(
          `project ${project} points at active spec revision ${head.activeRevisionId}, but that revision is missing`,
          'project_spec_missing_revision',
        );
      }
      return { installed: false, head, revision };
    }

    const content = DEFAULT_PROJECT_SPEC.content;
    const clauses = clausesFor(content);
    const contentHash = hashProjectSpecContent(content);
    const revisionId = projectSpecRevisionDocumentId(project, undefined, contentHash);
    const now = Math.floor(Date.now() / 1000);
    let revision = await getProjectSpecRevision(project, revisionId);
    if (!revision) {
      const base: Omit<ProjectSpecRevision, 'id'> = {
        project,
        sequence: 1,
        content,
        contentHash,
        clauses,
        origin: 'baseline',
        authorityBasis: `baseline ${DEFAULT_PROJECT_SPEC.id}@${DEFAULT_PROJECT_SPEC.version}`,
        baseline: { id: DEFAULT_PROJECT_SPEC.id, version: DEFAULT_PROJECT_SPEC.version, hash: DEFAULT_PROJECT_SPEC.hash },
        createdAt: now,
        createdBy: 'yapa',
      };
      await addDocument(project, revisionId, content, revisionMetadata(project, base, now));
      revision = await getProjectSpecRevision(project, revisionId);
      if (!revision) throw new ProjectSpecError(`failed to read back baseline revision ${revisionId}`);
    }

    const headDocId = projectSpecHeadDocumentId(project);
    await addDocument(
      project,
      headDocId,
      `Project specification for ${project}`,
      headMetadata(project, revision.id, revision.sequence, revision.contentHash, now, now),
    );
    const head = await readHeadDocument(project);
    if (!head) throw new ProjectSpecError(`failed to read back spec head for ${project}`);
    return { installed: true, head: headFromDocument(head), revision };
  });
}

/**
 * Agent publications are only valid inside an open spec-change request whose
 * base revision is this parent and whose clause scope covers the agent's
 * actual change. This is checked at the store boundary so calling the store
 * directly cannot skip the request workflow.
 */
async function assertAgentRequestCoversChange(
  project: string,
  requestId: string | undefined,
  parentRevisionId: string,
  changedClauseIds: string[],
): Promise<void> {
  if (!requestId) {
    throw new ProjectSpecAuthorizationError('an agent publication needs a spec-change request', 'request-required');
  }
  const [doc] = await getDocumentsByIds(project, [requestId]);
  if (!doc) throw new ProjectSpecAuthorizationError(`spec-change request ${requestId} does not exist`, 'request-missing');
  if (doc.metadata.archived === true || doc.metadata.type !== 'task') {
    throw new ProjectSpecAuthorizationError(`spec-change request ${requestId} is not an active task`, 'request-invalid');
  }
  if (doc.metadata.status === 'complete' || doc.metadata.resolution || doc.metadata.closed_at) {
    throw new ProjectSpecAuthorizationError(`spec-change request ${requestId} is closed`, 'request-closed');
  }
  const request = doc.metadata.spec_change_request;
  if (!request || typeof request !== 'object' || typeof request.revisionId !== 'string'
    || !Array.isArray(request.clauses) || !request.clauses.every((id: unknown) => typeof id === 'string' && id.trim())) {
    throw new ProjectSpecAuthorizationError(`document ${requestId} is not a valid spec-change request`, 'request-invalid');
  }
  if (request.publishedRevisionId) {
    throw new ProjectSpecAuthorizationError(`spec-change request ${requestId} already has a published revision`, 'request-already-published');
  }
  if (request.revisionId !== parentRevisionId) {
    throw new ProjectSpecAuthorizationError(
      `spec-change request ${requestId} targets revision ${request.revisionId}, but the publication parent is ${parentRevisionId}`,
      'request-stale',
    );
  }
  const batch = doc.metadata.spec_change_batch;
  const batchClauses = batch && typeof batch === 'object' && Array.isArray(batch.items)
    ? (batch.items as Array<{ clauses?: unknown; disposition?: unknown }>)
      .filter(item => item.disposition === undefined || item.disposition === 'open' || item.disposition === 'pending')
      .flatMap(item =>
        Array.isArray(item.clauses) ? item.clauses.filter((id): id is string => typeof id === 'string') : [])
    : [];
  const scope = new Set([
    ...(request.clauses as string[]).map(id => id.trim()).filter(Boolean),
    ...batchClauses.map(id => id.trim()).filter(Boolean),
  ]);
  const uncovered = changedClauseIds.filter(id => !scope.has(id));
  if (uncovered.length) {
    throw new ProjectSpecAuthorizationError(
      `spec-change request ${requestId} does not cover changed clause(s) ${uncovered.join(', ')}`,
      'request-scope',
    );
  }
}

/**
 * Add an immutable revision and point the project at it. This is the single
 * publication gate: human-approved revisions need an exact human approval
 * record, and an agent can publish only an agent-delegated, generated or
 * editorial change inside its lane. Protected clauses and authority markers
 * are refused for agents. The head lock serializes parent checks, revision
 * creation and the pointer advance.
 */
export async function publishProjectSpecRevision(input: NewProjectSpecRevision): Promise<ProjectSpecRevision> {
  if (!input.project.trim()) throw new ProjectSpecError('a project spec needs a project/collection name');
  if (!input.authorityBasis.trim()) throw new ProjectSpecError('a spec revision needs an authority basis');
  assertOrigin(input.origin);
  if (!input.evidence?.trim()) {
    throw new ProjectSpecAuthorizationError('a project spec revision needs evidence for its authorization');
  }
  const clauses = clausesFor(input.content);
  const contentHash = hashProjectSpecContent(input.content);
  const requestId = input.requestId?.trim() || undefined;

  return withDocLock(input.project, projectSpecHeadDocumentId(input.project), async () => {
    const headDoc = await readHeadDocument(input.project);
    if (!headDoc) {
      throw new ProjectSpecError(
        `project ${input.project} has no project spec yet; install the baseline copy first`,
        'project_spec_not_initialized',
      );
    }
    const head = headFromDocument(headDoc);
    if (head.activeRevisionId !== input.parentRevisionId) {
      throw new ProjectSpecConflictError(
        `active spec revision is ${head.activeRevisionId}, not ${input.parentRevisionId}; re-read the spec and retry`,
      );
    }
    const parent = await getProjectSpecRevision(input.project, input.parentRevisionId);
    if (!parent) {
      throw new ProjectSpecError(
        `project ${input.project} points at active spec revision ${input.parentRevisionId}, but that revision is missing`,
        'project_spec_missing_revision',
      );
    }
    if (contentHash === parent.contentHash) {
      throw new ProjectSpecError('a spec revision must change the project spec content', 'project_spec_no_change');
    }

    let approvalId: string | undefined;
    let delegationClauses: string[] | undefined;
    if (input.origin === 'human-approved') {
      if (!input.approvalId) {
        throw new ProjectSpecAuthorizationError('a human-approved revision needs a human approval record', 'approval-required');
      }
      let approval: ProjectSpecApproval | null;
      try {
        approval = await getProjectSpecApproval(input.project, input.approvalId);
      } catch (error) {
        if (error instanceof ProjectSpecError) {
          throw new ProjectSpecAuthorizationError(error.message, 'invalid-approval');
        }
        throw error;
      }
      if (!approval) {
        throw new ProjectSpecAuthorizationError(`human approval record ${input.approvalId} does not exist`, 'approval-missing');
      }
      if (approval.parentRevisionId !== input.parentRevisionId) {
        throw new ProjectSpecAuthorizationError('the human approval is for a different parent spec revision', 'approval-stale');
      }
      if (approval.contentHash !== contentHash) {
        throw new ProjectSpecAuthorizationError('the human approval is for different spec content', 'approval-content-mismatch');
      }
      if ((approval.requestId ?? undefined) !== requestId) {
        throw new ProjectSpecAuthorizationError('the human approval is for a different spec-change request', 'approval-request-mismatch');
      }
      if (approval.evidence !== input.evidence) {
        throw new ProjectSpecAuthorizationError('the revision evidence does not match the human approval record', 'approval-evidence-mismatch');
      }
      approvalId = approval.id;
    } else {
      if (!(AGENT_SPEC_REVISION_ORIGINS as readonly string[]).includes(input.origin)) {
        throw new ProjectSpecAuthorizationError(
          `revision origin ${input.origin} is not an agent publication lane; publish with human approval or use agent-delegated, generated or editorial`,
          'unknown-lane',
        );
      }
      let changed: string[];
      try {
        changed = assertAgentSpecRevisionAllowed(parent.content, input.content, input.origin);
      } catch (error) {
        if (error instanceof SpecChangeAuthorizationError) {
          throw new ProjectSpecAuthorizationError(error.message, error.reason, error.clauseIds);
        }
        throw error;
      }
      await assertAgentRequestCoversChange(input.project, requestId, input.parentRevisionId, changed);
      if (input.origin === 'agent-delegated') delegationClauses = changed;
    }

    const baselineIds = await baselineDerivedClauseIds(input.project);
    const issues = checkProjectRevisionContent(parent.content, input.content, baselineIds);
    if (issues.length) {
      const issue = issues[0];
      throw new ProjectSpecAuthorizationError(projectRevisionIssueMessage(issue), issue.reason, issue.clauseIds);
    }
    const overrideIssues = checkSpecOverrides(parent.content, input.content, baselineIds, input.origin);
    if (overrideIssues.length) {
      const issue = overrideIssues[0];
      throw new ProjectSpecAuthorizationError(specOverrideIssueMessage(issue), issue.reason, issue.clauseIds);
    }

    const now = Math.floor(Date.now() / 1000);
    const sequence = head.activeRevisionSequence + 1;
    const revisionId = projectSpecRevisionDocumentId(input.project, input.parentRevisionId, contentHash);
    let revision = await getProjectSpecRevision(input.project, revisionId);
    if (revision && (
      revision.contentHash !== contentHash
      || revision.parentRevisionId !== input.parentRevisionId
      || revision.origin !== input.origin
      || (revision.requestId ?? undefined) !== requestId
      || (revision.approvalId ?? undefined) !== approvalId
    )) {
      throw new ProjectSpecConflictError(`spec revision ${revisionId} exists with different content or authorization`);
    }
    if (!revision) {
      const base: Omit<ProjectSpecRevision, 'id'> = {
        project: input.project,
        sequence,
        parentRevisionId: input.parentRevisionId,
        content: input.content,
        contentHash,
        clauses,
        origin: input.origin,
        authorityBasis: input.authorityBasis,
        evidence: input.evidence,
        ...(approvalId ? { approvalId } : {}),
        ...(delegationClauses?.length ? { delegationClauses } : {}),
        ...(requestId ? { requestId } : {}),
        createdAt: now,
        ...(input.createdBy ? { createdBy: input.createdBy } : {}),
      };
      await addDocument(input.project, revisionId, input.content, revisionMetadata(input.project, base, now));
      revision = await getProjectSpecRevision(input.project, revisionId);
      if (!revision) throw new ProjectSpecError(`failed to read back spec revision ${revisionId}`);
    }

    await updateDocument(input.project, headDoc.id, {
      ...headDoc.metadata,
      active_revision_id: revision.id,
      active_revision_sequence: revision.sequence,
      active_revision_hash: revision.contentHash,
      updated_at: now,
      is_synced: false,
    });
    return revision;
  });
}
