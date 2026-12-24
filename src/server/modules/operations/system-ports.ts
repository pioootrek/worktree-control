import type { ProjectId } from "@/shared/contracts/operations";
import type { SystemInput, SystemRequest } from "@/shared/contracts/system-operations";
import type { SystemResult } from "@/shared/contracts/system-results";
import type { Lease } from "./operation";
import type { ReleaseContext } from "./release";
import type { StoredPrincipal } from "./requirements";

/**
 * D3-8a. Server ports of the system operations: storage, capacity, runtime
 * logs, MCP diagnostics, directory browsing and Godot Web.
 *
 * "Admitted" means synchronous inside the admitted phase that took the
 * decision. A port refuses with a typed `OperationError` whose reason is a
 * fixed code: Git, filesystem and child-process messages never leave it.
 */

/** Who asked, for the audit and for the work that starts later. */
export interface WorkRequester {
  readonly by: StoredPrincipal;
  /**
   * The requester's immutable authority, decided again. Synchronous, inside
   * the work owner's own admission, immediately before the background work
   * starts. Throws on denial or when the registration was remapped; the work
   * is then dropped, not retried.
   */
  readonly recheck: () => { readonly now: number };
}

export interface StorageRefreshPreparation extends Lease {
  /** Admitted. Queue one scan, or find the pending one. Commit immediately before the scan is queued. */
  queue(requester: WorkRequester, commit: () => void): SystemResult<"storage.refresh">;
}

export interface CacheDeletionPreparation extends Lease {
  /**
   * Outside admission. Inspect the directory, check every guard, then
   * `commit()` (which decides again in admission), confirm that the inspected
   * directory is still the same one, and only then remove it. The scan that
   * follows belongs to this effect.
   */
  remove(by: StoredPrincipal, commit: () => Promise<void>): Promise<SystemResult<"storage.cache_delete">>;
}

export interface GodotWebConfigurationPreparation extends Lease {
  /** Admitted. Check the slot, the stopped server and the prepared registration again, then commit immediately before the write. */
  write(by: StoredPrincipal, release: ReleaseContext, commit: () => void): SystemResult<"godot_web.configure">;
}

export type SystemReadRequest = Extract<SystemRequest, {
  operation: "storage.read" | "capacity.read" | "capacity.detail_read" | "runtime_logs.read" | "godot_web.status";
}>;

/** Decided at release by the operation; a port leaves an ungranted field out. */
export interface SystemReadGrants {
  /** `logs:read`: the text of a Godot Web failure. */
  readonly logs: boolean;
  /** `config:read`: the Godot Web configuration. */
  readonly config: boolean;
  /** `claims:manage` in the project of a slot holder; `null` is a registration without a parent. Only for `capacity.read`. */
  readonly holder: (projectId: ProjectId | null) => boolean;
}

export interface SystemOperationPorts {
  /** Admitted. `storage.read` answers from the stored measurements: a supplied path never reaches the filesystem. */
  read(request: SystemReadRequest, grants: SystemReadGrants): unknown;
  /** Admitted. An absolute value; publishes the controller change after the write. */
  setCapacity(input: SystemInput<"capacity.set">, by: StoredPrincipal): SystemResult<"capacity.set">;
  /** Outside admission: the registration hold, then the path matched against discovered worktrees. */
  prepareStorageRefresh(input: SystemInput<"storage.refresh">, signal: AbortSignal | undefined): Promise<StorageRefreshPreparation>;
  /** Outside admission: the registration hold, the discovered worktree and its maintenance permit. */
  prepareCacheDeletion(input: SystemInput<"storage.cache_delete">, signal: AbortSignal | undefined): Promise<CacheDeletionPreparation>;
  /** Outside admission: the registration hold, discovery and the resolved export and launch commands. */
  prepareGodotWeb(input: SystemInput<"godot_web.configure">, signal: AbortSignal | undefined): Promise<GodotWebConfigurationPreparation>;
  /** Admitted. Commit immediately before the running preview takes the request; the export is enqueued later, after `recheck`. */
  rebuildGodotWeb(input: SystemInput<"godot_web.rebuild">, requester: WorkRequester, release: ReleaseContext,
    commit: () => void): SystemResult<"godot_web.rebuild">;
  /** Outside admission, bounded by the query deadline. */
  diagnostics(signal: AbortSignal): Promise<unknown>;
  browse(input: SystemInput<"directory.browse">, signal: AbortSignal): Promise<unknown>;
}
