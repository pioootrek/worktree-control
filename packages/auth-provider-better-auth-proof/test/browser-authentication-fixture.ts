import { request as httpRequest, type OutgoingHttpHeaders } from "node:http";
import { isIP, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { expect } from "vitest";
import type { ControlService } from "@/server/control-service";
import type { DirectoryBrowser } from "@/server/directory-browser";
import { EventStream } from "@/server/events";
import { createControllerServer } from "@/server/http-server";
import { AuthenticationService, type AuthenticationProviderRuntime, type ProviderFactorOptions } from "@/server/modules/authentication";
import type { ProofFaultInjection } from "../src/index";
import { ORIGIN, HUMAN_EMAIL, HUMAN_PASSWORD, type SESSION_POLICY } from "./fixture";
import { closeStrictProof, strictProof } from "./strict-fixture";
import { seedKnowledgeProject, seedProjectRole } from "./account-seeds";
import { composeIsolatedBrowser, isolatedOperations } from "./isolated-browser-composition";
import { projectStatusChange } from "./legacy-knowledge-probes";

let peerSequence = 1;
/** Explicit local test inputs, with no fixture value acting as product policy. */
export const TRANSPORT_LIMITS = { passwordBodyBytes: 4096, webAuthnBodyBytes: 32_768, cookieBytes: 8192, bodyTimeoutMs: 10_000,
  json: { maxDepth: 8, maxFields: 64 }, reservedCompletionSlots: 0 };
type BrowserLifetimeOf = ReturnType<AuthenticationProviderRuntime["browser"]>;
/** Wraps a real `runtime.browser` call with work done before and after it, keeping its lifetime. */
export function aroundBrowser(run: () => Promise<BrowserLifetimeOf>): BrowserLifetimeOf {
  const lifetime = run();
  const result = lifetime.then(value => value.result);
  result.catch(() => undefined);
  return { result, settled: lifetime.then(value => value.settled, () => undefined) };
}
/**
 * Gives every connection of a fixture listener on a Unix socket the explicit
 * trusted fixture peer as its remote address. A Unix peer has no IP, and the
 * operations cookie route takes the client IP it hands the provider only from
 * `socket.remoteAddress` (`authenticationProviderHeaders`, with no fixture
 * input): without this, every cookie request there is refused before its body
 * with 503 `unavailable`/`database_unavailable` (effect `null`), so no mint,
 * credential check or runner decision is ever reached. The browser adapter
 * already uses the same peer through its explicit `trustedFixturePeer`.
 * Production listeners are TCP and keep their real peer; nothing here reaches
 * production, and the route still refuses a peer that is not an IP.
 */
export function trustFixturePeer(server: Server, peer: string): void {
  if (!isIP(peer)) throw new Error("Invalid fixture peer.");
  server.prependListener("connection", (socket: Socket) => {
    Object.defineProperty(socket, "remoteAddress", { configurable: true, value: peer });
  });
}
export async function browserFixture(faults: ProofFaultInjection = {}, options = {}, maxInFlight = 8, factors?: ProviderFactorOptions, transport: typeof TRANSPORT_LIMITS = TRANSPORT_LIMITS, unreleasedSessions?: number, sessionPolicy?: typeof SESSION_POLICY) {
  const f = await strictProof(faults, options, undefined, factors, unreleasedSessions, sessionPolicy);
  const { subject } = await f.runtime.provisionLocal({ principalId: f.human.principalId, email: HUMAN_EMAIL, name: "Human", password: HUMAN_PASSWORD, actor: "test" });
  // Open is the stored boot mode of the legacy routers and `/api/auth/status`. No production selector, env switch
  // or alternate product mode exists; the isolated operations runtime below carries its own better-auth snapshot.
  await f.run(() => new AuthenticationService(f.store).setMode("open", "local-cli"));
  const authentication = await f.run(() => new AuthenticationService(f.store));
  let maintenance = false;
  const peer = `198.18.0.${peerSequence++}`;
  const { identity, browserAuthentication: adapter } = composeIsolatedBrowser({
    store: f.store, authentication, origin: ORIGIN, runtime: f.runtime, maxInFlight,
    // A Unix peer has no IP. Explicitly trusted ONLY for temporary isolated fixture transport.
    trustedFixturePeer: peer, maintenance: () => maintenance, limits: transport });
  const { operations, changes } = await isolatedOperations({ store: f.store, runtime: f.runtime, maintenance: () => maintenance, listening: () => http.server.listening });
  const service = { dashboard: () => { throw new Error("unconverted provider route reached installation authority"); } } as unknown as ControlService;
  const httpOptions = { service, identity, authentication, admission: f.store.admission, browserAuthentication: adapter,
    directoryBrowser: {} as DirectoryBrowser, events: new EventStream(f.store.admission),
    mcpStatus: () => ({ phase: "disabled" as const, endpoint: null, transport: "streamable-http" as const, network: "loopback" as const, authentication: "bearer" as const, activeSessions: 0 }),
    webRoot: f.root, host: "127.0.0.1", port: 0, accessToken: "fixture",
    operations, publicOrigin: ORIGIN, operationsCookieBoundary: { origin: ORIGIN, cookieBytes: transport.cookieBytes } };
  const http = createControllerServer(httpOptions);
  // The same explicit peer for the operations cookie route on this Unix listener (see `trustFixturePeer`).
  trustFixturePeer(http.server, peer);
  const socketPath = join(f.root, "browser.sock");
  await new Promise<void>((resolve, reject) => { http.server.once("error", reject); http.server.listen(socketPath, resolve); });
  const project = await f.run(() => seedKnowledgeProject(f.store, "Browser grant"));
  // The human manages the project only through the maintainer role the role writer grants (project:manage).
  const grant = () => f.run(() => seedProjectRole(f.store, f.human.principalId, project.id, "maintainer"));
  const revokeGrant = () => f.run(() => seedProjectRole(f.store, f.human.principalId, project.id, "maintainer", false));
  const client = () => new BrowserClient(socketPath);
  return { ...f, storage: f.store.authenticationProviderStorage(), subject, httpOptions, peer, authentication, identity, adapter, operations, changes, http, project, grant, revokeGrant, client,
    setMaintenance: () => { maintenance = true; },
    close: async () => { await http.close(); await closeStrictProof(f); } };
}
export type BrowserFixture = Awaited<ReturnType<typeof browserFixture>>;
export interface HttpResult { status: number; body: Record<string, unknown>; headers: import("node:http").IncomingHttpHeaders }
const COOKIE_NAMES = ["__Secure-wtc.session_token", "__Secure-wtc.two_factor", "__Secure-wtc.passkey_challenge"];
/** A real cookie jar: what the responses set is what the next request sends. */
export class BrowserClient {
  readonly jar = new Map<string, string>();
  constructor(readonly socketPath: string) {}
  get cookie() { const value = this.jar.get(COOKIE_NAMES[0]!); return value === undefined ? "" : `${COOKIE_NAMES[0]}=${value}`; }
  set cookie(pair: string) {
    this.jar.delete(COOKIE_NAMES[0]!);
    if (pair) this.jar.set(COOKIE_NAMES[0]!, pair.slice(pair.indexOf("=") + 1));
  }
  cookieHeader() { return [...this.jar].map(([name, value]) => `${name}=${value}`).join("; "); }
  start(path: string, init: { method?: string; body?: unknown; raw?: string; headers?: OutgoingHttpHeaders; cookie?: string; omitOrigin?: boolean } = {}) {
    let resolve!: (value: HttpResult) => void, reject!: (error: unknown) => void;
    const completed = new Promise<HttpResult>((yes, no) => { resolve = yes; reject = no; });
    const cookie = init.cookie ?? this.cookieHeader();
    const headers: OutgoingHttpHeaders = { host: "controller.test", "content-type": "application/json", connection: "close", ...(!init.omitOrigin ? { origin: ORIGIN } : {}),
      ...(cookie ? { cookie } : {}), ...init.headers };
    const call = httpRequest({ socketPath: this.socketPath, path, method: init.method ?? "POST", headers }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(chunk)); response.on("error", reject);
      response.on("end", () => {
        for (const line of response.headers["set-cookie"] ?? []) {
          const pair = line.split(";")[0]!, equals = pair.indexOf("="), name = pair.slice(0, equals), value = pair.slice(equals + 1);
          if (!value || /max-age=0/i.test(line)) this.jar.delete(name); else this.jar.set(name, value);
        }
        try { resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString("utf8")), headers: response.headers }); }
        catch (error) { reject(error); }
      });
    });
    call.on("error", reject); call.flushHeaders();
    return { completed, send: (raw: string) => call.end(raw), abort: () => call.destroy(), write: (raw: string | Buffer) => call.write(raw) };
  }
  async call(path: string, init: Parameters<BrowserClient["start"]>[1] = {}) {
    const call = this.start(path, init); call.send(init.raw ?? (init.body === undefined ? "" : JSON.stringify(init.body))); return call.completed;
  }
  login(password = HUMAN_PASSWORD, email = HUMAN_EMAIL) { return this.call("/api/auth/sign-in/email", { body: { email, password } }); }
  session() { return this.call("/api/auth/get-session", { method: "GET" }); }
  async authenticated() { expect(await this.login()).toMatchObject({ status: 200, body: { authenticated: true } }); return this; }
}
/**
 * One project status write over the operations cookie route, the replacement
 * of the retired legacy status writes (legacy-knowledge-probes.ts):
 * `project.archive` at odd expected revisions and `project.restore` at even
 * ones, under `Idempotency-Key: key`. It needs the maintainer role (`grant`).
 */
export function write(f: BrowserFixture, key = "browser-write", expectedRevision = 1, projectId = f.project.id) {
  const change = projectStatusChange(projectId, expectedRevision);
  return { path: `/api/operations/${change.operation}`, body: change.input, headers: { "idempotency-key": key } };
}
/** Sends `write(...)` from this client. */
export const statusWrite = (client: BrowserClient, f: BrowserFixture, key?: string, expectedRevision?: number, projectId?: string) => {
  const request = write(f, key, expectedRevision, projectId);
  return client.call(request.path, { body: request.body, headers: request.headers });
};
/** The browser project's stored status and revision. */
export const projectState = (f: BrowserFixture) => f.run(() => {
  const project = f.store.getKnowledgeProject(f.project.id)!;
  return { status: project.status, revision: project.revision };
});
/** The operations refusal body with this category and reason (other fields unchecked). */
export const refusedWith = (category: string, reason: string) => ({ error: expect.objectContaining({ category, reason }) });
