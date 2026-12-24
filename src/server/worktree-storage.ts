import { constants } from "node:fs";
import { lstat, open, opendir, readdir, readFile, rm, rmdir, unlink, type FileHandle } from "node:fs/promises";
import { basename, relative, resolve, sep } from "node:path";

import type { SafeCacheKind, WorktreeStorageSnapshot } from "@/shared/contracts";
import type { StateStore, WorktreeStorageSample } from "./state-store";
import { admissionOf, admitWithRetry } from "./database-admission";
import type { WorktreeMaintenanceAccess } from "./modules/lifecycle";

export interface WorktreeDiskScanner {
  scan(worktreePath: string, signal?: AbortSignal): Promise<Omit<WorktreeStorageSample, "projectId" | "measuredAt">>;
}

/** An inspected cache directory. `dev` and `ino` tell it and its worktree from a later replacement. */
export interface InspectedCache {
  readonly worktree: InspectedDirectory;
  readonly directory: InspectedDirectory;
}
interface InspectedDirectory { readonly path: string; readonly dev: bigint; readonly ino: bigint }

export interface WorktreeCacheCleaner {
  /** Reads only. Null when the worktree has no cache directory; refuses everything that is not one. */
  inspect(worktreePath: string, cache: SafeCacheKind): Promise<InspectedCache | null>;
  /**
   * Refuses unless the worktree and the directory are still the inspected ones, then removes the directory. On Linux the
   * removal works through the checked directories themselves, so a path replaced meanwhile leads nowhere else. Other
   * systems have no such path: there the check comes right before the removal.
   */
  remove(inspected: InspectedCache): Promise<void>;
}

export type CacheRefusalReason = "worktree_not_a_directory" | "not_a_nextjs_project" | "cache_not_a_directory" | "cache_directory_changed";

export class CacheRefusal extends Error {
  constructor(readonly reason: CacheRefusalReason) {
    super(reason);
    this.name = "CacheRefusal";
  }
}

const SAFE_CACHE_DIRECTORIES: Record<SafeCacheKind, string> = { next: ".next" };

/** The entry itself, never a link's target. Null when it does not exist. */
async function realDirectory(path: string, refusal: CacheRefusalReason): Promise<InspectedDirectory | null> {
  let stats;
  try {
    stats = await lstat(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (!stats.isDirectory()) throw new CacheRefusal(refusal);
  return { path, dev: stats.dev, ino: stats.ino };
}

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code ?? "";
/** Linux resolves this path to the opened directory, whatever its former path names by now. */
const anchored = (directory: FileHandle) => `/proc/self/fd/${directory.fd}`;
const openDirectory = (path: string) => open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);

async function openInspected(path: string, expected: InspectedDirectory): Promise<FileHandle> {
  const changed = () => new CacheRefusal("cache_directory_changed");
  const directory = await openDirectory(path).catch((error: unknown) => {
    throw ["ENOENT", "ENOTDIR", "ELOOP"].includes(errorCode(error)) ? changed() : error;
  });
  try {
    const { dev, ino } = await directory.stat({ bigint: true });
    if (dev !== expected.dev || ino !== expected.ino) throw changed();
    return directory;
  } catch (error) {
    await directory.close();
    throw error;
  }
}

/** Empties an opened directory and follows no link: an entry that turns into one while this runs ends the removal. */
async function emptyDirectory(directory: FileHandle): Promise<void> {
  for (const entry of await readdir(anchored(directory), { withFileTypes: true })) {
    const path = `${anchored(directory)}/${entry.name}`;
    if (!entry.isDirectory()) {
      await unlink(path).catch((error: unknown) => { if (errorCode(error) !== "ENOENT") throw error; });
      continue;
    }
    const child = await openDirectory(path);
    try { await removeOpened(child, path); } finally { await child.close(); }
  }
}

async function removeOpened(directory: FileHandle, path: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    await emptyDirectory(directory);
    try { return await rmdir(path); } catch (error) {
      // A process that still writes into the cache can add an entry in between.
      if (attempt === 2 || !["ENOTEMPTY", "EEXIST"].includes(errorCode(error))) throw error;
    }
  }
}

export class AllowlistedWorktreeCacheCleaner implements WorktreeCacheCleaner {
  async inspect(worktreePath: string, cache: SafeCacheKind): Promise<InspectedCache | null> {
    const worktree = await realDirectory(resolve(worktreePath), "worktree_not_a_directory");
    if (!worktree) throw new CacheRefusal("worktree_not_a_directory");
    let dependencies: Record<string, unknown>;
    try {
      const manifest = JSON.parse(await readFile(resolve(worktree.path, "package.json"), "utf8")) as Record<string, Record<string, unknown> | undefined>;
      dependencies = { ...manifest.dependencies, ...manifest.devDependencies };
    } catch {
      throw new CacheRefusal("not_a_nextjs_project");
    }
    if (!Object.hasOwn(dependencies, "next")) throw new CacheRefusal("not_a_nextjs_project");
    const directory = await realDirectory(resolve(worktree.path, SAFE_CACHE_DIRECTORIES[cache]), "cache_not_a_directory");
    return directory && { worktree, directory };
  }

  async remove({ worktree, directory }: InspectedCache): Promise<void> {
    if (process.platform === "linux") {
      const parent = await openInspected(worktree.path, worktree);
      try {
        const path = `${anchored(parent)}/${basename(directory.path)}`;
        const cache = await openInspected(path, directory);
        try { return await removeOpened(cache, path); } finally { await cache.close(); }
      } finally {
        await parent.close();
      }
    }
    for (const expected of [worktree, directory]) {
      const current = await realDirectory(expected.path, "cache_directory_changed");
      if (!current || current.dev !== expected.dev || current.ino !== expected.ino) throw new CacheRefusal("cache_directory_changed");
    }
    await rm(directory.path, { recursive: true, force: false, maxRetries: 2, retryDelay: 100 });
  }
}

function allocatedBytes(stats: Awaited<ReturnType<typeof lstat>>): number {
  const blocks = Number(stats.blocks);
  return Number.isFinite(blocks) && blocks > 0 ? blocks * 512 : Number(stats.size);
}

export class FilesystemWorktreeDiskScanner implements WorktreeDiskScanner {
  async scan(worktreePath: string, signal?: AbortSignal): Promise<Omit<WorktreeStorageSample, "projectId" | "measuredAt">> {
    const root = resolve(worktreePath);
    const topDirectories = new Map<string, number>();
    const rootDirectories = new Set<string>();
    let totalBytes = 0;
    let nextBytes = 0;
    let nextCacheBytes = 0;
    let nodeModulesBytes = 0;

    const visit = async (path: string): Promise<void> => {
      signal?.throwIfAborted();
      const relativePath = relative(root, path);
      const parts = relativePath ? relativePath.split(sep) : [];
      if (parts[0] === ".git") return;
      let stats: Awaited<ReturnType<typeof lstat>>;
      try {
        stats = await lstat(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      if (stats.isSymbolicLink()) return;
      const bytes = allocatedBytes(stats);
      totalBytes += bytes;
      if (parts.length === 1 && stats.isDirectory()) rootDirectories.add(parts[0]);
      if (parts[0]) topDirectories.set(parts[0], (topDirectories.get(parts[0]) ?? 0) + bytes);
      if (parts[0] === ".next") nextBytes += bytes;
      if (parts[0] === ".next" && parts[1] === "cache") nextCacheBytes += bytes;
      if (parts[0] === "node_modules") nodeModulesBytes += bytes;
      if (!stats.isDirectory()) return;
      const directory = await opendir(path);
      for await (const entry of directory) await visit(resolve(path, entry.name));
    };

    await visit(root);
    return {
      worktreePath: root,
      totalBytes,
      nextBytes,
      nextCacheBytes,
      nodeModulesBytes,
      topDirectories: [...topDirectories.entries()]
        .filter(([name]) => rootDirectories.has(name))
        .map(([name, bytes]) => ({ name, bytes }))
        .sort((left, right) => right.bytes - left.bytes)
        .slice(0, 5),
    };
  }
}

/** Who asked for a scan. Without a request the scan belongs to an effect that was already decided. */
export interface ScanRequest {
  /** Decides again, synchronously in the manager's admission immediately before the scan starts. Throws on denial. */
  recheck(): unknown;
  /** This request was refused at the start. The scan still runs when another request or an effect needs it. */
  dropped(): void;
}

/** Requests that may wait for one scan. Each retains its requester's authority until the scan starts. */
export const MAX_PENDING_SCAN_REQUESTS = 32;

/** A share in the scan permit of one worktree. */
export interface ScanReservation {
  /** False while the pending scan has all the requests it may hold. Check in the synchronous step that queues. */
  canQueue(): boolean;
  /** Queue one scan, or join the pending one. A scan that already runs answers the request as it is. */
  queue(request?: ScanRequest): "queued" | "already_pending";
  release(): void;
}

type ScanState = { status: "pending" | "scanning" | "unavailable"; error: string | null };
interface QueuedScan { readonly requests: ScanRequest[]; unconditional: boolean; running: boolean }

/**
 * Scans one worktree at a time, on request only. The scan permit of a
 * worktree is shared by its reservations and its queued scan, so a second
 * request joins the pending scan and maintenance stays out until all of them end.
 */
export class WorktreeStorageManager {
  private tail: Promise<void> = Promise.resolve();
  private readonly permits = new Map<string, { shares: number; release(): void }>();
  private readonly queued = new Map<string, QueuedScan>();
  private readonly states = new Map<string, ScanState>();
  private readonly abortController = new AbortController();
  private closing = false;

  constructor(
    private readonly store: StateStore,
    private readonly lifecycle: WorktreeMaintenanceAccess,
    private readonly scanner: WorktreeDiskScanner = new FilesystemWorktreeDiskScanner(),
    private readonly onChange: (projectId: string) => void = () => undefined,
  ) {}

  assertLifecycle(lifecycle: WorktreeMaintenanceAccess): void {
    if (this.lifecycle !== lifecycle) {
      throw new Error("WorktreeStorageManager and ControlService must share one ProjectLifecycle instance.");
    }
  }

  get accepting(): boolean { return !this.closing; }

  snapshots(projectId: string, worktreePaths: string[]): WorktreeStorageSnapshot[] {
    return worktreePaths.map((worktreePath) => {
      const stored = this.store.getWorktreeStorage(projectId, worktreePath);
      const state = this.states.get(this.key(projectId, worktreePath));
      if (state?.status === "scanning" || state?.status === "pending") {
        return stored ? { ...stored, status: state.status } : this.empty(worktreePath, state.status);
      }
      if (state?.status === "unavailable") {
        return stored ? { ...stored, status: "unavailable", error: state.error } : { ...this.empty(worktreePath, "unavailable"), error: state.error };
      }
      return stored ?? this.empty(worktreePath, "unmeasured");
    });
  }

  isBusy(projectId: string, worktreePath: string): boolean {
    return this.queued.has(this.key(projectId, worktreePath));
  }

  /** Null while maintenance of the worktree or a hold of its registration excludes a scan, and when closing. */
  reserve(projectId: string, worktreePath: string): ScanReservation | null {
    if (this.closing) return null;
    const release = this.share(projectId, worktreePath);
    return release && {
      canQueue: () => {
        const scan = this.queued.get(this.key(projectId, worktreePath));
        return !scan || scan.running || scan.requests.length < MAX_PENDING_SCAN_REQUESTS;
      },
      queue: (request) => this.enqueue(projectId, worktreePath, request),
      release,
    };
  }

  async close(): Promise<void> {
    this.closing = true;
    this.abortController.abort();
    await this.tail.catch(() => undefined);
    this.queued.clear();
    this.states.clear();
  }

  private share(projectId: string, worktreePath: string): (() => void) | null {
    const key = this.key(projectId, worktreePath);
    let permit = this.permits.get(key);
    if (!permit) {
      const release = this.lifecycle.acquireScan(projectId, worktreePath);
      if (!release) return null;
      permit = { shares: 0, release };
      this.permits.set(key, permit);
    }
    const shared = permit;
    shared.shares += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--shared.shares > 0) return;
      this.permits.delete(key);
      shared.release();
    };
  }

  private enqueue(projectId: string, worktreePath: string, request: ScanRequest | undefined): "queued" | "already_pending" {
    const key = this.key(projectId, worktreePath);
    const joined = this.queued.get(key);
    if (joined?.running) return "already_pending";
    const scan = joined ?? { requests: [], unconditional: false, running: false };
    if (!request) scan.unconditional = true;
    else if (scan.requests.length < MAX_PENDING_SCAN_REQUESTS) scan.requests.push(request);
    else throw new Error("Too many requests wait for this scan.");
    if (joined) return "already_pending";
    const release = this.share(projectId, worktreePath);
    if (!release) throw new Error("A scan is queued only under its reservation.");
    const previous = this.states.get(key);
    this.queued.set(key, scan);
    this.states.set(key, { status: "pending", error: null });
    this.notify(projectId);
    this.tail = this.tail.catch(() => undefined).then(async () => {
      try {
        if (!await this.start(key, scan, previous)) return;
        this.notify(projectId);
        await this.scan(projectId, worktreePath);
        this.queued.delete(key);
      } finally {
        release();
        if (!this.closing) this.notify(projectId);
      }
    });
    return "queued";
  }

  /**
   * One authorized request is enough. The decision and its bookkeeping are one
   * synchronous step: a request that arrives later joins the running scan, or
   * queues a new one after a drop.
   */
  private async start(key: string, scan: QueuedScan, previous: ScanState | undefined): Promise<boolean> {
    let refused: ScanRequest[] = [];
    const drop = () => {
      this.queued.delete(key);
      if (previous) this.states.set(key, previous); else this.states.delete(key);
    };
    try {
      await admitWithRetry(admissionOf(this.store), () => {
        if (this.closing) return;
        refused = scan.requests.filter((request) => {
          try { request.recheck(); return false; } catch { return true; }
        });
        scan.running = scan.unconditional || refused.length < scan.requests.length;
        scan.requests.length = 0;
        if (scan.running) this.states.set(key, { status: "scanning", error: null });
        else drop();
      }, { reserved: true });
    } catch {
      refused = scan.requests.splice(0);
      scan.running = false;
      drop();
    }
    for (const request of refused) request.dropped();
    return scan.running;
  }

  private async scan(projectId: string, worktreePath: string): Promise<void> {
    const key = this.key(projectId, worktreePath);
    try {
      // The scan holds no database admission; only its result is saved under a fresh one.
      const sample = await this.scanner.scan(worktreePath, this.abortController.signal);
      if (this.closing) return;
      const measuredAt = new Date().toISOString();
      const saved = await admitWithRetry(admissionOf(this.store), () => {
        if (this.closing) return false;
        this.store.saveWorktreeStorage({ ...sample, projectId, measuredAt });
        return true;
      });
      if (saved) this.states.delete(key);
    } catch (error) {
      if (!this.closing) this.states.set(key, { status: "unavailable", error: error instanceof Error ? error.message : String(error) });
    }
  }

  private notify(projectId: string): void {
    try { this.onChange(projectId); } catch { /* A lost notification never decides about a scan. */ }
  }

  private empty(worktreePath: string, status: "unmeasured" | "pending" | "scanning" | "unavailable"): WorktreeStorageSnapshot {
    return { worktreePath, status, totalBytes: null, nextBytes: null, nextCacheBytes: null, nodeModulesBytes: null, otherBytes: null, measuredAt: null, topDirectories: [], history: [], error: null };
  }

  private key(projectId: string, worktreePath: string): string {
    return `${projectId}\0${worktreePath}`;
  }
}
