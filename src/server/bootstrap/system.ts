import type { McpStatus } from "@/shared/contracts";
import type { EventKind } from "@/shared/contracts/event-operations";
import { isClaimWorktreePath } from "@/shared/contracts/claims";
import type { McpDiagnosticsResponse } from "@/shared/contracts/mcp-diagnostics";
import { projectId } from "@/shared/contracts/operations";
import { decodeSystemResult } from "@/shared/contracts/system-results";
import { admitWithRetry } from "../database-admission";
import type { DirectoryBrowser } from "../directory-browser";
import type { LogWriter } from "../log-writer";
import { GodotWebConfigurationError, type GodotWebService } from "../modules/godot-web";
import type { ProjectLifecycle } from "../modules/lifecycle";
import { OperationError, type Lease, type ReleaseContext, type SystemOperationPorts, type WorktreeGit } from "../modules/operations";
import type { ProcessManager } from "../process-manager";
import type { SqliteStateStore } from "../sqlite-store";
import { AllowlistedWorktreeCacheCleaner, CacheRefusal, type WorktreeCacheCleaner, type WorktreeStorageManager } from "../worktree-storage";
import { claimAuditActor } from "./claims";
import { registrationHold } from "./runtime-lifecycle";
import {
  capacityDetailResult, capacityReadResult, capacitySetResult, godotWebStatusResult, mcpDiagnosticsResult, runtimeLogsResult, storageResult,
} from "./system-projections";

export interface SystemOptions {
  /** The controller's one lifecycle: its registration holds, maintenance permits and capacity. */
  lifecycle: Pick<ProjectLifecycle, "holdRegistration" | "acquireMaintenance" | "capacityStatusCompact">;
  git: Pick<WorktreeGit, "listTrees">;
  processes: Pick<ProcessManager, "snapshot" | "statusSummary">;
  storage: WorktreeStorageManager;
  /** Absent in a controller mode without managed previews. */
  godotWeb?: GodotWebService;
  directories: Pick<DirectoryBrowser, "list">;
  mcp: {
    diagnostics(): Promise<McpDiagnosticsResponse>;
    /** The MCP listener as the controller runs it. */
    server(): McpStatus;
    /** `host:port` of the API listener. */
    listen: string;
  };
  logs: Pick<LogWriter, "controller">;
  /** Tells the event stream what changed (`EventHub.publish`). */
  changed(change: { kinds: EventKind[]; registrationIds?: string[] }): void;
  cacheCleaner?: WorktreeCacheCleaner;
  now?(): number;
}

const conflict = (reason: string) => new OperationError("conflict", reason);
const unavailable = (reason: string) => new OperationError("unavailable", reason, { retry: "retry" });
const tooManyPending = () => new OperationError("busy", "too_many_pending_requests", { retry: "retry" });
const closing = () => new OperationError("unavailable", "controller_closing");

/** A pre-commit filesystem failure carries a path. Answer with a fixed reason. */
async function cacheStep<T>(step: () => Promise<T>): Promise<T> {
  try { return await step(); } catch (error) {
    throw error instanceof CacheRefusal ? conflict(error.reason) : new OperationError("unavailable", "cache_unreadable");
  }
}

/** D3-8a: the ports of the system operations over the controller's one store, lifecycle and services. */
export function systemPorts(store: SqliteStateStore, options: SystemOptions): SystemOperationPorts {
  const { lifecycle, git, processes, storage, godotWeb, directories, mcp, logs } = options;
  const hold = registrationHold(lifecycle);
  const cleaner = options.cacheCleaner ?? new AllowlistedWorktreeCacheCleaner();
  const now = options.now ?? Date.now;

  const projectOf = (id: string) => {
    const project = store.getProject(id);
    if (!project) throw new OperationError("not_found", "resource_not_found");
    return project;
  };
  const slotOf = (id: string, at: number) => {
    const slot = store.claimSlots().readSlot(id, at);
    if (!slot) throw conflict("resource_changed");
    return slot;
  };
  /** The managed server of `id` may still use `worktreePath`. */
  const serves = (id: string, worktreePath: string) => {
    const { phase, ownsProcess, worktreePath: served } = processes.statusSummary(id);
    return served === worktreePath && (ownsProcess || phase === "starting" || phase === "running" || phase === "stopping");
  };
  const assertRepository = (id: string, repositoryPath: string) => {
    const project = projectOf(id);
    if (project.repositoryPath !== repositoryPath) throw conflict("resource_changed");
    return project;
  };
  const worktrees = async (repositoryPath: string, signal: AbortSignal = new AbortController().signal): Promise<string[]> => {
    let trees;
    try { trees = await git.listTrees(repositoryPath, { signal }); }
    catch { throw unavailable(signal.aborted ? "request_cancelled" : "worktree_discovery_failed"); }
    return trees.flatMap(tree => typeof tree === "object" && tree !== null && "prunable" in tree && tree.prunable === false
      && "path" in tree && isClaimWorktreePath(tree.path) ? [tree.path] : []);
  };
  /** The repository of the registration, after `worktreePath` was found among its worktrees. */
  const discover = async (id: string, worktreePath: string, signal: AbortSignal | undefined): Promise<string> => {
    const { repositoryPath } = await store.admission.run(() => projectOf(id), { signal });
    if (!(await worktrees(repositoryPath, signal)).includes(worktreePath)) throw conflict("worktree_unavailable");
    return repositoryPath;
  };
  /**
   * The lifecycle refuses new permits of a held registration, so the permit
   * comes first: when the work ahead in the chain has ended, in the same
   * synchronous step, and then the hold behind whatever queued meanwhile.
   *
   * A permit excludes other registrations' work on the path, so it is never
   * taken for a path the caller only named: the worktree is discovered under
   * the first hold. That hold, and then the permit, refuse a detach. The
   * discovery under the second hold decides.
   */
  const holdWithPermit = async <P extends Lease>(id: string, worktreePath: string, signal: AbortSignal | undefined, take: () => P): Promise<Lease & { permit: P }> => {
    const first = await hold(id, signal);
    try { await discover(id, worktreePath, signal); } finally { first.release(); }
    const permit = take();
    try {
      const lease = await hold(id, signal);
      return { permit, release() { permit.release(); lease.release(); } };
    } catch (error) {
      permit.release();
      throw error;
    }
  };
  /** The caller may change this registration's preview in `worktreePath`: its slot is the decided one and pins no other worktree. */
  const assertSlot = (id: string, release: ReleaseContext, worktreePath: string) => {
    const slot = slotOf(id, release.now), decided = release.resources.slot;
    if (slot.legacyOccupied || (slot.claim && !release.ownsSession(slot.claim.holder))) {
      throw new OperationError("claim_held", "claim_held_by_another_session");
    }
    if (slot.version !== decided.version) throw conflict("resource_changed");
    if (slot.claim && slot.claim.worktreePath !== worktreePath) throw conflict("claim_worktree_mismatch");
  };
  const preview = () => {
    if (!godotWeb) throw new OperationError("unavailable", "godot_web_unavailable");
    return godotWeb;
  };

  return {
    read(request, grants) {
      switch (request.operation) {
        case "storage.read": {
          const { registrationId, worktreePaths } = request.input;
          const project = projectOf(registrationId);
          return storageResult(registrationId, storage.snapshots(registrationId,
            worktreePaths ?? [project.selectedWorktreePath ?? project.repositoryPath]));
        }
        case "capacity.read": return capacityReadResult(lifecycle.capacityStatusCompact(), id => {
          const mapping = store.projectDirectoryReader().registration(id);
          return mapping !== null && grants.holder(mapping.projectId === null ? null : projectId(mapping.projectId));
        });
        case "capacity.detail_read": return capacityDetailResult(lifecycle.capacityStatusCompact());
        case "runtime_logs.read": {
          const { registrationId, limit } = request.input;
          projectOf(registrationId);
          return runtimeLogsResult(registrationId, processes.snapshot(registrationId).logs, limit);
        }
        case "godot_web.status": {
          const { registrationId } = request.input;
          const project = projectOf(registrationId);
          return godotWebStatusResult({
            registrationId, configured: project.launchPreset === "godot-web", config: project.godotWeb,
            status: godotWeb?.status(registrationId) ?? null,
          }, grants);
        }
      }
    },

    setCapacity({ enabled, limit }, by) {
      const actor = claimAuditActor(by);
      store.setServerCapacitySettings({ enabled, limit }, actor);
      logs.controller("server_capacity.updated", { enabled, limit, actor });
      options.changed({ kinds: ["controller"] });
      return capacitySetResult(lifecycle.capacityStatusCompact());
    },

    async prepareStorageRefresh({ registrationId, worktreePath }, signal) {
      const held = await holdWithPermit(registrationId, worktreePath, signal, () => {
        const reservation = storage.reserve(registrationId, worktreePath);
        if (!reservation) throw storage.accepting ? conflict("worktree_busy") : closing();
        return reservation;
      });
      try {
        const repositoryPath = await discover(registrationId, worktreePath, signal);
        return {
          release: held.release,
          queue({ by, recheck }, commit) {
            assertRepository(registrationId, repositoryPath);
            const actor = claimAuditActor(by);
            if (!storage.accepting) throw closing();
            if (!held.permit.canQueue()) throw tooManyPending();
            commit();
            const outcome = held.permit.queue({
              recheck,
              dropped: () => logs.controller("worktree_storage.refresh_dropped", { registrationId, worktreePath, actor }),
            });
            logs.controller("worktree_storage.refresh_requested", { registrationId, worktreePath, actor, outcome });
            return decodeSystemResult("storage.refresh", { registrationId, worktreePath, outcome });
          },
        };
      } catch (error) {
        held.release();
        throw error;
      }
    },

    async prepareCacheDeletion({ registrationId, worktreePath, cache }, signal) {
      const held = await holdWithPermit(registrationId, worktreePath, signal, () => {
        const release = lifecycle.acquireMaintenance(registrationId, worktreePath);
        if (!release) throw conflict(storage.isBusy(registrationId, worktreePath) ? "storage_scan_active" : "worktree_busy");
        return { release };
      });
      try {
        const repositoryPath = await discover(registrationId, worktreePath, signal);
        let measure = false;
        /**
         * Admitted, in the phase of the commit. The hold keeps every answer about this registration true until the removal
         * ends. Another registration can list the same worktree. What it uses already is refused here; the permit excludes its
         * scans, its own deletion, and its later server starts and test runs until the removal ends.
         */
        const guard = () => {
          assertRepository(registrationId, repositoryPath);
          if (serves(registrationId, worktreePath)) throw conflict("server_active");
          const slot = slotOf(registrationId, now());
          if (slot.legacyOccupied || slot.claim?.worktreePath === worktreePath) throw conflict("worktree_claimed");
          if (storage.isBusy(registrationId, worktreePath)) throw conflict("storage_scan_active");
          if (store.countTestRuns(["queued", "running"], registrationId, worktreePath) > 0) throw conflict("tests_pending");
          // The answer names no other registration and does not tell what uses the worktree.
          // An unreleased legacy reservation does not say here which worktree it pins, so it counts as this one.
          const claims = (id: string) => {
            const slot = store.claimSlots().readSlot(id, now());
            return slot !== null && (slot.legacyOccupied || slot.claim?.worktreePath === worktreePath);
          };
          if (store.countTestRuns(["queued", "running"], undefined, worktreePath) > 0 || store.listProjects().some(({ id }) =>
            id !== registrationId && (serves(id, worktreePath) || storage.isBusy(id, worktreePath) || claims(id)))) throw conflict("worktree_busy");
        };
        return {
          release() {
            held.release();
            if (!measure) return;
            measure = false;
            // The sizes changed. Both the hold and the maintenance permit exclude a scan until here.
            const scan = storage.reserve(registrationId, worktreePath);
            scan?.queue();
            scan?.release();
          },
          async remove(by, commit) {
            const actor = claimAuditActor(by);
            const audit = (outcome: "succeeded" | "failed", details: { removed: boolean } | { reason: string }) =>
              admitWithRetry(store.admission, () => store.recordProjectEvent(registrationId, `worktree_cache.delete_${outcome}`, actor,
                { worktreePath, cache, ...details }), { reserved: true });
            const inspected = await cacheStep(() => cleaner.inspect(worktreePath, cache));
            await store.admission.run(async () => { guard(); await commit(); });
            const removed = inspected !== null;
            try {
              if (inspected) {
                measure = true;
                await cleaner.remove(inspected);
              }
            } catch (error) {
              // A refusal comes before anything is removed; any other failure can leave a part of the cache.
              if (error instanceof CacheRefusal) measure = false;
              const reason = error instanceof CacheRefusal ? error.reason : "cache_removal_failed";
              logs.controller("worktree_cache.delete_failed", { registrationId, worktreePath, cache, actor, error: String(error) });
              await audit("failed", { reason });
              throw conflict(reason);
            }
            await audit("succeeded", { removed });
            logs.controller("worktree_cache.deleted", { registrationId, worktreePath, cache, actor, removed });
            return decodeSystemResult("storage.cache_delete", { registrationId, worktreePath, cache, removed });
          },
        };
      } catch (error) {
        held.release();
        throw error;
      }
    },

    async prepareGodotWeb({ registrationId, config }, signal) {
      const service = preview();
      const lease = await hold(registrationId, signal);
      try {
        const { project, pinned } = await store.admission.run(() => ({
          project: projectOf(registrationId), pinned: slotOf(registrationId, now()).claim?.worktreePath,
        }), { signal });
        const paths = await worktrees(project.repositoryPath, signal);
        const selected = paths.find(path => path === project.selectedWorktreePath);
        const worktreePath = pinned ?? selected ?? paths[0];
        if (!worktreePath || !paths.includes(worktreePath)) throw conflict("worktree_unavailable");
        let update: ReturnType<GodotWebService["resolveConfiguration"]>;
        try { update = service.resolveConfiguration(project, worktreePath, config); } catch (error) {
          throw new OperationError("invalid_request", error instanceof GodotWebConfigurationError ? error.code : "invalid_godot_web_configuration");
        }
        return {
          release: () => lease.release(),
          write(by, release, commit) {
            const parent = release.resources.registration.projectId;
            if (parent !== null && store.projectDirectoryReader().project(parent)?.status !== "active") throw conflict("project_archived");
            assertSlot(registrationId, release, worktreePath);
            const current = assertRepository(registrationId, project.repositoryPath);
            if (current.selectedWorktreePath !== project.selectedWorktreePath || current.port !== project.port
              || current.launchPreset !== project.launchPreset) throw conflict("resource_changed");
            const runtime = processes.statusSummary(registrationId);
            if (runtime.ownsProcess || (runtime.phase !== "stopped" && runtime.phase !== "failed")) throw conflict("runtime_active");
            const actor = claimAuditActor(by);
            commit();
            store.setProjectGodotWeb(registrationId, update, actor);
            service.configured(registrationId, config);
            logs.controller("project.godot_web_configured", {
              registrationId, launchPreset: update.launchPreset, exporter: config?.exporter.kind ?? null, actor,
            });
            options.changed({ kinds: ["topology", "metadata"], registrationIds: [registrationId] });
            return decodeSystemResult("godot_web.configure", { registrationId, configured: config !== null });
          },
        };
      } catch (error) {
        lease.release();
        throw error;
      }
    },

    rebuildGodotWeb({ registrationId }, { by, recheck }, release, commit) {
      const service = preview();
      if (projectOf(registrationId).launchPreset !== "godot-web") throw conflict("not_godot_web");
      const worktreePath = service.previewWorktree(registrationId);
      const runtime = processes.statusSummary(registrationId);
      if (worktreePath === null || runtime.phase !== "running" || runtime.worktreePath !== worktreePath) throw conflict("preview_not_running");
      assertSlot(registrationId, release, worktreePath);
      if (!service.acceptsRebuild(registrationId)) throw tooManyPending();
      const actor = claimAuditActor(by);
      commit();
      const outcome = service.rebuild(registrationId, {
        recheck,
        dropped: () => logs.controller("godot_web.rebuild_dropped", { registrationId, worktreePath, actor }),
      });
      logs.controller("godot_web.rebuild_requested", { registrationId, worktreePath, actor, outcome });
      return decodeSystemResult("godot_web.rebuild", { registrationId, outcome });
    },

    async diagnostics(signal) {
      let collected: McpDiagnosticsResponse;
      try { collected = await mcp.diagnostics(); } catch { throw unavailable("diagnostics_unavailable"); }
      if (signal.aborted) throw unavailable("request_cancelled");
      return mcpDiagnosticsResult(collected, mcp.server(), mcp.listen);
    },
    browse: ({ path, files }, signal) => directories.list(path, files === "certificates", signal),
  };
}
