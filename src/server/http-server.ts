import { authenticationJson, hasProviderCookie, type AuthenticationHttp } from "./transports/authentication-http";
import { createHttpServerCloser } from "./http-server-lifecycle";
import type { BrowserAuthenticationStatus } from "@/shared/contracts/authentication";
import { authenticationModes } from "@/shared/contracts/authentication-modes";
import { UNKNOWN_API_PATH } from "@/shared/contracts/unknown-api-path";
import { CONTROLLER_TOKEN_HEADER, LEGACY_CONTROLLER_TOKEN_HEADER } from "@/shared/controller-token";
import { createOperationsHttp, type OperationsHttpRuntime } from "./transports/operations-http";
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";

import { localeFrom } from "../i18n/messages";
import { localizeServerMessage } from "../i18n/server-errors";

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

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(JSON.stringify(body));
}

export interface ControllerServer {
  server: Server;
  close(): Promise<void>;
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
  /** The controller's start mode. Without a supported one the browser's status read is refused; no mode is assumed. */
  authentication?: { mode(): string };
  publicOrigin?: string;
  /** Prepared by the controller-owned provider lifetime before account-mode listeners open. */
  browserAuthentication?: AuthenticationHttp;
  operations?: OperationsHttpRuntime;
  operationsCookieBoundary?: { origin: string; cookieBytes: number };
}): ControllerServer {
  const operations = options.operations && createOperationsHttp({ runtime: options.operations, listener: "api",
    originAllowed: request => hasValidOrigin(request, options.publicOrigin),
    cookieBoundary: options.operationsCookieBoundary });
  const server = createServer((request, response) => {
    void (async () => {
      if (operations?.claims(request)) { await operations.handle(request, response); return; }
      if (!(request.url ?? "/").startsWith("/")) {
        authenticationJson(response, 400, { code: "invalid_request" }); return;
      }
      const api = (request.url ?? "").startsWith("/api/");
      if (api && options.authentication?.mode() === "better-auth"
        && (request.headers[CONTROLLER_TOKEN_HEADER.toLowerCase()] !== undefined || request.headers[LEGACY_CONTROLLER_TOKEN_HEADER.toLowerCase()] !== undefined
          || bearerToken(request)?.startsWith("wsi_") || (hasProviderCookie(request) && request.headers.authorization !== undefined))) {
        authenticationJson(response, 401, { code: "invalid_credential" }); return;
      }
      if (api && options.browserAuthentication && await options.browserAuthentication.handle(request, response)) return;
      if (request.url === "/api/auth/status" && request.method === "GET") {
        const active = options.authentication?.mode(), mode = authenticationModes.find(known => known === active);
        if (!mode) { authenticationJson(response, 503, { code: "auth_mode_unavailable" }); return; }
        authenticationJson(response, 200, { mode, loginAvailable: false } satisfies BrowserAuthenticationStatus); return;
      }
      if ((api && hasProviderCookie(request)) || (request.url ?? "").startsWith("/api/auth")) {
        authenticationJson(response, 401, { code: "invalid_credential" }); return;
      }
      // The parsed path alone decides, whatever the Host header says, so another spelling of an API path is one too.
      const { pathname } = new URL(request.url ?? "/", "http://controller.invalid");
      // Every API path is answered above or does not exist. Some requests for a path that does not exist are refused above
      // by their shape: a provider cookie, in better-auth mode a credential of another mode, a target that begins with
      // `/api/auth` and, while browser sign-in is mounted, any target with `auth` in it, which sign-in answers as its own.
      // Everything else gets this one answer, whatever the method: it checks no credential and reads no body and no
      // database, so it says nothing about any of them.
      if (pathname.startsWith("/api/")) { authenticationJson(response, 404, UNKNOWN_API_PATH); return; }
      // The dashboard's files come from the package alone. They need no database, so
      // the page opens, and says what is wrong, also while the installation cannot use its data.
      answerFile(request, response, pathname);
    })().catch(() => {
      // A fault before an answer, such as a target no URL can hold, or after one began.
      if (response.headersSent) { response.destroy(); return; }
      json(response, 500, { code: "request_failed", error: "request_failed" });
    });
  });
  const answerFile = (request: IncomingMessage, response: ServerResponse, pathname: string): void => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405).end();
      return;
    }
    try { serveStatic(options.webRoot, pathname, response, request.method === "HEAD"); }
    catch (error) {
      json(response, 400, { error: localizeServerMessage(error instanceof Error ? error.message : String(error), localeFrom(request.headers["accept-language"])) });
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
