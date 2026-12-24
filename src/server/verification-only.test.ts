// test-tier: heavy (child processes, network listeners, durable SQLite stores)
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createControllerServer } from "./http-server";
import { createMcpControllerServer } from "./mcp-http-server";
import { EventStream } from "./events";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildOperationsRuntime } from "./bootstrap/operations-runtime";
import { testRunPorts } from "./bootstrap/test-runs";
import { ControlService } from "./control-service";
import { SystemGitWorktreeReader } from "./git-worktrees";
import { nullLogWriter } from "./log-writer";
import { ProjectLifecycle } from "./modules/lifecycle";
import { knowledgeFixture } from "./modules/operations/knowledge-writes-fixture";
import type { RuntimeClaimPin, RuntimeEffectGate } from "./modules/runtime";
import { ProcessManager } from "./process-manager";
import { projectRegistrationFixture } from "./project-registration-fixture";
import { SqliteStateStore } from "./sqlite-store";
import { TestJobManager } from "./test-job-manager";
import { ProjectTestCommandResolver } from "./test-command";
import { released, testRunTransports } from "./transports/test-run-transports-fixture";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
const godotFiles = {
  "project.godot": "config_version=5\n",
  "scripts/project.sh": 'test "$1" = check || test "$1" = export-macos || exit 2\ntest -z "$WORKTREE_CONTROL_SERVER_URL" || exit 3\necho "verified $1"\n',
};
function fixture(godot = true) {
  const root = mkdtempSync(join(tmpdir(), "wtc-verification-only-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const repository = join(root, "repo"); mkdirSync(repository);
  execFileSync("git", ["init", "--quiet", repository]);
  if (godot) {
    mkdirSync(join(repository, "scripts"));
    for (const [name, content] of Object.entries(godotFiles)) writeFileSync(join(repository, name), content);
  } else writeFileSync(join(repository, "README"), "verification-only repository\n");
  execFileSync("git", ["-C", repository, "add", "."]);
  execFileSync("git", ["-C", repository, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--quiet", "-m", "fixture"]);
  const store = new SqliteStateStore(join(root, "state.sqlite3")); cleanup.push(() => store.close());
  const git = new SystemGitWorktreeReader();
  const processes = new ProcessManager(); cleanup.push(() => processes.stopAll());
  const start = vi.spyOn(processes, "start"), stop = vi.spyOn(processes, "stop");
  const manager = new TestJobManager(store, nullLogWriter); cleanup.push(() => manager.shutdown());
  const lifecycle = new ProjectLifecycle(store, processes);
  const service = new ControlService(store, git, processes, undefined, undefined, undefined, undefined, new ProjectTestCommandResolver(), manager, lifecycle);
  store.setServerCapacitySettings({ enabled: true, limit: 1 });
  const registrations = projectRegistrationFixture({ build: buildOperationsRuntime, store, service, git });
  // The runtime effects of `runtime.*` (D3-5), as bootstrap's `runtimeLifecycle` builds them from this service.
  const portInUse = vi.fn(async () => false);
  const effects = service.runtimeEffects({ git, processes, portInUse });
  return { root, repository, store, service, capacity: () => lifecycle.capacityStatusCompact(), start, stop, processes, registrations, effects, portInUse };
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
  it.each([true, false])("registers %s and refuses runtime before ownership/capacity effects", async godot => {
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
    expect(f.store.claimSlots().readSlot(project.id, Date.now())?.claim ?? null).toBeNull();
    expect(f.store.getProject(project.id)?.selectedWorktreePath).toBe(selected);
    expect(f.capacity()).toMatchObject({ used: 0, available: 1, holders: [] });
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
    expect(f.capacity()).toMatchObject({ used: 0, available: 1, holders: [] });
    expect(f.store.getProject(project.id)?.selectedWorktreePath).toBe(selected);
    expect(f.start).toHaveBeenCalledTimes(1); // The direct defensive start above refused before spawn.
    expect(f.stop).not.toHaveBeenCalled();
  });

  it("runs both Godot presets through test_run.enqueue without a runtime claim and retains terminal source, history and metrics", async () => {
    const f = await knowledgeFixture("token"); cleanup.push(() => f.cleanup());
    const w = await testRunTransports(f, { build: buildOperationsRuntime, ports: testRunPorts, defer: close => { cleanup.push(async () => { await close(); }); },
      files: godotFiles, commands: new ProjectTestCommandResolver() });
    const start = vi.spyOn(w.processes, "start"), stop = vi.spyOn(w.processes, "stop");
    const caller = await w.open("mcp", f.installationSecret);
    for (const presetId of ["godot:check", "godot:export-macos"]) {
      const queued = released(await caller.call("test_run.enqueue", w.input(presetId), presetId));
      expect(released(await caller.call("test_run.enqueue", w.input(presetId), presetId)).runId).toBe(queued.runId);
      expect(await w.finished(queued.runId)).toMatchObject({ phase: "passed", adapter: "godot", executable: "bash", environmentProfile: "tooling", telemetry: { cleanup: "confirmed" } });
      expect(released(await caller.call("test_run.read", { runId: queued.runId }))).toMatchObject({
        presetId, phase: "passed", exitCode: 0, releaseSafe: true, source: { attribution: "observed_match", processOutcome: "passed" } });
      expect(released(await caller.call("test_run.logs", { runId: queued.runId })).lines).toContain(`verified ${presetId.slice("godot:".length)}`);
    }
    const filter = { registrationId: w.registrationId, from: new Date(Date.now() - 60_000).toISOString(), to: new Date(Date.now() + 60_000).toISOString() };
    const history = released(await caller.call("test_run.history_list", filter));
    expect(history.items.map(item => item.summary.presetId).sort()).toEqual(["godot:check", "godot:export-macos"]);
    expect(released(await caller.call("test_run.metrics", filter)).selection.matched).toBe(2);
    expect(await f.admitted(() => f.store.claimSlots().readSlot(w.registrationId, f.clock.now)?.claim ?? null)).toBeNull();
    // Another session's claim still protects worktree isolation even when there is no runtime.
    const other = await w.open("mcp", f.installationSecret);
    released(await other.invoke("claim.acquire", { registrationId: w.registrationId, worktreePath: w.repository }));
    expect(await caller.call("test_run.enqueue", w.input("godot:check"), "claimed")).toMatchObject({ ok: false, error: { category: "claim_held", reason: "claim_held_by_another_session" } });
    expect(await w.runs()).toHaveLength(2);
    expect(start).not.toHaveBeenCalled(); expect(stop).not.toHaveBeenCalled();
  });
});


describe("verification-only HTTP/MCP handlers", () => {
  it("keeps the retired claim, runtime and test routes and tools closed", async () => {
    const f = fixture();
    const http = createControllerServer({ service: f.service, events: new EventStream(), webRoot: f.root, host: "127.0.0.1", port: 0, accessToken: "fixture-token",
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
      [`/api/projects/${project.id}/tests`, { worktreePath: f.repository, presetId: "godot:check" }], ["/api/runtime/tests", { operation: "enqueue" }],
      ["/api/runtime/mutate", { operation: "claim", projectId: project.id, worktreePath: f.repository }]] as const) {
      const retired = await post(path, body);
      expect(retired.status, path).toBe(404); expect(await retired.json(), path).toEqual({ code: "not_found" });
    }
    for (const path of ["godot-web", "godot-web/rebuild", "storage/refresh", "storage/cache"]) expect((await post(`/api/projects/${project.id}/${path}`, {})).status, path).toBe(404);
    const tls = await post(`/api/projects/${project.id}/tls`, { mode: "generated", keyPath: null, certPath: null, caPath: null });
    expect(tls.status).toBe(404); expect(await tls.json()).toEqual({ code: "not_found" });
    const client = new Client({ name: "godot-fixture", version: "1" }); cleanup.push(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(mcp.server.address() as AddressInfo).port}/mcp`), { requestInit: { headers: { Authorization: "Bearer fixture-token" } } }));
    const names = (await client.listTools()).tools.map(tool => tool.name);
    for (const name of ["list_test_presets", "run_test", "get_test_run", "cancel_test_run", "wait_for_status_change", "claim_project", "renew_project_claim", "release_project_claim", "start_project", "restart_project", "stop_project",
      "configure_godot_web", "get_web_export_status", "rebuild_web_export"]) {
      expect(names).not.toContain(name);
      const retired = await client.callTool({ name, arguments: { projectId: project.id, worktreePath: f.repository, reason: "fixture", idempotencyKey: "no-server-claim" } });
      expect(retired).toMatchObject({ isError: true, content: [{ type: "text", text: `MCP error -32602: Tool ${name} not found` }] });
    }
    expect(f.store.claimSlots().readSlot(project.id, Date.now())?.claim ?? null).toBeNull();
    expect(f.store.listTestRuns()).toEqual([]);
    expect(f.capacity().used).toBe(0);
    expect(f.start).not.toHaveBeenCalled(); expect(f.stop).not.toHaveBeenCalled();
  });
});
