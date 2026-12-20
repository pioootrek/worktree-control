// test-tier: heavy (network listeners)
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as serverTransport from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Reservation } from "@/shared/contracts";
import type { McpCoordinationDiagnostics } from "@/shared/contracts/mcp-diagnostics";
import { AuthenticationRequestBudget } from "../../bootstrap/authentication-request-budget";
import { activateCoordinationSessions } from "../../bootstrap/coordination-activation";
import { CoordinationBudget, type CoordinationBudgetPort } from "../../bootstrap/coordination-budget";
import { buildOperationsRuntime } from "../../bootstrap/operations-runtime";
import { SqliteStateStore } from "../../infrastructure/sqlite";
import type { ControlService } from "../../control-service";
import { createMcpControllerServer, type McpControllerServer } from "../../mcp-http-server";
import type { CredentialAuthenticatedPrincipal } from "../../modules/identity";
import { McpInitializeLimiter, type McpSessionLimits } from "../../modules/mcp-sessions";
import { ManualMcpClock } from "../../modules/mcp-sessions/manual-clock";
import { resolveAppPaths } from "../../paths";
import type { OperationsHttpRuntime, OperationsLegacyCoordination } from "../operations-http";

// Wrap the native ESM exports so a test can observe or fail SDK construction.
vi.mock("@modelcontextprotocol/sdk/server/streamableHttp.js", async importOriginal => ({
  ...await importOriginal<typeof import("@modelcontextprotocol/sdk/server/streamableHttp.js")>(),
}));

// Owned fixtures only: an in-process loopback listener on an ephemeral port,
// SDK clients created by this file, a mocked application service and a test
// double of the shared coordination budget's legacy hold, or the real budget
// over an empty in-memory inventory with a controllable revocation answer.
// The budget's inventory and real credential reads are covered by bootstrap
// tests. The coordination diagnostics read is also observed through one real
// operations runtime on a strict SQLite store in a temporary directory this
// file creates and removes; no controller, data directory, session or claim
// outside this process is touched.

const poll = <T>(read: () => T | Promise<T>) => expect.poll(read, { timeout: 10_000, interval: 20 });
const token = "shared-budget-fixture-secret";
const agentToken = "wsa_shared-budget-fixture-agent-secret";
const projectId = "09ca1e75-1f7a-4bb5-a607-a0af3a785260";
const reservationId = "a3a76c68-c531-4dc8-838a-88416746a581";
const reservation = { id: reservationId, projectId, worktreePath: "/code/web" } as Reservation;
const claimArguments = { projectId, worktreePath: "/code/web", reason: "owned budget fixture", idempotencyKey: "claim-1", responseMode: "compact" };
const OriginalTransport = serverTransport.StreamableHTTPServerTransport;

const controllers: McpControllerServer[] = [];
const clients: Client[] = [];
const stores: SqliteStateStore[] = [];
const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.allSettled(clients.splice(0).map(client => client.close()));
  await Promise.allSettled(controllers.splice(0).map(controller => controller.close()));
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type FixtureService = Record<string, unknown>;

function fixtureService(overrides: FixtureService = {}): FixtureService {
  return {
    remoteVerificationEnabled: vi.fn(() => false),
    claimProject: vi.fn(async () => ({ reservation, leaseToken: "owned-budget-lease-secret", snapshot: null, operationError: null, operationErrorCode: null })),
    compactProjectStatus: vi.fn(() => ({ status: { projectId } })),
    renewAgentClaim: vi.fn(() => reservation),
    releaseAgentClaim: vi.fn(async () => undefined),
    serverCapacity: vi.fn(() => ({ enabled: false, limit: 0, used: 0, available: 0, holders: [] })),
    executeKnowledge: vi.fn(() => ({ projects: [] })),
    ...overrides,
  };
}

interface Lease { accountId: string | null; credentialId: string; principalId: string | null | undefined; onRevoked: () => void; released: number }

/** A test double of the budget's `legacy` hold: records each admission and its release count. */
function budgetDouble() {
  const leases: Lease[] = [];
  let refusal: { scope: "global" | "credential" | "rate"; retryAfterSeconds: number } | null = null;
  let during: ((lease: Lease) => void) | null = null;
  const legacyCoordination = vi.fn((accountId: string | null, credentialId: string, onRevoked: () => void, principalId?: string | null) => {
    if (refusal) return { allowed: false as const, ...refusal };
    const lease: Lease = { accountId, credentialId, principalId, onRevoked, released: 0 };
    leases.push(lease);
    during?.(lease);
    return { allowed: true as const, release: () => { lease.released += 1; } };
  });
  return {
    legacyCoordination, leases,
    refuse(next: typeof refusal) { refusal = next; },
    /** Runs inside the budget's own call, as a signal that arrives in the same admission would. */
    onAdmit(next: typeof during) { during = next; },
    held: () => leases.filter(lease => lease.released === 0).length,
  };
}

/**
 * The real shared budget behind the transport: no durable rows, a limiter that
 * never refuses, and a revocation answer for the named credential IDs that
 * records every question as [machine principal, credential].
 */
function realBudget() {
  const asked: Array<[string, string]> = [];
  const revoked = new Set<string>();
  const sessions = {
    inventory: () => [],
    invalidate: () => { throw new Error("no durable rows in this fixture"); },
  } as unknown as CoordinationBudgetPort;
  const limiter = new McpInitializeLimiter({ owner: { burst: 100_000, refillMs: 1 }, global: { burst: 100_000, refillMs: 1 }, maxOwners: 256 });
  const budget = new CoordinationBudget(sessions, () => Date.now(), () => false, (principalId, credentialId) => {
    asked.push([principalId, credentialId]);
    return revoked.has(credentialId);
  }, limiter);
  const leases: Array<{ accountId: string | null; credentialId: string; principalId: string | null | undefined; released: number }> = [];
  const legacyCoordination: OperationsLegacyCoordination = (accountId, credentialId, onRevoked, principalId) => {
    const decision = budget.legacy(accountId, credentialId, onRevoked, principalId);
    if (!decision.allowed) return decision;
    const lease = { accountId, credentialId, principalId, released: 0 };
    leases.push(lease);
    return { allowed: true, release: () => { lease.released += 1; decision.release(); } };
  };
  return { asked, revoked, leases, legacyCoordination };
}

function operationsRuntime(legacyCoordination?: OperationsLegacyCoordination): OperationsHttpRuntime {
  return {
    supported: true, mint: vi.fn(), eligible: () => true, legacyCoordination,
    requestBudget: {}, resolveSession: vi.fn(), providerSessionEligibility: () => "eligible",
    runtime: { now: () => Date.now() }, registry: { get: () => undefined, idsOn: () => [] }, runner: {},
  } as unknown as OperationsHttpRuntime;
}

/** An admission that counts its runs and exposes the current one, so tests can tie calls to one admission. */
function recordingAdmission() {
  let next = 0;
  let current: number | null = null;
  const runs = { count: 0 };
  const enter = async <T>(operation: () => T | Promise<T>): Promise<T> => {
    const id = ++next;
    runs.count += 1;
    const previous = current;
    current = id;
    try {
      const value = operation();
      // A synchronous operation's admission ends here; async work continues outside it.
      current = previous;
      return await value;
    } finally {
      current = previous;
    }
  };
  return {
    runs,
    current: () => current,
    admission: {
      run: enter, detached: enter, idle: <T>(operation: () => Promise<T>) => operation(),
      tryRun: <T>(operation: () => T) => ({ ran: true as const, value: operation() }),
      outside: <T>(operation: () => T) => operation(),
    },
  };
}

type ListenOptions = Partial<Parameters<typeof createMcpControllerServer>[0]> & { limits?: Partial<McpSessionLimits> };

async function listen(service: FixtureService, options: ListenOptions = {}) {
  const clock = new ManualMcpClock();
  const { limits, ...rest } = options;
  const controller = createMcpControllerServer({
    service: service as unknown as ControlService, port: 0, accessToken: token, sessionLimits: limits, sessionClock: clock, ...rest,
  });
  controllers.push(controller);
  await new Promise<void>(resolve => controller.server.listen(0, "127.0.0.1", resolve));
  const endpoint = new URL(`http://127.0.0.1:${(controller.server.address() as AddressInfo).port}/mcp`);
  const snapshot = async () => await controller.diagnosticsSnapshot() as unknown as {
    logicalSessions: number; drainingSessions: number; openResponses: number; sseResponses: number; operations: number; renewalTimers: number;
    admission: { admittedSessions: number }; closeReasons: Record<string, number>;
  };
  return { controller, endpoint, clock, snapshot };
}

async function connect(endpoint: URL, bearer = token) {
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { Authorization: `Bearer ${bearer}` } },
    reconnectionOptions: { maxReconnectionDelay: 1000, initialReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1, maxRetries: 0 },
  });
  const client = new Client({ name: "owned-budget-fixture", version: "1" });
  clients.push(client);
  await client.connect(transport);
  return { client, transport };
}

function initialize(endpoint: URL, bearer = token) {
  return fetch(endpoint, {
    method: "POST",
    headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "owned-raw-fixture", version: "1" } } }),
  });
}

function listTools(endpoint: URL, sessionId: string) {
  return fetch(endpoint, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream", "Mcp-Session-Id": sessionId, "Mcp-Protocol-Version": "2025-03-26" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
  });
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

const agent = (overrides: Partial<CredentialAuthenticatedPrincipal> = {}): CredentialAuthenticatedPrincipal => ({
  principalId: "agent-principal-1", principalKind: "agent", credentialId: "agent-credential-1", authenticationMethod: "agent_token", ...overrides,
});
const betterAuth = { mode: () => "better-auth" as const, authenticateInstallation: () => null, anonymousInstallation: () => null };

/** Counts SDK transport constructions without changing them. */
function countTransports() {
  const constructed = { count: 0 };
  // The spy constructs against its own prototype; returning a real instance keeps the SDK's behaviour.
  vi.spyOn(serverTransport, "StreamableHTTPServerTransport").mockImplementation(class {
    constructor(...args: ConstructorParameters<typeof OriginalTransport>) {
      constructed.count += 1;
      return new OriginalTransport(...args);
    }
  } as unknown as typeof serverTransport.StreamableHTTPServerTransport);
  return constructed;
}

/** Records the server side of every request on this listener, so a test can end one as a departing client would. */
function serverResponses(controller: McpControllerServer) {
  const responses: ServerResponse[] = [];
  controller.server.prependListener("request", (_request, response: ServerResponse) => { responses.push(response); });
  return responses;
}

/** Destroys a server response and waits for its close event, as when the client's socket goes away. */
async function destroyResponse(response: ServerResponse) {
  const closed = once(response, "close");
  response.destroy();
  await closed;
}

/** An admission that can hold one upcoming `run` before its operation starts, as a contended database would. */
function gatedAdmission() {
  let runs = 0;
  type Gate = { promise: Promise<void>; resolve: () => void };
  let held: { at: number; entered: Gate; gate: Gate } | null = null;
  const run = async <T>(operation: () => T | Promise<T>): Promise<T> => {
    runs += 1;
    const entry = held;
    if (entry && entry.at === runs) {
      entry.entered.resolve();
      await entry.gate.promise;
    }
    return await operation();
  };
  return {
    /** Holds the `offset`-th run from now; the listener's authentication is the first run of each request. */
    hold(offset: number) {
      const entry = { at: runs + offset, entered: deferred(), gate: deferred() };
      held = entry;
      return { entered: entry.entered.promise, release: entry.gate.resolve };
    },
    admission: {
      run, detached: async <T>(operation: () => T | Promise<T>) => await operation(), idle: <T>(operation: () => Promise<T>) => operation(),
      tryRun: <T>(operation: () => T) => ({ ran: true as const, value: operation() }),
      outside: <T>(operation: () => T) => operation(),
    },
  };
}

/** Holds the next real SDK connection before it starts, or after it attached the transport and returned. */
function holdConnect(stage: "before" | "after") {
  const entered = deferred();
  const gate = deferred();
  const original = McpServer.prototype.connect;
  vi.spyOn(McpServer.prototype, "connect").mockImplementationOnce(async function (this: McpServer, ...args) {
    if (stage === "after") await original.apply(this, args);
    entered.resolve();
    await gate.promise;
    if (stage === "before") await original.apply(this, args);
  });
  return { entered: entered.promise, release: gate.resolve };
}

describe("shared budget wiring", () => {
  it("leaves a standalone legacy controller without a shared budget unchanged", async () => {
    const budget = budgetDouble();
    const unsupported = { supported: false, mint: vi.fn(), legacyCoordination: budget.legacyCoordination } as unknown as OperationsHttpRuntime;
    for (const operations of [undefined, unsupported, operationsRuntime(undefined)]) {
      const { endpoint, snapshot } = await listen(fixtureService(), { operations });
      const { client, transport } = await connect(endpoint);
      expect((await client.callTool({ name: "get_server_capacity", arguments: {} })).isError).toBeFalsy();
      await transport.terminateSession();
      await poll(async () => (await snapshot()).admission.admittedSessions).toBe(0);
    }
    expect(budget.legacyCoordination).not.toHaveBeenCalled();
  });

  it("admits through the shared budget by stable account in better-auth and as the installation in every other mode, with raw credential IDs and the verified machine principal", async () => {
    const budget = budgetDouble();
    const operations = operationsRuntime(budget.legacyCoordination);

    const legacy = await listen(fixtureService(), { operations });
    await connect(legacy.endpoint);
    // A scoped credential in legacy mode: the installation's allowance, its own principal.
    const scopedLegacy = await listen(fixtureService(), {
      operations, identity: { authenticateBearer: () => agent({ principalId: "legacy-scoped-principal", credentialId: "legacy-scoped-credential" }), describeIdentity: vi.fn() } as never,
    });
    await connect(scopedLegacy.endpoint, agentToken);

    const installation = agent({ principalId: "installation", principalKind: "installation", credentialId: "installation-credential", authenticationMethod: "installation_token" });
    const tokenMode = await listen(fixtureService(), {
      operations,
      authentication: { mode: () => "token", authenticateInstallation: (bearer: string) => bearer === "wsi_owned-installation" ? installation : null, anonymousInstallation: () => null },
      identity: { authenticateBearer: () => agent({ principalId: "scoped-principal" }), describeIdentity: vi.fn() } as never,
    });
    await connect(tokenMode.endpoint, "wsi_owned-installation");
    await connect(tokenMode.endpoint, agentToken); // a scoped token in token mode is still the installation

    const accounts = await listen(fixtureService(), {
      operations, authentication: betterAuth,
      identity: { authenticateBearer: () => agent(), describeIdentity: vi.fn() } as never,
    });
    await connect(accounts.endpoint, agentToken);

    const anonymous = agent({ principalId: "installation", principalKind: "installation", credentialId: "open-credential", authenticationMethod: "none" });
    const openMode = await listen(fixtureService(), {
      operations, authentication: { mode: () => "open", authenticateInstallation: () => null, anonymousInstallation: () => anonymous },
      identity: { authenticateBearer: () => agent({ principalId: "never-used" }), describeIdentity: vi.fn() } as never,
    });
    await connect(openMode.endpoint, agentToken);

    expect(budget.leases.map(({ accountId, credentialId, principalId }) => ({ accountId, credentialId, principalId }))).toEqual([
      { accountId: null, credentialId: "legacy-installation-secret", principalId: null },
      { accountId: null, credentialId: "legacy-scoped-credential", principalId: "legacy-scoped-principal" },
      { accountId: null, credentialId: "installation-credential", principalId: null },
      { accountId: null, credentialId: "agent-credential-1", principalId: "scoped-principal" },
      { accountId: "agent-principal-1", credentialId: "agent-credential-1", principalId: "agent-principal-1" },
      { accountId: null, credentialId: "open-credential", principalId: null },
    ]);
    for (const call of budget.legacyCoordination.mock.calls) {
      for (const value of [call[0], call[1], call[3]]) expect([token, agentToken, "wsi_owned-installation"]).not.toContain(value);
      // Never the runtime's composite `<kind>:<credential>` session key.
      expect(String(call[1])).not.toMatch(/^(installation|principal):/);
    }
  });

  it("verifies authentication again inside the one admission that takes the shared lease and constructs the session", async () => {
    const budget = budgetDouble();
    const recorder = recordingAdmission();
    const events: Array<[string, number | null]> = [];
    let revoked = false;
    const identity = {
      authenticateBearer: () => {
        events.push(["authenticate", recorder.current()]);
        if (revoked) throw new Error("owned revoked credential");
        return agent();
      },
      describeIdentity: vi.fn(),
    };
    budget.legacyCoordination.mockImplementation(((original) => (...args: Parameters<typeof original>) => {
      events.push(["budget", recorder.current()]);
      return original(...args);
    })(budget.legacyCoordination.getMockImplementation()!));
    const constructed = countTransports();
    const { endpoint, snapshot } = await listen(fixtureService({ admission: recorder.admission }), {
      operations: operationsRuntime(budget.legacyCoordination), authentication: betterAuth, identity: identity as never,
    });
    const response = await initialize(endpoint, agentToken);
    expect(response.status).toBe(200);
    await response.text();
    const budgetAt = events.findIndex(([name]) => name === "budget");
    expect(budgetAt).toBeGreaterThan(0);
    // The verification right before the budget ran in the same admission run.
    expect(events[budgetAt - 1]).toEqual(["authenticate", events[budgetAt][1]]);
    expect(events[budgetAt][1]).not.toBeNull();
    expect(constructed.count).toBe(1);

    // Revoked after the listener's first verification: refused in the admission, before any allocation.
    const verifications = events.length;
    identity.authenticateBearer = () => {
      events.push(["authenticate", recorder.current()]);
      if (events.length - verifications >= 2) revoked = true;
      if (revoked) throw new Error("owned revoked credential");
      return agent();
    };
    const refused = await initialize(endpoint, agentToken);
    expect(refused.status).toBe(401);
    // The recheck's refusal keeps the listener's error headers.
    expect(refused.headers.get("cache-control")).toBe("no-store");
    expect(refused.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await refused.text()).not.toContain(agentToken);
    expect(budget.legacyCoordination).toHaveBeenCalledOnce();
    expect(constructed.count).toBe(1);
    expect((await snapshot()).admission.admittedSessions).toBe(1);
  });
});

describe("shared budget refusals", () => {
  it.each([
    ["rate", 7.2, 8, "rate-limited"],
    ["credential", 10 ** 9, 3600, "admission-refused"],
    ["global", 0, 1, "admission-refused"],
  ] as const)("refuses %s before SDK allocation and the legacy governor with bounded Retry-After", async (scope, given, expected, reason) => {
    const budget = budgetDouble();
    const { endpoint, snapshot } = await listen(fixtureService(), { operations: operationsRuntime(budget.legacyCoordination) });
    const established = await connect(endpoint);
    budget.refuse({ scope, retryAfterSeconds: given });
    const constructed = countTransports();
    const response = await initialize(endpoint);
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe(String(expected));
    expect(response.headers.get("mcp-session-id")).toBeNull();
    const text = await response.text();
    expect(text).not.toContain(token);
    expect(JSON.parse(text)).toMatchObject({ id: 1, error: { code: -32000, data: { reason, scope, retryAfterSeconds: expected } } });
    expect(constructed.count).toBe(0);
    expect(await snapshot()).toMatchObject({ logicalSessions: 1, admission: { admittedSessions: 1 }, closeReasons: { "admission-refused": 1 } });
    // Established sessions keep working.
    expect((await established.client.callTool({ name: "get_server_capacity", arguments: {} })).isError).toBeFalsy();
  });

  it("fails a malformed shared decision closed without allocation", async () => {
    const budget = budgetDouble();
    budget.legacyCoordination.mockImplementation((() => ({ allowed: "yes" })) as never);
    const constructed = countTransports();
    const { endpoint, snapshot } = await listen(fixtureService(), { operations: operationsRuntime(budget.legacyCoordination) });
    const response = await initialize(endpoint);
    expect(response.status).toBe(500);
    await response.text();
    expect(constructed.count).toBe(0);
    expect((await snapshot()).admission.admittedSessions).toBe(0);
  });

  it("returns the shared lease when the legacy governor's own limit refuses", async () => {
    const budget = budgetDouble();
    const { endpoint, snapshot } = await listen(fixtureService(), {
      operations: operationsRuntime(budget.legacyCoordination), limits: { maxSessions: 2, maxSessionsPerCredential: 1 },
    });
    await connect(endpoint);
    const refused = await initialize(endpoint);
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({ error: { data: { reason: "admission-refused", scope: "credential", limit: 1 } } });
    expect(budget.leases.map(lease => lease.released)).toEqual([0, 1]);
    expect((await snapshot()).admission.admittedSessions).toBe(1);
  });
});

describe("shared lease lifetime", () => {
  it("keeps the lease through a held call after DELETE and releases it exactly once on settlement", async () => {
    const hold = deferred();
    const service = fixtureService({ serverCapacity: vi.fn(async () => { await hold.promise; return { enabled: false, limit: 0, used: 0, available: 0, holders: [] }; }) });
    const budget = budgetDouble();
    const { controller, endpoint, snapshot } = await listen(service, { operations: operationsRuntime(budget.legacyCoordination) });
    const { client, transport } = await connect(endpoint);
    const call = client.callTool({ name: "get_server_capacity", arguments: {} }).catch(error => error);
    await poll(async () => (await snapshot()).operations).toBe(1);
    await transport.terminateSession();
    await poll(async () => (await snapshot()).closeReasons["client-delete"]).toBe(1);
    expect(budget.leases[0].released).toBe(0);
    expect((await snapshot()).admission.admittedSessions).toBe(1);
    hold.resolve();
    await call;
    await poll(() => budget.leases[0].released).toBe(1);
    expect((await snapshot()).admission.admittedSessions).toBe(0);
    await controller.closeSessions();
    await controller.close();
    expect(budget.leases[0].released).toBe(1);
  });

  it.each(["transport construction", "tool registration", "connection"] as const)("releases the lease once after a failed %s", async (stage) => {
    const budget = budgetDouble();
    const { endpoint, clock, snapshot } = await listen(fixtureService(), { operations: operationsRuntime(budget.legacyCoordination) });
    const failure = () => { throw new Error("owned initialization failure"); };
    if (stage === "transport construction") {
      vi.spyOn(serverTransport, "StreamableHTTPServerTransport").mockImplementation(class { constructor() { failure(); } } as never);
    } else if (stage === "tool registration") {
      vi.spyOn(McpServer.prototype, "registerTool").mockImplementation(failure);
    } else {
      vi.spyOn(McpServer.prototype, "connect").mockRejectedValue(new Error("owned connection failure"));
    }
    const response = await initialize(endpoint);
    expect(response.status).toBe(500);
    await response.text();
    // The admitted initialize holds its lease until its error response settles.
    await poll(() => budget.leases.map(lease => lease.released)).toEqual([1]);
    expect(await snapshot()).toMatchObject({ logicalSessions: 0, admission: { admittedSessions: 0 }, closeReasons: { "initialization-failed": 1 } });
    expect(clock.pendingTimers).toBe(0);
  });

  it("releases the lease of an initialize the SDK rejects", async () => {
    const budget = budgetDouble();
    const { endpoint, snapshot } = await listen(fixtureService(), { operations: operationsRuntime(budget.legacyCoordination) });
    const rejected = await fetch(endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "owned-rejected", version: "1" } } }),
    });
    expect(rejected.status).toBe(406);
    await rejected.text();
    await poll(() => budget.leases[0]?.released).toBe(1);
    expect((await snapshot()).admission.admittedSessions).toBe(0);
  });
});

describe("shared budget revocation", () => {
  it("drains a revoked session with the authentication-policy reason: routing ends at once, no storage access, release after settlement", async () => {
    const hold = deferred();
    const recorder = recordingAdmission();
    const service = fixtureService({
      admission: recorder.admission,
      serverCapacity: vi.fn(async () => { await hold.promise; return { enabled: false, limit: 0, used: 0, available: 0, holders: [] }; }),
    });
    const budget = budgetDouble();
    const { endpoint, clock, snapshot } = await listen(service, { operations: operationsRuntime(budget.legacyCoordination) });
    const { client, transport } = await connect(endpoint);
    await poll(async () => (await snapshot()).sseResponses).toBe(1);
    await client.callTool({ name: "claim_project", arguments: claimArguments });
    expect((await snapshot()).renewalTimers).toBe(1);
    const call = client.callTool({ name: "get_server_capacity", arguments: {} });
    await poll(async () => (await snapshot()).operations).toBe(1);
    const sessionId = transport.sessionId!;

    const before = recorder.runs.count;
    budget.leases[0].onRevoked();
    budget.leases[0].onRevoked();
    expect(recorder.runs.count).toBe(before);
    await Promise.resolve();
    expect(recorder.runs.count).toBe(before);

    const routed = await listTools(endpoint, sessionId);
    expect(routed.status).toBe(404);
    await routed.text();
    expect(await snapshot()).toMatchObject({ logicalSessions: 0, drainingSessions: 1, operations: 1, renewalTimers: 0, closeReasons: { "authentication-policy": 1 } });
    expect(budget.leases[0].released).toBe(0);
    // Only the bounded drain timer remains: the deadline and the claim renewal timer stopped.
    expect(clock.pendingTimers).toBe(1);
    clock.advance(119_000);
    expect(service.renewAgentClaim).not.toHaveBeenCalled();
    expect(budget.leases[0].released).toBe(0);

    hold.resolve();
    // The accepted call keeps its real outcome.
    expect((await call).isError).toBeFalsy();
    await poll(() => budget.leases[0].released).toBe(1);
    await poll(async () => (await snapshot()).admission.admittedSessions).toBe(0);
    expect(clock.pendingTimers).toBe(0);
    expect(service.releaseAgentClaim).not.toHaveBeenCalled();
    budget.leases[0].onRevoked();
    expect(budget.leases[0].released).toBe(1);
  });

  it("never routes a session revoked while its initialize is dispatched", async () => {
    const budget = budgetDouble();
    const { endpoint, snapshot } = await listen(fixtureService(), { operations: operationsRuntime(budget.legacyCoordination) });
    const original = OriginalTransport.prototype.handleRequest;
    vi.spyOn(OriginalTransport.prototype, "handleRequest").mockImplementationOnce(async function (this: InstanceType<typeof OriginalTransport>, ...args) {
      budget.leases.at(-1)!.onRevoked();
      return await original.apply(this, args);
    });
    const response = await initialize(endpoint);
    await response.text();
    const sessionId = response.headers.get("mcp-session-id");
    if (sessionId) {
      const routed = await listTools(endpoint, sessionId);
      expect(routed.status).toBe(404);
      await routed.text();
    }
    await poll(() => budget.leases[0].released).toBe(1);
    expect(await snapshot()).toMatchObject({ logicalSessions: 0, admission: { admittedSessions: 0 }, closeReasons: { "authentication-policy": 1 } });
  });

  it("refuses an initialize whose credential was revoked in its own admission and dispatches nothing", async () => {
    const budget = budgetDouble();
    budget.onAdmit(lease => lease.onRevoked());
    const handled = vi.spyOn(OriginalTransport.prototype, "handleRequest");
    const { endpoint, snapshot } = await listen(fixtureService(), { operations: operationsRuntime(budget.legacyCoordination) });
    const response = await initialize(endpoint);
    expect(response.status).toBe(401);
    expect(response.headers.get("mcp-session-id")).toBeNull();
    await response.text();
    expect(handled).not.toHaveBeenCalled();
    await poll(() => budget.leases[0].released).toBe(1);
    expect(await snapshot()).toMatchObject({ logicalSessions: 0, admission: { admittedSessions: 0 } });
  });
});

describe("shared budget revocation through the real budget", () => {
  it("drains revoked token-scoped and better-auth sessions and never asks about the pre-mode secret, installation or open identities", async () => {
    const real = realBudget();
    const operations = operationsRuntime(real.legacyCoordination);
    const installation = agent({ principalId: "installation", principalKind: "installation", credentialId: "installation-credential", authenticationMethod: "installation_token" });
    const scoped = { credentialId: "scoped-credential" };
    const tokenMode = await listen(fixtureService(), {
      operations,
      authentication: { mode: () => "token", authenticateInstallation: (bearer: string) => bearer === "wsi_owned-installation" ? installation : null, anonymousInstallation: () => null },
      identity: { authenticateBearer: () => agent({ principalId: "scoped-principal", credentialId: scoped.credentialId }), describeIdentity: vi.fn() } as never,
    });
    const accounts = await listen(fixtureService(), {
      operations, authentication: betterAuth, identity: { authenticateBearer: () => agent(), describeIdentity: vi.fn() } as never,
    });
    const anonymous = agent({ principalId: "installation", principalKind: "installation", credentialId: "open-credential", authenticationMethod: "none" });
    const openMode = await listen(fixtureService(), {
      operations, authentication: { mode: () => "open", authenticateInstallation: () => null, anonymousInstallation: () => anonymous },
    });
    const legacy = await listen(fixtureService(), { operations });

    await connect(tokenMode.endpoint, agentToken);
    await connect(tokenMode.endpoint, "wsi_owned-installation");
    await connect(accounts.endpoint, agentToken);
    await connect(openMode.endpoint);
    await connect(legacy.endpoint);
    expect(real.leases.map(({ accountId, credentialId, principalId }) => ({ accountId, credentialId, principalId }))).toEqual([
      { accountId: null, credentialId: "scoped-credential", principalId: "scoped-principal" },
      { accountId: null, credentialId: "installation-credential", principalId: null },
      { accountId: "agent-principal-1", credentialId: "agent-credential-1", principalId: "agent-principal-1" },
      { accountId: null, credentialId: "open-credential", principalId: null },
      { accountId: null, credentialId: "legacy-installation-secret", principalId: null },
    ]);
    // Nothing is revoked yet: the machine credentials were asked about and found current.
    expect(real.leases.map(lease => lease.released)).toEqual([0, 0, 0, 0, 0]);
    for (const id of ["scoped-credential", "agent-credential-1", "installation-credential", "open-credential", "legacy-installation-secret"]) real.revoked.add(id);

    // The next admission anywhere proves both machine revocations and signals those sessions only.
    await connect(legacy.endpoint);
    await poll(async () => (await tokenMode.snapshot()).closeReasons["authentication-policy"]).toBe(1);
    await poll(async () => (await accounts.snapshot()).closeReasons["authentication-policy"]).toBe(1);
    await poll(() => real.leases.map(lease => lease.released)).toEqual([1, 0, 1, 0, 0, 0]);
    expect(await tokenMode.snapshot()).toMatchObject({ logicalSessions: 1, admission: { admittedSessions: 1 } });
    expect(await accounts.snapshot()).toMatchObject({ logicalSessions: 0, admission: { admittedSessions: 0 } });
    expect(await openMode.snapshot()).toMatchObject({ logicalSessions: 1, admission: { admittedSessions: 1 } });
    expect(await legacy.snapshot()).toMatchObject({ logicalSessions: 2, admission: { admittedSessions: 2 } });
    expect(new Set(real.asked.map(([principalId, credentialId]) => `${principalId}/${credentialId}`)))
      .toEqual(new Set(["scoped-principal/scoped-credential", "agent-principal-1/agent-credential-1"]));

    // A replacement credential of the same principal is admitted; the drained leases are not asked about again.
    scoped.credentialId = "replacement-credential";
    const asked = real.asked.length;
    await connect(tokenMode.endpoint, agentToken);
    expect(real.asked.slice(asked)).toEqual([]);
    expect(real.leases.at(-1)).toMatchObject({ accountId: null, credentialId: "replacement-credential", principalId: "scoped-principal", released: 0 });
    await connect(legacy.endpoint);
    expect(real.asked.slice(asked)).toEqual([["scoped-principal", "replacement-credential"]]);
    expect(real.leases.at(-2)!.released).toBe(0);
  });
});

describe("shared budget across mounting and policy close", () => {
  it("uses a budget mounted with the operations runtime and keeps it after a policy close recreates the request owner", async () => {
    const budget = budgetDouble();
    const clock = new ManualMcpClock();
    const controller = createMcpControllerServer({ service: fixtureService() as unknown as ControlService, port: 0, accessToken: token, sessionClock: clock });
    controllers.push(controller);
    controller.mountOperations(operationsRuntime(budget.legacyCoordination));
    await new Promise<void>(resolve => controller.server.listen(0, "127.0.0.1", resolve));
    const endpoint = new URL(`http://127.0.0.1:${(controller.server.address() as AddressInfo).port}/mcp`);
    await connect(endpoint);
    expect(budget.leases).toHaveLength(1);
    await controller.closeSessions();
    await poll(() => budget.leases[0].released).toBe(1);
    await connect(endpoint);
    expect(budget.leases.map(lease => lease.released)).toEqual([1, 0]);
  });

  it("closes a session still initializing on policy close, never routes it and releases its lease", async () => {
    const budget = budgetDouble();
    const { controller, endpoint, snapshot } = await listen(fixtureService(), { operations: operationsRuntime(budget.legacyCoordination) });
    const gate = deferred();
    const entered = deferred();
    const connectOriginal = McpServer.prototype.connect;
    vi.spyOn(McpServer.prototype, "connect").mockImplementationOnce(async function (this: McpServer, ...args) {
      entered.resolve();
      await gate.promise;
      return await connectOriginal.apply(this, args);
    });
    const pending = initialize(endpoint);
    await entered.promise;
    const closing = controller.closeSessions();
    gate.resolve();
    const response = await pending;
    expect(response.status).toBe(503);
    expect(response.headers.get("mcp-session-id")).toBeNull();
    await response.text();
    await closing;
    await poll(() => budget.leases[0].released).toBe(1);
    expect(await snapshot()).toMatchObject({ logicalSessions: 0, admission: { admittedSessions: 0 }, closeReasons: { "authentication-policy": 1 } });
  });
});

describe("shared lease across initialize races", () => {
  const MINUTE = 60_000;

  it.each([
    ["a policy close", 503, "authentication-policy"],
    ["a revocation", 401, "authentication-policy"],
    ["its idle deadline", 503, "idle-expired"],
  ] as const)("keeps the lease of an initialize whose connection attached but has not returned through %s, until its own work returns and its response settles", async (trigger, status, reason) => {
    const budget = budgetDouble();
    const { controller, endpoint, clock, snapshot } = await listen(fixtureService(), { operations: operationsRuntime(budget.legacyCoordination) });
    const handled = vi.spyOn(OriginalTransport.prototype, "handleRequest");
    const held = holdConnect("after");
    const pending = initialize(endpoint);
    await held.entered;
    if (trigger === "a policy close") await controller.closeSessions();
    else if (trigger === "a revocation") budget.leases[0].onRevoked();
    else clock.advance(60 * MINUTE);
    // The attached transport closed and the session was disposed (synchronously, or in the drain's
    // microtask), yet its initialize is still running.
    await poll(async () => (await snapshot()).closeReasons[reason]).toBe(1);
    await new Promise(resolve => setImmediate(resolve));
    expect(budget.leases.map(lease => lease.released)).toEqual([0]);
    expect((await snapshot()).admission.admittedSessions).toBe(1);

    held.release();
    const response = await pending;
    expect(response.status).toBe(status);
    expect(response.headers.get("mcp-session-id")).toBeNull();
    await response.text();
    await poll(() => budget.leases[0].released).toBe(1);
    expect(await snapshot()).toMatchObject({ logicalSessions: 0, initializingSessions: 0, drainingSessions: 0, openResponses: 0, admission: { admittedSessions: 0 } });
    expect(handled).not.toHaveBeenCalled();
    expect(clock.pendingTimers).toBe(0);

    // Positive control: the next session is admitted, works and releases its own lease once.
    const { client, transport } = await connect(endpoint);
    expect((await client.callTool({ name: "get_server_capacity", arguments: {} })).isError).toBeFalsy();
    await transport.terminateSession();
    await poll(() => budget.leases.map(lease => lease.released)).toEqual([1, 1]);
  });

  it("keeps the lease while the SDK holds an initialize past its finished response, through a policy close, and never routes the closed session", async () => {
    const budget = budgetDouble();
    const { controller, endpoint, snapshot } = await listen(fixtureService(), { operations: operationsRuntime(budget.legacyCoordination) });
    const entered = deferred();
    const gate = deferred();
    const original = OriginalTransport.prototype.handleRequest;
    vi.spyOn(OriginalTransport.prototype, "handleRequest").mockImplementationOnce(async function (this: InstanceType<typeof OriginalTransport>, ...args) {
      await original.apply(this, args);
      entered.resolve();
      await gate.promise;
    });
    const response = await initialize(endpoint);
    expect(response.status).toBe(200);
    const sessionId = response.headers.get("mcp-session-id");
    expect(sessionId).toBeTruthy();
    await response.text();
    await entered.promise;
    await poll(async () => (await snapshot()).openResponses).toBe(0);
    await controller.closeSessions();
    expect(budget.leases[0].released).toBe(0);
    expect(await snapshot()).toMatchObject({ logicalSessions: 0, admission: { admittedSessions: 1 }, closeReasons: { "authentication-policy": 1 } });
    const routed = await listTools(endpoint, sessionId!);
    expect(routed.status).toBe(404);
    await routed.text();

    gate.resolve();
    await poll(() => budget.leases[0].released).toBe(1);
    expect((await snapshot()).admission.admittedSessions).toBe(0);
  });

  it.each(["before", "after"] as const)("never dispatches or routes an initialize whose client left while its connection was held %s attaching, and releases once when the initialize returns", async (stage) => {
    const budget = budgetDouble();
    const { controller, endpoint, clock, snapshot } = await listen(fixtureService(), { operations: operationsRuntime(budget.legacyCoordination) });
    const responses = serverResponses(controller);
    const handled = vi.spyOn(OriginalTransport.prototype, "handleRequest");
    const held = holdConnect(stage);
    const pending = initialize(endpoint).catch((error: unknown) => error);
    await held.entered;
    await destroyResponse(responses[0]);
    // The response closed, but the initialize's own work has not returned yet.
    expect(budget.leases[0].released).toBe(0);
    expect((await snapshot()).admission.admittedSessions).toBe(1);

    held.release();
    expect(await pending).toBeInstanceOf(Error);
    await poll(() => budget.leases[0].released).toBe(1);
    expect(handled).not.toHaveBeenCalled();
    expect(await snapshot()).toMatchObject({
      logicalSessions: 0, initializingSessions: 0, drainingSessions: 0, openResponses: 0, admission: { admittedSessions: 0 }, closeReasons: { "transport-close": 1 },
    });
    expect(clock.pendingTimers).toBe(0);
    const { transport } = await connect(endpoint);
    await transport.terminateSession();
    await poll(() => budget.leases.map(lease => lease.released)).toEqual([1, 1]);
  });

  it("never routes an initialize whose client left while the SDK dispatched it, before the session ID could be delivered", async () => {
    const budget = budgetDouble();
    const { controller, endpoint, snapshot } = await listen(fixtureService(), { operations: operationsRuntime(budget.legacyCoordination) });
    const responses = serverResponses(controller);
    const original = OriginalTransport.prototype.handleRequest;
    const assigned: Array<string | undefined> = [];
    vi.spyOn(OriginalTransport.prototype, "handleRequest").mockImplementationOnce(async function (this: InstanceType<typeof OriginalTransport>, ...args) {
      await destroyResponse(responses[0]);
      await original.apply(this, args);
      assigned.push(this.sessionId);
    });
    expect(await initialize(endpoint).catch((error: unknown) => error)).toBeInstanceOf(Error);
    await poll(() => budget.leases[0].released).toBe(1);
    // The SDK did assign an ID, but nothing routes to it.
    expect(assigned).toHaveLength(1);
    expect(assigned[0]).toBeTruthy();
    const routed = await listTools(endpoint, assigned[0]!);
    expect(routed.status).toBe(404);
    await routed.text();
    expect(await snapshot()).toMatchObject({ logicalSessions: 0, initializingSessions: 0, admission: { admittedSessions: 0 }, closeReasons: { "transport-close": 1 } });
  });

  it("settles an initialize whose client left while it awaited admission without connecting, dispatching or routing", async () => {
    const budget = budgetDouble();
    const gated = gatedAdmission();
    const { controller, endpoint, clock, snapshot } = await listen(fixtureService({ admission: gated.admission }), { operations: operationsRuntime(budget.legacyCoordination) });
    const responses = serverResponses(controller);
    const connected = vi.spyOn(McpServer.prototype, "connect");
    const handled = vi.spyOn(OriginalTransport.prototype, "handleRequest");
    // The listener's authentication runs first; the runtime's initialize admission is the second run.
    const held = gated.hold(2);
    const pending = initialize(endpoint).catch((error: unknown) => error);
    await held.entered;
    await destroyResponse(responses[0]);
    held.release();
    expect(await pending).toBeInstanceOf(Error);
    await poll(() => budget.leases[0]?.released).toBe(1);
    expect(connected).not.toHaveBeenCalled();
    expect(handled).not.toHaveBeenCalled();
    expect(await snapshot()).toMatchObject({
      logicalSessions: 0, initializingSessions: 0, openResponses: 0, admission: { admittedSessions: 0 }, closeReasons: { "transport-close": 1 },
    });
    expect(clock.pendingTimers).toBe(0);
  });

  it("settles an established session's request whose client left while it awaited admission, and still releases the lease once at DELETE", async () => {
    const budget = budgetDouble();
    const gated = gatedAdmission();
    const { controller, endpoint, snapshot } = await listen(fixtureService({ admission: gated.admission }), { operations: operationsRuntime(budget.legacyCoordination) });
    const responses = serverResponses(controller);
    const initialized = await initialize(endpoint);
    const sessionId = initialized.headers.get("mcp-session-id")!;
    await initialized.text();
    // The listener's authentication runs first; the runtime's own recheck is the second run.
    const held = gated.hold(2);
    const pending = listTools(endpoint, sessionId).catch((error: unknown) => error);
    await held.entered;
    await destroyResponse(responses[1]);
    held.release();
    expect(await pending).toBeInstanceOf(Error);
    await poll(async () => (await snapshot()).openResponses).toBe(0);
    expect(await snapshot()).toMatchObject({ logicalSessions: 1, admission: { admittedSessions: 1 } });
    expect(budget.leases[0].released).toBe(0);

    const deleted = await fetch(endpoint, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}`, "Mcp-Session-Id": sessionId, "Mcp-Protocol-Version": "2025-03-26" },
    });
    expect(deleted.status).toBe(200);
    await deleted.text();
    await poll(() => budget.leases[0].released).toBe(1);
    expect(await snapshot()).toMatchObject({ logicalSessions: 0, openResponses: 0, admission: { admittedSessions: 0 }, closeReasons: { "client-delete": 1 } });
  });

  it("keeps the lease of an initialize whose held dispatch fails after a policy close until its error response settles", async () => {
    const budget = budgetDouble();
    const { controller, endpoint, snapshot } = await listen(fixtureService(), { operations: operationsRuntime(budget.legacyCoordination) });
    const entered = deferred();
    const gate = deferred();
    vi.spyOn(OriginalTransport.prototype, "handleRequest").mockImplementationOnce(async () => {
      entered.resolve();
      await gate.promise;
      throw new Error("owned dispatch failure");
    });
    const pending = initialize(endpoint);
    await entered.promise;
    await controller.closeSessions();
    expect(budget.leases[0].released).toBe(0);
    gate.resolve();
    const response = await pending;
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("owned dispatch failure");
    await poll(() => budget.leases[0].released).toBe(1);
    expect(await snapshot()).toMatchObject({ logicalSessions: 0, initializingSessions: 0, openResponses: 0, admission: { admittedSessions: 0 }, closeReasons: { "authentication-policy": 1 } });
  });
});

describe("coordination diagnostics on the mounted operations runtime", () => {
  /** A complete reading in the shape the runtime's read returns: counts and configured limits only. */
  const observed: McpCoordinationDiagnostics = {
    observedAt: "2026-12-20T12:00:00.000Z", slots: 1, limit: 64, ownerLimit: 32, largestOwnerSlots: 1,
    legacy: 1, pending: 0, live: 0, unused: 0, draining: 0, oldestUnusedSeconds: null, firstUseSeconds: 120,
    limiter: { trackedOwners: 0, maxOwners: 256, ownerBurst: 8, ownerRefillMs: 10_000, globalBurst: 16, globalRefillMs: 5_000 },
    attempts: { admitted: 1, rateRefused: 0, ownerRefused: 0, globalRefused: 0 },
  };
  type Read = NonNullable<Extract<OperationsHttpRuntime, { supported: true }>["coordinationDiagnostics"]>;
  const reading = (read: Read) => ({ ...operationsRuntime(undefined), coordinationDiagnostics: read }) as OperationsHttpRuntime;

  it("omits coordination without a supported runtime offering the read, adds the configured one's answer beside the legacy gauges, and turns every failure into null", async () => {
    const unsupportedRead = vi.fn(async () => observed);
    const unsupported = { supported: false, mint: vi.fn(), coordinationDiagnostics: unsupportedRead } as unknown as OperationsHttpRuntime;
    for (const operations of [undefined, unsupported, operationsRuntime(undefined)]) {
      const { controller } = await listen(fixtureService(), { operations });
      const read = await controller.diagnosticsSnapshot();
      expect(read).not.toHaveProperty("coordination");
      expect(read).toMatchObject({ logicalSessions: 0, runtimeRetryEntries: 0, admission: { admittedSessions: 0 } });
    }
    expect(unsupportedRead).not.toHaveBeenCalled();

    const read = vi.fn(async () => observed);
    const { controller, endpoint } = await listen(fixtureService(), { operations: reading(read) });
    // Before the legacy runtime is loaded: the lazy gauges and the coordination answer.
    expect(await controller.diagnosticsSnapshot()).toMatchObject({ logicalSessions: 0, sessions: [], coordination: observed });
    const { transport } = await connect(endpoint);
    expect(await controller.diagnosticsSnapshot()).toMatchObject({ logicalSessions: 1, coordination: observed });
    read.mockRejectedValueOnce(new Error("owned read failure"));
    expect(await controller.diagnosticsSnapshot()).toMatchObject({ logicalSessions: 1, coordination: null });
    read.mockImplementationOnce(() => { throw new Error("owned synchronous failure"); });
    expect(await controller.diagnosticsSnapshot()).toMatchObject({ coordination: null });
    read.mockResolvedValueOnce(null as never);
    expect(await controller.diagnosticsSnapshot()).toMatchObject({ coordination: null });
    read.mockResolvedValueOnce(7 as never);
    expect(await controller.diagnosticsSnapshot()).toMatchObject({ coordination: null });
    expect(await controller.diagnosticsSnapshot()).toMatchObject({ coordination: observed });
    await transport.terminateSession();
  });

  it("answers a fresh copy of the runtime's reading, and null beside the legacy gauges for a reading of any other shape", async () => {
    const answer = structuredClone(observed);
    const read = vi.fn(async (): Promise<McpCoordinationDiagnostics | null> => answer);
    const { controller } = await listen(fixtureService(), { operations: reading(read) });
    const copied = (await controller.diagnosticsSnapshot()).coordination;
    expect(copied).toEqual(observed);
    expect(copied).not.toBe(answer);
    expect(copied!.limiter).not.toBe(answer.limiter);
    expect(copied!.attempts).not.toBe(answer.attempts);

    let getterReads = 0;
    const throwing = Object.defineProperty({ ...observed }, "slots", { enumerable: true, get: () => { getterReads += 1; throw new Error("getter-sentinel"); } });
    const malformed: unknown[] = [
      { ...observed, credentialId: "credential-sentinel" },
      { ...observed, toJSON: () => ({ sentinel: "tojson-sentinel" }) },
      { ...observed, slots: 2 },
      { ...observed, largestOwnerSlots: 0 },
      { ...observed, oldestUnusedSeconds: 3 },
      { ...observed, observedAt: "2026-12-20T13:00:00.000+01:00" },
      { ...observed, firstUseSeconds: -120 },
      { ...observed, attempts: { ...observed.attempts, rateRefused: 0.5 } },
      { ...observed, limiter: { ...observed.limiter, maxOwners: 0 } },
      { ...observed, limiter: "limiter-sentinel" },
      throwing,
      Object.assign(new (class Reading {})(), observed),
    ];
    for (const value of malformed) {
      read.mockResolvedValueOnce(value as never);
      const snapshot = await controller.diagnosticsSnapshot();
      expect(snapshot).toMatchObject({ logicalSessions: 0, admission: { admittedSessions: 0 }, coordination: null });
      expect(JSON.stringify(snapshot)).not.toMatch(/sentinel/);
    }
    expect(getterReads).toBe(0);
    // A malformed reading is not remembered: the next one is answered again.
    expect((await controller.diagnosticsSnapshot()).coordination).toEqual(observed);
    expect(read).toHaveBeenCalledTimes(malformed.length + 2);
  });

  it("reads the runtime mounted now, keeps it through a policy close that recreates the request owner, and answers null once stopping", async () => {
    const controller = createMcpControllerServer({ service: fixtureService() as unknown as ControlService, port: 0, accessToken: token, sessionClock: new ManualMcpClock() });
    controllers.push(controller);
    expect(await controller.diagnosticsSnapshot()).not.toHaveProperty("coordination");
    const release = deferred();
    const read = vi.fn(async () => observed);
    controller.mountOperations(reading(read));
    await new Promise<void>(resolve => controller.server.listen(0, "127.0.0.1", resolve));
    expect(await controller.diagnosticsSnapshot()).toMatchObject({ coordination: observed });
    // While the old request owner drains, and after its replacement, the read still comes from the one mounted runtime.
    read.mockImplementationOnce(async () => { await release.promise; return observed; });
    const during = controller.diagnosticsSnapshot();
    const closing = controller.closeSessions();
    expect(await controller.diagnosticsSnapshot()).toMatchObject({ coordination: observed });
    release.resolve();
    expect(await during).toMatchObject({ coordination: observed });
    await closing;
    expect(await controller.diagnosticsSnapshot()).toMatchObject({ coordination: observed });
    const calls = read.mock.calls.length;
    controller.stopOperations();
    expect(await controller.diagnosticsSnapshot()).toMatchObject({ coordination: null });
    await controller.close();
    expect(await controller.diagnosticsSnapshot()).toMatchObject({ coordination: null });
    expect(read).toHaveBeenCalledTimes(calls);
  });

  it("reports the real shared budget of a mounted runtime on a strict store: legacy leases while held, inside admission.idle, and null after shutdown", async () => {
    const root = mkdtempSync(join(tmpdir(), "mcp-coordination-diagnostics-")); roots.push(root);
    const store = new SqliteStateStore(resolveAppPaths(join(root, "data")).databasePath, undefined, { admission: "strict" }); stores.push(store);
    await store.admission.run(() => {
      const policy = store.getAuthenticationPolicy();
      store.saveAuthenticationPolicy({ ...policy, mode: "better-auth" }, "fixture", "fixture");
    });
    await activateCoordinationSessions(store, "better-auth");
    const runtime = buildOperationsRuntime({
      store, activeMode: "better-auth", now: Date.now, logs: { controller: vi.fn() },
      listeners: { mcp: () => true }, eligibility: { controllerEligible: () => true, providerSessionEligible: () => false },
      provider: null, requestBudget: new AuthenticationRequestBudget(16, 4),
      projectReads: { placement: { statusSummary: () => ({ phase: "stopped", worktreePath: null, startedAt: null }) },
        git: { listTrees: async () => [], worktreeDirty: async () => false } },
    });
    if (!runtime.supported) throw new Error("expected a supported runtime");
    const { controller, endpoint, snapshot } = await listen(fixtureService({ admission: store.admission }), { operations: runtime });
    const coordination = async () => (await controller.diagnosticsSnapshot()).coordination;
    // Lazy: the budget is taken by this read, before any session.
    expect(await coordination()).toMatchObject({ slots: 0, legacy: 0, pending: 0, live: 0, limit: 64, ownerLimit: 32 });
    const { transport } = await connect(endpoint);
    expect(await coordination()).toMatchObject({ slots: 1, legacy: 1, live: 0, largestOwnerSlots: 1 });
    // As the dashboard route reads it: inside admission.idle of an admitted request.
    const idled = await store.admission.run(() => store.admission.idle(() => controller.diagnosticsSnapshot()));
    expect(idled).toMatchObject({ logicalSessions: 1, coordination: { slots: 1, legacy: 1 } });
    // Both surfaces read one snapshot shape: no session, credential or row identifiers.
    expect(JSON.stringify(idled.coordination)).not.toMatch(/legacy-installation-secret|[0-9a-f]{8}-[0-9a-f]{4}-/);
    await transport.terminateSession();
    await poll(async () => (await snapshot()).admission.admittedSessions).toBe(0);
    await poll(async () => (await coordination())?.legacy).toBe(0);
    expect(await coordination()).toMatchObject({ slots: 0, legacy: 0 });
    await controller.close();
    expect(await coordination()).toBeNull();
  });
});
