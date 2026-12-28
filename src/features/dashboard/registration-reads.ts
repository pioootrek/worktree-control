import type { ConfiguredSnapshot } from "@/features/configuration/configuration-model";
import { OperationError } from "@/features/operations/operation-client";
import { projectRegistrations, registrationWorktrees, systemOperation, type ProjectStatusResult } from "@/features/projects/project-reads-client";
import { eachBounded, readOutcome, type Outcome, type RefreshReadOptions } from "@/features/projects/read-outcome";
import { NO_TEST_ACTIVITY } from "@/features/verification/test-activity";
import type { DiscoveredWorktree, RegistrationWorktrees } from "@/shared/contracts/operations";
import { STORAGE_READ_MAX_PATHS } from "@/shared/contracts/system-operations";
import type { StorageSnapshotDto } from "@/shared/contracts/system-results";
import type { SessionAccess } from "./session-access";

/**
 * The workspace's own reads per project and registration, for `use-dashboard.ts`. Each answers for one
 * registration or project alone: a failure is kept with it and never hides another. A refused credential and a
 * cancellation reject the whole refresh.
 */

/** `project.status` in detail, every page, of each named project. */
export async function readDetails(projectIds: Iterable<string>, options: RefreshReadOptions): Promise<Map<string, Outcome<ProjectStatusResult>>> {
  const { credential, tab, signal } = options;
  const results = new Map<string, Outcome<ProjectStatusResult>>();
  await eachBounded(projectIds, async projectId => {
    results.set(projectId, await readOutcome(() => projectRegistrations(credential, projectId, { signal, tab }), options));
  });
  return results;
}

/** Most trees one registration shows; the rest is only said to exist. */
export const MAX_SHOWN_WORKTREES = 512;

const treeVanished = (cause: unknown) => cause instanceof OperationError && cause.status === 409 && cause.reason === "resource_changed";

/** Every page of one registration's worktrees with their insights, up to `MAX_SHOWN_WORKTREES`. */
async function listWorktrees(registrationId: string, { credential, tab, signal }: RefreshReadOptions): Promise<RegistrationWorktrees> {
  const trees = new Map<string, DiscoveredWorktree>();
  let partial = false;
  let after: string | undefined;
  for (;;) {
    const page = await registrationWorktrees(credential, registrationId, { signal, tab, ...(after === undefined ? {} : { after }) });
    if (page.discovery === "unavailable") return page;
    partial ||= page.discovery === "partial";
    const known = trees.size;
    for (const tree of page.worktrees) if (!trees.has(tree.path)) trees.set(tree.path, tree);
    const more = page.worktreesTruncated;
    if (!more || trees.size === known || trees.size >= MAX_SHOWN_WORKTREES) {
      const worktrees = [...trees.values()];
      return {
        registrationId: page.registrationId, discovery: partial ? "partial" : "complete",
        worktrees: worktrees.slice(0, MAX_SHOWN_WORKTREES), worktreesTruncated: more || worktrees.length > MAX_SHOWN_WORKTREES,
      };
    }
    after = page.worktrees.at(-1)!.path;
  }
}

/** One registration's worktrees. When the tree a page continues after is gone, the listing starts over once. */
export function readWorktrees(registrationId: string, options: RefreshReadOptions): Promise<Outcome<RegistrationWorktrees>> {
  return readOutcome(async () => {
    try { return await listWorktrees(registrationId, options); } catch (cause) {
      if (!treeVanished(cause)) throw cause;
      return listWorktrees(registrationId, options);
    }
  }, options);
}

/** The recorded sizes of the given worktrees; it measures nothing. */
export function readStorage(registrationId: string, paths: readonly string[], options: RefreshReadOptions): Promise<Outcome<StorageSnapshotDto[]>> {
  const { credential, tab, signal } = options;
  return readOutcome(async () => {
    const snapshots: StorageSnapshotDto[] = [];
    for (let start = 0; start < paths.length; start += STORAGE_READ_MAX_PATHS) {
      const worktreePaths = paths.slice(start, start + STORAGE_READ_MAX_PATHS);
      snapshots.push(...(await systemOperation(credential, "storage.read", { registrationId, worktreePaths }, { signal, tab })).snapshots);
    }
    return snapshots;
  }, options);
}

/**
 * The snapshot without what the session may not read any more. A denied read is not sent, so no refusal would clear what
 * an earlier permission had shown; it is gone, not failed.
 */
export function keepPermitted(snapshot: ConfiguredSnapshot, access: SessionAccess): ConfiguredSnapshot {
  const denied = (permission: "config:read" | "logs:read" | "storage:read" | "tests:read") => access.project(snapshot.project.id, permission) === "denied";
  const { failure } = snapshot.runtime;
  const exported = snapshot.godotWeb?.export;
  return {
    ...snapshot,
    ...(denied("logs:read") && failure ? { runtime: { ...snapshot.runtime, failure: { code: failure.code } } } : {}),
    ...(denied("logs:read") && exported?.lastFailure ? { godotWeb: { ...snapshot.godotWeb!, export: { ...exported, lastFailure: { ...exported.lastFailure, message: undefined } } } } : {}),
    ...(denied("config:read") ? {
      project: { ...snapshot.project, repositoryPath: null }, configuration: null, configurationFailure: null, godotWeb: null, godotWebFailure: null,
    } : {}),
    ...(denied("storage:read") ? { storage: [], storageFailure: null } : {}),
    ...(denied("tests:read") ? { presets: null, presetsFailure: null, tests: NO_TEST_ACTIVITY } : {}),
  };
}
