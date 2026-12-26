import { TEST_RUN_RESULT_MAX_BYTES } from "@/shared/contracts/test-run-results";
import { isTestRunOperationId, parseTestRunInput } from "@/shared/contracts/test-run-operations";
import { configurationLargeReads, configurationStructureWrites, configurationValueWrites, CONFIGURATION_VALUE_BYTES } from "@/shared/contracts/configuration-limits";
import { isConfigurationOperationId } from "@/shared/contracts/configuration-operations";
import { isSystemOperationId } from "@/shared/contracts/system-operations";
import { isUserBackupOperationId } from "@/shared/contracts/user-backup-operations";
import { isBackupOperationId } from "@/shared/contracts/backup-operations";
import { isWorkerRecoveryOperationId } from "@/shared/contracts/worker-recovery-operations";
import { BACKUP_OVERVIEW_BYTES } from "@/shared/contracts/backup-results";
import { USER_BACKUP_OVERVIEW_BYTES, USER_EXPORT_RESPONSE_BYTES } from "@/shared/contracts/user-backup-results";
import { isRemoteOperationId, workerProtocolIds } from "@/shared/contracts/remote-operations";
import { REMOTE_LOGS_BYTES } from "@/shared/contracts/remote-results";
import { REMOTE_REPORT_MAX_ENVELOPE_BYTES } from "@/shared/contracts/remote-verification";
import { isVaultOperationId, VAULT_BODY_BYTES, vaultValueWrites } from "@/shared/contracts/vault-operations";
import { RUNTIME_METRICS_RESPONSE_BYTES, runtimeExtensionMs, TEST_ARGUMENT_BODY_BYTES } from "./runtime-limits";
import type { ServerResponse, IncomingMessage } from "node:http";
import { CONTROLLER_TOKEN_HEADER, LEGACY_CONTROLLER_TOKEN_HEADER } from "@/shared/controller-token";
import { containsProviderCookie } from "@/shared/contracts/authentication";
import {
  classifyBearer, OperationError, publicError,
  type AuthenticationContext, type OperationRegistry, type OperationRunner, type OperationRuntime, type PresentedCredentials,
} from "../modules/operations";
import type { DatabaseAdmissionOptions } from "../database-admission";
import type { VerifiedProviderSession, AuthenticationProviderRuntime } from "../modules/authentication";
import type { ProviderSessionEligibility } from "../bootstrap/authentication-provider-lifetime";
import type { AuthenticationRequestBudget, AuthenticationRequestSlot } from "../bootstrap/authentication-request-budget";
import { authenticationRequestBoundary, authenticationProviderHeaders, authenticationRequestOrigin, authenticationJsonContentType } from "./authentication-http";
import type { PublicOperationError } from "@/shared/contracts/operations";
import type { McpCoordinationDiagnostics } from "@/shared/contracts/mcp-diagnostics";
import { BodyReadAbortedError, BoundaryError, parseStrictJson, readBoundedBody, requestCookies, SESSION_COOKIE } from "./authentication-http-boundary";
import { parseOperationsPath } from "./operations-path";
import { isKnowledgeContentWrite, KNOWLEDGE_CONTENT_MAX_DEPTH, KNOWLEDGE_CONTENT_MAX_NODES, knowledgeContentNames } from "@/shared/contracts/knowledge-content";
import {
  KNOWLEDGE_ATTACHMENT_MANIFEST_FILES, KNOWLEDGE_ATTACHMENT_MAX_DEPTH, knowledgeAttachmentRequestBytes, knowledgeAttachmentResponseBytes,
} from "@/shared/contracts/knowledge-attachment-operations";
import { acquireLargeOperation, isLargeOperation } from "./operations-large-body";
import { startOperationsRequestTimer } from "./operations-request-timer";
import { parseProjectWait } from "@/shared/contracts/project-wait";
import { EVENTS_SUBSCRIBE } from "@/shared/contracts/event-operations";
import { openOperationsEvents } from "./operations-events-http";

/**
 * A coordination presentation the listener supplies beside the credential
 * (D1c-2). The secret comes from the singleton `Coordination-Session` header
 * alone, never from a body, a cookie or a credential header.
 */
export type OperationsCoordinationPresentation = { readonly kind: "open" } | { readonly kind: "active" | "close"; readonly secret: string };
/**
 * The request's coordination lease, returned by a successful mint exactly when
 * a presentation was supplied. `activity` records qualifying use under
 * admission; `release` is synchronous and idempotent and gives the request's
 * hold back. Carries no secret.
 */
export interface OperationsCoordinationLease {
  readonly sessionId: string | null;
  readonly generation: number | null;
  /** Server-resolved `<installationId>.<mode>.<policyGeneration>` of the unix operator binding; `null` elsewhere. */
  readonly operatorBinding: string | null;
  activity(signal?: AbortSignal): Promise<void>;
  release(): void;
}
export type OperationsMintResult =
  | { readonly ok: true; readonly context: AuthenticationContext; readonly coordination?: OperationsCoordinationLease }
  /** `retryAfterSeconds`: optional bounded retry guidance of a capacity or rate refusal. */
  | { readonly ok: false; readonly error: PublicOperationError; readonly retryAfterSeconds?: number };
type Mint = (listener: "api" | "mcp" | "unix" | "worker", presented: PresentedCredentials, session: VerifiedProviderSession | null, options: DatabaseAdmissionOptions,
  presentation?: OperationsCoordinationPresentation, operatorBinding?: string) => Promise<OperationsMintResult>;
/**
 * The credential-only check of a large API, MCP or worker request before it takes a
 * shared large slot (D3-2c): synchronous, at most one core admission now,
 * `busy`/`admission_refused` under contention; never a context or an effect.
 */
export type OperationsLargeRequestCredentials = (listener: "api" | "mcp" | "worker", presented: PresentedCredentials, session: VerifiedProviderSession | null) =>
  { readonly ok: true } | { readonly ok: false; readonly error: PublicOperationError };
/**
 * The shared legacy/new logical-session budget's hold for one legacy MCP
 * session of a credential. `accountId` is the owner whose allowance the
 * session uses (`null`: the installation). `principalId` is the verified
 * machine principal of `credentialId`, checked for revocation separately
 * from the owner; omitted it is the account, and `null` means the session
 * has no machine credential to look up. `onRevoked` is called when that
 * credential is invalidated; a refusal names its scope with bounded retry
 * guidance.
 */
export type OperationsLegacyCoordination = (accountId: string | null, credentialId: string, onRevoked: () => void, principalId?: string | null) =>
  | { allowed: true; release?: () => void }
  | { allowed: false; scope: "global" | "credential" | "rate"; retryAfterSeconds: number };
/** Value supplied by the one bootstrap composition. No boundary is constructed here. */
export type OperationsHttpRuntime = { supported: false; mint: Mint } | {
  supported: true; mint: Mint; eligible(): boolean;
  /**
   * Asked before a large API, MCP or worker request takes a shared large slot. Absent
   * (a composition without it): every such request is refused before a slot,
   * while ordinary requests and the unix listener are unchanged.
   */
  largeRequestCredentials?: OperationsLargeRequestCredentials;
  legacyCoordination?: OperationsLegacyCoordination;
  /**
   * The shared budget's MCP observations for the owner diagnostics read
   * (D1c-3): bounded, read-only, never rejects; `null` when unavailable or in
   * maintenance. Absent: the diagnostics snapshot carries no `coordination`.
   */
  coordinationDiagnostics?: () => Promise<McpCoordinationDiagnostics | null>;
  requestBudget: AuthenticationRequestBudget;
  resolveSession: AuthenticationProviderRuntime["resolveRequest"];
  providerSessionEligibility(): ProviderSessionEligibility;
  /** The same decision, waiting for a contended admission within its bounds; rejects instead of answering `busy`. */
  awaitProviderSessionEligibility(signal?: AbortSignal): Promise<Exclude<ProviderSessionEligibility, "busy">>;
  runtime: Pick<OperationRuntime, "now">;
  registry: Pick<OperationRegistry, "get" | "idsOn">;
  /** `waitRelease` serves the two one-event waits, `streamRelease` serves `events.subscribe`. */
  runner: Pick<OperationRunner, "readRelease" | "queryRelease" | "mutationRelease" | "waitRelease" | "streamRelease">;
  /** Called once per mutation that was answered with its value, after its work and its response settled, delivered or not. Never throws. */
  settled?(operationId: string, value: object): void;
};

export function isOperationsWait(id: string): boolean {
  return id === "project.wait" || id === "test_run.wait";
}

/**
 * The deadline extension of one request with a parsed body: the normalized
 * `timeoutMs` of a valid project or run wait input (default
 * 10 s, at most 20 s), otherwise 0. The listener adds it once to the end of
 * the request's original deadline, never resetting elapsed time, so a wait
 * request lasts at most its own wait plus the ordinary deadline (30 s by
 * default), measured from its start (`startOperationsRequestTimer`). An
 * invalid input keeps the ordinary deadline and is refused by the runner.
 * Never throws.
 */
export function operationsWaitExtensionMs(operation: string, body: unknown): number {
  try {
    if (operation === "test_run.wait") return parseTestRunInput(operation, body).timeoutMs;
    if (operation === "project.wait") return parseProjectWait(body).timeoutMs;
  } catch { return 0; }
  return 0;
}

/** A strict JSON parse ceiling: container nesting and object fields (`parseStrictJson`). */
export type OperationsJsonCeiling = { readonly maxDepth: number; readonly maxFields: number };
/** Raw request ceiling of a retained Knowledge write: `knowledge.create_thread` and each content write. */
const KNOWLEDGE_WRITE_BODY_BYTES = 256 * 1024;
/**
 * The input shape the content parser itself admits (`parseKnowledgeContent`):
 * at most 4096 nodes, so fewer object fields, in at most 8 container levels.
 * The request body of these operations on API and unix is their input.
 */
const KNOWLEDGE_CONTENT_JSON: OperationsJsonCeiling = Object.freeze({ maxDepth: KNOWLEDGE_CONTENT_MAX_DEPTH, maxFields: KNOWLEDGE_CONTENT_MAX_NODES });
/**
 * The one content write whose valid inputs exceed the default field ceiling:
 * a task state cites up to 60 sources. A memory write fits the default: at
 * most 20 sources of at most 5 fields (100) and 9 top-level fields, 109 on
 * API and unix. On MCP the optional `idempotencyKey`, the `arguments` key and
 * an envelope of 16 fields outside it make 127 of the 128, within the default
 * depth.
 */
const KNOWLEDGE_CONTENT_SHAPED_WRITES = Object.freeze(["update_task_state"] as const);
/** The attachment operations whose request exceeds the default ceiling (D3-2c): an upload and a manifest. */
const KNOWLEDGE_ATTACHMENT_LARGE_REQUESTS = Object.freeze(["create_attachment", "check_attachment_batch"] as const);
/** The attachment operations whose released result exceeds the default ceiling: a download, a listing and a manifest report. */
const KNOWLEDGE_ATTACHMENT_LARGE_RESPONSES = Object.freeze(["attachment", "attachments", "check_attachment_batch"] as const);
/**
 * Raw request ceiling of the two mutations that carry a registration, and so
 * a bounded Godot Web configuration (D3-3b): `project.create` and
 * `registration.attach`. Their input is at most 64 Ki UTF-16 code units of
 * text (`PROJECT_MUTATION_MAX_TEXT_UNITS`) in 512 nodes, so its JSON escapes
 * and UTF-8 can exceed the 64 KiB default of API and MCP and unix's 16 KiB.
 * The other four project mutations carry IDs and versions only and keep the
 * listener defaults. No project mutation is served on the worker listener,
 * which keeps its default for these two (`operationsBodyLimit`).
 */
const PROJECT_REGISTRATION_BODY_BYTES = 256 * 1024;
const PROJECT_REGISTRATION_WRITES = Object.freeze(["project.create", "registration.attach"] as const);
/**
 * The two system operations whose valid input can exceed unix's 16 KiB and the
 * 64 KiB of API and MCP: up to 64 worktree paths, and a Godot Web configuration.
 */
const SYSTEM_BODY_BYTES = 256 * 1024;
const SYSTEM_LARGE_REQUESTS = Object.freeze(["storage.read", "godot_web.configure"] as const);
/** The worker trims its output to the report envelope, which is the operation's whole input; the rest is room for the encoding. */
const WORKER_REPORT_BODY_BYTES = REMOTE_REPORT_MAX_ENVELOPE_BYTES + 4 * 1024;
/** `worker.poll` and `worker.report`: the worker listener serves them and nothing else does. */
const isWorkerProtocol = (operation: string) => workerProtocolIds.some(id => id === operation);
/** The allowances the worker listener does not take: it serves none of these operations. */
const WORKER_DEFAULT_OPERATIONS: ReadonlySet<string> = new Set([...PROJECT_REGISTRATION_WRITES, ...configurationStructureWrites, ...configurationValueWrites,
  ...SYSTEM_LARGE_REQUESTS, ...vaultValueWrites]);

/**
 * A manifest's shape: at most 10,000 entries of at most five fields each,
 * plus 16 for the envelope (five top-level fields and seven of the evidence
 * today), within the default depth.
 */
const KNOWLEDGE_ATTACHMENT_BATCH_JSON: OperationsJsonCeiling = Object.freeze({ maxDepth: KNOWLEDGE_ATTACHMENT_MAX_DEPTH,
  maxFields: KNOWLEDGE_ATTACHMENT_MANIFEST_FILES * 5 + 16 });

/**
 * API's existing 64 KiB ceiling; unix's ordinary-command ceiling is stricter.
 * An operation listed in `operationBodyBytes` has that ceiling on API and unix
 * instead, chosen from the validated raw path before the body is read (the
 * MCP adapter reads the same map, keyed by its exact tool classification, and
 * adds its envelope allowance); one
 * listed in `operationJson` is parsed with that ceiling instead of `json`; one
 * listed in `operationResponseBytes` may release that much instead of
 * `responseBytes` (`operationsResponseLimit`). The maps are fixed here: every
 * other operation keeps the defaults. The attachment allowances come from the
 * shared contract and stay local to their operations; each of those
 * operations also holds a large slot (`operations-large-body.ts`).
 *
 * The two project registration writes are listed at the ordinary 256 KiB
 * operation allowance, so neither takes a large slot; the default JSON shape
 * fits their inputs. The worker listener keeps its default for them.
 */
export const OPERATIONS_HTTP_LIMITS = Object.freeze({ bodyBytes: 64 * 1024, unixBodyBytes: 16 * 1024,
  operationBodyBytes: Object.freeze(Object.fromEntries<number>([
    ...["create_thread", ...knowledgeContentNames.filter(name => isKnowledgeContentWrite(name))]
      .map((name): [string, number] => [`knowledge.${name}`, KNOWLEDGE_WRITE_BODY_BYTES]),
    ...KNOWLEDGE_ATTACHMENT_LARGE_REQUESTS.map((name): [string, number] => [`knowledge.${name}`, knowledgeAttachmentRequestBytes(name)]),
    ["test_run.enqueue", TEST_ARGUMENT_BODY_BYTES], ["test_run.lookup_intent", TEST_ARGUMENT_BODY_BYTES],
    ...configurationValueWrites.map((id): [string, number] => [id, CONFIGURATION_VALUE_BYTES]),
    ...configurationStructureWrites.map((id): [string, number] => [id, 64 * 1024]),
    ...PROJECT_REGISTRATION_WRITES.map((id): [string, number] => [id, PROJECT_REGISTRATION_BODY_BYTES]),
    ...SYSTEM_LARGE_REQUESTS.map((id): [string, number] => [id, SYSTEM_BODY_BYTES]),
    ...vaultValueWrites.map((id): [string, number] => [id, VAULT_BODY_BYTES]),
    ["worker.report", WORKER_REPORT_BODY_BYTES],
  ])) as Readonly<Record<string, number>>,
  operationJson: Object.freeze(Object.fromEntries<OperationsJsonCeiling>([
    ...KNOWLEDGE_CONTENT_SHAPED_WRITES.map((name): [string, OperationsJsonCeiling] => [`knowledge.${name}`, KNOWLEDGE_CONTENT_JSON]),
    ["knowledge.check_attachment_batch", KNOWLEDGE_ATTACHMENT_BATCH_JSON],
  ])) as Readonly<Record<string, OperationsJsonCeiling>>,
  operationResponseBytes: Object.freeze({
    ...Object.fromEntries(configurationLargeReads.map(id => [id, CONFIGURATION_VALUE_BYTES])),
    "test_run.history_list": TEST_RUN_RESULT_MAX_BYTES,
    "backup.overview": BACKUP_OVERVIEW_BYTES, "user_backup.overview": USER_BACKUP_OVERVIEW_BYTES, "user_backup.artifact": USER_EXPORT_RESPONSE_BYTES,
    "remote_verification.get_logs": REMOTE_LOGS_BYTES,
    "runtime.metrics": RUNTIME_METRICS_RESPONSE_BYTES, ...Object.fromEntries<number>(KNOWLEDGE_ATTACHMENT_LARGE_RESPONSES
    .map((name): [string, number] => [`knowledge.${name}`, knowledgeAttachmentResponseBytes(name)])) }) as Readonly<Record<string, number>>,
  responseBytes: 256 * 1024, deadlineMs: 10_000, maxInFlight: 32, json: Object.freeze({ maxDepth: 8, maxFields: 128 }) });

/** The request header that carries an idempotency key; a singleton like the other transport fields. */
export const IDEMPOTENCY_KEY_HEADER = "idempotency-key";
/** The singleton header that presents a coordination secret on API and unix. */
export const COORDINATION_SESSION_HEADER = "coordination-session";
/**
 * Unix only: the client's stored `<installationId>.<mode>.<policyGeneration>`,
 * required beside `Coordination-Session`, and the response header of a fresh
 * successful open. The server checks it against its own facts; it confers nothing.
 */
export const COORDINATION_OPERATOR_HEADER = "coordination-operator";
/** The MCP handle never presents a session on these listeners. */
const MCP_SESSION_HEADER = "mcp-session-id";
const OPERATOR_BINDING = /^[0-9a-f]{64}\.(?:open|token|better-auth)\.(?:0|[1-9][0-9]{0,15})$/;
/** The presentation each coordination operation needs; every other operation takes an optional `active` one. */
const COORDINATION_PURPOSES: Readonly<Record<string, OperationsCoordinationPresentation["kind"]>> = Object.freeze({
  "coordination.open": "open", "coordination.renew": "active", "coordination.close": "close",
});
/** Bound requests of these operations record no qualifying activity. */
const UNQUALIFIED = new Set(["session.describe", ...Object.keys(COORDINATION_PURPOSES)]);
/** Upper bound of a mint refusal's Retry-After. */
const MAX_RETRY_AFTER_SECONDS = 3600;

const invalidPresentation = () => new OperationError("unauthenticated", "invalid_coordination_presentation");

/**
 * The coordination presentation of one request to `operation` on `listener`,
 * from raw headers so Node cannot join duplicates. Throws
 * `unauthenticated`/`invalid_coordination_presentation` for a duplicate, an
 * `Mcp-Session-Id`, any presentation on the worker listener, a
 * `Coordination-Operator` off unix or without the session on unix (and the
 * reverse), a session on open or on `events.subscribe`, and a missing session
 * on renew or close. An ordinary operation without either header stays unbound.
 */
export function operationsCoordination(request: IncomingMessage, listener: "api" | "unix" | "worker", operation: string):
  { presentation?: OperationsCoordinationPresentation; operatorBinding?: string } {
  const sessions: string[] = [], operators: string[] = [];
  for (let i = 0; i < request.rawHeaders.length; i += 2) {
    const name = request.rawHeaders[i].toLowerCase(), value = request.rawHeaders[i + 1];
    if (name === MCP_SESSION_HEADER) throw invalidPresentation();
    if (name === COORDINATION_SESSION_HEADER) sessions.push(value);
    if (name === COORDINATION_OPERATOR_HEADER) operators.push(value);
  }
  if (sessions.length > 1 || operators.length > 1) throw invalidPresentation();
  if (listener === "worker" && (sessions.length > 0 || operators.length > 0)) throw invalidPresentation();
  if (listener !== "unix" && operators.length > 0) throw invalidPresentation();
  if (listener === "unix" && sessions.length !== operators.length) throw invalidPresentation();
  const [secret] = sessions, [operator] = operators;
  if (operator !== undefined && !OPERATOR_BINDING.test(operator)) throw invalidPresentation();
  const purpose = Object.prototype.hasOwnProperty.call(COORDINATION_PURPOSES, operation) ? COORDINATION_PURPOSES[operation] : undefined;
  if (purpose === "open") {
    if (secret !== undefined) throw invalidPresentation();
    return { presentation: Object.freeze({ kind: "open" }) };
  }
  if (secret === undefined) {
    if (purpose !== undefined) throw invalidPresentation();
    return {};
  }
  // A stream is no activity of a session and would outlive the request that presented it.
  if (secret.length === 0 || operation === EVENTS_SUBSCRIBE) throw invalidPresentation();
  const presentation = Object.freeze({ kind: purpose ?? "active", secret });
  return operator === undefined ? { presentation } : { presentation, operatorBinding: operator };
}

/** A minted lease as this adapter holds it: captured members, a guarded idempotent release. */
type HeldLease = { readonly release: () => void; readonly activity: (signal?: AbortSignal) => Promise<void>; readonly operatorBinding: string | null };

/**
 * The `Coordination-Operator` of a fresh successful unix open: the lease's
 * server-resolved binding, only for a released value that carries the secret.
 * A keyed replay (the receipt alone) and every other answer carry none.
 */
function freshOperator(listener: string, operation: string, lease: HeldLease | undefined, value: object): string | undefined {
  if (listener !== "unix" || operation !== "coordination.open" || !lease || lease.operatorBinding === null) return undefined;
  const secret = Object.getOwnPropertyDescriptor(value, "secret");
  return secret && "value" in secret && typeof secret.value === "string" ? lease.operatorBinding : undefined;
}

/** A mint refusal's retry guidance, only as a safe integer within bounds. */
function retryAfterOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= MAX_RETRY_AFTER_SECONDS ? value : undefined;
}

/**
 * The body ceiling of one validated operation path on an HTTP listener: its
 * `operationBodyBytes` allowance (own names only), or the listener default.
 * The worker listener keeps its default for the project registration writes,
 * which it does not serve, and is the only one that takes the allowance of
 * `worker.report`.
 */
export function operationsBodyLimit(limits: Pick<typeof OPERATIONS_HTTP_LIMITS, "bodyBytes" | "unixBodyBytes" | "operationBodyBytes">,
  listener: string, operation: string): number {
  const declared = Object.prototype.hasOwnProperty.call(limits.operationBodyBytes, operation)
    && !(listener === "worker" ? WORKER_DEFAULT_OPERATIONS.has(operation) : isWorkerProtocol(operation));
  if (declared) return limits.operationBodyBytes[operation];
  return listener === "unix" ? Math.min(limits.bodyBytes, limits.unixBodyBytes) : limits.bodyBytes;
}

/**
 * The strict JSON ceiling of one validated operation path on an HTTP listener:
 * a declared shape, never below the default in either dimension, or the default.
 */
export function operationsJsonLimit(limits: { readonly json: OperationsJsonCeiling; readonly operationJson: Readonly<Record<string, OperationsJsonCeiling>> },
  operation: string): OperationsJsonCeiling {
  if (!Object.prototype.hasOwnProperty.call(limits.operationJson, operation)) return limits.json;
  const declared = limits.operationJson[operation];
  return { maxDepth: Math.max(limits.json.maxDepth, declared.maxDepth), maxFields: Math.max(limits.json.maxFields, declared.maxFields) };
}

/**
 * The response ceiling of one operation on any listener: the declared
 * allowance of an operation listed in `operationResponseBytes`, never below
 * `responseBytes`, or `responseBytes`. A `responseBytes` set below the
 * default (a fixture's tighter ceiling) applies to every operation, the
 * declared ones included. `undefined` (no operation named yet) is the default.
 */
export function operationsResponseLimit(limits: { readonly responseBytes: number; readonly operationResponseBytes: Readonly<Record<string, number>> },
  operation: string | undefined): number {
  const base = limits.responseBytes;
  if (operation === undefined || !Object.prototype.hasOwnProperty.call(limits.operationResponseBytes, operation)) return base;
  const declared = limits.operationResponseBytes[operation];
  return base < OPERATIONS_HTTP_LIMITS.responseBytes ? Math.min(base, declared) : Math.max(base, declared);
}

/**
 * The runtime's large-request credential check of one request, fail closed
 * (D3-2c): a missing method, a throw or a malformed answer refuses as
 * `internal`/`large_request_check_unavailable`; a refusal keeps its public
 * error. Shared by the API, worker and MCP adapters; never throws.
 */
export function operationsLargeRequestCredentials(runtime: OperationsHttpRuntime, listener: "api" | "mcp" | "worker", presented: PresentedCredentials,
  session: VerifiedProviderSession | null): { readonly ok: true } | { readonly ok: false; readonly error: PublicOperationError } {
  const unavailable = () => Object.freeze({ ok: false as const, error: failure("internal", "large_request_check_unavailable") });
  try {
    const check: unknown = runtime.supported ? runtime.largeRequestCredentials : undefined;
    if (typeof check !== "function") return unavailable();
    const answer: unknown = Reflect.apply(check, runtime, [listener, presented, session]);
    if (typeof answer !== "object" || answer === null) {
      Promise.resolve(answer).catch(() => undefined);
      return unavailable();
    }
    const { ok, error } = answer as { ok?: unknown; error?: unknown };
    if (ok === true) return Object.freeze({ ok: true as const });
    if (ok === false && typeof error === "object" && error !== null) return Object.freeze({ ok: false as const, error: error as PublicOperationError });
    if (typeof (answer as { then?: unknown }).then === "function") Promise.resolve(answer).catch(() => undefined);
    return unavailable();
  } catch {
    return unavailable();
  }
}

/**
 * The adapter's handling of a failed delivery (`commit_failed`): the one
 * attempt may have written part of a response, so it is ended or destroyed and
 * nothing more is written.
 */
export function terminateOperationsResponse(response: ServerResponse): void {
  if (!response.writableEnded && !response.destroyed) response.destroy();
}

/** Preserve raw multiplicity, including headers Node would otherwise discard. */
export function presentedCredentials(request: IncomingMessage, legacyHeaders: "tokens" | "refuse" = "tokens"): PresentedCredentials {
  const bearers: PresentedCredentials["bearers"][number][] = [];
  let cookie = false, browserHeaders = false, legacySecret = false;
  for (let i = 0; i < request.rawHeaders.length; i += 2) {
    const name = request.rawHeaders[i].toLowerCase(), value = request.rawHeaders[i + 1];
    if (name === "authorization" || name === CONTROLLER_TOKEN_HEADER.toLowerCase() || name === LEGACY_CONTROLLER_TOKEN_HEADER.toLowerCase()) {
      const secret = name === "authorization" ? (/^Bearer\s+(.+)$/i.exec(value)?.[1] ?? "") : value;
      const credentialClass = classifyBearer(secret);
      if (name !== "authorization" && (legacyHeaders === "refuse" || credentialClass === "unrecognized") && !legacySecret) legacySecret = true;
      else bearers.push({ class: name !== "authorization" && legacyHeaders === "refuse" ? "unrecognized" : credentialClass, secret });
    }
    if (name === "cookie") cookie ||= containsProviderCookie(value);
    if (name === "cookie" || name === "origin" || name.startsWith("sec-fetch-")) browserHeaders = true;
  }
  return { bearers, providerSession: cookie ? { secret: "" } : null, legacySecret, browserHeaders };
}

/**
 * A refusal written outside any admitted phase (the transport's own refusals,
 * the runner's undelivered ones, an outer listener's early refusals of the
 * operations namespace). A write that throws, before its headers or after part
 * of its output, is not replaced: the response is terminated. Never throws.
 * Inside an admitted phase use `operationsFailure`, whose throw is the
 * release's failed delivery.
 */
export function fallbackFailure(response: ServerResponse, error: PublicOperationError, retryAfterSeconds?: number): void {
  try { operationsFailure(response, error, retryAfterSeconds); } catch { terminateOperationsResponse(response); }
}

/** `retryAfterSeconds`: a mint refusal's bounded guidance; anything else keeps the default of a retryable error. */
export function operationsFailure(response: ServerResponse, error: PublicOperationError, retryAfterSeconds?: number): void {
  if (response.destroyed || response.writableEnded) return;
  if (response.headersSent) { response.destroy(); return; }
  const retryAfter = retryAfterOf(retryAfterSeconds);
  if (retryAfter !== undefined) response.setHeader("Retry-After", String(retryAfter));
  else if (error.retry === "retry") response.setHeader("Retry-After", "1");
  // Refused bodies are not drained. Close this connection after the finite response.
  response.setHeader("Connection", "close");
  writeOperationsResponse(response, error.status, JSON.stringify({ error }));
}
/** `operator`: the trusted `Coordination-Operator` of a fresh unix open, nothing else. */
export function writeOperationsResponse(response: ServerResponse, status: number, body: string, operator?: string): void {
  response.writeHead(status, { "Cache-Control": "no-store", "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    ...(operator !== undefined ? { "Coordination-Operator": operator } : {}) });
  response.end(body);
}
const failure = (category: ConstructorParameters<typeof OperationError>[0], reason: string) => publicError(new OperationError(category, reason));

/**
 * The body reader's own deadline (`readBoundedBody`'s 408 `request_timeout`), exactly that status and code.
 * API, unix and MCP start every body read after the request timer, within the original, unextended budget
 * (a wait extends only after its body was read) and with the same `deadlineMs`, so its expiry is the request's
 * total deadline. It may run first: the request timer re-measures on its monotonic clock and can re-arm for
 * a remainder while the reader's timer of the same duration already refused.
 */
const bodyReadTimedOut = (error: unknown) => error instanceof BoundaryError && error.status === 408 && error.code === "request_timeout";

/** A total deadline wins, whichever of its two timers ran first; cancellation only replaces the reader's explicit abort. */
export function operationsRequestFailure(error: unknown, signal: AbortSignal, timedOut: boolean): PublicOperationError {
  if (timedOut || bodyReadTimedOut(error)) return publicError(new OperationError("unavailable", "request_timed_out", { retry: "retry" }));
  if (signal.aborted && error instanceof BodyReadAbortedError) {
    return publicError(new OperationError("unavailable", "request_cancelled", { retry: "retry" }));
  }
  if (error instanceof BoundaryError && error.status === 503 && error.code === "listener_capacity") {
    // A large body refused before it was read (`onLargeBody`): the listener's capacity refusal, retryable.
    return failure("busy", "listener_capacity");
  }
  return error instanceof BoundaryError
    ? failure(error.status === 413 ? "payload_too_large" : error.status === 403 ? "forbidden" : error.status === 503 ? "unavailable" : "invalid_request", error.code)
    : publicError(error);
}

/** Keep Node's protocol ownership: neither listener registers connect or upgrade.
 * Node closes CONNECT without dispatch or a response. Without an upgrade listener,
 * Upgrade requests use normal HTTP dispatch on every supported Node 22/24 release,
 * including those before shouldUpgradeCallback (22.21 / 24.9).
 * Lifetime includes Node response completion AND all started application work.
 * An opened event stream leaves that lifetime: it gives its request and browser
 * slots back and is only ended by `stop` and awaited by `drain`.
 */
export function createOperationsHttp(options: {
  runtime: OperationsHttpRuntime; listener: "api" | "unix" | "worker";
  cookieBoundary?: { origin: string; cookieBytes: number };
  originAllowed?(request: IncomingMessage): boolean;
  /** Unix passes its existing owner; it must never acquire a second slot here. */
  externallyOwned?: boolean;
  limits?: { bodyBytes?: number; responseBytes?: number; deadlineMs?: number; maxInFlight?: number };
}) {
  const { runtime, listener } = options, limits = { ...OPERATIONS_HTTP_LIMITS, ...options.limits };
  const accepted = new Set<Promise<void>>();
  const cancellations = new Set<() => void>();
  /** Open event streams, each until it released everything. They hold no request slot. */
  const streams = new Set<Promise<void>>();
  let closing = false;
  const path = (request: IncomingMessage) => parseOperationsPath(request.url ?? "", runtime.supported ? runtime.registry.idsOn(listener) : ["session.describe"]);
  const preflight = (request: IncomingMessage, response: ServerResponse): boolean => {
    // One fixed refusal, independent of mode, method, malformed path or other credentials.
    if (presentedCredentials(request).providerSession && (listener !== "api" || !runtime.supported)) {
      fallbackFailure(response, failure("unauthenticated", "provider_cookie_not_supported")); return false;
    }
    return true;
  };
  const execute = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const abort = new AbortController();
    const cancel = () => {
      abort.abort();
      if (response.writableEnded && !response.writableFinished) response.destroy();
    };
    cancellations.add(cancel);
    let slot: AuthenticationRequestSlot | null = null;
    const started: Promise<void>[] = [];
    let complete!: () => void;
    const completed = new Promise<void>(resolve => { complete = resolve; });
    const finished = () => { slot?.responseFinished(); complete(); };
    const closed = () => { if (!response.writableFinished) cancel(); finished(); };
    request.once("aborted", cancel); request.once("error", cancel);
    response.once("finish", finished); response.once("close", closed);
    if (response.writableFinished || response.destroyed) closed();
    let timedOut = false;
    // The ordinary deadline, measured on a monotonic clock from this request's start. A project wait or
    // runtime effect can extend it once (`extendDeadline`) without resetting the elapsed time; a delayed callback adds nothing.
    const timer = startOperationsRequestTimer({ deadlineMs: limits.deadlineMs, expire: () => { timedOut = true; cancel(); } });
    // An explicit `limits.deadlineMs` (a fixture's) stays the request's hard total, a wait's included.
    const hardDeadline = options.limits?.deadlineMs !== undefined;
    /**
     * Adds `ms` to this request's deadline at most once, before it expired or was cancelled; returns what was
     * added. A request whose original deadline already elapsed gains nothing and expires now.
     */
    const extendDeadline = (ms: number): number => (hardDeadline || abort.signal.aborted ? 0 : timer.extend(ms));
    const connected = () => !abort.signal.aborted && !response.destroyed && !response.writableEnded;
    // Set before this request's one response write begins, and when a delivery failed; never cleared.
    // Once set, nothing more is written, also from the outer catch: a failed write is terminated, never replaced.
    let written = false;
    /** The one write outside admission. A throw (before headers or after partial output) terminates. */
    const writeRefusal = (error: PublicOperationError, retryAfterSeconds?: number) => {
      if (written) { terminateOperationsResponse(response); return; }
      written = true;
      fallbackFailure(response, error, retryAfterSeconds);
    };
    // Each lease a mint returned gives its hold back once, after all started work and the response settled.
    // A large slot is registered here as well, and given back with them.
    const leases: (() => void)[] = [];
    const detach = () => {
      cancellations.delete(cancel);
      request.off("aborted", cancel); request.off("error", cancel);
      response.off("finish", finished); response.off("close", closed);
    };
    let streaming = false, settling: { readonly id: string; readonly value: object } | undefined;
    /**
     * Captures a minted lease's members once. Its release is registered even
     * when the lease is unusable; it is synchronous, idempotent and never throws.
     */
    const holdLease = (value: unknown): HeldLease | null | undefined => {
      if (value === undefined) return undefined;
      let activity: unknown, release: unknown, operatorBinding: unknown;
      try {
        if (typeof value === "object" && value !== null) ({ activity, release, operatorBinding } = value as Record<string, unknown>);
      } catch { /* A throwing member offers no lease. */ }
      let released = false;
      const give = () => {
        if (released || typeof release !== "function") return;
        released = true;
        try {
          const returned: unknown = Reflect.apply(release, value, []);
          if ((typeof returned === "object" || typeof returned === "function") && returned !== null && typeof (returned as { then?: unknown }).then === "function") {
            Promise.resolve(returned).catch(() => undefined);
          }
        } catch { /* Releasing never changes the answer. */ }
      };
      leases.push(give);
      if (typeof activity !== "function" || typeof release !== "function") return null;
      return Object.freeze({
        release: give,
        activity: (signal?: AbortSignal) => new Promise<unknown>(resolve => { resolve(Reflect.apply(activity as () => unknown, value, signal === undefined ? [] : [signal])); }).then(() => undefined),
        operatorBinding: typeof operatorBinding === "string" && OPERATOR_BINDING.test(operatorBinding) ? operatorBinding : null,
      });
    };
    /**
     * Every mint of this request. Without a presentation the call is the
     * unbound one, and a lease returned anyway is given back at once. With
     * one, a success without a usable lease is refused, never run unbound.
     */
    const mint = async (presented: PresentedCredentials, session: VerifiedProviderSession | null,
      coordination: { presentation?: OperationsCoordinationPresentation; operatorBinding?: string } = {}): Promise<
      { readonly ok: true; readonly context: AuthenticationContext; readonly lease: HeldLease | undefined }
      | { readonly ok: false; readonly error: PublicOperationError; readonly retryAfterSeconds?: number }> => {
      const { presentation, operatorBinding } = coordination;
      const minted = presentation === undefined
        ? await runtime.mint(listener, presented, session, { signal: abort.signal })
        : await runtime.mint(listener, presented, session, { signal: abort.signal }, presentation, operatorBinding);
      if (!minted.ok) return minted;
      const lease = holdLease(minted.coordination);
      if (presentation === undefined) {
        lease?.release();
        return { ok: true, context: minted.context, lease: undefined };
      }
      if (!lease) return { ok: false, error: failure("internal", "coordination_lease_missing") };
      // A fresh unix open must be able to hand the client the facts its file records.
      if (presentation.kind === "open" && listener === "unix" && lease.operatorBinding === null) {
        return { ok: false, error: failure("internal", "coordination_operator_unavailable") };
      }
      return { ok: true, context: minted.context, lease };
    };
    /** Qualifying use before any work: a failure refuses the request; cancellation and the deadline keep their own answers. */
    const startActivity = async (lease: HeldLease) => {
      const stopped = () => timedOut ? new OperationError("unavailable", "request_timed_out", { retry: "retry" })
        : new OperationError("unavailable", "request_cancelled", { retry: "retry" });
      if (abort.signal.aborted) throw stopped();
      try { await lease.activity(abort.signal); } catch (error) {
        if (abort.signal.aborted) throw stopped();
        throw error;
      }
    };
    /**
     * Qualifying use at settlement, once and best effort. A failure leaves the
     * earlier recorded activity, which is never later than the actual one.
     */
    const settledActivity = async (lease: HeldLease) => {
      try { await lease.activity(); } catch { /* Conservative: the start's record stands. */ }
    };
    /**
     * The one write of a read or query, inside the runner's admitted phase. It
     * throws instead of writing when a write already began or the response can
     * no longer take one, so the runner reports `commit_failed`, never `committed`
     * for nothing written. A write that throws reaches the runner the same way.
     */
    const admitted = (write: () => void) => {
      if (written || response.headersSent || response.destroyed || response.writableEnded) throw new OperationError("internal", "release_commit_failed");
      written = true;
      write();
    };
    try {
      const parsed = path(request);
      if (!parsed.claimed || !parsed.operation || parsed.surface !== "api") {
        writeRefusal(failure("not_found", "operation_not_found")); return;
      }
      // Even a misconfigured registry cannot expose coordination-based work or
      // either human-only force operation to the worker listener.
      if (listener === "worker" && (parsed.operation === "project.wait" || isTestRunOperationId(parsed.operation) || isConfigurationOperationId(parsed.operation)
        || isSystemOperationId(parsed.operation) || isVaultOperationId(parsed.operation) || isUserBackupOperationId(parsed.operation) || isBackupOperationId(parsed.operation)
        || (isRemoteOperationId(parsed.operation) && !isWorkerProtocol(parsed.operation))
        || isWorkerRecoveryOperationId(parsed.operation) || parsed.operation.startsWith("claim.") || parsed.operation.startsWith("runtime."))) {
        writeRefusal(failure("not_found", "operation_not_found")); return;
      }
      if (request.method !== "POST") {
        response.setHeader("Allow", "POST");
        writeRefusal(failure("invalid_request", "method_not_allowed")); return;
      }
      if (!runtime.supported) {
        await mint(presentedCredentials(request), null);
        writeRefusal(failure("unauthenticated", "unknown_mode"));
        return;
      }
      if (closing || !runtime.eligible()) { writeRefusal(failure("unavailable", "release_not_eligible")); return; }
      const presented = presentedCredentials(request);
      const cookie = presented.providerSession !== null;
      let nativeHeaders: Headers | undefined;
      if (cookie) {
        // Without a configured browser origin this mode cannot accept a session.
        // Let the existing acceptance table choose its exact public refusal.
        if (!options.cookieBoundary) {
          const minted = await mint(presented, null);
          if (!minted.ok && minted.error.reason !== "provider_session_unavailable") writeRefusal(minted.error);
          else writeRefusal(failure("unauthenticated", "invalid_credential"));
          return;
        }
        authenticationRequestBoundary(request, options.cookieBoundary);
        const cookies = requestCookies(request.headers.cookie);
        authenticationRequestOrigin(request, options.cookieBoundary.origin);
        nativeHeaders = authenticationProviderHeaders(request);
        const session = cookies.get(SESSION_COOKIE);
        if (session !== undefined) nativeHeaders.set("cookie", `${SESSION_COOKIE}=${session}`);
        slot = runtime.requestBudget.acquire("initiating");
        if (!slot) { writeRefusal(failure("busy", "listener_capacity")); return; }
        if (response.writableFinished || response.destroyed) slot.responseFinished();
        // The browser checks the pinned configuration before any body read.
        // Reuse the current policy; preserve mint's acceptance-table refusals.
        // One browser's requests arrive together, so a contended check waits its turn while this request holds its slot.
        const checked = runtime.providerSessionEligibility();
        const eligibility = checked === "busy" ? await runtime.awaitProviderSessionEligibility(abort.signal) : checked;
        if (eligibility === "ineligible") {
          const minted = await mint(presented, null);
          // No session was resolved. Readiness may change during mint, but it
          // cannot turn this pre-body refusal into a credential verdict or success.
          if (!minted.ok && minted.error.reason !== "invalid_credential") writeRefusal(minted.error);
          else throw new OperationError("unavailable", "provider_session_unavailable", { retry: "retry" });
          return;
        }
      }
      if (!cookie && options.originAllowed && !options.originAllowed(request)) { writeRefusal(failure("forbidden", "origin_forbidden")); return; }
      // Do not let Node collapse singleton transport fields into an accepted value.
      validateOperationsSingletonHeaders(request, [IDEMPOTENCY_KEY_HEADER]);
      // Before the body: a presentation fault never reaches mint, the store or the provider.
      const coordination = operationsCoordination(request, listener, parsed.operation);
      if (cookie) authenticationJsonContentType(request);
      if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers["content-type"] ?? "")) throw new BoundaryError(400, "invalid_request");
      // A large operation holds one of the runtime's shared large slots from before its body until its work
      // and response settled; without one it is refused before any byte of the body is read.
      // The provider's resolution of a large API request's cookie, taken before its slot; the mint after the body stages it afresh.
      let resolved: { readonly session: VerifiedProviderSession | null } | undefined;
      if (isLargeOperation(parsed.operation) && (listener === "worker" || !isWorkerProtocol(parsed.operation))) {
        // Over the network, only a caller whose credential authenticates now may take a slot. The private unix
        // socket keeps its own owner unchanged.
        if (listener !== "unix") {
          if (nativeHeaders) {
            // Within the browser request budget taken above, after every origin and header guard.
            const resolution = runtime.resolveSession(nativeHeaders, { signal: abort.signal });
            started.push(resolution.settled);
            resolved = { session: (await resolution.result)?.session ?? null };
          }
          const checked = operationsLargeRequestCredentials(runtime, listener, presented, resolved?.session ?? null);
          if (!checked.ok) { writeRefusal(checked.error); return; }
        }
        const large = acquireLargeOperation(runtime);
        if (!large) { writeRefusal(failure("busy", "listener_capacity")); return; }
        leases.push(large);
      }
      const responseLimit = operationsResponseLimit(limits, parsed.operation);
      const deadline = runtime.runtime.now() + limits.deadlineMs;
      const body = parseStrictJson(await readBoundedBody(request, {
        limit: operationsBodyLimit(limits, listener, parsed.operation),
        timeoutMs: limits.deadlineMs, signal: abort.signal,
      }), operationsJsonLimit(limits, parsed.operation));
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new BoundaryError(400, "invalid_request");
      // The mint verifies the current credential again, a cookie resolved before the slot included.
      let session: VerifiedProviderSession | null = resolved?.session ?? null;
      if (nativeHeaders && !resolved) {
        const resolution = runtime.resolveSession(nativeHeaders, { signal: abort.signal });
        started.push(resolution.settled);
        session = (await resolution.result)?.session ?? null;
      }
      const minted = await mint(presented, session, coordination);
      if (!minted.ok) { writeRefusal(minted.error, minted.retryAfterSeconds); return; }
      const operation = runtime.registry.get(parsed.operation);
      if (!operation) { writeRefusal(failure("not_found", "operation_not_found")); return; }
      const { lease } = minted;
      if (operation.id === EVENTS_SUBSCRIBE) {
        const header = request.headers[IDEMPOTENCY_KEY_HEADER];
        const opening = await openOperationsEvents({
          runner: runtime.runner, operation, context: minted.context, body, response, idempotencyKey: typeof header === "string" ? header : undefined,
          eligible: () => !closing && runtime.eligible(), deadline, signal: abort.signal,
          refuse(error: PublicOperationError) { admitted(() => { operationsFailure(response, error); }); },
        });
        if (opening.status === "opened") {
          written = true;
          streaming = true;
          // From here the stream has its own budget: the request's deadline and slots end now, `stop` still ends it.
          timer.stop();
          finished();
          const open: Promise<void> = opening.closed.then(() => { streams.delete(open); detach(); });
          streams.add(open);
        } else if (opening.status === "commit_failed") { written = true; terminateOperationsResponse(response); }
        else if (opening.status === "refused") writeRefusal(opening.error);
        return;
      }
      // A bound project or application request records qualifying use when its accepted work starts and settles.
      const qualifying = lease !== undefined && !UNQUALIFIED.has(operation.id);
      if (qualifying) await startActivity(lease);
      try {
        // Passed for every kind: the runner refuses a key on anything that does not retain.
        const header = request.headers[IDEMPOTENCY_KEY_HEADER];
        const idempotencyKey = typeof header === "string" ? header : undefined;
        if (operation.kind === "mutation") {
          const released = await runtime.runner.mutationRelease(operation, minted.context, body, {
            eligible: () => !closing && runtime.eligible(), connected, deadline: deadline + extendDeadline(runtimeExtensionMs(operation.id, body)), signal: abort.signal, idempotencyKey,
            commit(value: object) {
              written = true;
              settling = { id: operation.id, value };
              const serialized = JSON.stringify(value);
              // The operation's size proof keeps its DTO below the ceiling. An oversized one is a failed
              // delivery (the runner classifies it with this invocation's effect), never a misleading envelope.
              if (Buffer.byteLength(serialized) > responseLimit) throw new OperationError("payload_too_large", "response_too_large");
              writeOperationsResponse(response, 200, serialized, freshOperator(listener, operation.id, lease, value));
            },
            // Inside the admitted phase that established the refusal.
            refuse(error: PublicOperationError) { written = true; operationsFailure(response, error); },
          });
          if (released.status === "commit_failed") { written = true; terminateOperationsResponse(response); }
          // Only the runner's returned refusals (policy, refused admission, invalid options) are written here, as returned.
          else if (released.status === "refused") writeRefusal(released.error);
          return;
        }
        // Only the two bounded waits use wait release. Each extends the deadline by its actual wait:
        // the timer and the runner's absolute deadline by the same normalized `timeoutMs`, or both by nothing
        // when the original deadline already elapsed (the request then expires now).
        const wait = operation.kind === "stream" && isOperationsWait(operation.id);
        const releaseDeadline = wait ? deadline + extendDeadline(operationsWaitExtensionMs(operation.id, body))
          : operation.kind === "query" ? deadline + extendDeadline(runtimeExtensionMs(operation.id)) : deadline;
        const releaseOptions = {
          eligible: () => !closing && runtime.eligible(), connected, deadline: releaseDeadline, signal: abort.signal, idempotencyKey,
          commit(value: object) {
            const serialized = JSON.stringify(value);
            admitted(() => {
              // This refusal is itself committed inside admission. Returning normally
              // reports `committed` to the runner, preventing a second, outside-phase write.
              if (Buffer.byteLength(serialized) > responseLimit) operationsFailure(response, failure("payload_too_large", "response_too_large"));
              else writeOperationsResponse(response, 200, serialized);
            });
          },
          // The operation's own refusal (authorization, input, a query's step), written once
          // inside the admitted phase that established it.
          refuse(error: PublicOperationError) { admitted(() => { operationsFailure(response, error); }); },
        };
        // Reads, queries and the wait release their values and their own refusals inside an admitted phase.
        const result = wait
          ? await runtime.runner.waitRelease(operation, minted.context, body, releaseOptions)
          : operation.kind === "query"
            ? await runtime.runner.queryRelease(operation, minted.context, body, releaseOptions)
            : await runtime.runner.readRelease(operation, minted.context, body, releaseOptions);
        // `commit_failed`: the one attempt may have written part of a response; nothing replaces it.
        if (result.status === "commit_failed") { written = true; terminateOperationsResponse(response); }
        // Only the runner's undelivered refusals (the release policy, a refused admission) are written here.
        else if (result.status === "refused") writeRefusal(result.error);
      } finally {
        if (qualifying) await settledActivity(lease);
      }
    } catch (error) {
      // After a write began or a delivery failed, `writeRefusal` terminates instead of writing.
      writeRefusal(operationsRequestFailure(error, abort.signal, timedOut));
    } finally {
      // Never relinquish ownership merely because the handler returned or the client disconnected.
      // settle is called once; failed cleanup retains capacity. No race against
      // result cancellation: the provider's settled promise owns its real work.
      try { if (slot) await slot.settle(Promise.all(started)); else await Promise.all(started); }
      finally {
        await completed;
        // After the actual work and the response's finish or close, whatever the outcome.
        if (runtime.supported && settling) runtime.settled?.(settling.id, settling.value);
        for (const release of leases.splice(0)) release();
        timer.stop();
        if (!streaming) detach();
      }
    }
  };
  return {
    claims(request: IncomingMessage) { const parsed = path(request); return parsed.claimed; },
    preflight,
    handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
      if (!preflight(request, response)) return Promise.resolve();
      if (closing || (!options.externallyOwned && accepted.size >= limits.maxInFlight)) {
        fallbackFailure(response, failure("busy", "listener_capacity")); return Promise.resolve();
      }
      const work = execute(request, response);
      if (!options.externallyOwned) {
        accepted.add(work);
        const forget = () => { accepted.delete(work); }; work.then(forget, forget);
      }
      return work;
    },
    stop() { closing = true; for (const cancel of cancellations) cancel(); },
    async drain() {
      await Promise.allSettled([...accepted]);
      await Promise.allSettled([...streams]);
    },
  };
}

/** Shared raw singleton validation; credentials retain multiplicity for mint. */
export function validateOperationsSingletonHeaders(request: IncomingMessage, additional: readonly string[] = []): void {
  const single = new Set(["host", "origin", "content-type", "content-length", "content-encoding", "transfer-encoding", ...additional]);
  const seen = new Set<string>();
  for (let i = 0; i < request.rawHeaders.length; i += 2) {
    const name = request.rawHeaders[i].toLowerCase();
    if (single.has(name) && seen.has(name)) throw new BoundaryError(400, "invalid_request");
    seen.add(name);
  }
}
