import { configurationFixture } from "@/server/configuration-fixture";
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
import { addRegistration } from "../../tests/support/stored-state";

/**
 * D3-5: the facade's runtime effects (`ControlService.runtimeEffects`) and
 * the registration hold (`holdRegistration`) over a real SQLite store, its
 * claim slots and the controller's one lifecycle chain, with a fake process
 * manager. The runner's gate is a stand-in that always allows; the runner's
 * own decisions are covered in the operations module. These cases replace the
 * retired agent-claim facade (`claimProject`, `operateClaimedRuntime`,
 * `operate`), keeping its behaviour coverage: the launch history, the claim
 * that stays after a failed start and the launch command of the target worktree.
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
    const project = addRegistration(store, { name: "Web", repositoryPath: "/code/web", port: 3216, executable: "pnpm", args: ["run", "dev"] });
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
    const project = addRegistration(store, { name: "Broken", repositoryPath: "/code/broken", port: 3217, executable: "pnpm", args: ["run", "dev"] });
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

  it("refuses a start on a worktree other than the session claim's", async () => {
    const store = storeIn("worktree-control-runtime-claimed-");
    const project = addRegistration(store, { name: "Web", repositoryPath: "/code/web", port: 3219, executable: "pnpm", args: ["run", "dev"] });
    const main = worktree("/code/web"), feature = worktree("/code/web-feature", "feature");
    const runtime = stopped();
    const { start, processes } = processesOver(runtime);
    const service = new ControlService(store, { list: vi.fn(async () => [main, feature]) } as unknown as GitWorktreeReader, processes, undefined, { resolve: () => resolved });
    const effects = effectsOf(service, processes, [main, feature]);
    sessionClaim(store, project.id, main.path);

    await expect(held(service, project.id, () => effects.start({ registrationId: project.id, worktreePath: feature.path, pin: pinOf(store, project.id) }, allowingGate())))
      .rejects.toMatchObject({ category: "conflict", reason: "claim_worktree_mismatch" });
    expect(start).not.toHaveBeenCalled();
  });

  it("resolves the launch command for the target worktree before every start", async () => {
    const store = storeIn("worktree-control-launch-resolution-");
    const project = addRegistration(store, {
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

    const config = configurationFixture(store, project.id);
    config.profile("staging", { DJANGO_SETTINGS_MODULE: "config.settings.staging", SWITCHER_TEST_VALUE: "staging" });
    config.select("staging");
    await held(service, project.id, () => effects.start({ registrationId: project.id, worktreePath: worktrees[0]!.path, pin: pinOf(store, project.id) }, allowingGate()));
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
    const project = addRegistration(store, { name: "Web", repositoryPath: "/code/web", port: 3218, executable: "pnpm", args: ["run", "dev"] });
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
      expect(store.getTestRun(legacy.id)).toMatchObject({
        error: "Uprawnienia lub rezerwacja zmieniły się przed startem testu.",
        source: { reasonCodes: expect.arrayContaining(["authorization_refused"]) },
      });
      // The refusal touched no claim.
      expect(store.claimSlots().readClaim(claimId, Date.now())).toMatchObject({ registrationId: project.id, worktreePath: "/code/web" });
    } finally {
      await tests.shutdown();
    }
  });
});
