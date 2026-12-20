// test-tier: heavy (network listeners, SQLite stores)
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteStateStore } from "./sqlite-store";
import { AuthenticationService } from "./modules/authentication";
import { IdentityService } from "./modules/identity";
import { EventStream } from "./events";
import { createControllerServer } from "./http-server";
import type { ControlService } from "./control-service";
import type { DirectoryBrowser } from "./directory-browser";
import type { McpDiagnosticsResponse } from "@/shared/contracts/mcp-diagnostics";

/**
 * `GET /api/mcp/diagnostics` awaits its read through `admission.idle`, which
 * releases database admission. Whatever changed meanwhile (a rotated
 * installation token, maintenance) decides the answer once it is re-admitted:
 * a read taken under authority that has since ended never reaches the caller.
 */
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** A marker the held read returns; it must reach only a caller whose authority still holds. */
const SENTINEL = "held-diagnostics-sentinel";

async function fixture(mode: "token" | "legacy" | "open", publicOrigin?: string) {
  const directory = mkdtempSync(join(tmpdir(), "coordination-diagnostics-release-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const store = new SqliteStateStore(join(directory, "state.sqlite3"));
  cleanups.push(() => store.close());
  const configuration = new AuthenticationService(store);
  const installationToken = configuration.generateToken("test").token;
  if (mode === "legacy") store.saveAuthenticationPolicy({ ...store.getAuthenticationPolicy(), mode }, "test", "test");
  else configuration.setMode(mode, "test");
  // Read after the policy is written: the controller's boot mode is fixed from here on.
  const authentication = new AuthenticationService(store);
  const identity = new IdentityService(store, () => new Date().toISOString(), undefined, undefined, authentication);
  // An agent with a persisted credential of the verifier this mode accepts; issuance is not under test.
  store.savePrincipal({ id: "test-agent", kind: "agent", status: "active" }, "test");
  const agentId = randomUUID(), agentToken = `wts_${agentId}_${randomBytes(32).toString("hex")}`;
  store.saveCredential({ id: agentId, principalId: "test-agent", kind: "agent_token", label: "test", tokenPrefix: `wts_${agentId}`,
    verifierHash: createHash("sha256").update(mode === "token" ? `wtc-sandbox-agent-v1\u0000${agentToken}` : agentToken, "utf8").digest("hex"),
    status: "active", expiresAt: null, createdAt: new Date().toISOString(), revokedAt: null, lastUsedAt: null }, "test");

  let reads = 0, maintenance = false;
  let held: { entered: () => void; release: Promise<void> } | null = null;
  const read = async (): Promise<McpDiagnosticsResponse> => {
    const reading = ++reads;
    if (held) { const current = held; held = null; current.entered(); await current.release; }
    return { sentinel: `${SENTINEL}-${reading}` } as unknown as McpDiagnosticsResponse;
  };
  const web = createControllerServer({
    service: { remoteVerificationEnabled: () => false } as unknown as ControlService,
    identity, authentication, events: new EventStream(), directoryBrowser: {} as DirectoryBrowser,
    mcpDiagnostics: read, admission: store.admission, maintenance: () => maintenance,
    mcpStatus: () => ({ phase: "running", endpoint: null, transport: "streamable-http", network: "loopback", authentication: "bearer", activeSessions: 0 }),
    accessToken: "pairing", host: "127.0.0.1", port: 0, webRoot: directory, publicOrigin,
  });
  await new Promise<void>(resolve => web.server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => web.close());
  const base = `http://127.0.0.1:${(web.server.address() as AddressInfo).port}`;
  const get = (headers: Record<string, string> = {}, method = "GET") => fetch(`${base}/api/mcp/diagnostics`, { headers, method });

  /**
   * Sends one request whose read is held after it released admission. `during`
   * runs while it is held; the read then returns and the answer is collected.
   */
  const heldRequest = async (headers: Record<string, string>, during: () => void | Promise<void> = () => {}) => {
    let entered!: () => void, release!: () => void;
    const reached = new Promise<void>(resolve => { entered = resolve; });
    held = { entered, release: new Promise<void>(resolve => { release = resolve; }) };
    const pending = get(headers);
    // A request refused before its read fails here at once instead of waiting for a read that never comes.
    await Promise.race([reached, pending.then(response => { throw new Error(`Answered ${response.status} before the read.`); })]);
    // The request's operation is suspended, not admitted, while its read is outstanding.
    expect(store.admissionSnapshot().coreActive).toBe(0);
    try { await during(); } finally { release(); }
    const response = await pending;
    return { status: response.status, cacheControl: response.headers.get("Cache-Control"), text: await response.text() };
  };
  const rotate = () => store.admission.detached(() => authentication.rotateToken("test").token);
  return { get, heldRequest, rotate, readCount: () => reads, setMaintenance: (value: boolean) => { maintenance = value; },
    installationToken, agentToken, base };
}

describe("MCP diagnostics release after a suspended read", () => {
  it("never returns a read to an installation token rotated while it was held, and answers the fresh token", async () => {
    const f = await fixture("token");
    let token = f.installationToken;
    for (const present of [(value: string) => ({ Authorization: `Bearer ${value}` }), (value: string) => ({ "X-Worktree-Control-Token": value })]) {
      const headers: Record<string, string> = present(token);
      let fresh = "";
      const stale = await f.heldRequest(headers, async () => { fresh = await f.rotate(); });
      expect(fresh).not.toBe(token);
      expect(stale.status).toBe(401);
      expect(JSON.parse(stale.text)).toMatchObject({ code: "invalid_credential" });
      expect(stale.text).not.toContain(SENTINEL);
      expect(stale.cacheControl).toBe("no-store");
      // The rotated-out token is now refused before any read.
      const reads = f.readCount();
      expect((await f.get(headers)).status).toBe(401);
      expect(f.readCount()).toBe(reads);
      token = fresh;
    }
    // Positive control: the current token, held the same way with nothing changed, receives its read.
    const current = await f.heldRequest({ Authorization: `Bearer ${token}` });
    expect(current.status).toBe(200);
    expect(JSON.parse(current.text)).toEqual({ sentinel: `${SENTINEL}-${f.readCount()}` });
  });

  it("refuses with backup_busy a read held while maintenance began, and answers once it ends", async () => {
    const f = await fixture("token");
    const headers = { Authorization: `Bearer ${f.installationToken}` };
    const busy = await f.heldRequest(headers, () => { f.setMaintenance(true); });
    expect(busy.status).toBe(503);
    expect(JSON.parse(busy.text)).toEqual({ code: "backup_busy", error: "backup_busy" });
    expect(busy.text).not.toContain(SENTINEL);
    f.setMaintenance(false);
    const answered = await f.heldRequest(headers);
    expect(answered.status).toBe(200);
    expect(answered.text).toContain(SENTINEL);
  });

  it("keeps the legacy pairing header and open mode anonymous authority across the held read", async () => {
    const legacy = await fixture("legacy");
    const legacyHeaders: Record<string, string>[] = [{ "X-Worktree-Control-Token": "pairing" }, { "X-Worktree-Switcher-Token": "pairing" }];
    for (const headers of legacyHeaders) {
      const answered = await legacy.heldRequest(headers);
      expect(answered.status).toBe(200);
      expect(answered.text).toContain(SENTINEL);
    }
    const open = await fixture("open");
    for (const headers of <Record<string, string>[]>[{}, { Authorization: "Bearer invalid" }, { Authorization: `Bearer ${open.agentToken}` }]) {
      const answered = await open.heldRequest(headers);
      expect(answered.status).toBe(200);
      expect(answered.text).toContain(SENTINEL);
    }
  });

  it("never reads for a request refused before the read", async () => {
    const f = await fixture("token", "https://controller.example.test");
    const installation = { Authorization: `Bearer ${f.installationToken}` };
    expect((await f.get({ ...installation, Origin: "https://foreign.example.test" })).status).toBe(403);
    expect((await f.get({})).status).toBe(401);
    expect((await f.get({ Authorization: "Bearer invalid" })).status).toBe(401);
    expect((await f.get({ "X-Worktree-Control-Token": "pairing" })).status).toBe(401);
    expect((await f.get({ Authorization: `Bearer ${f.agentToken}` })).status).toBe(403);
    expect((await f.get(installation, "POST")).status).toBe(405);
    f.setMaintenance(true);
    expect((await f.get(installation)).status).toBe(503);
    expect(f.readCount()).toBe(0);
  });
});
