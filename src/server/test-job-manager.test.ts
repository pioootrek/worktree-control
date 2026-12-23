// test-tier: heavy (child processes, real clocks)
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { TestCommand } from "./test-command";
import type { TestRun, TestSourceObservation, Worktree } from "@/shared/contracts";
import { OwnedProcessGroup } from "./owned-process-group";
import { nullLogWriter } from "./log-writer";
import { SqliteStateStore } from "./sqlite-store";
import { TestJobManager } from "./test-job-manager";
import type { ResolvedTestEnvironment } from "@/server/modules/environments";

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
  const project = store.addProject({ name: "App", repositoryPath: directory, port: 3210, executable: "node", args: [] });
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
    expect(store.getTestRun(run.id)).toMatchObject({ startedAt: null, source: { attribution: "uncertain", processOutcome: null, reasonCodes: expect.arrayContaining(["source_preflight_failed"]) } });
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

  it("does not stop active runs when the global limit is lowered", async () => {
    const { store, project, manager, worktree, command } = fixture();
    manager.setLimit(2);
    const first = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/a"), command: command(250), environment: resolved(), actor: "local-user" });
    const second = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/b"), command: command(250), environment: resolved(), actor: "local-user" });

    await vi.waitFor(() => expect(manager.status()).toMatchObject({ running: 2, queued: 0 }));
    manager.setLimit(1);
    const third = manager.enqueue({ projectId: project.id, worktree: worktree("/tmp/c"), command: command(10), environment: resolved(), actor: "local-user" });

    expect(store.getTestRun(first.id)?.phase).toBe("running");
    expect(store.getTestRun(second.id)?.phase).toBe("running");
    expect(store.getTestRun(third.id)?.phase).toBe("queued");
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

  it("deduplicates agent retries by actor and idempotency key", async () => {
    const { store, project, manager, worktree, command } = fixture();
    const input = { projectId: project.id, worktree: worktree("/tmp/a"), command: command(20), environment: resolved(), actor: "agent:mcp:one", idempotencyKey: "attempt-1" };
    const first = manager.enqueue(input);
    expect(manager.enqueue(input).id).toBe(first.id);
    expect(() => manager.enqueue({ ...input, command: { ...input.command, preset: { ...input.command.preset, id: "node:build" } } })).toThrow("idempotencji");
    await manager.cancel(first.id, "local-user");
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
      const other = store.addProject({ name: "Other", repositoryPath: join(project.repositoryPath, "other"), port: 3211, executable: "node", args: [] });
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
    expect(store.getTestRun(queued.id)).toMatchObject({ startedAt: null, exitCode: null });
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
