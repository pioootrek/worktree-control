// test-tier: heavy (durable SQLite stores)
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { Worktree } from "@/shared/contracts";
import { systemPorts, type SystemOptions } from "./bootstrap/system";
import { ControlService } from "./control-service";
import { runtimeEffectsOf, runtimeStep } from "./control-service-runtime-fixture";
import type { GitWorktreeReader } from "./git-worktrees";
import { nullLogWriter } from "./log-writer";
import { ProjectLifecycle } from "./modules/lifecycle";
import type { ProcessManager } from "./process-manager";
import { SqliteStateStore } from "./sqlite-store";
import type { ProjectTestCommandResolver } from "./test-command";
import type { TestJobManager } from "./test-job-manager";
import { AllowlistedWorktreeCacheCleaner, WorktreeStorageManager } from "./worktree-storage";
import { addRegistration } from "../../tests/support/stored-state";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** The facade and the system ports over one store and lifecycle, with a cache deletion that stops before it removes anything. */
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "worktree-control-storage-service-"));
  directories.push(directory);
  const path = join(directory, "web"), cache = join(path, ".next");
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(path, "package.json"), JSON.stringify({ dependencies: { next: "16.0.0" } }));
  const store = new SqliteStateStore(join(directory, "state.sqlite3"));
  const project = addRegistration(store, { name: "Web", repositoryPath: path, port: 3301, executable: "pnpm", args: ["run", "dev"] });
  const worktree: Worktree = { path, head: "abc", shortHead: "abc", branch: "main", detached: false, locked: false, prunable: false, dirty: false };
  const git = { list: vi.fn(async () => [worktree]), listTrees: vi.fn(async () => [worktree]), close: vi.fn() } as unknown as GitWorktreeReader;
  const order: string[] = [];
  const start = vi.fn(async () => { order.push("started"); });
  const processes = {
    snapshot: vi.fn(() => ({
      phase: "stopped", pid: null, worktreePath: null, startedAt: null, error: null, failure: null, logs: [],
      resources: { status: "idle", currentRssBytes: null, peakRssBytes: null, cpuPercent: null, processCount: null, sampledAt: null, sampleAgeSeconds: null, warningThresholdBytes: null, history: [] },
    })),
    statusSummary: vi.fn(() => ({ phase: "stopped", worktreePath: null, startedAt: null, failureCode: null, ownsProcess: false })),
    start,
    stop: vi.fn(async () => undefined),
    stopAll: vi.fn(async () => { order.push("processes-stopped"); }),
  } as unknown as ProcessManager;
  const commands = { resolve: vi.fn(() => ({
    preset: "node" as const, executable: "pnpm", args: ["run", "dev"], portMethod: "environment" as const,
    tls: { mode: "off" as const, keyPath: null, certPath: null, caPath: null },
  })) };
  const testCommands = {
    resolve: vi.fn(() => ({
      preset: { id: "node:test", name: "test", adapter: "node" as const, timeoutMs: 30_000 }, executable: "pnpm", args: ["run", "test"], cwd: path,
    })),
    discover: vi.fn(() => []),
  } as unknown as ProjectTestCommandResolver;
  const enqueue = vi.fn(() => { order.push("enqueued"); return { id: "run-1" }; });
  const tests = { enqueue, status: vi.fn(() => ({ limit: 1, running: 0, queued: 0 })), shutdown: vi.fn(async () => undefined) } as unknown as TestJobManager;
  const lifecycle = new ProjectLifecycle(store, processes);
  const storage = new WorktreeStorageManager(store, lifecycle, {
    scan: async (worktreePath) => ({ worktreePath, totalBytes: 1, nextBytes: 0, nextCacheBytes: 0, nodeModulesBytes: 0, topDirectories: [] }),
  });
  const service = new ControlService(store, git, processes, undefined, commands, storage, undefined, testCommands, tests, lifecycle);

  let entered!: () => void, open!: () => void;
  const removing = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { open = resolve; });
  const cleaner = new AllowlistedWorktreeCacheCleaner();
  const ports = systemPorts(store, {
    lifecycle, git: git as unknown as SystemOptions["git"], processes, storage, logs: nullLogWriter, changed: () => undefined, directories: { list: vi.fn() }, mcp: {} as SystemOptions["mcp"],
    cacheCleaner: {
      inspect: (worktreePath, kind) => cleaner.inspect(worktreePath, kind),
      async remove(inspected) { entered(); await gate; await cleaner.remove(inspected); order.push("deleted"); },
    },
  });
  const deleteCache = async () => {
    const prepared = await ports.prepareCacheDeletion({ registrationId: project.id, worktreePath: path, cache: "next" }, undefined);
    try { return await prepared.remove({ kind: "operator" }, async () => undefined); } finally { prepared.release(); }
  };
  const effects = runtimeEffectsOf(service, processes, () => [worktree]);
  return { store, project, path, cache, service, storage, order, start, enqueue, removing, open: () => open(), deleteCache,
    startServer: () => runtimeStep(service, store, effects, project.id, "start", path) };
}

describe("ControlService around a cache deletion", () => {
  it("lets a server start and a test enqueue wait until the deletion has ended", async () => {
    const f = fixture();
    const deletion = f.deleteCache();
    await f.removing;
    const starting = f.startServer();
    const enqueueing = f.service.enqueueTest(f.project.id, f.path, "node:test");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.order).toEqual([]);
    expect(existsSync(f.cache)).toBe(true);

    f.open();
    expect(await deletion).toMatchObject({ removed: true });
    await starting;
    await enqueueing;
    expect(f.order[0]).toBe("deleted");
    expect(f.start).toHaveBeenCalledOnce();
    expect(f.enqueue).toHaveBeenCalledOnce();
    await f.storage.close();
    f.store.close();
  });

  it("stops owned processes while draining the deletion and closes persistence last", async () => {
    const f = fixture();
    const closeStore = f.store.closeAfterDrain.bind(f.store);
    vi.spyOn(f.store, "closeAfterDrain").mockImplementation(async () => { f.order.push("store-closed"); await closeStore(); });
    const deletion = f.deleteCache();
    await f.removing;
    const shutdown = f.service.shutdown();
    await vi.waitFor(() => expect(f.order).toEqual(["processes-stopped"]));
    f.open();
    expect(await deletion).toMatchObject({ removed: true });
    await shutdown;
    expect(f.order).toEqual(["processes-stopped", "deleted", "store-closed"]);
  });
});
