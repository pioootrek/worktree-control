import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ControlService } from "@/server/control-service";
import { ProcessManager } from "@/server/process-manager";
import { McpRuntime } from "@/server/transports/mcp/mcp-runtime";
import { McpSessionGovernor, type GovernedMcpSession, type McpSessionClock } from "@/server/modules/mcp-sessions";
import { KnowledgeService } from "@/server/modules/knowledge";
import { AuthenticationService } from "@/server/modules/authentication";
import type { ControllerAuthentication } from "@/server/modules/identity";
import type { ProofFaultInjection } from "../src/index";
import { cleanupStrictRoots, closeStrictProof, gate, pauseProvisioning, sleep, strictProof, type StrictProof } from "./strict-fixture";
import { projectStatusWrite } from "./legacy-knowledge-probes";
import { revokeSeededToken, seedAgentKnowledgeGrant, seedAgentWithToken, seedKnowledgeProject, seedScopedRuntimeAgent } from "./account-seeds";

afterEach(cleanupStrictRoots);
/** Manual session timers only: real gate deadlines and real SQLite remain untouched. */
class SessionClock implements McpSessionClock {
  time = Date.now(); next = 0;
  timers = new Map<number, { callback: () => void; at: number }>();
  now = () => this.time;
  setTimeout = (callback: () => void, delay: number) => { const id = ++this.next; this.timers.set(id, { callback, at: this.time + delay }); return id; };
  clearTimeout = (id: unknown) => { this.timers.delete(id as number); };
  advance(ms: number) { this.time += ms; for (const [id, timer] of [...this.timers]) if (timer.at <= this.time) { this.timers.delete(id); timer.callback(); } }
}
async function protocol(f: StrictProof, scoped = false, expiresAt?: string, installation = false) {
  const clock = new SessionClock(), governor = new McpSessionGovernor({}, clock), diagnostic = vi.fn();
  const project = await f.run(() => f.store.addProject({ name: "MCP fixture", repositoryPath: f.root, port: 3894, executable: "", args: [], launchPreset: "node" }));
  const authentication = await f.run(() => new AuthenticationService(f.store));
  const actor = await f.run(() => {
    if (installation) {
      const issued = authentication.generateToken("fixture");
      authentication.setMode("token", "fixture");
      return authentication.authenticateInstallation(issued.token)!;
    }
    if (scoped) {
      // No caller can issue a scoped runtime credential since D3-1a: the delegation and credential are synthetic
      // rows under an active human sponsor, which the runtime policy accepts, so these cases keep the stored grant.
      const issued = seedScopedRuntimeAgent(f.store, project.id, ["projects:read", "claims:manage", "runtime:control"], f.human.principalId, "MCP fixture", expiresAt ?? null);
      return f.identity.authenticateBearer(issued.token);
    }
    return f.identity.authenticateBearer(seedAgentWithToken(f.store, "MCP fixture").token);
  });
  const worktree = { path: f.root, head: "a".repeat(40), shortHead: "aaaaaaa", branch: "main", detached: false, locked: false, prunable: false, dirty: false };
  const processes = new ProcessManager();
  const service = new ControlService(f.store, { list: async () => [worktree] } as never, processes, undefined, { resolve: () => ({ preset: "node", executable: "node", args: [], portMethod: "environment", tls: { mode: "off", keyPath: null, certPath: null, caPath: null } }) }, undefined, undefined, undefined, undefined, undefined,
    // The legacy listener serves only project archive, restore and runtime linking since D3-2c; archive is the authority probe.
    new KnowledgeService(f.store, f.identity), undefined, f.identity);
  const runtime = new McpRuntime(service, diagnostic, undefined, governor);
  const admitted = governor.admit(`principal:${actor.credentialId}`);
  if (!admitted.admitted) throw new Error("fixture session refused");
  // Match HTTP initialization's bounded admission for capability registration;
  // use the actual session factory and replace only the wire.
  // No admission is added around calls: the production SDK handler wrapper must supply it.
  const session = await f.run(() => (runtime as unknown as { createSession(auth: ControllerAuthentication, governed: GovernedMcpSession): {
    server: McpServer; owner: string; closing: boolean; transport: { close(): Promise<void> }; claims: Map<string, unknown>;
  } }).createSession({ kind: installation ? "installation" : "principal", actor }, admitted.session));
  session.owner = "agent:mcp:strict-in-memory-fixture";
  (runtime as unknown as { sessions: Map<string, unknown> }).sessions.set("strict-in-memory-fixture", session);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "strict-proof", version: "1" });
  await session.server.connect(serverTransport); await client.connect(clientTransport);
  const close = async () => { await session.transport.close(); await client.close(); await session.server.close(); admitted.session.markClosed(); };
  return { client, clock, diagnostic, actor, project, session, processes, close, runtime, service, authentication };
}
/**
 * One Knowledge project the agent may write and one it may not, written before
 * the provider holds admission. Since D3-2c the legacy listener serves only
 * project archive, restore and runtime linking: the read probes before it,
 * knowledge_projects (D3-2b) and knowledge_attachment_policy (D3-2c), now run
 * on /mcp/operations. knowledge_archive_project authenticates the credential
 * again and checks the explicit knowledge:write grant on the named project
 * before its idempotency lookup or write, so it is the probe of current
 * authority after a provider wait, and its one effect (status and revision)
 * shows whether it ran.
 */
async function knowledgeScope(f: StrictProof, principalId: string) {
  return f.run(() => {
    const granted = seedKnowledgeProject(f.store, "Granted strict project"), hidden = seedKnowledgeProject(f.store, "Hidden strict project");
    seedAgentKnowledgeGrant(f.store, principalId, granted.id, ["knowledge:read", "knowledge:write"]);
    return { granted, hidden };
  });
}
/** A legacy archive of a fresh project (revision 1, active); a distinct key per call keeps the probes independent. */
const archive = (projectId: string, idempotencyKey: string) => {
  const write = projectStatusWrite(projectId, idempotencyKey, 1, "archive_project");
  return { name: `knowledge_${write.operation}`, arguments: write.input };
};
const storedStatus = async (f: StrictProof, projectId: string) => f.run(() => {
  const project = f.store.getKnowledgeProject(projectId);
  return project && { status: project.status, revision: project.revision };
});
/** The single JSON text part of a tool result. */
function resultText(result: unknown): string {
  const content = (result as { content?: unknown }).content as Array<{ type?: unknown; text?: unknown }> | undefined;
  expect(content).toHaveLength(1); expect(content![0]!.type).toBe("text"); expect(typeof content![0]!.text).toBe("string");
  return content![0]!.text as string;
}

describe("strict in-memory MCP protocol admission", () => {
  it("does not revive a lease that expires while automatic renewal and a runtime call wait for admission", async () => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults), mcp = await protocol(f, true);
    const start = vi.spyOn(mcp.processes, "start").mockResolvedValue(undefined);
    const claim = await mcp.client.callTool({ name: "claim_project", arguments: { projectId: mcp.project.id, worktreePath: f.root, reason: "lease expiry", idempotencyKey: "lease", ttlSeconds: 30, start: false } });
    expect(claim.isError).not.toBe(true);
    const reservation = (await f.run(() => f.store.getActiveReservation(mcp.project.id)))!;
    const hold = pauseProvisioning(f, faults, "rollback");
    try {
      await hold.paused;
      mcp.clock.advance(10_000);
      await vi.waitFor(() => expect(f.store.admissionSnapshot().queuedCore).toBe(1));
      const input = { name: "start_project", arguments: { projectId: mcp.project.id, reservationId: reservation.id, idempotencyKey: "expired-start" } };
      const operation = mcp.client.callTool(input);
      await vi.waitFor(() => expect(f.store.admissionSnapshot().queuedCore).toBe(2));
      // Only wall-clock time changes. Provider/admission deadlines and SDK timers stay real.
      vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(Date.parse(reservation.expiresAt!) + 1);
      hold.resume(); await hold.pending;
      expect((await operation).isError).toBe(true);
      await vi.waitFor(() => expect(mcp.session.claims.size).toBe(0));
      expect(await f.run(() => f.store.getActiveReservation(mcp.project.id))).toBeNull();
      expect((await mcp.client.callTool(input)).isError).toBe(true);
      expect(start).not.toHaveBeenCalled();
      expect(mcp.diagnostic).toHaveBeenCalledWith("mcp.claim_auto_renew_failed", expect.objectContaining({ reservationId: reservation.id }));
    } finally { vi.useRealTimers(); hold.resume(); await hold.pending; await mcp.close(); await closeStrictProof(f); }
  });

  it("does not invoke a queued installation mutation after authentication-policy closure", async () => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults), mcp = await protocol(f, false, undefined, true);
    const mutation = vi.spyOn(mcp.service, "setProjectEnvironment");
    const hold = pauseProvisioning(f, faults, "rollback");
    try {
      await hold.paused;
      const pending = mcp.client.callTool({ name: "set_project_environment", arguments: { projectId: mcp.project.id, environment: { SHOULD_NOT_WRITE: "fixture" } } }).catch((error: unknown) => error);
      await vi.waitFor(() => expect(f.store.admissionSnapshot().queuedCore).toBe(1));
      // This is the same immediate closure used when installation authentication changes.
      await mcp.runtime.close("authentication-policy");
      await mcp.client.close();
      await pending;
      expect(mcp.session.closing).toBe(true);
      hold.resume(); await hold.pending;
      await vi.waitFor(() => expect(f.store.admissionSnapshot()).toMatchObject({ queuedCore: 0, coreActive: 0 }));
      expect(mutation).not.toHaveBeenCalled();
      expect((await f.run(() => f.store.getProject(mcp.project.id)))?.environment).toEqual({});
    } finally { hold.resume(); await hold.pending; await mcp.close(); await closeStrictProof(f); }
  });

  it.each(["commit", "rollback"] as const)("waits for provider %s and reads current authority after release", async outcome => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults), mcp = await protocol(f);
    const scope = await knowledgeScope(f, mcp.actor.principalId);
    let hold: ReturnType<typeof pauseProvisioning> | undefined;
    try {
      // D3-2b: the legacy listener lists only the eight remaining operations; the project reads are gone from it.
      // tools/list is itself an admitted protocol request (the SDK handler wrapper admits every request), so the
      // catalogue is read before the provider holds admission; only the two probes below queue behind it.
      const tools = (await mcp.client.listTools()).tools.map(tool => tool.name);
      expect(tools).toContain("knowledge_archive_project");
      for (const retired of ["knowledge_projects", "knowledge_project", "knowledge_tasks", "knowledge_create_task", "knowledge_attachment_policy", "knowledge_attachments"]) expect(tools).not.toContain(retired);
      hold = pauseProvisioning(f, faults, outcome);
      await hold.paused; let settled = false;
      const pending = mcp.client.callTool(archive(scope.granted.id, "granted-archive")).finally(() => { settled = true; });
      const hiddenPending = mcp.client.callTool(archive(scope.hidden.id, "hidden-archive"));
      await sleep(20); expect(settled).toBe(false);
      hold.resume(); expect(await hold.pending).toBe(outcome === "commit" ? "committed" : "provider_failed");
      const result = await pending;
      expect(result.isError).not.toBe(true);
      expect(JSON.parse(resultText(result))).toMatchObject({ value: { id: scope.granted.id, status: "archived", revision: 2 }, replayed: false });
      expect(await storedStatus(f, scope.granted.id)).toEqual({ status: "archived", revision: 2 });
      const hidden = await hiddenPending;
      expect(hidden.isError).toBe(true);
      expect(JSON.parse(resultText(hidden))).toEqual({ code: "knowledge_forbidden", error: "Knowledge access denied." });
      expect(JSON.stringify(hidden)).not.toContain(scope.hidden.name);
      expect(await storedStatus(f, scope.hidden.id)).toEqual({ status: "active", revision: 1 });
    } finally { hold?.resume(); await hold?.pending; await mcp.close(); await closeStrictProof(f); }
  });

  it("rejects a queued call after credential revocation, without exposing cached authority", async () => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults), mcp = await protocol(f);
    const scope = await knowledgeScope(f, mcp.actor.principalId);
    const hold = pauseProvisioning(f, faults, "rollback");
    try {
      await hold.paused;
      const revoke = f.run(() => revokeSeededToken(f.store, mcp.actor.credentialId));
      const pending = mcp.client.callTool(archive(scope.granted.id, "revoked-archive"));
      hold.resume(); await hold.pending; await revoke;
      const result = await pending;
      expect(result.isError).toBe(true);
      expect(JSON.parse(resultText(result))).toEqual({ code: "invalid_credential", error: "Knowledge access denied." });
      for (const value of [mcp.actor.principalId, mcp.actor.credentialId, scope.granted.id, scope.granted.name, scope.hidden.id]) expect(JSON.stringify(result)).not.toContain(value);
      expect(await storedStatus(f, scope.granted.id)).toEqual({ status: "active", revision: 1 });
    } finally { hold.resume(); await hold.pending; await mcp.close(); await closeStrictProof(f); }
  });

  it.each(["renew", "revoke", "expiry", "close"] as const)("handles automatic renewal queued behind provider: %s", async mode => {
    let now = Date.now();
    const faults: ProofFaultInjection = {}, f = await strictProof(faults, { admissionTimeoutMs: 80 }, () => new Date(now).toISOString()), mcp = await protocol(f, true, mode === "expiry" ? new Date(now + 1500).toISOString() : undefined);
    const claimResult = await mcp.client.callTool({ name: "claim_project", arguments: { projectId: mcp.project.id, worktreePath: f.root, reason: "strict fixture", idempotencyKey: "claim-once", ttlSeconds: 30, start: false } });
    expect(claimResult.isError, JSON.stringify(claimResult)).not.toBe(true);
    const before = await f.run(() => f.store.getActiveReservation(mcp.project.id));
    expect(before).not.toBeNull(); expect(mcp.session.claims.size).toBe(1);
    const hold = pauseProvisioning(f, faults, "rollback");
    let closed = false;
    try {
      await hold.paused; mcp.clock.advance(10_000);
      await vi.waitFor(() => expect(mcp.diagnostic).toHaveBeenCalledWith("mcp.claim_auto_renew_deferred", expect.objectContaining({ reason: "database-busy" })));
      expect(mcp.session.claims.size).toBe(1);
      let revoke: Promise<unknown> | undefined;
      if (mode === "revoke") revoke = f.run(() => revokeSeededToken(f.store, mcp.actor.credentialId));
      if (mode === "expiry") now += 2000;
      // The retried callback must recheck session and current authority after admission.
      mcp.clock.advance(1_000);
      await vi.waitFor(() => expect(f.store.admissionSnapshot().queuedCore).toBeGreaterThan(0));
      if (mode === "close") { await mcp.close(); closed = true; }
      hold.resume(); await hold.pending; await revoke;
      if (mode === "renew") {
        await vi.waitFor(() => expect(mcp.diagnostic).not.toHaveBeenCalledWith("mcp.claim_auto_renew_failed", expect.anything()));
        await vi.waitFor(() => expect(mcp.clock.timers.size).toBeGreaterThan(1));
        expect(mcp.session.claims.size).toBe(1);
      } else {
        if (mode === "revoke" || mode === "expiry") await vi.waitFor(() => expect(mcp.session.claims.size).toBe(0));
        const after = await f.run(() => f.store.getActiveReservation(mcp.project.id));
        expect(after?.expiresAt).toBe(before?.expiresAt);
      }
    } finally { hold.resume(); await hold.pending; if (!closed) await mcp.close(); await closeStrictProof(f); }
  });

  it("rechecks scoped authority after readiness re-admission and refuses a retained retry without repeating spawn", async () => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults), mcp = await protocol(f, true);
    const ready = gate(), entered = gate();
    const start = vi.spyOn(mcp.processes, "start").mockImplementation(async (project, path, beforeSpawn) => {
      expect(project.id).toBe(mcp.project.id); expect(path).toBe(f.root);
      beforeSpawn?.(); entered.open(); await f.store.admission.idle(() => ready.opened);
    });
    const claim = await mcp.client.callTool({ name: "claim_project", arguments: { projectId: mcp.project.id, worktreePath: f.root, reason: "readiness fixture", idempotencyKey: "claim", start: false } });
    expect(claim.isError).not.toBe(true);
    const reservationId = (await f.run(() => f.store.getActiveReservation(mcp.project.id)))!.id;
    const input = { name: "start_project", arguments: { projectId: mcp.project.id, reservationId, idempotencyKey: "start-once" } };
    const operation = mcp.client.callTool(input); await entered.opened;
    const hold = pauseProvisioning(f, faults, "rollback");
    try {
      await hold.paused;
      const revoked = f.run(() => revokeSeededToken(f.store, mcp.actor.credentialId));
      ready.open(); await sleep(20); expect(start).toHaveBeenCalledOnce();
      hold.resume(); await hold.pending; await revoked;
      const result = await operation;
      expect(result.isError).toBe(true); expect(JSON.stringify(result)).toContain("project_access_denied");
      expect((await mcp.client.callTool(input)).isError).toBe(true);
      expect(start).toHaveBeenCalledOnce();
    } finally { ready.open(); hold.resume(); await hold.pending; await operation; await mcp.close(); await closeStrictProof(f); }
  });

});
