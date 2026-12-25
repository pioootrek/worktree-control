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
async function fixture(configured = true, configuration?: OperationsRuntimeOptions["configuration"]) {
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
    projectReads: { placement: processes, git }, configuration,
    runtimeLifecycle: configured ? { service, git, processes, changed, portInUse: async () => false } : undefined,
  };
  const composition = buildOperationsRuntime(options);
  if (!composition.supported) throw new Error("expected supported runtime");
  const built = composition;
  type Presentation = Parameters<typeof built.mint>[4];

  /** One mint per request. Use the same buffered delivery as MCP on its listener. */
  async function call(id: string, input: object, presentation?: Presentation, key?: string, listener: "api" | "mcp" | "unix" = "api") {
    const operation = built.registry.get(id);
    if (!operation || operation.kind === "stream") throw new Error(`unexpected operation ${id}`);
    const minted = await built.mint(listener, presented, null, {}, presentation);
    if (!minted.ok) throw new Error(`mint refused: ${minted.error.reason}`);
    try {
      if (operation.kind !== "mutation") return await built.runner.run(operation, minted.context, input);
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
      expect(built.registry.ids()).toHaveLength(128);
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
    expect(await absent.call("config.environment_structure_set", { ...registration, variableNames: [] })).toMatchObject(unavailable);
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

describe("configuration on the registration lifecycle", () => {
  const variableNames = ["TOKEN"];
  const structure = { ...registration, variableNames };
  const secret = "synthetic_value_7";
  const values = { ...registration, values: { TOKEN: secret } };
  const conflict = (reason: string) => ({ ok: false, error: { category: "conflict", effect: "not_started", reason } });
  const sample = { id: "node:test", name: "test", adapter: "node" as const, timeoutMs: 2000 };
  const testCommands = { discover: () => [sample] };
  const timeout = { ...other, presetId: sample.id, timeoutMs: 4000, expectedRevision: 0 };

  it("refuses a stale structure before it can drop another session's new variable and value", async () => {
    const f = await fixture(true);
    const editor = await f.open(), writer = await f.open();
    const profile = { ...registration, name: "default" };
    expect(await f.call("config.read", registration, editor)).toMatchObject({ ok: true, value: { revision: 0, variableNames: [] } });
    expect(await f.call("profile.structure_save", { ...profile, variableNames, expectedRevision: 0 }, writer)).toMatchObject({ ok: true });
    expect(await f.call("profile.values_set", { ...profile, values: values.values }, writer)).toMatchObject({ ok: true });
    expect(await f.call("profile.structure_save", { ...profile, variableNames: ["OTHER"], expectedRevision: 0 }, editor))
      .toMatchObject(conflict("revision_conflict"));
    expect(await f.call("config.environment_structure_set", { ...registration, variableNames: [], expectedRevision: 0 }, editor))
      .toMatchObject(conflict("revision_conflict"));
    expect(await f.call("test_profile.structure_save", { ...structure, name: "integration", expectedRevision: 0 }, editor))
      .toMatchObject(conflict("revision_conflict"));
    expect(await f.call("profile.values_read", profile, editor)).toMatchObject({ ok: true, value: { revision: 2, values: values.values } });
  });

  it("does not apply an active-environment edit to a profile selected since the read", async () => {
    const f = await fixture(true);
    const editor = await f.open(), selector = await f.open();
    expect(await f.call("config.environment_structure_set", structure, editor)).toMatchObject({ ok: true });
    expect(await f.call("profile.structure_save", { ...structure, name: "other" }, selector)).toMatchObject({ ok: true });
    expect(await f.call("config.environment_values_set", { ...values, expectedRevision: 2 }, editor)).toMatchObject({ ok: true });
    expect(await f.call("config.environment_values_read", registration, editor))
      .toMatchObject({ ok: true, value: { revision: 3, values: values.values } });
    expect(await f.call("profile.select", { ...registration, name: "other", expectedRevision: 3 }, selector)).toMatchObject({ ok: true });
    expect(await f.call("config.environment_values_set", { ...registration, values: { TOKEN: "edited" }, expectedRevision: 3 }, editor))
      .toMatchObject(conflict("revision_conflict"));
    const active = await f.call("config.environment_values_read", registration, editor);
    expect(active).toMatchObject({ ok: true, value: { revision: 4 } });
    expect(active).toHaveProperty("value.values", {});
    expect(await f.call("profile.values_read", { ...registration, name: "default" }, editor))
      .toMatchObject({ ok: true, value: { revision: 4, values: values.values } });
  });

  it("uses the holder's exact worktree and never repeats a retained write or releases it after a claim change", async () => {
    const changed = vi.fn();
    const f = await fixture(true, { changed, testCommands });
    const holder = await f.open(), stranger = await f.open();
    expect(await f.call("claim.acquire", main, holder)).toMatchObject({ ok: true });
    for (const session of [holder, stranger]) {
      expect(await f.call("test_preset.list", registration, session)).toMatchObject({ ok: true, value: { worktrees: [
        { worktreePath: main.worktreePath, presets: [{ enqueueable: session === holder }] },
        { worktreePath: other.worktreePath, presets: [{ enqueueable: false }] },
      ] } });
    }
    const held = { ok: false, error: { category: "claim_held", reason: "claim_held_by_another_session", effect: "not_started" } };
    expect(await f.call("config.environment_structure_set", structure, stranger)).toMatchObject(held);
    expect(await f.call("preset.timeout_set", timeout, holder)).toMatchObject(conflict("claim_worktree_mismatch"));
    expect(await f.call("config.environment_structure_set", structure, holder)).toMatchObject({ ok: true, value: { revision: 1 } });
    const save = () => f.call("config.environment_values_set", values, holder, "literal");
    const saved = await save();
    expect(saved).toEqual({ ok: true, value: { ...registration, revision: 2, name: "default", variableNames } });
    expect(await save()).toEqual(saved);
    expect(changed).toHaveBeenCalledTimes(2);
    expect(await f.call("config.environment_values_set", values, stranger, "literal")).toMatchObject(held);
    const retained = await f.store.admission.run(() => ownedFixtureDatabase(f.store).prepare(
      "SELECT * FROM operation_idempotency WHERE idempotency_key='literal'",
    ).get());
    expect(retained).toMatchObject({ state: "completed", fingerprint: expect.stringMatching(/^hmac-sha256:v1:/) });
    expect(JSON.stringify(retained)).not.toContain(secret);
    const safe = await f.call("config.read", registration, stranger);
    expect(safe).toMatchObject({ ok: true, value: { variableNames, revision: 2 } });
    expect(JSON.stringify(safe)).not.toContain(secret);
    expect(await f.call("config.environment_values_read", registration)).toMatchObject({ ok: true, value: { values: values.values } });
    expect(await f.call("claim.release", { ...registration, claimId: (await f.slot()).claim!.claimId }, holder)).toMatchObject({ ok: true });
    expect(await save()).toMatchObject(conflict("resource_changed"));
  });

  it("lets a holder configure the pinned tree without switching the selected worktree", async () => {
    const f = await fixture(true, { testCommands });
    const holder = await f.open();
    expect(await f.call("claim.acquire", other, holder)).toMatchObject({ ok: true });
    expect(await f.call("profile.structure_save", { ...structure, name: "dev" }, holder)).toMatchObject({ ok: true });
    expect(await f.store.admission.run(() => f.store.getProject(registrationId)?.selectedWorktreePath)).toBe(main.worktreePath);
    expect(f.steps).toEqual([]);
  });

  it("rechecks an archived parent after worktree discovery and keeps its configuration readable", async () => {
    const f = await fixture();
    f.list.mockImplementationOnce(async () => {
      await f.store.admission.run(() => {
        const parent = f.store.getKnowledgeProject("project-a")!;
        f.store.saveKnowledgeProject({ ...parent, revision: parent.revision + 1, status: "archived" }, "fixture");
      });
      return [{ path: main.worktreePath, head: "0".repeat(40), shortHead: "0000000", branch: null, detached: true, locked: false, prunable: false }];
    });
    expect(await f.call("config.environment_structure_set", structure)).toMatchObject(conflict("project_archived"));
    expect(await f.call("config.read", registration)).toMatchObject({ ok: true, value: { revision: 0, variableNames: [] } });
  });

  it("rejects selected edits and selection while active and allows edits to other profiles without a restart", async () => {
    const f = await fixture();
    expect(await f.call("runtime.start", main)).toMatchObject({ ok: true });
    for (const [id, raw] of [
      ["config.environment_structure_set", structure], ["config.environment_values_set", values],
      ["profile.structure_save", { ...structure, name: "default" }], ["profile.values_set", { ...values, name: "default" }],
      ["profile.select", { ...registration, name: "default", expectedRevision: 0 }],
    ] as const) expect(await f.call(id, raw), id).toMatchObject(conflict("runtime_active"));
    expect(await f.call("profile.structure_save", { ...structure, name: "dev" })).toMatchObject({ ok: true });
    expect(await f.call("profile.values_set", { ...values, name: "dev" })).toMatchObject({ ok: true });
    expect(f.steps).toEqual(["start /code/main"]);
  });

  it("rejects a stale mapping, stale revision, invalid TLS and undiscovered targets before commit", async () => {
    const commands = { resolve: () => { throw new Error("sensitive path"); } };
    const f = await fixture(true, { commands, testCommands });
    expect(await f.call("profile.structure_save", { ...structure, name: "dev", expectedMappingVersion: 999 })).toMatchObject(conflict("mapping_version_conflict"));
    expect(await f.call("preset.timeout_set", { ...timeout, expectedRevision: 10 })).toMatchObject(conflict("revision_conflict"));
    expect(await f.call("preset.timeout_set", { ...timeout, presetId: "node:missing" })).toMatchObject({
      ok: false, error: { category: "not_found", reason: "preset_not_found", effect: "not_started" },
    });
    expect(await f.call("preset.timeout_set", { ...timeout, worktreePath: "/unknown" })).toMatchObject(conflict("worktree_unavailable"));
    expect(await f.call("config.tls_set", { ...registration, mode: "generated" })).toMatchObject({
      ok: false, error: { category: "invalid_request", reason: "invalid_tls_configuration", effect: "not_started" },
    });
    expect(await f.call("preset.timeout_set", timeout)).toMatchObject({ ok: true, value: { revision: 1 } });
    expect(await f.call("test_preset.list", registration)).toMatchObject({ ok: true, value: { worktrees: [main, other].map(({ worktreePath }) => ({
      worktreePath, presets: [{ id: sample.id, timeoutMs: 4000, enqueueable: true }],
    })) } });
  });

  it("stores the resolved launch on the selected tree and reads only Vault entry metadata", async () => {
    const tls = { mode: "custom" as const, keyPath: "/keys/server", certPath: "/certs/server", caPath: null };
    const resolved = { ...tls, keyPath: "/resolved/server", certPath: "/resolved/cert" };
    const resolve = vi.fn(() => ({
      preset: "node" as const, executable: "pnpm", args: ["dev", "--https"], portMethod: "environment" as const, tls: resolved,
    }));
    const vaultEntries = vi.fn(() => [{ name: "development", revision: 3 }]);
    const f = await fixture(true, { commands: { resolve }, vaultEntries });
    expect(await f.call("config.tls_set", { ...registration, ...tls })).toEqual({ ok: true, value: { ...registration, revision: 1 } });
    expect(resolve).toHaveBeenCalledExactlyOnceWith(main.worktreePath, 4100, "node", tls);
    expect(await f.call("config.read", registration)).toMatchObject({ ok: true, value: {
      revision: 1, tlsMode: "custom", tlsKeyPath: resolved.keyPath, tlsCertPath: resolved.certPath,
      executable: "pnpm", args: ["dev", "--https"], vaultEntries: [{ name: "development", revision: 3 }],
    } });
    expect(vaultEntries).toHaveBeenCalledExactlyOnceWith(registrationId);
  });

  it("allows installation inheritance and marks incomplete environments ineligible", async () => {
    const f = await fixture(true, { testCommands });
    const name = "integration";
    const profile = { ...structure, name };
    expect(await f.call("test_profile.structure_save", { ...profile, mode: "inherit-server-profile", serverProfile: "default" })).toMatchObject({ ok: true });
    expect(await f.call("test_preset.assign_profile", { ...registration, name, presetId: sample.id })).toMatchObject({ ok: true });
    const check = async (enqueueable: boolean) => {
      const answer = await f.call("test_preset.list", registration);
      expect(answer).toMatchObject({ ok: true, value: { worktrees: [main, other].map(({ worktreePath }) => ({
        worktreePath, presets: [{ id: sample.id, timeoutMs: sample.timeoutMs, enqueueable }],
      })) } });
      expect(JSON.stringify(answer)).not.toContain(secret);
    };
    await check(true);
    expect(await f.call("test_profile.structure_save", { ...profile, requiredVariables: variableNames })).toMatchObject({ ok: true });
    await check(false);
    expect(await f.call("test_profile.values_set", { ...values, name })).toMatchObject({ ok: true });
    await check(true);
  });

  it("keeps healthy worktrees discoverable when another manifest cannot be read", async () => {
    const discover = vi.fn((path: string) => {
      if (path === other.worktreePath) throw new Error("private manifest diagnostic");
      return [sample];
    });
    const f = await fixture(true, { testCommands: { discover } });
    const result = await f.call("test_preset.list", registration);
    expect(result).toEqual({ ok: true, replayed: false, value: { ...registration, worktrees: [
      { worktreePath: main.worktreePath, presets: [{ id: sample.id, timeoutMs: sample.timeoutMs, enqueueable: true }] },
    ] } });
    discover.mockImplementation(() => { throw new Error("private manifest diagnostic"); });
    const unavailable = await f.call("test_preset.list", registration);
    expect(unavailable).toMatchObject({ ok: false, error: { category: "unavailable", reason: "preset_discovery_unavailable" } });
    expect(JSON.stringify(unavailable)).not.toContain("private manifest diagnostic");
  });

  it("reads one exact worktree past the page's limits and never answers an unknown path with an empty list", async () => {
    const discover = vi.fn((path: string) => {
      if (path === "/work/69") throw new Error("private manifest diagnostic");
      return [sample];
    });
    const f = await fixture(true, { testCommands: { discover } });
    f.list.mockResolvedValue(Array.from({ length: 70 }, (_, n) => ({
      path: `/work/${n}`, head: "0".repeat(40), shortHead: "0000000", branch: null, detached: true, locked: false, prunable: n === 0,
    })));
    const one = (worktreePath: string) => f.call("test_preset.list", { ...registration, worktreePath });
    // The 68th usable tree: the page of the whole registration ends at the 64th.
    expect(await one("/work/68")).toEqual({ ok: true, replayed: false, value: { ...registration, worktrees: [
      { worktreePath: "/work/68", presets: [{ id: sample.id, timeoutMs: sample.timeoutMs, enqueueable: true }] },
    ] } });
    expect(discover).toHaveBeenCalledExactlyOnceWith("/work/68");
    // Neither a prefix, another spelling nor a prunable tree is a discovered worktree.
    for (const path of ["/work", "/work/068", "/work/68/", "/work/0"]) {
      expect(await one(path), path).toMatchObject({ ok: false, error: { category: "conflict", reason: "worktree_unavailable" } });
    }
    expect(await one("/work/69")).toMatchObject({ ok: false, error: { category: "unavailable", reason: "preset_discovery_unavailable" } });
    f.list.mockRejectedValue(new Error("private git diagnostic"));
    const failed = await one("/work/68");
    expect(failed).toMatchObject({ ok: false, error: { category: "unavailable", reason: "worktree_discovery_failed", retry: "retry" } });
    expect(JSON.stringify(failed)).not.toContain("private git diagnostic");
  });

  it("caps discovery across trees, drops prunable paths and refuses an oversized page", async () => {
    const discover = vi.fn(() => Array.from({ length: 10 }, (_, n) => ({ ...sample, id: `node:test:${n}` })));
    const f = await fixture(true, { testCommands: { discover } });
    const trees = (base: string) => Array.from({ length: 70 }, (_, n) => ({
      path: `/${base}/${n}`, head: "0".repeat(40), shortHead: "0000000", branch: null, detached: true, locked: false, prunable: n === 0,
    }));
    f.list.mockResolvedValue(trees("work"));
    const page = await f.call("test_preset.list", registration) as { value: { worktrees: { worktreePath: string; presets: unknown[] }[] } };
    expect(page.value.worktrees).toHaveLength(26);
    expect(page.value.worktrees[0].worktreePath).toBe("/work/1");
    expect(page.value.worktrees[25].worktreePath).toBe("/work/26");
    expect(page.value.worktrees[25].presets).toHaveLength(6);
    expect(page.value.worktrees.flatMap(item => item.presets)).toHaveLength(256);
    expect(discover).toHaveBeenCalledTimes(26);
    // Trees actually inspected and found empty are distinct from omitted trees.
    discover.mockReturnValue([]);
    const empty = await f.call("test_preset.list", registration);
    expect(empty).toMatchObject({ ok: true, value: { worktrees: Array.from({ length: 64 }, (_, n) =>
      ({ worktreePath: `/work/${n + 1}`, presets: [] })) } });
    f.list.mockResolvedValue(trees("a".repeat(1500)));
    expect(await f.call("test_preset.list", registration)).toMatchObject({
      ok: false, error: { category: "payload_too_large", reason: "discovery_limit", effect: null },
    });
  });
});
