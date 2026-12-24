// test-tier: heavy (durable SQLite stores)
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RuntimeSnapshot } from "@/shared/contracts";
import { parseGodotWebConfig, type GodotWebConfig, type WebExportStatus } from "@/shared/contracts/godot-web";
import { accountId } from "@/shared/contracts/operations";
import { fixtureHolder, sessionClaimFixture } from "../control-service-runtime-fixture";
import { DirectoryBrowser } from "../directory-browser";
import { ProjectLaunchCommandResolver } from "../launch-command";
import { nullLogWriter } from "../log-writer";
import { GodotWebService } from "../modules/godot-web";
import { LifecycleHoldRefused, ProjectLifecycle } from "../modules/lifecycle";
import { OperationError, type ReleaseContext } from "../modules/operations";
import { resolveAppPaths } from "../paths";
import type { RuntimeStatusSummary } from "../process-manager";
import { SqliteStateStore } from "../sqlite-store";
import type { ClaimHolder } from "../state-store";
import { ownedFixtureDatabase } from "../unmanaged-sqlite-fixture";
import { AllowlistedWorktreeCacheCleaner, WorktreeStorageManager } from "../worktree-storage";
import { systemPorts, type SystemOptions } from "./system";

/**
 * D3-8a: the system ports over one strict controller store, the real lifecycle,
 * storage manager and cache cleaner, and real directories. Git and the managed
 * process are stubs, and the commit is the test's own: the operations module
 * covers what the runner decides in it.
 */
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

const registrationId = "11111111-1111-4111-8111-111111111111";
const alice = { kind: "account" as const, accountId: accountId("alice") };
const conflict = (reason: string) => ({ category: "conflict", reason });
const unavailable = (reason: string) => ({ category: "unavailable", reason });
const config = (exporter: object = { kind: "command", command: ["node", "export.mjs"], outputDirectory: "out" }): GodotWebConfig =>
  parseGodotWebConfig({ exporter, watch: { paths: ["src"] } });

async function fixture(change: Partial<SystemOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), "bootstrap-system-"));
  const main = join(root, "main"), other = join(root, "other"), cache = join(main, ".next");
  for (const directory of [join(cache, "cache"), join(main, "src"), other]) mkdirSync(directory, { recursive: true });
  writeFileSync(join(main, "package.json"), JSON.stringify({ dependencies: { next: "16.0.0" } }));
  writeFileSync(join(main, "project.godot"), "config_version=5\n");
  writeFileSync(join(main, "export.mjs"), "");
  const store = new SqliteStateStore(resolveAppPaths(join(root, "data"), join(root, "state")).databasePath, undefined, { admission: "strict" });
  cleanup.push(async () => { await store.closeAfterDrain(); rmSync(root, { recursive: true, force: true }); });
  const admitted = <T>(operation: () => T) => store.admission.run(operation);
  const time = new Date().toISOString();
  await admitted(() => {
    store.saveKnowledgeProject({ id: "project-a", name: "A", status: "active", revision: 1, createdAt: time, updatedAt: time }, "fixture");
    store.projectCreationWriter().attach("project-a", {
      id: registrationId, name: "A", repositoryPath: main, selectedWorktreePath: main, port: 4100,
      launchPreset: "node", godotWeb: null, executable: "node", args: ["server.js"],
    }, "fixture", time);
  });

  const stopped: RuntimeStatusSummary = { phase: "stopped", worktreePath: null, startedAt: null, failureCode: null, ownsProcess: false };
  const state = { runtime: stopped, logs: [] as string[] };
  const runs = (phase: RuntimeStatusSummary["phase"], worktreePath = main, ownsProcess = true) => {
    state.runtime = { ...stopped, phase, worktreePath, ownsProcess };
  };
  const processes = {
    statusSummary: () => state.runtime,
    snapshot: () => ({ ...state.runtime, pid: null, error: null, failure: null, logs: state.logs, resources: {} }) as unknown as RuntimeSnapshot,
  };
  const listTrees = vi.fn(async (_repository: string, options?: { signal?: AbortSignal }): Promise<Array<{ path: string; prunable: boolean }>> => {
    options?.signal?.throwIfAborted();
    return [{ path: main, prunable: false }, { path: other, prunable: false }, { path: join(root, "gone"), prunable: true }];
  });
  const git = { listTrees } as unknown as SystemOptions["git"];
  const lifecycle = new ProjectLifecycle(store, processes);
  const scanGate = { open: () => undefined as void, wait: Promise.resolve() as Promise<void> };
  const holdScans = () => { scanGate.wait = new Promise(resolve => { scanGate.open = () => resolve(); }); };
  const scan = vi.fn(async (worktreePath: string) => {
    await scanGate.wait;
    return { worktreePath, totalBytes: 100, nextBytes: 40, nextCacheBytes: 30, nodeModulesBytes: 20, topDirectories: [] };
  });
  const storage = new WorktreeStorageManager(store, lifecycle, { scan });
  cleanup.push(async () => { scanGate.open(); await storage.close(); });
  const holder: { service?: GodotWebService } = {};
  const godotWeb = new GodotWebService({
    storeRoot: join(root, "exports"), store, git: {} as never, processes, jobs: {} as never, lifecycle, logs: nullLogWriter, notify: () => undefined,
    commands: new ProjectLaunchCommandResolver({ executable: "node", args: ["preview.js"], publicDirectory: id => holder.service!.publicDirectory(id) }),
  });
  holder.service = godotWeb;

  /** The real cleaner with a stop after the inspection and before the confirmation. */
  const real = new AllowlistedWorktreeCacheCleaner();
  const hooks: { inspected?: () => unknown; removing?: () => unknown } = {};
  const cacheCleaner: SystemOptions["cacheCleaner"] = {
    async inspect(path, kind) { const found = await real.inspect(path, kind); await hooks.inspected?.(); return found; },
    async remove(inspected) { await hooks.removing?.(); await real.remove(inspected); },
  };
  const logs = { controller: vi.fn() }, changed = vi.fn(), diagnostics = vi.fn<SystemOptions["mcp"]["diagnostics"]>();
  const ports = systemPorts(store, {
    lifecycle, git, processes, storage, godotWeb, directories: new DirectoryBrowser(root), logs, changed, cacheCleaner,
    mcp: {
      diagnostics, listen: "127.0.0.1:4317",
      server: () => ({ phase: "running", endpoint: "http://127.0.0.1:4318/mcp", transport: "streamable-http", network: "loopback", authentication: "bearer", activeSessions: 1 }),
    },
    ...change,
  });

  const claim = (worktreePath: string, by: ClaimHolder = fixtureHolder()) => admitted(() => sessionClaimFixture(store, registrationId, worktreePath, by));
  /** The decision the runner hands over: the slot as it is now, and the session of `caller`. */
  const release = (caller: ClaimHolder | null = null) => admitted(() => {
    // One instant for the whole decision: the claim store refuses a read earlier than the last one it answered.
    const now = Date.now();
    return {
      now, ownsSession: (session: ClaimHolder | null) => session !== null && session.id === caller?.id,
      resources: { registration: { projectId: "project-a" }, slot: { version: store.claimSlots().readSlot(registrationId, now)!.version } },
    } as unknown as ReleaseContext;
  });
  const audit = () => admitted(() => (ownedFixtureDatabase(store)
    .prepare("SELECT event_type AS event, actor, details_json AS details FROM audit_events WHERE event_type LIKE 'worktree_cache.%' ORDER BY id").all() as
    Array<{ event: string; actor: string; details: string }>).map(row => ({ ...row, details: JSON.parse(row.details) as unknown })));
  /** Neither a hold nor a permit of the registration is left. */
  const free = async () => {
    (await lifecycle.holdRegistration(registrationId, AbortSignal.timeout(1_000))).release();
    const permit = lifecycle.acquireMaintenance(registrationId, main);
    expect(permit).not.toBeNull();
    permit!();
  };
  const project = () => admitted(() => store.getProject(registrationId)!);
  return {
    root, main, other, cache, store, admitted, state, runs, processes, listTrees, lifecycle, scan, holdScans, openScans: () => scanGate.open(), storage, godotWeb,
    hooks, logs, changed, diagnostics, ports, claim, release, audit, free, project,
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

/** The typed refusal of `work`; anything else fails the test. */
async function refusal(work: Promise<unknown>) {
  const error = await work.then(() => { throw new Error("expected a refusal"); }, (reason: unknown) => reason);
  if (!(error instanceof OperationError)) throw error;
  return { category: error.category, reason: error.reason };
}

async function refresh(f: Fixture, worktreePath = f.main, recheck: () => { now: number } = () => ({ now: Date.now() }), commit: () => void = () => undefined) {
  const prepared = await f.ports.prepareStorageRefresh({ registrationId, worktreePath }, undefined);
  try { return await f.admitted(() => prepared.queue({ by: alice, recheck }, commit)); } finally { prepared.release(); }
}

async function deleteCache(f: Fixture, commit: () => Promise<void> = async () => undefined, worktreePath = f.main) {
  const prepared = await f.ports.prepareCacheDeletion({ registrationId, worktreePath, cache: "next" }, undefined);
  try { return await prepared.remove(alice, commit); } finally { prepared.release(); }
}

describe("storage", () => {
  const read = (f: Fixture, worktreePaths?: string[]) => f.admitted(() =>
    f.ports.read({ operation: "storage.read", input: { registrationId, ...(worktreePaths ? { worktreePaths } : {}) } }, { logs: false, config: false, holder: () => false }));

  it("answers a read from stored measurements only: the selected worktree by default, an unknown path as unmeasured, never a scan", async () => {
    const f = await fixture();
    expect(await read(f)).toMatchObject({ snapshots: [{ worktreePath: f.main, status: "unmeasured" }], detail: { worktreePath: f.main } });
    const several = await read(f, [f.main, "/etc"]);
    expect(several).toMatchObject({ snapshots: [{ status: "unmeasured" }, { worktreePath: "/etc", status: "unmeasured", totalBytes: null }] });
    expect(several).not.toHaveProperty("detail");
    expect(f.scan).not.toHaveBeenCalled();
    expect(f.listTrees).not.toHaveBeenCalled();
  });

  it("queues one scan for a discovered worktree and joins the pending one", async () => {
    const f = await fixture();
    f.holdScans();
    expect(await refresh(f)).toEqual({ registrationId, worktreePath: f.main, outcome: "queued" });
    expect(await refresh(f)).toEqual({ registrationId, worktreePath: f.main, outcome: "already_pending" });
    f.openScans();
    await vi.waitFor(async () => expect(await read(f)).toMatchObject({ snapshots: [{ status: "available", totalBytes: 100 }] }));
    expect(f.scan).toHaveBeenCalledOnce();
    expect(f.logs.controller).toHaveBeenCalledWith("worktree_storage.refresh_requested", expect.objectContaining({ actor: "account:alice", outcome: "queued" }));
    await f.free();
  });

  it("refuses an undiscovered and a prunable worktree, a failed Git read and a cancelled request, and leaves nothing behind", async () => {
    const f = await fixture();
    expect(await refusal(refresh(f, "/etc"))).toEqual(conflict("worktree_unavailable"));
    expect(await refusal(refresh(f, join(f.root, "gone")))).toEqual(conflict("worktree_unavailable"));
    f.listTrees.mockRejectedValueOnce(new Error("fatal: /private/path"));
    expect(await refusal(refresh(f))).toEqual(unavailable("worktree_discovery_failed"));
    const abort = new AbortController();
    f.listTrees.mockImplementationOnce(async () => { abort.abort(); throw new Error("aborted"); });
    expect(await refusal(f.ports.prepareStorageRefresh({ registrationId, worktreePath: f.main }, abort.signal))).toEqual(unavailable("request_cancelled"));
    expect(f.scan).not.toHaveBeenCalled();
    await f.free();
  });

  it("refuses while maintenance owns the worktree and when the controller closes", async () => {
    const f = await fixture();
    const maintenance = f.lifecycle.acquireMaintenance(registrationId, f.main)!;
    expect(await refusal(refresh(f))).toEqual(conflict("worktree_busy"));
    maintenance();
    await f.storage.close();
    expect(await refusal(refresh(f))).toEqual(unavailable("controller_closing"));
  });

  it("queues nothing when the commit refuses, and drops the scan of a requester that lost its authority", async () => {
    const f = await fixture();
    await expect(refresh(f, f.main, undefined, () => { throw new Error("denied"); })).rejects.toThrow("denied");
    expect(await refresh(f, f.main, () => { throw new Error("denied"); })).toMatchObject({ outcome: "queued" });
    await vi.waitFor(() => expect(f.logs.controller)
      .toHaveBeenCalledWith("worktree_storage.refresh_dropped", { registrationId, worktreePath: f.main, actor: "account:alice" }));
    expect(f.scan).not.toHaveBeenCalled();
    expect(await read(f)).toMatchObject({ snapshots: [{ status: "unmeasured" }] });
    await vi.waitFor(() => f.free());
  });

  it("refuses the 33rd waiting request before the commit and accepts one after the scan took the others", async () => {
    const f = await fixture();
    const full = { category: "busy", reason: "too_many_pending_requests" };
    f.holdScans();
    await refresh(f, f.other);
    const outcomes = [];
    for (let index = 0; index < 32; index += 1) outcomes.push((await refresh(f)).outcome);
    expect(outcomes).toEqual(["queued", ...Array.from({ length: 31 }, () => "already_pending")]);
    const commit = vi.fn(), logged = f.logs.controller.mock.calls.length;
    expect(await refusal(refresh(f, f.main, undefined, commit))).toEqual(full);
    expect(commit).not.toHaveBeenCalled();
    expect(f.logs.controller.mock.calls).toHaveLength(logged);
    f.openScans();
    await vi.waitFor(() => expect(f.storage.isBusy(registrationId, f.main)).toBe(false));
    expect(await refresh(f, f.main, undefined, commit)).toMatchObject({ outcome: "queued" });
    expect(commit).toHaveBeenCalledOnce();
  });

  it("gives the permit back when the request is cancelled while it waits for the registration", async () => {
    const f = await fixture();
    const abort = new AbortController();
    const first = await f.lifecycle.holdRegistration(registrationId);
    const waiting = refusal(f.ports.prepareStorageRefresh({ registrationId, worktreePath: f.main }, abort.signal));
    // Queued behind the request: it is granted between the request's permit and its second hold.
    const second = f.lifecycle.holdRegistration(registrationId);
    first.release();
    const between = await second;
    abort.abort();
    expect(await waiting).toEqual(unavailable("request_cancelled"));
    between.release();
    await f.free();
  });
});

describe("cache deletion", () => {
  it("removes the cache, audits the real actor and measures the worktree again after the exclusion ends", async () => {
    const f = await fixture();
    const commit = vi.fn(async () => { expect(existsSync(f.cache)).toBe(true); });
    expect(await deleteCache(f, commit)).toEqual({ registrationId, worktreePath: f.main, cache: "next", removed: true });
    expect(commit).toHaveBeenCalledOnce();
    expect(existsSync(f.cache)).toBe(false);
    expect(existsSync(join(f.main, "package.json"))).toBe(true);
    expect(await f.audit()).toEqual([{ event: "worktree_cache.delete_succeeded", actor: "account:alice",
      details: { worktreePath: f.main, cache: "next", removed: true } }]);
    await vi.waitFor(() => expect(f.scan).toHaveBeenCalledOnce());
    await vi.waitFor(() => f.free());
  });

  it("answers removed: false without a cache and measures nothing", async () => {
    const f = await fixture();
    rmSync(f.cache, { recursive: true });
    expect(await deleteCache(f)).toMatchObject({ removed: false });
    expect(f.scan).not.toHaveBeenCalled();
    await f.free();
  });

  it("refuses a symlinked worktree, a symlinked cache and a project without Next.js before the commit", async () => {
    const f = await fixture();
    const commit = vi.fn(async () => undefined), linked = join(f.root, "linked"), external = join(f.root, "external");
    mkdirSync(external);
    symlinkSync(f.main, linked);
    // Discovered before the permit and again under the hold.
    for (let read = 0; read < 2; read++) f.listTrees.mockResolvedValueOnce([{ path: linked, prunable: false }]);
    expect(await refusal(deleteCache(f, commit, linked))).toEqual(conflict("worktree_not_a_directory"));
    renameSync(f.cache, join(f.root, "moved"));
    symlinkSync(external, f.cache);
    expect(await refusal(deleteCache(f, commit))).toEqual(conflict("cache_not_a_directory"));
    expect(await refusal(deleteCache(f, commit, f.other))).toEqual(conflict("not_a_nextjs_project"));
    expect(await refusal(deleteCache(f, commit, "/etc"))).toEqual(conflict("worktree_unavailable"));
    expect(commit).not.toHaveBeenCalled();
    expect(existsSync(external)).toBe(true);
    expect(await f.audit()).toEqual([]);
    await f.free();
  });

  it("never removes a directory that replaced the inspected one", async () => {
    const f = await fixture();
    const replacement = join(f.cache, "replacement");
    const commit = async () => { renameSync(f.cache, join(f.root, "moved")); mkdirSync(replacement, { recursive: true }); };
    expect(await refusal(deleteCache(f, commit))).toEqual(conflict("cache_directory_changed"));
    expect(existsSync(replacement)).toBe(true);
    expect(await f.audit()).toEqual([{ event: "worktree_cache.delete_failed", actor: "account:alice",
      details: { worktreePath: f.main, cache: "next", reason: "cache_directory_changed" } }]);
    // Nothing was removed, so there is nothing to measure again.
    expect(f.storage.isBusy(registrationId, f.main)).toBe(false);
    expect(f.scan).not.toHaveBeenCalled();
  });

  it("refuses with each guard, checked after the inspection and before the commit", async () => {
    const f = await fixture();
    const commit = vi.fn(async () => undefined);
    for (const phase of ["starting", "running", "stopping"] as const) {
      f.runs(phase);
      expect(await refusal(deleteCache(f, commit)), phase).toEqual(conflict("server_active"));
    }
    f.runs("failed");
    expect(await refusal(deleteCache(f, commit))).toEqual(conflict("server_active"));
    f.runs("stopped", f.main, false);
    vi.spyOn(f.store, "countTestRuns").mockReturnValueOnce(1);
    expect(await refusal(deleteCache(f, commit))).toEqual(conflict("tests_pending"));
    // No lifecycle hold protects a claim written behind it, so the guard reads the slot itself.
    f.hooks.inspected = () => f.claim(f.main);
    expect(await refusal(deleteCache(f, commit))).toEqual(conflict("worktree_claimed"));
    expect(commit).not.toHaveBeenCalled();
    expect(existsSync(f.cache)).toBe(true);
    expect(await f.audit()).toEqual([]);
    await f.free();
  });

  it("refuses while another registration that lists the worktree uses it, without telling which or how", async () => {
    const f = await fixture(), neighbour = "22222222-2222-4222-8222-222222222222";
    const time = new Date().toISOString();
    await f.admitted(() => {
      f.store.saveKnowledgeProject({ id: "project-b", name: "B", status: "active", revision: 1, createdAt: time, updatedAt: time }, "fixture");
      f.store.projectCreationWriter().attach("project-b", {
        id: neighbour, name: "B", repositoryPath: f.other, selectedWorktreePath: f.main, port: 4101,
        launchPreset: "node", godotWeb: null, executable: "node", args: ["server.js"],
      }, "fixture", time);
    });
    const commit = vi.fn(async () => undefined);
    const idle = f.processes.statusSummary();
    const status = vi.spyOn(f.processes, "statusSummary").mockImplementation(((id: string) =>
      id === neighbour ? { ...idle, phase: "running", worktreePath: f.main, ownsProcess: true } : idle) as never);
    expect(await refusal(deleteCache(f, commit))).toEqual(conflict("worktree_busy"));
    status.mockImplementation((() => idle) as never);
    const tests = vi.spyOn(f.store, "countTestRuns").mockImplementation((_phases, id) => id === undefined ? 1 : 0);
    expect(await refusal(deleteCache(f, commit))).toEqual(conflict("worktree_busy"));
    tests.mockRestore();
    const slots = Object.getPrototypeOf(f.store.claimSlots()) as ReturnType<typeof f.store.claimSlots>, readSlot = slots.readSlot;
    const legacy = vi.spyOn(slots, "readSlot").mockImplementation(function (this: typeof slots, id, at) {
      const slot = readSlot.call(this, id, at);
      return slot && id === neighbour ? { ...slot, legacyOccupied: true } : slot;
    });
    expect(await refusal(deleteCache(f, commit))).toEqual(conflict("worktree_busy"));
    legacy.mockRestore();
    await f.admitted(() => sessionClaimFixture(f.store, neighbour, f.main, fixtureHolder()));
    expect(await refusal(deleteCache(f, commit))).toEqual(conflict("worktree_busy"));
    expect(commit).not.toHaveBeenCalled();
    expect(existsSync(f.cache)).toBe(true);
    await f.free();
  });

  it("excludes every other use of the worktree until the removal ends, whichever registration asks", async () => {
    const f = await fixture(), neighbour = "22222222-2222-4222-8222-222222222222";
    const seen: unknown[] = [];
    f.hooks.removing = () => {
      seen.push(f.lifecycle.underMaintenance(f.main), f.lifecycle.acquireScan(neighbour, f.main), f.lifecycle.acquireMaintenance(neighbour, f.main));
    };
    expect(await deleteCache(f)).toMatchObject({ removed: true });
    expect(seen).toEqual([true, null, null]);
    expect(f.lifecycle.underMaintenance(f.main)).toBe(false);
  });

  it("takes no permit for a path that is not a worktree of the registration", async () => {
    const f = await fixture(), foreign = "/srv/another-project";
    const permits = [vi.spyOn(f.lifecycle, "acquireMaintenance"), vi.spyOn(f.lifecycle, "acquireScan")];
    expect(await refusal(deleteCache(f, async () => undefined, foreign))).toEqual(conflict("worktree_unavailable"));
    expect(await refusal(refresh(f, foreign))).toEqual(conflict("worktree_unavailable"));
    for (const permit of permits) expect(permit).not.toHaveBeenCalled();
  });

  it("lets no detach in between the discovery that earns the permit and the end of the work", async () => {
    const f = await fixture();
    const detachable: boolean[] = [];
    const probe = () => { const lease = f.lifecycle.tryAcquireRegistration(registrationId); lease?.release(); detachable.push(lease !== null); };
    const listed = [{ path: f.main, prunable: false }];
    for (const work of [() => deleteCache(f), () => refresh(f)]) {
      for (let read = 0; read < 2; read++) f.listTrees.mockImplementationOnce(async () => { probe(); return listed; });
      await work();
    }
    expect(detachable).toEqual([false, false, false, false]);
    await vi.waitFor(() => f.free());
  });

  it("does not mind a server or a claim of another worktree", async () => {
    const f = await fixture();
    f.runs("running", f.other);
    await f.claim(f.other);
    expect(await deleteCache(f)).toMatchObject({ removed: true });
  });

  it("refuses while a scan or other maintenance uses the worktree", async () => {
    const f = await fixture();
    f.holdScans();
    await refresh(f);
    expect(await refusal(deleteCache(f))).toEqual(conflict("storage_scan_active"));
    f.openScans();
    await vi.waitFor(() => f.free());
    const maintenance = f.lifecycle.acquireMaintenance(registrationId, f.main)!;
    expect(await refusal(deleteCache(f))).toEqual(conflict("worktree_busy"));
    maintenance();
    expect(existsSync(f.cache)).toBe(true);
  });

  it("removes nothing when the commit refuses or the request is cancelled before it", async () => {
    const f = await fixture();
    await expect(deleteCache(f, async () => { throw new Error("denied"); })).rejects.toThrow("denied");
    expect(await refusal(f.ports.prepareCacheDeletion({ registrationId, worktreePath: f.main, cache: "next" }, AbortSignal.abort())))
      .toEqual(unavailable("request_cancelled"));
    expect(existsSync(f.cache)).toBe(true);
    expect(f.scan).not.toHaveBeenCalled();
    expect(await f.audit()).toEqual([]);
    await f.free();
  });

  it("excludes holds, scans, maintenance and registration moves from the commit to the end of the removal", async () => {
    const f = await fixture();
    let entered!: () => void, open!: () => void;
    const removing = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { open = resolve; });
    f.hooks.removing = () => { entered(); return gate; };
    const deletion = deleteCache(f);
    await removing;
    await expect(f.lifecycle.holdRegistration(registrationId, AbortSignal.timeout(50))).rejects.toBeInstanceOf(LifecycleHoldRefused);
    const serialized = vi.fn(async () => undefined);
    const waiting = f.lifecycle.serialized(registrationId, serialized);
    expect(f.lifecycle.tryAcquireRegistration(registrationId)).toBeNull();
    expect(f.lifecycle.acquireMaintenance(registrationId, f.main)).toBeNull();
    expect(f.storage.reserve(registrationId, f.main)).toBeNull();
    expect(serialized).not.toHaveBeenCalled();
    // The database stays free for everybody else.
    expect(await f.project()).toMatchObject({ id: registrationId });
    open();
    expect(await deletion).toMatchObject({ removed: true });
    await waiting;
    expect(serialized).toHaveBeenCalledOnce();
  });

  it("answers a failed removal with a fixed reason and keeps its cause in the controller log", async () => {
    const f = await fixture();
    f.hooks.removing = () => { throw new Error("EACCES: /private/path"); };
    expect(await refusal(deleteCache(f))).toEqual(conflict("cache_removal_failed"));
    expect(await f.audit()).toMatchObject([{ event: "worktree_cache.delete_failed", details: { reason: "cache_removal_failed" } }]);
    expect(f.logs.controller).toHaveBeenCalledWith("worktree_cache.delete_failed", expect.objectContaining({ error: expect.stringContaining("EACCES") }));
    await vi.waitFor(() => f.free());
  });
});

describe("capacity and logs", () => {
  it("stores the settings, publishes the change and answers without holders", async () => {
    const f = await fixture();
    f.runs("running");
    const result = await f.admitted(() => f.ports.setCapacity({ enabled: true, limit: 3 }, alice));
    expect(result).toEqual({ enabled: true, limit: 3, used: 1, available: 2 });
    expect(await f.admitted(() => f.store.getServerCapacitySettings())).toMatchObject({ enabled: true, limit: 3 });
    expect(f.changed).toHaveBeenCalledExactlyOnceWith({ kinds: ["controller"] });
    expect(f.logs.controller).toHaveBeenCalledWith("server_capacity.updated", { enabled: true, limit: 3, actor: "account:alice" });
  });

  it("names a holder in the read only when its project grants it, and always in the detail", async () => {
    const f = await fixture();
    f.runs("running");
    const holder = vi.fn(() => false), grants = { logs: false, config: false, holder };
    const read = () => f.admitted(() => f.ports.read({ operation: "capacity.read", input: {} }, grants));
    expect(await read()).toMatchObject({ used: 1, holders: [] });
    expect(holder).toHaveBeenCalledWith("project-a");
    holder.mockReturnValue(true);
    const named = [{ registrationId, registrationName: "A", phase: "running" }];
    expect(await read()).toMatchObject({ used: 1, holders: named });
    holder.mockReturnValue(false);
    expect(await f.admitted(() => f.ports.read({ operation: "capacity.detail_read", input: {} }, grants)))
      .toMatchObject({ holders: named, holdersTruncated: false });
  });

  it("reads the newest retained lines and refuses an unknown registration", async () => {
    const f = await fixture();
    f.state.logs = ["first", "second", "Authorization: Bearer secret"];
    const read = (id: string) => f.admitted(() =>
      f.ports.read({ operation: "runtime_logs.read", input: { registrationId: id, limit: 2 } }, { logs: true, config: false, holder: () => false }));
    expect(await read(registrationId)).toMatchObject({ registrationId, lines: ["second", "Authorization: [redacted]"], truncated: true });
    expect(await refusal(read("22222222-2222-4222-8222-222222222222"))).toEqual({ category: "not_found", reason: "resource_not_found" });
  });
});

describe("Godot Web configuration", () => {
  /** Prepares, lets `between` act, then writes with `caller`'s decision. */
  async function configure(f: Fixture, value: GodotWebConfig | null = config(), options: { caller?: ClaimHolder; between?: () => unknown; decided?: ReleaseContext; commit?: () => void } = {}) {
    const prepared = await f.ports.prepareGodotWeb({ registrationId, config: value }, undefined);
    try {
      await options.between?.();
      const release = options.decided ?? await f.release(options.caller);
      return await f.admitted(() => prepared.write(alice, release, options.commit ?? (() => undefined)));
    } finally { prepared.release(); }
  }

  it("stores a configuration and its launch command, publishes the change, and turns it off again", async () => {
    const f = await fixture();
    expect(await configure(f)).toEqual({ registrationId, configured: true });
    expect(await f.project()).toMatchObject({ launchPreset: "godot-web", godotWeb: { exporter: { kind: "command" } } });
    expect(f.changed).toHaveBeenCalledExactlyOnceWith({ kinds: ["topology", "metadata"], projectIds: [registrationId] });
    expect(await configure(f, null)).toEqual({ registrationId, configured: false });
    expect(await f.project()).toMatchObject({ launchPreset: "none", godotWeb: null });
    await f.free();
  });

  it("refuses a configuration that the worktree cannot run, with a code instead of the path", async () => {
    const f = await fixture();
    rmSync(join(f.main, "project.godot"));
    expect(await refusal(configure(f))).toEqual({ category: "invalid_request", reason: "missing_project_godot" });
    expect(await f.project()).toMatchObject({ launchPreset: "node", godotWeb: null });
    await f.free();
  });

  it("checks the slot, the server and the registration again before the commit", async () => {
    const f = await fixture();
    const commit = vi.fn();
    f.runs("running");
    expect(await refusal(configure(f, config(), { commit }))).toEqual(conflict("runtime_active"));
    f.runs("failed", f.main, true);
    expect(await refusal(configure(f, config(), { commit }))).toEqual(conflict("runtime_active"));
    f.runs("stopped", f.main, false);
    const changed = () => f.admitted(() => ownedFixtureDatabase(f.store).prepare("UPDATE projects SET port = port + 1").run());
    expect(await refusal(configure(f, config(), { commit, between: changed }))).toEqual(conflict("resource_changed"));

    const decided = await f.release(), holder = fixtureHolder();
    await f.claim(f.main, holder);
    expect(await refusal(configure(f, config(), { commit }))).toEqual({ category: "claim_held", reason: "claim_held_by_another_session" });
    // The instant is taken at the write, after the preparation read the slot.
    const own = { ...decided, get now() { return Date.now(); }, ownsSession: () => true } as ReleaseContext;
    expect(await refusal(configure(f, config(), { commit, decided: own }))).toEqual(conflict("resource_changed"));
    expect(commit).not.toHaveBeenCalled();
    expect(await configure(f, config(), { commit, caller: holder })).toMatchObject({ configured: true });
    expect(commit).toHaveBeenCalledOnce();
  });

  it("refuses a claim that pins another worktree than the prepared one, and an archived project", async () => {
    const f = await fixture();
    const holder = fixtureHolder();
    expect(await refusal(configure(f, config(), { caller: holder, between: () => f.claim(f.other, holder) }))).toEqual(conflict("claim_worktree_mismatch"));
    await f.admitted(() => {
      const parent = f.store.getKnowledgeProject("project-a")!;
      f.store.saveKnowledgeProject({ ...parent, revision: parent.revision + 1, status: "archived" }, "fixture");
    });
    expect(await refusal(configure(f, null, { caller: holder }))).toEqual(conflict("project_archived"));
  });

  it("refuses without managed previews", async () => {
    const f = await fixture({ godotWeb: undefined });
    expect(await refusal(configure(f))).toEqual(unavailable("godot_web_unavailable"));
  });
});

describe("Godot Web rebuild and status", () => {
  /** A registration with a running preview; the queue side of `rebuild` is covered by the service's own tests. */
  async function previewing() {
    const f = await fixture();
    await f.admitted(() => f.store.setProjectGodotWeb(registrationId, { launchPreset: "godot-web", godotWeb: config(), executable: "node", args: [] }, "fixture"));
    f.runs("running");
    const session = vi.spyOn(f.godotWeb, "previewWorktree").mockReturnValue(f.main);
    const request = vi.spyOn(f.godotWeb, "rebuild").mockReturnValue("requested");
    const accepts = vi.spyOn(f.godotWeb, "acceptsRebuild").mockReturnValue(true);
    const commit = vi.fn();
    const rebuild = async (caller?: ClaimHolder) => {
      const release = await f.release(caller);
      return f.admitted(() => f.ports.rebuildGodotWeb({ registrationId }, { by: alice, recheck: () => ({ now: Date.now() }) }, release, commit));
    };
    return { ...f, session, request, accepts, commit, rebuild };
  }

  it("commits before the preview takes the request and logs a later drop", async () => {
    const f = await previewing();
    f.request.mockImplementation((_id, manual) => { expect(f.commit).toHaveBeenCalledOnce(); manual.dropped(); return "coalesced"; });
    expect(await f.rebuild()).toEqual({ registrationId, outcome: "coalesced" });
    expect(f.logs.controller).toHaveBeenCalledWith("godot_web.rebuild_dropped", { registrationId, worktreePath: f.main, actor: "account:alice" });
  });

  it("refuses without the preset, without a running preview and when a claim pins another worktree", async () => {
    const f = await previewing();
    f.session.mockReturnValueOnce(null);
    expect(await refusal(f.rebuild())).toEqual(conflict("preview_not_running"));
    f.runs("stopping");
    expect(await refusal(f.rebuild())).toEqual(conflict("preview_not_running"));
    f.runs("running");
    const holder = fixtureHolder();
    await f.claim(f.other, holder);
    expect(await refusal(f.rebuild())).toEqual({ category: "claim_held", reason: "claim_held_by_another_session" });
    expect(await refusal(f.rebuild(holder))).toEqual(conflict("claim_worktree_mismatch"));
    await f.admitted(() => f.store.setProjectGodotWeb(registrationId, { launchPreset: "none", godotWeb: null, executable: "node", args: [] }, "fixture"));
    expect(await refusal(f.rebuild(holder))).toEqual(conflict("not_godot_web"));
    expect(f.commit).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
  });

  it("refuses a request over the preview's bound before the commit", async () => {
    const f = await previewing();
    f.accepts.mockReturnValueOnce(false);
    expect(await refusal(f.rebuild())).toEqual({ category: "busy", reason: "too_many_pending_requests" });
    expect(f.commit).not.toHaveBeenCalled();
    expect(f.request).not.toHaveBeenCalled();
    expect(f.logs.controller).not.toHaveBeenCalled();
    expect(await f.rebuild()).toMatchObject({ outcome: "requested" });
  });

  it("releases the failure text and the configuration only under their grants", async () => {
    const f = await previewing();
    const status: WebExportStatus = {
      state: "failed", watcher: "watching", worktreePath: f.main, current: null, currentStale: false, activeRunId: null, pendingRebuild: false,
      lastRunId: null, lastChangeAt: null, lastFailure: { code: "export_failed", runId: null, at: new Date().toISOString(), message: "failure text" },
    };
    vi.spyOn(f.godotWeb, "status").mockReturnValue(status);
    const read = (logs: boolean, configured: boolean) => f.admitted(() =>
      f.ports.read({ operation: "godot_web.status", input: { registrationId } }, { logs, config: configured, holder: () => false }));
    const bare = await read(false, false);
    expect(bare).toMatchObject({ configured: true, export: { state: "failed", lastFailure: { code: "export_failed" } } });
    expect(bare).not.toHaveProperty("config");
    expect(JSON.stringify(bare)).not.toContain("failure text");
    expect(await read(true, true)).toMatchObject({ export: { lastFailure: { message: "failure text" } }, config: { exporter: { kind: "command" } } });
  });
});

describe("diagnostics and browsing", () => {
  it("answers the listener's state with the collected snapshot and hides a failed collection", async () => {
    const f = await fixture();
    f.diagnostics.mockResolvedValue({ mcp: null, status: "disabled", statusWaits: { waiters: 0, waiterTimers: 0 } });
    expect(await f.ports.diagnostics(new AbortController().signal))
      .toMatchObject({ server: { phase: "running", activeSessions: 1 }, listen: "127.0.0.1:4317", status: "disabled", mcp: null });
    expect(await refusal(f.ports.diagnostics(AbortSignal.abort()))).toEqual(unavailable("request_cancelled"));
    f.diagnostics.mockRejectedValue(new Error("private"));
    expect(await refusal(f.ports.diagnostics(new AbortController().signal))).toEqual(unavailable("diagnostics_unavailable"));
  });

  it("lists files only on request", async () => {
    const f = await fixture();
    writeFileSync(join(f.main, "dev.pem"), "");
    const signal = new AbortController().signal;
    expect(await f.ports.browse({ path: f.main }, signal)).toMatchObject({ current: f.main, files: [] });
    expect(await f.ports.browse({ path: f.main, files: "certificates" }, signal)).toMatchObject({ files: [{ name: "dev.pem" }] });
  });
});
