// test-tier: heavy (durable SQLite stores)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ControlService } from "../control-service";
import { SystemGitWorktreeReader } from "../git-worktrees";
import { resolveAppPaths } from "../paths";
import { ProcessManager } from "../process-manager";
import { SqliteStateStore } from "../sqlite-store";
import { ownedFixtureDatabase } from "../unmanaged-sqlite-fixture";
import { AuthenticationRequestBudget } from "./authentication-request-budget";
import { activateCoordinationSessions } from "./coordination-activation";
import { initializeOperationRetention } from "./operation-retention";
import { buildOperationsRuntime, type OperationsRuntimeOptions } from "./operations-runtime";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
  vi.restoreAllMocks();
});

const registrationId = "registration-a";
const registration = { registrationId };
const main = { registrationId, worktreePath: "/code/main" };
const other = { registrationId, worktreePath: "/code/other" };
const presented = { bearers: [], providerSession: null, legacySecret: false, browserHeaders: false };
const shared = ["claim.acquire", "claim.renew", "claim.release", "runtime.start", "runtime.restart", "runtime.stop", "runtime.switch", "runtime.metrics"];
const human = ["claim.force_release", "runtime.force_stop"];

/** One strict controller store, with real session activation, retention, lifecycle and runner. No Git, probe or child process. */
async function fixture(configured = true) {
  const root = mkdtempSync(join(tmpdir(), "operations-runtime-lifecycle-"));
  const paths = resolveAppPaths(join(root, "data"), join(root, "state"));
  const store = new SqliteStateStore(paths.databasePath, undefined, { admission: "strict" });
  cleanup.push(async () => { await store.closeAfterDrain(); rmSync(root, { recursive: true, force: true }); });
  const clock = { now: Date.parse("2026-12-22T12:00:00.000Z") };
  const now = () => clock.now;
  const logs = { controller: vi.fn() };
  const time = new Date(now()).toISOString();
  await store.admission.run(() => {
    store.saveAuthenticationPolicy({ ...store.getAuthenticationPolicy(), mode: "open" }, "fixture", "fixture");
    store.setServerCapacitySettings({ enabled: true, limit: 1 });
    store.saveKnowledgeProject({ id: "project-a", name: "A", status: "active", revision: 1, createdAt: time, updatedAt: time }, "fixture");
    store.projectCreationWriter().attach("project-a", {
      id: registrationId, name: "A", repositoryPath: main.worktreePath, selectedWorktreePath: main.worktreePath, port: 4100,
      launchPreset: "node", godotWeb: null, executable: "node", args: ["server.js"],
    }, "fixture", time);
  });
  await activateCoordinationSessions(store, "open", now);
  const retention = await initializeOperationRetention({ store, now, logs });
  expect(retention).not.toBeNull();

  const git = new SystemGitWorktreeReader();
  const list = vi.spyOn(git, "listTrees").mockResolvedValue([main, other].map(({ worktreePath: path }) => ({
    path, head: "0".repeat(40), shortHead: "0000000", branch: null, detached: true, locked: false, prunable: false,
  })));
  const processes = new ProcessManager();
  const idle = processes.snapshot(registrationId);
  let snapshot = idle;
  vi.spyOn(processes, "snapshot").mockImplementation(() => snapshot);
  vi.spyOn(processes, "statusSummary").mockImplementation(() => ({
    phase: snapshot.phase, worktreePath: snapshot.worktreePath, startedAt: snapshot.startedAt, failureCode: null, ownsProcess: snapshot.pid !== null,
  }));
  const steps: string[] = [];
  vi.spyOn(processes, "start").mockImplementation(async (_project, worktreePath, beforeSpawn) => {
    await store.admission.idle(async () => undefined);
    beforeSpawn!();
    steps.push(`start ${worktreePath}`);
    snapshot = { ...idle, phase: "running", pid: 123, worktreePath, startedAt: new Date(now()).toISOString() };
  });
  vi.spyOn(processes, "stop").mockImplementation(async () => {
    steps.push("stop");
    await store.admission.idle(async () => undefined);
    snapshot = idle;
  });
  const service = new ControlService(store, git, processes, undefined, {
    resolve: () => ({ preset: "node", executable: "node", args: ["server.js"], portMethod: "environment",
      tls: { mode: "off", keyPath: null, certPath: null, caPath: null } }),
  });
  const changed = vi.fn();
  const options: OperationsRuntimeOptions = {
    store, activeMode: "open", now, logs, retention,
    listeners: { api: () => true, mcp: () => true, worker: () => true, unix: () => true },
    eligibility: { controllerEligible: () => true, providerSessionEligible: () => false },
    provider: null, requestBudget: new AuthenticationRequestBudget(16, 4),
    projectReads: { placement: processes, git },
    runtimeLifecycle: configured ? { service, git, processes, changed, portInUse: async () => false } : undefined,
  };
  const composition = buildOperationsRuntime(options);
  if (!composition.supported) throw new Error("expected supported runtime");
  const built = composition;
  type Presentation = Parameters<typeof built.mint>[4];

  /** One mint per request. Use the same buffered delivery as MCP on its listener. */
  async function call(id: string, input: object, presentation?: Presentation, key?: string, listener: "api" | "mcp" | "unix" = "api") {
    const operation = built.registry.get(id);
    if (!operation || (operation.kind !== "read" && operation.kind !== "mutation")) throw new Error(`unexpected operation ${id}`);
    const minted = await built.mint(listener, presented, null, {}, presentation);
    if (!minted.ok) throw new Error(`mint refused: ${minted.error.reason}`);
    try {
      if (operation.kind === "read") return await built.runner.run(operation, minted.context, input);
      const writes: object[] = [];
      const staged: object[] = [];
      const result = await built.runner.mutationRelease(operation, minted.context, input, {
        eligible: built.eligible, connected: () => true, deadline: now() + 60_000, idempotencyKey: key,
        stage: listener === "mcp" ? async value => { staged.push(structuredClone(value)); } : undefined,
        commit(value) { writes.push({ ok: true, value }); },
        refuse(error) { writes.push({ ok: false, error }); },
      });
      expect(result, id).toEqual({ status: "committed" });
      expect(writes, id).toHaveLength(1);
      if (listener === "mcp" && "value" in writes[0]) expect(staged).toEqual([writes[0].value]);
      return writes[0];
    } finally { minted.coordination?.release(); }
  }
  async function open(listener: "api" | "mcp" = "api") {
    const answer = await call("coordination.open", {}, { kind: "open" }, undefined, listener);
    expect(answer).toMatchObject({ ok: true, value: { secret: expect.any(String) } });
    return { kind: "active" as const, secret: (answer as { value: { secret: string } }).value.secret };
  }
  const slot = () => store.admission.run(() => store.claimSlots().readSlot(registrationId, now())!);
  const selected = () => store.admission.run(() => store.getProject(registrationId)!.selectedWorktreePath);
  return { store, clock, steps, list, changed, slot, selected, call, open, options, built };
}

describe("joint runtime and claim composition", () => {
  it("uses the same ten definitions in each mode and keeps both force operations off MCP", async () => {
    const { options } = await fixture(false);
    for (const activeMode of ["open", "token", "better-auth"]) {
      const built = buildOperationsRuntime({ ...options, activeMode });
      if (!built.supported) throw new Error("expected supported runtime");
      expect(built.registry.ids()).toHaveLength(69);
      for (const id of [...shared, ...human]) {
        expect(built.registry.availableOn(id, "api"), id).toBe(true);
        expect(built.registry.availableOn(id, "unix"), id).toBe(true);
        expect(built.registry.availableOn(id, "mcp"), id).toBe(shared.includes(id));
        expect(built.registry.availableOn(id, "worker"), id).toBe(false);
        expect(built.registry.availableOn(id, "offline"), id).toBe(false);
      }
    }
    expect(buildOperationsRuntime({ ...options, activeMode: "legacy" })).not.toHaveProperty("registry");
  });

  it("refuses an omitted lifecycle before discovery or a write, and an unreadable slot before an effect", async () => {
    const absent = await fixture(false);
    const session = await absent.open();
    const unavailable = { ok: false, error: { category: "unavailable", reason: "runtime_lifecycle_unavailable", effect: "not_started" } };
    expect(await absent.call("claim.acquire", main, session)).toMatchObject(unavailable);
    expect(await absent.call("runtime.start", main)).toMatchObject(unavailable);
    expect(await absent.call("runtime.force_stop", registration)).toMatchObject(unavailable);
    expect(await absent.call("runtime.metrics", {})).toMatchObject({ ok: false, error: { ...unavailable.error, effect: null } });
    expect(absent.list).not.toHaveBeenCalled();
    expect((await absent.slot()).claim).toBeNull();

    const configured = await fixture();
    const missing = { claimSlots: undefined } as unknown as SqliteStateStore;
    expect(() => buildOperationsRuntime({ ...configured.options, store: missing })).toThrow("Runtime lifecycle needs the claim slot store.");
    vi.spyOn(configured.store, "claimSlots").mockImplementation(() => { throw new Error("unreadable"); });
    expect(await configured.call("runtime.start", main)).toMatchObject({ ok: false, error: { category: "internal", effect: "not_started" } });
    expect(configured.steps).toEqual([]);
    expect(configured.list).not.toHaveBeenCalled();
  });

  it("keeps a claim through restart, switch and stop, then releases it without stopping the server", async () => {
    const f = await fixture();
    const holder = await f.open(), stranger = await f.open();
    const acquired = await f.call("claim.acquire", main, holder, "acquire-main");
    expect(acquired).toMatchObject({ ok: true, value: { ...main, claimId: expect.any(String) } });
    const first = (await f.slot()).claim!;
    const claim = { registrationId, claimId: first.claimId };
    expect(await f.call("claim.acquire", main, holder, "acquire-main")).toEqual(acquired);
    expect(f.changed).toHaveBeenCalledExactlyOnceWith(registrationId);
    expect(f.steps).toEqual([]);
    f.clock.now += 1_000;
    expect(await f.call("claim.renew", claim, holder)).toMatchObject({ ok: true, value: claim });
    expect((await f.slot()).claim!.expiresAt).toBe(first.expiresAt + 1_000);
    const held = { ok: false, error: { category: "claim_held", reason: "claim_held_by_another_session", effect: "not_started" } };
    expect(await f.call("runtime.start", main, stranger)).toMatchObject(held);
    expect(await f.call("runtime.start", main)).toMatchObject(held);
    const running = { ok: true, value: { outcome: "completed", runtime: { phase: "running" }, capacity: { used: 1 } } };
    expect(await f.call("runtime.start", main, holder)).toMatchObject(running);
    expect(await f.call("runtime.restart", registration, holder, "restart")).toMatchObject(running);
    expect(await f.call("runtime.restart", registration, holder, "restart")).toMatchObject(running);
    expect(f.steps).toEqual(["start /code/main", "stop", "start /code/main"]);
    const moved = await f.call("runtime.switch", other, holder, "switch");
    expect(moved).toMatchObject(running);
    expect(moved).not.toHaveProperty("value.claim");
    expect(await f.selected()).toBe(other.worktreePath);
    expect((await f.slot()).claim).toMatchObject({ ...claim, worktreePath: other.worktreePath, version: first.version + 1 });
    const actor = await f.store.admission.run(() => ownedFixtureDatabase(f.store).prepare(
      "SELECT actor FROM audit_events WHERE project_id=? AND event_type='claim.switched'",
    ).pluck().get(registrationId));
    expect(actor).toBe("installation");
    expect(await f.call("runtime.stop", registration, holder)).toMatchObject({ ok: true, value: { outcome: "completed", runtime: { phase: "stopped" } } });
    expect((await f.slot()).claim).toMatchObject(claim);
    expect(await f.call("runtime.start", other, holder)).toMatchObject(running);
    expect(await f.call("claim.release", claim, holder)).toMatchObject({ ok: true, value: claim });
    expect((await f.slot()).claim).toBeNull();
    expect(f.steps.at(-1)).toBe("start /code/other");
    expect(await f.call("runtime.metrics", {})).toMatchObject({ ok: true, value: { items: [{ registrationId }], nextCursor: null } });
    expect(await f.call("runtime.switch", main)).toMatchObject(running);
    expect((await f.slot()).claim).toBeNull();
  });

  it("rechecks the slot at exact expiry, refuses a reversed clock and never replays over a successor", async () => {
    const f = await fixture();
    const holder = await f.open("mcp");
    const input = { ...main, ttlSeconds: 30 };
    const acquire = () => f.call("claim.acquire", input, holder, "short-claim", "mcp");
    expect(await acquire()).toMatchObject({ ok: true });
    const first = (await f.slot()).claim!;
    const start = f.built.registry.get("runtime.start");
    if (start?.kind !== "mutation") throw new Error("missing runtime.start");
    const minted = await f.built.mint("api", presented, null, {});
    if (!minted.ok) throw new Error("expected installation");
    const run = () => f.built.runner.run(start, minted.context, other);
    f.clock.now = first.expiresAt - 1;
    expect(await run()).toMatchObject({ ok: false, error: { category: "claim_held", effect: "not_started" } });
    f.clock.now++;
    expect(await run()).toMatchObject({ ok: true, value: { outcome: "completed" } });
    f.clock.now--;
    expect(await run()).toMatchObject({ ok: false, error: { reason: "claim_slot_read_failed", effect: "not_started" } });
    f.clock.now++;
    expect(await f.call("claim.acquire", other, await f.open())).toMatchObject({ ok: true });
    const successor = (await f.slot()).claim!;
    expect(successor.claimId).not.toBe(first.claimId);
    expect(await acquire()).toMatchObject({ ok: false, error: { reason: "resource_changed" } });
    expect((await f.slot()).claim).toEqual(successor);
    expect(f.steps).toEqual(["start /code/other"]);
  });

  it("separates force stop from force release even when the holder used buffered MCP delivery", async () => {
    const f = await fixture();
    const holder = await f.open("mcp");
    const mcp = (id: string, input: object) => f.call(id, input, holder, undefined, "mcp");
    expect(await mcp("claim.acquire", main)).toMatchObject({ ok: true });
    const claim = { registrationId, claimId: (await f.slot()).claim!.claimId };
    expect(await mcp("runtime.start", main)).toMatchObject({ ok: true });
    const excluded = { ok: false, error: { reason: "operation_not_registered" } };
    expect(await mcp("claim.force_release", claim)).toMatchObject(excluded);
    expect(await mcp("runtime.force_stop", registration)).toMatchObject(excluded);
    expect(await f.call("runtime.force_stop", registration, undefined, "stop", "unix")).toMatchObject({ ok: true, value: { outcome: "completed" } });
    expect((await f.slot()).claim).toMatchObject(claim);
    expect(await mcp("runtime.start", main)).toMatchObject({ ok: true });
    expect(await f.call("claim.force_release", claim)).toMatchObject({ ok: true, value: claim });
    expect((await f.slot()).claim).toBeNull();
    expect(f.steps).toEqual(["start /code/main", "stop", "start /code/main"]);
  });
});
