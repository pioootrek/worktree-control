import { authenticationJson, hasProviderCookie, type AuthenticationHttp } from "./transports/authentication-http";
import type { DevVaultOperations } from "./modules/dev-vault";
import { devVaultFailure, executeDevVault } from "./transports/dev-vault";
import type { McpDiagnosticsResponse } from "@/shared/contracts/mcp-diagnostics";
import { handleUserBackupHttp } from "./transports/user-backup-http";
import { handleBackupHttp } from "./transports/backup-http";
import { createHttpServerCloser } from "./http-server-lifecycle";
import { BackupError, type BackupOperations, type RestoreOperations, type UserSchedules } from "./modules/backups";
import { testPresetArgsSchema } from "@/shared/contracts/scoped-verification";
import { CONTROLLER_TOKEN_HEADER, LEGACY_CONTROLLER_TOKEN_HEADER } from "@/shared/controller-token";
import { createOperationsHttp, type OperationsHttpRuntime } from "./transports/operations-http";
import { timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";

import type { DashboardLiveResponse, DashboardResponse, DashboardSection, McpStatus, ProjectSnapshot } from "@/shared/contracts";
import { ControlService } from "./control-service";
import { localeFrom } from "../i18n/messages";
import { localizeServerMessage } from "../i18n/server-errors";
import { DirectoryBrowser } from "./directory-browser";
import { EventStream } from "./events";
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

type JsonRecord = Record<string, unknown>;

function strictRecord(value: unknown, allowed: readonly string[]): JsonRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Oczekiwano obiektu JSON.");
  const record = value as JsonRecord;
  if (Object.keys(record).some((key) => !allowed.includes(key))) throw new Error("Żądanie zawiera nieobsługiwane pole.");
  return record;
}

function requiredString(record: JsonRecord, key: string, max: number): string {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0 || value.length > max) throw new Error(`Nieprawidłowe pole ${key}.`);
  return value;
}

function parseCapacitySettings(value: unknown): { enabled: boolean; limit: number } {
  const record = strictRecord(value, ["enabled", "limit"]);
  if (typeof record.enabled !== "boolean") throw new Error("Nieprawidłowe pole enabled.");
  if (!Number.isInteger(record.limit) || (record.limit as number) < 1 || (record.limit as number) > 64) {
    throw new Error("Limit serwerów musi być liczbą całkowitą od 1 do 64.");
  }
  return { enabled: record.enabled, limit: record.limit as number };
}

function parseTestQueueSettings(value: unknown): { limit: number } {
  const record = strictRecord(value, ["limit"]);
  if (!Number.isInteger(record.limit) || (record.limit as number) < 1 || (record.limit as number) > 16) {
    throw new Error("Limit równoległych testów musi być liczbą całkowitą od 1 do 16.");
  }
  return { limit: record.limit as number };
}

function parseTestRun(value: unknown): { worktreePath: string; presetId: string; args?: string[] } {
  const record = strictRecord(value, ["worktreePath", "presetId", "args"]);
  let args: string[] | undefined;
  if (record.args !== undefined) {
    const parsed = testPresetArgsSchema.safeParse(record.args);
    if (!parsed.success) throw new Error("Nieprawidłowe pole args.");
    args = parsed.data;
  }
  return {
    worktreePath: requiredString(record, "worktreePath", 4096),
    presetId: requiredString(record, "presetId", 160),
    ...(args ? { args } : {}),
  };
}

function parseStorageRefresh(value: unknown): { worktreePath: string } {
  const record = strictRecord(value, ["worktreePath"]);
  return { worktreePath: requiredString(record, "worktreePath", 4096) };
}

function parseCacheDeletion(value: unknown): { worktreePath: string; cache: "next" } {
  const record = strictRecord(value, ["worktreePath", "cache"]);
  if (record.cache !== "next") throw new Error("Nieprawidłowy katalog pamięci podręcznej.");
  return { worktreePath: requiredString(record, "worktreePath", 4096), cache: record.cache };
}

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

function messageFrom(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function localizedProjectSnapshot(snapshot: ProjectSnapshot, locale: "pl" | "en"): ProjectSnapshot {
  if (locale === "pl") return snapshot;
  return {
      ...snapshot,
      discoveryError: snapshot.discoveryError
        ? localizeServerMessage(snapshot.discoveryError, locale)
        : undefined,
      runtime: {
        ...snapshot.runtime,
        error: snapshot.runtime.error ? localizeServerMessage(snapshot.runtime.error, locale) : null,
      },
      testRuns: snapshot.testRuns.map((run) => ({
        ...run,
        error: run.error ? localizeServerMessage(run.error, locale) : null,
      })),
  };
}

function localizedDashboard(dashboard: DashboardResponse, locale: "pl" | "en"): DashboardResponse {
  if (locale === "pl") return dashboard;
  return {
    ...dashboard,
    projects: dashboard.projects.map((snapshot) => localizedProjectSnapshot(snapshot, locale)),
  };
}

function parseLiveQuery(url: URL): { projectIds: string[]; sections: DashboardSection[] } {
  const projectIds = [...new Set(url.searchParams.getAll("project"))];
  const sections = [...new Set(url.searchParams.getAll("section"))] as DashboardSection[];
  const allowed: DashboardSection[] = ["runtime", "tests", "storage", "controller"];
  if (projectIds.length > 128 || projectIds.some((id) => !id || id.length > 160)) throw new Error("Nieprawidłowa lista projektów.");
  if (sections.length === 0 || sections.some((section) => !allowed.includes(section))) throw new Error("Nieprawidłowy zakres odświeżenia.");
  return { projectIds, sections };
}

function localizedLive(response: DashboardLiveResponse, locale: "pl" | "en"): DashboardLiveResponse {
  if (locale === "pl") return response;
  return {
    ...response,
    projects: response.projects.map((project) => ({
      ...project,
      runtime: project.runtime ? {
        ...project.runtime,
        error: project.runtime.error ? localizeServerMessage(project.runtime.error, locale) : null,
      } : undefined,
      testRuns: project.testRuns?.map((run) => ({
        ...run,
        error: run.error ? localizeServerMessage(run.error, locale) : null,
      })),
    })),
  };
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
 * The pathname is derived exactly as the legacy router derives it, so every spelling that once
 * reached a handler is refused. The remaining project subpaths and
 * `GET /api/directories` stay on the legacy router.
 */
const RETIRED_API_PATHS: ReadonlySet<string> = new Set(["/api/identity", "/api/runtime/read", "/api/runtime/mutate", "/api/runtime/configuration", "/api/metrics", "/api/projects", "/api/identity/admin", "/api/knowledge"]);
/** Registration removal (D3-3b) and the claim, runtime and configuration subpaths (D3-4 through D3-6). */
const RETIRED_PROJECT_PATH = /^\/api\/projects\/[^/]+(?:\/(?:operation|reservation|tls|environment|environment-profiles|environment-profile-selection|test-environment-profiles|test-preset-timeouts|test-preset-profiles))?$/;

function retiredApiPath(request: IncomingMessage): boolean {
  let pathname: string;
  try { pathname = new URL(request.url ?? "/", "http://retired.invalid").pathname; }
  catch { return false; }
  return RETIRED_API_PATHS.has(pathname) || RETIRED_PROJECT_PATH.test(pathname);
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
  service: ControlService;
  directoryBrowser: DirectoryBrowser;
  events: EventStream;
  mcpStatus: () => McpStatus;
  mcpDiagnostics?: () => Promise<McpDiagnosticsResponse>;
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
   * Each API request runs as one admitted operation. Body reads, project
   * serialization, process readiness, Git and other long waits inside release
   * admission (`idle`); SSE subscriptions return after registration.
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
  /** Dashboard and runtime API: the pairing token in legacy mode, the installation token in token mode. */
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
        if (url.pathname === "/api/mcp/diagnostics") {
          if (!hasValidOrigin(request, options.publicOrigin)) {
            json(response, 403, { code: "origin_forbidden", error: localizeServerMessage("Odrzucono żądanie z obcego originu.", locale) });
            return;
          }
          const invalidCredential = { code: "invalid_credential", error: localizeServerMessage("Brak prawidłowego klucza dostępu.", locale) };
          // Synchronous: the caller's authority under the active mode, or the refusal to send.
          const authorize = (): ControllerAuthentication | { refusal: [number, object] } => {
            const resolved = resolveControllerAuthentication(dependencies, {
              bearer: bearerToken(request) ?? controllerTokenHeader(request),
              legacySecretValid: () => hasValidToken(request, options.accessToken),
            });
            if (!resolved) return { refusal: [401, invalidCredential] };
            if (resolved.kind !== "legacy") {
              if (!options.identity) return { refusal: [503, { error: "Identity service is unavailable." }] };
              try { options.identity.requireOwnerSession(resolved.actor); }
              catch (error) {
                if (!(error instanceof IdentityError)) throw error;
                return { refusal: [error.code === "owner_authentication_required" ? 403 : 401, { code: error.code, error: localizeServerMessage(error.message, locale) }] };
              }
            }
            return resolved;
          };
          const authentication = authorize();
          if ("refusal" in authentication) { json(response, ...authentication.refusal); return; }
          if (request.method !== "GET") {
            response.setHeader("Allow", "GET");
            json(response, 405, { error: "Method not allowed." });
            return;
          }
          if (!options.mcpDiagnostics) { json(response, 503, { error: "MCP diagnostics are unavailable." }); return; }
          const diagnostics = await admission.idle(options.mcpDiagnostics);
          // The read ran without admission and may have waited on a provider, so the token may have
          // rotated or maintenance begun meanwhile. Re-admitted, check both again, with no await
          // before the answer: the same caller's identity under the same mode, never a fallback.
          if (options.maintenance?.()) { json(response, 503, { code: "backup_busy", error: "backup_busy" }); return; }
          const current = authorize();
          if ("refusal" in current) { json(response, ...current.refusal); return; }
          if (current.kind !== authentication.kind || (current.kind !== "legacy" && authentication.kind !== "legacy"
            && (current.actor.principalId !== authentication.actor.principalId
              || current.actor.principalKind !== authentication.actor.principalKind
              || current.actor.credentialId !== authentication.actor.credentialId
              || current.actor.authenticationMethod !== authentication.actor.authenticationMethod))) {
            json(response, 401, invalidCredential); return;
          }
          json(response, 200, diagnostics);
          return;
        }
        const runtimeAuthentication = authenticateRuntime(request);
        if (!runtimeAuthentication) {
          json(response, 401, { error: localizeServerMessage("Brak prawidłowego klucza dostępu.", locale) });
          return;
        }
        if (request.headers.origin && !hasValidOrigin(request, options.publicOrigin)) {
          json(response, 403, { error: localizeServerMessage("Odrzucono żądanie z obcego originu.", locale) });
          return;
        }
        if (request.method === "GET" && url.pathname === "/api/dashboard") {
          json(response, 200, {
            ...localizedDashboard(await options.service.dashboard(), locale),
            mcp: options.mcpStatus(),
            authentication: { mode: options.authentication?.mode() ?? "legacy", listen: `${options.host}:${options.port}` },
          });
          return;
        }
        if (request.method === "GET" && url.pathname === "/api/dashboard/live") {
          const query = parseLiveQuery(url);
          json(response, 200, localizedLive({
            ...options.service.dashboardLive(query.projectIds, query.sections),
            version: options.events.version(),
          }, locale));
          return;
        }
        if (request.method === "GET" && url.pathname === "/api/directories") {
          json(response, 200, await admission.idle(() => options.directoryBrowser.list(
            url.searchParams.get("path") ?? undefined,
            url.searchParams.get("files") === "certificates",
          )));
          return;
        }
        if (request.method === "GET" && url.pathname === "/api/events") {
          response.writeHead(200, {
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
            "Content-Type": "text/event-stream",
            "X-Accel-Buffering": "no",
          });
          // Invalid optional knowledge credentials must not interrupt runtime events.
          const actor = authenticateActor(request)
            ?? (runtimeAuthentication.kind === "installation" ? runtimeAuthentication.actor : undefined);
          options.events.add(response, actor && options.identity ? (projectId) => {
            // authorizeKnowledge rechecks credential expiry, revocation and grants without recording passive usage.
            options.identity!.authorizeKnowledge(actor, projectId, "knowledge:read");
          } : undefined);
          return;
        }
        const metadataRefreshMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/metadata\/refresh$/);
        if (request.method === "POST" && metadataRefreshMatch) {
          strictRecord(await readJson(request), []);
          const projectId = decodeURIComponent(metadataRefreshMatch[1]);
          const snapshot = await options.service.refreshProjectMetadata(projectId);
          options.events.publish({ kinds: ["metadata", "storage"], projectIds: [projectId] });
          json(response, 200, { snapshot: localizedProjectSnapshot(snapshot, locale) });
          return;
        }
        if (request.method === "POST" && url.pathname === "/api/settings/capacity") {
          const capacity = options.service.setServerCapacity(parseCapacitySettings(await readJson(request)));
          options.events.publish({ kinds: ["controller"] });
          json(response, 200, { capacity });
          return;
        }
        if (request.method === "POST" && url.pathname === "/api/settings/test-queue") {
          const testQueue = options.service.setTestQueueLimit(parseTestQueueSettings(await readJson(request)).limit);
          options.events.publish({ kinds: ["controller", "tests"] });
          json(response, 200, { testQueue });
          return;
        }
        const testHistoryMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/(test-runs|test-metrics|test-run-comparison)(?:\/([^/]+))?$/);
        if (request.method === "GET" && testHistoryMatch) {
          const [, encodedProject, operation, encodedRun] = testHistoryMatch;
          const projectId = decodeURIComponent(encodedProject);
          if (url.search.length > 8192) throw new Error("Invalid verification history request.");
          const input: Record<string, unknown> = { projectId };
          for (const [key, value] of url.searchParams) {
            if (key === "projectId" || key === "runId" || Object.hasOwn(input, key)) throw new Error("Invalid verification history request.");
            input[key] = key === "limit" && /^\d{1,2}$/.test(value) ? Number(value)
              : key === "dirty" && (value === "true" || value === "false") ? value === "true" : value;
          }
          let result;
          if (encodedRun && operation === "test-runs") result = options.service.testRunSummary({ ...input, runId: decodeURIComponent(encodedRun) });
          else if (encodedRun) throw new Error("Invalid verification history request.");
          else if (operation === "test-runs") result = options.service.listTestHistory(input);
          else if (operation === "test-metrics") result = options.service.testMetrics(input);
          else result = options.service.compareTestRuns(input);
          json(response, 200, result);
          return;
        }
        const testRunMatch = url.pathname.match(/^\/api\/test-runs\/([^/]+)$/);
        if (request.method === "GET" && testRunMatch) {
          const run = options.service.testRun(decodeURIComponent(testRunMatch[1]));
          json(response, 200, { run: { ...run, error: run.error ? localizeServerMessage(run.error, locale) : null } });
          return;
        }
        const testCancelMatch = url.pathname.match(/^\/api\/test-runs\/([^/]+)\/cancel$/);
        if (request.method === "POST" && testCancelMatch) {
          strictRecord(await readJson(request), []);
          const run = await options.service.cancelTest(decodeURIComponent(testCancelMatch[1]));
          options.events.publish({ kinds: ["tests"], projectIds: [run.projectId] });
          json(response, 200, { run });
          return;
        }
        const projectTestsMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/tests$/);
        if (request.method === "POST" && projectTestsMatch) {
          const input = parseTestRun(await readJson(request));
          const run = await options.service.enqueueTest(
            decodeURIComponent(projectTestsMatch[1]), input.worktreePath, input.presetId, undefined, undefined, input.args,
          );
          options.events.publish({ kinds: ["tests"], projectIds: [run.projectId] });
          json(response, 202, { run });
          return;
        }
        const godotWebMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/godot-web(\/rebuild)?$/);
        if (godotWebMatch) {
          const projectId = decodeURIComponent(godotWebMatch[1]);
          if (request.method === "GET" && !godotWebMatch[2]) {
            json(response, 200, { webExport: options.service.webExportStatus(projectId) });
            return;
          }
          if (request.method === "POST" && godotWebMatch[2]) {
            strictRecord(await readJson(request), []);
            const webExport = await options.service.rebuildWebExport(projectId);
            options.events.publish({ kinds: ["runtime", "tests"], projectIds: [projectId] });
            json(response, 202, { webExport });
            return;
          }
          if (request.method === "POST") {
            const record = strictRecord(await readJson(request), ["config"]);
            if (!("config" in record)) throw new Error("Nieprawidłowe pole config.");
            const project = await options.service.configureGodotWeb(projectId, record.config);
            options.events.publish({ kinds: ["topology", "metadata"], projectIds: [projectId] });
            json(response, 200, { project });
            return;
          }
        }
        const storageRefreshMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/storage\/refresh$/);
        if (request.method === "POST" && storageRefreshMatch) {
          const input = parseStorageRefresh(await readJson(request));
          await options.service.refreshWorktreeStorage(decodeURIComponent(storageRefreshMatch[1]), input.worktreePath);
          json(response, 202, { queued: true });
          return;
        }
        const cacheMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/storage\/cache$/);
        if (request.method === "DELETE" && cacheMatch) {
          const input = parseCacheDeletion(await readJson(request));
          const result = await options.service.deleteWorktreeCache(decodeURIComponent(cacheMatch[1]), input.worktreePath, input.cache);
          json(response, 200, result);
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
      const rawMessage = messageFrom(error);
      const conflict = /zajęty|zablokowany|osiągnięto limit|UNIQUE constraint/i.test(rawMessage);
      const message = localizeServerMessage(rawMessage, locale);
      json(response, conflict ? 409 : 400, { error: message });
    }
  };

  const closeServer = createHttpServerCloser(server);
  return {
    server,
    async close() {
      operations?.stop();
      options.events.close();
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
