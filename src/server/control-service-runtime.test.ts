import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { Project, RuntimeSnapshot, Worktree } from "@/shared/contracts";
import { ControlService } from "./control-service";
import type { GitWorktreeReader } from "./git-worktrees";
import { nullLogWriter } from "./log-writer";
import { GODOT_WEB_ACTOR } from "./modules/godot-web";
import type { RuntimeEffectGate, RuntimeEffectResult, RuntimeEffects } from "./modules/runtime";
import { allowingGate, runtimeEffectsOf, runtimePin as pinOf, sessionClaimFixture as sessionClaim, underHold as held } from "./control-service-runtime-fixture";
import type { ProcessManager } from "./process-manager";
import { SqliteStateStore } from "./sqlite-store";
import type { TestCommand } from "./test-command";
import { TestJobManager } from "./test-job-manager";

/**
 * D3-5: the facade's runtime effects (`ControlService.runtimeEffects`) and
 * the registration hold (`holdRegistration`) over a real SQLite store, its
 * claim slots and the controller's one lifecycle chain, with a fake process
 * manager. The runner's gate is a stand-in that always allows; the runner's
 * own decisions are covered in the operations module. These cases replace the
 * retired agent-claim facade (`claimProject`, `operateClaimedRuntime`,
 * `operate`), keeping its behaviour coverage: the launch history, the claim
 * that stays after a failed start, the serialization with an active-profile
 * restart, the launch command of the target worktree, and the refusal of
 * legacy configuration while a session claim is live.
 */
const directories: string[] = [];
const stores: SqliteStateStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const idle = { status: "idle" as const, currentRssBytes: null, peakRssBytes: null, cpuPercent: null, processCount: null, sampledAt: null, sampleAgeSeconds: null, warningThresholdBytes: null, history: [] };
const resolved = { preset: "node" as const, executable: "pnpm", args: ["run", "dev"], portMethod: "environment" as const, tls: { mode: "off" as const, keyPath: null, certPath: null, caPath: null } };

function worktree(path: string, branch = "main"): Worktree {
  return { path, head: "abc", shortHead: "abc", branch, detached: false, locked: false, prunable: false, dirty: false };
}

function storeIn(prefix: string): SqliteStateStore {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  directories.push(directory);
  const store = new SqliteStateStore(join(directory, "state.sqlite3"));
  stores.push(store);
  return store;
}

/** A process manager fake: `start` calls the spawn hook first, as the real one does; a pid means an owned process tree. */
function processesOver(runtime: RuntimeSnapshot, hooks: { start?: (project: Project, path: string) => Promise<void> | void; stop?: () => Promise<void> | void } = {}) {
  let nextPid = 100;
  const start = vi.fn(async (project: Project, path: string, beforeSpawn?: () => void) => {
    beforeSpawn?.();
    await hooks.start?.(project, path);
    Object.assign(runtime, { phase: "running", pid: nextPid++, worktreePath: path, startedAt: new Date().toISOString() });
  });
  const stop = vi.fn(async () => {
    await hooks.stop?.();
    Object.assign(runtime, { phase: "stopped", pid: null, worktreePath: null, startedAt: null });
  });
  return { start, stop, processes: { snapshot: () => ({ ...runtime }), start, stop } as unknown as ProcessManager };
}

function stopped(): RuntimeSnapshot {
  return { phase: "stopped", pid: null, worktreePath: null, startedAt: null, error: null, failure: null, logs: [], resources: idle };
}

/** The effects of `service` with Git over `trees` and a free port. */
function effectsOf(service: ControlService, processes: ProcessManager, trees: readonly Worktree[]): RuntimeEffects {
  return runtimeEffectsOf(service, processes, () => trees);
}

describe("ControlService runtime effects", () => {
  it("starts, restarts, switches and stops over the store, records the launch history and never fails a start on a failed history write", async () => {
    const store = storeIn("worktree-control-runtime-effects-");
    const project = store.addProject({ name: "Web", repositoryPath: "/code/web", port: 3216, executable: "pnpm", args: ["run", "dev"] });
    const main = worktree("/code/web"), feature = worktree("/code/web-feature", "feature");
    const runtime = stopped();
    const { start, stop, processes } = processesOver(runtime);
    const service = new ControlService(store, { list: vi.fn(async () => [main, feature]) } as unknown as GitWorktreeReader, processes, undefined, { resolve: () => resolved });
    store.setServerCapacitySettings({ enabled: true, limit: 1 });
    const effects = effectsOf(service, processes, [main, feature]);
    const run = (body: (gate: RuntimeEffectGate) => Promise<RuntimeEffectResult>) => held(service, project.id, () => body(allowingGate()));

    expect(await run(gate => effects.start({ registrationId: project.id, worktreePath: main.path, pin: pinOf(store, project.id), actor: "account:alice" }, gate)))
      .toMatchObject({ outcome: "completed", spawned: true, occupiesCapacity: true, capacity: { limit: 1, used: 1, available: 0 } });
    expect(store.getProject(project.id)?.selectedWorktreePath).toBe(main.path);
    expect(store.listWorktreeLaunches(project.id)).toEqual({ [main.path]: expect.any(String) });
    expect((await run(gate => effects.start({ registrationId: project.id, worktreePath: main.path, pin: pinOf(store, project.id) }, gate))).outcome).toBe("noop");
    expect(start).toHaveBeenCalledOnce();

    const recordEvent = store.recordProjectEvent.bind(store);
    vi.spyOn(store, "recordProjectEvent").mockImplementation((projectId, event, actor, details) => {
      if (event === "worktree.launched") throw new Error("fixture database full");
      recordEvent(projectId, event, actor, details);
    });
    expect(await run(gate => effects.restart({ registrationId: project.id, pin: pinOf(store, project.id), actor: "account:alice" }, gate)))
      .toMatchObject({ outcome: "completed", stopped: true, spawned: true, occupiesCapacity: true });
    expect(await run(gate => effects.switch({ registrationId: project.id, worktreePath: feature.path, pin: pinOf(store, project.id), actor: "account:alice" }, gate)))
      .toMatchObject({ outcome: "completed", stopped: true, spawned: true, claim: null, runtime: { phase: "running", worktreePath: feature.path } });
    expect(store.getProject(project.id)?.selectedWorktreePath).toBe(feature.path);
    expect(await run(gate => effects.stop({ registrationId: project.id, pin: pinOf(store, project.id) }, gate)))
      .toMatchObject({ outcome: "completed", stopped: true, occupiesCapacity: false, capacity: { used: 0 } });
    expect((await run(gate => effects.stop({ registrationId: project.id, pin: pinOf(store, project.id) }, gate))).outcome).toBe("noop");
    expect({ starts: start.mock.calls.length, stops: stop.mock.calls.length }).toEqual({ starts: 3, stops: 3 });
  });

  it("keeps a session claim and reports a failed start with its safe code, and moves the claim with a switch", async () => {
    const store = storeIn("worktree-control-runtime-failure-");
    const project = store.addProject({ name: "Broken", repositoryPath: "/code/broken", port: 3217, executable: "pnpm", args: ["run", "dev"] });
    const main = worktree("/code/broken"), other = worktree("/code/broken-other", "other");
    const runtime = stopped();
    // Only the main worktree misses its dependencies: the switch then starts the other one.
    const { processes } = processesOver(runtime, { start: (_project, path) => {
      if (path !== main.path) return;
      Object.assign(runtime, { phase: "failed", pid: null, failure: { code: "missing_dependency", title: "", message: "", technicalDetails: "", suggestion: "" } });
      throw new Error("Dependency missing");
    } });
    // The launch command is a stub, as in the other cases: the default resolver would refuse the fixture paths, which have no package.json.
    const service = new ControlService(store, { list: vi.fn(async () => [main, other]) } as unknown as GitWorktreeReader, processes, undefined, { resolve: () => resolved });
    const effects = effectsOf(service, processes, [main, other]);
    const claimId = sessionClaim(store, project.id, main.path);

    const failed = await held(service, project.id, () => effects.start({ registrationId: project.id, worktreePath: main.path, pin: pinOf(store, project.id) }, allowingGate()));
    expect(failed).toMatchObject({ outcome: "failed", error: { code: "missing_dependency" }, spawned: true, claim: { claimId, worktreePath: main.path } });
    expect(store.claimSlots().readSlot(project.id, Date.now())?.claim).toMatchObject({ claimId, worktreePath: main.path });

    const gate = allowingGate();
    const moved = await held(service, project.id, () => effects.switch({ registrationId: project.id, worktreePath: other.path, pin: pinOf(store, project.id) }, gate));
    expect(gate.calls).toContain("slot-switched");
    expect(moved).toMatchObject({ outcome: "completed", spawned: true, claim: { claimId, worktreePath: other.path }, runtime: { phase: "running", worktreePath: other.path } });
    expect(store.claimSlots().readSlot(project.id, Date.now())?.claim).toMatchObject({ claimId, worktreePath: other.path });
    expect(store.getProject(project.id)?.selectedWorktreePath).toBe(other.path);
  });

  it("refuses a start on a worktree other than the session claim's, and legacy configuration while the claim is live", async () => {
    const store = storeIn("worktree-control-runtime-claimed-");
    const project = store.addProject({ name: "Web", repositoryPath: "/code/web", port: 3219, executable: "pnpm", args: ["run", "dev"] });
    const main = worktree("/code/web"), feature = worktree("/code/web-feature", "feature");
    const runtime = stopped();
    const { start, processes } = processesOver(runtime);
    const service = new ControlService(store, { list: vi.fn(async () => [main, feature]) } as unknown as GitWorktreeReader, processes, undefined, { resolve: () => resolved });
    const effects = effectsOf(service, processes, [main, feature]);
    sessionClaim(store, project.id, main.path);

    await expect(held(service, project.id, () => effects.start({ registrationId: project.id, worktreePath: feature.path, pin: pinOf(store, project.id) }, allowingGate())))
      .rejects.toMatchObject({ category: "conflict", reason: "claim_worktree_mismatch" });
    expect(start).not.toHaveBeenCalled();
    // A live session claim refuses every legacy configuration path, the holder's own included.
    await expect(service.setProjectEnvironment(project.id, { FEATURE_MODE: "local" })).rejects.toMatchObject({ code: "claim_conflict" });
    await expect(service.saveEnvironmentProfile(project.id, "default", { FEATURE_MODE: "new" })).rejects.toMatchObject({ code: "claim_conflict" });
    expect(store.getProject(project.id)?.environment).toEqual({});
  });

  it("serializes an active-profile restart with a runtime start through the one registration chain", async () => {
    const store = storeIn("worktree-control-profile-restart-");
    const project = store.addProject({ name: "Web", repositoryPath: "/code/web", port: 3218, executable: "pnpm", args: ["run", "dev"] });
    const main = worktree("/code/web");
    store.setSelectedWorktree(project.id, main.path);
    const runtime: RuntimeSnapshot = { ...stopped(), phase: "running", pid: 123, worktreePath: main.path, startedAt: new Date().toISOString() };
    const events: string[] = [];
    let releaseStop!: () => void;
    const stopGate = new Promise<void>(resolve => { releaseStop = resolve; });
    const { start, stop, processes } = processesOver(runtime, {
      stop: async () => { events.push("stop"); await stopGate; },
      start: startedProject => { events.push(`start:${startedProject.environment.FEATURE_MODE}`); },
    });
    const service = new ControlService(store, { list: vi.fn(async () => [main]) } as unknown as GitWorktreeReader, processes, undefined, { resolve: () => resolved });
    const effects = effectsOf(service, processes, [main]);

    const profileRestart = service.saveEnvironmentProfile(project.id, "default", { FEATURE_MODE: "new" }, { owner: "local-user" }, true);
    await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
    let granted = false;
    const concurrentStart = held(service, project.id, () => {
      granted = true;
      return effects.start({ registrationId: project.id, worktreePath: main.path, pin: pinOf(store, project.id) }, allowingGate());
    });
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    expect(granted).toBe(false);
    expect(start).not.toHaveBeenCalled();
    expect(service.serverCapacity()).toMatchObject({ used: 1, holders: [{ projectId: project.id }] });
    releaseStop();
    await profileRestart;
    // The hold is granted after the restart: the server already runs the new profile on the worktree.
    expect((await concurrentStart).outcome).toBe("noop");
    expect(events).toEqual(["stop", "start:new"]);
  });

  it("resolves the launch command for the target worktree before every start", async () => {
    const store = storeIn("worktree-control-launch-resolution-");
    const project = store.addProject({
      name: "Django", repositoryPath: "/code/api", port: 8000, launchPreset: "django", executable: "python3", args: ["manage.py", "runserver", "127.0.0.1:8000"],
    });
    const worktrees = [worktree("/code/api-main"), worktree("/code/api-feature", "feature")];
    const runtime = stopped();
    const { start, processes } = processesOver(runtime);
    const resolve = vi.fn((path: string) => ({
      preset: "django" as const, executable: path.endsWith("feature") ? "./.venv/bin/python" : "python3", args: ["manage.py", "runserver", "127.0.0.1:8000"],
      portMethod: "argument" as const, tls: { mode: "off" as const, keyPath: null, certPath: null, caPath: null },
    }));
    const service = new ControlService(store, { list: vi.fn(async () => worktrees) } as unknown as GitWorktreeReader, processes, undefined, { resolve });
    const effects = effectsOf(service, processes, worktrees);

    await service.saveEnvironmentProfile(project.id, "staging", { DJANGO_SETTINGS_MODULE: "config.settings.staging", SWITCHER_TEST_VALUE: "staging" });
    await expect(service.setProjectEnvironment(project.id, { PORT: "9000" })).rejects.toThrow("PORT");
    await expect(service.setProjectEnvironment(project.id, { NODE_ENV: "production" })).rejects.toThrow("NODE_ENV");
    await expect(service.setProjectEnvironment(project.id, { NODE_OPTIONS: "--require=/tmp/payload.js" })).rejects.toThrow("NODE_OPTIONS");
    await expect(service.setProjectEnvironment(project.id, { DYLD_INSERT_LIBRARIES: "/tmp/payload.dylib" })).rejects.toThrow("DYLD_INSERT_LIBRARIES");
    await expect(service.setProjectEnvironment(project.id, { "INVALID-NAME": "value" })).rejects.toThrow("INVALID-NAME");
    await expect(service.setProjectEnvironment(project.id, { [`A${"B".repeat(128)}`]: "value" })).rejects.toThrow("Nieprawidłowa nazwa");
    await expect(service.setProjectEnvironment(project.id, Object.fromEntries(Array.from({ length: 101 }, (_, index) => [`VAR_${index}`, "value"])))).rejects.toThrow("maksymalnie 100");
    await expect(service.setProjectEnvironment(project.id, { VALUE: `x${"y".repeat(8192)}` })).rejects.toThrow("Nieprawidłowa wartość");
    await expect(service.setProjectEnvironment(project.id, { VALUE: "bad\0value" })).rejects.toThrow("Nieprawidłowa wartość");
    await expect(service.setProjectEnvironment(project.id, { VALUE: "line1\nline2" })).rejects.toThrow("Nieprawidłowa wartość");
    await expect(service.setProjectEnvironment(project.id, { VALUE: " padded " })).rejects.toThrow("Nieprawidłowa wartość");
    await expect(service.saveEnvironmentProfile(project.id, "bad profile", {})).rejects.toThrow("Nieprawidłowa nazwa profilu");
    await expect(service.deleteEnvironmentProfile(project.id, "default")).rejects.toThrow("default");
    await service.selectEnvironmentProfile(project.id, "staging");
    await expect(service.deleteEnvironmentProfile(project.id, "staging")).rejects.toThrow("aktywnego profilu");
    await held(service, project.id, () => effects.start({ registrationId: project.id, worktreePath: worktrees[0]!.path, pin: pinOf(store, project.id) }, allowingGate()));
    await expect(service.setProjectEnvironment(project.id, { SWITCHER_TEST_VALUE: "changed" })).rejects.toThrow("Zatrzymaj serwer");
    await expect(service.saveEnvironmentProfile(project.id, "staging", { SWITCHER_TEST_VALUE: "changed" })).rejects.toThrow("restartem");
    await expect(service.selectEnvironmentProfile(project.id, "default")).rejects.toThrow("restartem");
    await held(service, project.id, () => effects.switch({ registrationId: project.id, worktreePath: worktrees[1]!.path, pin: pinOf(store, project.id) }, allowingGate()));

    expect(resolve.mock.calls.map(([path]) => path)).toEqual(worktrees.map(({ path }) => path));
    expect(start.mock.calls[1]![0].executable).toBe("./.venv/bin/python");
    expect(start.mock.calls.map(([startedProject]) => startedProject.environment)).toEqual([
      { DJANGO_SETTINGS_MODULE: "config.settings.staging", SWITCHER_TEST_VALUE: "staging" },
      { DJANGO_SETTINGS_MODULE: "config.settings.staging", SWITCHER_TEST_VALUE: "staging" },
    ]);
    expect(store.getProject(project.id)?.selectedEnvironmentProfile).toBe("staging");
  });

  it("refuses a legacy test run without a requester at dispatch while a session claim is live, but not Godot Web's own export", async () => {
    const store = storeIn("worktree-control-runtime-fence-");
    const project = store.addProject({ name: "Web", repositoryPath: "/code/web", port: 3218, executable: "pnpm", args: ["run", "dev"] });
    const tests = new TestJobManager(store, { ...nullLogWriter });
    const { processes } = processesOver(stopped());
    new ControlService(store, { list: vi.fn(async () => [worktree("/code/web")]) } as unknown as GitWorktreeReader, processes,
      undefined, undefined, undefined, undefined, undefined, tests);
    const command = (): TestCommand => ({ preset: { id: "node:test", name: "test", adapter: "node", timeoutMs: 5_000 }, executable: process.execPath, args: ["-e", "process.exit(0)"], cwd: tmpdir() });
    const environment = { environment: {}, mode: "clean" as const, profile: "unit", inheritedServerProfile: null, variableNames: [] };
    try {
      const claimId = sessionClaim(store, project.id, "/code/web");
      const legacy = tests.enqueue({ projectId: project.id, worktree: worktree("/code/web"), command: command(), environment, actor: "installation" });
      const godot = tests.enqueue({ projectId: project.id, worktree: worktree("/code/web"), command: command(), environment, actor: GODOT_WEB_ACTOR });
      await vi.waitFor(() => expect(store.getTestRun(legacy.id)?.phase).toBe("failed"));
      await vi.waitFor(() => expect(store.getTestRun(godot.id)?.phase).toBe("passed"));
      expect(store.getTestRun(legacy.id)).toMatchObject({ startedAt: null });
      expect(store.getTestRun(legacy.id)?.error).toContain("zarezerwowany przez sesję koordynacji");
      // The refusal touched no claim.
      expect(store.claimSlots().readClaim(claimId, Date.now())).toMatchObject({ registrationId: project.id, worktreePath: "/code/web" });
    } finally {
      await tests.shutdown();
    }
  });
});
