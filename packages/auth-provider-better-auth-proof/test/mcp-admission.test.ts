import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ControlService } from "@/server/control-service";
import { ProcessManager } from "@/server/process-manager";
import { McpRuntime } from "@/server/transports/mcp/mcp-runtime";
import { McpSessionGovernor, type GovernedMcpSession, type McpSessionClock } from "@/server/modules/mcp-sessions";
import { AuthenticationService } from "@/server/modules/authentication";
import type { ControllerAuthentication } from "@/server/modules/identity";
import type { ProofFaultInjection } from "../src/index";
import { cleanupStrictRoots, closeStrictProof, pauseProvisioning, sleep, strictProof, type StrictProof } from "./strict-fixture";
import { revokeSeededToken, seedAgentWithToken, seedScopedRuntimeAgent } from "./account-seeds";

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
  const project = await f.run(() => {
    const added = f.store.addProject({ name: "MCP fixture", repositoryPath: f.root, port: 3894, executable: "", args: [], launchPreset: "node" });
    f.store.saveProjectEnvironmentProfile(added.id, { name: PROBE_PROFILE, environment: {} }, "test");
    return added;
  });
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
      const issued = seedScopedRuntimeAgent(f.store, project.id, ["projects:read", "profiles:select"], f.human.principalId, "MCP fixture", expiresAt ?? null);
      return f.identity.authenticateBearer(issued.token);
    }
    return f.identity.authenticateBearer(seedAgentWithToken(f.store, "MCP fixture").token);
  });
  const worktree = { path: f.root, head: "a".repeat(40), shortHead: "aaaaaaa", branch: "main", detached: false, locked: false, prunable: false, dirty: false };
  const processes = new ProcessManager();
  const service = new ControlService(f.store, { list: async () => [worktree] } as never, processes, undefined, { resolve: () => ({ preset: "node", executable: "node", args: [], portMethod: "environment", tls: { mode: "off", keyPath: null, certPath: null, caPath: null } }) }, undefined, undefined, undefined, undefined, undefined,
    // The retired Knowledge application slot (D3-3b): the legacy /mcp Knowledge tools are gone.
    undefined, undefined, f.identity);
  const runtime = new McpRuntime(service, diagnostic, undefined, governor);
  const admitted = governor.admit(`principal:${actor.credentialId}`);
  if (!admitted.admitted) throw new Error("fixture session refused");
  // Match HTTP initialization's bounded admission for capability registration;
  // use the actual session factory and replace only the wire.
  // No admission is added around calls: the production SDK handler wrapper must supply it.
  const session = await f.run(() => (runtime as unknown as { createSession(auth: ControllerAuthentication, governed: GovernedMcpSession): {
    server: McpServer; owner: string; closing: boolean; transport: { close(): Promise<void> };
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
 * The retired legacy claim and runtime tools (D3-4/D3-5). Claims and the
 * managed server moved to `/mcp/operations`; this listener lists none of them.
 */
const RETIRED_CLAIM_RUNTIME_TOOLS = ["claim_project", "start_project", "restart_project", "stop_project", "renew_project_claim", "release_project_claim"];
/** A profile besides "default": selecting it is the probe's one visible effect. */
const PROBE_PROFILE = "staging";
/**
 * A second registered project the scoped agent holds no grant on. The legacy
 * claim tools these probes used (`claim_project`) were retired in D3-4/D3-5.
 * `select_environment_profile` takes their place: it authenticates the
 * credential again and checks the scoped `profiles:select` grant on the named
 * project inside the admitted call, before it writes anything, so it is the
 * probe of current authority after a provider wait, and its one effect (the
 * selected profile) shows whether it ran. No claim is live, so none is needed.
 */
async function hiddenProject(f: StrictProof) {
  return f.run(() => {
    const hidden = f.store.addProject({ name: "Hidden strict project", repositoryPath: join(f.root, "hidden"), port: 3895, executable: "", args: [], launchPreset: "node" });
    f.store.saveProjectEnvironmentProfile(hidden.id, { name: PROBE_PROFILE, environment: {} }, "test");
    return hidden;
  });
}
const select = async (f: StrictProof, projectId: string, idempotencyKey: string) => ({ name: "select_environment_profile",
  arguments: { projectId, name: PROBE_PROFILE, expectedRevision: (await f.run(() => f.store.getProjectConfigurationRevision(projectId))) ?? 0, idempotencyKey } });
const selected = (f: StrictProof, projectId: string) => f.run(() => f.store.getProject(projectId)?.selectedEnvironmentProfile === PROBE_PROFILE);
describe("strict in-memory MCP protocol admission", () => {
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
    const faults: ProofFaultInjection = {}, f = await strictProof(faults), mcp = await protocol(f, true);
    const hidden = await hiddenProject(f);
    let hold: ReturnType<typeof pauseProvisioning> | undefined;
    try {
      // tools/list is itself an admitted protocol request (the SDK handler wrapper admits every request), so the
      // catalogue is read before the provider holds admission; only the two probes below queue behind it.
      const tools = (await mcp.client.listTools()).tools.map(tool => tool.name);
      expect(tools).toContain("select_environment_profile");
      for (const name of RETIRED_CLAIM_RUNTIME_TOOLS) expect(tools).not.toContain(name);
      expect(tools.filter(name => name.startsWith("knowledge_"))).toEqual([]);
      const granted = await select(f, mcp.project.id, "granted-select"), concealed = await select(f, hidden.id, "hidden-select");
      hold = pauseProvisioning(f, faults, outcome);
      await hold.paused; let settled = false;
      const pending = mcp.client.callTool(granted).finally(() => { settled = true; });
      const hiddenPending = mcp.client.callTool(concealed);
      await sleep(20); expect(settled).toBe(false);
      hold.resume(); expect(await hold.pending).toBe(outcome === "commit" ? "committed" : "provider_failed");
      const result = await pending;
      expect(result.isError, JSON.stringify(result)).not.toBe(true);
      expect(await selected(f, mcp.project.id)).toBe(true);
      const refused = await hiddenPending;
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused)).not.toContain(hidden.name);
      expect(await selected(f, hidden.id)).toBe(false);
    } finally { hold?.resume(); await hold?.pending; await mcp.close(); await closeStrictProof(f); }
  });

  it("rejects a queued call after credential revocation, without exposing cached authority", async () => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults), mcp = await protocol(f, true);
    const probe = await select(f, mcp.project.id, "revoked-select");
    const hold = pauseProvisioning(f, faults, "rollback");
    try {
      await hold.paused;
      const revoke = f.run(() => revokeSeededToken(f.store, mcp.actor.credentialId));
      const pending = mcp.client.callTool(probe);
      hold.resume(); await hold.pending; await revoke;
      const result = await pending;
      expect(result.isError).toBe(true);
      for (const value of [mcp.actor.principalId, mcp.actor.credentialId, mcp.project.name]) expect(JSON.stringify(result)).not.toContain(value);
      expect(await selected(f, mcp.project.id)).toBe(false);
    } finally { hold.resume(); await hold.pending; await mcp.close(); await closeStrictProof(f); }
  });

});
