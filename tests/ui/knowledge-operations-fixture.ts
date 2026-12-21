import { createHash } from "node:crypto";
import type { Page, Request } from "@playwright/test";
import type { ControllerDashboardResponse } from "../../src/shared/contracts";
import { isLegacyKnowledgeOperation } from "../../src/shared/contracts/knowledge";
import {
  isKnowledgeAttachmentName, knowledgeAttachmentNames, parseKnowledgeAttachment, type KnowledgeAttachmentName,
} from "../../src/shared/contracts/knowledge-attachment-operations";
import type { KnowledgeAttachment, KnowledgeAttachmentLimits, KnowledgeAttachmentPolicy, KnowledgeAttachmentRecordKind, KnowledgeLimitViolation, KnowledgeQuotaUsage } from "../../src/shared/contracts/knowledge-attachments";
import { isKnowledgeContentWrite, knowledgeContentNames, parseKnowledgeContent, type KnowledgeContentName } from "../../src/shared/contracts/knowledge-content";
import { COORDINATION_HEADER, installationIdentity, operationRefusal, type CoordinationFixture, type OperationAnswer } from "./coordination-fixture";
import { mountDashboard, type FixtureRegistry } from "./dashboard-fixture";

/**
 * The Knowledge surface of the installation dashboard as the controller serves it after D3-2c, for the
 * static-export fixtures. It runs in Node, never in the page, and answers through `mountDashboard`, so
 * every Knowledge request first passes that fixture's credential rules and coordination admission.
 *
 * - The 26 content operations, `knowledge.create_thread` and the five attachment operations are
 *   `POST /api/operations/knowledge.<name>` with the raw input as the body. A content input must pass the
 *   contract's own parser (`parseKnowledgeContent`), an attachment input `parseKnowledgeAttachment`; thread
 *   creation takes exactly `{projectId, title, body}`. A content write carries its key in `Idempotency-Key`
 *   alone, in the runner's grammar; an upload may carry one there; a read carries none. A committed keyed
 *   write is retained under its key: the same key and body replays the retained answer without running any
 *   handler, another body is `conflict`/`idempotency_conflict`. A refusal retains nothing.
 * - A content write and an upload answer `{ value }` and thread creation `{ thread }`; a read answers its object.
 * - An attachment `{ result }` must be what the controller's release projection lets out
 *   (`knowledgeAttachmentProblem`): exact keys, real SHA-256 digests and sizes, policy totals derived from
 *   the limits and usage, a download of the requested file with `disposition: "attachment"` and canonical
 *   base64 of exactly its bytes. Anything else is a fixture mistake: it is refused as the controller refuses
 *   a faulty projection (`internal`/`invalid_projection`) and recorded as a violation. A test that needs a
 *   malformed or foreign reply sends it as an `OperationAnswer`, which is delivered exactly as given.
 * - `knowledge.attachments` lists nothing unless a handler answers it.
 * - The legacy `POST /api/knowledge` route serves the three names deferred to D3-3 only (project archive,
 *   restore and runtime linking), with the session's credential and neither a coordination presentation
 *   nor an idempotency header. No installation view sends them, so every request there is a violation in
 *   these tests unless a legacy handler answers it.
 *
 * Anything else the page sends to either route is a violation: it is answered as the controller would
 * refuse it, recorded in `violations` and copied into the dashboard's `errors`, which the tests assert empty.
 * Project discovery (`project.list`, `project.status`) and `session.describe` stay with `mountDashboard`'s
 * registry; a handler may still answer them, for example to refuse one read.
 */

/** The content operations and thread creation; the attachment family is `KNOWLEDGE_ATTACHMENT_NAMES`. */
export const KNOWLEDGE_OPERATION_NAMES: readonly string[] = Object.freeze([...knowledgeContentNames, "create_thread"]);
/** The five attachment operations (D3-2c), on the operations surface like the content operations. */
export const KNOWLEDGE_ATTACHMENT_NAMES: readonly string[] = Object.freeze([...knowledgeAttachmentNames]);
const isContentName = (name: string): name is KnowledgeContentName | "create_thread" => KNOWLEDGE_OPERATION_NAMES.includes(name);
const isAttachmentName = (name: string): name is KnowledgeAttachmentName => isKnowledgeAttachmentName(name);
/** A content write or thread creation: it must carry an idempotency key. An upload's key is optional. */
export const isKnowledgeWriteName = (name: string): boolean =>
  name === "create_thread" || (isContentName(name) && isKnowledgeContentWrite(name as KnowledgeContentName));
/** Any retained mutation of the family: the content writes, thread creation and the upload. */
const isMutation = (name: string) => isKnowledgeWriteName(name) || name === "create_attachment";

/** The runner's idempotency key grammar. */
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;
const JSON_TYPE = /^application\/json\b/i;
const KNOWLEDGE_PREFIX = "knowledge.";

/** One admitted request to `/api/operations/knowledge.*`, as the fixture received it. */
export interface KnowledgeCall {
  /** The operation's suffix, such as `tasks`, `create_thread` or `attachment`. */
  name: string;
  input: Record<string, unknown>;
  idempotencyKey: string | null;
  authorization: string | null;
  cookie: string | null;
  productToken: string | null;
  /** The `Coordination-Session` header, or null for an unbound request. */
  coordination: string | null;
}

/** One request to the legacy `/api/knowledge` route. */
export interface LegacyKnowledgeCall {
  operation: string;
  input: Record<string, unknown>;
  authorization: string | null;
  cookie: string | null;
  productToken: string | null;
  coordination: string | null;
  idempotencyKey: string | null;
}

/**
 * What a handler makes of a request: `{ result }` succeeds through the controller's envelope (a write is
 * retained under its key), an `OperationAnswer` is sent exactly as given and retains nothing, `"abort"` drops
 * the connection, and `undefined` leaves the request to the next handler.
 */
export type KnowledgeOutcome = { result: unknown } | OperationAnswer | "abort" | undefined;
/** Answers a request to `/api/operations/<operation>`; `call.name` is the Knowledge suffix or the whole ID of another operation. */
export type KnowledgeHandler = (call: KnowledgeCall, request: Request) => KnowledgeOutcome | Promise<KnowledgeOutcome>;
/**
 * A legacy answer. `settled` runs once the fixture's fulfilment ends, with `false` when the page had already abandoned
 * the request.
 */
export interface LegacyAnswer { status?: number; json: unknown; settled?: (delivered: boolean) => void }
/** Answers a legacy request: a `LegacyAnswer`, `"abort"`, or `undefined` for the next handler. */
export type LegacyHandler = (call: LegacyKnowledgeCall) => LegacyAnswer | "abort" | undefined | Promise<LegacyAnswer | "abort" | undefined>;

/** The controller's released refusals the views map, each with the effect its operation may release. */
export const knowledgeRefusal = {
  notFound: () => operationRefusal("not_found", 404, "resource_not_found", "none"),
  forbidden: (reason = "permission_denied") => operationRefusal("forbidden", 403, reason, "none"),
  unauthenticated: (reason = "invalid_credential") => operationRefusal("unauthenticated", 401, reason, "reauthenticate"),
  /** A read's retryable unavailability, or a write's with `not_started`. */
  unavailable: (effect: string | null = null) => operationRefusal("unavailable", 503, "temporarily_unavailable", "retry", effect),
  revisionConflict: () => operationRefusal("conflict", 409, "revision_conflict", "none", "not_started"),
  idempotencyConflict: () => operationRefusal("conflict", 409, "idempotency_conflict", "none", "not_started"),
  invalidInput: (effect: string | null = null) => operationRefusal("invalid_request", 400, "invalid_input", "none", effect),
  /** A write refused as stale at its final phase, after its effect committed. */
  coordinationClosedAfterCommit: () => operationRefusal("unauthenticated", 401, "coordination_session_not_live", "reauthenticate", "committed"),
};

export interface KnowledgeOperationsFixture {
  /** Every admitted Knowledge request on the operations surface, in arrival order. */
  calls: KnowledgeCall[];
  /** Every request to the legacy route, in arrival order. */
  legacy: LegacyKnowledgeCall[];
  /** Requests the controller would refuse because the page broke the contract; also copied into the dashboard's `errors`. */
  violations: string[];
  /** Keys of committed writes and the body each was committed with. */
  committed: Map<string, { name: string; body: string }>;
  /** Registers a handler before the earlier ones; returns its removal. */
  handle(handler: KnowledgeHandler): () => void;
  /** Registers a legacy handler before the earlier ones; returns its removal. */
  handleLegacy(handler: LegacyHandler): () => void;
  /** The next keyed write that commits keeps its effect and retained answer, but its connection drops before the answer. */
  loseNextWrite(): void;
  /** The `mountDashboard` hook: answers one admitted request, or null to leave it to the registry. */
  serve(request: Request, operation: string): Promise<OperationAnswer | "abort" | null>;
  /** Installs the legacy route on `page`; `mountKnowledgeDashboard` does this before the first page load. */
  installLegacy(page: Page): Promise<void>;
  /** Copies violations into `sink` from now on (the dashboard's `errors`), including the ones already recorded. */
  report(sink: string[]): void;
}

const headerOf = (request: Request, name: string) => request.headers()[name] ?? null;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const exactKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

export function createKnowledgeOperations(): KnowledgeOperationsFixture {
  const handlers: KnowledgeHandler[] = [];
  const legacyHandlers: LegacyHandler[] = [];
  const retained = new Map<string, { name: string; body: string; answer: OperationAnswer }>();
  const sinks: string[][] = [];
  let loseWrite = false;

  const violation = (message: string) => {
    fixture.violations.push(message);
    for (const sink of sinks) sink.push(message);
  };
  const register = <T>(list: T[], handler: T) => {
    list.unshift(handler);
    return () => { const index = list.indexOf(handler); if (index >= 0) list.splice(index, 1); };
  };

  /** The controller's refusal of an input the contract does not admit, or null when the request is well formed. */
  const contractRefusal = (name: string, request: Request, body: unknown, key: string | null): OperationAnswer | null => {
    const write = isMutation(name);
    const effect = write ? "not_started" : null;
    if (!JSON_TYPE.test(headerOf(request, "content-type") ?? "")) {
      violation(`knowledge.${name}: content type ${headerOf(request, "content-type")}`);
      return operationRefusal("invalid_request", 400, "unsupported_media_type", "none", effect);
    }
    if (isKnowledgeWriteName(name) && (key === null || !IDEMPOTENCY_KEY.test(key))) {
      violation(`knowledge.${name}: write without a valid Idempotency-Key`);
      return operationRefusal("invalid_request", 400, "idempotency_key_required", "none", effect);
    }
    if (name === "create_attachment" && key !== null && !IDEMPOTENCY_KEY.test(key)) {
      violation(`knowledge.${name}: Idempotency-Key outside the runner's grammar`);
      return operationRefusal("invalid_request", 400, "invalid_idempotency_key", "none", effect);
    }
    if (!write && key !== null) {
      violation(`knowledge.${name}: read with an Idempotency-Key`);
      return operationRefusal("invalid_request", 400, "idempotency_not_supported", "none");
    }
    if (!isObject(body)) {
      violation(`knowledge.${name}: body is not a JSON object`);
      return knowledgeRefusal.invalidInput(effect);
    }
    if (Object.hasOwn(body, "idempotencyKey")) {
      violation(`knowledge.${name}: idempotencyKey inside the input`);
      return knowledgeRefusal.invalidInput(effect);
    }
    if (name === "create_thread") {
      if (!exactKeys(body, ["projectId", "title", "body"]) || [body.projectId, body.title, body.body].some(value => typeof value !== "string" || !value.trim())) {
        violation(`knowledge.create_thread: input ${JSON.stringify(body)}`);
        return knowledgeRefusal.invalidInput(effect);
      }
      return null;
    }
    try {
      if (isAttachmentName(name)) parseKnowledgeAttachment(name, body);
      else parseKnowledgeContent(name as KnowledgeContentName, body);
    } catch {
      violation(`knowledge.${name}: input refused by the contract ${JSON.stringify(body).slice(0, 512)}`);
      return knowledgeRefusal.invalidInput(effect);
    }
    return null;
  };

  /** The controller's success envelope of one operation's result. */
  const envelope = (name: string, result: unknown): OperationAnswer =>
    ({ status: 200, json: name === "create_thread" ? { thread: result } : isMutation(name) ? { value: result } : result });

  const runHandlers = async (call: KnowledgeCall, request: Request): Promise<KnowledgeOutcome> => {
    for (const handler of [...handlers]) {
      const outcome = await handler(call, request);
      if (outcome !== undefined) return outcome;
    }
    return undefined;
  };

  const fixture: KnowledgeOperationsFixture = {
    calls: [],
    legacy: [],
    violations: [],
    committed: new Map(),
    handle: handler => register(handlers, handler),
    handleLegacy: handler => register(legacyHandlers, handler),
    loseNextWrite() { loseWrite = true; },
    report(sink) {
      sinks.push(sink);
      sink.push(...fixture.violations);
    },
    async serve(request, operation) {
      let body: unknown;
      try { body = request.postDataJSON(); } catch { body = request.postData(); }
      const call: KnowledgeCall = {
        name: operation.startsWith(KNOWLEDGE_PREFIX) ? operation.slice(KNOWLEDGE_PREFIX.length) : operation,
        input: isObject(body) ? body : {}, idempotencyKey: headerOf(request, "idempotency-key"),
        authorization: headerOf(request, "authorization"), cookie: headerOf(request, "cookie"),
        productToken: headerOf(request, "x-worktree-control-token"), coordination: headerOf(request, COORDINATION_HEADER),
      };
      // Project discovery and the description stay with the registry unless a handler answers them.
      if (!operation.startsWith(KNOWLEDGE_PREFIX)) {
        const outcome = await runHandlers(call, request);
        if (outcome === undefined) return null;
        if (outcome === "abort") return "abort";
        return "result" in outcome ? { status: 200, json: outcome.result } : outcome;
      }
      const { name } = call;
      if (!isContentName(name) && !isAttachmentName(name)) {
        violation(`${operation}: not an operation of the Knowledge family`);
        return operationRefusal("not_found", 404, "unknown_operation", "none");
      }
      fixture.calls.push(call);
      const refused = contractRefusal(name, request, body, call.idempotencyKey);
      if (refused) return refused;
      // An unkeyed upload is permitted and retains nothing.
      const write = isMutation(name) && call.idempotencyKey !== null;
      const fingerprint = JSON.stringify(body);
      if (write) {
        const earlier = retained.get(call.idempotencyKey!);
        // The runner replays a completed request with the same key and input, and refuses another input.
        if (earlier) return earlier.name === name && earlier.body === fingerprint ? earlier.answer : knowledgeRefusal.idempotencyConflict();
      }
      let outcome = await runHandlers(call, request);
      // A record's attachment listing is empty unless a test says otherwise.
      if (outcome === undefined && name === "attachments") outcome = { result: { items: [], nextOffset: null } };
      if (outcome === undefined) {
        violation(`${operation}: no fixture answer for ${fingerprint.slice(0, 512)}`);
        return knowledgeRefusal.notFound();
      }
      if (outcome === "abort") return "abort";
      if (!("result" in outcome)) {
        const error: unknown = isObject(outcome.json) ? outcome.json.error : undefined;
        if (!isMutation(name) && isObject(error) && error.effect !== null && error.effect !== undefined) violation(`${operation}: a read refusal released an effect`);
        return outcome;
      }
      if (isAttachmentName(name)) {
        const problem = knowledgeAttachmentProblem(name, call.input, outcome.result);
        if (problem !== null) {
          violation(`${operation}: the fixture's result is not one the controller releases: ${problem}`);
          return operationRefusal("internal", 500, "invalid_projection", "none", isMutation(name) ? "unknown" : null);
        }
      }
      // A retained answer is a snapshot: later changes of the test's model never reach a replay.
      const answer = envelope(name, write ? structuredClone(outcome.result) : outcome.result);
      if (write) {
        retained.set(call.idempotencyKey!, { name, body: fingerprint, answer });
        fixture.committed.set(call.idempotencyKey!, { name, body: fingerprint });
        if (loseWrite) { loseWrite = false; return "abort"; }
      }
      return answer;
    },
    async installLegacy(page) {
      await page.route("**/api/knowledge", async route => {
        const request = route.request();
        let parsed: unknown;
        try { parsed = request.postDataJSON(); } catch { parsed = null; }
        const operation = isObject(parsed) && typeof parsed.operation === "string" ? parsed.operation : "";
        const call: LegacyKnowledgeCall = {
          operation, input: isObject(parsed) && isObject(parsed.input) ? parsed.input : {},
          authorization: headerOf(request, "authorization"), cookie: headerOf(request, "cookie"), productToken: headerOf(request, "x-worktree-control-token"),
          coordination: headerOf(request, COORDINATION_HEADER), idempotencyKey: headerOf(request, "idempotency-key"),
        };
        fixture.legacy.push(call);
        const refuse = (message: string, status = 404, code = "unknown_operation") => {
          violation(`/api/knowledge ${operation || "(no operation)"}: ${message}`);
          return route.fulfill({ status, json: { code, error: "Refused by the fixture." } }).catch(() => undefined);
        };
        if (request.method() !== "POST") return refuse(`method ${request.method()}`, 405, "method_not_allowed");
        if (!isLegacyKnowledgeOperation(operation)) return refuse("this operation left the legacy route in D3-2b or D3-2c");
        if (call.coordination !== null) return refuse("presented a coordination session", 400, "invalid_request");
        if (call.idempotencyKey !== null) return refuse("sent an Idempotency-Key header", 400, "invalid_request");
        if (call.productToken !== null) return refuse("sent the product header", 401, "invalid_credential");
        for (const handler of [...legacyHandlers]) {
          const answer = await handler(call);
          if (answer === undefined) continue;
          // The page may abandon a superseded request before the fixture answers.
          if (answer === "abort") return route.abort("failed").catch(() => undefined);
          const delivered = await route.fulfill({ status: answer.status ?? 200, json: answer.json }).then(() => true, () => false);
          answer.settled?.(delivered);
          return;
        }
        return refuse("no fixture answer");
      });
    },
  };
  return fixture;
}

/**
 * Answers the next request of `name` (a Knowledge suffix or another operation's ID) once with `outcome`, whoever
 * sends it. Discovery reads are the shell's operations too, so a test arms this right before a Knowledge action
 * while the shell is idle.
 */
export function answerOnce(knowledge: KnowledgeOperationsFixture, name: string, outcome: Exclude<KnowledgeOutcome, undefined>) {
  let armed = true;
  const remove = knowledge.handle(call => {
    if (!armed || call.name !== name) return undefined;
    armed = false;
    remove();
    return outcome;
  });
  return { consumed: () => !armed };
}

/** A Knowledge project of the registry without registrations, as `project.list` and `project.status` release it. */
export const knowledgeRegistryProject = (projectId: string, name: string, status: "active" | "archived" = "active") =>
  ({ projectId, name, status, registrationIds: [] as string[] });

/**
 * `mountDashboard` with the Knowledge surface: the operations hook, the registry the views discover
 * their projects in, and the legacy route; violations reach the returned `errors`.
 */
export async function mountKnowledgeDashboard(page: Page, data: ControllerDashboardResponse,
  options: NonNullable<Parameters<typeof mountDashboard>[2]> & { registry: FixtureRegistry }, knowledge: KnowledgeOperationsFixture = createKnowledgeOperations()) {
  const dashboard = await mountDashboard(page, data, {
    ...options, operationApi: (request, operation) => knowledge.serve(request, operation),
    // Registered after the fixture's catch-all, so it takes precedence, and before the first page load.
    beforeGoto: async () => { await knowledge.installLegacy(page); await options.beforeGoto?.(); },
  });
  knowledge.report(dashboard.errors);
  return { ...dashboard, knowledge, registry: options.registry };
}

// Attachment DTOs (D3-2c) ---------------------------------------------------------------------------

/** The lowercase hexadecimal SHA-256 of `bytes`. */
export const sha256Hex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** The fields of a stored attachment a test chooses; the size and digest always come from its bytes. */
export interface KnowledgeAttachmentFields {
  id: string; projectId: string; recordKind: KnowledgeAttachmentRecordKind; recordId: string; filename: string; mediaType: string;
  relativePath?: string; createdBy?: string; createdAt?: string;
}

/** A stored attachment row as the controller lists it, with the real size and SHA-256 of `bytes`. */
export function knowledgeAttachmentFile(fields: KnowledgeAttachmentFields, bytes: Uint8Array): KnowledgeAttachment {
  const { relativePath, createdBy = "owner", createdAt = "2026-01-01T00:00:00.000Z", ...rest } = fields;
  return { id: rest.id, projectId: rest.projectId, recordKind: rest.recordKind, recordId: rest.recordId, filename: rest.filename,
    ...(relativePath === undefined ? {} : { relativePath }), mediaType: rest.mediaType, size: bytes.byteLength, sha256: sha256Hex(bytes), createdBy, createdAt };
}

/** The `knowledge.attachment` result for `file` and its stored bytes. */
export const knowledgeAttachmentDownload = (file: KnowledgeAttachment, bytes: Uint8Array) =>
  ({ attachment: file, dataBase64: Buffer.from(bytes).toString("base64"), disposition: "attachment" as const });

/** The project violations of `used` plus `incoming`, in the controller's order. */
function projectViolations(limits: KnowledgeAttachmentLimits, used: KnowledgeQuotaUsage, incoming: KnowledgeQuotaUsage): KnowledgeLimitViolation[] {
  const result: KnowledgeLimitViolation[] = [];
  for (const [constraint, key, unit] of [["projectBytes", "bytes", "bytes"], ["projectFiles", "files", "records"]] as const) {
    const limit = limits[constraint];
    if (used[key] + incoming[key] > limit) result.push({ constraint, unit, used: used[key], limit, incoming: incoming[key], remaining: Math.max(0, limit - used[key]) });
  }
  return result;
}

/** The exceeded constraints the controller derives from a policy's limits, usage and largest file. */
function policyExceeded(limits: KnowledgeAttachmentLimits, used: KnowledgeQuotaUsage, largestFileBytes: number): KnowledgeLimitViolation[] {
  const result = projectViolations(limits, used, { bytes: 0, files: 0 });
  if (largestFileBytes > limits.fileBytes) result.push({ constraint: "fileBytes", unit: "bytes", used: largestFileBytes, limit: limits.fileBytes, incoming: 0, remaining: 0 });
  return result;
}

/** The `knowledge.attachment_policy` result: `remaining` and `exceeded` derived as the controller derives them. */
export function knowledgeAttachmentPolicy(projectId: string, limits: KnowledgeAttachmentLimits, used: KnowledgeQuotaUsage, largestFileBytes: number): KnowledgeAttachmentPolicy {
  return { projectId, limits, used, largestFileBytes,
    remaining: { bytes: Math.max(0, limits.projectBytes - used.bytes), files: Math.max(0, limits.projectFiles - used.files) },
    exceeded: policyExceeded(limits, used, largestFileBytes), accounting: "logical_attachment_records", physicalDiskUsage: null };
}

const ATTACHMENT_KEYS = ["id", "projectId", "recordKind", "recordId", "filename", "mediaType", "size", "sha256", "createdBy", "createdAt"] as const;
const SHA256 = /^[a-f0-9]{64}$/;
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const sameJson = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

/** Why `row` is not a released attachment of `scope`, or null. */
function attachmentRowProblem(row: unknown, scope: Partial<Record<"id" | "projectId" | "recordKind" | "recordId", unknown>>): string | null {
  if (!isObject(row)) return "an attachment is not an object";
  const keys: readonly string[] = Object.hasOwn(row, "relativePath") ? [...ATTACHMENT_KEYS, "relativePath"] : ATTACHMENT_KEYS;
  if (!exactKeys(row, keys)) return `attachment keys ${Object.keys(row).join(",")}`;
  if (!["thread", "reply", "task", "memory"].includes(row.recordKind as string)) return `record kind ${String(row.recordKind)}`;
  for (const key of ["id", "projectId", "recordId", "filename", "mediaType", "createdBy", "createdAt"] as const) {
    if (typeof row[key] !== "string" || !row[key]) return `attachment ${key} is not a non-empty string`;
  }
  if (!isCount(row.size)) return "attachment size is not a byte count";
  if (typeof row.sha256 !== "string" || !SHA256.test(row.sha256)) return `attachment ${String(row.id)} has no real SHA-256 digest`;
  if (row.relativePath !== undefined && (row.recordKind !== "memory" || typeof row.relativePath !== "string" || row.relativePath.split("/").at(-1) !== row.filename)) {
    return "a relative path outside an imported memory attachment or not ending in its filename";
  }
  for (const [key, expected] of Object.entries(scope)) if (row[key] !== expected) return `attachment ${key} ${String(row[key])} is not the requested ${String(expected)}`;
  return null;
}

function policyProblem(value: unknown, projectId: unknown): string | null {
  if (!isObject(value)) return "a policy is not an object";
  if (!exactKeys(value, ["projectId", "limits", "used", "largestFileBytes", "remaining", "exceeded", "accounting", "physicalDiskUsage"])) return `policy keys ${Object.keys(value).join(",")}`;
  if (value.projectId !== projectId) return `policy of ${String(value.projectId)}, not ${String(projectId)}`;
  const { limits, used, largestFileBytes } = value as unknown as KnowledgeAttachmentPolicy;
  if (!isObject(limits) || !exactKeys(limits, ["fileBytes", "projectBytes", "projectFiles"]) || ![limits.fileBytes, limits.projectBytes, limits.projectFiles].every(item => isCount(item) && item > 0)) return "policy limits";
  if (!isObject(used) || !exactKeys(used, ["bytes", "files"]) || !isCount(used.bytes) || !isCount(used.files)) return "policy usage";
  if (!isCount(largestFileBytes) || largestFileBytes > used.bytes || (used.files === 0 && used.bytes !== 0)) return "policy largest file or usage totals";
  if (value.accounting !== "logical_attachment_records" || value.physicalDiskUsage !== null) return "policy accounting";
  const expected = knowledgeAttachmentPolicy(String(projectId), limits, used, largestFileBytes);
  if (!sameJson(value.remaining, expected.remaining)) return "policy remaining is not derived from its limits and usage";
  if (!sameJson(value.exceeded, expected.exceeded)) return "policy exceeded is not derived from its limits, usage and largest file";
  return null;
}

/**
 * Why `result` is not what the controller's release projection lets out for `name` and `input`, or null
 * (see the module comment). The batch check is checked at its policy and top level only: no view sends it.
 */
export function knowledgeAttachmentProblem(name: KnowledgeAttachmentName, input: Record<string, unknown>, result: unknown): string | null {
  if (!isObject(result)) return "the result is not an object";
  switch (name) {
    case "attachments": {
      if (!exactKeys(result, ["items", "nextOffset"]) || !Array.isArray(result.items)) return `listing keys ${Object.keys(result).join(",")}`;
      const limit = typeof input.limit === "number" ? input.limit : 25, offset = typeof input.offset === "number" ? input.offset : 0;
      if (result.items.length > limit) return "a listing longer than its page";
      const ids = new Set<unknown>();
      for (const row of result.items) {
        const problem = attachmentRowProblem(row, { projectId: input.projectId, recordKind: input.recordKind, recordId: input.recordId });
        if (problem) return problem;
        if (ids.has((row as Record<string, unknown>).id)) return "a listing repeats an attachment";
        ids.add((row as Record<string, unknown>).id);
      }
      if (result.nextOffset !== null && (result.items.length !== limit || result.nextOffset !== offset + limit)) return "a further page after a short page or at another offset";
      return null;
    }
    case "attachment_policy": return policyProblem(result, input.projectId);
    case "attachment": {
      if (!exactKeys(result, ["attachment", "dataBase64", "disposition"])) return `download keys ${Object.keys(result).join(",")}`;
      if (result.disposition !== "attachment") return `disposition ${String(result.disposition)}`;
      const problem = attachmentRowProblem(result.attachment, { projectId: input.projectId, id: input.attachmentId });
      if (problem) return problem;
      const file = result.attachment as unknown as KnowledgeAttachment;
      if (typeof result.dataBase64 !== "string") return "dataBase64 is not text";
      const bytes = Buffer.from(result.dataBase64, "base64");
      if (bytes.toString("base64") !== result.dataBase64) return "dataBase64 is not canonical padded base64";
      if (bytes.byteLength !== file.size || sha256Hex(bytes) !== file.sha256) return `the bytes of ${file.id} do not have its size and SHA-256`;
      return null;
    }
    case "create_attachment": {
      if (typeof input.dataBase64 !== "string") return "an upload without data";
      const bytes = Buffer.from(input.dataBase64, "base64");
      if (Object.hasOwn(result, "relativePath")) return "a written attachment with a relative path";
      const problem = attachmentRowProblem(result, { projectId: input.projectId, recordKind: input.recordKind, recordId: input.recordId });
      if (problem) return problem;
      if (result.filename !== input.filename || result.mediaType !== input.mediaType) return "a written attachment with another filename or media type";
      if (result.size !== bytes.byteLength || result.sha256 !== sha256Hex(bytes)) return "a written attachment with another size or SHA-256 than the data sent";
      return null;
    }
    case "check_attachment_batch": {
      if (!exactKeys(result, Object.hasOwn(result, "evidence")
        ? ["policy", "accepted", "incoming", "violations", "replayedFiles", "reservesCapacity", "atomicUpload", "evidence"]
        : ["policy", "accepted", "incoming", "violations", "replayedFiles", "reservesCapacity", "atomicUpload"])) return `preflight keys ${Object.keys(result).join(",")}`;
      if (result.reservesCapacity !== false || result.atomicUpload !== false) return "a preflight that reserves capacity or is atomic";
      if (!Array.isArray(result.violations) || result.accepted !== (result.violations.length === 0)) return "a preflight whose acceptance contradicts its violations";
      return policyProblem(result.policy, input.projectId);
    }
  }
  return "an operation outside the attachment family";
}

/**
 * Why the admitted attachment requests did not travel like the content reads, or nothing: each is an
 * unkeyed read with the session's `authorization` alone (null in open mode), no cookie or product
 * header, and a coordination binding the store issued to that same credential.
 */
export function attachmentTransportProblems(knowledge: KnowledgeOperationsFixture, coordination: CoordinationFixture, authorization: string | null): string[] {
  const identity = installationIdentity(authorization ?? undefined);
  const problems: string[] = [];
  for (const call of knowledge.calls.filter(item => KNOWLEDGE_ATTACHMENT_NAMES.includes(item.name))) {
    const label = `knowledge.${call.name} ${JSON.stringify(call.input)}`;
    if (call.authorization !== authorization) problems.push(`${label}: authorization ${call.authorization}`);
    if (call.cookie !== null || call.productToken !== null) problems.push(`${label}: a cookie or the product header`);
    if (call.idempotencyKey !== null) problems.push(`${label}: an Idempotency-Key on a read`);
    if (call.coordination === null) problems.push(`${label}: unbound`);
    else if (coordination.bySecret(call.coordination)?.identity !== identity) problems.push(`${label}: a binding of another credential`);
  }
  return problems;
}
