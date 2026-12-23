import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createControllerServer } from "./http-server";
import { createMcpControllerServer } from "./mcp-http-server";
import { EventStream } from "./events";
import { DirectoryBrowser } from "./directory-browser";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildOperationsRuntime } from "./bootstrap/operations-runtime";
import { ControlService } from "./control-service";
import { SystemGitWorktreeReader } from "./git-worktrees";
import { nullLogWriter } from "./log-writer";
import type { RuntimeClaimPin, RuntimeEffectGate } from "./modules/runtime";
import { ProcessManager } from "./process-manager";
import { projectRegistrationFixture } from "./project-registration-fixture";
import { SqliteStateStore } from "./sqlite-store";
import { TestJobManager } from "./test-job-manager";
import { ProjectTestCommandResolver } from "./test-command";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
function fixture(godot = true) {
  const root = mkdtempSync(join(tmpdir(), "wtc-verification-only-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const repository = join(root, "repo"); mkdirSync(repository);
  execFileSync("git", ["init", "--quiet", repository]);
  if (godot) {
    writeFileSync(join(repository, "project.godot"), "config_version=5\n");
    mkdirSync(join(repository, "scripts"));
    writeFileSync(join(repository, "scripts/project.sh"), 'test "$1" = check || test "$1" = export-macos || exit 2\ntest -z "$WORKTREE_CONTROL_SERVER_URL" || exit 3\necho "verified $1"\n');
  } else writeFileSync(join(repository, "README"), "verification-only repository\n");
  execFileSync("git", ["-C", repository, "add", "."]);
  execFileSync("git", ["-C", repository, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--quiet", "-m", "fixture"]);
  const store = new SqliteStateStore(join(root, "state.sqlite3")); cleanup.push(() => store.close());
  const git = new SystemGitWorktreeReader();
  const processes = new ProcessManager(); cleanup.push(() => processes.stopAll());
  const start = vi.spyOn(processes, "start"), stop = vi.spyOn(processes, "stop");
  const manager = new TestJobManager(store, nullLogWriter); cleanup.push(() => manager.shutdown());
  const service = new ControlService(store, git, processes, undefined, undefined, undefined, undefined, new ProjectTestCommandResolver(), manager);
  store.setServerCapacitySettings({ enabled: true, limit: 1 });
  const registrations = projectRegistrationFixture({ build: buildOperationsRuntime, store, service, git });
  // The runtime effects of `runtime.*` (D3-5), as bootstrap's `runtimeLifecycle` builds them from this service.
  const portInUse = vi.fn(async () => false);
  const effects = service.runtimeEffects({ git, processes, portInUse });
  return { root, repository, store, service, start, stop, processes, registrations, effects, portInUse };
}

/** An empty slot as the definitions pin it. */
const emptyPin = (registrationId: string): RuntimeClaimPin => ({ registrationId, version: 0, claimId: null, holder: null, worktreePath: null });
/** A gate whose every decision fails the test: an effect that refuses before its commit point never calls one. */
const unreachedGate = (): RuntimeEffectGate & { calls: string[] } => {
  const calls: string[] = [];
  const reached = (name: string) => { calls.push(name); throw new Error(`The effect reached ${name} before its refusal.`); };
  return { calls, signal: undefined, commit: async () => reached("commit"), recheck: async () => reached("recheck"),
    decideNow: () => reached("decideNow"), slotSwitched: () => reached("slotSwitched") };
};
/** A live coordination-session claim on the registration through the store's claim slot writer: the only claim issuer at schema 61. */
const sessionClaim = (f: ReturnType<typeof fixture>, registrationId: string) => {
  const claimed = f.store.claimSlots().acquire({ registrationId, claimId: randomUUID(), worktreePath: f.repository, reason: null,
    holder: { id: randomUUID(), generation: 1, binding: { kind: "credential", path: "agent_token", credentialId: randomUUID(), generation: 1 } },
    ttlMs: 600_000, now: Date.now() });
  if (claimed.outcome !== "acquired") throw new Error(`Fixture claim refused: ${claimed.outcome}`);
  return claimed.claim;
};

describe("verification-only application workflow", () => {
  it.each([true, false])("registers %s and refuses runtime and TLS before ownership/capacity effects", async godot => {
    const f = fixture(godot);
    const project = { id: await f.registrations.register("Verification", { repositoryPath: f.repository, port: 3210, launchPreset: godot ? "auto" : "none" }) };
    expect(f.store.getProject(project.id)).toMatchObject({ launchPreset: "none", executable: "", args: [], tlsMode: "off" });
    // Registration selects the repository's own worktree; no refused effect below may change the selection.
    const selected = f.store.getProject(project.id)?.selectedWorktreePath;
    expect(selected).toBe(f.repository);
    // The effects of runtime.start, restart and switch refuse before their commit point: no decision, Git, port probe,
    // capacity, selection or process step (D3-5). A stop of a server that is not running is a no-op that touched nothing.
    const refusal = { category: "conflict", reason: "no_managed_server" };
    for (const [action, run] of [
      ["start", (gate: RuntimeEffectGate) => f.effects.start({ registrationId: project.id, worktreePath: f.repository, pin: emptyPin(project.id) }, gate)],
      ["restart", (gate: RuntimeEffectGate) => f.effects.restart({ registrationId: project.id, pin: emptyPin(project.id) }, gate)],
      ["switch", (gate: RuntimeEffectGate) => f.effects.switch({ registrationId: project.id, worktreePath: f.repository, pin: emptyPin(project.id) }, gate)],
    ] as const) {
      const gate = unreachedGate();
      await expect(run(gate), action).rejects.toMatchObject(refusal);
      expect(gate.calls, action).toEqual([]);
    }
    for (const [action, run] of [
      ["stop", (gate: RuntimeEffectGate) => f.effects.stop({ registrationId: project.id, pin: emptyPin(project.id) }, gate)],
      ["force_stop", (gate: RuntimeEffectGate) => f.effects.forceStop({ registrationId: project.id }, gate)],
    ] as const) {
      const gate = unreachedGate();
      expect(await run(gate), action).toMatchObject({ action, outcome: "noop", error: null, stopped: false, spawned: false, occupiesCapacity: false });
      expect(gate.calls, action).toEqual([]);
    }
    expect(f.portInUse).not.toHaveBeenCalled();
    await expect(f.service.setProjectTls(project.id, { mode: "generated", keyPath: null, certPath: null, caPath: null })).rejects.toThrow("no managed server");
    expect(f.store.claimSlots().readSlot(project.id, Date.now())?.claim ?? null).toBeNull();
    expect(f.store.getProject(project.id)?.selectedWorktreePath).toBe(selected);
    expect(f.service.serverCapacity()).toMatchObject({ used: 0, available: 1, holders: [] });
    expect(f.start).not.toHaveBeenCalled(); expect(f.stop).not.toHaveBeenCalled();
    await expect(f.processes.start(f.store.getProject(project.id)!, f.repository)).rejects.toThrow("no managed server");
    // A live session claim on the registration changes nothing: the same refusal before any decision or capacity.
    const claim = sessionClaim(f, project.id);
    const pin: RuntimeClaimPin = { registrationId: project.id, version: claim.version, claimId: claim.claimId, holder: claim.holder, worktreePath: claim.worktreePath };
    for (const run of [
      (gate: RuntimeEffectGate) => f.effects.start({ registrationId: project.id, worktreePath: f.repository, pin }, gate),
      (gate: RuntimeEffectGate) => f.effects.restart({ registrationId: project.id, pin }, gate),
    ]) {
      const gate = unreachedGate();
      await expect(run(gate)).rejects.toMatchObject(refusal);
      expect(gate.calls).toEqual([]);
    }
    expect(f.service.serverCapacity()).toMatchObject({ used: 0, available: 1, holders: [] });
    expect(f.store.getProject(project.id)?.selectedWorktreePath).toBe(selected);
    expect(f.start).toHaveBeenCalledTimes(1); // The direct defensive start above refused before spawn.
    expect(f.stop).not.toHaveBeenCalled();
  });

  it("runs both Godot presets without a runtime claim and retains terminal source, history and metrics", async () => {
    const f = fixture();
    const project = { id: await f.registrations.register("Godot", { repositoryPath: f.repository, port: 3210 }) };
    const snapshot = await f.service.projectSnapshot(project.id);
    expect(snapshot.testPresets[0].presets.map(p => [p.id, p.profile])).toEqual([["godot:check", "tooling"], ["godot:export-macos", "tooling"]]);
    const actor = { owner: "agent:mcp:verify" };
    for (const preset of ["godot:check", "godot:export-macos"]) {
      const run = await f.service.enqueueTest(project.id, f.repository, preset, actor, preset);
      expect((await f.service.enqueueTest(project.id, f.repository, preset, actor, preset)).id).toBe(run.id);
      await vi.waitFor(() => expect(f.service.testRun(run.id).phase).toBe("passed"));
      expect(f.service.testRun(run.id)).toMatchObject({ adapter: "godot", executable: "bash", source: { attribution: "observed_match", processOutcome: "passed" }, environmentProfile: "tooling", telemetry: { cleanup: "confirmed" } });
    }
    const filter = { projectId: project.id, from: new Date(Date.now() - 60_000).toISOString(), to: new Date(Date.now() + 60_000).toISOString() };
    const history = f.service.listTestHistory(filter);
    expect(history.items).toHaveLength(2);
    expect(history.items.every(item => item.summary.presetId.startsWith("godot:"))).toBe(true);
    expect(f.service.testMetrics(filter).selection.matched).toBe(2);
    expect(f.store.getActiveReservation(project.id)).toBeNull();
    expect(f.service.serverCapacity().used).toBe(0);
    expect(f.start).not.toHaveBeenCalled(); expect(f.stop).not.toHaveBeenCalled();
    // A session claim still protects worktree isolation even when there is no runtime: no legacy requester bridges to it (D3-5).
    sessionClaim(f, project.id);
    await expect(f.service.enqueueTest(project.id, f.repository, "godot:check", actor, "claimed")).rejects.toThrow();
    expect(f.service.listTestHistory(filter).items).toHaveLength(2);
  });
});


describe("verification-only HTTP/MCP handlers", () => {
  it("keeps the retired claim and runtime routes and tools closed while queueing Godot through the real MCP handlers", async () => {
    const f = fixture();
    const http = createControllerServer({ service: f.service, directoryBrowser: new DirectoryBrowser(f.root), events: new EventStream(), webRoot: f.root, host: "127.0.0.1", port: 0, accessToken: "fixture-token",
      mcpStatus: () => ({ phase: "running", endpoint: null, transport: "streamable-http", network: "loopback", authentication: "bearer", activeSessions: 0 }) });
    const mcp = createMcpControllerServer({ service: f.service, port: 0, accessToken: "fixture-token" });
    for (const controller of [http, mcp]) {
      cleanup.push(() => controller.close());
      await new Promise<void>(resolve => controller.server.listen(0, "127.0.0.1", resolve));
    }
    const base = `http://127.0.0.1:${(http.server.address() as AddressInfo).port}`;
    const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", "X-Worktree-Control-Token": "fixture-token" }, body: JSON.stringify(body) });
    await f.registrations.register("Godot", { repositoryPath: f.repository, port: 3210, launchPreset: "none" });
    const project = f.store.listProjects()[0];
    // The legacy claim and runtime routes were retired with the joint cutover (D3-4/D3-5): a terminal 404 before any handler.
    for (const [path, body] of [[`/api/projects/${project.id}/operation`, { operation: "start", worktreePath: f.repository }],
      [`/api/projects/${project.id}/reservation`, { action: "acquire", worktreePath: f.repository }],
      ["/api/runtime/mutate", { operation: "claim", projectId: project.id, worktreePath: f.repository }]] as const) {
      const retired = await post(path, body);
      expect(retired.status, path).toBe(404); expect(await retired.json(), path).toEqual({ code: "not_found" });
    }
    const tls = await post(`/api/projects/${project.id}/tls`, { mode: "generated", keyPath: null, certPath: null, caPath: null });
    expect(tls.status).toBe(400); expect(await tls.json()).toMatchObject({ error: expect.stringContaining("no managed server") });
    const client = new Client({ name: "godot-fixture", version: "1" }); cleanup.push(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(mcp.server.address() as AddressInfo).port}/mcp`), { requestInit: { headers: { Authorization: "Bearer fixture-token" } } }));
    const names = (await client.listTools()).tools.map(tool => tool.name);
    for (const name of ["claim_project", "renew_project_claim", "release_project_claim", "start_project", "restart_project", "stop_project"]) {
      expect(names).not.toContain(name);
      const retired = await client.callTool({ name, arguments: { projectId: project.id, worktreePath: f.repository, reason: "fixture", idempotencyKey: "no-server-claim" } });
      expect(retired).toMatchObject({ isError: true, content: [{ type: "text", text: `MCP error -32602: Tool ${name} not found` }] });
    }
    expect(f.store.claimSlots().readSlot(project.id, Date.now())?.claim ?? null).toBeNull();
    const presets = await client.callTool({ name: "list_test_presets", arguments: { projectId: project.id } });
    expect(JSON.stringify(presets.content)).toContain("godot:export-macos");
    const result = await client.callTool({ name: "run_test", arguments: { projectId: project.id, worktreePath: f.repository, presetId: "godot:check", idempotencyKey: "godot-run" } });
    expect(result.isError).not.toBe(true);
    const run = JSON.parse((result.content as Array<{ text: string }>)[0].text);
    await vi.waitFor(() => expect(f.service.testRun(run.id).phase).toBe("passed"));
    const terminal = await client.callTool({ name: "get_test_run", arguments: { runId: run.id } });
    expect(JSON.parse((terminal.content as Array<{ text: string }>)[0].text)).toMatchObject({ adapter: "godot", phase: "passed", source: { attribution: "observed_match", processOutcome: "passed" } });
    expect(f.service.serverCapacity().used).toBe(0);
    expect(f.start).not.toHaveBeenCalled(); expect(f.stop).not.toHaveBeenCalled();
  });
});
