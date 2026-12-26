import type { TestRunOperationId } from "../shared/contracts/test-run-operations";
import type { ConfigurationOperationId } from "../shared/contracts/configuration-operations";
import type { SystemOperationId } from "../shared/contracts/system-operations";
import type { BackupOperationId } from "../shared/contracts/backup-operations";
import type { UserBackupOperationId } from "../shared/contracts/user-backup-operations";
import type { RemoteOperationId, WorkerProtocolId } from "../shared/contracts/remote-operations";
import type { VaultOperationId } from "../shared/contracts/vault-operations";
import type { ProjectTransferId } from "../shared/contracts/project-transfer";
import { decodeProviderJson } from "./authentication-provider-configuration";
import { chmodSync, lstatSync, mkdirSync, unlinkSync, type Stats } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import { dirname } from "node:path";
import { authenticationModes, type AuthenticationMode } from "../shared/contracts/operations";
import type { ClaimOperationId } from "../shared/contracts/claims";
import type { RuntimeOperationId } from "../shared/contracts/runtime-operations";
import type { KnowledgeAttachmentName } from "../shared/contracts/knowledge-attachment-operations";
import type { KnowledgeContentName } from "../shared/contracts/knowledge-content";
import { validatePrivateDirectory } from "./private-storage";
import { createHttpServerCloser } from "./http-server-lifecycle";
import { ProviderAdminError, providerAdminErrorBody, parseStrictProviderJson } from "./modules/authentication";
import { createOperationsHttp, fallbackFailure, type OperationsHttpRuntime } from "./transports/operations-http";

const BODY_LIMIT = 16 * 1024;

export interface AdminSocketServer {
  server: Server;
  close(): Promise<void>;
}

/** A failed listener cleanup still has an owner; callers must join it before releasing storage. */
export class AdminSocketStartupError extends Error {
  constructor(readonly owner: AdminSocketServer) { super("Admin listener cleanup is unconfirmed."); }
}

/**
 * Local administration channel for a running controller. Operating-system permissions are the
 * credential: a 0700 directory and a 0600 socket, reachable only by the controller's user.
 */
export async function listenAdminSocket(
  path: string,
  execute: (request: unknown) => unknown,
  operationsRuntime?: OperationsHttpRuntime,
): Promise<AdminSocketServer> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  chmodSync(dirname(path), 0o700);
  removeStaleSocket(path);
  const accepted = new Set<Promise<void>>();
  let closing: Promise<void> | undefined;
  const operations = operationsRuntime && createOperationsHttp({ runtime: operationsRuntime, listener: "unix", externallyOwned: true });
  const server = createServer((request, response) => {
    if (operations?.claims(request)) {
      // Cookie refusal precedes even the shared owner's slot.
      if (!operations.preflight(request, response)) return;
      if (closing || accepted.size >= 32) {
        // Outside admission: a write that throws terminates the response instead of escaping the listener.
        fallbackFailure(response, { category: "busy", status: 503, reason: "listener_capacity", retry: "retry", effect: null }); return;
      }
      const pending = operations.handle(request, response);
      accepted.add(pending);
      const forget = () => { accepted.delete(pending); }; pending.then(forget, forget);
      return;
    }
    const pending = (async () => {
      const reply = (status: number, body: unknown) => {
        if (response.destroyed || response.writableEnded) return;
        response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        response.end(JSON.stringify(body));
      };
      if (request.url !== "/auth" || request.method !== "POST") return reply(404, { error: "Unknown admin operation." });
      if (closing || accepted.size >= 32) return reply(503, { error: "Admin operation unavailable." });
      let provider = false;
      const deadline = setTimeout(() => { request.destroy(); }, 10_000);
      try {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of request) {
          size += (chunk as Buffer).length;
          if (size > BODY_LIMIT) throw new ProviderAdminError("invalid_input");
          chunks.push(chunk as Buffer);
        }
        clearTimeout(deadline);
        let body: unknown;
        try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
        catch { throw new ProviderAdminError("invalid_input"); }
        // Retired commands are terminal even when the supplied handler accepts arbitrary input.
        if (typeof body === "object" && body !== null && "command" in body
          && (body.command === "identity-admin" || body.command === "test-run-admin" || body.command === "mcp-diagnostics"
            || body.command === "project" || body.command === "backup" || body.command === "backup-remote" || body.command === "backup-monitor")) {
          return reply(404, { error: "Unknown admin operation." });
        }
        provider = typeof body === "object" && body !== null && "command" in body && body.command === "auth-provider";
        if (provider) body = decodeProviderJson(Buffer.concat(chunks));
        const result = await execute(body);
        if (provider && Buffer.byteLength(JSON.stringify(result)) > BODY_LIMIT) throw new ProviderAdminError("provider_failed");
        reply(200, { result });
      } catch (error) {
        if (provider || error instanceof ProviderAdminError) return reply(400, providerAdminErrorBody(error));
        const code = typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : undefined;
        reply(400, { ...(code ? { code } : {}), error: error instanceof Error ? error.message : String(error) });
      } finally { clearTimeout(deadline); }
    })();
    accepted.add(pending);
    const forget = () => { accepted.delete(pending); };
    pending.then(forget, forget);
  });
  const closeServer = createHttpServerCloser(server);
  const owner: AdminSocketServer = {
    server,
    close() {
      operations?.stop();
      closing ??= Promise.resolve().then(async () => {
        await closeServer();
        // A disconnected response does NOT cancel its accepted command or initialization.
        await Promise.allSettled([...accepted]);
        removeStaleSocket(path);
      });
      return closing;
    },
  };
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, () => { server.off("error", reject); resolve(); });
    });
    chmodSync(path, 0o600);
    return owner;
  } catch (error) {
    try { await owner.close(); } catch { throw new AdminSocketStartupError(owner); }
    throw error;
  }
}

/** Only the lock holder calls this, so a leftover socket belongs to a dead controller. */
function removeStaleSocket(path: string): void {
  try {
    if (!lstatSync(path).isSocket()) throw new Error(`Refusing to replace non-socket file at ${path}.`);
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export class AdminRequestError extends Error {
  constructor(readonly code: string | undefined, message: string, readonly committed?: true, readonly cleanupConfirmed?: false) {
    super(message);
    this.name = "AdminRequestError";
  }
}

/** Presents the coordination secret on renew, close and a bound request over the unix listener (D1c-2). */
export const COORDINATION_SESSION_HEADER = "Coordination-Session";
/**
 * `<installationId>.<mode>.<policyGeneration>`: the operator facts a fresh
 * successful open returns beside the secret, and the client sends back with
 * the secret. The controller compares them with its own; they confer no authority.
 */
export const COORDINATION_OPERATOR_HEADER = "Coordination-Operator";

/** The unix operator facts of a coordination session, as the open response names them. */
export interface CoordinationOperatorFacts {
  readonly installationId: string;
  readonly mode: AuthenticationMode;
  readonly policyGeneration: number;
}

const HEX64 = /^[0-9a-f]{64}$/;
/** A canonical decimal: no sign, no leading zero, no exponent. */
const DECIMAL = /^(?:0|[1-9][0-9]{0,15})$/;
/** `wcs_<lowercase version-4 UUID>_<64 hex>`, as `coordination.open` issues it. */
const COORDINATION_SECRET = /^wcs_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}_[0-9a-f]{64}$/;

/** The facts of a `Coordination-Operator` value, or `undefined` for anything but the canonical form. */
export function parseCoordinationOperator(value: unknown): CoordinationOperatorFacts | undefined {
  if (typeof value !== "string" || value.length > 128) return undefined;
  const parts = value.split(".");
  if (parts.length !== 3) return undefined;
  const [installationId, mode, generation] = parts as [string, string, string];
  if (!HEX64.test(installationId) || !(authenticationModes as readonly string[]).includes(mode) || !DECIMAL.test(generation)) return undefined;
  const policyGeneration = Number(generation);
  if (!Number.isSafeInteger(policyGeneration)) return undefined;
  return Object.freeze({ installationId, mode: mode as AuthenticationMode, policyGeneration });
}

/** The canonical `Coordination-Operator` value, or `undefined` for facts that have none. */
export function formatCoordinationOperator(facts: CoordinationOperatorFacts): string | undefined {
  const { installationId, mode, policyGeneration } = facts;
  if (typeof installationId !== "string" || typeof mode !== "string" || !Number.isSafeInteger(policyGeneration) || policyGeneration < 0) return undefined;
  const value = `${installationId}.${mode}.${policyGeneration}`;
  return parseCoordinationOperator(value) ? value : undefined;
}

/** Every value of one response header, case-insensitively and in arrival order; repeated headers stay separate. */
export type AdminReplyHeaders = (name: string) => readonly string[];

function replyHeaders(raw: readonly string[]): AdminReplyHeaders {
  return (name: string) => {
    const wanted = name.toLowerCase(), values: string[] = [];
    for (let index = 0; index + 1 < raw.length; index += 2) if (raw[index]!.toLowerCase() === wanted) values.push(raw[index + 1]!);
    return values;
  };
}

/** Optional wire decoder for the operations mount; legacy /auth callers keep their envelope. */
export interface AdminSocketReply {
  path: "/api/operations/session.describe" | "/api/operations/project.list" | "/api/operations/project.status" | "/api/operations/project.worktrees"
    | "/api/operations/project.wait"
    | `/api/operations/${ClaimOperationId | RuntimeOperationId | ConfigurationOperationId | TestRunOperationId | SystemOperationId | UserBackupOperationId | Exclude<BackupOperationId, "backup.remote_rebind"> | VaultOperationId | ProjectTransferId
      | Exclude<RemoteOperationId, WorkerProtocolId>}`
    | "/api/operations/knowledge.create_thread" | `/api/operations/knowledge.${KnowledgeContentName}`
    | `/api/operations/knowledge.${KnowledgeAttachmentName}`
    | "/api/operations/account.list" | "/api/operations/account.get" | "/api/operations/account.create" | "/api/operations/account.disable"
    | "/api/operations/account.token_issue" | "/api/operations/account.token_revoke"
    | "/api/operations/account.enroll" | "/api/operations/account.recover"
    | "/api/operations/role.list" | "/api/operations/role.grant" | "/api/operations/role.revoke"
    | "/api/operations/admin_role.grant" | "/api/operations/admin_role.revoke"
    | "/api/operations/coordination.open" | "/api/operations/coordination.renew" | "/api/operations/coordination.close"
    | "/api/operations/project.create" | "/api/operations/project.archive" | "/api/operations/project.restore"
    | "/api/operations/registration.attach" | "/api/operations/registration.detach" | "/api/operations/registration.move";
  /** `headers` reads the response headers; a decoder that presents or receives a coordination session must check them. */
  decode(status: number | undefined, value: unknown, headers: AdminReplyHeaders): unknown;
  /** Sent as the singleton `Idempotency-Key` header; never generated here. */
  idempotencyKey?: string;
  /**
   * Sent as the singleton `Coordination-Session` and `Coordination-Operator`
   * headers. The caller checks the socket with `assertPrivateAdminSocket`
   * first. A value without the canonical form is refused before connecting,
   * with `admin_invalid_request` and no value in the error.
   */
  coordination?: { readonly secret: string; readonly operator: CoordinationOperatorFacts };
}

/**
 * Refuses an admin socket that is not the controller's private one before a
 * coordination secret is sent to it: the socket must be a socket owned by the
 * current user with no group or other permission bits, in a directory that is
 * not a symlink, is owned by the current user, is private and has no
 * ancestor writable by others unless sticky. The error carries only a code,
 * `admin_socket_missing` or `admin_socket_unsafe`, never the path.
 */
export function assertPrivateAdminSocket(path: string): void {
  const refuse = (code: "admin_socket_missing" | "admin_socket_unsafe"): never => {
    throw Object.assign(new Error(code === "admin_socket_missing" ? "Admin socket is missing." : "Admin socket is unsafe."), { code });
  };
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  if (uid === undefined || typeof path !== "string" || path.length === 0 || path.includes("\0")) refuse("admin_socket_unsafe");
  const stat = (target: string): Stats => {
    try { return lstatSync(target); } catch (error) {
      return refuse((error as NodeJS.ErrnoException | null)?.code === "ENOENT" ? "admin_socket_missing" : "admin_socket_unsafe");
    }
  };
  const directory = stat(dirname(path));
  if (!directory.isDirectory() || directory.uid !== uid || (directory.mode & 0o077) !== 0) refuse("admin_socket_unsafe");
  try { validatePrivateDirectory(dirname(path)); } catch { refuse("admin_socket_unsafe"); }
  const socket = stat(path);
  if (!socket.isSocket() || socket.uid !== uid || (socket.mode & 0o077) !== 0) refuse("admin_socket_unsafe");
}

/** Sends one request to a running controller's admin socket. */
export function requestAdminSocket(path: string, body: unknown, timeoutMs = 15_000, maxResponseBytes?: number, reply?: AdminSocketReply): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let coordination: Record<string, string> = {};
    if (reply?.coordination !== undefined) {
      const { secret, operator } = reply.coordination;
      const facts = operator === null || typeof operator !== "object" ? undefined : formatCoordinationOperator(operator);
      if (typeof secret !== "string" || !COORDINATION_SECRET.test(secret) || facts === undefined) {
        reject(Object.assign(new Error("Invalid admin request."), { code: "admin_invalid_request" })); return;
      }
      coordination = { [COORDINATION_SESSION_HEADER]: secret, [COORDINATION_OPERATOR_HEADER]: facts };
    }
    const payload = JSON.stringify(body);
    const request = httpRequest({
      // One private connection per request, closed after its reply: the global
      // keep-alive agent would pool the socket after the owner has gone, where a
      // late write error has no listener left.
      agent: false,
      socketPath: path,
      path: reply?.path ?? "/auth",
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload),
        ...(reply?.idempotencyKey !== undefined ? { "Idempotency-Key": reply.idempotencyKey } : {}), ...coordination },
      timeout: timeoutMs,
    }, (response) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      response.on("error", reject);
      response.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (maxResponseBytes !== undefined && bytes > maxResponseBytes) {
          reject(Object.assign(new Error("Admin response is too large."), { code: "admin_response_limit" }));
          response.destroy(); request.destroy();
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => {
        try {
          const value = (reply ? parseOperationsReply(Buffer.concat(chunks)) : JSON.parse(Buffer.concat(chunks).toString("utf8"))) as { result?: unknown; code?: string; error?: string; committed?: unknown; cleanupConfirmed?: unknown };
          if (reply) resolve(reply.decode(response.statusCode, value, replyHeaders(response.rawHeaders)));
          else if (response.statusCode === 200) resolve(value.result);
          else reject(new AdminRequestError(value.code, value.error ?? `Admin request failed with HTTP ${response.statusCode}.`,
            value.committed === true ? true : undefined, value.cleanupConfirmed === false ? false : undefined));
        } catch (error) {
          reject(error);
        }
      });
    });
    // A finite probe must also bound a server that keeps sending small chunks.
    const timedOut = () => {
      reject(Object.assign(new Error("Admin request timed out."), maxResponseBytes === undefined ? {} : { code: "admin_timeout" }));
      request.destroy();
    };
    const deadline = maxResponseBytes === undefined ? undefined : setTimeout(timedOut, timeoutMs);
    request.once("close", () => { if (deadline) clearTimeout(deadline); });
    request.on("timeout", timedOut);
    request.on("error", reject);
    request.end(payload);
  });
}

/** Parsing failures must not carry response bytes into CLI diagnostics. */
function parseOperationsReply(bytes: Buffer): unknown {
  try {
    return parseStrictProviderJson(new TextDecoder("utf-8", { fatal: true }).decode(bytes), { maxDepth: 32, maxFields: 100000 });
  } catch {
    throw Object.assign(new Error("Invalid admin response."), { code: "admin_invalid_response" });
  }
}
