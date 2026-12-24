import { authenticationJson, hasProviderCookie, type AuthenticationHttp } from "./transports/authentication-http";
import type { DevVaultOperations } from "./modules/dev-vault";
import { devVaultFailure, executeDevVault } from "./transports/dev-vault";
import { handleUserBackupHttp } from "./transports/user-backup-http";
import { handleBackupHttp } from "./transports/backup-http";
import { createHttpServerCloser } from "./http-server-lifecycle";
import { BackupError, type BackupOperations, type RestoreOperations, type UserSchedules } from "./modules/backups";
import { CONTROLLER_TOKEN_HEADER, LEGACY_CONTROLLER_TOKEN_HEADER } from "@/shared/controller-token";
import { createOperationsHttp, type OperationsHttpRuntime } from "./transports/operations-http";
import { timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";

import { localeFrom } from "../i18n/messages";
import { localizeServerMessage } from "../i18n/server-errors";
import { resolveControllerAuthentication, type ControllerAuthenticationDependencies } from "./modules/authentication";
import { databaseAdmissionFailure, directAdmission, type DatabaseAdmission } from "./database-admission";
import { IdentityError, type AuthenticatedPrincipal, type ControllerAuthentication, type IdentityService } from "./modules/identity";

const JSON_LIMIT = 64 * 1024;
const MIME_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

async function readRequestJson(request: IncomingMessage, limit = JSON_LIMIT): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) throw new Error("Żądanie jest zbyt duże.");
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("Nieprawidłowy JSON.");
  }
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(JSON.stringify(body));
}

/**
 * Retired with no alias or fallback, for every method and credential:
 *
 * - D3-1e: `GET /api/identity` (row 11.1, replaced by `session.describe`) and the cookie route
 *   `POST /api/runtime/read` (rows 1.1, 1.2 and 1.4, replaced by the project family).
 * - D3-3b: `POST /api/projects` (replaced by `project.create` with a registration),
 *   `/api/identity/admin`, whose last action `create-knowledge-project` is `project.create`
 *   without one, and the legacy Knowledge envelope `/api/knowledge`, whose last cases
 *   `archive_project`, `restore_project` and `link_runtime` are `project.archive`,
 *   `project.restore`, `registration.attach` and `registration.move`.
 * - D3-4/5: claim and runtime handlers, including both project subpaths and runtime metrics.
 * - D3-6: TLS, environments, profiles and preset settings, including the account envelope.
 *
 * - D3-7: the run, history, account tests and queue settings routes.
 * - D3-8a: MCP diagnostics, directory browsing, the server limit and the Godot Web and storage subpaths.
 * - D3-8b: the dashboard snapshot, its live part, the event stream (replaced by `events.subscribe`) and the metadata refresh.
 *
 * The pathname is derived exactly as the legacy router derives it, so every spelling that once
 * reached a handler is refused.
 */
const RETIRED_API_PATHS: ReadonlySet<string> = new Set(["/api/runtime/tests", "/api/settings/test-queue", "/api/identity", "/api/runtime/read", "/api/runtime/mutate", "/api/runtime/configuration", "/api/metrics", "/api/projects", "/api/identity/admin", "/api/knowledge",
  "/api/mcp/diagnostics", "/api/directories", "/api/settings/capacity", "/api/dashboard", "/api/dashboard/live", "/api/events"]);
/** Registration removal (D3-3b), the claim, runtime and configuration subpaths (D3-4 through D3-6), Godot Web and storage (D3-8a) and the metadata refresh (D3-8b). */
const RETIRED_PROJECT_PATH = /^\/api\/projects\/[^/]+(?:\/(?:operation|reservation|tls|environment|environment-profiles|environment-profile-selection|test-environment-profiles|test-preset-timeouts|test-preset-profiles|godot-web(?:\/rebuild)?|storage\/(?:refresh|cache)|metadata\/refresh))?$/;

const RETIRED_TEST_PATH = /^\/api\/(?:test-runs\/[^/]+(?:\/cancel)?|projects\/[^/]+\/(?:tests|(?:test-runs|test-metrics|test-run-comparison)(?:\/[^/]+)?))$/;

function retiredApiPath(request: IncomingMessage): boolean {
  let pathname: string;
  try { pathname = new URL(request.url ?? "/", "http://retired.invalid").pathname; }
  catch { return false; }
  return RETIRED_API_PATHS.has(pathname) || RETIRED_PROJECT_PATH.test(pathname) || RETIRED_TEST_PATH.test(pathname);
}

export interface ControllerServer {
  server: Server;
  close(): Promise<void>;
}

/**
 * Dashboard token header. The pre-rename `x-worktree-switcher-token` is still accepted during the
 * transition; the current name wins when a client sends both.
 */
function controllerTokenHeader(request: IncomingMessage): string | null {
  for (const name of [CONTROLLER_TOKEN_HEADER, LEGACY_CONTROLLER_TOKEN_HEADER]) {
    const header = request.headers[name.toLowerCase()];
    if (typeof header === "string") return header;
  }
  return null;
}

function hasValidToken(request: IncomingMessage, expected: string): boolean {
  const supplied = controllerTokenHeader(request);
  if (!supplied) return false;
  const actualBuffer = Buffer.from(supplied);
  const expectedBuffer = Buffer.from(expected);
  return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer);
}

function bearerToken(request: IncomingMessage): string | null {
  const header = request.headers.authorization;
  return header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : null;
}

function hasValidOrigin(request: IncomingMessage, publicOrigin?: string): boolean {
  const origin = request.headers.origin;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    if (publicOrigin) return parsed.origin === publicOrigin && parsed.href === `${parsed.origin}/`;
    return parsed.protocol === "http:" && parsed.host === request.headers.host;
  } catch {
    return false;
  }
}

export function createControllerServer(options: {
  webRoot: string;
  host: string;
  port: number;
  accessToken: string;
  identity?: IdentityService;
  devVault?: DevVaultOperations;
  authentication?: ControllerAuthenticationDependencies["authentication"];
  publicOrigin?: string;
  /** Prepared by the controller-owned provider lifetime before account-mode listeners open. */
  browserAuthentication?: AuthenticationHttp;
  backups?: BackupOperations;
  restores?: RestoreOperations;
  userSchedules?: UserSchedules;
  maintenance?: () => boolean;
  /**
   * Each API request outside `/api/operations` runs as one admitted
   * operation. Body reads and other long waits inside release admission (`idle`).
   */
  admission?: DatabaseAdmission;
  operations?: OperationsHttpRuntime;
  operationsCookieBoundary?: { origin: string; cookieBytes: number };
}): ControllerServer {
  const operations = options.operations && createOperationsHttp({ runtime: options.operations, listener: "api",
    originAllowed: request => hasValidOrigin(request, options.publicOrigin),
    cookieBoundary: options.operationsCookieBoundary });
  const admission = options.admission ?? directAdmission;
  const readBody = (request: IncomingMessage, limit?: number) => admission.idle(() => readRequestJson(request, limit));
  const readJson = async (request: IncomingMessage, limit?: number): Promise<unknown> => {
    const input = await readBody(request, limit);
    if (options.maintenance?.()) throw new BackupError("backup_busy", 503);
    return input;
  };
  const fallbackOrigin = `http://${options.host}:${options.port}`;
  const dependencies = { authentication: options.authentication, identity: options.identity };
  /** Backups and the unknown endpoints: the pairing token in legacy mode, the installation token in token mode. */
  const authenticateRuntime = (request: IncomingMessage): ControllerAuthentication | null => {
    const header = controllerTokenHeader(request);
    const bearer = bearerToken(request);
    const candidate = header?.startsWith("wsi_") ? header
      : bearer?.startsWith("wsi_") ? bearer : null;
    const result = resolveControllerAuthentication(dependencies, {
      bearer: candidate,
      legacySecretValid: () => hasValidToken(request, options.accessToken),
    });
    return result?.kind === "legacy" || result?.kind === "installation" ? result : null;
  };
  /** Knowledge and identity administration API: a scoped credential or the installation token as a bearer. */
  const authenticateActor = (request: IncomingMessage): AuthenticatedPrincipal | null => {
    const result = resolveControllerAuthentication(dependencies, {
      bearer: bearerToken(request),
      legacySecretValid: () => false,
    });
    return result && result.kind !== "legacy" ? result.actor : null;
  };
  const server = createServer((request, response) => {
    void (async () => {
      if (operations?.claims(request)) { await operations.handle(request, response); return; }
      if (!(request.url ?? "/").startsWith("/")) {
        authenticationJson(response, 400, { code: "invalid_request" }); return;
      }
      const api = (request.url ?? "").startsWith("/api/");
      if ((request.url ?? "").startsWith("/mcp") && hasProviderCookie(request)) {
        authenticationJson(response, 401, { code: "invalid_credential" }); return;
      }
      if (api && options.authentication?.mode() === "better-auth"
        && (request.headers[CONTROLLER_TOKEN_HEADER.toLowerCase()] !== undefined || request.headers[LEGACY_CONTROLLER_TOKEN_HEADER.toLowerCase()] !== undefined
          || bearerToken(request)?.startsWith("wsi_") || (hasProviderCookie(request) && request.headers.authorization !== undefined))) {
        authenticationJson(response, 401, { code: "invalid_credential" }); return;
      }
      if (api && options.browserAuthentication && await options.browserAuthentication.handle(request, response)) return;
      if (request.url === "/api/auth/status" && request.method === "GET") {
        authenticationJson(response, 200, { mode: options.authentication?.mode() ?? "legacy", loginAvailable: false }); return;
      }
      if ((api && hasProviderCookie(request)) || (request.url ?? "").startsWith("/api/auth")) {
        authenticationJson(response, 401, { code: "invalid_credential" }); return;
      }
      // After the fixed cookie, credential and boundary refusals above, and before legacy
      // authentication, admission and any handler: the same answer for every method and credential.
      if (retiredApiPath(request)) { authenticationJson(response, 404, { code: "not_found" }); return; }
      await admission.run(() => handleRequest(request, response));
    })().catch((error: unknown) => {
      // Admission refused before the handler ran, or a fault after it already answered.
      const failure = databaseAdmissionFailure(error);
      if (response.headersSent) { response.destroy(); return; }
      if (failure?.retryable) response.setHeader("Retry-After", "1");
      json(response, failure?.status ?? 500, { code: failure?.code ?? "request_failed", error: failure?.code ?? "request_failed" });
    });
  });
  const handleRequest = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = new URL(request.url ?? "/", request.headers.host ? `http://${request.headers.host}` : fallbackOrigin);
    const locale = localeFrom(request.headers["accept-language"]);
    try {
      if (url.pathname.startsWith("/api/")) {
        response.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
        if (url.pathname === "/api/user-backups" && options.userSchedules) {
          if (!hasValidOrigin(request, options.publicOrigin)) { json(response, 403, { code: "forbidden" }); return; }
          await handleUserBackupHttp(request, authenticateActor(request), options.userSchedules, readBody, (status, body) => json(response, status, body));
          return;
        }
        if (url.pathname === "/api/backups" && options.backups && options.restores) {
          if (!hasValidOrigin(request, options.publicOrigin)) { json(response, 403, { code: "origin_forbidden", error: "origin_forbidden" }); return; }
          const runtime = authenticateRuntime(request);
          const actor = runtime?.kind === "installation" ? runtime.actor : authenticateActor(request);
          await handleBackupHttp(request, response, actor, options.backups, options.restores, readBody, (status, body) => json(response, status, body));
          return;
        }
        if (options.maintenance?.()) { json(response, 503, { code: "backup_busy", error: "backup_busy" }); return; }
        if (url.pathname === "/api/dev-vault") {
          if (request.headers.origin && !hasValidOrigin(request, options.publicOrigin)) {
            json(response, 403, { code: "vault_denied" }); return;
          }
          if (request.method !== "POST") { response.setHeader("Allow", "POST"); json(response, 405, { code: "method_not_allowed" }); return; }
          try {
            let input: unknown;
            try { input = await readJson(request, 96 * 1024); }
            catch (error) {
              if (databaseAdmissionFailure(error)) throw error;
              json(response, 400, { code: "vault_invalid_request" }); return;
            }
            json(response, 200, await executeDevVault(options.devVault, input, authenticateActor(request)));
          } catch (error) { if (databaseAdmissionFailure(error)) throw error; const failure = devVaultFailure(error); json(response, failure.status, failure.body); }
          return;
        }
        // `/api/knowledge` and `/api/identity/admin` were retired (D3-3b) and
        // `/api/identity/bootstrap` with owner sessions (D3-1a); the first two
        // never reach this router, the last is an unknown endpoint behind
        // runtime authentication below.
        if (!authenticateRuntime(request)) {
          json(response, 401, { error: localizeServerMessage("Brak prawidłowego klucza dostępu.", locale) });
          return;
        }
        if (request.headers.origin && !hasValidOrigin(request, options.publicOrigin)) {
          json(response, 403, { error: localizeServerMessage("Odrzucono żądanie z obcego originu.", locale) });
          return;
        }
        json(response, 404, { error: localizeServerMessage("Nie znaleziono endpointu.", locale) });
        return;
      }

      if (request.method !== "GET" && request.method !== "HEAD") {
        response.writeHead(405).end();
        return;
      }
      serveStatic(options.webRoot, url.pathname, response, request.method === "HEAD");
    } catch (error) {
      if (error instanceof BackupError) { json(response, error.status, { code: error.code, error: error.code }); return; }
      if (error instanceof IdentityError && error.code === "invalid_credential") { json(response, 401, { code: error.code, error: error.code }); return; }
      const admissionFailure = databaseAdmissionFailure(error);
      if (admissionFailure) {
        if (admissionFailure.retryable) response.setHeader("Retry-After", "1");
        json(response, admissionFailure.status, { code: admissionFailure.code, error: admissionFailure.code });
        return;
      }
      json(response, 400, { error: localizeServerMessage(error instanceof Error ? error.message : String(error), locale) });
    }
  };

  const closeServer = createHttpServerCloser(server);
  return {
    server,
    async close() {
      operations?.stop();
      await closeServer();
      await operations?.drain();
    },
  };
}

function serveStatic(webRoot: string, pathname: string, response: ServerResponse, headOnly: boolean): void {
  const root = resolve(webRoot);
  const decoded = decodeURIComponent(pathname);
  const relative = normalize(decoded).replace(/^[/\\]+/, "");
  let candidate = resolve(root, relative || "index.html");
  if (candidate !== root && !candidate.startsWith(`${root}${sep}`)) {
    response.writeHead(403).end();
    return;
  }
  if (existsSync(candidate) && statSync(candidate).isDirectory()) candidate = join(candidate, "index.html");
  if (!existsSync(candidate) && !extname(candidate)) candidate = join(candidate, "index.html");
  if (!existsSync(candidate) || !statSync(candidate).isFile()) {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("Not found");
    return;
  }
  response.writeHead(200, {
    "Cache-Control": extname(candidate) === ".html" ? "no-cache" : "public, max-age=31536000, immutable",
    "Content-Type": MIME_TYPES[extname(candidate)] ?? "application/octet-stream",
    "Content-Security-Policy": "default-src 'self'; connect-src 'self'; img-src 'self' data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; font-src 'self'; frame-ancestors 'none'",
    "X-Content-Type-Options": "nosniff",
  });
  if (headOnly) response.end();
  else createReadStream(candidate).pipe(response);
}
