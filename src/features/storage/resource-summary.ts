import { livePhase, type RegistrationSnapshot } from "@/features/projects/registration-snapshot";
import type { StorageDetailDto, StorageSnapshotDto } from "@/shared/contracts/system-results";
import { NO_TEST_ACTIVITY, testsActiveIn, type TestActivity } from "@/features/verification/test-activity";

type StoredSizes = Omit<StorageSnapshotDto, "scanFailed">;
/** One worktree's stored measurement as its panel shows it, with the detail only a single-tree read releases. */
export type StorageView = StoredSizes & Pick<StorageDetailDto, "history" | "topDirectories">;

type ProjectSnapshot = RegistrationSnapshot & { tests?: TestActivity };

export const runtimeActive = (snapshot: ProjectSnapshot) => livePhase(snapshot.runtime.phase);
export const currentMetrics = (snapshot: ProjectSnapshot) => runtimeActive(snapshot) && snapshot.runtime.resources.status === "available";

export function storageRows<S extends ProjectSnapshot>(snapshots: S[]) {
  return snapshots.flatMap((snapshot) => snapshot.worktrees.map((worktree) => {
    const storage: StoredSizes = snapshot.storage.find((entry) => entry.worktreePath === worktree.path) ?? {
      worktreePath: worktree.path, status: "unmeasured", totalBytes: null, nextBytes: null, nextCacheBytes: null,
      nodeModulesBytes: null, otherBytes: null, measuredAt: null,
    };
    return { key: JSON.stringify([snapshot.project.id, worktree.path]), snapshot, worktree, storage };
  }));
}
export type StorageRow = ReturnType<typeof storageRows>[number];

/** Null means no usable measurement; a measured zero remains zero. */
export function sumKnown(values: Array<number | null>) {
  const known = values.filter((value): value is number => value !== null && Number.isFinite(value));
  return known.length ? known.reduce((sum, value) => sum + value, 0) : null;
}

export function bytes(value: number | null) {
  if (value === null) return "—";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${value.toFixed(value >= 100 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}

/**
 * Why the row's worktree cache cannot be deleted now, or null. `claimPin` is the worktree an active claim of the
 * registration pins, from the registry (`RegistrationView.claimWorktreePath`); null when none was released.
 */
export function cacheBlock(row: Pick<StorageRow, "snapshot" | "worktree" | "storage">, claimPin: string | null = null): "active" | "reserved" | "scanning" | "tests" | "missing" | null {
  if (row.worktree.prunable) return "missing";
  if (runtimeActive(row.snapshot) && row.snapshot.runtime.worktreePath === row.worktree.path) return "active";
  if (claimPin === row.worktree.path) return "reserved";
  if (["pending", "scanning"].includes(row.storage.status)) return "scanning";
  // The registry's recent runs (D3-7); a run it did not release protects nothing the browser can name.
  if (testsActiveIn(row.snapshot.tests ?? NO_TEST_ACTIVITY, row.worktree.path)) return "tests";
  return null;
}
