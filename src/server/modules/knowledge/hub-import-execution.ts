import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";

import { heldControllerLock, type ControllerLock } from "@/server/controller-lock";
import { isKnowledgeProjectId, OPERATOR_PRINCIPAL_ID, type AuthenticatedPrincipal, type AuthenticationMethod, type IdentityService } from "@/server/modules/identity";
import { calculateHubImportPlanHash, planHubImport, type HubImportMapping, type HubImportPlan } from "./hub-import-plan";
import type { KnowledgeAttachmentLimits } from "@/shared/contracts/knowledge-attachments";
import { DEFAULT_ATTACHMENT_LIMITS, attachmentLimits, assertAttachmentCapacity } from "./attachment-policy";
import { KnowledgeError } from "./knowledge-error";

export type HubImportBatchStatus = "staging" | "published" | "failed";
/**
 * The method a new batch records: `local_lock` for the reserved operator under
 * the offline controller lock (the only production path from schema 56), or
 * a historical credential method that the older, test-facing path still writes.
 */
export type HubImportCreationMethod = AuthenticationMethod | typeof HUB_IMPORT_OPERATOR_METHOD;
/** Existing batches predate method attribution; their method cannot be inferred from the principal. */
export type HubImportAuthenticationMethod = HubImportCreationMethod | "legacy_unknown";

/** The one method of a batch by the reserved operator; the step-56 CHECK pairs the two both ways. */
export const HUB_IMPORT_OPERATOR_METHOD = "local_lock" as const;

/**
 * Checks that the offline controller lock is still held; throws
 * {@link HubImportLockError} otherwise. A store write calls it inside its
 * transaction before any change and records nothing when it throws.
 */
export type HubImportWriteGuard = () => void;

/**
 * The offline controller lock given to a local Hub import is not one the
 * controller-lock module issued, or it is no longer held. Raised before any
 * write, or between the durable steps of a batch: what committed before stays
 * committed and resumes from its cursor under a held lock. The message names
 * no path or stored value.
 */
export class HubImportLockError extends Error {
  readonly code = "controller_lock_not_held";
  constructor() {
    super("controller_lock_not_held: Hub import requires the held offline controller lock.");
    this.name = "HubImportLockError";
  }
}

export interface HubImportBatch {
  id: string;
  planId: string;
  planHash: string;
  sourceId: string;
  sourceRepository: string;
  sourceCommit: string;
  targetProjectId: string;
  targetProjectName: string;
  expectedTargetRevision: number | null;
  actorPrincipalId: string;
  authenticationMethod: HubImportAuthenticationMethod;
  status: HubImportBatchStatus;
  cursor: number;
  totalItems: number;
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
  error: string | null;
}

export type NewHubImportBatch = Omit<HubImportBatch, "status" | "cursor" | "createdAt" | "updatedAt" | "publishedAt" | "error" | "authenticationMethod"> & {
  authenticationMethod: HubImportCreationMethod;
};

/**
 * Every write method takes an optional {@link HubImportWriteGuard}. With one,
 * the store calls it inside the write transaction before any change (and
 * publication again before each attachment file and before it commits), and a
 * refusal leaves the batch as it was: no failure is recorded under a lost lock.
 */
export interface HubImportExecutionStore {
  findHubImport(input: Pick<NewHubImportBatch, "id" | "sourceId" | "sourceCommit" | "planHash" | "targetProjectId">): HubImportBatch | null;
  beginHubImport(input: NewHubImportBatch, now: string, guard?: HubImportWriteGuard): HubImportBatch;
  getHubImport(batchId: string): HubImportBatch | null;
  resetHubImport(batchId: string, expectedTargetRevision: number | null, now: string, guard?: HubImportWriteGuard): HubImportBatch;
  stageHubImportChunk(batchId: string, expectedCursor: number, mappings: HubImportMapping[], now: string, guard?: HubImportWriteGuard): HubImportBatch;
  publishHubImport(batchId: string, now: string, attachmentDirectory?: string, limits?: KnowledgeAttachmentLimits, guard?: HubImportWriteGuard): HubImportBatch;
}

export interface ExecuteHubImportInput {
  plan: HubImportPlan;
  targetProjectId: string;
  targetProjectName: string;
  batchId?: string;
  chunkSize?: number;
  expectedTargetRevision?: number | null;
  attachmentDirectory?: string;
  limits?: KnowledgeAttachmentLimits;
}

function assertBatchIdentity(batch: HubImportBatch, requested: NewHubImportBatch): void {
  // A retry can use a different current credential; the batch keeps its creation method.
  // It never changes author: a batch of another principal is refused on resume and on replay, and is never relabelled.
  if (batch.actorPrincipalId !== requested.actorPrincipalId) throw new KnowledgeError("revision_conflict", "Stored import batch belongs to a different author.");
  if (batch.planId !== requested.planId || batch.planHash !== requested.planHash || batch.sourceId !== requested.sourceId
    || batch.sourceRepository !== requested.sourceRepository || batch.sourceCommit !== requested.sourceCommit
    || batch.targetProjectId !== requested.targetProjectId || batch.targetProjectName !== requested.targetProjectName
    || batch.actorPrincipalId !== requested.actorPrincipalId || batch.totalItems !== requested.totalItems) {
    throw new KnowledgeError("revision_conflict", "Stored import batch does not match the supplied plan.");
  }
}

/**
 * The target project ID exactly as the caller gave it, before any trimming,
 * hashing, lookup or write. It must match the contract's project ID grammar;
 * an ID outside it is refused, never trimmed or renamed, also when it names
 * an existing project or a stored batch (that data stays untouched).
 */
function assertHubImportTargetProjectId(value: unknown): asserts value is string {
  if (!isKnowledgeProjectId(value)) throw new KnowledgeError("invalid_request", "Target project ID must be 1 to 160 characters: a letter or digit, then letters, digits, '.', '_', ':' or '-'.");
}

function validate(input: ExecuteHubImportInput): void {
  assertHubImportTargetProjectId(input.targetProjectId);
  if (input.plan.mappingVersion !== 2) throw new KnowledgeError("invalid_request", "Hub import plan uses an unsupported mapping version; create a fresh plan before reimporting.");
  if (!input.targetProjectName.trim() || input.targetProjectName.trim().length > 120) throw new KnowledgeError("invalid_request", "Target project name is required and must not exceed 120 characters.");
  if (input.expectedTargetRevision !== undefined && input.expectedTargetRevision !== null && (!Number.isInteger(input.expectedTargetRevision) || input.expectedTargetRevision < 1)) throw new KnowledgeError("invalid_request", "Expected target revision must be positive.");
  if(!input.plan.source.sourceId.trim()||input.plan.source.sourceId!==input.plan.source.sourceId.trim()||input.plan.source.sourceId.length>160) throw new KnowledgeError("invalid_request","Import source ID must be normalized and must not exceed 160 characters.");
  if(input.plan.source.repository.length>4096||input.plan.mappings.some(mapping=>mapping.sourcePath.length>4096)) throw new KnowledgeError("invalid_request","Hub import source location exceeds logical snapshot limits.");
  if(input.plan.mappings.some(mapping=>mapping.legacyId!==null&&mapping.legacyId.length>160)) throw new KnowledgeError("invalid_request","Hub mapping legacy ID must not exceed 160 characters.");
  if (input.plan.guarantees.dataWritten !== false || !input.plan.validator.valid) throw new KnowledgeError("invalid_request", "Only a valid read-only Hub import plan can be executed.");
  if (calculateHubImportPlanHash(input.plan) !== input.plan.planHash || !input.plan.planId.endsWith(input.plan.planHash.slice(0, 16))) throw new KnowledgeError("revision_conflict", "Hub import plan hash does not match its contents.");
  const unsupported = input.plan.mappings.find(mapping => mapping.disposition === "mapped" && !["task", "memory", "historical_comment", "task_completion", "attachment"].includes(mapping.targetKind ?? ""));
  if (unsupported) throw new KnowledgeError("invalid_request", `Hub mapping is not executable yet: ${unsupported.targetKind ?? unsupported.sourceKind}.`);
  if(input.plan.mappings.some(mapping=>mapping.targetKind==="attachment")&&!input.attachmentDirectory) throw new KnowledgeError("invalid_request","Attachment directory is required for this Hub import.");
  if (input.plan.missing.some(item => item.blocking) || input.plan.conflicts.some(item => item.blocking) || input.plan.unresolvedRelations.some(item => item.blocking)) {
    throw new KnowledgeError("invalid_request", "Hub import plan contains blocking findings.");
  }
}

type VerifyHubImportPlan = (plan: HubImportPlan) => HubImportPlan;
type ReadHubImportSourceFile = (plan: HubImportPlan, path: string) => Buffer;
const defaultVerifyPlan = (input: ExecuteHubImportInput): VerifyHubImportPlan => plan => planHubImport({
  repository: plan.source.repository,
  commit: plan.source.commit,
  sourceId: plan.source.sourceId,
  validatorRepository: plan.validator.repository,
  limits: input.limits,
});
const defaultReadSourceFile: ReadHubImportSourceFile = (plan, path) => {
  try { return execFileSync("git", ["-C", plan.source.repository, "show", `${plan.source.commit}:${path}`], { encoding: null, maxBuffer: 11 * 1024 * 1024 }); }
  catch { throw new KnowledgeError("invalid_request", `Unable to read approved import object: ${path}`); }
};

/** Who a new batch is attributed to; a stored batch keeps its own author and method. */
interface HubImportAuthor { principalId: string; authenticationMethod: HubImportCreationMethod }

/**
 * Execute a Hub import plan as the reserved operator (`operator`, `local_lock`)
 * under the offline controller lock (row 7.41). The only entry point for the
 * CLI; it takes no caller identity, credential or service.
 *
 * `lock` must be a {@link ControllerLock} issued by `acquireControllerLock` and
 * still held. It is checked before anything is read, after the source plan is
 * verified, after each approved attachment object is read, inside every write
 * transaction before any change (publication also before each attachment file
 * and before commit), and before the result is returned. A forged or lost lock
 * is {@link HubImportLockError}; nothing further is written, and no failure is
 * recorded. Durable chunks staged before the loss resume under a held lock.
 *
 * Every other guarantee of the coordinator holds: the target ID grammar,
 * the deterministic plan check and re-planning, attachment preflight, chunked
 * staging, one atomic publication, resumption from the durable cursor, replay
 * of a published batch without source effects, and the attachment guards. A
 * new project is created without any grant or role for the operator. A stored
 * batch of another author (an installation, legacy or other principal) is
 * refused on resume and on replay and keeps its author and method.
 */
export function executeLocalHubImport(
  store: HubImportExecutionStore,
  lock: ControllerLock,
  input: ExecuteHubImportInput,
  clock: () => string = () => new Date().toISOString(),
  verifyPlan: VerifyHubImportPlan = defaultVerifyPlan(input),
  readSourceFile: ReadHubImportSourceFile = defaultReadSourceFile,
): HubImportBatch {
  const guard: HubImportWriteGuard = () => { if (!heldControllerLock(lock)) throw new HubImportLockError(); };
  guard();
  return runHubImport(store, { principalId: OPERATOR_PRINCIPAL_ID, authenticationMethod: HUB_IMPORT_OPERATOR_METHOD }, input, clock, verifyPlan, readSourceFile, guard);
}

/**
 * Historical, test-facing coordinator: attributes a batch to a supplied actor
 * after `identity.requireOwnerSession`. Kept only so existing fixtures can
 * create batches of earlier authors and methods; production code, the CLI
 * included, uses {@link executeLocalHubImport}. It takes no lock and checks none.
 *
 * @deprecated Test fixtures only; slated to move behind a test-only module.
 */
export function executeHubImport(
  store: HubImportExecutionStore,
  identity: Pick<IdentityService, "requireOwnerSession">,
  actor: AuthenticatedPrincipal,
  input: ExecuteHubImportInput,
  clock: () => string = () => new Date().toISOString(),
  verifyPlan: VerifyHubImportPlan = defaultVerifyPlan(input),
  readSourceFile: ReadHubImportSourceFile = defaultReadSourceFile,
): HubImportBatch {
  identity.requireOwnerSession(actor);
  return runHubImport(store, { principalId: actor.principalId, authenticationMethod: actor.authenticationMethod }, input, clock, verifyPlan, readSourceFile);
}

/** Durable K6b coordinator. Every call is resumable and stages at most chunkSize mappings. */
function runHubImport(
  store: HubImportExecutionStore,
  author: HubImportAuthor,
  input: ExecuteHubImportInput,
  clock: () => string,
  verifyPlan: VerifyHubImportPlan,
  readSourceFile: ReadHubImportSourceFile,
  guard?: HubImportWriteGuard,
): HubImportBatch {
  const check = guard ?? (() => {});
  validate(input);
  const limits = attachmentLimits(input.limits ?? DEFAULT_ATTACHMENT_LIMITS);
  const targetProjectId=input.targetProjectId;
  const stableId = `hub-import:${createHash("sha256").update(`${input.plan.planId}\0${targetProjectId}`).digest("hex").slice(0, 24)}`;
  const requested: NewHubImportBatch = {
    id: input.batchId ?? stableId,
    planId: input.plan.planId,
    planHash: input.plan.planHash,
    sourceId: input.plan.source.sourceId,
    sourceRepository: input.plan.source.repository,
    sourceCommit: input.plan.source.commit,
    targetProjectId,
    targetProjectName: input.targetProjectName.trim(),
    expectedTargetRevision: input.expectedTargetRevision ?? null,
    actorPrincipalId: author.principalId,
    authenticationMethod: author.authenticationMethod,
    totalItems: input.plan.mappings.length,
  };
  // A published replay has no admission or source effects. Look up the same identity as beginHubImport.
  const existing = store.findHubImport(requested);
  // Another author's batch is refused before any re-planning, source read or write, whatever its status.
  if (existing && existing.actorPrincipalId !== requested.actorPrincipalId) assertBatchIdentity(existing, requested);
  if (existing?.status === "published") {
    assertBatchIdentity(existing, requested);
    if (existing.expectedTargetRevision !== requested.expectedTargetRevision) throw new KnowledgeError("revision_conflict", "Stored import batch does not match the supplied plan.");
    check();
    return existing;
  }
  const files = input.plan.mappings.filter(item => item.targetKind === "attachment");
  assertAttachmentCapacity(limits, { bytes: 0, files: 0 }, { bytes: files.reduce((sum, file) => sum + file.size, 0), files: files.length }, files.map(file => ({ filename: file.sourcePath, size: file.size })));
  const verified = verifyPlan(input.plan);
  if (verified.planId !== input.plan.planId || verified.planHash !== input.plan.planHash) throw new KnowledgeError("revision_conflict", "Import source no longer matches the approved plan.");
  check();
  let batch = store.beginHubImport(requested, clock(), guard);
  assertBatchIdentity(batch, requested);
  const expectedTargetRevision=input.expectedTargetRevision ?? null;
  if (batch.status === "published") {
    if(batch.expectedTargetRevision!==expectedTargetRevision) throw new KnowledgeError("revision_conflict", "Stored import batch does not match the supplied plan.");
    check();
    return batch;
  }
  if (batch.status === "failed") batch=store.resetHubImport(batch.id,expectedTargetRevision,clock(),guard);
  else if(batch.expectedTargetRevision!==expectedTargetRevision) throw new KnowledgeError("revision_conflict", "Stored import batch does not match the supplied plan.");
  if (batch.status !== "staging") throw new KnowledgeError("invalid_request", "Import batch cannot be resumed.");
  const size = Math.max(1, Math.min(input.chunkSize ?? 100, 500));
  const mappings = input.plan.mappings.slice(batch.cursor, batch.cursor + size).map(mapping=>{
    if(mapping.targetKind!=="attachment") return mapping; const bytes=readSourceFile(input.plan,mapping.sourcePath);
    check();
    if(bytes.byteLength!==mapping.size||createHash("sha256").update(bytes).digest("hex")!==mapping.sourceSha256) throw new KnowledgeError("revision_conflict",`Import attachment no longer matches the approved plan: ${mapping.sourcePath}`);
    return {...mapping,originalPayload:{fileName:mapping.sourcePath.split("/").at(-1),mediaType:"application/octet-stream",dataBase64:bytes.toString("base64")}};
  });
  if (mappings.length) batch = store.stageHubImportChunk(batch.id, batch.cursor, mappings, clock(), guard);
  if (batch.cursor === batch.totalItems) batch = store.publishHubImport(batch.id, clock(),input.attachmentDirectory,limits,guard);
  check();
  return batch;
}

export function newImportTargetId(): string { return randomUUID(); }
