import {
  coordinationPort, TabCoordinationEnded, validCoordinationSecret,
  type CoordinationEstablish, type CoordinationOutcome, type CoordinationPort, type CoordinationSecret, type TabCoordination,
} from "@/features/coordination/tab-coordination";
import {
  effectStates, errorCategories, errorCategoryStatus, installationPermissions as contractInstallationPermissions, projectId as parseProjectId,
  projectPermissions as contractProjectPermissions, registrationId as parseRegistrationId, accountId as parseAccountId, retryDispositions,
  type AccountId, type ActorKind, type AuthenticationMode, type ClaimHolder, type ClaimRelation, type DiscoveredWorktree, type ErrorCategory,
  type EffectState, type FreshLoginState, type InstallationPermission, type KnowledgeThreadDto, type ProjectId, type ProjectListItem,
  type ProjectPermission, type ProjectStatusResult, type ProjectWorktreesResult, type RegistrationFailure, type RegistrationId, type RegistrationPhase,
  type RegistrationPlacementDetail, type RegistrationPlacementFacts, type RegistrationStatus, type RegistrationSummary, type RegistrationWorktrees,
  type RetryDisposition, type SessionDescription, type WorktreeInsights,
} from "@/shared/contracts/operations";
import { EVENTS_SUBSCRIBE } from "@/shared/contracts/event-operations";
import { isKnowledgeContentWrite, knowledgeContentNames, type KnowledgeContentName } from "@/shared/contracts/knowledge-content";
import {
  isKnowledgeAttachmentName, isKnowledgeAttachmentWrite, knowledgeAttachmentNames, knowledgeAttachmentRequestBytes, knowledgeAttachmentResponseBytes,
  parseKnowledgeAttachment, type KnowledgeAttachmentName, type KnowledgeAttachmentRequest,
} from "@/shared/contracts/knowledge-attachment-operations";
import {
  parseProjectMutation, projectMutationIds, type ProjectMutationId, type ProjectMutationInput, type ProjectMutationResults,
} from "@/shared/contracts/project-mutations";
import { ProjectMutationResultError, parseProjectMutationResult } from "@/shared/contracts/project-mutation-results";
import { claimOperationIds, isClaimId, isClaimWorktreePath, parseClaimInput, type ClaimInput, type ClaimOperationId, type ClaimResults } from "@/shared/contracts/claims";
import { ClaimResultError, parseClaimResult } from "@/shared/contracts/claim-results";
import { parseRuntimeInput, runtimeMutationIds, type RuntimeInput, type RuntimeMutationId, type RuntimeOperationId } from "@/shared/contracts/runtime-operations";
import { RuntimeResultError, parseRuntimeResult, type RuntimeMetricsItem, type RuntimeResults } from "@/shared/contracts/runtime-results";
import {
  configurationMutationIds, isConfigurationOperationId, parseConfigurationInput,
  type ConfigurationInput, type ConfigurationMutationId, type ConfigurationOperationId,
} from "@/shared/contracts/configuration-operations";
import { decodeConfigurationResult, type ConfigurationResult } from "@/shared/contracts/configuration-results";
import { CONFIGURATION_VALUE_BYTES, configurationLargeReads, configurationValueWrites } from "@/shared/contracts/configuration-limits";
import { isTestRunOperationId, parseTestRunInput, type TestRunInput, type TestRunOperationId } from "@/shared/contracts/test-run-operations";
import { decodeTestRunResult, TEST_RUN_RESULT_MAX_BYTES, type TestRunResult } from "@/shared/contracts/test-run-results";
import {
  isSystemOperationId, parseSystemInput, systemMutationIds, type SystemInput, type SystemMutationId, type SystemOperationId,
} from "@/shared/contracts/system-operations";
import { decodeSystemResult, type SystemResult } from "@/shared/contracts/system-results";
import {
  isVaultOperationId, parseVaultInput, VAULT_BODY_BYTES, vaultMutationIds, vaultValueWrites,
  type VaultInput, type VaultMutationId, type VaultOperationId,
} from "@/shared/contracts/vault-operations";
import { decodeVaultResult, type VaultResult } from "@/shared/contracts/vault-results";
import {
  isUserBackupOperationId, parseUserBackupInput, userBackupMutationIds,
  type UserBackupInput, type UserBackupMutationId, type UserBackupOperationId,
} from "@/shared/contracts/user-backup-operations";
import {
  backupMutationIds, isBackupOperationId, parseBackupInput, type BackupInput, type BackupMutationId, type BackupOperationId,
} from "@/shared/contracts/backup-operations";
import { BACKUP_OVERVIEW_BYTES, decodeBackupResult, type BackupResult } from "@/shared/contracts/backup-results";
import { parseRemoteInput, PROJECT_MAX_WORKERS, type RemoteInput } from "@/shared/contracts/remote-operations";
import { decodeRemoteResult, projectWorkerSchema, type ProjectWorker, type RemoteResult } from "@/shared/contracts/remote-results";
import { decodeUserBackupResult, USER_BACKUP_OVERVIEW_BYTES, USER_EXPORT_RESPONSE_BYTES, type UserBackupResult } from "@/shared/contracts/user-backup-results";
import { pageLargeRequests, type LargeRequestPriority } from "@/features/projects/large-request-gate";
import { knowledgeThreadContentConfirms, knowledgeWriteConfirmationFault } from "@/features/knowledge/knowledge-write-confirmation";
import { knowledgeAttachmentAnswer } from "@/features/knowledge/knowledge-attachment-answers";

/**
 * The typed browser client of the shared project reads: `session.describe`,
 * `project.list`, `project.status` and `project.worktrees`, each one
 * same-origin `POST /api/operations/{id}`. Both the account-mode dashboard and
 * the installation dashboard use it. It imports the operations contract only,
 * never a controller module.
 *
 * The credential is explicit and exclusive, and is never stored here:
 * - `session`: the same-origin HttpOnly provider cookie, never a header;
 * - `installation`: the installation bearer (`wsi_…`) and no cookie;
 * - `open`: no credential at all and no cookie;
 * - `agent`: the agent bearer (`wts_…`) and no cookie.
 * A bearer that does not have its kind's exact grammar is never sent. There is
 * no fallback to another credential, no retry of a refused request and no
 * redirect; nothing is cached.
 *
 * Every answer is validated against the contract and field-copied, and must
 * agree with the request and the credential: the project asked for, the mode,
 * listener and actor the credential produces, and the fields its authority
 * releases. Anything else is a `ProjectReadError`, which carries only a status
 * and a fixed reason, never a body, a token or a cause. Cancellation rejects
 * with the signal's reason. A 401 refuses by its status: its body, which only
 * names the reason, is awaited for at most one second from the headers.
 *
 * Tab coordination (D1c-2). `listAllProjects`, `projectStatus`,
 * `projectWorktrees` and `registrationWorktrees` take an optional `tab` (from
 * `beginTabCoordination`); without it they are the unbound reads above. With it, each read acquires
 * the tab's binding on its first actual request, after its own input checks,
 * and every request of the read, every list page included, carries the
 * original credential and `Coordination-Session`. The binding is opened with
 * `POST coordination.open` (exactly `{}`, no secret, no idempotency key) or,
 * for a binding adopted on reload, renewed once with `coordination.renew`.
 * Its answer must name a valid session and, for an open, carry the secret
 * for that session ID. Concurrent reads share one lifecycle request; their
 * own signals cancel only their own wait. No lifecycle request is ever
 * repeated. In `account` scope the new or renewed binding is shown to belong
 * to the handle's account by a bound `session.describe` (which records no
 * use) before any read presents it; another account is `account_changed`,
 * a 401 session loss, and nothing is read for it.
 *
 * Only a released, exactly validated coordination refusal of a stale binding
 * (`invalid_coordination_session`, `coordination_session_not_live`,
 * `coordination_session_changed`) discards it; the read then starts once more
 * from scratch (all pages) with a fresh session, and a second such refusal is
 * `coordination_lost` (status 0, category `unavailable`, retry `retry`), never
 * an unbound retry and never a sign-out. The controller's own
 * `coordination_unavailable` refusal, and a lifecycle request this tab could
 * not share, are `coordination_unavailable` with the same category and retry;
 * another coordination refusal (purpose, presentation, listener) is
 * `coordination_unavailable` without them. Any other 401, including a torn or
 * late refusal body, is a lost login: it stops a pending lifecycle request at
 * once.
 *
 * Capacity. Only an `open` or `token` tab that has never held or adopted a
 * binding reads unbound when its open is refused for capacity (and during the
 * cool-down that follows). An `account` tab never reads unbound: describes
 * before and after an unbound read cannot show that the cookie did not change
 * to another account and back meanwhile. After a presented refusal in the same
 * read, a refused renew of an adopted binding included, it is
 * `coordination_lost`; otherwise it is `coordination_capacity` (status 0,
 * category `unavailable`, retry `retry`), never a lost login, and a later
 * read tries again once the cool-down has passed. A renew of an adopted
 * binding that fails without an answer, with a retryable refusal or an
 * unknown outcome keeps the binding for the next read's renew; so does a renew
 * that succeeded when its bound account confirmation then fails without an
 * answer, by its deadline or with a retryable 503. A 401 there (a stale
 * binding, a lost login, `account_changed`) keeps nothing, and a newly opened
 * session is never kept or presented to a read before it was confirmed. The
 * failed read itself is not repeated. A read through an ended handle is
 * `coordination_ended`.
 *
 * Knowledge (D3-2b). `knowledgeOperation` sends one of the 26 Knowledge
 * content operations or `knowledge.create_thread`, a closed list, as
 * `POST /api/operations/knowledge.<name>` with the raw input as its body,
 * under the same credential rules, bounds and tab coordination as the reads.
 * A write's idempotency key travels in `Idempotency-Key` only, in the
 * runner's grammar; a read never carries one. A write is sent at most once:
 * a stale binding refusal of a sent write discards the binding and is
 * `coordination_lost` (or `coordination_ended`), never a second submission
 * and never a lost login. A coordination refusal of a sent write keeps the
 * effect it released: one released after the effect (`committed`,
 * `cleanup_unconfirmed`) stays that effect through the mapping. A write
 * failure after the request was sent that the controller did not classify (no
 * answer, a torn or malformed success, any refusal without a released error,
 * whatever its status) carries the effect `unknown`; a released write refusal
 * carries its own effect. A content write's success is delivered only when
 * its `value` confirms the request (`knowledgeWriteConfirmationFault`: the
 * DTO's shape, the requested project and record, the revision and state the
 * write leaves, the content sent); a created thread must hold the title and
 * body sent. Both are compared with the parsed JSON of the body that was
 * sent, never with the caller's object. Any other 200 answer is `malformed_response` or
 * `mismatched_response` with the effect `unknown`, so the caller keeps its
 * key and never takes it for a confirmation. A failure before the write was
 * sent (its binding could not be established, or a sibling's lost login
 * stopped the shared lifecycle request) never carries another request's
 * effect: it is `not_started` when one was attached.
 *
 * Knowledge attachments (D3-2c). The five attachment operations
 * (`attachments`, `attachment_policy`, `check_attachment_batch`, `attachment`
 * and `create_attachment`, the only write) join the closed list under the same
 * rules, with their own bounds from the shared contract and no other
 * operation's: the input must pass `parseKnowledgeAttachment` and fit
 * `knowledgeAttachmentRequestBytes` (14,100,000 bytes for an upload, 4 MiB for
 * a manifest, 64 KiB otherwise), and the answer is read up to
 * `knowledgeAttachmentResponseBytes` (14,100,000 bytes for a download, 8 MiB
 * for a manifest report, 2 MiB for a listing, 256 KiB otherwise). Every other
 * request keeps the transport ceiling of 256 KiB. An answer is delivered only
 * as the checked copy `knowledgeAttachmentAnswer` gives for the parsed body
 * that was sent (rows of the requested project and record, a download of the
 * requested attachment whose bytes have its size and digest, an upload holding
 * the filename, media type, size and digest sent, a manifest report derived
 * from the manifest sent); any other 200 answer is `malformed_response` or
 * `mismatched_response`, for an upload with the effect `unknown`.
 *
 * Registrations beyond the first 16 (D3-3b). `projectRegistrations` reads
 * every registration of one project with sequential `project.status` pages
 * under the same credential and binding: the first page without
 * `afterRegistrationId`, each next one strictly after the last ID it was
 * given (an exclusive keyset on registration ID order). Every page must
 * have the requested form (detail or compact), at most 16 entries in
 * strictly ascending ID order, above every ID of the earlier pages, and a
 * truncated page must be full. The project's name, status, revision and
 * `writable` must be the same on every page, otherwise the read is
 * `project_changed`; more than 5,000 registrations, the catalogue's bound,
 * is `too_many_registrations`. A stale binding refusal starts the read once
 * more from the first page, as for the list. `projectStatus` is the detail
 * form of the same read.
 *
 * `projectHeader` is the one-page form for a caller that needs only the
 * project's name, status, revision and `writable` (the Knowledge header): it
 * sends the first detail page's request alone (`{ projectId, compact: false }`),
 * checks that page as the paged read checks its first page, registrations
 * and the truncation bound included, and returns the header fields only. It
 * never asks for a further page, so its cost does not grow with the project's
 * registrations; a stale binding refusal repeats its one request once, as for
 * every read.
 *
 * Project mutations (D3-3b). `projectMutation` sends one of the six project
 * and registration mutations as `POST /api/operations/<id>` under the same
 * credential, bounds and tab coordination as a Knowledge write. Its input
 * must pass the shared `parseProjectMutation` and fit 256 KiB for
 * `project.create` and `registration.attach` (a Godot Web configuration may
 * travel with them) or the listener's 64 KiB for the others; the body sent is
 * the caller's input as serialized once, never the parsed copy. An
 * idempotency key, when given, travels in `Idempotency-Key` only, in the
 * runner's grammar. The request is sent at most once, whatever happens
 * after: no stale binding refusal, capacity refusal, transport failure or
 * conflict repeats it. A success is delivered only as the checked copy of
 * `parseProjectMutationResult` for the parsed body that was sent; any other
 * 200 answer is `malformed_response` or `mismatched_response` with the
 * effect `unknown`, as is a failure after sending that the controller did
 * not classify. A cancellation rejects with the signal's reason, as every
 * request here does; after the request was sent its outcome is unknown to
 * the caller.
 *
 * Claims and runtime (D3-4, D3-5). `claimOperation` sends one of the four claim
 * operations and `runtimeOperation` one of the five runtime mutations, each
 * with the same single-send, key and checked-answer rules as a project
 * mutation; the shared `parseClaimInput` and `parseRuntimeInput` bound their
 * input. A claim operation acts for a coordination session, so it is never
 * sent unbound: a missing handle is `coordination_required` and a capacity
 * refusal is `coordination_capacity`, both before anything is sent. Only the
 * human-only `claim.force_release` may go unbound. A claim never starts a
 * server and a start never acquires a claim; a receipt whose outcome is
 * `failed` is a delivered answer the caller explains. `runtimeMetrics` reads
 * every registration's resource sample across the `runtime.metrics` pages
 * (cursor-following, halving a page the transport refuses as too large). A
 * list or detail registration may carry the claim's pin (`claimWorktreePath`),
 * and a detail (or, for a parentless registration only, a list entry) the own
 * claim and the force-release target; each is validated against the claim
 * relation and none is ever guessed.
 *
 * Configuration (D3-6). `configurationOperation` sends one of the nineteen configuration, profile and preset
 * operations: the seven reads under the read rules, the twelve mutations (and nothing else) under the single-send
 * and key rules of a project mutation. Structure and literal values are separate operations; only a values read
 * answers with literals and only a values write sends them, and nothing here keeps either. The large reads and the
 * value writes, like each `runtime.metrics` page, first take one of the page's two large slots
 * (`large-request-gate.ts`), so this page never sends more large requests than the controller admits; `priority`
 * `low` marks a dashboard's bulk structure refresh, which yields to metrics and to a dialog's own requests.
 *
 * Test runs (D3-7). `testRunOperation` sends one of the ten test-run and queue operations a dashboard uses: the reads
 * under the read rules, and the enqueue, the cancellation and the queue limit under the single-send and key rules of
 * a project mutation. An enqueue and a cancellation are never sent without the tab's coordination session, which
 * originates the run and alone may cancel it. Status is the safe DTO; output is read separately.
 *
 * System operations (D3-8a). `systemOperation` sends one of the twelve storage, server limit, runtime log, MCP
 * diagnostics, directory and Godot Web operations: the seven reads under the read rules, the four retained writes under
 * the single-send and key rules of a project mutation, and the absolute server limit once, without a key.
 *
 * The DEV Vault (D3-9). `vaultOperation` sends one of its six operations: the three reads under the read rules, the
 * three writes under the single-send and key rules of a project mutation. `vault.read` alone answers with values and
 * only an import or an update sends them; nothing here keeps either.
 *
 * Export schedules (D3-10). `userBackupOperation` sends one of the seven operations of the schedules, their results
 * and the recovery of files: the five reads under the read rules, the two writes under the single-send and key rules of
 * a project mutation. `user_backup.artifact` alone answers with content, which nothing here keeps.
 *
 * Installation backups (D3-11). `backupOperation` sends one of their nine operations a listener serves: the reads and
 * the preview under the read rules, the four writes under the single-send and key rules of a project mutation.
 *
 * Workers (D3-12). `projectWorkers` reads the workers of a project, which `project.status` names with `tests:run`;
 * `registerWorker` sends `worker.register` under the single-send and key rules of a project mutation.
 *
 * Nothing here sends to the retired `/api/knowledge` route: every request is
 * `POST /api/operations/{id}`. `tabCoordinationEnd` gives the handle's end
 * signal alone, never its port.
 */

export type {
  AccountId, DiscoveredWorktree, ProjectId, ProjectListItem, ProjectMutationId, ProjectMutationResults, ProjectStatusResult, ProjectWorktreesResult,
  RegistrationId, RegistrationStatus, RegistrationSummary, RegistrationWorktrees, SessionDescription,
};

export type ProjectReadCredential =
  | { kind: "session" }
  | { kind: "installation"; token: string }
  | { kind: "open" }
  | { kind: "agent"; token: string };

export type ProjectReadOperationId = "session.describe" | "project.list" | "project.status" | "project.worktrees";
type CoordinationOperationId = "coordination.open" | "coordination.renew";

/** `project.status` in its detail form, all pages: every registration is a detail entry and none is left out. */
export type ProjectStatusDetail = Omit<ProjectStatusResult, "compact" | "registrations"> & { compact: false; registrations: ClaimedRegistrationStatus[] };

/** The header of one project from the first `project.status` page: no registration is returned. */
export type ProjectStatusHeader = Pick<ProjectStatusResult, "projectId" | "name" | "status" | "revision" | "writable">;

/**
 * A failed read. `status` is the released status of a controller error, the
 * HTTP status of a refusal without a released error, or 0 when there was no
 * usable answer (a transport failure, a redirect, a malformed or mismatched
 * success, an input this client will not send). `reason` is the released
 * reason or one of this client's fixed reasons. `category` and `retry` are
 * null when the client has no answer to take them from, except for its own
 * retryable coordination failures (category `unavailable`, retry `retry`):
 * `coordination_capacity`, `coordination_lost` and the retryable
 * `coordination_unavailable` (see the module comment).
 */
export class ProjectReadError extends Error {
  readonly status: number;
  readonly reason: string;
  readonly category: ErrorCategory | null;
  readonly retry: RetryDisposition | null;
  /** A write's effect: released with its refusal, or `unknown` for an unclassified failure after it was sent; otherwise null. */
  readonly effect: EffectState | null;
  constructor(status: number, reason: string, category: ErrorCategory | null = null, retry: RetryDisposition | null = null,
    effect: EffectState | null = null) {
    super(`Project read failed (${reason}).`);
    this.name = "ProjectReadError";
    this.status = status;
    this.reason = reason;
    this.category = category;
    this.retry = retry;
    this.effect = effect;
  }
}

// Bounds of the controller (contract: project reads, session.describe, HTTP transport).
/** The HTTP transport's response ceiling, in UTF-8 bytes. */
const MAX_RESPONSE_BYTES = 256 * 1024;
/**
 * How long a 401's body may take to arrive, counted once from its headers. The status already ends the
 * session; the body only says why (such as `credential_in_open_mode`), so it is not waited for longer.
 */
const REFUSAL_BODY_BUDGET_MS = 1000;
/** Most projects one description lists. */
const MAX_DESCRIBED_PROJECTS = 500;
/** Most items in one `project.list` page; also the page size this client asks for first. */
const MAX_PAGE_SIZE = 100;
/** Registrations released per project. */
const MAX_PROJECT_REGISTRATIONS = 16;
/** Worktrees released by one `project.worktrees` call. */
const MAX_PROJECT_WORKTREES = 64;
/** Longest cursor the controller accepts back. */
const MAX_CURSOR_LENGTH = 512;
/** The catalogue refuses more projects or registrations than these, never truncating. */
const MAX_CATALOG_PROJECTS = 1000;
const MAX_CATALOG_REGISTRATIONS = 5000;
/** Every list item is a project or a parentless registration, so no complete listing has more. */
const MAX_LIST_ITEMS = MAX_CATALOG_PROJECTS + MAX_CATALOG_REGISTRATIONS;
/** Every page but the last is full and non-empty; halving a page size from 100 to 1 takes 7 steps. */
const MAX_LIST_REQUESTS = MAX_LIST_ITEMS + 8;
/** `project.status` pages of one project: every page but the last is full, and the last may be empty. */
const MAX_STATUS_PAGES = Math.ceil(MAX_CATALOG_REGISTRATIONS / MAX_PROJECT_REGISTRATIONS) + 1;

/** The controller's bearer grammar (`classifyBearer`): exactly 105 characters. */
const INSTALLATION_TOKEN = /^wsi_[0-9a-f-]{36}_[0-9a-f]{64}$/;
const AGENT_TOKEN = /^wts_[0-9a-f-]{36}_[0-9a-f]{64}$/;
const ERROR_REASON = /^[a-z][a-z0-9_]{0,63}$/;
const JSON_TYPE = /^application\/json(?:\s*;\s*charset=utf-8)?$/i;
const CANONICAL_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const PHASES: readonly RegistrationPhase[] = ["stopped", "starting", "running", "stopping", "failed"];
const CLAIMS: readonly ClaimRelation[] = ["none", "own", "other"];

/** What a credential must produce on the API listener (the acceptance table). */
interface Expected { mode: AuthenticationMode; actor: ActorKind; fullAuthority: boolean }
interface Prepared { kind: ProjectReadCredential["kind"]; headers: Record<string, string>; credentials: RequestCredentials; expected: Expected }

const localError = (reason: string) => new ProjectReadError(0, reason);
const malformed = () => localError("malformed_response");
const mismatched = () => localError("mismatched_response");
const fail = (error: ProjectReadError = malformed()): never => { throw error; };

/** Reads the credential once; anything that is not exactly one of the four kinds is never sent. */
function prepare(credential: ProjectReadCredential): Prepared {
  const kind = (typeof credential === "object" && credential !== null ? (credential as { kind?: unknown }).kind : undefined) as
    ProjectReadCredential["kind"] | undefined;
  const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json" };
  switch (kind) {
    case "session":
      return { kind, headers, credentials: "same-origin", expected: { mode: "better-auth", actor: "human", fullAuthority: false } };
    case "open":
      return { kind, headers, credentials: "omit", expected: { mode: "open", actor: "installation", fullAuthority: true } };
    case "installation": case "agent": {
      const token: unknown = (credential as { token?: unknown }).token;
      const grammar = kind === "installation" ? INSTALLATION_TOKEN : AGENT_TOKEN;
      if (typeof token !== "string" || token.length !== 105 || !grammar.test(token)) throw localError("invalid_credential");
      headers.Authorization = `Bearer ${token}`;
      return kind === "installation"
        ? { kind, headers, credentials: "omit", expected: { mode: "token", actor: "installation", fullAuthority: true } }
        : { kind, headers, credentials: "omit", expected: { mode: "better-auth", actor: "agent", fullAuthority: false } };
    }
    default:
      throw localError("invalid_credential");
  }
}

function abortReason(signal: AbortSignal | undefined): unknown {
  return signal?.reason ?? new DOMException("The operation was aborted.", "AbortError");
}
function checkAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortReason(signal);
}

const STOPPED = Symbol("stopped");
type Stop = Promise<typeof STOPPED>;

/**
 * Settles with `STOPPED` once the 401 budget, started now, is spent or the caller cancels, whichever comes
 * first. It never rejects. `release` clears the timer and the abort listener; call it once the body is read.
 */
function refusalDeadline(signal: AbortSignal | undefined): { stopped: Stop; release: () => void } {
  let release: () => void = () => undefined;
  const stopped = new Promise<typeof STOPPED>(resolve => {
    const stop = () => resolve(STOPPED);
    const timer = setTimeout(stop, REFUSAL_BODY_BUDGET_MS);
    signal?.addEventListener("abort", stop, { once: true });
    release = () => { clearTimeout(timer); signal?.removeEventListener("abort", stop); };
    if (signal?.aborted) stop();
  });
  return { stopped, release };
}

/**
 * The body as text, or null when it is larger than the transport ceiling, not UTF-8, or `stopped` settled
 * first. A body read no further is cancelled without waiting for its source to settle the cancellation,
 * which it may never do; a read still pending then ends with the cancellation and is no longer looked at.
 */
async function boundedText(response: Response, stopped?: Stop, limit = MAX_RESPONSE_BYTES): Promise<string | null> {
  const body = response.body;
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const abandon = () => { void reader.cancel().catch(() => undefined); return null; };
  for (;;) {
    // Racing attaches a handler to the read, so a read that fails after the race is lost never goes unhandled.
    const next = stopped ? await Promise.race([reader.read(), stopped]) : await reader.read();
    if (next === STOPPED) return abandon();
    const { done, value } = next;
    if (done) break;
    if (!ArrayBuffer.isView(value)) return abandon();
    size += value.byteLength;
    if (size > limit) return abandon();
    chunks.push(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try {
    // A byte-order mark is kept, so JSON.parse refuses it like any other stray character.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch { return null; }
}

/**
 * The body as parsed JSON, or `undefined` when it is not JSON of an acceptable
 * size (at most `limit` bytes) and type. A body that breaks off is a transport
 * failure, except under a 401: the status alone is the controller's refusal,
 * so its body is treated as malformed and nothing of what arrived is read.
 * The same holds for a 401 body that is not complete when its budget runs
 * out. Cancellation, also while a 401 body is awaited, rejects with the
 * signal's reason.
 */
async function jsonBody(response: Response, signal: AbortSignal | undefined, limit = MAX_RESPONSE_BYTES): Promise<unknown> {
  // Only a 401 is bounded in time: every other answer keeps the transport's own behaviour.
  const deadline = response.status === 401 ? refusalDeadline(signal) : null;
  let raw: string | null;
  try { raw = await boundedText(response, deadline?.stopped, limit); } catch {
    checkAborted(signal);
    if (response.status === 401) return undefined;
    throw localError("transport_failed");
  } finally { deadline?.release(); }
  checkAborted(signal);
  if (raw === null || !JSON_TYPE.test(response.headers.get("Content-Type") ?? "")) return undefined;
  try { return JSON.parse(raw) as unknown; } catch { return undefined; }
}

/** A JSON object (never an array) with exactly these keys. */
function exact(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw malformed();
  const keys = Object.keys(value);
  if (!required.every(key => keys.includes(key)) || keys.some(key => !required.includes(key) && !optional.includes(key))) throw malformed();
  return value as Record<string, unknown>;
}
const has = (value: Record<string, unknown>, key: string) => Object.prototype.hasOwnProperty.call(value, key);

/**
 * The released error of a refusal, or null when the body is not one the
 * controller can release for a read: the exact envelope and fields, closed
 * vocabularies, the category's own status equal to the answer's, and no
 * effect (reads report `null`). A lifecycle mutation's refusal may also report
 * an effect state, and `outcome_unknown` only with the `unknown` effect.
 */
function releasedError(body: unknown, httpStatus: number, mutation = false): ProjectReadError | null {
  try {
    const error = exact(exact(body, ["error"]).error, ["category", "status", "reason", "retry", "effect"]);
    const { category, status, reason, retry, effect } = error;
    if (typeof category !== "string" || !(errorCategories as readonly string[]).includes(category)) return null;
    if (!mutation && (category === "outcome_unknown" || effect !== null)) return null;
    if (mutation && effect !== null && !(typeof effect === "string" && (effectStates as readonly string[]).includes(effect))) return null;
    if (mutation && (category === "outcome_unknown") !== (effect === "unknown")) return null;
    if (typeof status !== "number" || status !== errorCategoryStatus[category as ErrorCategory] || status !== httpStatus) return null;
    if (typeof reason !== "string" || !ERROR_REASON.test(reason)) return null;
    if (typeof retry !== "string" || !(retryDispositions as readonly string[]).includes(retry)) return null;
    return new ProjectReadError(status, reason, category as ErrorCategory, retry as RetryDisposition, mutation ? effect as EffectState | null : null);
  } catch { return null; }
}

/** A refusal without a released error: only the answer's own status is used, never what its body claims. */
function derivedError(status: number): ProjectReadError {
  const category: ErrorCategory | null = status === 401 ? "unauthenticated" : status === 403 ? "forbidden" : status === 404 ? "not_found"
    : status === 413 ? "payload_too_large" : status === 429 ? "rate_limited" : status >= 500 && status <= 599 ? "unavailable" : null;
  const retry: RetryDisposition | null = category === "unauthenticated" ? "reauthenticate"
    : category === "unavailable" || category === "rate_limited" ? "retry" : category === null ? null : "none";
  return new ProjectReadError(Number.isSafeInteger(status) && status >= 100 && status <= 599 ? status : 0, "malformed_error", category, retry);
}

/** The singleton request header that presents a coordination secret. */
const COORDINATION_HEADER = "Coordination-Session";

/** The header that carries a write's idempotency key; never sent with a read. */
const IDEMPOTENCY_HEADER = "Idempotency-Key";

/** One request under the credential's rules. */
const requestInit = (prepared: Prepared, headers: Record<string, string>, body: string, signal: AbortSignal | undefined): RequestInit => ({
  method: "POST",
  mode: "same-origin",
  cache: "no-store",
  // Only a session carries the HttpOnly cookie; bearer and open requests send no ambient credential at all.
  credentials: prepared.credentials,
  redirect: "error",
  // Not "no-referrer": under it a same-origin POST may carry `Origin: null` (Fetch, append a request
  // `Origin` header), which the cookie boundary refuses. "strict-origin" keeps the real Origin and limits
  // any Referer to the origin alone, never a path or query.
  referrerPolicy: "strict-origin",
  headers: { ...prepared.headers, ...headers },
  body,
  signal,
});

/**
 * Opens `events.subscribe`, the one operation that answers with a stream, and gives its response as it is: the caller
 * (`event-stream.ts`) reads the status and the frames. It never presents the tab's coordination session.
 */
export async function openEventStream(credential: ProjectReadCredential, signal: AbortSignal): Promise<Response> {
  return fetch(`/api/operations/${EVENTS_SUBSCRIBE}`, requestInit(prepare(credential), { Accept: "text/event-stream" }, "{}", signal));
}

/**
 * One POST of one read, lifecycle, Knowledge or project mutation request. Resolves with the parsed JSON of a 200 answer; never
 * follows a redirect. `presentation` adds `Coordination-Session` beside the credential; `mutation` admits a
 * refusal's effect state; `idempotencyKey` adds `Idempotency-Key`; `serialized` is the body when already encoded;
 * `responseBytes` is the operation's own answer bound, when it has one.
 */
async function post(prepared: Prepared,
  operation: ProjectReadOperationId | CoordinationOperationId | KnowledgeOperationId | ProjectMutationId | ClaimOperationId | RuntimeOperationId | ConfigurationOperationId
    | TestRunOperationId | SystemOperationId | VaultOperationId | UserBackupOperationId | BackupClientOperationId | "worker.register",
  input: object,
  signal: AbortSignal | undefined,
  options: { presentation?: string; mutation?: boolean; idempotencyKey?: string; serialized?: string; responseBytes?: number } = {}): Promise<unknown> {
  checkAborted(signal);
  let response: Response;
  try {
    response = await fetch(`/api/operations/${operation}`, requestInit(prepared, {
      ...(options.presentation === undefined ? {} : { [COORDINATION_HEADER]: options.presentation }),
      ...(options.idempotencyKey === undefined ? {} : { [IDEMPOTENCY_HEADER]: options.idempotencyKey }),
    }, options.serialized ?? JSON.stringify(input), signal));
  } catch {
    checkAborted(signal);
    throw localError("transport_failed");
  }
  checkAborted(signal);
  const redirect = response.redirected || response.type === "opaqueredirect" || (response.status >= 300 && response.status <= 399);
  if (redirect || response.type === "opaque" || response.type === "error" || (response.ok && response.status !== 200)) {
    await response.body?.cancel().catch(() => undefined);
    throw localError(redirect ? "redirected" : "malformed_response");
  }
  const body = await jsonBody(response, signal, options.responseBytes);
  if (response.status !== 200) throw releasedError(body, response.status, options.mutation === true) ?? derivedError(response.status);
  return body === undefined ? fail() : body;
}

// Field validators. Each returns a fresh value or throws `malformed_response`.
const text = (value: unknown): string => (typeof value === "string" ? value : fail());
const nonEmpty = (value: unknown): string => { const result = text(value); if (!result) throw malformed(); return result; };
const nullableText = (value: unknown): string | null => (value === null ? null : text(value));
const bool = (value: unknown): boolean => { if (typeof value !== "boolean") throw malformed(); return value; };
const array = (value: unknown, max: number): unknown[] => { if (!Array.isArray(value) || value.length > max) throw malformed(); return value; };
const branded = <T>(parse: (value: unknown) => T, value: unknown): T => { try { return parse(value); } catch { throw malformed(); } };
const projectIdOf = (value: unknown) => branded(parseProjectId, value);
const registrationIdOf = (value: unknown) => branded(parseRegistrationId, value);
const accountIdOf = (value: unknown) => branded(parseAccountId, value);
const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): T => {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) throw malformed();
  return value as T;
};
const canonicalInstant = (value: unknown): string => {
  const raw = text(value);
  const time = Date.parse(raw);
  if (!CANONICAL_INSTANT.test(raw) || !Number.isFinite(time) || new Date(time).toISOString() !== raw) throw malformed();
  return raw;
};
const instant = (value: unknown): string => { const raw = nonEmpty(value); if (!Number.isFinite(Date.parse(raw))) throw malformed(); return raw; };
const port = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 65_535) throw malformed();
  return value;
};
/** An observed mapping version, or null for a stored row not stamped yet. */
const mappingVersion = (value: unknown): number | null => {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw malformed();
  return value;
};

/** Distinct members of a closed list, in the list's order (as the controller filters it). */
function ordered<T extends string>(value: unknown, allowed: readonly T[]): T[] {
  const items = array(value, allowed.length).map(item => oneOf(item, allowed));
  items.forEach((item, index) => { if (index > 0 && allowed.indexOf(items[index - 1]!) >= allowed.indexOf(item)) throw malformed(); });
  return items;
}
/** Strictly ascending by code unit, as the controller sorts IDs: no duplicate, no reordering. */
function ascending(keys: readonly string[]): void {
  keys.forEach((key, index) => { if (index > 0 && !(keys[index - 1]! < key)) throw malformed(); });
}
/** The registration bound: a truncated list is always a full one. */
function registrationBound(registrations: readonly unknown[], truncated: boolean): void {
  if (truncated && registrations.length !== MAX_PROJECT_REGISTRATIONS) throw malformed();
}

// session.describe ---------------------------------------------------------

const DESCRIPTION_KEYS = ["actor", "mode", "listener", "fullAuthority", "installationPermissions", "projects", "projectsTruncated", "freshLogin"];

function parseDescription(value: unknown, expected: Expected): SessionDescription {
  const body = exact(value, DESCRIPTION_KEYS);
  const actor = exact(body.actor, ["kind", "accountId"]);
  // The browser reaches the API listener only; the credential decides mode, actor and authority.
  if (body.listener !== "api" || body.mode !== expected.mode || actor.kind !== expected.actor || body.fullAuthority !== expected.fullAuthority) throw mismatched();
  const accountId = expected.actor === "installation" ? (actor.accountId === null ? null : fail(mismatched())) : accountIdOf(actor.accountId);
  const installation = ordered<InstallationPermission>(body.installationPermissions, contractInstallationPermissions);
  // Full authority holds every installation permission; an agent can never hold the installation role.
  if (expected.fullAuthority && installation.length !== contractInstallationPermissions.length) throw mismatched();
  if (expected.actor === "agent" && installation.length) throw mismatched();
  const projects = array(body.projects, MAX_DESCRIBED_PROJECTS).map(entry => {
    const project = exact(entry, ["projectId", "permissions"]);
    const permissions = ordered<ProjectPermission>(project.permissions, contractProjectPermissions);
    if (expected.fullAuthority && permissions.length !== contractProjectPermissions.length) throw mismatched();
    return { projectId: projectIdOf(project.projectId), permissions };
  });
  ascending(projects.map(project => project.projectId));
  const fresh = exact(body.freshLogin, ["state", "validUntil"]);
  const state = oneOf<FreshLoginState>(fresh.state, ["exempt", "satisfied", "stale", "unavailable"]);
  const allowed: readonly FreshLoginState[] = expected.fullAuthority ? ["exempt"] : expected.actor === "agent" ? ["unavailable"] : ["satisfied", "stale"];
  if (!allowed.includes(state)) throw mismatched();
  const validUntil = state === "satisfied" ? canonicalInstant(fresh.validUntil) : fresh.validUntil === null ? null : fail();
  return {
    actor: { kind: expected.actor, accountId }, mode: expected.mode, listener: "api", fullAuthority: expected.fullAuthority,
    installationPermissions: installation, projects, projectsTruncated: bool(body.projectsTruncated), freshLogin: { state, validUntil },
  };
}

/** The caller's current authority on the API listener: a hint for the dashboard, never an authorization decision. */
export async function describeSession(credential: ProjectReadCredential, signal?: AbortSignal): Promise<SessionDescription> {
  const prepared = prepare(credential);
  return parseDescription(await post(prepared, "session.describe", {}, signal), prepared.expected);
}

// Tab coordination -------------------------------------------------------------

/** The stale-binding refusals: only these discard a binding and let a read start once more with a fresh one. */
const STALE_COORDINATION: ReadonlySet<string> = new Set(["invalid_coordination_session", "coordination_session_not_live", "coordination_session_changed"]);
/** Every released refusal that concerns the presentation rather than the login. */
const COORDINATION_REFUSALS: ReadonlySet<string> = new Set([
  ...STALE_COORDINATION, "coordination_unavailable", "coordination_purpose_mismatch", "invalid_coordination_presentation", "coordination_listener_excluded",
]);
/** The credential kind each scope reads with. */
const SCOPE_CREDENTIAL: Readonly<Record<TabCoordination["scope"], ProjectReadCredential["kind"]>> = Object.freeze({
  open: "open", token: "installation", account: "session",
});

const unauthenticatedRefusal = (error: unknown): error is ProjectReadError =>
  error instanceof ProjectReadError && error.status === 401 && error.category === "unauthenticated";
const staleBinding = (error: unknown) => unauthenticatedRefusal(error) && STALE_COORDINATION.has(error.reason);
const coordinationRefusal = (error: unknown) => unauthenticatedRefusal(error) && COORDINATION_REFUSALS.has(error.reason);
/** Any other 401 (a released one, a torn or late body, `account_changed`): the login is gone. */
const lostLogin = (error: unknown) => error instanceof ProjectReadError && error.status === 401 && !coordinationRefusal(error);
const capacityRefusal = (error: unknown) =>
  error instanceof ProjectReadError && error.status === 503 && error.category === "busy" && error.reason === "coordination_capacity";
const accountChanged = () => new ProjectReadError(401, "account_changed", "unauthenticated", "reauthenticate");
/** No session could be established and the read may not run unbound: retryable, never a lost login. */
const capacityExhausted = () => new ProjectReadError(0, "coordination_capacity", "unavailable", "retry");
/** The tab's binding was refused as stale twice, or no new one could replace a refused one: a later read may recover. */
const coordinationLost = () => new ProjectReadError(0, "coordination_lost", "unavailable", "retry");
/** The controller could not decide on the binding, or the tab's lifecycle request was busy: a later read may succeed. */
const coordinationUnavailable = () => new ProjectReadError(0, "coordination_unavailable", "unavailable", "retry");
/** A presentation the controller refuses for this request (purpose, grammar, listener): repeating it does not help. */
const coordinationRefused = () => localError("coordination_unavailable");
/** A renew failure that shows neither a stale binding nor a lost login: the adopted binding may be renewed again later. */
const transientRenewFailure = (error: unknown) => error instanceof ProjectReadError && error.status !== 401
  && (error.reason === "transport_failed" || error.retry === "retry" || error.category === "outcome_unknown");
/**
 * An account confirmation failure that shows neither a stale binding, a lost login nor another account: no answer
 * (its deadline is seen by the signal) or a retryable 503. A malformed or mismatched description keeps nothing.
 */
const transientConfirmFailure = (error: unknown) => error instanceof ProjectReadError
  && (error.reason === "transport_failed" || (error.status === 503 && error.retry === "retry"));

/**
 * `failure` with the effect `error` released, if any: a write's coordination refusal released after the effect
 * keeps it through the mapping. A read's refusal never carries an effect, so this leaves a read's failure as it is.
 */
function withEffect(failure: ProjectReadError, error: unknown): ProjectReadError {
  const effect = error instanceof ProjectReadError ? error.effect : null;
  return effect === null ? failure : new ProjectReadError(failure.status, failure.reason, failure.category, failure.retry, effect);
}

/** A write's failure before it was sent: a lifecycle request's effect, or a sibling's, is never the write's. */
function unsentFailure(error: unknown): unknown {
  return error instanceof ProjectReadError && error.effect !== null
    ? new ProjectReadError(error.status, error.reason, error.category, error.retry, "not_started") : error;
}

/** A failure as the read reports it: a coordination refusal never reaches the caller as a 401. */
function coordinationFailure(error: unknown): unknown {
  if (staleBinding(error)) return coordinationLost();
  if (coordinationRefusal(error)) return refusalFailure(error);
  return error;
}

/** A coordination refusal that does not show the binding stale: only the controller's own unavailability is retryable. */
function refusalFailure(error: unknown): ProjectReadError {
  return error instanceof ProjectReadError && error.reason === "coordination_unavailable" ? coordinationUnavailable() : coordinationRefused();
}

/** `coordination.open`: exactly `{}` and no presentation; the answer must carry the secret of the session it names. */
async function openCoordination(prepared: Prepared, signal: AbortSignal): Promise<CoordinationSecret> {
  const body = exact(await post(prepared, "coordination.open", {}, signal, { mutation: true }), ["sessionId", "secret", "expiresAt"]);
  if (!validCoordinationSecret(body.sessionId, body.secret)) throw malformed();
  canonicalInstant(body.expiresAt);
  return { sessionId: body.sessionId as string, secret: body.secret as string };
}

/** `coordination.renew` of an adopted binding: the answer must name the same session. */
async function renewCoordination(prepared: Prepared, binding: CoordinationSecret, signal: AbortSignal): Promise<void> {
  const body = exact(await post(prepared, "coordination.renew", {}, signal, { mutation: true, presentation: binding.secret }), ["sessionId", "expiresAt"]);
  if (body.sessionId !== binding.sessionId) throw mismatched();
  canonicalInstant(body.expiresAt);
}

/** The account the session cookie and the presented binding belong to must be the handle's. */
async function confirmAccount(prepared: Prepared, accountId: string | null, presentation: string, signal: AbortSignal): Promise<void> {
  const answer = await post(prepared, "session.describe", {}, signal, { presentation });
  if (parseDescription(answer, prepared.expected).actor.accountId !== accountId) throw accountChanged();
}

/**
 * The tab's one lifecycle request: renew an adopted binding (a stale one is
 * replaced by an open), or open. Nothing is repeated, also after a lost
 * answer; a renew that failed transiently keeps its binding for a later read,
 * and so does a renewed binding whose account confirmation failed transiently.
 * A newly opened session whose confirmation failed is neither kept nor used.
 * Only an open without any presentation may end in `capacity`: after a refused
 * renew it is `coordination_lost` for every waiter, so none of them reads
 * unbound. A stopped request (its deadline, an end or an interruption)
 * is a transport failure; the port reports an end or an interruption itself.
 */
function establisher(prepared: Prepared, port: CoordinationPort): CoordinationEstablish {
  return async ({ candidate, signal, retain }) => {
    try {
      let binding: CoordinationSecret | null = null;
      if (candidate) {
        try { await renewCoordination(prepared, candidate, signal); binding = candidate; } catch (error) {
          if (!staleBinding(error)) {
            // The port ignores this after an end or an interruption, which also stop the signal.
            if (signal.aborted || transientRenewFailure(error)) retain();
            throw error;
          }
        }
      }
      if (!binding) {
        try { binding = await openCoordination(prepared, signal); } catch (error) {
          if (capacityRefusal(error)) {
            if (candidate) throw coordinationLost();
            return { kind: "capacity" };
          }
          throw error;
        }
      }
      if (port.scope === "account") {
        try { await confirmAccount(prepared, port.accountId, binding.secret, signal); } catch (error) {
          // Only the renewed candidate is kept, for a later independent renew with this credential; never on a 401.
          const refused = error instanceof ProjectReadError && error.status === 401;
          if (binding === candidate && !refused && (signal.aborted || transientConfirmFailure(error))) retain();
          throw error;
        }
      }
      return { kind: "bound", binding };
    } catch (error) {
      if (signal.aborted) throw localError("transport_failed");
      throw error;
    }
  };
}

/** The port of a handle the read may use with this credential. */
function portFor(tab: TabCoordination, prepared: Prepared): CoordinationPort {
  const port = coordinationPort(tab);
  if (!port) throw localError("invalid_coordination");
  if (!port.live) throw localError("coordination_ended");
  if (SCOPE_CREDENTIAL[port.scope] !== prepared.kind) throw localError("coordination_scope_mismatch");
  if (port.scope === "account" && port.accountId === null) throw localError("invalid_coordination");
  return port;
}

/**
 * Runs one whole read with the tab's binding (`run` gets the secret to
 * present), or unbound without a handle. See the module comment for the
 * recovery rules; `run` is called at most twice, each time from scratch.
 * With `once` (a write) `run` is called at most once: a stale refusal of
 * what it sent discards the binding and is `coordination_lost`, and an end
 * of the handle after it succeeded keeps the effect `committed`. A
 * coordination refusal of what `run` sent keeps the effect it released; a
 * failure before `run` was called is `not_started` if it carries an effect.
 * With `required` (a claim write) the request is never unbound: a missing
 * handle is `coordination_required` and a capacity refusal is
 * `coordination_capacity`, in both cases before anything was sent.
 */
async function coordinated<T>(prepared: Prepared, tab: TabCoordination | undefined, signal: AbortSignal | undefined,
  run: (presentation: string | undefined) => Promise<T>, once = false, required = false): Promise<T> {
  if (tab === undefined) {
    if (required) throw localError("coordination_required");
    return run(undefined);
  }
  const port = portFor(tab, prepared);
  const establish = establisher(prepared, port);
  const credential = { headers: prepared.headers, credentials: prepared.credentials };
  /** Whether this read has presented a binding that was refused: from then on it is never unbound. */
  let presented = false;
  const settled = (value: T): T => {
    if (!port.live) throw once ? new ProjectReadError(0, "coordination_ended", null, null, "committed") : localError("coordination_ended");
    return value;
  };
  for (let attempt = 0; ; attempt++) {
    checkAborted(signal);
    let outcome: CoordinationOutcome;
    try { outcome = await port.acquire(credential, establish, signal); } catch (error) {
      if (signal?.aborted) throw error;
      if (error instanceof TabCoordinationEnded) throw localError("coordination_ended");
      if (!(error instanceof ProjectReadError)) throw coordinationUnavailable();
      // The bound describe of a new session presented it.
      if (staleBinding(error) && attempt === 0) { presented = true; continue; }
      // Nothing of a write was sent yet.
      throw once ? unsentFailure(coordinationFailure(error)) : coordinationFailure(error);
    }
    if (outcome.kind === "capacity") {
      if (presented) throw coordinationLost();
      // An account tab, or a tab that has held or adopted a binding, never reads unbound.
      if (required || port.scope === "account" || !outcome.unbound) throw capacityExhausted();
      try {
        return settled(await run(undefined));
      } catch (error) {
        if (lostLogin(error)) port.interrupt(error);
        throw error;
      }
    }
    const { binding } = outcome;
    try {
      return settled(await run(binding.secret));
    } catch (error) {
      if (staleBinding(error)) {
        port.discard(binding);
        presented = true;
        if (attempt === 0 && port.live && !once) continue;
        // A write refused at its final phase keeps the effect it released (`committed` after the commit).
        throw withEffect(port.live ? coordinationLost() : localError("coordination_ended"), error);
      }
      if (coordinationRefusal(error)) throw withEffect(refusalFailure(error), error);
      // A held lifecycle request never delays a sibling's lost login.
      if (lostLogin(error)) port.interrupt(error);
      throw error;
    }
  }
}

// Registrations ------------------------------------------------------------

const SUMMARY_KEYS = ["registrationId", "name", "port", "phase", "worktreePath", "claim", "mappingVersion"];

/** A registration the way the browser client reads it: the contract's summary plus the claim's pin when released. */
export type ListedRegistration = RegistrationSummary & {
  /** The worktree an active claim pins; present only for a claimed registration. Never a guess from the selected path. */
  claimWorktreePath?: string;
};

function parseSummary(value: unknown, extra: readonly string[] = [], optional: readonly string[] = []): { summary: ListedRegistration; raw: Record<string, unknown> } {
  const raw = exact(value, [...SUMMARY_KEYS, ...extra], [...optional, "claimWorktreePath"]);
  const summary: ListedRegistration = {
    registrationId: registrationIdOf(raw.registrationId), name: text(raw.name), port: port(raw.port),
    phase: oneOf(raw.phase, PHASES), worktreePath: nullableText(raw.worktreePath), claim: oneOf(raw.claim, CLAIMS),
    mappingVersion: mappingVersion(raw.mappingVersion),
  };
  // The pin belongs to an active claim and is a path the claim contract accepts.
  if (has(raw, "claimWorktreePath")) {
    if (summary.claim === "none" || !isClaimWorktreePath(raw.claimWorktreePath)) throw malformed();
    summary.claimWorktreePath = raw.claimWorktreePath;
  }
  return { raw, summary };
}

/** The worktree the registration's active claim pins, or null when none was released (never the selected path). */
export function claimWorktreePathOf(registration: RegistrationSummary): string | null {
  return (registration as ListedRegistration).claimWorktreePath ?? null;
}

/**
 * The caller's own claim on a registration, released by `project.status` detail (and by `project.list` for a
 * parentless registration, which has no status) to a holder of `claims:manage` (D3-4/D3-5). It is how a reloaded
 * tab finds the claim its coordination session holds: the claim's ID for `claim.renew` and `claim.release`, the
 * worktree it pins and its expiry.
 */
export interface OwnClaim { claimId: string; worktreePath: string; expiresAt: string }

/** The claim fields a detail entry, or a parentless list entry, carries beyond the summary. */
export interface ClaimFields {
  /** Present only for `claim: "own"`. */
  ownClaim?: OwnClaim;
  /** Present only for `claim: "other"`, to a caller that may force its release: the exact claim the caller saw. */
  forceReleaseClaimId?: string;
}

/** A `project.status` detail entry with the claim fields the controller releases to a claim holder or administrator. */
export type ClaimedRegistrationStatus = RegistrationStatus & ClaimFields & {
  /** The claim's pin, as on the summary. */
  claimWorktreePath?: string;
};

/** A registration read from `project.list` or compact `project.status`, which may carry the pin and, if parentless, the claim fields. */
export type ClaimedRegistration = ListedRegistration & ClaimFields;

/** A parentless registration's list entry: a detail entry without the launch command and the holder's identity. */
export type ParentlessRegistration = ClaimedRegistration & RegistrationPlacementFacts & RegistrationPlacementDetail;

/** Who holds a claim, as the detail form names it. */
const HOLDER_KINDS = ["human", "agent", "installation", "operator"] as const;

function parseOwnClaim(value: unknown): OwnClaim {
  const claim = exact(value, ["claimId", "worktreePath", "expiresAt"]);
  if (!isClaimId(claim.claimId) || !isClaimWorktreePath(claim.worktreePath)) throw malformed();
  return { claimId: claim.claimId, worktreePath: claim.worktreePath, expiresAt: canonicalInstant(claim.expiresAt) };
}

const FAILURE_CODES: readonly RegistrationFailure["code"][] = [
  "port_in_use", "missing_dev_script", "missing_dependency", "invalid_arguments", "missing_executable", "resource_limit", "startup_timeout", "process_exit", "unknown",
];
const PLACEMENT_KEYS = ["selectedWorktreePath", "startedAt", "managedServer", "failure"];

/** Where and since when a registration runs, and why it failed; full authority always receives the repository path. */
function parsePlacement(raw: Record<string, unknown>, phase: RegistrationPhase, fullAuthority: boolean): RegistrationPlacementFacts & RegistrationPlacementDetail {
  if ((raw.failure === null) === (phase === "failed")) throw malformed();
  const placement: RegistrationPlacementFacts & RegistrationPlacementDetail = {
    selectedWorktreePath: nullableText(raw.selectedWorktreePath), startedAt: raw.startedAt === null ? null : instant(raw.startedAt),
    managedServer: bool(raw.managedServer), failure: null,
  };
  if (raw.failure !== null) {
    const failure = exact(raw.failure, ["code"], ["details"]);
    placement.failure = { code: oneOf(failure.code, FAILURE_CODES), ...(has(failure, "details") ? { details: text(failure.details) } : {}) };
  }
  if (has(raw, "repositoryPath")) placement.repositoryPath = nonEmpty(raw.repositoryPath);
  else if (fullAuthority) throw mismatched();
  return placement;
}

function parseStatusRegistration(value: unknown, fullAuthority: boolean): ClaimedRegistrationStatus {
  const { summary, raw } = parseSummary(value, PLACEMENT_KEYS, ["repositoryPath", "launch", "claimHolder", "ownClaim", "forceReleaseClaimId"]);
  const detail: ClaimedRegistrationStatus = { ...summary, ...parsePlacement(raw, summary.phase, fullAuthority) };
  // Full authority holds config:read and claims:manage everywhere, so its gated fields are always released.
  if (has(raw, "launch")) {
    const launch = exact(raw.launch, ["executable", "args"]);
    detail.launch = { executable: text(launch.executable), args: array(launch.args, Number.MAX_SAFE_INTEGER).map(text) };
  } else if (fullAuthority) throw mismatched();
  // A holder is released only for an active claim.
  if (has(raw, "claimHolder")) {
    if (summary.claim === "none") throw malformed();
    const holder = exact(raw.claimHolder, ["kind", "accountId"]);
    // The contract's `ClaimHolder` lists every kind the controller names; the closed list above is the browser's own check.
    detail.claimHolder = {
      kind: oneOf<string>(holder.kind, HOLDER_KINDS) as ClaimHolder["kind"], accountId: holder.accountId === null ? null : accountIdOf(holder.accountId),
    };
  } else if (fullAuthority && summary.claim !== "none") throw mismatched();
  parseClaimFields(summary, raw, detail);
  return detail;
}

/**
 * The own claim belongs to an own relation and the force target to another's claim; nothing else carries either.
 * A controller that does not release them yet is not an error: the dashboard then offers no renew, release or force.
 */
function parseClaimFields(summary: ListedRegistration, raw: Record<string, unknown>, target: ClaimFields): void {
  if (has(raw, "ownClaim")) {
    if (summary.claim !== "own") throw malformed();
    target.ownClaim = parseOwnClaim(raw.ownClaim);
  }
  if (has(raw, "forceReleaseClaimId")) {
    if (summary.claim !== "other" || !isClaimId(raw.forceReleaseClaimId)) throw malformed();
    target.forceReleaseClaimId = raw.forceReleaseClaimId;
  }
}

/** A parentless list entry carries the claim and placement of a detail entry, which it has no status to carry. */
function parseParentlessRegistration(value: unknown): ParentlessRegistration {
  const { summary, raw } = parseSummary(value, PLACEMENT_KEYS, ["repositoryPath", "ownClaim", "forceReleaseClaimId"]);
  const entry: ParentlessRegistration = { ...summary, ...parsePlacement(raw, summary.phase, true) };
  parseClaimFields(summary, raw, entry);
  return entry;
}

// project.list ---------------------------------------------------------------

const LIST_ITEM_KEYS = ["projectId", "name", "status", "registrations", "registrationsTruncated"];

/** One validated page. `key` is the controller's stable item key (`p:<project>` or `r:<registration>`), by which pages are ordered. */
function parseListPage(value: unknown, limit: number, fullAuthority: boolean): { items: { key: string; item: ProjectListItem }[]; nextCursor: string | null } {
  const body = exact(value, ["items", "nextCursor"]);
  const items = array(body.items, limit).map(entry => {
    const raw = exact(entry, LIST_ITEM_KEYS);
    // Only a parentless registration carries claim fields in the list: it has no `project.status` to read them from.
    const registrations = array(raw.registrations, MAX_PROJECT_REGISTRATIONS)
      .map(registration => (raw.projectId === null ? parseParentlessRegistration(registration) : parseSummary(registration).summary));
    ascending(registrations.map(registration => registration.registrationId));
    const truncated = bool(raw.registrationsTruncated);
    registrationBound(registrations, truncated);
    const name = text(raw.name);
    if (raw.projectId === null) {
      // A parentless registration is released to full authority only, as its own item named after it.
      if (!fullAuthority) throw mismatched();
      if (raw.status !== null || registrations.length !== 1 || truncated || registrations[0]!.name !== name) throw malformed();
      return { key: `r:${registrations[0]!.registrationId}`, item: { projectId: null, name, status: null, registrations, registrationsTruncated: false } };
    }
    const id = projectIdOf(raw.projectId);
    return { key: `p:${id}`, item: { projectId: id, name, status: oneOf(raw.status, ["active", "archived"] as const), registrations, registrationsTruncated: truncated } };
  });
  const cursor = body.nextCursor;
  if (cursor === null) return { items, nextCursor: null };
  // A cursor follows only a full page; the controller accepts nothing longer back.
  if (typeof cursor !== "string" || cursor.length < 1 || cursor.length > MAX_CURSOR_LENGTH || items.length !== limit) throw malformed();
  return { items, nextCursor: cursor };
}

/**
 * Every project the credential may read, and for full authority every
 * parentless registration, across all pages. Pages must arrive in the
 * controller's key order without a repeated item, registration or cursor, and
 * within the catalogue's bounds; a page the transport refuses as too large is
 * asked for again, at the same cursor, with half the page size.
 */
export async function listAllProjects(credential: ProjectReadCredential, signal?: AbortSignal, tab?: TabCoordination): Promise<ProjectListItem[]> {
  const prepared = prepare(credential);
  return coordinated(prepared, tab, signal, presentation => listPages(prepared, signal, presentation));
}

/** Every page from the first, each one presenting `presentation` when given. */
async function listPages(prepared: Prepared, signal: AbortSignal | undefined, presentation: string | undefined): Promise<ProjectListItem[]> {
  const options = presentation === undefined ? {} : { presentation };
  const result: ProjectListItem[] = [];
  const cursors = new Set<string>();
  const registrations = new Set<string>();
  let previous: string | null = null, projects = 0, cursor: string | null = null, limit = MAX_PAGE_SIZE;
  for (let requests = 0; ; requests++) {
    if (requests >= MAX_LIST_REQUESTS) throw localError("too_many_pages");
    let answer: unknown;
    try {
      answer = await post(prepared, "project.list", cursor === null ? { limit } : { limit, cursor }, signal, options);
    } catch (error) {
      if (error instanceof ProjectReadError && error.category === "payload_too_large" && error.reason === "response_too_large" && limit > 1) {
        limit = Math.max(1, Math.floor(limit / 2));
        continue;
      }
      throw error;
    }
    const page = parseListPage(answer, limit, prepared.expected.fullAuthority);
    for (const { key, item } of page.items) {
      if (previous !== null && !(previous < key)) throw malformed();
      previous = key;
      if (item.projectId !== null && ++projects > MAX_CATALOG_PROJECTS) throw localError("too_many_projects");
      for (const registration of item.registrations) {
        if (registrations.has(registration.registrationId)) throw malformed();
        registrations.add(registration.registrationId);
      }
      if (registrations.size > MAX_CATALOG_REGISTRATIONS || result.length >= MAX_LIST_ITEMS) throw localError("too_many_projects");
      result.push(item);
    }
    if (page.nextCursor === null) return result;
    if (cursors.has(page.nextCursor)) throw malformed();
    cursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}

// project.status -------------------------------------------------------------

const STATUS_KEYS = ["projectId", "name", "status", "revision", "writable", "compact", "registrations", "registrationsTruncated"];

/** The project's workers by worker ID, which only the detailed form names. */
function parseWorkers(value: unknown, compact: boolean): ProjectWorker[] {
  if (compact) throw mismatched();
  const workers = array(value, PROJECT_MAX_WORKERS).map(entry => {
    const parsed = projectWorkerSchema.safeParse(entry);
    if (!parsed.success) throw malformed();
    return parsed.data;
  });
  ascending(workers.map(({ workerId }) => workerId));
  return workers;
}

function requestedProject(value: string): ProjectId {
  try { return parseProjectId(value); } catch { throw localError("invalid_project_id"); }
}

/** One validated `project.status` page of the requested project and form. */
function parseStatusPage(value: unknown, requested: ProjectId, compact: boolean, fullAuthority: boolean): ProjectStatusResult {
  const body = exact(value, STATUS_KEYS, ["workers"]);
  if (projectIdOf(body.projectId) !== requested) throw mismatched();
  if (body.compact !== compact) throw mismatched();
  const revision = body.revision;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) throw malformed();
  const writable = bool(body.writable);
  // Full authority holds knowledge:write everywhere.
  if (fullAuthority && !writable) throw mismatched();
  const registrations: Array<RegistrationStatus | RegistrationSummary> = array(body.registrations, MAX_PROJECT_REGISTRATIONS)
    .map(entry => (compact ? parseSummary(entry).summary : parseStatusRegistration(entry, fullAuthority)));
  ascending(registrations.map(registration => registration.registrationId));
  const truncated = bool(body.registrationsTruncated);
  registrationBound(registrations, truncated);
  return {
    projectId: requested, name: text(body.name), status: oneOf(body.status, ["active", "archived"] as const), revision, writable,
    compact, registrations, registrationsTruncated: truncated, ...(has(body, "workers") ? { workers: parseWorkers(body.workers, compact) } : {}),
  };
}

/** The request of the first page: no anchor. The detail form keeps the request `projectStatus` always sent. */
const firstStatusPage = (requested: ProjectId, compact: boolean) => ({ projectId: requested, compact });

/** Every page from the first, each one presenting `presentation` when given; see the module comment. */
async function statusPages(prepared: Prepared, requested: ProjectId, compact: boolean, signal: AbortSignal | undefined,
  presentation: string | undefined): Promise<ProjectStatusResult> {
  const options = presentation === undefined ? {} : { presentation };
  const registrations: Array<RegistrationStatus | RegistrationSummary> = [];
  let first: ProjectStatusResult | null = null;
  let after: RegistrationId | null = null;
  for (let pages = 0; ; pages++) {
    if (pages >= MAX_STATUS_PAGES) throw localError("too_many_registrations");
    const input = after === null ? firstStatusPage(requested, compact) : { projectId: requested, compact, afterRegistrationId: after };
    const page = parseStatusPage(await post(prepared, "project.status", input, signal, options), requested, compact, prepared.expected.fullAuthority);
    const head: ProjectStatusResult = first ?? page;
    if (page.name !== head.name || page.status !== head.status || page.revision !== head.revision || page.writable !== head.writable) {
      throw localError("project_changed");
    }
    first = head;
    for (const registration of page.registrations) {
      // Strictly after the anchor and every earlier entry: the keyset is exclusive and ascending.
      if (after !== null && !(after < registration.registrationId)) throw malformed();
      after = registration.registrationId;
      registrations.push(registration);
    }
    if (registrations.length > MAX_CATALOG_REGISTRATIONS) throw localError("too_many_registrations");
    if (!page.registrationsTruncated) {
      return {
        projectId: requested, name: head.name, status: head.status, revision: head.revision, writable: head.writable, compact,
        registrations, registrationsTruncated: false, ...(head.workers === undefined ? {} : { workers: head.workers }),
      };
    }
  }
}

/**
 * Every registration of one project the credential may read, in registration
 * ID order: detail entries by default, summary entries with `compact`. See the
 * module comment for the paging rules; `registrationsTruncated` is always
 * false.
 */
export async function projectRegistrations(credential: ProjectReadCredential, projectId: string,
  options: { compact?: boolean; signal?: AbortSignal; tab?: TabCoordination } = {}): Promise<ProjectStatusResult> {
  const prepared = prepare(credential);
  const requested = requestedProject(projectId);
  const { compact, signal, tab } = options;
  if (compact !== undefined && typeof compact !== "boolean") throw localError("invalid_input");
  return coordinated(prepared, tab, signal, presentation => statusPages(prepared, requested, compact === true, signal, presentation));
}

/** The detailed status of one project with every registration; never compact. */
export async function projectStatus(credential: ProjectReadCredential, projectId: string, signal?: AbortSignal, tab?: TabCoordination): Promise<ProjectStatusDetail> {
  const options: { compact: false; signal?: AbortSignal; tab?: TabCoordination } = { compact: false };
  if (signal !== undefined) options.signal = signal;
  if (tab !== undefined) options.tab = tab;
  return await projectRegistrations(credential, projectId, options) as unknown as ProjectStatusDetail;
}

/**
 * The header of one project from its first detailed `project.status` page
 * alone, checked as the paged read checks that page; never a further page.
 * See the module comment.
 */
export async function projectHeader(credential: ProjectReadCredential, projectId: string, signal?: AbortSignal, tab?: TabCoordination): Promise<ProjectStatusHeader> {
  const prepared = prepare(credential);
  const requested = requestedProject(projectId);
  return coordinated(prepared, tab, signal, async presentation => {
    const page = parseStatusPage(
      await post(prepared, "project.status", firstStatusPage(requested, false), signal, presentation === undefined ? {} : { presentation }),
      requested, false, prepared.expected.fullAuthority);
    return { projectId: page.projectId, name: page.name, status: page.status, revision: page.revision, writable: page.writable };
  });
}

/**
 * The workers of one project from its first detailed `project.status` page alone; null when the session may not see
 * them, which takes `tests:run` there.
 */
export async function projectWorkers(credential: ProjectReadCredential, projectId: string, signal?: AbortSignal, tab?: TabCoordination): Promise<ProjectWorker[] | null> {
  const prepared = prepare(credential);
  const requested = requestedProject(projectId);
  return coordinated(prepared, tab, signal, async presentation => parseStatusPage(
    await post(prepared, "project.status", firstStatusPage(requested, false), signal, presentation === undefined ? {} : { presentation }),
    requested, false, prepared.expected.fullAuthority).workers ?? null);
}

// project.worktrees ----------------------------------------------------------

const WORKTREE_KEYS = ["path", "branch", "head", "shortHead", "detached", "locked", "prunable", "dirty"];

const INSIGHT_KEYS = ["lastCommitAt", "merged", "mergedInto", "isDefaultBranch", "lastLaunchedAt"];
const nullableBool = (value: unknown): boolean | null => (value === null ? null : bool(value));
const nullableInstant = (value: unknown): string | null => (value === null ? null : instant(value));

function parseInsights(value: unknown): WorktreeInsights {
  const raw = exact(value, INSIGHT_KEYS);
  return {
    lastCommitAt: nullableInstant(raw.lastCommitAt), merged: nullableBool(raw.merged), mergedInto: nullableText(raw.mergedInto),
    isDefaultBranch: nullableBool(raw.isDefaultBranch), lastLaunchedAt: nullableInstant(raw.lastLaunchedAt),
  };
}

/** Every tree carries its insights when the call asked for them, and none otherwise. */
function parseWorktree(value: unknown, insights: boolean): DiscoveredWorktree {
  const raw = exact(value, insights ? [...WORKTREE_KEYS, "insights"] : WORKTREE_KEYS);
  const head = nonEmpty(raw.head), shortHead = nonEmpty(raw.shortHead);
  if (!head.startsWith(shortHead)) throw malformed();
  return {
    path: nonEmpty(raw.path), branch: nullableText(raw.branch), head, shortHead, detached: bool(raw.detached), locked: bool(raw.locked),
    prunable: bool(raw.prunable), dirty: nullableBool(raw.dirty), ...(insights ? { insights: parseInsights(raw.insights) } : {}),
  };
}

function parseWorktrees(value: unknown, requested: { projectId: ProjectId } | { registrationId: RegistrationId }, insights: boolean): ProjectWorktreesResult {
  const body = exact(value, ["projectId", "registrations", "registrationsTruncated"]);
  const parent = body.projectId === null && "registrationId" in requested ? null : projectIdOf(body.projectId);
  if ("projectId" in requested && parent !== requested.projectId) throw mismatched();
  let released = 0;
  const registrations = array(body.registrations, MAX_PROJECT_REGISTRATIONS).map((entry): RegistrationWorktrees => {
    const raw = exact(entry, ["registrationId", "discovery", "worktrees", "worktreesTruncated"]);
    const discovery = oneOf(raw.discovery, ["complete", "partial", "unavailable"] as const);
    const worktrees = array(raw.worktrees, MAX_PROJECT_WORKTREES).map(tree => parseWorktree(tree, insights));
    const truncated = bool(raw.worktreesTruncated);
    // Nothing about a failed listing is released; a complete one has every status.
    if (discovery === "unavailable" && (worktrees.length || truncated)) throw malformed();
    if (discovery === "complete" && worktrees.some(tree => tree.dirty === null)) throw malformed();
    ascending([...worktrees.map(tree => tree.path)].sort());
    released += worktrees.length;
    if (released > MAX_PROJECT_WORKTREES) throw malformed();
    return { registrationId: registrationIdOf(raw.registrationId), discovery, worktrees, worktreesTruncated: truncated };
  });
  ascending(registrations.map(registration => registration.registrationId));
  const truncated = bool(body.registrationsTruncated);
  registrationBound(registrations, truncated);
  if ("registrationId" in requested && (truncated || registrations.length !== 1 || registrations[0].registrationId !== requested.registrationId)) throw mismatched();
  return { projectId: parent, registrations, registrationsTruncated: truncated };
}

/** The discovered worktrees of one project's registrations; every call discovers. */
export async function projectWorktrees(credential: ProjectReadCredential, projectId: string, signal?: AbortSignal, tab?: TabCoordination): Promise<ProjectWorktreesResult> {
  const prepared = prepare(credential);
  const requested = requestedProject(projectId);
  return coordinated(prepared, tab, signal, async presentation => parseWorktrees(
    await post(prepared, "project.worktrees", { projectId: requested }, signal, presentation === undefined ? {} : { presentation }), { projectId: requested }, false));
}

/**
 * One page of one registration's worktrees with the insights that decide whether a tree may be cleaned up, in Git's
 * order and after `after` when given. It also reaches a parentless registration. Every call discovers.
 */
export async function registrationWorktrees(credential: ProjectReadCredential, registrationId: string,
  options: { after?: string; signal?: AbortSignal; tab?: TabCoordination } = {}): Promise<RegistrationWorktrees> {
  const { after, signal, tab } = options;
  const prepared = prepare(credential);
  let requested: RegistrationId;
  try { requested = parseRegistrationId(registrationId); } catch { throw localError("invalid_registration_id"); }
  const input = { registrationId: requested, insights: true, ...(after === undefined ? {} : { afterWorktreePath: after }) };
  return coordinated(prepared, tab, signal, async presentation => parseWorktrees(
    await post(prepared, "project.worktrees", input, signal, presentation === undefined ? {} : { presentation }), { registrationId: requested }, true).registrations[0]);
}

// Knowledge ---------------------------------------------------------------------

/** The Knowledge operations of the operations surface: the 26 content operations, thread creation and the five attachment operations. */
export type KnowledgeOperationName = KnowledgeContentName | "create_thread" | KnowledgeAttachmentName;
type KnowledgeOperationId = `knowledge.${KnowledgeOperationName}`;

const KNOWLEDGE_OPERATIONS: ReadonlySet<string> = new Set<string>([...knowledgeContentNames, "create_thread", ...knowledgeAttachmentNames]);
/** The runner's idempotency key grammar. */
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;
/** The API listener's request ceilings: the default, and the one of a retained Knowledge write. */
const KNOWLEDGE_READ_BODY_BYTES = 64 * 1024;
const KNOWLEDGE_WRITE_BODY_BYTES = 256 * 1024;
const THREAD_KEYS = ["id", "projectId", "title", "body", "revision", "createdBy", "createdAt", "updatedAt"];

/** Own names of the closed list only. */
export function isKnowledgeOperationName(name: unknown): name is KnowledgeOperationName {
  return typeof name === "string" && KNOWLEDGE_OPERATIONS.has(name);
}

/** Whether the operation is a retained write, which takes an idempotency key. */
export function isKnowledgeWrite(name: KnowledgeOperationName): boolean {
  if (!isKnowledgeOperationName(name)) throw new TypeError("Unknown Knowledge operation.");
  if (isKnowledgeAttachmentName(name)) return isKnowledgeAttachmentWrite(name);
  return name === "create_thread" || isKnowledgeContentWrite(name);
}

/** A plain JSON object (never an array) as the caller gave it. */
function plainInput(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw localError("invalid_input");
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw localError("invalid_input");
  return value as Record<string, unknown>;
}

/**
 * A write failure the controller did not classify, after the request was sent: its effect is unknown. That
 * is no usable answer (status 0) and every refusal without a released error (`malformed_error`), whatever
 * its status: a torn or rewritten 4xx may follow the commit as well as precede it. A 401 among them stays a
 * 401, so the lost login is still reported. A released refusal keeps its own effect (null at a boundary).
 */
function sentWriteFailure(error: unknown): unknown {
  if (!(error instanceof ProjectReadError) || error.effect !== null) return error;
  if (error.status === 0 || error.reason === "malformed_error") {
    return new ProjectReadError(error.status, error.reason, error.category, error.retry, "unknown");
  }
  return error;
}

/** A read's answer: a JSON object, never an array; the caller owns its shape. */
function objectAnswer(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw malformed();
  return value as Record<string, unknown>;
}

/**
 * `knowledge.create_thread` answers `{ thread }` about the requested project, with the title and body of `sent`
 * (the parsed JSON of the body sent); the copy is returned as `{ value }`.
 */
function parseCreatedThread(value: unknown, requested: ProjectId, sent: unknown): { value: KnowledgeThreadDto } {
  const thread = exact(exact(value, ["thread"]).thread, THREAD_KEYS);
  if (projectIdOf(thread.projectId) !== requested) throw mismatched();
  if (thread.revision !== 1) throw malformed();
  const copy: KnowledgeThreadDto = {
    id: nonEmpty(thread.id), projectId: requested, title: text(thread.title), body: text(thread.body), revision: 1,
    createdBy: nonEmpty(thread.createdBy), createdAt: instant(thread.createdAt), updatedAt: instant(thread.updatedAt),
  };
  if (!knowledgeThreadContentConfirms(sent, copy)) throw mismatched();
  return { value: copy };
}

/** The parsed attachment request of `sent`, or `invalid_input`: nothing the shared contract refuses is sent. */
function attachmentRequest(name: KnowledgeAttachmentName, sent: unknown): KnowledgeAttachmentRequest {
  try { return parseKnowledgeAttachment(name, sent); } catch { throw localError("invalid_input"); }
}

/** The checked copy of an attachment answer for `request`, or the fault it names. */
function attachmentAnswer(request: KnowledgeAttachmentRequest | null, answer: unknown): object {
  if (request === null) throw malformed();
  const verdict = knowledgeAttachmentAnswer(request, answer);
  if ("fault" in verdict) throw verdict.fault === "mismatched_response" ? mismatched() : malformed();
  return verdict.value;
}

/**
 * One Knowledge operation on the operations surface: `name` from the closed
 * list, `input` its raw input (it must name a valid `projectId` and never
 * carry `idempotencyKey`), and for a write exactly one idempotency key in
 * the runner's grammar (a read takes none). Resolves with the answer's JSON
 * object; a content write answers `{ value }` once its value confirms the
 * request, and thread creation is returned as `{ value: thread }`. An
 * attachment operation resolves with the checked copy of its answer, an
 * upload as `{ value }`. With `tab` the request presents the tab's binding
 * under the rules of the module comment.
 */
export async function knowledgeOperation(credential: ProjectReadCredential, name: KnowledgeOperationName, input: object,
  options: { signal?: AbortSignal; tab?: TabCoordination; idempotencyKey?: string } = {}): Promise<object> {
  const prepared = prepare(credential);
  if (!isKnowledgeOperationName(name)) throw localError("unknown_operation");
  const raw = plainInput(input);
  if (Object.prototype.hasOwnProperty.call(raw, "idempotencyKey")) throw localError("invalid_input");
  const requested = requestedProject(typeof raw.projectId === "string" ? raw.projectId : "");
  const write = isKnowledgeWrite(name);
  const key = options.idempotencyKey;
  if (write ? typeof key !== "string" || !IDEMPOTENCY_KEY.test(key) : key !== undefined) throw localError("invalid_idempotency_key");
  let serialized: string;
  // The parsed body as sent: an answer is confirmed against it, never against `raw`, which the caller may change.
  let sent: unknown;
  try { serialized = JSON.stringify(raw); sent = JSON.parse(serialized); } catch { throw localError("invalid_input"); }
  // An attachment operation has its own bounds (D3-2c); every other operation keeps the listener's.
  const requestBytes = isKnowledgeAttachmentName(name) ? knowledgeAttachmentRequestBytes(name) : write ? KNOWLEDGE_WRITE_BODY_BYTES : KNOWLEDGE_READ_BODY_BYTES;
  if (new TextEncoder().encode(serialized).byteLength > requestBytes) throw localError("request_too_large");
  const parsedAttachment = isKnowledgeAttachmentName(name) ? attachmentRequest(name, sent) : null;
  const responseBytes = isKnowledgeAttachmentName(name) ? knowledgeAttachmentResponseBytes(name) : undefined;
  const { signal, tab } = options;
  return coordinated(prepared, tab, signal, async presentation => {
    try {
      const answer = await post(prepared, `knowledge.${name}`, raw, signal, {
        ...(presentation === undefined ? {} : { presentation }), ...(write ? { mutation: true, idempotencyKey: key } : {}), serialized,
        ...(responseBytes === undefined ? {} : { responseBytes }),
      });
      if (isKnowledgeAttachmentName(name)) return attachmentAnswer(parsedAttachment, answer);
      if (name === "create_thread") return parseCreatedThread(answer, requested, sent);
      if (!write) return objectAnswer(answer);
      const body = exact(answer, ["value"]);
      const fault = knowledgeWriteConfirmationFault(name, sent, requested, objectAnswer(body.value));
      if (fault !== null) throw fault === "mismatched_response" ? mismatched() : malformed();
      return body;
    } catch (error) {
      throw write ? sentWriteFailure(error) : error;
    }
  }, write);
}

// Project mutations ---------------------------------------------------------------

/** The API listener's request ceilings: the one of create and attach, and the default. */
const PROJECT_REGISTRATION_BODY_BYTES = 256 * 1024;
const PROJECT_MUTATION_BODY_BYTES = 64 * 1024;

/** Own names of the six mutations only. */
export function isProjectMutationId(operation: unknown): operation is ProjectMutationId {
  return typeof operation === "string" && (projectMutationIds as readonly string[]).includes(operation);
}

/** The checked copy of a mutation's success for the parsed body sent, or the fault it names. */
function mutationAnswer<N extends ProjectMutationId>(operation: N, request: ProjectMutationInput<N>, answer: unknown): ProjectMutationResults[N] {
  try { return parseProjectMutationResult(operation, request, answer); } catch (error) {
    throw error instanceof ProjectMutationResultError && error.fault === "mismatched_result" ? mismatched() : malformed();
  }
}

/**
 * One project or registration mutation on the operations surface: `operation`
 * one of the six, `input` its raw input (never carrying `idempotencyKey`), and
 * at most one idempotency key in the runner's grammar. Resolves with the
 * checked copy of the result; sends at most one request. With `tab` the
 * request presents the tab's binding under the rules of the module comment.
 */
export async function projectMutation<N extends ProjectMutationId>(credential: ProjectReadCredential, operation: N, input: object,
  options: { idempotencyKey?: string; signal?: AbortSignal; tab?: TabCoordination } = {}): Promise<ProjectMutationResults[N]> {
  const prepared = prepare(credential);
  if (!isProjectMutationId(operation)) throw localError("unknown_operation");
  const raw = plainInput(input);
  if (Object.prototype.hasOwnProperty.call(raw, "idempotencyKey")) throw localError("invalid_input");
  const { idempotencyKey: key, signal, tab } = options;
  if (key !== undefined && (typeof key !== "string" || !IDEMPOTENCY_KEY.test(key))) throw localError("invalid_idempotency_key");
  let serialized: string;
  // The parsed body as sent: the answer is confirmed against it, never against `raw`, which the caller may change.
  let request: ProjectMutationInput<N>;
  try { serialized = JSON.stringify(raw); request = parseProjectMutation(operation, JSON.parse(serialized)); } catch { throw localError("invalid_input"); }
  const requestBytes = operation === "project.create" || operation === "registration.attach" ? PROJECT_REGISTRATION_BODY_BYTES : PROJECT_MUTATION_BODY_BYTES;
  if (new TextEncoder().encode(serialized).byteLength > requestBytes) throw localError("request_too_large");
  return coordinated(prepared, tab, signal, async presentation => {
    try {
      const answer = await post(prepared, operation, raw, signal, {
        ...(presentation === undefined ? {} : { presentation }), mutation: true, ...(key === undefined ? {} : { idempotencyKey: key }), serialized,
      });
      return mutationAnswer(operation, request, answer);
    } catch (error) {
      throw sentWriteFailure(error);
    }
  }, true);
}

// Claims (D3-4) ---------------------------------------------------------------

/** Own names of the four claim operations only. */
export function isClaimOperationId(operation: unknown): operation is ClaimOperationId {
  return typeof operation === "string" && (claimOperationIds as readonly string[]).includes(operation);
}

/** The checked copy of a claim success for the parsed request, or the fault it names. */
function claimAnswer<N extends ClaimOperationId>(operation: N, request: ClaimInput<N>, answer: unknown): ClaimResults[N] {
  try { return parseClaimResult(operation, request, answer); } catch (error) {
    throw error instanceof ClaimResultError && error.reason === "mismatched_result" ? mismatched() : malformed();
  }
}

/**
 * One claim operation on the operations surface: `claim.acquire`, `claim.renew`,
 * `claim.release` or `claim.force_release`, as `POST /api/operations/<id>`
 * under the same credential, bounds, single send and idempotency key rules as
 * a project mutation. The input must pass the shared `parseClaimInput` and
 * never carries `idempotencyKey`. The three operations of the holder need a
 * live coordination session (`liveSession`): they are never sent unbound, so a
 * missing handle is `coordination_required` and a capacity refusal of the
 * tab's session is `coordination_capacity`, both before anything is sent.
 * `claim.force_release` needs no session of its own and, as a human act of
 * the dashboard, may be sent unbound after a capacity refusal. A success is
 * delivered only as the checked copy of `parseClaimResult` for the parsed
 * request; any other 200 answer is `malformed_response` or
 * `mismatched_response` with the effect `unknown`, as is an unclassified
 * failure after sending.
 */
export async function claimOperation<N extends ClaimOperationId>(credential: ProjectReadCredential, operation: N, input: object,
  options: { idempotencyKey?: string; signal?: AbortSignal; tab?: TabCoordination } = {}): Promise<ClaimResults[N]> {
  const prepared = prepare(credential);
  if (!isClaimOperationId(operation)) throw localError("unknown_operation");
  const raw = plainInput(input);
  if (Object.prototype.hasOwnProperty.call(raw, "idempotencyKey")) throw localError("invalid_input");
  const { idempotencyKey: key, signal, tab } = options;
  if (key !== undefined && (typeof key !== "string" || !IDEMPOTENCY_KEY.test(key))) throw localError("invalid_idempotency_key");
  let serialized: string;
  // The parsed body as sent: the answer is confirmed against it, never against `raw`, which the caller may change.
  let request: ClaimInput<N>;
  try { serialized = JSON.stringify(raw); request = parseClaimInput(operation, JSON.parse(serialized)); } catch { throw localError("invalid_input"); }
  if (new TextEncoder().encode(serialized).byteLength > PROJECT_MUTATION_BODY_BYTES) throw localError("request_too_large");
  const sessionBound = operation !== "claim.force_release";
  return coordinated(prepared, tab, signal, async presentation => {
    try {
      const answer = await post(prepared, operation, raw, signal, {
        ...(presentation === undefined ? {} : { presentation }), mutation: true, ...(key === undefined ? {} : { idempotencyKey: key }), serialized,
      });
      return claimAnswer(operation, request, answer);
    } catch (error) {
      throw sentWriteFailure(error);
    }
  }, true, sessionBound);
}

// Runtime lifecycle (D3-5) ----------------------------------------------------

/** Own names of the five runtime mutations only. */
export function isRuntimeMutationId(operation: unknown): operation is RuntimeMutationId {
  return typeof operation === "string" && (runtimeMutationIds as readonly string[]).includes(operation);
}

/** The checked copy of a runtime success for the parsed request, or the fault it names. */
function runtimeAnswer<N extends RuntimeOperationId>(operation: N, request: RuntimeInput<N>, answer: unknown): RuntimeResults[N] {
  try { return parseRuntimeResult(operation, request, answer); } catch (error) {
    throw error instanceof RuntimeResultError && error.reason === "mismatched_result" ? mismatched() : malformed();
  }
}

/**
 * One runtime lifecycle mutation (`runtime.start`, `runtime.restart`,
 * `runtime.stop`, `runtime.switch` or `runtime.force_stop`) on the operations
 * surface, under the same credential, bounds, single send and idempotency key
 * rules as a project mutation. The input must pass the shared
 * `parseRuntimeInput`. A claim is never acquired or required by it: it only
 * respects a claim another session holds, which the controller refuses as
 * `claim_held`. The request presents the tab's binding when it has one. A
 * success is delivered only as the checked copy of `parseRuntimeResult` for
 * the parsed request; any other 200 answer is `malformed_response` or
 * `mismatched_response` with the effect `unknown`, as is an unclassified
 * failure after sending. A receipt whose outcome is `failed` is a success of
 * the request: the caller reads its `error` code.
 */
export async function runtimeOperation<N extends RuntimeMutationId>(credential: ProjectReadCredential, operation: N, input: object,
  options: { idempotencyKey?: string; signal?: AbortSignal; tab?: TabCoordination } = {}): Promise<RuntimeResults[N]> {
  const prepared = prepare(credential);
  if (!isRuntimeMutationId(operation)) throw localError("unknown_operation");
  const raw = plainInput(input);
  if (Object.prototype.hasOwnProperty.call(raw, "idempotencyKey")) throw localError("invalid_input");
  const { idempotencyKey: key, signal, tab } = options;
  if (key !== undefined && (typeof key !== "string" || !IDEMPOTENCY_KEY.test(key))) throw localError("invalid_idempotency_key");
  let serialized: string;
  let request: RuntimeInput<N>;
  try { serialized = JSON.stringify(raw); request = parseRuntimeInput(operation, JSON.parse(serialized)); } catch { throw localError("invalid_input"); }
  if (new TextEncoder().encode(serialized).byteLength > PROJECT_MUTATION_BODY_BYTES) throw localError("request_too_large");
  return coordinated(prepared, tab, signal, async presentation => {
    try {
      const answer = await post(prepared, operation, raw, signal, {
        ...(presentation === undefined ? {} : { presentation }), mutation: true, ...(key === undefined ? {} : { idempotencyKey: key }), serialized,
      });
      return runtimeAnswer(operation, request, answer);
    } catch (error) {
      throw sentWriteFailure(error);
    }
  }, true);
}

/**
 * The answer bound of `runtime.metrics` alone: a page of 100 registrations with a full 120-point history exceeds the
 * transport's 256 KiB, while the controller sends up to 1 MiB. No other operation's bound changes.
 */
const METRICS_RESPONSE_BYTES = 1024 * 1024;

/** Most `runtime.metrics` pages one read follows: every page but the last is full, so 5,000 registrations at 100 each. */
const MAX_METRICS_PAGES = 60;

/**
 * Every registration's resource sample (`runtime.metrics`), across all pages, as `POST /api/operations/runtime.metrics`
 * under the credential and, with `tab`, the tab's binding like any read. Pages follow the cursor each one returned,
 * never repeating a cursor or a registration, and a page the transport refuses as too large is asked for again, at the
 * same cursor, with half the page size. The answer is delivered only as the checked copy `parseRuntimeResult` gives.
 */
export async function runtimeMetrics(credential: ProjectReadCredential, options: { signal?: AbortSignal; tab?: TabCoordination } = {}): Promise<RuntimeMetricsItem[]> {
  const prepared = prepare(credential);
  const { signal, tab } = options;
  return coordinated(prepared, tab, signal, async presentation => {
    const result: RuntimeMetricsItem[] = [];
    const seen = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | null = null, limit = MAX_PAGE_SIZE;
    for (let pages = 0; ; pages++) {
      if (pages >= MAX_METRICS_PAGES + 8) throw localError("too_many_pages");
      const request: RuntimeInput<"runtime.metrics"> = { limit, cursor };
      let answer: unknown;
      try {
        // Each page is a large request: it takes one of the page's large slots, ahead of bulk structure reads.
        answer = await pageLargeRequests.run("high", signal, () => post(prepared, "runtime.metrics", cursor === null ? { limit } : { limit, cursor }, signal, {
          ...(presentation === undefined ? {} : { presentation }), responseBytes: METRICS_RESPONSE_BYTES,
        }));
      } catch (error) {
        if (error instanceof ProjectReadError && error.category === "payload_too_large" && error.reason === "response_too_large" && limit > 1) {
          limit = Math.max(1, Math.floor(limit / 2));
          continue;
        }
        throw error;
      }
      const page = runtimeAnswer("runtime.metrics", request, answer);
      for (const item of page.items) {
        if (seen.has(item.registrationId)) throw malformed();
        seen.add(item.registrationId);
        result.push(item);
      }
      if (result.length > MAX_CATALOG_REGISTRATIONS) throw localError("too_many_registrations");
      if (page.nextCursor === null) return result;
      if (cursors.has(page.nextCursor)) throw malformed();
      cursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
  });
}

// Configuration, profiles and presets (D3-6) -----------------------------------

/** Own names of the twelve configuration mutations only; the other seven configuration operations are reads. */
export function isConfigurationMutationId(operation: unknown): operation is ConfigurationMutationId {
  return typeof operation === "string" && (configurationMutationIds as readonly string[]).includes(operation);
}

const NAMED_ANSWERS: ReadonlySet<ConfigurationOperationId> = new Set<ConfigurationOperationId>([
  "profile.values_read", "profile.structure_save", "profile.values_set", "profile.delete", "profile.select",
  "test_profile.values_read", "test_profile.structure_save", "test_profile.values_set", "test_profile.delete",
]);

/**
 * The checked copy of a configuration answer for the parsed request: `decodeConfigurationResult` decides its shape,
 * and it must name the registration asked for and, where the request named a profile, that profile. A values write
 * must report every name it patched among the profile's names.
 */
function configurationAnswer<N extends ConfigurationOperationId>(operation: N, request: ConfigurationInput<N>, answer: unknown): ConfigurationResult<N> {
  let result: ConfigurationResult<N>;
  try { result = decodeConfigurationResult(operation, answer); } catch { throw malformed(); }
  const sent = request as { registrationId: string; name?: string | null; values?: Record<string, string | null> };
  const got = result as { registrationId: string; name?: string; variableNames?: readonly string[] };
  if (got.registrationId !== sent.registrationId) throw mismatched();
  if (NAMED_ANSWERS.has(operation) && got.name !== sent.name) throw mismatched();
  if (sent.values !== undefined && got.variableNames !== undefined && Object.keys(sent.values).some(key => !got.variableNames!.includes(key))) throw mismatched();
  return result;
}

/**
 * One configuration, profile or preset operation (D3-6: dispositions 3.5 without Godot Web, and `test_preset.list`) as
 * `POST /api/operations/<id>`, under the same credential, bounds and tab coordination as every other request here.
 * The input must pass the shared `parseConfigurationInput` and never carries `idempotencyKey`; the body sent is the
 * caller's input as serialized once.
 *
 * A read (`config.read`, `config.environment_values_read`, `profile.list`, `profile.values_read`, `test_profile.list`,
 * `test_profile.values_read`, `test_preset.list`) never carries a key and is repeated once with a fresh binding after a
 * stale binding refusal, like every read. A mutation takes at most one key, is sent at most once, and reports an
 * unclassified failure after sending with the effect `unknown`, like a project mutation. Literal values travel only
 * in a values read's answer and a values write's body: a values write may send up to the contract's
 * `CONFIGURATION_VALUE_BYTES`, the large reads may answer up to that bound, and everything else keeps 64 KiB out and
 * the transport's 256 KiB in. An answer is delivered only as the checked copy `configurationAnswer` gives.
 */
export async function configurationOperation<N extends ConfigurationOperationId>(credential: ProjectReadCredential, operation: N, input: object,
  options: { idempotencyKey?: string; signal?: AbortSignal; tab?: TabCoordination; priority?: LargeRequestPriority } = {}): Promise<ConfigurationResult<N>> {
  const prepared = prepare(credential);
  if (!isConfigurationOperationId(operation)) throw localError("unknown_operation");
  const raw = plainInput(input);
  if (Object.prototype.hasOwnProperty.call(raw, "idempotencyKey")) throw localError("invalid_input");
  const { idempotencyKey: key, signal, tab, priority = "high" } = options;
  const write = isConfigurationMutationId(operation);
  if (key !== undefined && (!write || typeof key !== "string" || !IDEMPOTENCY_KEY.test(key))) throw localError("invalid_idempotency_key");
  let serialized: string;
  // The parsed body as sent: the answer is confirmed against it, never against `raw`, which the caller may change.
  let request: ConfigurationInput<N>;
  try { serialized = JSON.stringify(raw); request = parseConfigurationInput(operation, JSON.parse(serialized)); } catch { throw localError("invalid_input"); }
  const requestBytes = (configurationValueWrites as readonly string[]).includes(operation) ? CONFIGURATION_VALUE_BYTES : PROJECT_MUTATION_BODY_BYTES;
  if (new TextEncoder().encode(serialized).byteLength > requestBytes) throw localError("request_too_large");
  const largeRead = (configurationLargeReads as readonly string[]).includes(operation);
  const responseBytes = largeRead ? CONFIGURATION_VALUE_BYTES : MAX_RESPONSE_BYTES;
  // A large request waits for one of the page's large slots before its coordination is presented (`large-request-gate.ts`).
  const large = largeRead || (configurationValueWrites as readonly string[]).includes(operation);
  const send = <T>(work: () => Promise<T>): Promise<T> => (large ? pageLargeRequests.run(priority, signal, work) : work());
  if (!write) {
    return send(() => coordinated(prepared, tab, signal, async presentation => configurationAnswer(operation, request, await post(prepared, operation, raw, signal, {
      ...(presentation === undefined ? {} : { presentation }), serialized, responseBytes,
    }))));
  }
  return send(() => coordinated(prepared, tab, signal, async presentation => {
    try {
      const answer = await post(prepared, operation, raw, signal, {
        ...(presentation === undefined ? {} : { presentation }), mutation: true, ...(key === undefined ? {} : { idempotencyKey: key }), serialized, responseBytes,
      });
      return configurationAnswer(operation, request, answer);
    } catch (error) {
      throw sentWriteFailure(error);
    }
  }, true));
}

// Test runs and the test queue (D3-7) ------------------------------------------

/**
 * The test-run operations a dashboard sends: the four retained mutations and the reads. `test_run.wait`, the intent
 * lookup and the administrative inspection have no dashboard control and are never sent from here.
 */
export const dashboardTestRunOperations = Object.freeze([
  "test_run.enqueue", "test_run.cancel", "test_run.admin_stop", "test_queue.set",
  "test_run.read", "test_run.logs", "test_run.summary", "test_run.history_list", "test_run.metrics", "test_run.compare", "test_queue.read",
] as const satisfies readonly TestRunOperationId[]);
export type DashboardTestRunOperationId = (typeof dashboardTestRunOperations)[number];
export const dashboardTestRunMutations = Object.freeze(["test_run.enqueue", "test_run.cancel", "test_run.admin_stop", "test_queue.set"] as const satisfies readonly DashboardTestRunOperationId[]);
export type DashboardTestRunMutationId = (typeof dashboardTestRunMutations)[number];
export type DashboardTestRunReadId = Exclude<DashboardTestRunOperationId, DashboardTestRunMutationId>;

/** Own names of the dashboard's test-run operations only. */
export function isDashboardTestRunOperationId(operation: unknown): operation is DashboardTestRunOperationId {
  return typeof operation === "string" && (dashboardTestRunOperations as readonly string[]).includes(operation) && isTestRunOperationId(operation);
}
export function isDashboardTestRunMutationId(operation: unknown): operation is DashboardTestRunMutationId {
  return typeof operation === "string" && (dashboardTestRunMutations as readonly string[]).includes(operation);
}

/**
 * The operations acting for the originating coordination session: never sent unbound. An administrative stop acts
 * under `runtime:administer` for whichever session originated the run, and needs no binding of its own.
 */
const SESSION_BOUND_TEST_OPERATIONS: ReadonlySet<string> = new Set(["test_run.enqueue", "test_run.cancel"]);
/**
 * The retained writes, which take an idempotency key; the queue limit is an absolute setting and takes none. The key
 * of an administrative stop is also its audit request ID, which the answer names.
 */
const KEYED_TEST_OPERATIONS: ReadonlySet<string> = new Set(["test_run.enqueue", "test_run.cancel", "test_run.admin_stop"]);

/** Whether a test-run mutation takes an idempotency key. */
export function isKeyedTestRunMutation(operation: DashboardTestRunMutationId): boolean {
  return KEYED_TEST_OPERATIONS.has(operation);
}

/**
 * The checked copy of a test-run answer for the parsed request: `decodeTestRunResult` decides its shape, and the
 * answer must name what was asked: the run of a run request, the registration of a registration request, and for an
 * enqueue also its worktree and preset. A comparison must name both runs in their order, and an administrative stop
 * the key it was sent with as its request ID.
 */
function testRunAnswer<N extends DashboardTestRunOperationId>(operation: N, request: TestRunInput<N>, answer: unknown, key?: string): TestRunResult<N> {
  let result: TestRunResult<N>;
  try { result = decodeTestRunResult(operation, answer); } catch { throw malformed(); }
  const sent = request as { runId?: string; registrationId?: string; worktreePath?: string; presetId?: string; leftRunId?: string; rightRunId?: string };
  const got = result as unknown as Record<string, unknown>;
  const field = (value: unknown, key: string) => (typeof value === "object" && value !== null && Object.prototype.hasOwnProperty.call(value, key)
    ? (value as Record<string, unknown>)[key] : undefined);
  if (sent.runId !== undefined && got.runId !== undefined && got.runId !== sent.runId) throw mismatched();
  if (operation === "test_run.summary" && field(got.summary, "runId") !== sent.runId) throw mismatched();
  if (sent.registrationId !== undefined && got.registrationId !== undefined && got.registrationId !== sent.registrationId) throw mismatched();
  if (sent.registrationId !== undefined && got.selection !== undefined && field(field(got.selection, "filter"), "registrationId") !== sent.registrationId) throw mismatched();
  if (operation === "test_run.history_list") {
    const items = got.items as readonly { summary: { registrationId: string } }[];
    if (items.some(item => item.summary.registrationId !== sent.registrationId)) throw mismatched();
  }
  if (operation === "test_run.enqueue" && (got.worktreePath !== sent.worktreePath || got.presetId !== sent.presetId)) throw mismatched();
  if (operation === "test_run.admin_stop" && key !== undefined && got.requestId !== key) throw mismatched();
  if (operation === "test_run.compare") {
    const left = field(field(got.left, "summary"), "runId") ?? field(got.left, "runId");
    const right = field(field(got.right, "summary"), "runId") ?? field(got.right, "runId");
    if ((left !== undefined && left !== sent.leftRunId) || (right !== undefined && right !== sent.rightRunId)) throw mismatched();
  }
  return result;
}

/**
 * One test-run or test-queue operation (D3-7: dispositions 3.6 and the queue) as `POST /api/operations/<id>`, under
 * the same credential, bounds and tab coordination as every other request here. The input must pass the shared
 * `parseTestRunInput` and never carries `idempotencyKey`; the body sent is the caller's input as serialized once.
 *
 * A read never carries a key and is repeated once with a fresh binding after a stale binding refusal, like every
 * read. A mutation (`test_run.enqueue`, `test_run.cancel`, `test_run.admin_stop`, `test_queue.set`) is sent at most once
 * and reports an unclassified failure after sending with the effect `unknown`; the three retained writes take at most
 * one key, the absolute queue limit none. An administrative stop is sent under `runtime:administer` for a run of any
 * session, with or without this tab's binding; it waits up to its `waitMs` for the cleanup and answers its outcome. History, metrics, a summary and a comparison may answer up to the contract's 1 MiB. An enqueue and a cancellation
 * act for the coordination session that originates the run, so they are never sent unbound: a missing handle is
 * `coordination_required` and a capacity refusal is `coordination_capacity`, both before anything is sent. A
 * cancellation records the intent only; the run stays running until its cleanup is confirmed. Status answers are the
 * safe DTO, never output or a command; output is `test_run.logs` alone. An answer is delivered only as the checked
 * copy `testRunAnswer` gives.
 */
export async function testRunOperation<N extends DashboardTestRunOperationId>(credential: ProjectReadCredential, operation: N, input: object,
  options: { idempotencyKey?: string; signal?: AbortSignal; tab?: TabCoordination } = {}): Promise<TestRunResult<N>> {
  const prepared = prepare(credential);
  if (!isDashboardTestRunOperationId(operation)) throw localError("unknown_operation");
  const raw = plainInput(input);
  if (Object.prototype.hasOwnProperty.call(raw, "idempotencyKey")) throw localError("invalid_input");
  const { idempotencyKey: key, signal, tab } = options;
  const write = isDashboardTestRunMutationId(operation);
  if (key !== undefined && (!write || !KEYED_TEST_OPERATIONS.has(operation) || typeof key !== "string" || !IDEMPOTENCY_KEY.test(key))) {
    throw localError("invalid_idempotency_key");
  }
  // Only a history page may exceed the transport's own ceiling, as the controller allows it.
  const responseBytes = operation === "test_run.history_list" ? TEST_RUN_RESULT_MAX_BYTES : MAX_RESPONSE_BYTES;
  let serialized: string;
  // The parsed body as sent: the answer is confirmed against it, never against `raw`, which the caller may change.
  let request: TestRunInput<N>;
  try { serialized = JSON.stringify(raw); request = parseTestRunInput(operation, JSON.parse(serialized)) as TestRunInput<N>; } catch { throw localError("invalid_input"); }
  if (new TextEncoder().encode(serialized).byteLength > PROJECT_MUTATION_BODY_BYTES) throw localError("request_too_large");
  if (!write) {
    return coordinated(prepared, tab, signal, async presentation => testRunAnswer(operation, request, await post(prepared, operation, raw, signal, {
      ...(presentation === undefined ? {} : { presentation }), serialized, responseBytes,
    })));
  }
  return coordinated(prepared, tab, signal, async presentation => {
    try {
      const answer = await post(prepared, operation, raw, signal, {
        ...(presentation === undefined ? {} : { presentation }), mutation: true, ...(key === undefined ? {} : { idempotencyKey: key }), serialized,
      });
      return testRunAnswer(operation, request, answer, key);
    } catch (error) {
      throw sentWriteFailure(error);
    }
  }, true, SESSION_BOUND_TEST_OPERATIONS.has(operation));
}

// System operations (D3-8a) ------------------------------------------------------

export type SystemReadId = Exclude<SystemOperationId, SystemMutationId>;

export function isSystemMutationId(operation: unknown): operation is SystemMutationId {
  return typeof operation === "string" && (systemMutationIds as readonly string[]).includes(operation);
}

/** Whether a system write is retained under an idempotency key; the server limit is an absolute setting and takes none. */
export function isKeyedSystemMutation(operation: SystemMutationId): boolean {
  return operation !== "capacity.set";
}

/**
 * The checked copy of a system answer for the parsed request: `decodeSystemResult` decides its shape, and the answer
 * must name what was asked: the registration, the worktree and cache of a storage write, exactly the worktrees of a
 * storage read, the limit set, and whether a Godot Web configuration was saved or removed.
 */
function systemAnswer<N extends SystemOperationId>(operation: N, request: SystemInput<N>, answer: unknown): SystemResult<N> {
  let result: SystemResult<N>;
  try { result = decodeSystemResult(operation, answer); } catch { throw malformed(); }
  const sent = request as unknown as Record<string, unknown>;
  const got = result as unknown as Record<string, unknown>;
  if (sent.registrationId !== got.registrationId) throw mismatched();
  switch (operation) {
    case "storage.read": {
      const { worktreePaths } = request as SystemInput<"storage.read">;
      const { snapshots } = result as SystemResult<"storage.read">;
      if (worktreePaths === undefined ? snapshots.length !== 1
        : snapshots.length !== worktreePaths.length || new Set(snapshots.map(entry => entry.worktreePath)).size !== worktreePaths.length
          || snapshots.some(entry => !worktreePaths.includes(entry.worktreePath))) throw mismatched();
      break;
    }
    case "storage.refresh": case "storage.cache_delete":
      if (got.worktreePath !== sent.worktreePath) throw mismatched();
      break;
    case "runtime_logs.read":
      if ((result as SystemResult<"runtime_logs.read">).lines.length > (request as SystemInput<"runtime_logs.read">).limit) throw mismatched();
      break;
    case "capacity.set":
      if (got.enabled !== sent.enabled || got.limit !== sent.limit) throw mismatched();
      break;
    case "godot_web.configure":
      if (got.configured !== (sent.config !== null)) throw mismatched();
      break;
  }
  return result;
}

/**
 * One system operation (D3-8a: storage, the server limit, runtime logs, MCP diagnostics, directories and Godot Web)
 * as `POST /api/operations/<id>`, under the same credential, bounds and tab coordination as every other request here.
 * The input must pass the shared `parseSystemInput` and never carries `idempotencyKey`.
 *
 * A read never carries a key. A write is sent at most once and reports an unclassified failure after sending with the
 * effect `unknown`; the four retained writes take one key, `capacity.set` none. None of them acts for the tab's
 * coordination session alone: a claim that pins the target is compared by the controller, so without a binding the
 * request is refused there and never here. An answer is delivered only as the checked copy `systemAnswer` gives.
 */
export async function systemOperation<N extends SystemOperationId>(credential: ProjectReadCredential, operation: N, input: object,
  options: { idempotencyKey?: string; signal?: AbortSignal; tab?: TabCoordination } = {}): Promise<SystemResult<N>> {
  const prepared = prepare(credential);
  if (!isSystemOperationId(operation)) throw localError("unknown_operation");
  const raw = plainInput(input);
  if (Object.prototype.hasOwnProperty.call(raw, "idempotencyKey")) throw localError("invalid_input");
  const { idempotencyKey: key, signal, tab } = options;
  const write = isSystemMutationId(operation);
  if (key !== undefined && (!write || !isKeyedSystemMutation(operation) || typeof key !== "string" || !IDEMPOTENCY_KEY.test(key))) {
    throw localError("invalid_idempotency_key");
  }
  let serialized: string;
  // The parsed body as sent: the answer is confirmed against it, never against `raw`, which the caller may change.
  let request: SystemInput<N>;
  try { serialized = JSON.stringify(raw); request = parseSystemInput(operation, JSON.parse(serialized)); } catch { throw localError("invalid_input"); }
  if (new TextEncoder().encode(serialized).byteLength > PROJECT_MUTATION_BODY_BYTES) throw localError("request_too_large");
  return coordinated(prepared, tab, signal, async presentation => {
    try {
      const answer = await post(prepared, operation, raw, signal, {
        ...(presentation === undefined ? {} : { presentation }), ...(write ? { mutation: true } : {}),
        ...(key === undefined ? {} : { idempotencyKey: key }), serialized,
      });
      return systemAnswer(operation, request, answer);
    } catch (error) {
      throw write ? sentWriteFailure(error) : error;
    }
  }, write);
}

// The DEV Vault (D3-9) -----------------------------------------------------------

export type VaultReadId = Exclude<VaultOperationId, VaultMutationId>;

export function isVaultMutationId(operation: unknown): operation is VaultMutationId {
  return typeof operation === "string" && (vaultMutationIds as readonly string[]).includes(operation);
}

/**
 * The checked copy of a Vault answer for the parsed request: `decodeVaultResult` decides its shape, and the answer must
 * name the registration and the entry asked for, the name a write gave, and the revision that follows the expected one.
 */
function vaultAnswer<N extends VaultOperationId>(operation: N, request: VaultInput<N>, answer: unknown): VaultResult<N> {
  let result: VaultResult<N>;
  try { result = decodeVaultResult(operation, answer); } catch { throw malformed(); }
  const sent = request as { registrationId?: string; entryId?: string; name?: string; expectedRevision?: number };
  const got = result as { registrationId?: string; entryId?: string; name?: string; revision?: number };
  if (got.registrationId !== sent.registrationId) throw mismatched();
  if (sent.entryId !== undefined && got.entryId !== sent.entryId) throw mismatched();
  if (sent.name !== undefined && got.name !== sent.name) throw mismatched();
  if (operation === "vault.import" && got.revision !== 1) throw mismatched();
  if (sent.expectedRevision !== undefined && got.revision !== sent.expectedRevision + 1) throw mismatched();
  return result;
}

/**
 * One operation of the DEV Vault (D3-9) as `POST /api/operations/<id>`, under the same credential, bounds and tab
 * coordination as every other request here. The input must pass the shared `parseVaultInput` and never carries
 * `idempotencyKey`.
 *
 * A read never carries a key. A write takes at most one, is sent at most once and reports an unclassified failure after
 * sending with the effect `unknown`. Values travel only in the answer of `vault.read` and in the body of an import or
 * update, which may be `VAULT_BODY_BYTES` long and waits for one of the page's large slots. An answer is delivered only
 * as the checked copy `vaultAnswer` gives.
 */
export async function vaultOperation<N extends VaultOperationId>(credential: ProjectReadCredential, operation: N, input: object,
  options: { idempotencyKey?: string; signal?: AbortSignal; tab?: TabCoordination } = {}): Promise<VaultResult<N>> {
  const prepared = prepare(credential);
  if (!isVaultOperationId(operation)) throw localError("unknown_operation");
  const raw = plainInput(input);
  if (Object.prototype.hasOwnProperty.call(raw, "idempotencyKey")) throw localError("invalid_input");
  const { idempotencyKey: key, signal, tab } = options;
  const write = isVaultMutationId(operation);
  if (key !== undefined && (!write || typeof key !== "string" || !IDEMPOTENCY_KEY.test(key))) throw localError("invalid_idempotency_key");
  let serialized: string;
  // The parsed body as sent: the answer is confirmed against it, never against `raw`, which the caller may change.
  let request: VaultInput<N>;
  try { serialized = JSON.stringify(raw); request = parseVaultInput(operation, JSON.parse(serialized)); } catch { throw localError("invalid_input"); }
  const large = (vaultValueWrites as readonly string[]).includes(operation);
  if (new TextEncoder().encode(serialized).byteLength > (large ? VAULT_BODY_BYTES : PROJECT_MUTATION_BODY_BYTES)) throw localError("request_too_large");
  const send = () => coordinated(prepared, tab, signal, async presentation => {
    try {
      const answer = await post(prepared, operation, raw, signal, {
        ...(presentation === undefined ? {} : { presentation }), ...(write ? { mutation: true } : {}),
        ...(key === undefined ? {} : { idempotencyKey: key }), serialized,
      });
      return vaultAnswer(operation, request, answer);
    } catch (error) {
      throw write ? sentWriteFailure(error) : error;
    }
  }, write);
  return large ? pageLargeRequests.run("high", signal, send) : send();
}

// Export schedules (D3-10) --------------------------------------------------------

export type UserBackupReadId = Exclude<UserBackupOperationId, UserBackupMutationId>;

export function isUserBackupMutationId(operation: unknown): operation is UserBackupMutationId {
  return typeof operation === "string" && (userBackupMutationIds as readonly string[]).includes(operation);
}

/**
 * The checked copy of an export answer for the parsed request: `decodeUserBackupResult` decides its shape, and the
 * answer must be about what was asked for. A save confirms the project and the version that follows the expected one,
 * results belong to the schedule named, a page is no longer than its limit, and content is of the export asked for.
 */
function userBackupAnswer<N extends UserBackupOperationId>(operation: N, request: UserBackupInput<N>, answer: unknown): UserBackupResult<N> {
  let result: UserBackupResult<N>;
  try { result = decodeUserBackupResult(operation, answer); } catch { throw malformed(); }
  const sent = request as { projectId?: string; scheduleId?: string; expectedVersion?: number; executionId?: string; limit?: number };
  const got = result as {
    projectId?: string; scheduleId?: string; version?: number; executionId?: string; items?: unknown[]; results?: { scheduleId: string }[]; data?: { project: { id: string } };
  };
  if (operation === "user_backup.save" && (got.projectId !== sent.projectId || got.version !== (sent.expectedVersion ?? 0) + 1
    || (sent.scheduleId !== undefined && got.scheduleId !== sent.scheduleId))) throw mismatched();
  if (sent.executionId !== undefined && got.executionId !== sent.executionId) throw mismatched();
  if (got.data !== undefined && got.data.project.id !== got.projectId) throw mismatched();
  const page = got.results ?? got.items;
  if (page !== undefined && sent.limit !== undefined && page.length > sent.limit) throw mismatched();
  if (got.results?.some(({ scheduleId }) => sent.scheduleId !== undefined && scheduleId !== sent.scheduleId)) throw mismatched();
  return result;
}

const USER_BACKUP_RESPONSE_BYTES: Partial<Record<UserBackupOperationId, number>> = Object.freeze({
  "user_backup.overview": USER_BACKUP_OVERVIEW_BYTES, "user_backup.artifact": USER_EXPORT_RESPONSE_BYTES,
});

/**
 * One operation of the export schedules (D3-10) as `POST /api/operations/<id>`, under the same credential, bounds and
 * tab coordination as every other request here. The input must pass the shared `parseUserBackupInput` and never carries
 * `idempotencyKey`.
 *
 * A read never carries a key. A write takes at most one, is sent at most once and reports an unclassified failure after
 * sending with the effect `unknown`. The overview and the content of an export take one of the controller's large slots,
 * so they wait for one of the page's (`large-request-gate.ts`) in the order of `priority`. An answer is delivered only
 * as the checked copy `userBackupAnswer` gives.
 */
export async function userBackupOperation<N extends UserBackupOperationId>(credential: ProjectReadCredential, operation: N, input: object,
  options: { idempotencyKey?: string; signal?: AbortSignal; tab?: TabCoordination; priority?: LargeRequestPriority } = {}): Promise<UserBackupResult<N>> {
  const prepared = prepare(credential);
  if (!isUserBackupOperationId(operation)) throw localError("unknown_operation");
  const raw = plainInput(input);
  if (Object.prototype.hasOwnProperty.call(raw, "idempotencyKey")) throw localError("invalid_input");
  const { idempotencyKey: key, signal, tab, priority = "high" } = options;
  const write = isUserBackupMutationId(operation);
  if (key !== undefined && (!write || typeof key !== "string" || !IDEMPOTENCY_KEY.test(key))) throw localError("invalid_idempotency_key");
  let serialized: string;
  // The parsed body as sent: the answer is confirmed against it, never against `raw`, which the caller may change.
  let request: UserBackupInput<N>;
  try { serialized = JSON.stringify(raw); request = parseUserBackupInput(operation, JSON.parse(serialized)); } catch { throw localError("invalid_input"); }
  const responseBytes = USER_BACKUP_RESPONSE_BYTES[operation];
  const send = () => coordinated(prepared, tab, signal, async presentation => {
    try {
      const answer = await post(prepared, operation, raw, signal, {
        ...(presentation === undefined ? {} : { presentation }), ...(write ? { mutation: true } : {}),
        ...(key === undefined ? {} : { idempotencyKey: key }), serialized, ...(responseBytes === undefined ? {} : { responseBytes }),
      });
      return userBackupAnswer(operation, request, answer);
    } catch (error) {
      throw write ? sentWriteFailure(error) : error;
    }
  }, write);
  // The two answers with a bound of their own are the large ones.
  return responseBytes === undefined ? send() : pageLargeRequests.run(priority, signal, send);
}

// Installation backups (D3-11) ----------------------------------------------------

/** `backup.remote_rebind` needs a stopped controller, so no listener serves it. */
export type BackupClientOperationId = Exclude<BackupOperationId, "backup.remote_rebind">;
export type BackupClientMutationId = Exclude<BackupMutationId, "backup.remote_rebind">;

export function isBackupMutationId(operation: unknown): operation is BackupClientMutationId {
  return operation !== "backup.remote_rebind" && typeof operation === "string" && (backupMutationIds as readonly string[]).includes(operation);
}

/**
 * The checked copy of a backup answer for the parsed request: `decodeBackupResult` decides its shape, and the answer
 * must be about the copy, the request or the generation asked for.
 */
function backupAnswer<N extends BackupClientOperationId>(operation: N, request: BackupInput<N>, answer: unknown): BackupResult<N> {
  let result: BackupResult<N>;
  try { result = decodeBackupResult(operation, answer); } catch { throw malformed(); }
  const sent = request as { backupId?: string; operationId?: string; request?: string; generation?: number };
  const got = result as { backup?: { id: string }; backupId?: string | null; operationId?: string; kind?: string; state?: string; retryGeneration?: number };
  if (sent.backupId !== undefined && (got.backup?.id ?? got.backupId) !== sent.backupId) throw mismatched();
  if (sent.operationId !== undefined && got.operationId !== sent.operationId) throw mismatched();
  if (sent.request !== undefined && got.kind !== sent.request) throw mismatched();
  // A repeated generation answers with the transfer as it is now, which a later retry may have moved on. A confirmed
  // transfer needs no retry and keeps its generation.
  if (sent.generation !== undefined && got.state !== "confirmed" && (got.retryGeneration ?? 0) < sent.generation) throw mismatched();
  return result;
}

/**
 * One operation of the installation backups (D3-11) as `POST /api/operations/<id>`, under the same credential, bounds
 * and tab coordination as every other request here. The input must pass the shared `parseBackupInput`.
 *
 * A read never carries a key as the request's own: `backup.status` names an earlier request's key in its input. A write
 * takes at most one, is sent at most once and reports an unclassified failure after sending with the effect `unknown`.
 * A preview and a restore verify the whole copy first and may take minutes. The overview takes one of the page's large
 * slots.
 */
export async function backupOperation<N extends BackupClientOperationId>(credential: ProjectReadCredential, operation: N, input: object,
  options: { idempotencyKey?: string; signal?: AbortSignal; tab?: TabCoordination; priority?: LargeRequestPriority } = {}): Promise<BackupResult<N>> {
  const prepared = prepare(credential);
  if (!isBackupOperationId(operation) || (operation as string) === "backup.remote_rebind") throw localError("unknown_operation");
  const raw = plainInput(input);
  const { idempotencyKey: key, signal, tab, priority = "high" } = options;
  const write = isBackupMutationId(operation);
  if (write && Object.prototype.hasOwnProperty.call(raw, "idempotencyKey")) throw localError("invalid_input");
  if (key !== undefined && (!write || typeof key !== "string" || !IDEMPOTENCY_KEY.test(key))) throw localError("invalid_idempotency_key");
  let serialized: string;
  // The parsed body as sent: the answer is confirmed against it, never against `raw`, which the caller may change.
  let request: BackupInput<N>;
  try { serialized = JSON.stringify(raw); request = parseBackupInput<N>(operation, JSON.parse(serialized)); } catch { throw localError("invalid_input"); }
  const responseBytes = operation === "backup.overview" ? BACKUP_OVERVIEW_BYTES : undefined;
  const send = () => coordinated(prepared, tab, signal, async presentation => {
    try {
      const answer = await post(prepared, operation, raw, signal, {
        ...(presentation === undefined ? {} : { presentation }), ...(write ? { mutation: true } : {}),
        ...(key === undefined ? {} : { idempotencyKey: key }), serialized, ...(responseBytes === undefined ? {} : { responseBytes }),
      });
      return backupAnswer(operation, request, answer);
    } catch (error) {
      throw write ? sentWriteFailure(error) : error;
    }
  }, write);
  return responseBytes === undefined ? send() : pageLargeRequests.run(priority, signal, send);
}

// Workers of a project (D3-12) ------------------------------------------------------

/**
 * Registers a worker for a project, changes its name or presets there, or withdraws the project from it with no preset,
 * as one `worker.register` under the same credential, bounds and tab coordination as every other request here. It is
 * sent at most once under its key and reports an unclassified failure after sending with the effect `unknown`. The
 * receipt must repeat what was sent.
 */
export async function registerWorker(credential: ProjectReadCredential, input: RemoteInput<"worker.register">,
  options: { idempotencyKey: string; signal?: AbortSignal; tab?: TabCoordination }): Promise<RemoteResult<"worker.register">> {
  const prepared = prepare(credential);
  const raw = plainInput(input);
  const { idempotencyKey, signal, tab } = options;
  if (typeof idempotencyKey !== "string" || !IDEMPOTENCY_KEY.test(idempotencyKey)) throw localError("invalid_idempotency_key");
  let serialized: string;
  // The parsed body as sent: the receipt is confirmed against it, never against `raw`, which the caller may change.
  let request: RemoteInput<"worker.register">;
  try { serialized = JSON.stringify(raw); request = parseRemoteInput("worker.register", JSON.parse(serialized)); } catch { throw localError("invalid_input"); }
  return coordinated(prepared, tab, signal, async presentation => {
    try {
      const answer = await post(prepared, "worker.register", raw, signal, { ...(presentation === undefined ? {} : { presentation }), mutation: true, idempotencyKey, serialized });
      let result: RemoteResult<"worker.register">;
      try { result = decodeRemoteResult("worker.register", answer); } catch { throw malformed(); }
      const samePresets = result.presetIds.length === request.presetIds.length && request.presetIds.every(id => result.presetIds.includes(id));
      if (result.projectId !== request.projectId || result.workerId !== request.workerId || result.name !== request.name || result.accountId !== (request.accountId ?? null) || !samePresets) throw mismatched();
      return result;
    } catch (error) {
      throw sentWriteFailure(error);
    }
  }, true);
}

/**
 * The signal that aborts when `tab` ends, for callers that hold reads back
 * until their turn; `null` for a handle the tab coordination did not create.
 * It carries nothing of the binding and cannot end the handle.
 */
export function tabCoordinationEnd(tab: TabCoordination): AbortSignal | null {
  return coordinationPort(tab)?.ended ?? null;
}

/** Throws the same local refusal a bound read would when `tab` cannot be used with `credential`. */
export function checkTabCoordination(credential: ProjectReadCredential, tab: TabCoordination): void {
  portFor(tab, prepare(credential));
}
