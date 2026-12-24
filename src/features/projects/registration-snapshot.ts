import { EMPTY_RESOURCES } from "@/features/runtime/defaults";
import type { RuntimeResourceMetrics } from "@/shared/contracts";
import type { DiscoveredWorktree, RegistrationFailure, RegistrationPhase, RegistrationWorktrees } from "@/shared/contracts/operations";
import type { GodotWebStatusDto, StorageSnapshotDto } from "@/shared/contracts/system-results";
import type { ReadFailure } from "./project-management-model";
import type { ClaimedRegistration, ClaimedRegistrationStatus, ParentlessRegistration } from "./project-reads-client";
import type { Outcome } from "./read-outcome";

/** What the last worktree discovery of this tab gave. */
export interface WorktreeDiscovery {
  /**
   * Null until a discovery answered. `partial`: at least one tree's status could not be read. `unavailable`: the last
   * discovery failed, so the trees shown, if any, are those of the discovery before it.
   */
  result: RegistrationWorktrees["discovery"] | null;
  /** More trees exist than were read. */
  truncated: boolean;
  /** This browser's time of the last discovery that listed the trees. */
  receivedAt: number | null;
  loading: boolean;
}

export const NO_DISCOVERY: WorktreeDiscovery = Object.freeze({ result: null, truncated: false, receivedAt: null, loading: false });

/** One registration as the installation dashboard shows it, composed from its operations. */
export interface RegistrationSnapshot {
  project: { id: string; name: string; port: number; repositoryPath: string | null; selectedWorktreePath: string | null };
  runtime: {
    phase: RegistrationPhase;
    worktreePath: string | null;
    startedAt: string | null;
    failure: RegistrationFailure | null;
    resources: RuntimeResourceMetrics;
  };
  /** The project's detail could not be read: the placement shown is older than the phase, or missing. */
  detailFailure: ReadFailure | null;
  worktrees: DiscoveredWorktree[];
  discovery: WorktreeDiscovery;
  storage: StorageSnapshotDto[];
  storageFailure: ReadFailure | null;
  /** Null without the `godot-web` launch preset and until read. */
  godotWeb: GodotWebStatusDto | null;
  godotWebFailure: ReadFailure | null;
}

export type RegistrationEntry = ClaimedRegistration | ClaimedRegistrationStatus | ParentlessRegistration;
/** Whether an entry carries the placement detail: a `project.status` or a parentless entry, not a list summary. */
export const hasPlacement = (entry: RegistrationEntry): entry is ClaimedRegistrationStatus | ParentlessRegistration => "failure" in entry;

export const livePhase = (phase: RegistrationPhase): boolean => phase === "starting" || phase === "running" || phase === "stopping";

/**
 * The registration's snapshot from its registry entry, with what other reads gave `previous`. Without placement detail
 * the last known values fill in, except a run's start and a failure of another phase.
 */
export function registrationSnapshot(entry: RegistrationEntry, detailFailure: ReadFailure | null, previous?: RegistrationSnapshot): RegistrationSnapshot {
  const placed = hasPlacement(entry) ? entry : null;
  // The registry names the selected tree for a stopped server; no server is there.
  const worktreePath = entry.phase === "stopped" ? null : entry.worktreePath;
  const samePhase = previous?.runtime.phase === entry.phase && previous.runtime.worktreePath === worktreePath;
  const startedAt = placed ? placed.startedAt : samePhase ? previous.runtime.startedAt : null;
  const failure = placed ? placed.failure : entry.phase !== "failed" ? null : (samePhase ? previous.runtime.failure : null) ?? { code: "unknown" as const };
  const sameRun = samePhase && livePhase(entry.phase) && previous.runtime.startedAt === startedAt;
  return {
    project: {
      id: entry.registrationId, name: entry.name, port: entry.port,
      repositoryPath: (placed ? placed.repositoryPath : previous?.project.repositoryPath) ?? null,
      selectedWorktreePath: placed ? placed.selectedWorktreePath : previous?.project.selectedWorktreePath ?? null,
    },
    runtime: { phase: entry.phase, worktreePath, startedAt, failure, resources: sameRun ? previous.runtime.resources : EMPTY_RESOURCES },
    detailFailure,
    worktrees: livePhase(entry.phase) ? noteLaunch(previous?.worktrees ?? [], worktreePath, startedAt) : previous?.worktrees ?? [],
    discovery: previous?.discovery ?? NO_DISCOVERY,
    storage: previous?.storage ?? [],
    storageFailure: previous?.storageFailure ?? null,
    godotWeb: previous?.godotWeb ?? null,
    godotWebFailure: previous?.godotWebFailure ?? null,
  };
}

/** Records a launch seen since the discovery, so a tree used meanwhile does not read as unused once its server stops. */
function noteLaunch(worktrees: DiscoveredWorktree[], path: string | null, startedAt: string | null): DiscoveredWorktree[] {
  if (startedAt === null) return worktrees;
  return worktrees.map(tree => {
    const last = tree.insights?.lastLaunchedAt ?? null;
    return tree.path !== path || !tree.insights || (last !== null && Date.parse(last) >= Date.parse(startedAt)) ? tree
      : { ...tree, insights: { ...tree.insights, lastLaunchedAt: startedAt } };
  });
}

/** The snapshot after a discovery. A failed one keeps the last trees, except when access was refused. */
export function withWorktrees<S extends RegistrationSnapshot>(snapshot: S, read: Outcome<RegistrationWorktrees>, receivedAt: number): S {
  if (read.ok && read.value.discovery !== "unavailable") {
    const { worktrees, discovery, worktreesTruncated } = read.value;
    const shown = livePhase(snapshot.runtime.phase) ? noteLaunch(worktrees, snapshot.runtime.worktreePath, snapshot.runtime.startedAt) : worktrees;
    return { ...snapshot, worktrees: shown, discovery: { result: discovery, truncated: worktreesTruncated, receivedAt, loading: false } };
  }
  const denied = !read.ok && read.failure === "access";
  return {
    ...snapshot, worktrees: denied ? [] : snapshot.worktrees,
    discovery: { ...snapshot.discovery, ...(denied ? { truncated: false, receivedAt: null } : {}), result: "unavailable", loading: false },
  };
}

/** The snapshot after a storage read: a refusal of access clears the sizes, any other failure keeps the last ones. */
export function withStorage<S extends RegistrationSnapshot>(snapshot: S, read: Outcome<StorageSnapshotDto[]>): S {
  if (read.ok) return { ...snapshot, storage: read.value, storageFailure: null };
  return { ...snapshot, storage: read.failure === "access" ? [] : snapshot.storage, storageFailure: read.failure };
}

export function withGodotWeb<S extends RegistrationSnapshot>(snapshot: S, read: Outcome<GodotWebStatusDto>): S {
  if (read.ok) return { ...snapshot, godotWeb: read.value, godotWebFailure: null };
  return { ...snapshot, godotWeb: read.failure === "access" ? null : snapshot.godotWeb, godotWebFailure: read.failure };
}
