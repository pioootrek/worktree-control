import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, expect, it } from "vitest";
import type { McpCoordinationDiagnostics } from "../../src/shared/contracts/mcp-diagnostics";
import type { McpDiagnosticsDto } from "../../src/shared/contracts/system-results";
import { startControllerFixture, type ControllerFixture } from "../support/controller-fixture";
let fixture: ControllerFixture | undefined;
const clients: Client[] = [];
afterEach(async () => {
  await Promise.allSettled(clients.splice(0).map(client => client.close()));
  await fixture?.close(); fixture = undefined;
});
it("reads bounded MCP observations through the built local admin CLI and reports absence", async () => {
  fixture = await startControllerFixture(0);
  const before = await cliRead(fixture);
  expect(before.mcp).toMatchObject({ logicalSessions: 0, operations: 0, lifetimeTimers: 0, controllerProcess: { cpuPercent: null } });
  const { mcp: { endpoint } } = await fixture.request<{ mcp: { endpoint: string } }>("/api/dashboard");
  // One completed request on the legacy listener, which offers the Vault alone since D3-8a.
  const { client } = await sdk(new URL(endpoint), fixture.installationToken);
  expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(["dev_vault"]);
  const after = await cliRead(fixture);
  expect(after.mcp).toMatchObject({ logicalSessions: 1, operations: 0, lifetimeTimers: 1, sessions: [{ agentState: "unknown", lastClientRequestAt: expect.any(String) }] });
  expect(Buffer.byteLength(JSON.stringify(after))).toBeLessThan(64 * 1024);
  expect(JSON.stringify(after)).not.toContain(fixture.installationToken);
  for (const path of ["/api/mcp-diagnostics", "/api/mcp/diagnostics"]) expect((await fixture.requestResult(path)).status).toBe(404);
  await client.close();
  expect((await cliRead(fixture)).mcp!.logicalSessions).toBe(1);
  await fixture.stop();
  await expect(fixture.cli(["mcp", "diagnostics"])).rejects.toThrow();
});

/** A coordination handle as `/mcp/operations` issues it; the first group is its session ID. */
const HANDLE = /^wcs_([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})_[0-9a-f]{64}$/;
const INITIALIZE = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize",
  params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "diagnostics-probe", version: "1" } } });
/** Each CLI reading spawns the built CLI; settle a count that follows an asynchronous release. */
const SETTLE = { timeout: 15_000, interval: 250 };

async function cliRead(f: ControllerFixture): Promise<McpDiagnosticsDto> {
  const { stdout, stderr, code } = await f.cliResult(["system", "diagnostics.mcp", "--input-stdin"], {});
  expect(code, stderr).toBe(0);
  expect(Buffer.byteLength(stdout)).toBeLessThan(64 * 1024);
  return JSON.parse(stdout) as McpDiagnosticsDto;
}
const httpCall = (f: ControllerFixture, headers: Record<string, string>, method = "POST") =>
  fetch(`${f.endpoint}/api/operations/diagnostics.mcp`, { method, headers: { "Content-Type": "application/json", ...headers }, body: method === "POST" ? "{}" : undefined });
async function httpRead(f: ControllerFixture): Promise<McpDiagnosticsDto> {
  const response = await httpCall(f, { Authorization: `Bearer ${f.installationToken}` });
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  return await response.json() as McpDiagnosticsDto;
}
function coordinationOf(read: McpDiagnosticsDto): McpCoordinationDiagnostics {
  const coordination = read.mcp?.coordination;
  if (!coordination) throw new Error("The diagnostics read carried no shared MCP budget.");
  return coordination;
}
/** Every count of one reading; the observation time and the growing age of the oldest unused row are left out. */
function counts(coordination: McpCoordinationDiagnostics) {
  const { observedAt, oldestUnusedSeconds, ...rest } = coordination;
  return { ...rest, observed: typeof observedAt === "string", anyUnused: oldestUnusedSeconds !== null };
}
/** Polls the CLI reading until its shared budget matches; returns that reading. */
async function settle(f: ControllerFixture, expected: Record<string, unknown>): Promise<McpDiagnosticsDto> {
  let last: McpDiagnosticsDto | undefined;
  await expect.poll(async () => { last = await cliRead(f); return coordinationOf(last); }, SETTLE).toMatchObject(expected);
  return last!;
}
/** No credential, handle, session ID or client name in a reading; a failure never prints the secret. */
function expectNoSecrets(value: unknown, secrets: readonly string[]) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const secret of secrets) expect(text.includes(secret), "a diagnostics answer carried a secret or identifier").toBe(false);
  expect(text).not.toMatch(/wcs_|wts_|wsi_|"verifier(?:Hash)?"|"leaseToken"|"sessionId"|diagnostics-observer|diagnostics-probe/);
}
/** The pinned SDK client; with `sessionId` it resumes that presentation and sends no initialize. */
async function sdk(url: URL, token: string, sessionId?: string) {
  const client = new Client({ name: "diagnostics-observer", version: "1" });
  const transport = new StreamableHTTPClientTransport(url, { sessionId, requestInit: { headers: { Authorization: `Bearer ${token}` } } });
  clients.push(client);
  await client.connect(transport);
  return { client, transport };
}
/** One raw `/mcp/operations` initialize; the handle comes from the response header alone. */
async function initialize(url: URL, token: string) {
  const response = await fetch(url, { method: "POST", body: INITIALIZE,
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` } });
  const text = await response.text();
  return { status: response.status, handle: response.headers.get("mcp-session-id"), retryAfter: response.headers.get("retry-after"), text };
}
function sessionIdOf(handle: string | null | undefined): { handle: string; sessionId: string } {
  const match = handle ? HANDLE.exec(handle) : null;
  // Never print a handle: the failure names the absence only.
  if (!handle || !match) throw new Error("The initialize delivered no coordination handle.");
  return { handle, sessionId: match[1]! };
}
async function closeHandle(url: URL, token: string, handle: string) {
  const response = await fetch(url, { method: "DELETE", headers: { Authorization: `Bearer ${token}`, "Mcp-Session-Id": handle } });
  await response.text();
  expect(response.status).toBe(200);
}

it("observes legacy and durable MCP sessions in the shared budget through the built CLI and HTTP owner reads, across a same-policy restart", async () => {
  fixture = await startControllerFixture(0, [], { agents: 1, agentTokenLabels: ["diagnostics agent"] });
  const f = fixture, token = f.installationToken, agentToken = f.agentTokens[0]!.token;
  const { mcp: { endpoint } } = await f.request<{ mcp: { endpoint: string | null } }>("/api/dashboard");
  if (!endpoint) throw new Error("The fixture controller serves no MCP endpoint.");
  const legacyUrl = new URL(endpoint), operationsUrl = new URL("/mcp/operations", legacyUrl);
  const secrets = [token, agentToken];

  // A fresh controller: the read takes the budget before any session or mint, and reports counts and limits only.
  const fresh = await cliRead(f);
  expect(fresh.mcp).toMatchObject({ logicalSessions: 0, sessions: [] });
  const empty = {
    observedAt: expect.any(String), slots: 0, limit: 64, ownerLimit: 32, largestOwnerSlots: 0,
    legacy: 0, pending: 0, live: 0, unused: 0, draining: 0, oldestUnusedSeconds: null, firstUseSeconds: 120,
    limiter: { trackedOwners: 0, maxOwners: 256, ownerBurst: 8, ownerRefillMs: 10_000, globalBurst: 16, globalRefillMs: 5_000 },
    attempts: { admitted: 0, rateRefused: 0, ownerRefused: 0, globalRefused: 0 },
  };
  expect(coordinationOf(fresh)).toEqual(empty);

  // At once: one legacy /mcp session and one durable /mcp/operations binding, both the installation's in token mode.
  const legacy = await sdk(legacyUrl, token);
  await legacy.client.listTools();
  const first = await sdk(operationsUrl, token);
  const durable = sessionIdOf(first.transport.sessionId);
  secrets.push(durable.handle, durable.sessionId);
  // Discovery is not first use.
  await first.client.listTools();
  const both = await settle(f, { slots: 2, legacy: 1, pending: 0, live: 1, unused: 1, draining: 0, largestOwnerSlots: 2,
    attempts: { admitted: 2, rateRefused: 0, ownerRefused: 0, globalRefused: 0 } });
  // The legacy list still covers /mcp alone.
  expect(both.mcp).toMatchObject({ logicalSessions: 1 });
  expect(both.mcp!.sessions).toHaveLength(1);
  expect(coordinationOf(both).oldestUnusedSeconds).toBeGreaterThanOrEqual(0);
  expect(coordinationOf(both).oldestUnusedSeconds).toBeLessThanOrEqual(120);

  // First use, then a second binding left unused.
  expect((await first.client.callTool({ name: "session_describe", arguments: {} })).isError).not.toBe(true);
  const raw = await initialize(operationsUrl, token);
  expect(raw.status).toBe(200);
  const unused = sessionIdOf(raw.handle);
  secrets.push(unused.handle, unused.sessionId);
  const opened = await settle(f, { slots: 3, legacy: 1, pending: 0, live: 2, unused: 1, draining: 0, largestOwnerSlots: 3,
    attempts: { admitted: 3, rateRefused: 0, ownerRefused: 0, globalRefused: 0 } });
  // The owner HTTP read is the same projection, and neither surface changes a count.
  const viaHttp = await httpRead(f);
  expect(counts(coordinationOf(viaHttp))).toEqual(counts(coordinationOf(opened)));
  expect(counts(coordinationOf(await cliRead(f)))).toEqual(counts(coordinationOf(opened)));

  // A close releases the unused binding's place and is no admission attempt.
  await closeHandle(operationsUrl, token, unused.handle);
  await settle(f, { slots: 2, legacy: 1, live: 1, unused: 0, draining: 0, oldestUnusedSeconds: null,
    attempts: { admitted: 3, rateRefused: 0, ownerRefused: 0, globalRefused: 0 } });

  // Neither client sends DELETE: the durable row stays live and the legacy lease open until the controller stops.
  await legacy.client.close();
  await first.client.close();
  await f.restart();

  // After a same-policy restart, before any /mcp request: no legacy session or lease, the live row still counted,
  // and the attempts start again.
  const restarted = await cliRead(f);
  expect(restarted.mcp).toMatchObject({ logicalSessions: 0, initializingSessions: 0, sessions: [] });
  expect(coordinationOf(restarted)).toEqual({ ...empty, slots: 1, live: 1, largestOwnerSlots: 1 });
  expect(counts(coordinationOf(await httpRead(f)))).toEqual(counts(coordinationOf(restarted)));

  // The live binding resumes without an initialize; a new legacy session is admitted beside it.
  const resumed = await sdk(operationsUrl, token, durable.handle);
  expect((await resumed.client.callTool({ name: "session_describe", arguments: {} })).isError).not.toBe(true);
  const legacyAgain = await sdk(legacyUrl, token);
  await legacyAgain.client.listTools();
  await settle(f, { slots: 2, legacy: 1, live: 1, unused: 0, attempts: { admitted: 1, rateRefused: 0, ownerRefused: 0, globalRefused: 0 } });

  // Raw initializes until the installation's rate refuses one: refused before the SDK, without a handle or a row.
  const burst: string[] = [];
  let refused: Awaited<ReturnType<typeof initialize>> | undefined;
  for (let attempt = 0; attempt < 12 && !refused; attempt++) {
    const reply = await initialize(operationsUrl, token);
    if (reply.status !== 200) { refused = reply; break; }
    const opening = sessionIdOf(reply.handle);
    burst.push(opening.handle); secrets.push(opening.handle, opening.sessionId);
  }
  if (!refused) throw new Error("The installation's initialize rate never refused.");
  expect(refused.status).toBe(503);
  expect(refused.handle).toBeNull();
  expect(Number(refused.retryAfter)).toBeGreaterThanOrEqual(1);
  expect(Number(refused.retryAfter)).toBeLessThanOrEqual(10);
  expect(JSON.parse(refused.text)).toEqual({ error: { category: "busy", status: 503, reason: "coordination_initialize_rate", retry: "retry", effect: null } });
  // The installation bucket holds eight and the legacy initialize took one; a slow host can refill more, never fewer.
  expect(burst.length).toBeGreaterThanOrEqual(7);
  const limited = await settle(f, { slots: 2 + burst.length, legacy: 1, pending: 0, live: 1 + burst.length, unused: burst.length, draining: 0,
    largestOwnerSlots: 2 + burst.length, attempts: { admitted: 1 + burst.length, rateRefused: 1, ownerRefused: 0, globalRefused: 0 } });
  expect(coordinationOf(limited).oldestUnusedSeconds).toBeGreaterThanOrEqual(0);
  expect(coordinationOf(limited).oldestUnusedSeconds).toBeLessThanOrEqual(120);
  // Repeated owner reads on both surfaces charge no attempt and use, expire or delete no row.
  const limitedCounts = counts(coordinationOf(limited));
  expect(counts(coordinationOf(await httpRead(f)))).toEqual(limitedCounts);
  expect(counts(coordinationOf(await cliRead(f)))).toEqual(limitedCounts);

  // Refused HTTP callers: missing or invalid credentials, a valid agent, a foreign origin and another method. None reads.
  const refusedCallers: Array<[Record<string, string>, number]> = [
    [{}, 401], [{ Authorization: "Bearer invalid" }, 401], [{ Authorization: `Bearer ${agentToken}` }, 401],
    [{ Authorization: `Bearer ${token}`, Origin: "http://foreign.example.test" }, 403],
  ];
  for (const [headers, status] of refusedCallers) {
    const response = await httpCall(f, headers);
    expect(response.status).toBe(status);
    expectNoSecrets(await response.text(), secrets);
  }
  const got = await httpCall(f, { Authorization: `Bearer ${token}` }, "GET");
  // The operation route answers another method as an invalid request, not with 405.
  expect(got.status).toBe(400);
  expect(await got.json()).toEqual({ error: { category: "invalid_request", status: 400, reason: "method_not_allowed", retry: "none", effect: null } });
  expect(counts(coordinationOf(await cliRead(f)))).toEqual(limitedCounts);

  // Close everything: every place is released; the attempts stay as they were.
  for (const handle of burst) await closeHandle(operationsUrl, token, handle);
  await resumed.transport.terminateSession();
  await legacyAgain.transport.terminateSession();
  const closed = await settle(f, { slots: 0, legacy: 0, pending: 0, live: 0, unused: 0, draining: 0, largestOwnerSlots: 0, oldestUnusedSeconds: null,
    attempts: { admitted: 1 + burst.length, rateRefused: 1, ownerRefused: 0, globalRefused: 0 } });
  expect(closed.mcp).toMatchObject({ logicalSessions: 0 });
  for (const read of [fresh, both, opened, viaHttp, restarted, limited, closed]) expectNoSecrets(read, secrets);
}, 120_000);
