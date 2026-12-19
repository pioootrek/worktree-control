import type { IncomingMessage, ServerResponse } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, JSONRPCRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { canonicalJson, OperationError, publicError } from "../modules/operations";
import {
  ACCOUNT_LIST_LIMIT, ACCOUNT_PASSWORD_MAX_LENGTH, ACCOUNT_PASSWORD_MIN_LENGTH, ACCOUNT_PROVIDER_TEXT_LENGTH, projectRoles, ROLE_LIST_LIMIT, type PublicOperationError,
} from "@/shared/contracts/operations";
import { BoundaryError, parseStrictJson, readBoundedBody } from "./authentication-http-boundary";
import { OPERATIONS_HTTP_LIMITS, operationsFailure, operationsRequestFailure, presentedCredentials, terminateOperationsResponse, validateOperationsSingletonHeaders,
  writeOperationsResponse, type OperationsHttpRuntime } from "./operations-http";
import { parseOperationsPath } from "./operations-path";

const PROJECT_ID_SCHEMA = Object.freeze({ type: "string" as const, pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$" });
/**
 * The reserved top-level argument of a mutation tool. The adapter removes this
 * own property before the remaining arguments reach the operation's `parse` as
 * its raw input; it is never part of the input or its fingerprint.
 */
export const MCP_IDEMPOTENCY_ARGUMENT = "idempotencyKey";
const IDEMPOTENCY_KEY_SCHEMA = Object.freeze({ type: "string" as const, pattern: "^[A-Za-z0-9._:-]{1,128}$",
  description: "Optional. Reuse it to repeat the same request after an uncertain answer; a different request under the same key is a conflict." });
/**
 * JSON-RPC envelope allowance above an operation's declared request ceiling
 * (`OPERATIONS_HTTP_LIMITS.operationBodyBytes`). The outer body read is
 * bounded by the largest declared ceiling plus this allowance; every message
 * that is not a call of such a tool must still fit `bodyBytes`.
 */
export const OPERATIONS_MCP_REQUEST_ENVELOPE_BYTES = 4 * 1024;
const ACCOUNT_ID_SCHEMA = Object.freeze({ type: "string" as const, pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$" });
/** A token ID: a lowercase UUID, as `account_list` and `account_get` release it. */
const TOKEN_ID_SCHEMA = Object.freeze({ type: "string" as const, pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$" });
/** Most UTF-16 code units of a token label once trimmed (the operation's parse enforces it, after trimming). */
const TOKEN_LABEL_UNITS = 120;
const ACCOUNTS_NOTE = "Listed for full authority only. Account administration acts on better-auth accounts; in open and token mode a valid call answers unavailable/accounts_not_enabled, after the usual input and key refusals.";
/** A role revision: `0` before any change, otherwise 32 lowercase hexadecimal digits. */
const REVISION_SCHEMA = Object.freeze({ type: "string" as const, pattern: "^(?:0|[0-9a-f]{32})$",
  description: "The revision read last (role_list, or account_get's adminRevision); a changed revision is refused as role_revision_conflict." });
const PROJECT_ROLE_SCHEMA = Object.freeze({ type: "string" as const, enum: projectRoles });
const ROLES_NOTE = "Listed for full authority only. Roles are held by better-auth accounts; in open and token mode a valid call answers unavailable/accounts_not_enabled, after the usual input and key refusals.";
/**
 * A password of `account_enroll` and `account_recover`. The operation's parse
 * counts 12 to 256 UTF-16 code units and never trims; JSON Schema lengths
 * count code points, so only bounds that every accepted password meets are
 * advertised (256 units are at most 256 code points; 12 units at least 1).
 */
const PASSWORD_SCHEMA = Object.freeze({ type: "string" as const, minLength: 1, maxLength: ACCOUNT_PASSWORD_MAX_LENGTH });
/** Email and name are trimmed before their bound, so only a nonempty string is advertised. */
const PROVIDER_TEXT_SCHEMA = Object.freeze({ type: "string" as const, minLength: 1 });
const PROVIDER_NOTE = `The password is secret: it is never part of an answer, an error or a retained record. The answer, and a replay under the same idempotencyKey while it is retained, is the receipt { accountId, revision } alone; revision names this change in the audit history. Without a configured provider a valid call answers unavailable/provider_unavailable. ${ACCOUNTS_NOTE}`;
/**
 * Explicit descriptors, sorted by operation ID and checked against
 * registry.idsOn("mcp") in conformance. The schema only advertises the input;
 * the registered operation's parse is the one validation on every transport.
 *
 * `fullAuthorityOnly` marks an `M†` tool (dispositions 3.11): it is listed and
 * dispatched only for a caller whose witnessed session description has full
 * authority. Any other caller sees no such tool, and a direct call of it gets
 * the answer of an unknown tool; neither reaches the operation.
 */
export const OPERATIONS_MCP_TOOLS = Object.freeze([
  Object.freeze({
    name: "account_create", operation: "account.create", fullAuthorityOnly: true as const,
    description: `Create an active human or agent account with a new ID; it holds no token, role or enrollment. Requires installation accounts:manage and a fresh login; humans only. Without idempotencyKey, repeating an uncertain call can create a second account. ${ACCOUNTS_NOTE}`,
    inputSchema: Object.freeze({ type: "object" as const, additionalProperties: false, required: Object.freeze(["kind"]),
      properties: Object.freeze({
        kind: Object.freeze({ type: "string" as const, enum: Object.freeze(["human", "agent"]) }),
        [MCP_IDEMPOTENCY_ARGUMENT]: IDEMPOTENCY_KEY_SCHEMA,
      }) }),
  }),
  Object.freeze({
    name: "account_disable", operation: "account.disable", fullAuthorityOnly: true as const,
    description: `Disable an account: revokes its tokens and reclaims its sessions. The last active admin is refused. Requires installation accounts:manage and a fresh login; humans only. ${ACCOUNTS_NOTE}`,
    inputSchema: Object.freeze({ type: "object" as const, additionalProperties: false, required: Object.freeze(["accountId"]),
      properties: Object.freeze({ accountId: ACCOUNT_ID_SCHEMA, [MCP_IDEMPOTENCY_ARGUMENT]: IDEMPOTENCY_KEY_SCHEMA }) }),
  }),
  Object.freeze({
    name: "account_enroll", operation: "account.enroll", fullAuthorityOnly: true as const,
    description: `Enroll an active human account with the provider: email (trimmed, lowercased, local@domain), name (trimmed) and password. Email and name: 1 to ${ACCOUNT_PROVIDER_TEXT_LENGTH} UTF-16 code units after trimming, without control characters. password: ${ACCOUNT_PASSWORD_MIN_LENGTH} to ${ACCOUNT_PASSWORD_MAX_LENGTH} UTF-16 code units, kept exactly as given. Factor enrollment stays with the provider's own sign-in ceremonies. Requires installation accounts:manage and a fresh login; humans only. ${PROVIDER_NOTE}`,
    inputSchema: Object.freeze({ type: "object" as const, additionalProperties: false, required: Object.freeze(["accountId", "email", "name", "password"]),
      properties: Object.freeze({
        accountId: ACCOUNT_ID_SCHEMA, email: PROVIDER_TEXT_SCHEMA, name: PROVIDER_TEXT_SCHEMA, password: PASSWORD_SCHEMA,
        [MCP_IDEMPOTENCY_ARGUMENT]: IDEMPOTENCY_KEY_SCHEMA,
      }) }),
  }),
  Object.freeze({
    name: "account_get", operation: "account.get", fullAuthorityOnly: true as const,
    description: `Read one account with its bounded token metadata and every role it holds. Requires installation accounts:manage; humans only. ${ACCOUNTS_NOTE}`,
    inputSchema: Object.freeze({ type: "object" as const, additionalProperties: false, required: Object.freeze(["accountId"]),
      properties: Object.freeze({ accountId: ACCOUNT_ID_SCHEMA }) }),
  }),
  Object.freeze({
    name: "account_list", operation: "account.list", fullAuthorityOnly: true as const,
    description: `List accounts in ID order with bounded token metadata, at most ${ACCOUNT_LIST_LIMIT} per page; pass nextCursor as cursor. Requires installation accounts:manage; humans only. ${ACCOUNTS_NOTE}`,
    inputSchema: Object.freeze({ type: "object" as const, additionalProperties: false, properties: Object.freeze({
      limit: Object.freeze({ type: "integer" as const, minimum: 1, maximum: ACCOUNT_LIST_LIMIT }),
      cursor: ACCOUNT_ID_SCHEMA,
    }) }),
  }),
  Object.freeze({
    name: "account_recover", operation: "account.recover", fullAuthorityOnly: true as const,
    description: `Give an enrolled human account a new password (${ACCOUNT_PASSWORD_MIN_LENGTH} to ${ACCOUNT_PASSWORD_MAX_LENGTH} UTF-16 code units, kept exactly as given) and end all of its sessions. factors: "preserve" (the default when absent) keeps its TOTP and passkey bindings, "reset" removes them; absent and "preserve" are different requests under one idempotencyKey. It does not re-enable a disabled account. Requires installation accounts:manage and a fresh login; humans only, a human may recover its own account. ${PROVIDER_NOTE}`,
    inputSchema: Object.freeze({ type: "object" as const, additionalProperties: false, required: Object.freeze(["accountId", "newPassword"]),
      properties: Object.freeze({
        accountId: ACCOUNT_ID_SCHEMA, newPassword: PASSWORD_SCHEMA,
        factors: Object.freeze({ type: "string" as const, enum: Object.freeze(["preserve", "reset"]) }),
        [MCP_IDEMPOTENCY_ARGUMENT]: IDEMPOTENCY_KEY_SCHEMA,
      }) }),
  }),
  Object.freeze({
    name: "account_token_issue", operation: "account.token_issue", fullAuthorityOnly: true as const,
    description: `Issue the one token of an active agent account; every earlier active token of that account is revoked in the same write. The token is in this answer only: store it now. A replay under the same idempotencyKey answers the receipt (accountId, tokenId, expiresAt) without the token; a lost token is replaced by issuing again. label: trimmed, 1 to ${TOKEN_LABEL_UNITS} UTF-16 code units without control characters, default "Agent token". expiresAt: a future UTC instant as YYYY-MM-DDTHH:mm:ss.sssZ, or null (the default) for no expiry. Requires installation accounts:manage and a fresh login; humans only. ${ACCOUNTS_NOTE}`,
    inputSchema: Object.freeze({ type: "object" as const, additionalProperties: false, required: Object.freeze(["accountId"]),
      properties: Object.freeze({
        accountId: ACCOUNT_ID_SCHEMA,
        label: Object.freeze({ type: "string" as const, minLength: 1 }),
        expiresAt: Object.freeze({ type: Object.freeze(["string", "null"] as const), pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$" }),
        [MCP_IDEMPOTENCY_ARGUMENT]: IDEMPOTENCY_KEY_SCHEMA,
      }) }),
  }),
  Object.freeze({
    name: "account_token_revoke", operation: "account.token_revoke", fullAuthorityOnly: true as const,
    description: `Revoke one token of an account, named by both IDs; its authority ends at once. changed is false when it was already revoked. Requires installation accounts:manage and a fresh login; humans only. ${ACCOUNTS_NOTE}`,
    inputSchema: Object.freeze({ type: "object" as const, additionalProperties: false, required: Object.freeze(["accountId", "tokenId"]),
      properties: Object.freeze({ accountId: ACCOUNT_ID_SCHEMA, tokenId: TOKEN_ID_SCHEMA, [MCP_IDEMPOTENCY_ARGUMENT]: IDEMPOTENCY_KEY_SCHEMA }) }),
  }),
  Object.freeze({
    name: "admin_role_grant", operation: "admin_role.grant", fullAuthorityOnly: true as const,
    description: `Grant the installation admin role to a human account at the expected revision. Requires installation accounts:manage and a fresh login; a project roles:manage never suffices; humans only. ${ROLES_NOTE}`,
    inputSchema: Object.freeze({ type: "object" as const, additionalProperties: false, required: Object.freeze(["accountId", "expectedRevision"]),
      properties: Object.freeze({ accountId: ACCOUNT_ID_SCHEMA, expectedRevision: REVISION_SCHEMA, [MCP_IDEMPOTENCY_ARGUMENT]: IDEMPOTENCY_KEY_SCHEMA }) }),
  }),
  Object.freeze({
    name: "admin_role_revoke", operation: "admin_role.revoke", fullAuthorityOnly: true as const,
    description: `Revoke the installation admin role of an account at the expected revision. The last admin is refused except for the local operator. Requires installation accounts:manage and a fresh login; humans only. ${ROLES_NOTE}`,
    inputSchema: Object.freeze({ type: "object" as const, additionalProperties: false, required: Object.freeze(["accountId", "expectedRevision"]),
      properties: Object.freeze({ accountId: ACCOUNT_ID_SCHEMA, expectedRevision: REVISION_SCHEMA, [MCP_IDEMPOTENCY_ARGUMENT]: IDEMPOTENCY_KEY_SCHEMA }) }),
  }),
  Object.freeze({
    name: "knowledge_create_thread", operation: "knowledge.create_thread",
    description: "Create a Knowledge thread in a project. title and body are trimmed: 1 to 200 and 1 to 65536 UTF-8 bytes. Requires knowledge:write and knowledge:read on the project; an archived project refuses. Refusals are JSON-RPC errors whose data is the public error. Without idempotencyKey, repeating an uncertain call can create a second thread.",
    inputSchema: Object.freeze({ type: "object" as const, additionalProperties: false, required: Object.freeze(["projectId", "title", "body"]),
      properties: Object.freeze({
        projectId: PROJECT_ID_SCHEMA,
        title: Object.freeze({ type: "string" as const, minLength: 1 }),
        body: Object.freeze({ type: "string" as const, minLength: 1 }),
        [MCP_IDEMPOTENCY_ARGUMENT]: IDEMPOTENCY_KEY_SCHEMA,
      }) }),
  }),
  Object.freeze({
    name: "project_list", operation: "project.list",
    description: "List the projects you can read, with their registrations' port, runtime phase, worktree and claim relation. Paginated.",
    inputSchema: Object.freeze({ type: "object" as const, additionalProperties: false, properties: Object.freeze({
      limit: Object.freeze({ type: "integer" as const, minimum: 1, maximum: 100 }),
      cursor: Object.freeze({ type: "string" as const, minLength: 1, maxLength: 512 }),
    }) }),
  }),
  Object.freeze({
    name: "project_status", operation: "project.status",
    description: "Read one project's status: Knowledge revision, writability and each registration's placement and claim. compact omits the detail.",
    inputSchema: Object.freeze({ type: "object" as const, additionalProperties: false, required: Object.freeze(["projectId"]),
      properties: Object.freeze({ projectId: PROJECT_ID_SCHEMA, compact: Object.freeze({ type: "boolean" as const }) }) }),
  }),
  Object.freeze({
    name: "project_worktrees", operation: "project.worktrees",
    description: "Discover the Git worktrees of each registration of one project. Every call discovers.",
    inputSchema: Object.freeze({ type: "object" as const, additionalProperties: false, required: Object.freeze(["projectId"]),
      properties: Object.freeze({ projectId: PROJECT_ID_SCHEMA }) }),
  }),
  Object.freeze({
    name: "role_grant", operation: "role.grant", fullAuthorityOnly: true as const,
    description: `Grant one project role to an account at the project's expected revision. Requires roles:manage on the project and a fresh login; humans only. ${ROLES_NOTE}`,
    inputSchema: Object.freeze({ type: "object" as const, additionalProperties: false, required: Object.freeze(["projectId", "accountId", "role", "expectedRevision"]),
      properties: Object.freeze({ projectId: PROJECT_ID_SCHEMA, accountId: ACCOUNT_ID_SCHEMA, role: PROJECT_ROLE_SCHEMA, expectedRevision: REVISION_SCHEMA,
        [MCP_IDEMPOTENCY_ARGUMENT]: IDEMPOTENCY_KEY_SCHEMA }) }),
  }),
  Object.freeze({
    name: "role_list", operation: "role.list", fullAuthorityOnly: true as const,
    description: `List the accounts holding roles on one project with its revision, in account ID order, at most ${ROLE_LIST_LIMIT} per page; pass nextCursor as cursor. Requires roles:manage on the project; humans only. ${ROLES_NOTE}`,
    inputSchema: Object.freeze({ type: "object" as const, additionalProperties: false, required: Object.freeze(["projectId"]), properties: Object.freeze({
      projectId: PROJECT_ID_SCHEMA,
      limit: Object.freeze({ type: "integer" as const, minimum: 1, maximum: ROLE_LIST_LIMIT }),
      cursor: ACCOUNT_ID_SCHEMA,
    }) }),
  }),
  Object.freeze({
    name: "role_revoke", operation: "role.revoke", fullAuthorityOnly: true as const,
    description: `Revoke one project role of an account at the project's expected revision. Requires roles:manage on the project and a fresh login; humans only. ${ROLES_NOTE}`,
    inputSchema: Object.freeze({ type: "object" as const, additionalProperties: false, required: Object.freeze(["projectId", "accountId", "role", "expectedRevision"]),
      properties: Object.freeze({ projectId: PROJECT_ID_SCHEMA, accountId: ACCOUNT_ID_SCHEMA, role: PROJECT_ROLE_SCHEMA, expectedRevision: REVISION_SCHEMA,
        [MCP_IDEMPOTENCY_ARGUMENT]: IDEMPOTENCY_KEY_SCHEMA }) }),
  }),
  Object.freeze({
    name: "session_describe", operation: "session.describe", description: "Describe your current authority.",
    inputSchema: Object.freeze({ type: "object" as const, properties: Object.freeze({}), additionalProperties: false }),
  }),
]);
type ToolDescriptor = typeof OPERATIONS_MCP_TOOLS[number];
/** Whether a descriptor is an `M†` tool, listed and dispatched for full authority only. */
export function isFullAuthorityTool(tool: ToolDescriptor): boolean {
  return (tool as { fullAuthorityOnly?: unknown }).fullAuthorityOnly === true;
}
/** The descriptors a caller sees: every tool, or without the `M†` tools when its witnessed description lacks full authority. */
export function operationsMcpCatalogue(fullAuthority: boolean): ToolDescriptor[] {
  return OPERATIONS_MCP_TOOLS.filter(tool => fullAuthority || !isFullAuthorityTool(tool));
}

/**
 * A mutation tool's arguments without the reserved key: a copy of every other
 * own property, or the value unchanged when it is no plain object or carries no
 * key. A key that is not a string data property is passed on as it is, so the
 * runner refuses it as `invalid_request`/`invalid_idempotency_key` inside admission.
 */
export function withoutIdempotencyArgument(args: unknown): { input: unknown; key: unknown } {
  if (typeof args !== "object" || args === null || Array.isArray(args)) return { input: args, key: undefined };
  const descriptor = Object.getOwnPropertyDescriptor(args, MCP_IDEMPOTENCY_ARGUMENT);
  if (!descriptor) return { input: args, key: undefined };
  const input = Object.create(Object.getPrototypeOf(args) as object | null) as Record<PropertyKey, unknown>;
  for (const name of Reflect.ownKeys(args)) {
    if (name !== MCP_IDEMPOTENCY_ARGUMENT) Object.defineProperty(input, name, Object.getOwnPropertyDescriptor(args, name)!);
  }
  // `undefined` would read as no key: an accessor or a missing value is refused as a malformed key instead.
  const key = "value" in descriptor ? descriptor.value : null;
  return { input, key: key === undefined ? null : key };
}
type ToolResult = { readonly ok: true; readonly serialized: string; readonly canonical: string } | { readonly ok: false; readonly error: PublicOperationError };

/**
 * Routes a body that names a project tool away from the describe witness. Only a
 * routing hint: the SDK stays the protocol authority, and project work starts
 * only when the SDK dispatches that tool's call. Session describe keeps its own path.
 * The hint is never identity: an `M†` tool named here is still gated by the witness.
 */
function projectToolHint(body: Record<string, unknown>): ToolDescriptor | null {
  const own = (value: unknown, key: string): unknown => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  };
  if (own(body, "method") !== "tools/call") return null;
  const name = own(own(body, "params"), "name");
  return OPERATIONS_MCP_TOOLS.find(each => each.name === name && each.operation !== "session.describe") ?? null;
}

/**
 * The declared request ceiling of the message's tool call. The complete
 * message is classified against the shapes the pinned SDK accepts before it
 * dispatches a tool call: its strict JSON-RPC request schema (`jsonrpc` "2.0",
 * a string or integer ID, no other envelope field) and its call-tool request
 * schema (method `tools/call`, a string tool name, `arguments` an object or
 * absent). A call that carries task metadata (`params.task`, also `{}`) is
 * excluded: both schemas accept it, but this server advertises no task
 * capability, so the SDK refuses it before the registered handler runs. Only
 * such a call of a tool whose operation declares a larger ceiling gets it;
 * `undefined` for every other message, which must fit `bodyBytes`. This checks
 * the message's shape only: the operation's `parse` stays the one validation
 * of its input.
 */
function declaredRequestBytes(body: Record<string, unknown>, ceilings: Readonly<Record<string, number>>): number | undefined {
  if (!JSONRPCRequestSchema.safeParse(body).success) return undefined;
  const call = CallToolRequestSchema.safeParse(body);
  if (!call.success || call.data.params.task !== undefined) return undefined;
  const tool = OPERATIONS_MCP_TOOLS.find(each => each.name === call.data.params.name);
  return tool && Object.prototype.hasOwnProperty.call(ceilings, tool.operation) ? ceilings[tool.operation] : undefined;
}

/**
 * SDK Protocol adds { result, jsonrpc, id }; JSON response mode serializes that
 * object directly, without a session or SSE frame. Reserve 128 bytes for the
 * fixed tool/JSON-RPC framing and 64 KiB for an echoed ID (the default request
 * bound). Larger fixture request limits do not enlarge this fixed allowance.
 */
export const OPERATIONS_MCP_ENVELOPE_OVERHEAD = OPERATIONS_HTTP_LIMITS.bodyBytes + 128;

/** Canonical HTTP loopback origin at the listener's effective port. */
export function isOperationsMcpOrigin(originHeader: string, localPort: number | undefined): boolean {
  try {
    const origin = new URL(originHeader);
    return origin.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname)
      && (origin.port || "80") === String(localPort) && origin.origin === originHeader;
  } catch { return false; }
}

/** Mounted on the separate MCP listener. Each handle owns exactly one SDK pair. */
export function createOperationsMcp(options: {
  runtime: OperationsHttpRuntime;
  limits?: { bodyBytes?: number; responseBytes?: number; deadlineMs?: number; maxInFlight?: number; operationBodyBytes?: Readonly<Record<string, number>> };
}) {
  const { runtime } = options, limits = { ...OPERATIONS_HTTP_LIMITS, ...options.limits };
  // The structured DTO costs at most 1x; its JSON-string text copy at most
  // 2x (quotes/backslashes escaped). The two string delimiters are framing.
  const baseEnvelopeBytes = 3 * limits.responseBytes + OPERATIONS_MCP_ENVELOPE_OVERHEAD;
  // Every tool shares one path and the bounded read precedes parsing, so the outer ceiling is the largest declared one.
  const outerBodyBytes = Math.max(limits.bodyBytes, ...Object.values(limits.operationBodyBytes).map(bytes => bytes + OPERATIONS_MCP_REQUEST_ENVELOPE_BYTES));
  const accepted = new Set<Promise<void>>(), cancellations = new Set<() => void>();
  let closing = false;
  const failure = (category: ConstructorParameters<typeof OperationError>[0], reason: string) => publicError(new OperationError(category, reason));
  const path = (request: IncomingMessage) => parseOperationsPath(request.url ?? "", runtime.supported ? runtime.registry.idsOn("mcp") : []);
  const execute = async (request: IncomingMessage, response: ServerResponse) => {
    const abort = new AbortController();
    let timedOut = false, server: Server | undefined;
    // Settles a project tool's handler left unanswered by its release, so the SDK's work stays finite.
    let abandon: (() => void) | undefined;
    let engaged = false, rpcId: string | number | undefined;
    // Per request: a call of a tool with a declared larger ceiling budgets its own serialized ID instead of the fixed allowance.
    let envelopeBytes = baseEnvelopeBytes;
    // Set once a mutation's one delivery attempt failed: nothing more is written, also from the outer catch.
    let deliveryFailed = false;
    const cancelled = new Promise<never>((_, reject) => {
      abort.signal.addEventListener("abort", () => reject(new OperationError("unavailable", timedOut ? "request_timed_out" : "request_cancelled", { retry: "retry" })), { once: true });
    });
    void cancelled.catch(() => undefined);
    const cancel = () => { abort.abort(); if (response.writableEnded && !response.writableFinished) response.destroy(); };
    cancellations.add(cancel);
    let finish!: () => void;
    const completed = new Promise<void>(resolve => { finish = resolve; });
    const closed = () => { if (!response.writableFinished) cancel(); finish(); };
    request.once("aborted", cancel); request.once("error", cancel);
    response.once("finish", finish); response.once("close", closed);
    if (response.destroyed || response.writableFinished) closed();
    const timer = setTimeout(() => { timedOut = true; cancel(); }, limits.deadlineMs); timer.unref();
    const connected = () => !abort.signal.aborted && !response.destroyed && !response.writableEnded;
    const refuse = (error: PublicOperationError) => {
      if (!engaged || rpcId === undefined) { operationsFailure(response, error); return; }
      if (response.destroyed || response.writableEnded) return;
      if (response.headersSent) { response.destroy(); return; }
      if (error.retry === "retry") response.setHeader("Retry-After", "1");
      writeOperationsResponse(response, 200, JSON.stringify({ jsonrpc: "2.0", id: rpcId,
        error: { code: -32000, message: error.reason, data: error } }));
    };
    try {
      const parsed = path(request);
      if (!parsed.claimed || parsed.surface !== "mcp" || request.url !== "/mcp/operations") {
        operationsFailure(response, failure("not_found", "operation_not_found")); return;
      }
      if (request.method !== "POST") {
        response.setHeader("Allow", "POST");
        operationsFailure(response, { ...failure("invalid_request", "method_not_allowed"), status: 405 }); return;
      }
      if (closing || (runtime.supported && !runtime.eligible())) { refuse(failure("unavailable", "release_not_eligible")); return; }
      if (!runtime.supported) {
        const minted = await runtime.mint("mcp", presentedCredentials(request, "refuse"), null, { signal: abort.signal });
        refuse(minted.ok ? failure("unauthenticated", "unknown_mode") : minted.error); return;
      }
      // Fail closed for browser Origins. The canonical loopback origin must match
      // the local socket port; a supplied Host is never an authority for this check.
      if (request.headers.origin !== undefined && !isOperationsMcpOrigin(request.headers.origin, request.socket.localPort)) {
        refuse(failure("forbidden", "origin_forbidden")); return;
      }
      // MCP never promotes a token carried by a legacy secret header. The
      // shared classifier preserves raw multiplicity for the acceptance table.
      validateOperationsSingletonHeaders(request, ["accept", "mcp-protocol-version"]);
      if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers["content-type"] ?? "")) throw new BoundaryError(400, "invalid_request");
      // Same bearer order as HTTP: strict bounded body, then admitted mint.
      const deadline = runtime.supported ? runtime.runtime.now() + limits.deadlineMs : 0;
      const text = await readBoundedBody(request, { limit: outerBodyBytes, timeoutMs: limits.deadlineMs, signal: abort.signal });
      // The streamed bytes: the reader decodes strictly and keeps a byte order mark, so this is the count it read.
      const streamed = Buffer.byteLength(text, "utf8");
      const body = parseStrictJson(text, limits.json);
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new BoundaryError(400, "invalid_request");
      const declared = declaredRequestBytes(body as Record<string, unknown>, limits.operationBodyBytes);
      if (streamed > (declared === undefined ? limits.bodyBytes : declared + OPERATIONS_MCP_REQUEST_ENVELOPE_BYTES)) throw new BoundaryError(413, "request_too_large");
      if (declared !== undefined) envelopeBytes = 3 * limits.responseBytes + 128 + Buffer.byteLength(JSON.stringify((body as { id: unknown }).id), "utf8");
      const minted = await runtime.mint("mcp", presentedCredentials(request, "refuse"), null, { signal: abort.signal });
      if (!minted.ok) { refuse(minted.error); return; }
      if (!runtime.supported) { refuse(failure("unauthenticated", "unknown_mode")); return; }
      const operation = runtime.registry.get("session.describe");
      if (!operation) { refuse(failure("not_found", "operation_not_found")); return; }
      const releaseOptions = { eligible: () => !closing && runtime.eligible(), connected, deadline, signal: abort.signal };
      const message = body as Record<string, unknown>;
      // From here a refusal is a JSON-RPC error carrying the request's ID.
      const engage = () => { rpcId = typeof message.id === "string" || typeof message.id === "number" ? message.id : undefined; engaged = true; };
      // The one CallTool handler asks this for the called tool's released result. It
      // never runs application work: the request's own release supplies the answer.
      let answer: (name: string, args: unknown) => Promise<ToolResult> = async () => { throw new OperationError("not_found", "operation_not_found"); };
      let dispatched = false;
      // Set only from a witness snapshot: whether the listing may include the `M†` tools.
      let listedFullAuthority = false;
      /** Opens this request's one SDK pair and hands it the body. Resolves with the SDK's Response, bounded at send. */
      const dispatch = async (engageOnConnect: boolean): Promise<Response> => {
        if (dispatched) throw new OperationError("internal", "invalid_operation");
        dispatched = true;
        const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        server = new Server({ name: "worktree-control-operations", version: "1" }, { capabilities: { tools: {} } });
        // The catalogue of this caller: `M†` tools only for the full authority of the witnessed description.
        server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: operationsMcpCatalogue(listedFullAuthority).map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) }));
        server.setRequestHandler(CallToolRequestSchema, async call => {
          try {
            const result = await answer(call.params.name, call.params.arguments);
            if (!result.ok) {
              const payload = { error: result.error };
              return { isError: true, content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload };
            }
            return { content: [{ type: "text", text: result.serialized }], structuredContent: JSON.parse(result.serialized) };
          } catch (error) {
            const payload = { error: publicError(error) };
            return { isError: true, content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload };
          }
        });
        // Bound messages sent via send before Response allocation. SDK protocol
        // errors bypass send, so also bound the buffered Response. This is NOT release.
        let rejectOutput!: (error: unknown) => void;
        const outputFailure = new Promise<never>((_, reject) => { rejectOutput = reject; });
        void outputFailure.catch(() => undefined);
        const send = transport.send.bind(transport);
        transport.send = async (...args) => {
          if (Buffer.byteLength(JSON.stringify(args[0])) > envelopeBytes) {
            const error = new OperationError("payload_too_large", "response_too_large"); rejectOutput(error); throw error;
          }
          return send(...args);
        };
        await Promise.race([server.connect(transport), cancelled]);
        if (engageOnConnect) engage();
        // Do not forward identity/session/resumption headers to the SDK. Version and
        // media negotiation are the only request headers it needs in stateless mode.
        const headers = new Headers({ "content-type": "application/json", accept: request.headers.accept ?? "" });
        if (request.headers["mcp-protocol-version"]) headers.set("mcp-protocol-version", String(request.headers["mcp-protocol-version"]));
        return Promise.race([transport.handleRequest(new Request("http://operations.invalid/mcp/operations", { method: "POST", headers, signal: abort.signal }), { parsedBody: body }), outputFailure, cancelled]);
      };
      /** Buffers the SDK's Response within the envelope bound. */
      const collect = async (sdk: Response): Promise<{ status: number; buffer: Buffer }> => {
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        const reader = sdk.body?.getReader();
        if (reader) {
          try {
            for (;;) {
              const chunk = await Promise.race([reader.read(), cancelled]);
              if (chunk.done) break;
              bytes += chunk.value.byteLength;
              if (bytes > envelopeBytes) { await reader.cancel(); throw new OperationError("payload_too_large", "response_too_large"); }
              chunks.push(chunk.value);
            }
          } finally { reader.releaseLock(); }
        }
        return { status: sdk.status, buffer: Buffer.concat(chunks) };
      };
      // No await, SDK send, or network drain inside admission. SDK security or
      // session headers cannot replace this boundary's response headers.
      const write = (output: { status: number; buffer: Buffer }) => () => { writeOperationsResponse(response, output.status, output.buffer.toString("utf8")); };
      /**
       * The describe witness: the current public DTO, captured in an admitted phase.
       * Initialize, listing, notifications, session_describe and every body the SDK
       * answers without dispatching a project tool are written only after a final
       * readRelease reproduces it. An oversized DTO commits one refusal here, as on HTTP.
       */
      type Witness = { readonly serialized: string; readonly canonical: string; readonly fullAuthority: boolean };
      const witness = async (): Promise<Witness | undefined> => {
        let snapshot: Witness | undefined;
        const initial = await runtime.runner.readRelease(operation, minted.context, {}, { ...releaseOptions,
          commit(dto) {
            const serialized = JSON.stringify(dto);
            if (Buffer.byteLength(serialized) > limits.responseBytes) {
              // Throwing here would be remapped to release_commit_failed by the runner.
              operationsFailure(response, failure("payload_too_large", "response_too_large")); return;
            }
            // The released description itself, never a client hint: its canonical text is reproduced before any write.
            snapshot = Object.freeze({ serialized, canonical: canonicalJson(dto), fullAuthority: (dto as { fullAuthority?: unknown }).fullAuthority === true });
          } });
        if (initial.status !== "committed") { refuse(initial.error); return undefined; }
        return snapshot;
      };
      const releaseWitnessed = async (snapshot: { readonly canonical: string }, output: { status: number; buffer: Buffer }) => {
        const released = await runtime.runner.readRelease(operation, minted.context, {}, {
          ...releaseOptions, expectedCanonical: snapshot.canonical, commit: write(output) });
        if (released.status !== "committed") refuse(released.error);
      };
      const hint = projectToolHint(message);
      const tool = hint ? runtime.registry.get(hint.operation) : undefined;
      // An `M†` tool is decided by the witness first: without full authority it is answered as an unknown
      // tool under that witness, and neither the operation nor its parse runs. The actor of a minted context
      // never changes, and the final release reproduces the same description before anything is written.
      let gate: Witness | undefined;
      if (hint && tool && isFullAuthorityTool(hint)) {
        gate = await witness();
        if (!gate) return;
      }
      if (!hint || !tool || (gate && !gate.fullAuthority)) {
        // Initialize, listing, notifications and session_describe: the witness precedes SDK dispatch.
        const snapshot = gate ?? await witness();
        if (!snapshot) return;
        listedFullAuthority = snapshot.fullAuthority;
        answer = async (name, args) => {
          if (name !== "session_describe") throw new OperationError("not_found", "operation_not_found");
          // Delegate input validation to the registered operation, not a transport schema.
          operation.parse(args);
          return Object.freeze({ ok: true as const, ...snapshot });
        };
        await releaseWitnessed(snapshot, await collect(await dispatch(true)));
        return;
      }
      // A project tool. The SDK decides first: only its dispatch of this tool's call,
      // with the arguments it parsed, starts the tool's release. Neither the describe
      // witness nor any project work precedes that, so a describe failure cannot
      // refuse a targeted read and a protocol rejection never reaches Git.
      let settle: { resolve(result: ToolResult): void; reject(error: unknown): void } | undefined;
      let enter!: (args: unknown) => void;
      const entered = new Promise<{ arguments: unknown }>(resolve => { enter = args => resolve({ arguments: args }); });
      answer = (name, args) => {
        if (name !== hint.name || settle) return Promise.reject(new OperationError("not_found", "operation_not_found"));
        return new Promise<ToolResult>((resolve, reject) => {
          settle = { resolve, reject };
          abandon = () => { reject(new OperationError("unavailable", "request_cancelled", { retry: "retry" })); };
          engage(); enter(args);
        });
      };
      const sdk = dispatch(false);
      void sdk.catch(() => undefined);
      const first = await Promise.race([entered, sdk.then(answered => ({ answered }))]);
      if ("answered" in first) {
        // The SDK answered without dispatching the tool (negotiation, protocol or
        // parameter refusal, or a notification): no project work, describe witness.
        const snapshot = await witness();
        if (!snapshot) return;
        listedFullAuthority = snapshot.fullAuthority;
        engage();
        await releaseWitnessed(snapshot, await collect(first.answered));
        return;
      }
      // A project tool's answer, success or refusal, is released by that tool alone: its envelope is
      // built outside admission and written only inside a fresh admitted phase of the same tool and
      // arguments that reproduces it. The describe witness plays no part, so a change of unrelated
      // authority never replaces the tool's own answer.
      let output: { status: number; buffer: Buffer } | undefined, staged = false;
      const stageTool = async (result: ToolResult) => {
        // One envelope per request: the handler is answered once, by this request's own release.
        if (!settle || staged) throw new OperationError("internal", "invalid_operation");
        staged = true;
        settle.resolve(result);
        output = await collect(await sdk);
      };
      const commitTool = () => { if (!output) throw new OperationError("internal", "invalid_operation"); write(output)(); };
      // The DTO alone may not exceed the response ceiling; the envelope bound applies after the SDK.
      const toolValue = (dto: object): { result: ToolResult; canonical: string } => {
        const serialized = JSON.stringify(dto), canonical = canonicalJson(dto);
        return Buffer.byteLength(serialized) > limits.responseBytes
          ? { result: Object.freeze({ ok: false as const, error: failure("payload_too_large", "response_too_large") }), canonical }
          : { result: Object.freeze({ ok: true as const, serialized, canonical }), canonical };
      };
      if (tool.kind === "mutation") {
        // Buffered success: staged once outside admission, written by the final admitted phase. Every refusal is a
        // JSON-RPC error written synchronously inside the phase that established it. Called outside admission with
        // this request's signal, which the deadline timer and the caller's departure abort.
        const { input, key } = withoutIdempotencyArgument(first.arguments);
        const released = await runtime.runner.mutationRelease(tool, minted.context, input, {
          ...releaseOptions, idempotencyKey: key as string | undefined,
          async stage(value: object) {
            const staged = toolValue(value);
            // The size proof keeps the DTO below the ceiling; an oversized one is a failed stage, never an isError result.
            if (!staged.result.ok) throw new OperationError("payload_too_large", "response_too_large");
            await stageTool(staged.result);
          },
          commit: commitTool,
          refuse(error: PublicOperationError) { refuse(error); },
        });
        if (released.status === "commit_failed") { deliveryFailed = true; terminateOperationsResponse(response); }
        else if (released.status === "refused") refuse(released.error);
        return;
      }
      const refusal = { stage: (error: PublicOperationError) => stageTool(Object.freeze({ ok: false as const, error })), commit: commitTool };
      if (tool.kind === "query") {
        // Discovery runs once. The envelope is built from the value of a fresh decision and
        // written only after another fresh decision re-projects it unchanged.
        const released = await runtime.runner.queryRelease(tool, minted.context, first.arguments, {
          ...releaseOptions, refusal, async stage(value: object) { await stageTool(toolValue(value).result); }, commit: commitTool });
        if (released.status !== "committed") refuse(released.error);
        return;
      }
      // A holder, not a local: the commit closure sets it, and narrowing must not assume undefined.
      const first$: { value?: { result: ToolResult; canonical: string } } = {};
      const read = await runtime.runner.readRelease(tool, minted.context, first.arguments, {
        ...releaseOptions, refusal, commit(dto) { first$.value = toolValue(dto); } });
      if (read.status !== "committed") { refuse(read.error); return; }
      // Committed without a value: the tool's refusal was written.
      const value = first$.value;
      if (!value) return;
      await stageTool(value.result);
      // A fresh read of the same tool must project exactly the value the envelope carries.
      const released = await runtime.runner.readRelease(tool, minted.context, first.arguments, {
        ...releaseOptions, expectedCanonical: value.canonical, commit: commitTool });
      if (released.status !== "committed") refuse(released.error);
    } catch (error) {
      if (deliveryFailed) terminateOperationsResponse(response);
      else refuse(operationsRequestFailure(error, abort.signal, timedOut));
    } finally {
      // All application reads are awaited by this function, never by the SDK. A
      // project tool's handler waits only for this request's own answer, settled
      // here at the latest. close aborts its protocol bookkeeping; notably SDK
      // close does not settle an abandoned JSON response promise.
      abandon?.();
      try { await server?.close(); }
      catch { /* Disposal errors are contained; the committed response cannot be replaced. */ }
      finally {
        // A close that never settles retains ownership. A rejection must still
        // wait for real Node completion and remove every request-owned resource.
        try { await completed; }
        finally {
          clearTimeout(timer); cancellations.delete(cancel);
          request.off("aborted", cancel); request.off("error", cancel);
          response.off("finish", finish); response.off("close", closed);
        }
      }
    }
  };
  return {
    claims(request: IncomingMessage) { return path(request).claimed; },
    handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
      // Match HTTP's fixed preflight: before path/method, slot, body or admission.
      if (presentedCredentials(request, "refuse").providerSession) {
        operationsFailure(response, failure("unauthenticated", "provider_cookie_not_supported")); return Promise.resolve();
      }
      if (closing || accepted.size >= limits.maxInFlight) {
        operationsFailure(response, failure("busy", "listener_capacity")); return Promise.resolve();
      }
      const work = execute(request, response); accepted.add(work);
      const forget = () => { accepted.delete(work); }; void work.then(forget, forget);
      return work;
    },
    stop() { closing = true; for (const cancel of cancellations) cancel(); },
    async drain() { await Promise.allSettled([...accepted]); },
  };
}
