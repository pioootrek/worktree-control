import type { VerdictTone } from "@/components/verdict";
import type { TranslationKey, TranslationValues } from "@/i18n/messages";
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

/** What a measured worktree consists of; `.next` holds its cache and is the part the page can delete. */
export function storageParts({ nextBytes, nodeModulesBytes, otherBytes }: Pick<StoredSizes, "nextBytes" | "nodeModulesBytes" | "otherBytes">) {
  return [
    { id: "next", bytes: nextBytes ?? 0, className: "bg-primary" },
    { id: "modules", bytes: nodeModulesBytes ?? 0, className: "bg-chart-2" },
    { id: "other", bytes: otherBytes ?? 0, className: "bg-muted-foreground/40" },
  ] as const;
}

export const overThreshold = (snapshot: ProjectSnapshot): boolean => {
  const { currentRssBytes, warningThresholdBytes } = snapshot.runtime.resources;
  return currentMetrics(snapshot) && currentRssBytes !== null && warningThresholdBytes !== null && currentRssBytes >= warningThresholdBytes;
};

/** No discovery of this tab has listed the registration's worktrees, so nothing is known of their number or size. */
export const treesUnread = ({ discovery }: ProjectSnapshot): boolean => discovery.receivedAt === null;

export interface Sentence { key: TranslationKey; values?: TranslationValues }

/** The state of servers and disk in a few sentences, what needs attention first. A figure that is missing never gives a good state. */
export function resourceVerdict(snapshots: ProjectSnapshot[]): { tone: VerdictTone; sentences: Sentence[] } {
  const rows = storageRows(snapshots);
  const active = snapshots.filter(runtimeActive);
  const over = active.filter(overThreshold);
  const unmeasured = active.filter((snapshot) => !currentMetrics(snapshot)).length;
  const undiscovered = snapshots.filter(treesUnread).length;
  const unread = snapshots.some((snapshot) => snapshot.storageFailure !== null);
  const total = sumKnown(rows.map((row) => row.storage.totalBytes));
  const next = sumKnown(rows.map((row) => row.storage.nextBytes));
  // A tree that is gone from the disk has no size to wait for.
  const unsized = rows.some((row) => !row.worktree.prunable && row.storage.totalBytes === null);
  return {
    tone: over.length ? "attention" : unmeasured || undiscovered || unread || unsized || (rows.length > 0 && total === null) ? "unknown" : "good",
    sentences: [
      ...over.map(({ project, runtime }): Sentence => ({ key: "resourceView.overThreshold", values: { name: project.name, value: bytes(runtime.resources.currentRssBytes), threshold: bytes(runtime.resources.warningThresholdBytes) } })),
      active.length ? { key: "resourceView.activeServers", values: { count: active.length } } : { key: "resourceView.noServers" },
      ...(unmeasured ? [{ key: "resourceView.notMeasuredYet", values: { count: unmeasured } } satisfies Sentence] : []),
      ...(rows.length === 0 ? [] : [total === null ? { key: "resourceView.noSizes" } satisfies Sentence
        : { key: next ? "resourceView.diskWithNext" : "resourceView.diskTotal", values: { total: bytes(total), next: bytes(next) } } satisfies Sentence]),
      ...(undiscovered ? [{ key: "resourceView.treesUnreadIn", values: { count: undiscovered } } satisfies Sentence] : []),
    ],
  };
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
