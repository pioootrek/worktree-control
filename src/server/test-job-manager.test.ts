// test-tier: heavy (child processes, real clocks)
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { ClaimHolder, TestRunOrigin } from "./state-store";
import type { TestCommand } from "./test-command";
import type { TestRun, TestSourceObservation, Worktree } from "@/shared/contracts";
import { OwnedProcessGroup } from "./owned-process-group";
import { nullLogWriter } from "./log-writer";
import { SqliteStateStore } from "./sqlite-store";
import { TestJobManager } from "./test-job-manager";
import type { ResolvedTestEnvironment } from "@/server/modules/environments";
import { addRegistration } from "../../tests/support/stored-state";

function resolved(environment: Record<string, string> = {}): ResolvedTestEnvironment {
  return {
    environment,
    mode: "clean",
    profile: "unit",
    inheritedServerProfile: null,
    variableNames: Object.keys(environment).sort(),
  };
}

/** A complete, clean source observation of a fixture worktree, shared by every suite in this file. */
const cleanSource = (): TestSourceObservation => ({ observedAt: new Date().toISOString(), head: "aaa", branch: "main", dirty: false, statusDigest: "empty", statusEntries: 0, complete: true, errorCode: null });
const directories: string[] = [];
const managers: TestJobManager[] = [];

afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.shutdown()));
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "worktree-control-test-queue-"));
  directories.push(directory);
  const store = new SqliteStateStore(join(directory, "state.sqlite3"));
  const project = addRegistration(store, { name: "App", repositoryPath: directory, port: 3210, executable: "node", args: [] });
  const logs = { ...nullLogWriter };
  const manager = new TestJobManager(store, logs);
  managers.push(manager);
  const worktree = (path: string): Worktree => ({
    path, head: "abcdef123456", shortHead: "abcdef1", branch: "main", detached: false, locked: false, prunable: false, dirty: false,
  });
  const command = (delay: number): TestCommand => ({
    preset: { id: "node:test", name: "test", adapter: "node", timeoutMs: 5_000 },
    executable: process.execPath,
    args: ["-e", `setTimeout(() => process.exit(0), ${delay})`],
    cwd: directory,
  });
  return { store, project, manager, worktree, command, logs };
}

describe("TestJobManager", () => {
  it("stops only its verified owned group after witness loss and refuses to report completed persistence",async()=>{
    const {store,project,manager,worktree,command}=fixture();
    const cmd=command(60_000);cmd.args=["-e","console.log('owned-pid:'+process.pid);setInterval(()=>{},1000)"];cmd.preset.timeoutMs=60_000;
    const finalized=vi.fn();
    const run=manager.enqueue({projectId:project.id,worktree:worktree(project.repositoryPath),command:cmd,environment:resolved(),actor:"local-user",finalized});
    let pid=0;
    await vi.waitFor(()=>{const line=store.getTestRun(run.id)?.logs.find(value=>value.startsWith("owned-pid:"));expect(line).toBeTruthy();pid=Number(line!.slice(10));});
    rmSync(join(project.repositoryPath,"state.sqlite3.security","witness.json"));
    try {
      await expect(manager.shutdown()).rejects.toMatchObject({code:"security_fence_recovery_required"});
      await vi.waitFor(()=>expect(()=>process.kill(pid,0)).toThrow());
      expect(finalized).not.toHaveBeenCalled();
      expect(()=>manager.enqueue({projectId:project.id,worktree:worktree(project.repositoryPath),command:cmd,environment:resolved(),actor:"local-user"})).toThrow();
    } finally {
      managers.splice(managers.indexOf(manager),1);
      await manager.shutdown().catch(()=>undefined);
      store.close();
    }
  },15_000);

  it("blocks all new execution after uncertain remote process recovery without signalling unknown processes", async () => {
    const { store, project, manager, worktree, command } = fixture();
    manager.blockAdmission("remote_execution_cleanup_unconfirmed");
    expect(() => manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/a"), command: command(10), environment: resolved(), actor: "local-user" })).toThrow("remote_execution_cleanup_unconfirmed");
    manager.setLimit(16);
    expect(manager.status().admissionBlockReason).toBe("remote_execution_cleanup_unconfirmed");
    expect(store.listTestRuns()).toHaveLength(0);
  });

  it("holds a finite queue slot through remote preparation, cancellation and disposal", async () => {
    const { store, project, manager, worktree, command } = fixture();
    manager.setLimit(1);
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const dispose = vi.fn(async () => undefined);
    const preparing = vi.fn(async () => {
      await barrier;
      return { worktree: worktree("/tmp/owned-remote"), command: command(10), environment: resolved(), sourceObservation: cleanSource() };
    });
    const first = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/owned-remote"), command: command(10), environment: resolved(), actor: "local-user",
      preparation: { prepare: preparing, observe: async () => cleanSource(), dispose } });
    const second = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/other"), command: command(10), environment: resolved(), actor: "local-user" });
    try {
      await vi.waitFor(() => expect(preparing).toHaveBeenCalledOnce());
      expect(manager.status()).toMatchObject({ running: 1, queued: 1 });
      await manager.cancel(first.id, "local-user");
      expect(dispose).not.toHaveBeenCalled();
      expect(store.getTestRun(second.id)?.phase).toBe("queued");
    } finally { release(); }
    await vi.waitFor(() => expect(store.getTestRun(second.id)?.phase).toBe("passed"));
    expect(dispose).toHaveBeenCalledOnce();
    expect(store.getTestRun(first.id)?.startedAt).toBeNull();
    expect(store.getTestRun(first.id)?.telemetry?.finalizedAt).toBeTruthy();
  });

  it("rejects a queued source change before spawning the command", async () => {
    const { store, project, manager, worktree, command } = fixture();
    const enqueueSource = { observedAt: new Date().toISOString(), head: "aaa", branch: "main", dirty: false, statusDigest: "empty", statusEntries: 0, complete: true, errorCode: null };
    manager.configureSourceObserver(async () => ({ ...enqueueSource, observedAt: new Date().toISOString(), head: "bbb" }));
    const run = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/a"), command: command(10), environment: resolved(), actor: "local-user", sourceObservation: enqueueSource });

    await vi.waitFor(() => expect(store.getTestRun(run.id)?.phase).toBe("failed"));
    expect(store.getTestRun(run.id)).toMatchObject({ startedAt: null, source: { attribution: "changed", queueComparison: "changed", processOutcome: null } });
  });

  it("preserves command success but does not green-light equal dirty observations", async () => {
    const { store, project, manager, worktree, command } = fixture();
    const dirtySource = { observedAt: new Date().toISOString(), head: "aaa", branch: "main", dirty: true, statusDigest: "dirty", statusEntries: 1, complete: true, errorCode: null };
    manager.configureSourceObserver(async () => ({ ...dirtySource, observedAt: new Date().toISOString() }));
    const run = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/a"), command: command(10), environment: resolved(), actor: "local-user", sourceObservation: dirtySource });

    await vi.waitFor(() => expect(store.getTestRun(run.id)?.phase).toBe("failed"), { timeout: 2_000 });
    expect(store.getTestRun(run.id)).toMatchObject({ exitCode: 0, source: { attribution: "uncertain", processOutcome: "passed" } });
  });

  it("finalizes with uncertain attribution when the finish observation throws", async () => {
    const { store, project, manager, worktree, command } = fixture();
    const source = cleanSource();
    manager.configureSourceObserver(async (_run, stage) => {
      if (stage === "finish") throw new Error("Git unavailable");
      return cleanSource();
    });
    const run = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/a"), command: command(10), environment: resolved(), actor: "local-user", sourceObservation: source });

    await vi.waitFor(() => expect(store.getTestRun(run.id)?.phase).toBe("failed"), { timeout: 2_000 });
    expect(store.getTestRun(run.id)).toMatchObject({ exitCode: 0, source: { attribution: "uncertain", processOutcome: "passed", finish: { errorCode: "source_finish_failed" } } });
    expect(manager.status().running).toBe(0);
  });

  it("makes a throwing preflight terminal and source-uncertain", async () => {
    const { store, project, manager, worktree, command } = fixture();
    manager.configureSourceObserver(async () => { throw new Error("command drift"); });
    const run = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/a"), command: command(10), environment: resolved(), actor: "local-user", sourceObservation: cleanSource() });

    await vi.waitFor(() => expect(store.getTestRun(run.id)?.phase).toBe("failed"));
    expect(store.getTestRun(run.id)).toMatchObject({ startedAt: null, source: { attribution: "uncertain", processOutcome: null, reasonCodes: ["source_preflight_failed", "preparation_failed"] } });
    expect(store.getTestRun(run.id)?.error).toContain("command drift");
  });

  it("reports preparing capacity without double-counting it as queued", async () => {
    const { project, manager, worktree, command } = fixture();
    let release!: () => void;
    manager.configureSourceObserver(async (_run, stage) => stage === "finish" ? cleanSource() : new Promise<TestSourceObservation>((resolve) => { release = () => resolve(cleanSource()); }));
    manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/a"), command: command(10), environment: resolved(), actor: "local-user", sourceObservation: cleanSource() });
    await vi.waitFor(() => expect(manager.status()).toMatchObject({ running: 1, queued: 0 }));
    release();
  });

  it("drains a configured observer when shutdown cancels an active run", async () => {
    const { store, project, manager, worktree, command } = fixture();
    manager.configureSourceObserver(async (_run, stage) => {
      if (stage === "finish") throw new Error("lifecycle closed");
      return cleanSource();
    });
    const run = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/a"), command: command(1_000), environment: resolved(), actor: "local-user", sourceObservation: cleanSource() });
    await vi.waitFor(() => expect(store.getTestRun(run.id)?.phase).toBe("running"));

    await expect(manager.shutdown()).resolves.toBeUndefined();
    expect(store.getTestRun(run.id)).toMatchObject({ phase: "cancelled", source: { attribution: "uncertain", processOutcome: "cancelled" } });
    managers.splice(managers.indexOf(manager), 1);
    store.close();
  });

  it("does not inherit production NODE_ENV from the controller", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const { store, project, manager, worktree, command } = fixture();
    const inspectEnvironment = command(20);
    inspectEnvironment.args = ["-e", "console.log(`NODE_ENV=${process.env.NODE_ENV ?? '<unset>'}`)"];
    const run = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/a"), command: inspectEnvironment, environment: resolved({ PATH: process.env.PATH ?? "" }), actor: "local-user" });

    await vi.waitFor(() => expect(store.getTestRun(run.id)?.phase).toBe("passed"), { timeout: 2_000 });
    expect(store.getTestRun(run.id)?.logs).toContain("NODE_ENV=<unset>");
    await manager.shutdown();
    store.close();
    managers.splice(managers.indexOf(manager), 1);
  });

  it("applies NODE_ENV from the resolved test environment policy", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const { store, project, manager, worktree, command } = fixture();
    const inspectEnvironment = command(20);
    inspectEnvironment.args = ["-e", "console.log(`NODE_ENV=${process.env.NODE_ENV ?? '<unset>'}`)"];
    const run = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/a"), command: inspectEnvironment, environment: resolved({ NODE_ENV: "test" }), actor: "local-user" });

    await vi.waitFor(() => expect(store.getTestRun(run.id)?.phase).toBe("passed"), { timeout: 2_000 });
    expect(store.getTestRun(run.id)?.logs).toContain("NODE_ENV=test");
    await manager.shutdown();
    store.close();
    managers.splice(managers.indexOf(manager), 1);
  });

  it("honors the global limit and runs at most one test per worktree", async () => {
    const { store, project, manager, worktree, command } = fixture();
    manager.setLimit(2);
    const first = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/a"), command: command(1_000), environment: resolved(), actor: "local-user" });
    await vi.waitFor(() => expect(store.getTestRun(first.id)?.phase).toBe("running"));
    const second = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/a"), command: command(10), environment: resolved(), actor: "local-user" });
    const third = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/b"), command: command(1_000), environment: resolved(), actor: "local-user" });

    await vi.waitFor(() => expect(manager.status()).toMatchObject({ running: 2, queued: 1 }));
    expect(store.getTestRun(first.id)?.phase).toBe("running");
    expect(store.getTestRun(second.id)?.phase).toBe("queued");
    expect(store.getTestRun(third.id)?.phase).toBe("running");
    await vi.waitFor(() => expect(store.getTestRun(second.id)?.phase).toBe("passed"), { timeout: 3_000 });
    await manager.shutdown();
    store.close();
    managers.splice(managers.indexOf(manager), 1);
  });

  it("starts one short run beside a full queue, without passing a busy worktree or a long run", async () => {
    const { store, project, manager, worktree, command } = fixture();
    const long = (delay: number): TestCommand => ({ ...command(delay), preset: { ...command(delay).preset, timeoutMs: 15 * 60_000 } });
    const enqueue = (path: string, value: TestCommand) => manager.enqueue({ projectId: project.id, worktree: worktree(path), command: value, environment: resolved(), actor: "local-user" }).id;
    const phase = (id: string) => store.getTestRun(id)?.phase;
    const heavy = enqueue("/tmp/a", long(60_000));
    await vi.waitFor(() => expect(phase(heavy)).toBe("running"));
    const waiting = enqueue("/tmp/b", long(10));
    const busy = enqueue("/tmp/a", command(10));
    const short = enqueue("/tmp/b", command(60_000));
    const second = enqueue("/tmp/c", command(10));

    // Off by default: short runs wait like any other.
    await vi.waitFor(() => expect(manager.status()).toEqual({ limit: 1, running: 1, queued: 4 }));

    manager.setLimit(1, true);
    await vi.waitFor(() => expect(phase(short)).toBe("running"));
    expect(manager.status()).toEqual({ limit: 1, shortRunSlot: true, running: 2, shortRunning: 1, queued: 3 });
    expect([waiting, busy, second].map(phase)).toEqual(["queued", "queued", "queued"]);

    // A freed short slot goes to the next short run; the long run keeps waiting for the regular one.
    await manager.cancel(short, "local-user");
    await vi.waitFor(() => expect(phase(second)).toBe("passed"), { timeout: 3_000 });
    expect([heavy, waiting, busy].map(phase)).toEqual(["running", "queued", "queued"]);

    // Changing only the limit keeps the slot; the regular slot still serves the queue in order.
    expect(manager.setLimit(1).shortRunSlot).toBe(true);
    await manager.cancel(heavy, "local-user");
    await vi.waitFor(() => expect([waiting, busy].map(phase)).toEqual(["passed", "passed"]), { timeout: 3_000 });
    await vi.waitFor(() => expect(manager.status()).toEqual({ limit: 1, shortRunSlot: true, running: 0, queued: 0 }));
    expect(manager.setLimit(1, false)).toEqual({ limit: 1, running: 0, queued: 0 });
  });

  it("never prepares a remote worker's run in the short-run slot, even with a short timeout", async () => {
    const { store, project, manager, worktree, command } = fixture();
    const phase = (id: string) => store.getTestRun(id)?.phase;
    const enqueue = (path: string, delay: number, more = {}) => manager.enqueue({ projectId: project.id, worktree: worktree(path), command: command(delay),
      environment: resolved(), actor: "local-user", ...more }).id;
    manager.setLimit(1, true);
    const heavy = enqueue("/tmp/a", 60_000);
    await vi.waitFor(() => expect(phase(heavy)).toBe("running"));
    const prepare = vi.fn(async () => ({ worktree: worktree("/tmp/remote"), command: command(10), environment: resolved(), sourceObservation: cleanSource() }));
    const remote = enqueue("/tmp/remote", 10, { preparation: { prepare, observe: async () => cleanSource(), dispose: async () => undefined } });
    const short = enqueue("/tmp/b", 10);
    await vi.waitFor(() => expect(phase(short)).toBe("passed"), { timeout: 3_000 });
    expect(phase(remote)).toBe("queued");
    expect(prepare).not.toHaveBeenCalled();
    await manager.cancel(heavy, "local-user");
    await vi.waitFor(() => expect(phase(remote)).toBe("passed"), { timeout: 3_000 });
  });

  it("does not stop active runs when the global limit is lowered", async () => {
    const { store, project, manager, worktree, command } = fixture();
    // Both runs last until the test cancels them, so a stalled machine cannot end them between two looks.
    const lasting: TestCommand = { ...command(60_000), preset: { ...command(60_000).preset, timeoutMs: 60_000 } };
    manager.setLimit(2);
    const first = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/a"), command: lasting, environment: resolved(), actor: "local-user" });
    const second = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/b"), command: lasting, environment: resolved(), actor: "local-user" });

    await vi.waitFor(() => expect(manager.status()).toMatchObject({ running: 2, queued: 0 }));
    manager.setLimit(1);
    const third = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/c"), command: command(10), environment: resolved(), actor: "local-user" });

    expect(store.getTestRun(first.id)?.phase).toBe("running");
    expect(store.getTestRun(second.id)?.phase).toBe("running");
    expect(store.getTestRun(third.id)?.phase).toBe("queued");
    await manager.cancel(first.id, "local-user");
    await manager.cancel(second.id, "local-user");
    await vi.waitFor(() => expect(store.getTestRun(third.id)?.phase).toBe("passed"), { timeout: 3_000 });
    await manager.shutdown();
    store.close();
    managers.splice(managers.indexOf(manager), 1);
  });

  it("cancels queued and running jobs and restricts agent cancellation to the author", async () => {
    const { store, project, manager, worktree, command } = fixture();
    const longRunning = command(2_000);
    longRunning.preset.timeoutMs = 30_000;
    longRunning.args = ["-e", "console.log('ready'); setInterval(() => {}, 1000)"];
    const running = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/a"), command: longRunning, environment: resolved(), actor: "agent:mcp:one" });
    await vi.waitFor(() => expect(store.getTestRun(running.id)?.logs).toContain("ready"));
    const queued = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/b"), command: command(20), environment: resolved(), actor: "agent:mcp:one" });
    await expect(manager.cancel(running.id, "agent:mcp:other")).rejects.toThrow("autor");
    expect((await manager.cancel(queued.id, "agent:mcp:one")).phase).toBe("cancelled");
    expect(await manager.cancel(running.id, "agent:mcp:one")).toMatchObject({ phase: "running", finishedAt: null });
    await vi.waitFor(() => expect(manager.status().running).toBe(0));
    expect(store.getTestRun(running.id)?.phase).toBe("cancelled");
    await manager.shutdown();
    store.close();
    managers.splice(managers.indexOf(manager), 1);
  });

  it("keeps cancellation non-terminal until a signal-handling child exits", async () => {
    const { store, project, manager, worktree, command } = fixture();
    const delayedExit = command(2_000);
    delayedExit.args = ["-e", "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 200)); console.log('ready'); setInterval(() => {}, 1000)"];
    const run = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/a"), command: delayedExit, environment: resolved(), actor: "local-user" });
    await vi.waitFor(() => expect(store.getTestRun(run.id)?.logs).toContain("ready"));

    expect(await manager.cancel(run.id, "local-user")).toMatchObject({ phase: "running", finishedAt: null });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(store.getTestRun(run.id)).toMatchObject({ phase: "running", finishedAt: null });
    expect(manager.status().running).toBe(1);

    await vi.waitFor(() => expect(store.getTestRun(run.id)?.phase).toBe("cancelled"), { timeout: 2_000 });
    expect(store.getTestRun(run.id)?.finishedAt).not.toBeNull();
    await manager.shutdown();
    store.close();
    managers.splice(managers.indexOf(manager), 1);
  });

  it("keeps the worktree occupied on cleanup failure and retries cancellation", async () => {
    const { store, project, manager, worktree, command } = fixture();
    const job = command(20);
    job.args = ["-e", "console.log('ready'); setInterval(() => {}, 1000)"];
    const run = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/a"), command: job, environment: resolved(), actor: "local-user" });
    await vi.waitFor(() => expect(store.getTestRun(run.id)?.logs).toContain("ready"));
    const stop = vi.spyOn(OwnedProcessGroup.prototype, "stop").mockRejectedValue(new Error("inspection unavailable"));
    await manager.cancel(run.id, "local-user");
    await vi.waitFor(() => expect(store.getTestRun(run.id)?.error).toContain("inspection unavailable"));
    expect(manager.status().running).toBe(1);
    expect(store.getTestRun(run.id)).toMatchObject({ phase: "running", finishedAt: null });
    await expect(manager.shutdown()).rejects.toThrow("Nie potwierdzono");
    stop.mockRestore();
    await manager.cancel(run.id, "local-user");
    await vi.waitFor(() => expect(store.getTestRun(run.id)?.phase).toBe("cancelled"));
    await manager.shutdown();
    store.close();
    managers.splice(managers.indexOf(manager), 1);
  });

  it("automatically retries transient cleanup failure without changing a passed result", async () => {
    const { store, project, manager, worktree, command } = fixture();
    const stop = vi.spyOn(OwnedProcessGroup.prototype, "stop")
      .mockRejectedValueOnce(new Error("inspection unavailable"));
    const run = manager.enqueue({
      projectId: project.id,
      worktree: worktree("/tmp/a"),
      command: command(20),
      environment: resolved(),
      actor: "local-user",
    });

    await vi.waitFor(() => expect(store.getTestRun(run.id)?.phase).toBe("passed"), { timeout: 2_000 });
    expect(store.getTestRun(run.id)).toMatchObject({ error: null, exitCode: 0 });
    expect(stop).toHaveBeenCalledTimes(2);
    await manager.shutdown();
    store.close();
    managers.splice(managers.indexOf(manager), 1);
  });

  it("preserves an observed passed result when cleanup is retried explicitly", async () => {
    const { store, project, manager, worktree, command } = fixture();
    const stop = vi.spyOn(OwnedProcessGroup.prototype, "stop")
      .mockRejectedValue(new Error("inspection unavailable"));
    const run = manager.enqueue({
      projectId: project.id,
      worktree: worktree("/tmp/a"),
      command: command(20),
      environment: resolved(),
      actor: "local-user",
    });
    await vi.waitFor(() => expect(store.getTestRun(run.id)?.error).toContain("inspection unavailable"));
    expect(store.getTestRun(run.id)).toMatchObject({ phase: "running", exitCode: 0, finishedAt: null });

    stop.mockRestore();
    await manager.cancel(run.id, "local-user");

    await vi.waitFor(() => expect(store.getTestRun(run.id)?.phase).toBe("passed"));
    expect(store.getTestRun(run.id)?.error).toBeNull();
    await manager.shutdown();
    store.close();
    managers.splice(managers.indexOf(manager), 1);
  });

  it("bounds output-pipe close after the owned process group has exited", async () => {
    const { store, project, manager, worktree, command } = fixture();
    const daemonized = command(20);
    daemonized.args = ["-e", `
      const child = require('node:child_process').spawn(
        process.execPath,
        ['-e', "setTimeout(() => console.log('late-daemon-output'), 1500); setTimeout(() => process.exit(0), 2000)"],
        { detached: true, stdio: ['ignore', 1, 2] },
      );
      child.unref();
    `];
    const run = manager.enqueue({
      projectId: project.id,
      worktree: worktree("/tmp/a"),
      command: daemonized,
      environment: resolved(),
      actor: "local-user",
    });

    await vi.waitFor(() => expect(store.getTestRun(run.id)?.phase).toBe("passed"), { timeout: 1_700 });
    expect(manager.status().running).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(store.getTestRun(run.id)?.logs).not.toContain("late-daemon-output");
    await manager.shutdown();
    store.close();
    managers.splice(managers.indexOf(manager), 1);
  });

  it.each(["cancel", "timeout", "launcher-exit", "shutdown"])(
    "retains the queue slot until a silent stubborn descendant exits: %s",
    async (mode) => {
      const { store, project, manager, worktree, command } = fixture();
      const job = command(20);
      const heartbeat = join(project.repositoryPath, "heartbeat");
      const descendant = `
        process.on('SIGTERM', () => {});
        const fs = require('node:fs');
        const beat = () => fs.writeFileSync(${JSON.stringify(heartbeat)}, String(Date.now()));
        beat(); setInterval(beat, 25); process.send('ready');
      `;
      job.args = ["-e", `
        const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}],
          { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
        child.on('message', () => {
          console.log('descendant-ready');
          ${mode === "launcher-exit" ? "process.exit(0);" : ""}
        });
        process.on('SIGTERM', () => process.exit(0));
      `];
      job.preset.timeoutMs = mode === "timeout" ? 800 : 15_000;
      const run = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/a"), command: job, environment: resolved(), actor: "local-user" });
      await vi.waitFor(() => expect(store.getTestRun(run.id)?.logs).toContain("descendant-ready"), { timeout: 2_000 });
      const shutdown = mode === "shutdown" ? manager.shutdown() : null;
      if (mode === "cancel") await manager.cancel(run.id, "local-user");
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(manager.status().running).toBe(1);
      expect(store.getTestRun(run.id)).toMatchObject({ phase: "running", finishedAt: null });
      await vi.waitFor(() => expect(manager.status().running).toBe(0), { timeout: 6_000 });
      await shutdown;
      expect(store.getTestRun(run.id)?.phase).toBe(
        mode === "timeout" ? "timed_out" : mode === "launcher-exit" ? "passed" : "cancelled",
      );
      const lastBeat = readFileSync(heartbeat, "utf8");
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(readFileSync(heartbeat, "utf8")).toBe(lastBeat);
      await manager.shutdown();
      store.close();
      managers.splice(managers.indexOf(manager), 1);
    }, 12_000,
  );

  it("debounces persisted output while retaining the bounded final tail", async () => {
    const { store, project, manager, worktree, command } = fixture();
    const save = vi.spyOn(store, "saveTestRun");
    const chatty = command(20);
    chatty.args = ["-e", "for (let index = 0; index < 300; index += 1) console.log(`line-${index}`)"];
    const run = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/a"), command: chatty, environment: resolved(), actor: "local-user" });

    await vi.waitFor(() => expect(store.getTestRun(run.id)?.phase).toBe("passed"), { timeout: 2_000 });
    expect(save.mock.calls.length).toBeLessThan(20);
    expect(store.getTestRun(run.id)?.logs).toHaveLength(200);
    expect(store.getTestRun(run.id)?.logs.at(-1)).toBe("line-299");
    await manager.shutdown();
    store.close();
    managers.splice(managers.indexOf(manager), 1);
  });

  it("names every failed finalization when it shuts down, so none hides another", async () => {
    const { store, manager } = fixture();
    const finalizations = (manager as unknown as { finalizations: Map<string, Promise<void>> }).finalizations;
    const errors = [new Error("log not closed"), new Error("result not stored")];
    errors.forEach((error, index) => {
      const failed = Promise.reject(error);
      failed.catch(() => undefined);
      finalizations.set(`run-${index}`, failed);
    });
    await expect(manager.shutdown()).rejects.toMatchObject({ errors });
    finalizations.delete("run-1");
    await expect(manager.shutdown()).rejects.toBe(errors[0]);
    finalizations.clear();
    await manager.shutdown();
    store.close();
    managers.splice(managers.indexOf(manager), 1);
  });

  it("deduplicates agent retries by actor and idempotency key", async () => {
    const { store, project, manager, worktree, command } = fixture();
    const input = { projectId: project.id, worktree: worktree("/tmp/a"), command: command(20), environment: resolved(), actor: "agent:mcp:one", idempotencyKey: "attempt-1" };
    const first = manager.enqueue(input);
    expect(manager.enqueue(input).id).toBe(first.id);
    expect(() => manager.enqueue({ ...input, command: { ...input.command, preset: { ...input.command.preset, id: "node:build" } } })).toThrow("idempotencji");
    // A controller-owned retry stays in the (actor, key) namespace and never gains a registry origin.
    expect(store.getTestRunOrigin(first.id)).toBeNull();
    await expect(manager.cancel(first.id, "local-user")).rejects.toThrow("autor");
    await manager.cancel(first.id, "agent:mcp:one");
    await manager.shutdown();
    store.close();
    managers.splice(managers.indexOf(manager), 1);
  });

  it("terminates a run after its preset timeout", async () => {
    const { store, project, manager, worktree, command } = fixture();
    const slow = command(2_000);
    slow.preset.timeoutMs = 30;
    const run = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/a"), command: slow, environment: resolved(), actor: "local-user" });
    await vi.waitFor(() => expect(store.getTestRun(run.id)?.phase).toBe("timed_out"), { timeout: 2_000 });
    await manager.shutdown();
    store.close();
    managers.splice(managers.indexOf(manager), 1);
  });
});

describe("TestJobManager trusted settle hook", () => {
  it("notifies finalization only after log close and durable persistence, isolating observer failures", async () => {
    const { store, project, manager, worktree, command, logs } = fixture();
    let entered!: () => void, release!: () => void;
    const closing = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(logs, "finishTest").mockImplementation(async () => { entered(); await gate; });
    const receipts: Array<{ finalizedAt: string | null | undefined; savedAt: string | null | undefined }> = [];
    const finalized = vi.fn((run) => {
      receipts.push({ finalizedAt: run.telemetry?.finalizedAt, savedAt: store.getTestRun(run.id)?.telemetry?.finalizedAt });
      throw new Error("observer failed");
    });
    const controllerLog = vi.spyOn(logs, "controller");
    const run = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/finalized"), command: command(5),
      environment: resolved(), actor: "local-user", finalized });
    try {
      await closing;
      expect(finalized).not.toHaveBeenCalled();
      expect(store.getTestRun(run.id)?.telemetry?.finalizedAt).toBeNull();
    } finally { release(); }
    await vi.waitFor(() => expect(finalized).toHaveBeenCalledTimes(1));
    expect(receipts).toEqual([{ finalizedAt: expect.any(String), savedAt: expect.any(String) }]);
    expect(receipts[0].savedAt).toBe(receipts[0].finalizedAt);
    expect(store.getTestRun(run.id)?.phase).toBe("passed");
    expect(controllerLog).toHaveBeenCalledWith("test_run.finalized_observer_failed", expect.objectContaining({ runId: run.id }));
    await manager.shutdown();
    expect(finalized).toHaveBeenCalledTimes(1);
  });

  it("settles with the final run before releasing the worktree slot and uses the run's own observer", async () => {
    const { store, project, manager, worktree, command } = fixture();
    manager.setLimit(4);
    const observe = vi.fn(async (): Promise<TestSourceObservation> => ({ observedAt: new Date().toISOString(), head: "aaa", branch: "main", dirty: true, statusDigest: "d", statusEntries: 1, complete: true, errorCode: null }));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const settled: string[] = [];
    const first = manager.enqueue({
      projectId: project.id, worktree: worktree("/tmp/settle"), command: command(10), environment: resolved(), actor: "local-user",
      sourceObservation: await observe(), observe,
      settle: async (run, log) => { settled.push(`${run.phase}:${run.source.processOutcome}`); log("settled-line"); await gate; },
    });
    const second = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/settle"), command: command(10), environment: resolved(), actor: "local-user" });
    await vi.waitFor(() => expect(settled).toEqual(["failed:passed"]));
    expect(observe).toHaveBeenCalledTimes(3); // enqueue, preflight and finish
    // The same worktree stays exclusive until the settle hook finishes.
    expect(store.getTestRun(second.id)?.phase).toBe("queued");
    release();
    await vi.waitFor(() => expect(store.getTestRun(second.id)?.phase).toBe("passed"));
    expect(store.getTestRun(first.id)?.logs).toContain("settled-line");
    expect(store.getTestRun(first.id)?.phase).toBe("failed"); // dirty source never certifies a pass
  });

  it("isolates a failing settle hook from the run outcome", async () => {
    const { store, project, manager, worktree, command } = fixture();
    const run = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/settle-fail"), command: command(5), environment: resolved(), actor: "local-user",
      settle: async () => { throw new Error("hook failed"); } });
    await vi.waitFor(() => expect(store.getTestRun(run.id)?.phase).toBe("passed"));
  });

  describe("registrationSettled", () => {
    it("refuses only the registration with queued, running or finalizing work and settles after its final receipt", async () => {
      const { store, project, manager, worktree, command } = fixture();
      const other = addRegistration(store, { name: "Other", repositoryPath: join(project.repositoryPath, "other"), port: 3211, executable: "node", args: [] });
      expect(manager.registrationSettled(project.id)).toBe(true);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let settling = false;
      const run = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/settled"), command: command(10), environment: resolved(), actor: "local-user",
        settle: async () => { settling = true; await gate; } });
      try {
        expect(manager.registrationSettled(project.id)).toBe(false);
        expect(manager.registrationSettled(other.id)).toBe(true);
        await vi.waitFor(() => expect(settling).toBe(true));
        expect(manager.registrationSettled(project.id)).toBe(false);
        expect(manager.registrationSettled(other.id)).toBe(true);
      } finally { release(); }
      await vi.waitFor(() => expect(store.getTestRun(run.id)?.telemetry?.finalizedAt).toEqual(expect.any(String)));
      await vi.waitFor(() => expect(manager.registrationSettled(project.id)).toBe(true));
      // The check cancelled nothing.
      expect(store.getTestRun(run.id)?.phase).toBe("passed");
    });

    it("stays unsettled for a run recorded as cancelled during preflight until its finalization is durable", async () => {
      const { store, project, manager, worktree, command } = fixture();
      let entered!: () => void, release!: () => void;
      const preflight = new Promise<void>((resolve) => { entered = resolve; });
      const gate = new Promise<void>((resolve) => { release = resolve; });
      manager.configureSourceObserver(async (_run, stage) => {
        if (stage === "preflight") { entered(); await gate; }
        return cleanSource();
      });
      const run = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/cancelled"), command: command(10), environment: resolved(), actor: "local-user", sourceObservation: cleanSource() });
      try {
        await preflight;
        await manager.cancel(run.id, "local-user");
        expect(store.getTestRun(run.id)).toMatchObject({ phase: "cancelled", telemetry: { finalizedAt: null } });
        expect(store.countTestRuns(["queued", "running"], project.id)).toBe(0);
        expect(manager.registrationSettled(project.id)).toBe(false);
      } finally { release(); }
      await vi.waitFor(() => expect(store.getTestRun(run.id)?.telemetry?.finalizedAt).toEqual(expect.any(String)));
      await vi.waitFor(() => expect(manager.registrationSettled(project.id)).toBe(true));
      expect(store.getTestRun(run.id)).toMatchObject({ phase: "cancelled", startedAt: null });
    });

    it("stays unsettled while process cleanup is unconfirmed and settles after a confirmed retry", async () => {
      const { store, project, manager, worktree, command } = fixture();
      const job = command(20);
      job.args = ["-e", "console.log('ready'); setInterval(() => {}, 1000)"];
      const run = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/unconfirmed"), command: job, environment: resolved(), actor: "local-user" });
      await vi.waitFor(() => expect(store.getTestRun(run.id)?.logs).toContain("ready"));
      const stop = vi.spyOn(OwnedProcessGroup.prototype, "stop").mockRejectedValue(new Error("inspection unavailable"));
      try {
        await manager.cancel(run.id, "local-user");
        await vi.waitFor(() => expect(store.getTestRun(run.id)?.telemetry?.cleanup).toBe("failed"));
        expect(manager.registrationSettled(project.id)).toBe(false);
      } finally { stop.mockRestore(); }
      await manager.cancel(run.id, "local-user");
      await vi.waitFor(() => expect(store.getTestRun(run.id)?.telemetry?.finalizedAt).toEqual(expect.any(String)));
      await vi.waitFor(() => expect(manager.registrationSettled(project.id)).toBe(true));
      expect(store.getTestRun(run.id)).toMatchObject({ phase: "cancelled", telemetry: { cleanup: "confirmed" } });
    });
  });
});

describe("TestJobManager installation fence", () => {
  it("refuses a run without a requester that a fence refuses at dispatch, and its replay, after it was queued", async () => {
    const { store, project, manager, worktree, command } = fixture();
    manager.setLimit(1);
    let live = false;
    const fence = vi.fn((run: TestRun) => { if (live && run.actor === "installation") throw new Error("claim_conflict"); });
    manager.configureInstallationFence(fence);
    const blocking = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/blocking"), command: command(60_000), environment: resolved(), actor: "local-user" });
    const queued = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/fenced"), command: command(10), environment: resolved(), actor: "installation", idempotencyKey: "fence-1" });
    await vi.waitFor(() => expect(store.getTestRun(blocking.id)?.phase).toBe("running"));
    // The fence admitted the first run while nothing was live; the second waits for the slot.
    expect(fence).toHaveBeenCalledWith(expect.objectContaining({ id: blocking.id }));
    expect(store.getTestRun(queued.id)?.phase).toBe("queued");

    live = true;
    expect(() => manager.replay("installation", "fence-1", project.id, "/tmp/fenced", "node:test")).toThrow("claim_conflict");
    await manager.cancel(blocking.id, "local-user");
    await vi.waitFor(() => expect(store.getTestRun(queued.id)?.phase).toBe("failed"));
    expect(store.getTestRun(queued.id)).toMatchObject({ startedAt: null, exitCode: null, source: { reasonCodes: expect.arrayContaining(["authorization_refused"]) } });
    expect(JSON.stringify(store.getTestRun(queued.id))).not.toContain("claim_conflict");
    expect(fence).toHaveBeenCalledWith(expect.objectContaining({ id: queued.id }));
  });

  it("runs a run without a requester that the fence admits, and keeps the last configured fence", async () => {
    const { store, project, manager, worktree, command } = fixture();
    const replaced = vi.fn(() => { throw new Error("replaced"); });
    const current = vi.fn();
    manager.configureInstallationFence(replaced);
    manager.configureInstallationFence(current);
    const run = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/admitted"), command: command(10), environment: resolved(), actor: "installation" });
    await vi.waitFor(() => expect(store.getTestRun(run.id)?.phase).toBe("passed"));
    expect(replaced).not.toHaveBeenCalled();
    expect(current).toHaveBeenCalledWith(expect.objectContaining({ id: run.id }));
  });
});

/**
 * Runs admitted by the operation registry (D3-7). The manager persists the
 * origin with the first write, asks the detached recheck at dispatch, and
 * cancels only for the originating session.
 */
describe("TestJobManager registry jobs", () => {
  const session = (overrides: Partial<ClaimHolder> = {}): ClaimHolder => ({
    id: randomUUID(), generation: 1,
    binding: { kind: "credential", credentialId: "installation-credential", generation: 1, path: "installation_token" }, ...overrides,
  });

  function registry() {
    const f = fixture();
    const marker = (name: string) => join(f.project.repositoryPath, name);
    /** A command that leaves a file, so "no process" is observed rather than inferred. */
    const writes = (name: string, script = ""): TestCommand => {
      const command = f.command(10);
      command.preset.timeoutMs = 30_000;
      command.args = ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker(name))}, ""); ${script}`];
      return command;
    };
    const input = (name: string, options: { key?: string; holder?: ClaimHolder; reservationId?: string; script?: string } = {}) => {
      const holder = options.holder ?? session(), path = `/tmp/registry-${name}`, principal = { kind: "installation" } as const;
      const binding = holder.binding;
      const origin: TestRunOrigin = {
        registrationId: f.project.id, projectId: null, mappingVersion: 1, reservationId: options.reservationId ?? null, session: holder, principal, args: [],
        intent: options.key !== undefined && binding.kind === "credential" ? {
          principal, credentialId: binding.credentialId, credentialGeneration: binding.generation, projectId: null,
          worktree: path, preset: "node:test", key: options.key, digest: "a".repeat(64), digestVersion: 1,
        } : null,
      };
      return { projectId: f.project.id, worktree: f.worktree(path), command: writes(name, options.script), environment: resolved(), actor: "installation",
        origin, reauthorize: vi.fn<(run: Readonly<TestRun>, stored: TestRunOrigin) => void>(), idempotencyKey: options.key };
    };
    const settled = (id: string) => vi.waitFor(() => expect(f.store.getTestRun(id)?.telemetry?.finalizedAt).toEqual(expect.any(String)), { timeout: 5_000 });
    /** Occupies the only slot until the returned function stops it. */
    const occupy = async () => {
      f.manager.setLimit(1);
      const blocker = f.manager.enqueue({ projectId: f.project.id, worktree: f.worktree("/tmp/registry-blocker"), command: f.command(60_000), environment: resolved(), actor: "local-user" });
      await vi.waitFor(() => expect(f.store.getTestRun(blocker.id)?.phase).toBe("running"), { timeout: 5_000 });
      return () => f.manager.cancel(blocker.id, "local-user");
    };
    return { ...f, marker, input, settled, occupy };
  }

  it("keeps one run and one origin for a retried key, and accepts the key again only for another credential generation", async () => {
    const { store, manager, input, settled } = registry();
    const first = input("keyed", { key: "attempt-1" }), commit = vi.fn();
    const run = manager.enqueue(first, commit);
    expect(commit).toHaveBeenCalledOnce();
    // While the run is queued or running, and after it has finished.
    for (const wait of [async () => undefined, () => settled(run.id)]) {
      await wait();
      expect(() => manager.enqueue(input("keyed", { key: "attempt-1" }), commit)).toThrow(expect.objectContaining({ code: "intent_conflict" }));
    }
    expect(commit).toHaveBeenCalledOnce();
    expect(store.listTestRuns()).toHaveLength(1);
    expect(store.findTestRunIntents("installation-credential", 1, "attempt-1")).toEqual([{ ...first.origin, runId: run.id }]);

    const rotated = session({ binding: { kind: "credential", credentialId: "installation-credential", generation: 2, path: "installation_token" } });
    expect(manager.enqueue(input("rotated", { key: "attempt-1", holder: rotated }), commit).id).not.toBe(run.id);
  });

  it("commits after every refusal and before the first write", async () => {
    const { store, manager, input, worktree } = registry();
    const commit = vi.fn(() => { expect(store.listTestRuns()).toEqual([]); });
    const refused = (change: object, code: string | RegExp) => {
      const attempt = () => manager.enqueue({ ...input("refused"), ...change }, commit);
      expect(attempt).toThrow(typeof code === "string" ? expect.objectContaining({ code }) : code);
    };
    refused({ origin: undefined }, "authorization_unavailable");
    refused({ reauthorize: undefined }, "authorization_unavailable");
    refused({ preparation: { prepare: vi.fn(), observe: vi.fn(), dispose: vi.fn() } }, "authorization_unavailable");
    const queued = vi.spyOn(store, "countTestRuns").mockReturnValue(100);
    refused({}, "queue_full");
    queued.mockRestore();
    manager.configurePathAdmission(paths => { if (paths.includes("/tmp/excluded")) throw new Error("path excluded"); });
    refused({ worktree: worktree("/tmp/excluded") }, "path_unavailable");
    expect(commit).not.toHaveBeenCalled();
    expect(store.listTestRuns()).toEqual([]);

    // Neither an origin nor a recheck can be left out by dropping the commit.
    expect(() => manager.enqueue({ ...input("bare"), reauthorize: undefined })).toThrow(expect.objectContaining({ code: "authorization_unavailable" }));

    const run = manager.enqueue(input("committed"), commit);
    expect(commit).toHaveBeenCalledOnce();
    expect(store.getTestRunOrigin(run.id)).not.toBeNull();

    expect(manager.acceptsRuns()).toBe(true);
    manager.blockAdmission("remote_execution_cleanup_unconfirmed");
    expect(manager.acceptsRuns()).toBe(false);
    refused({}, "queue_unavailable");
    refused({ origin: undefined }, "queue_unavailable");
    expect(commit).toHaveBeenCalledOnce();
  });

  it("stores and starts nothing when the commit or the first write fails", async () => {
    const { store, manager, input, marker } = registry();
    expect(() => manager.enqueue(input("uncommitted", { key: "k" }), () => { throw new Error("commit refused"); })).toThrow("commit refused");
    const save = vi.spyOn(store, "saveTestRun").mockImplementationOnce(() => { throw new Error("disk full"); });
    const failing = input("unsaved", { key: "k" });
    expect(() => manager.enqueue(failing, vi.fn())).toThrow("disk full");
    save.mockRestore();
    expect(store.listTestRuns()).toEqual([]);
    expect(store.findTestRunIntents("installation-credential", 1, "k")).toEqual([]);
    // The queue stays open, and the key was never used.
    const next = manager.enqueue(input("saved", { key: "k" }), vi.fn());
    await vi.waitFor(() => expect(store.getTestRun(next.id)?.phase).toBe("passed"), { timeout: 5_000 });
    expect([existsSync(marker("uncommitted")), existsSync(marker("unsaved")), existsSync(marker("saved"))]).toEqual([false, false, true]);
    expect(failing.reauthorize).not.toHaveBeenCalled();
  });

  it("rechecks the stored origin before the preparation and again immediately before the spawn", async () => {
    const { store, manager, input, marker } = registry();
    const job = input("rechecked", { key: "k", reservationId: randomUUID() });
    job.reauthorize.mockImplementation((current, stored) => {
      expect(stored).toEqual(job.origin);
      expect(current).toMatchObject({ projectId: job.projectId, worktreePath: job.worktree.path, presetId: "node:test", phase: "queued" });
      expect(existsSync(marker("rechecked"))).toBe(false);
    });
    const fence = vi.fn();
    manager.configureInstallationFence(fence);
    const run = manager.enqueue(job, vi.fn());
    expect(job.reauthorize).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(store.getTestRun(run.id)?.phase).toBe("passed"), { timeout: 5_000 });
    expect(job.reauthorize).toHaveBeenCalledTimes(2);
    // The registry's decision replaces the fence for runs without an origin.
    expect(fence).not.toHaveBeenCalled();
  });

  it.each([
    ["at the start of the preparation", 1, false], ["immediately before the spawn", 2, false],
    ["while its source is observed", 2, true], ["immediately before the spawn after the observation", 3, true],
  ])("finalizes a run refused %s without a process, records why and releases its slot", async (_label, refusedCall, observed) => {
    const { store, project, manager, input, marker, settled, worktree, command, logs } = registry();
    const logged = [vi.spyOn(logs, "controller"), vi.spyOn(logs, "test")];
    manager.setLimit(1);
    const job = input("denied", { key: "k", reservationId: randomUUID() });
    let calls = 0;
    job.reauthorize.mockImplementation(() => { if (++calls === refusedCall) throw new Error("claim holder is gone"); });
    const run: TestRun = manager.enqueue({ ...job, ...(observed ? { sourceObservation: cleanSource(), observe: async () => {
      manager.revalidateRequester(run.id);
      return cleanSource();
    } } : {}) }, vi.fn());
    const next = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/registry-next"), command: command(5), environment: resolved(), actor: "local-user" });
    await settled(run.id);
    expect(store.getTestRun(run.id)).toMatchObject({ phase: "failed", startedAt: null, exitCode: null,
      telemetry: { termination: "rejected", cleanup: "not_required", spawnedAt: null } });
    expect(calls).toBe(refusedCall);
    const reasons = store.getTestRun(run.id)!.source.reasonCodes;
    expect(reasons).toContain("authorization_refused");
    for (const other of ["source_preflight_failed", "preparation_failed"]) expect(reasons).not.toContain(other);
    expect(store.getTestSummary(project.id, run.id)?.summary.sourceReasonCodes).toEqual(reasons);
    // The denial's own text stays out of the record and the logs.
    expect(store.getTestRun(run.id)?.error).toBe("Uprawnienia lub rezerwacja zmieniły się przed startem testu.");
    expect(JSON.stringify([store.getTestRun(run.id), logged.map(spy => spy.mock.calls)])).not.toContain("claim holder is gone");
    await vi.waitFor(() => expect(store.getTestRun(next.id)?.phase).toBe("passed"), { timeout: 5_000 });
    expect(existsSync(marker("denied"))).toBe(false);
    // The refused run still answers for its key.
    expect(store.findTestRunIntents("installation-credential", 1, "k")).toMatchObject([{ runId: run.id }]);
  });

  it("refuses an asynchronous recheck and a stored origin whose recheck is missing, never as controller work", async () => {
    const { store, manager, input, marker, settled } = registry();
    const fence = vi.fn();
    manager.configureInstallationFence(fence);
    const asynchronous = manager.enqueue({ ...input("asynchronous"), reauthorize: (async () => { throw new Error("late"); }) as () => void }, vi.fn());
    await settled(asynchronous.id);
    // A queued row with an origin that this manager did not admit, such as one from another owner.
    const release = await registryRow();
    manager.setLimit(2);
    await settled(release);
    for (const id of [asynchronous.id, release]) expect(store.getTestRun(id)).toMatchObject({ phase: "failed", startedAt: null, telemetry: { spawnedAt: null } });
    expect([existsSync(marker("asynchronous")), existsSync(marker("orphan"))]).toEqual([false, false]);
    expect(fence).not.toHaveBeenCalled();

    async function registryRow(): Promise<string> {
      const { origin, command, worktree } = input("orphan"), id = randomUUID();
      store.saveTestRun({ ...store.getTestRun(asynchronous.id)!, id, phase: "queued", finishedAt: null, error: null, worktreePath: worktree.path,
        args: command.args, telemetry: undefined }, undefined, undefined, origin);
      return id;
    }
  });

  it("runs unclaimed work after its requester's transport and session are gone", async () => {
    const { store, manager, input, marker, occupy } = registry();
    const release = await occupy();
    const transport = new AbortController(), job = input("detached", { key: "k" });
    // The detached recheck sees the durable grant only; nothing it reads belongs to the transport.
    const grants = { live: true };
    job.reauthorize.mockImplementation(() => { if (!grants.live) throw new Error("revoked"); });
    const run = manager.enqueue(job, () => { if (transport.signal.aborted) throw new Error("request_cancelled"); });
    transport.abort();
    expect(store.getTestRun(run.id)?.phase).toBe("queued");
    await release();
    await vi.waitFor(() => expect(store.getTestRun(run.id)?.phase).toBe("passed"), { timeout: 5_000 });
    expect(existsSync(marker("detached"))).toBe(true);
    expect(store.getTestRun(run.id)?.telemetry).toMatchObject({ termination: "exit", cleanup: "confirmed" });
  });

  it("cancels a queued run only for its originating session and refuses the ended run before committing", async () => {
    const { store, manager, input, marker, occupy, settled } = registry();
    const release = await occupy();
    const holder = session(), run = manager.enqueue(input("cancelled", { key: "k", holder }), vi.fn());
    const commit = vi.fn(() => { expect(store.getTestRun(run.id)?.phase).toBe("queued"); });
    for (const other of [
      session(), // a new session on the same credential
      { ...holder, generation: 2 },
      { ...holder, binding: { ...holder.binding, generation: 2 } as ClaimHolder["binding"] }, // a rotated credential
    ]) expect(() => manager.cancelIntent(run.id, other, commit)).toThrow(expect.objectContaining({ code: "not_originating_session" }));
    // The printable actor of a registry run authorizes nothing on the controller's own path.
    await expect(manager.cancel(run.id, "installation")).rejects.toThrow("autor");
    await expect(manager.cancel(run.id, "local-user")).rejects.toThrow("autor");
    expect(() => manager.cancelIntent(randomUUID(), holder, commit)).toThrow(expect.objectContaining({ code: "not_originating_session" }));
    expect(commit).not.toHaveBeenCalled();
    expect(store.getTestRun(run.id)?.phase).toBe("queued");

    expect(manager.cancelIntent(run.id, structuredClone(holder), commit)).toMatchObject({ phase: "cancelled", startedAt: null });
    expect(commit).toHaveBeenCalledOnce();
    // Refused both while its finalization runs and after it.
    expect(() => manager.cancelIntent(run.id, holder, commit)).toThrow(expect.objectContaining({ code: "run_terminal" }));
    await settled(run.id);
    expect(() => manager.cancelIntent(run.id, holder, commit)).toThrow(expect.objectContaining({ code: "run_terminal" }));
    expect(commit).toHaveBeenCalledOnce();
    await release();
    await vi.waitFor(() => expect(manager.status()).toMatchObject({ running: 0, queued: 0 }), { timeout: 5_000 });
    expect(existsSync(marker("cancelled"))).toBe(false);
  });

  it("does not wait for a cancelled run's log, and changes nothing when the cancellation is not committed", async () => {
    const { store, manager, input, occupy, settled, logs } = registry();
    await occupy();
    const holder = session(), run = manager.enqueue(input("uncommitted-cancel", { holder }), vi.fn());
    expect(() => manager.cancelIntent(run.id, holder, () => { throw new Error("commit refused"); })).toThrow("commit refused");
    expect(store.getTestRun(run.id)).toMatchObject({ phase: "queued", telemetry: { stopRequestedAt: null } });
    let close!: () => void;
    const closing = new Promise<void>(resolve => { close = resolve; });
    const finish = vi.spyOn(logs, "finishTest").mockImplementation(() => closing);
    try {
      expect(manager.cancelIntent(run.id, holder, vi.fn()).phase).toBe("cancelled");
      await vi.waitFor(() => expect(finish).toHaveBeenCalled(), { timeout: 5_000 });
      // The decision is durable; release of the run is not reported before its finalization.
      expect(store.getTestRun(run.id)).toMatchObject({ phase: "cancelled", telemetry: { finalizedAt: null } });
      expect(manager.administrativeEvidence(run.id)).toMatchObject({ finalizing: true });
    } finally { close(); }
    await settled(run.id);
  });

  it("records only the intent for a running process and reports the outcome after its cleanup", async () => {
    const { store, manager, input, marker, settled } = registry();
    const holder = session();
    const run = manager.enqueue(input("running", { holder, script: "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 100)); console.log('ready'); setInterval(() => {}, 1000);" }), vi.fn());
    await vi.waitFor(() => expect(store.getTestRun(run.id)?.logs).toContain("ready"), { timeout: 5_000 });
    const commit = vi.fn();
    expect(() => manager.cancelIntent(run.id, session(), commit)).toThrow(expect.objectContaining({ code: "not_originating_session" }));
    expect(manager.cancelIntent(run.id, holder, commit)).toMatchObject({ phase: "running", finishedAt: null });
    expect(commit).toHaveBeenCalledOnce();
    await settled(run.id);
    expect(store.getTestRun(run.id)).toMatchObject({ phase: "cancelled", telemetry: { termination: "cancel", cleanup: "confirmed" } });
    expect(existsSync(marker("running"))).toBe(true);
    expect(() => manager.cancelIntent(run.id, holder, commit)).toThrow(expect.objectContaining({ code: "run_terminal" }));
  });
});
