// test-tier: heavy (durable SQLite stores)
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { SqliteStateStore } from "./sqlite-store";
import { ProjectLifecycle } from "./modules/lifecycle";
import { AllowlistedWorktreeCacheCleaner, FilesystemWorktreeDiskScanner, MAX_PENDING_SCAN_REQUESTS, WorktreeStorageManager, type ScanRequest, type WorktreeDiskScanner } from "./worktree-storage";
import { addRegistration } from "../../tests/support/stored-state";

const directories: string[] = [];

function lifecycle(store: SqliteStateStore): ProjectLifecycle {
  return new ProjectLifecycle(store, { snapshot: vi.fn() });
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("FilesystemWorktreeDiskScanner", () => {
  it("counts known caches and top-level directories without following symlinks", async () => {
    const root = mkdtempSync(join(tmpdir(), "worktree-storage-"));
    const external = mkdtempSync(join(tmpdir(), "worktree-storage-external-"));
    directories.push(root, external);
    mkdirSync(join(root, ".next", "cache"), { recursive: true });
    mkdirSync(join(root, "node_modules", "package"), { recursive: true });
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, ".git", "objects"), { recursive: true });
    writeFileSync(join(root, ".next", "cache", "webpack.bin"), Buffer.alloc(32 * 1024));
    writeFileSync(join(root, ".next", "server.js"), Buffer.alloc(16 * 1024));
    writeFileSync(join(root, "node_modules", "package", "index.js"), Buffer.alloc(24 * 1024));
    writeFileSync(join(root, "src", "page.tsx"), Buffer.alloc(4 * 1024));
    writeFileSync(join(root, ".git", "objects", "pack"), Buffer.alloc(256 * 1024));
    writeFileSync(join(external, "large.bin"), Buffer.alloc(256 * 1024));
    symlinkSync(external, join(root, "external-link"));

    const sample = await new FilesystemWorktreeDiskScanner().scan(root);

    expect(sample.totalBytes).toBeGreaterThan(70 * 1024);
    expect(sample.nextBytes).toBeGreaterThan(sample.nextCacheBytes);
    expect(sample.nextCacheBytes).toBeGreaterThanOrEqual(32 * 1024);
    expect(sample.nodeModulesBytes).toBeGreaterThanOrEqual(24 * 1024);
    expect(sample.topDirectories.map(({ name }) => name)).toEqual(expect.arrayContaining([".next", "node_modules", "src"]));
    expect(sample.topDirectories.map(({ name }) => name)).not.toContain("external-link");
    expect(sample.topDirectories.map(({ name }) => name)).not.toContain(".git");
    expect(sample.totalBytes).toBeLessThan(200 * 1024);
  });
});

const PATH = "/code/app";
const sampleOf = (worktreePath: string) => ({ worktreePath, totalBytes: 100, nextBytes: 40, nextCacheBytes: 30, nodeModulesBytes: 20, topDirectories: [] });

/** A manager over a real store and lifecycle. Each scan waits for `finish` once `hold` was called. */
function managed(scan?: WorktreeDiskScanner["scan"]) {
  const root = mkdtempSync(join(tmpdir(), "worktree-storage-manager-"));
  directories.push(root);
  const store = new SqliteStateStore(join(root, "state.sqlite3"));
  const project = addRegistration(store, { name: "App", repositoryPath: PATH, port: 3300, executable: "pnpm", args: [] });
  const authority = lifecycle(store);
  let gate: Promise<void> | null = null, open: () => void = () => undefined;
  const scanner = vi.fn(scan ?? (async (worktreePath: string) => { await gate; return sampleOf(worktreePath); }));
  const changed = vi.fn();
  const manager = new WorktreeStorageManager(store, authority, { scan: scanner }, changed);
  /** What a refresh does with its reservation: queue, then give the reservation back. */
  const refresh = (request?: ScanRequest, path = PATH) => {
    const reservation = manager.reserve(project.id, path);
    if (!reservation) return null;
    const outcome = reservation.queue(request);
    reservation.release();
    return outcome;
  };
  const status = (path = PATH) => manager.snapshots(project.id, [path])[0].status;
  const idle = (path = PATH) => vi.waitFor(() => expect(manager.isBusy(project.id, path)).toBe(false));
  return {
    store, project, authority, manager, scanner, changed, refresh, status, idle,
    hold() { gate = new Promise((resolve) => { open = () => resolve(); }); },
    finish: () => open(),
    async close() { open(); await manager.close(); store.close(); },
  };
}

/** A requester that keeps its authority until `revoke`. */
function requester(authorized = true) {
  let allowed = authorized;
  return { recheck: vi.fn(() => { if (!allowed) throw new Error("denied"); }), dropped: vi.fn(), revoke: () => { allowed = false; } };
}

describe("WorktreeStorageManager", () => {
  it("serializes scans globally and persists their snapshots", async () => {
    let active = 0, maximumActive = 0;
    const f = managed(async (worktreePath) => {
      maximumActive = Math.max(maximumActive, ++active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active -= 1;
      return sampleOf(worktreePath);
    });
    expect(f.refresh()).toBe("queued");
    expect(f.refresh(undefined, "/code/app-feature")).toBe("queued");
    await f.idle("/code/app-feature");
    expect(maximumActive).toBe(1);
    expect(f.store.getWorktreeStorage(f.project.id, PATH)?.nextCacheBytes).toBe(30);
    expect(f.status("/code/app-feature")).toBe("available");
    await f.close();
  });

  it("scans only on request and reports a failed scan without retrying it", async () => {
    const f = managed(async () => { throw new Error("fixture unavailable"); });
    expect(f.status()).toBe("unmeasured");
    expect(f.scanner).not.toHaveBeenCalled();
    f.refresh();
    await f.idle();
    expect(f.status()).toBe("unavailable");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.scanner).toHaveBeenCalledOnce();
    await f.close();
  });

  it("answers a second request with the pending scan and queues a new one after it", async () => {
    const f = managed();
    f.hold();
    expect(f.refresh(requester())).toBe("queued");
    expect(f.status()).toBe("pending");
    expect(f.refresh(requester())).toBe("already_pending");
    await vi.waitFor(() => expect(f.status()).toBe("scanning"));
    const late = requester();
    expect(f.refresh(late)).toBe("already_pending");
    f.finish();
    await f.idle();
    expect(f.scanner).toHaveBeenCalledOnce();
    // The scan had started: the late request added no work of its own.
    expect(late.recheck).not.toHaveBeenCalled();
    expect(f.refresh(requester())).toBe("queued");
    await f.idle();
    expect(f.scanner).toHaveBeenCalledTimes(2);
    await f.close();
  });

  it("checks the requester immediately before the scan starts, and a refusal restores the stored state and the permit", async () => {
    const f = managed();
    f.refresh();
    await f.idle();
    const measured = f.manager.snapshots(f.project.id, [PATH])[0];
    f.hold();
    f.refresh(undefined, "/code/blocker");
    await vi.waitFor(() => expect(f.status("/code/blocker")).toBe("scanning"));
    const request = requester();
    expect(f.refresh(request)).toBe("queued");
    // Accepted while authorized; the authority goes while the scan waits.
    expect(request.recheck).not.toHaveBeenCalled();
    request.revoke();
    f.finish();
    await vi.waitFor(() => expect(request.dropped).toHaveBeenCalledOnce());
    expect(f.manager.isBusy(f.project.id, PATH)).toBe(false);
    expect(f.manager.snapshots(f.project.id, [PATH])[0]).toEqual(measured);
    expect(f.scanner.mock.calls.filter(([path]) => path === PATH)).toHaveLength(1);
    await vi.waitFor(() => {
      const release = f.authority.acquireMaintenance(f.project.id, PATH);
      expect(release).not.toBeNull();
      release?.();
    });
    await f.close();
  });

  it("runs an accepted scan for the second requester when the first one lost its authority", async () => {
    const f = managed();
    const first = requester(), second = requester();
    expect(f.refresh(first)).toBe("queued");
    expect(f.refresh(second)).toBe("already_pending");
    first.revoke();
    await f.idle();
    expect(first.dropped).toHaveBeenCalledOnce();
    expect(second.dropped).not.toHaveBeenCalled();
    expect(f.scanner).toHaveBeenCalledOnce();
    expect(f.status()).toBe("available");
    await f.close();
  });

  it("runs the scan of a decided effect although the requester that joined it is refused", async () => {
    const f = managed();
    const request = requester(false);
    f.refresh();
    expect(f.refresh(request)).toBe("already_pending");
    await f.idle();
    expect(request.dropped).toHaveBeenCalledOnce();
    expect(f.scanner).toHaveBeenCalledOnce();
    await f.close();
  });

  it("bounds the requests that wait for one scan and accepts new ones once it runs", async () => {
    const f = managed();
    f.hold();
    f.refresh(undefined, "/code/blocker");
    await vi.waitFor(() => expect(f.status("/code/blocker")).toBe("scanning"));
    const waiting = Array.from({ length: MAX_PENDING_SCAN_REQUESTS }, () => requester());
    for (const request of waiting) f.refresh(request);
    const reservation = f.manager.reserve(f.project.id, PATH)!;
    const extra = requester();
    expect(reservation.canQueue()).toBe(false);
    expect(() => reservation.queue(extra)).toThrow("Too many requests");
    f.finish();
    f.hold();
    await vi.waitFor(() => expect(f.status()).toBe("scanning"));
    for (const request of waiting) expect(request.recheck).toHaveBeenCalledOnce();
    expect(extra.recheck).not.toHaveBeenCalled();
    // The running scan answers a request without recording it.
    expect(reservation.canQueue()).toBe(true);
    expect(reservation.queue(extra)).toBe("already_pending");
    f.finish();
    await f.idle();
    expect(reservation.queue(requester())).toBe("queued");
    reservation.release();
    await f.idle();
    await f.close();
  });

  it("excludes maintenance until the last reservation and the scan end, and is excluded by it", async () => {
    const f = managed();
    const maintenance = f.authority.acquireMaintenance(f.project.id, PATH)!;
    expect(f.refresh()).toBeNull();
    expect(f.status()).toBe("unmeasured");
    maintenance();

    const first = f.manager.reserve(f.project.id, PATH)!, second = f.manager.reserve(f.project.id, PATH)!;
    first.release();
    first.release();
    expect(f.authority.acquireMaintenance(f.project.id, PATH)).toBeNull();
    f.hold();
    second.queue();
    second.release();
    expect(f.authority.acquireMaintenance(f.project.id, PATH)).toBeNull();
    f.finish();
    await vi.waitFor(() => {
      const release = f.authority.acquireMaintenance(f.project.id, PATH);
      expect(release).not.toBeNull();
      release?.();
    });
    expect(f.scanner).toHaveBeenCalledOnce();
    await f.close();
  });

  it("refuses reservations when closing and never starts a scan that still waits", async () => {
    const f = managed();
    f.hold();
    f.refresh(undefined, "/code/blocker");
    await vi.waitFor(() => expect(f.status("/code/blocker")).toBe("scanning"));
    f.refresh(requester());
    const closing = f.manager.close();
    expect(f.manager.accepting).toBe(false);
    expect(f.manager.reserve(f.project.id, PATH)).toBeNull();
    f.finish();
    await closing;
    expect(f.scanner).toHaveBeenCalledOnce();
    expect(f.store.getWorktreeStorage(f.project.id, "/code/blocker")).toBeNull();
    f.store.close();
  });

  it("rejects a facade lifecycle that differs from its scan authority", async () => {
    const root = mkdtempSync(join(tmpdir(), "worktree-storage-lifecycle-"));
    directories.push(root);
    const store = new SqliteStateStore(join(root, "state.sqlite3"));
    const manager = new WorktreeStorageManager(store, lifecycle(store));

    expect(() => manager.assertLifecycle(lifecycle(store))).toThrow("must share one ProjectLifecycle");

    await manager.close();
    store.close();
  });

});

describe("AllowlistedWorktreeCacheCleaner", () => {
  const cleaner = new AllowlistedWorktreeCacheCleaner();
  /** A Next.js worktree with a cache, next to a directory that no cleaner may touch. */
  function worktree(dependencies: Record<string, string> = { next: "16.0.0" }) {
    const parent = mkdtempSync(join(tmpdir(), "worktree-cache-cleaner-"));
    directories.push(parent);
    const root = join(parent, "app"), external = join(parent, "external");
    mkdirSync(join(root, ".next", "cache"), { recursive: true });
    mkdirSync(join(root, "node_modules"));
    mkdirSync(external);
    writeFileSync(join(root, "package.json"), JSON.stringify({ dependencies }));
    writeFileSync(join(root, "node_modules", "keep.js"), "keep");
    writeFileSync(join(external, "keep.txt"), "external");
    return { parent, root, external, cache: join(root, ".next") };
  }

  it("removes the inspected directory only, and finds nothing to remove without one", async () => {
    const { root, cache } = worktree();
    const inspected = await cleaner.inspect(root, "next");
    expect(existsSync(cache)).toBe(true);
    await cleaner.remove(inspected!);
    expect(existsSync(cache)).toBe(false);
    expect(existsSync(join(root, "node_modules", "keep.js"))).toBe(true);
    expect(await cleaner.inspect(root, "next")).toBeNull();
  });

  it("refuses a symlinked worktree, a symlinked cache, a file and a project without Next.js", async () => {
    const { parent, root, external, cache } = worktree();
    symlinkSync(root, join(parent, "linked"));
    await expect(cleaner.inspect(join(parent, "linked"), "next")).rejects.toMatchObject({ reason: "worktree_not_a_directory" });
    await expect(cleaner.inspect(join(parent, "missing"), "next")).rejects.toMatchObject({ reason: "worktree_not_a_directory" });
    rmSync(cache, { recursive: true });
    symlinkSync(external, cache);
    await expect(cleaner.inspect(root, "next")).rejects.toMatchObject({ reason: "cache_not_a_directory" });
    rmSync(cache);
    writeFileSync(cache, "file");
    await expect(cleaner.inspect(root, "next")).rejects.toMatchObject({ reason: "cache_not_a_directory" });
    expect(existsSync(join(external, "keep.txt"))).toBe(true);

    await expect(cleaner.inspect(worktree({ vite: "latest" }).root, "next")).rejects.toMatchObject({ reason: "not_a_nextjs_project" });
    const bare = worktree().root;
    rmSync(join(bare, "package.json"));
    await expect(cleaner.inspect(bare, "next")).rejects.toMatchObject({ reason: "not_a_nextjs_project" });
  });

  it("refuses a cache or a worktree that was replaced after the inspection", async () => {
    const replacements: Array<(f: ReturnType<typeof worktree>) => void> = [
      ({ cache, parent }) => { renameSync(cache, join(parent, "moved")); mkdirSync(cache); },
      ({ cache, external }) => { rmSync(cache, { recursive: true }); symlinkSync(external, cache); },
      ({ cache }) => { rmSync(cache, { recursive: true }); },
      ({ root, parent }) => { renameSync(root, join(parent, "moved")); symlinkSync(join(parent, "moved"), root); },
    ];
    for (const replace of replacements) {
      const f = worktree();
      const inspected = await cleaner.inspect(f.root, "next");
      replace(f);
      await expect(cleaner.remove(inspected!)).rejects.toMatchObject({ reason: "cache_directory_changed" });
      expect(existsSync(join(f.external, "keep.txt"))).toBe(true);
    }
  });

  /** Runs `effect` once, right after `remove` has compared the cache directory it opened with the inspected one. */
  async function afterTheLastCheck(root: string, effect: () => void) {
    const handle = await open(root);
    const prototype = Object.getPrototypeOf(handle) as { stat(options: unknown): Promise<unknown> };
    await handle.close();
    const stat = prototype.stat;
    let calls = 0;
    vi.spyOn(prototype, "stat").mockImplementation(async function (this: typeof prototype, options) {
      const result = await stat.call(this, options);
      if (++calls === 2) effect();
      return result;
    });
    return () => calls;
  }

  it.runIf(process.platform === "linux")("removes only what it checked when the worktree or the cache is replaced during the removal", async () => {
    const f = worktree(), target = worktree();
    const inspected = await cleaner.inspect(f.root, "next");
    const checks = await afterTheLastCheck(f.root, () => { renameSync(f.root, join(f.parent, "moved")); symlinkSync(target.root, f.root); });
    await cleaner.remove(inspected!);
    vi.restoreAllMocks();
    expect(checks()).toBe(2);
    expect(existsSync(join(target.cache, "cache"))).toBe(true);
    expect(existsSync(join(f.parent, "moved", ".next"))).toBe(false);

    const g = worktree();
    const other = await cleaner.inspect(g.root, "next");
    await afterTheLastCheck(g.root, () => { renameSync(g.cache, join(g.parent, "moved")); symlinkSync(g.external, g.cache); });
    await expect(cleaner.remove(other!)).rejects.toMatchObject({ code: "ENOTDIR" });
    vi.restoreAllMocks();
    expect(existsSync(join(g.external, "keep.txt"))).toBe(true);
  });

  it("removes the links in a cache and nothing they lead to", async () => {
    const { root, external, cache } = worktree();
    symlinkSync(external, join(cache, "directory-link"));
    symlinkSync(join(external, "keep.txt"), join(cache, "cache", "file-link"));
    symlinkSync(join(external, "missing"), join(cache, "cache", "dead-link"));
    await cleaner.remove((await cleaner.inspect(root, "next"))!);
    expect(existsSync(cache)).toBe(false);
    expect(existsSync(join(external, "keep.txt"))).toBe(true);
  });
});
