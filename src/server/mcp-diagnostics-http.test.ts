import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SqliteStateStore } from "./sqlite-store";
import { AuthenticationService } from "./modules/authentication";
import { IdentityService } from "./modules/identity";
import { EventStream } from "./events";
import { createControllerServer } from "./http-server";
import { createMcpControllerServer } from "./mcp-http-server";
import { mcpDiagnosticsAdminHandler } from "./mcp-diagnostics-admin";
import type { ControlService } from "./control-service";
import type { DirectoryBrowser } from "./directory-browser";
import type { McpCoordinationDiagnostics, McpDiagnosticsResponse } from "@/shared/contracts/mcp-diagnostics";
import type { OperationsHttpRuntime } from "./transports/operations-http";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function fixture(mode: "token" | "legacy" | "open" = "token", publicOrigin?: string, coordination?: () => Promise<McpCoordinationDiagnostics | null>) {
  const directory = mkdtempSync(join(tmpdir(), "mcp-diagnostics-http-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const store = new SqliteStateStore(join(directory, "state.sqlite3"));
  cleanups.push(() => store.close());
  const configuration = new AuthenticationService(store);
  const installationToken = configuration.generateToken("test").token;
  if (mode === "legacy") store.saveAuthenticationPolicy({ ...store.getAuthenticationPolicy(), mode }, "test", "test");
  else configuration.setMode(mode, "test");
  const authentication = new AuthenticationService(store);
  let identityNow = Date.now();
  const identity = new IdentityService(store, () => new Date(identityNow).toISOString(), undefined, undefined, authentication);
  // No owner exists any more (D3-1a). The agent and worker are test setup written through the store,
  // each with a valid persisted credential; their issuance APIs are not under test here. Each verifier is
  // the one this mode accepts: in token mode a synthetic agent's is domain-separated (D3-1c), so a token an
  // account issued (the shared account verifier) cannot authenticate here; workers, and legacy and open mode,
  // keep the plain one. `verifier` writes another on purpose.
  const credential = (principalId: string, kind: "agent_token" | "worker_token", expiresAt: string | null = null,
    verifier: "sandbox" | "account" = mode === "token" && kind === "agent_token" ? "sandbox" : "account") => {
    const id = randomUUID(), token = `wts_${id}_${randomBytes(32).toString("hex")}`;
    store.saveCredential({ id, principalId, kind, label: "test", tokenPrefix: `wts_${id}`, verifierHash: verifierOf(token, verifier),
      status: "active", expiresAt, createdAt: new Date(identityNow).toISOString(), revokedAt: null, lastUsedAt: null }, "test");
    return { id, token };
  };
  store.savePrincipal({ id: "test-agent", kind: "agent", status: "active" }, "test");
  store.savePrincipal({ id: "test-worker", kind: "worker", status: "active" }, "test");
  const agentToken = credential("test-agent", "agent_token").token, workerToken = credential("test-worker", "worker_token").token;
  const waits = { waiters: 2, waiterTimers: 2, targets: 1, samplerTimers: 1 };
  const service = { remoteVerificationEnabled: () => false, statusWaitDiagnostics: (sessionKey?: string) => sessionKey ? { waiters: 1, waiterTimers: 1 } : waits } as unknown as ControlService;
  const mcp = createMcpControllerServer({ service, identity, authentication, accessToken: "mcp-pairing", port: 0,
    operations: coordination ? sharedBudgetRuntime(coordination) : undefined });
  cleanups.push(() => mcp.close());
  let reads = 0;
  const read = async (): Promise<McpDiagnosticsResponse> => { reads++; return { mcp: await mcp.diagnosticsSnapshot(), status: "enabled", statusWaits: waits }; };
  const web = createControllerServer({ service, identity, authentication, events: new EventStream(), directoryBrowser: {} as DirectoryBrowser,
    mcpDiagnostics: read, mcpStatus: () => ({ phase: "running", endpoint: null, transport: "streamable-http", network: "loopback", authentication: "bearer", activeSessions: 0 }),
    accessToken: "pairing", host: "127.0.0.1", port: 0, webRoot: directory, publicOrigin,
  });
  await new Promise<void>(resolve => web.server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => web.close());
  const base = `http://127.0.0.1:${(web.server.address() as AddressInfo).port}`;
  const get = (headers: Record<string, string> = {}, method = "GET") => fetch(`${base}/api/mcp/diagnostics`, { headers, method });
  const connect = async () => {
    await new Promise<void>(resolve => mcp.server.listen(0, "127.0.0.1", resolve));
    const client = new Client({ name: "private-test-client", version: "1" });
    cleanups.push(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(mcp.server.address() as AddressInfo).port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${installationToken}` } },
    }));
  };
  const agentCredential = (expiresAt: string | null = null, verifier?: "sandbox" | "account") => credential("test-agent", "agent_token", expiresAt, verifier);
  return { get, read, readCount: () => reads, advanceTime: (ms: number) => { identityNow += ms; }, now: () => identityNow, connect, authentication, identity, store, agentCredential, agentToken, workerToken, installationToken, base };
}

/**
 * A stored verifier, computed here independently of the identity service: the
 * shared account verifier is SHA-256 of the whole token; a token-mode
 * (sandbox) agent's is SHA-256 of `wtc-sandbox-agent-v1`, one NUL byte, then
 * the token.
 */
function verifierOf(token: string, verifier: "sandbox" | "account"): string {
  return createHash("sha256").update(verifier === "sandbox" ? `wtc-sandbox-agent-v1\u0000${token}` : token, "utf8").digest("hex");
}

/**
 * A supported operations runtime that offers only the shared budget read
 * (D1c-3); every other member is inert. No case here sends to
 * `/mcp/operations`, and without `legacyCoordination` the legacy governor
 * alone admits `/mcp`. The real runtime's read is covered by the bootstrap,
 * shared-budget and built-controller tests.
 */
function sharedBudgetRuntime(read: () => Promise<McpCoordinationDiagnostics | null>): OperationsHttpRuntime {
  return {
    supported: true, mint: vi.fn(), eligible: () => true, requestBudget: {}, resolveSession: vi.fn(), providerSessionEligibility: () => "eligible",
    runtime: { now: () => Date.now() }, registry: { get: () => undefined, idsOn: () => [] }, runner: {}, coordinationDiagnostics: read,
  } as unknown as OperationsHttpRuntime;
}

/** One shared budget reading, counts and configured limits only. */
const SHARED: McpCoordinationDiagnostics = {
  observedAt: "2026-12-20T12:00:00.000Z", slots: 3, limit: 64, ownerLimit: 32, largestOwnerSlots: 3,
  legacy: 1, pending: 0, live: 2, unused: 1, draining: 0, oldestUnusedSeconds: 5, firstUseSeconds: 120,
  limiter: { trackedOwners: 0, maxOwners: 256, ownerBurst: 8, ownerRefillMs: 10_000, globalBurst: 16, globalRefillMs: 5_000 },
  attempts: { admitted: 3, rateRefused: 1, ownerRefused: 0, globalRefused: 0 },
};

/** A well-formed bearer in the shape of a retired owner session; owner sessions no longer authenticate (D3-1a). */
const RETIRED_OWNER_SESSION = `wts_00000000-0000-4000-8000-000000000001_${"a".repeat(64)}`;

describe("MCP diagnostics HTTP read", () => {
  it("returns the same bounded read as the operator CLI for installation authority", async () => {
    const f = await fixture();
    await f.connect();
    await expect.poll(async () => {
      const snapshot = (await f.read()).mcp!;
      return { logicalSessions: snapshot.logicalSessions, sseResponses: snapshot.sseResponses };
    }).toEqual({ logicalSessions: 1, sseResponses: 1 });
    const cli = await mcpDiagnosticsAdminHandler(f.read)({ command: "mcp-diagnostics" }) as McpDiagnosticsResponse;
    for (const headers of <Record<string, string>[]>[{ Authorization: `Bearer ${f.installationToken}` }, { "X-Worktree-Control-Token": f.installationToken }]) {
      const response = await f.get(headers);
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      const body = await response.json();
      // The observation time advances; every other snapshot field is the same bounded collector read.
      expect(body).toEqual({ ...cli, mcp: { ...cli.mcp, observedAt: body.mcp.observedAt, processSampleAgeMs: body.mcp.processSampleAgeMs } });
      expect(body.mcp.sessions).toHaveLength(1);
      expect(body.mcp.sessions.length).toBeLessThanOrEqual(32);
      expect(body.mcp.sessions[0]).toMatchObject({ label: 1, agentState: "unknown", lastQualifyingActivityAt: null, renewalPolicyState: "none" });
      // No operations runtime offers the shared budget read: the field is absent, not null.
      expect(body.mcp).not.toHaveProperty("coordination");
      expect(JSON.stringify(body)).not.toMatch(/wts_|wsi_|"verifier(?:Hash)?"|"leaseToken"|"sessionId"|private-test-client/);
    }
  });
  it.each(["token", "legacy"] as const)("rejects valid agents and workers with 403 in %s mode", async mode => {
    const f = await fixture(mode);
    for (const token of [f.agentToken, f.workerToken]) expect((await f.get({ Authorization: `Bearer ${token}` })).status).toBe(403);
    expect(f.readCount()).toBe(0);
  });
  it.each([["token", "account"], ["legacy", "sandbox"]] as const)("refuses in %s mode, with 401, an agent token stored with the %s verifier", async (mode, verifier) => {
    const f = await fixture(mode);
    const other = f.agentCredential(null, verifier);
    expect((await f.get({ Authorization: `Bearer ${other.token}` })).status).toBe(401);
    expect(() => f.identity.authenticateBearer(other.token)).toThrow();
    // The same agent's credential with this mode's verifier still authenticates, and is refused the read.
    expect(f.identity.authenticateBearer(f.agentToken)).toMatchObject({ principalId: "test-agent", principalKind: "agent" });
    expect((await f.get({ Authorization: `Bearer ${f.agentToken}` })).status).toBe(403);
    expect(f.readCount()).toBe(0);
  });
  it("rejects missing, invalid, expired, revoked and rotated credentials with 401", async () => {
    const f = await fixture();
    for (const headers of <Record<string, string>[]>[{}, { Authorization: "Bearer invalid" }, { "X-Worktree-Control-Token": "pairing" }, { Authorization: `Bearer ${RETIRED_OWNER_SESSION}` }]) {
      expect((await f.get(headers)).status).toBe(401);
    }
    const expiring = f.agentCredential(new Date(f.now() + 300_000).toISOString());
    f.advanceTime(300_000);
    expect((await f.get({ Authorization: `Bearer ${expiring.token}` })).status).toBe(401);
    const revoked = f.agentCredential();
    expect(f.store.revokeCredential(revoked.id, new Date(f.now()).toISOString(), "test")).toBe(true);
    expect((await f.get({ Authorization: `Bearer ${revoked.token}` })).status).toBe(401);
    f.authentication.rotateToken("test");
    expect((await f.get({ Authorization: `Bearer ${f.installationToken}` })).status).toBe(401);
    expect(f.readCount()).toBe(0);
  });
  it("preserves legacy dashboard pairing and refuses a retired owner session", async () => {
    const f = await fixture("legacy");
    expect((await f.get({ "X-Worktree-Control-Token": "pairing" })).status).toBe(200);
    expect((await f.get({ "X-Worktree-Switcher-Token": "pairing" })).status).toBe(200);
    expect((await f.get({ Authorization: `Bearer ${RETIRED_OWNER_SESSION}` })).status).toBe(401);
    expect((await f.get({ Authorization: `Bearer ${f.installationToken}` })).status).toBe(401);
  });
  it("preserves open mode anonymous installation authority, ignoring every bearer", async () => {
    const f = await fixture("open");
    for (const headers of <Record<string, string>[]>[{}, { Authorization: "Bearer invalid" }, { Authorization: `Bearer ${RETIRED_OWNER_SESSION}` }, { Authorization: `Bearer ${f.agentToken}` }, { Authorization: `Bearer ${f.workerToken}` }]) {
      expect((await f.get(headers)).status).toBe(200);
    }
  });
  it("checks same origin and GET-only method without reading request bodies", async () => {
    const f = await fixture("token", "https://controller.example.test");
    const headers = { Authorization: `Bearer ${f.installationToken}` };
    expect((await f.get({ ...headers, Origin: "https://foreign.example.test" })).status).toBe(403);
    expect(f.readCount()).toBe(0);
    expect((await f.get({ ...headers, Origin: "https://controller.example.test" })).status).toBe(200);
    const response = await fetch(`${f.base}/api/mcp/diagnostics`, { method: "POST", headers, body: "{invalid-json" });
    expect(response.status).toBe(405);
    expect(response.headers.get("Allow")).toBe("GET");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect((await f.get(headers, "HEAD")).status).toBe(405);
    expect(f.readCount()).toBe(1);
  });
});

describe("shared MCP capacity on the HTTP read (D1c-3)", () => {
  it("adds the configured runtime's shared budget to the same bounded read the CLI returns, reading it once per admitted read", async () => {
    const shared = vi.fn(async (): Promise<McpCoordinationDiagnostics | null> => SHARED);
    const f = await fixture("token", undefined, shared);
    const cli = await mcpDiagnosticsAdminHandler(f.read)({ command: "mcp-diagnostics" }) as McpDiagnosticsResponse;
    expect(cli.mcp!.coordination).toEqual(SHARED);
    const response = await f.get({ Authorization: `Bearer ${f.installationToken}` });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.json() as McpDiagnosticsResponse;
    // Before the legacy runtime loads: its lazy gauges beside the shared budget, exactly as the CLI read them.
    expect(body.mcp).toMatchObject({ logicalSessions: 0, sessions: [], coordination: SHARED });
    expect(body).toEqual({ ...cli, mcp: { ...cli.mcp, observedAt: body.mcp!.observedAt, processSampleAgeMs: body.mcp!.processSampleAgeMs } });
    expect(JSON.stringify(body)).not.toMatch(/wts_|wsi_|wcs_|"verifier(?:Hash)?"|"leaseToken"|"sessionId"/);
    expect(f.readCount()).toBe(2);
    expect(shared).toHaveBeenCalledTimes(2);
  });

  it("never reads the shared budget for a refused caller, origin or method", async () => {
    const shared = vi.fn(async (): Promise<McpCoordinationDiagnostics | null> => SHARED);
    const f = await fixture("token", undefined, shared);
    const owner = { Authorization: `Bearer ${f.installationToken}` };
    const refused: Array<[Record<string, string>, number]> = [
      [{}, 401], [{ Authorization: "Bearer invalid" }, 401], [{ Authorization: `Bearer ${RETIRED_OWNER_SESSION}` }, 401],
      [{ Authorization: `Bearer ${f.agentToken}` }, 403], [{ Authorization: `Bearer ${f.workerToken}` }, 403],
      [{ ...owner, Origin: "http://foreign.example.test" }, 403],
    ];
    for (const [headers, status] of refused) expect((await f.get(headers)).status).toBe(status);
    expect((await f.get(owner, "POST")).status).toBe(405);
    f.authentication.rotateToken("test");
    expect((await f.get(owner)).status).toBe(401);
    expect(f.readCount()).toBe(0);
    expect(shared).not.toHaveBeenCalled();
  });

  it("rechecks the caller after the read: an installation token rotated meanwhile receives 401 without the answer", async () => {
    let rotate = () => {};
    const shared = vi.fn(async (): Promise<McpCoordinationDiagnostics | null> => { rotate(); return SHARED; });
    const f = await fixture("token", undefined, shared);
    const owner = { Authorization: `Bearer ${f.installationToken}` };
    // Control: the same caller, unchanged, receives the read.
    expect((await f.get(owner)).status).toBe(200);
    rotate = () => { rotate = () => {}; f.authentication.rotateToken("test"); };
    const response = await f.get(owner);
    expect(response.status).toBe(401);
    const text = await response.text();
    expect(text).not.toMatch(/coordination|logicalSessions|"slots"/);
    expect(f.readCount()).toBe(2);
    expect(shared).toHaveBeenCalledTimes(2);
  });

  it("keeps a still valid legacy pairing caller after the recheck", async () => {
    const shared = vi.fn(async (): Promise<McpCoordinationDiagnostics | null> => SHARED);
    const f = await fixture("legacy", undefined, shared);
    const response = await f.get({ "X-Worktree-Control-Token": "pairing" });
    expect(response.status).toBe(200);
    expect((await response.json() as McpDiagnosticsResponse).mcp!.coordination).toEqual(SHARED);
  });

  it("answers an unavailable or failed shared budget read as null beside the legacy observations", async () => {
    const shared = vi.fn(async (): Promise<McpCoordinationDiagnostics | null> => SHARED);
    const f = await fixture("token", undefined, shared);
    const owner = { Authorization: `Bearer ${f.installationToken}` };
    for (const answer of [() => Promise.resolve(null), () => Promise.reject(new Error("owned read failure"))]) {
      shared.mockImplementationOnce(answer);
      const response = await f.get(owner);
      expect(response.status).toBe(200);
      expect((await response.json() as McpDiagnosticsResponse).mcp).toMatchObject({ logicalSessions: 0, admission: { admittedSessions: 0 }, coordination: null });
    }
    // The next read is answered again: a failure is not remembered.
    expect((await (await f.get(owner)).json() as McpDiagnosticsResponse).mcp!.coordination).toEqual(SHARED);
    expect(shared).toHaveBeenCalledTimes(3);
  });

  it("serializes a malformed shared budget reading as null without any of its fields, and answers the next reading again", async () => {
    const shared = vi.fn(async (): Promise<McpCoordinationDiagnostics | null> => SHARED);
    const f = await fixture("token", undefined, shared);
    const owner = { Authorization: `Bearer ${f.installationToken}` };
    let getterReads = 0;
    const throwing = Object.defineProperty({ ...SHARED }, "observedAt", { enumerable: true, get: () => { getterReads += 1; throw new Error("getter-sentinel"); } });
    const malformed: unknown[] = [
      { ...SHARED, credentialId: "credential-sentinel" },
      { ...SHARED, toJSON: () => ({ sentinel: "tojson-sentinel" }) },
      { ...SHARED, slots: SHARED.slots + 1 },
      { ...SHARED, unused: SHARED.live + 1 },
      { ...SHARED, observedAt: "sentinel" },
      { ...SHARED, attempts: { ...SHARED.attempts, admitted: "sentinel" } },
      { ...SHARED, limiter: { ...SHARED.limiter, trackedOwners: SHARED.limiter.maxOwners + 1 } },
      { ...SHARED, limiter: { ...SHARED.limiter, sentinel: 1 } },
      throwing,
    ];
    for (const value of malformed) {
      shared.mockResolvedValueOnce(value as never);
      const response = await f.get(owner);
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).not.toMatch(/sentinel/);
      expect((JSON.parse(text) as McpDiagnosticsResponse).mcp).toMatchObject({ logicalSessions: 0, admission: { admittedSessions: 0 }, coordination: null });
    }
    expect(getterReads).toBe(0);
    expect((await (await f.get(owner)).json() as McpDiagnosticsResponse).mcp!.coordination).toEqual(SHARED);
    expect(shared).toHaveBeenCalledTimes(malformed.length + 1);
  });
});
