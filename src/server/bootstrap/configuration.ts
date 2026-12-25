import type { Project, TestPreset } from "@/shared/contracts";
import { isClaimWorktreePath } from "@/shared/contracts/claims";
import type { ConfigurationInput } from "@/shared/contracts/configuration-operations";
import { decodeConfigurationResult } from "@/shared/contracts/configuration-results";
import { ProjectLaunchCommandResolver, type LaunchCommandResolver } from "../launch-command";
import { ConfigurationRefusal, resolveTestEnvironment, testProfileFor } from "../modules/environments";
import { OperationError, type ConfigurationOperationPorts, type Lease, type ReleaseContext, type WorktreeGit } from "../modules/operations";
import type { RuntimeEffectsPorts } from "../modules/runtime";
import type { SqliteStateStore } from "../sqlite-store";
import type { ProjectLaunchUpdate } from "../state-store";
import { ProjectTestCommandResolver } from "../test-command";
import { claimAuditActor } from "./claims";

export interface ConfigurationOptions {
  changed?(registrationId: string): unknown;
  vaultEntries?(registrationId: string): readonly { name: string; revision: number }[] | null;
  testCommands?: Pick<ProjectTestCommandResolver, "discover">;
  commands?: LaunchCommandResolver;
}

interface Options extends ConfigurationOptions {
  now(): number;
  git: Pick<WorktreeGit, "listTrees">;
  processes?: RuntimeEffectsPorts["processes"];
  hold(registrationId: string, signal: AbortSignal | undefined): Promise<Lease>;
}

type Write = Parameters<ConfigurationOperationPorts["prepare"]>[0];
type Target = Pick<Project, "repositoryPath" | "selectedWorktreePath" | "port" | "launchPreset">;
const conflict = (reason: string) => new OperationError("conflict", reason);
const unavailable = (reason: string) => new OperationError("unavailable", reason, { retry: "retry" });
const internal = (reason: string) => new OperationError("internal", reason);

function domain(action: () => unknown): unknown {
  try { return action(); } catch (error) {
    if (error instanceof ConfigurationRefusal) throw new OperationError(error.code, error.reason);
    throw error;
  }
}

function requiresStop(request: Write, project: Project): boolean {
  switch (request.operation) {
    case "config.environment_structure_set": case "config.environment_values_set": case "config.tls_set": case "profile.select":
      return true;
    case "profile.structure_save": case "profile.values_set":
      return request.input.name === project.selectedEnvironmentProfile;
    default:
      return false;
  }
}

/** Resolve on a discovered tree. Only normalized paths and the command derived from them reach storage. */
function resolveLaunch(commands: LaunchCommandResolver, project: Target, path: string, input: ConfigurationInput<"config.tls_set">): ProjectLaunchUpdate {
  if (project.launchPreset === "none") throw conflict("no_managed_server");
  if (project.launchPreset !== "node" && project.launchPreset !== "auto") throw conflict("tls_unsupported");
  const { mode, keyPath, certPath, caPath } = input;
  try {
    const { preset, tls, executable, args } = commands.resolve(path, project.port, project.launchPreset, { mode, keyPath, certPath, caPath });
    if (preset !== "node") throw conflict("tls_unsupported");
    if (tls.mode !== mode) throw new Error();
    return { executable, args, tlsMode: tls.mode, tlsKeyPath: tls.keyPath, tlsCertPath: tls.certPath, tlsCaPath: tls.caPath };
  } catch (error) {
    if (error instanceof OperationError && error.reason === "tls_unsupported") throw error;
    throw new OperationError("invalid_request", "invalid_tls_configuration");
  }
}

function eligible(project: Project, path: string, preset: TestPreset, fullAuthority: boolean): boolean {
  try {
    const profile = testProfileFor(project, preset);
    if (!fullAuthority && profile.policy.mode !== "clean") return false;
    resolveTestEnvironment({ project, worktree: { path }, profile });
    return true;
  } catch { return false; }
}

export function configurationPorts(store: SqliteStateStore, options: Options): ConfigurationOperationPorts {
  const tests = options.testCommands ?? new ProjectTestCommandResolver();
  const commands = options.commands ?? new ProjectLaunchCommandResolver();
  const projectOf = (id: string) => {
    const project = store.getProject(id);
    if (!project || project.id !== id) throw new OperationError("not_found", "resource_not_found");
    return project;
  };
  const active = (release: ReleaseContext): boolean => {
    const parent = release.resources.registration.projectId;
    if (parent === null) return true;
    const project = store.projectDirectoryReader().project(parent);
    if (project?.status === "archived") return false;
    if (project?.status !== "active") throw internal("invalid_stored_project");
    return true;
  };
  const slotFor = (id: string, release: ReleaseContext) => {
    const slot = store.claimSlots().readSlot(id, release.now);
    if (!slot || slot.registrationId !== id || typeof slot.legacyOccupied !== "boolean") throw internal("invalid_stored_claim_slot");
    return slot;
  };
  const verify = (request: Write, release: ReleaseContext, prepared: Target, path: string): void => {
    if (!active(release)) throw conflict("project_archived");
    const id = request.input.registrationId;
    const slot = slotFor(id, release), expected = release.resources.slot;
    if (slot.legacyOccupied || (slot.claim && !release.ownsSession(slot.claim.holder))) {
      throw new OperationError("claim_held", "claim_held_by_another_session");
    }
    if (slot.version !== expected.version || expected.relation?.kind !== "claim"
      || (expected.relation.holder === null) !== (slot.claim === null)) throw conflict("resource_changed");
    if (slot.claim && slot.claim.worktreePath !== path) throw conflict("claim_worktree_mismatch");
    const current = projectOf(id);
    if (current.repositoryPath !== prepared.repositoryPath || current.selectedWorktreePath !== prepared.selectedWorktreePath
      || current.port !== prepared.port || current.launchPreset !== prepared.launchPreset) throw conflict("resource_changed");
    if (!requiresStop(request, current)) return;
    if (!options.processes) throw unavailable("runtime_lifecycle_unavailable");
    const snapshot = options.processes.snapshot(id), summary = options.processes.statusSummary?.(id);
    const stopped = (phase: string) => phase === "stopped" || phase === "failed";
    if (snapshot.pid !== null || !stopped(snapshot.phase) || (summary && (summary.ownsProcess !== false || !stopped(summary.phase)))) {
      throw conflict("runtime_active");
    }
  };

  const worktrees = async (repository: string, signal: AbortSignal) => {
    if (signal.aborted) throw unavailable("request_cancelled");
    let trees;
    try { trees = await options.git.listTrees(repository, { signal }); }
    catch { throw unavailable(signal.aborted ? "request_cancelled" : "worktree_discovery_failed"); }
    if (signal.aborted) throw unavailable("request_cancelled");
    if (!Array.isArray(trees)) throw internal("invalid_worktree_listing");
    return trees.filter((tree): tree is { path: string } => typeof tree === "object" && tree !== null
      && "prunable" in tree && tree.prunable === false && "path" in tree && isClaimWorktreePath(tree.path));
  };
  const discover = (path: string) => {
    try { return tests.discover(path); } catch { throw unavailable("preset_discovery_unavailable"); }
  };

  return {
    read(request) {
      const row = domain(() => store.readConfiguration(request));
      if (request.operation !== "config.read" || !options.vaultEntries) return row;
      const config = decodeConfigurationResult("config.read", row);
      try { return { ...config, vaultEntries: options.vaultEntries(request.input.registrationId) }; }
      catch { throw unavailable("vault_unavailable"); }
    },
    async prepare(request, signal) {
      const id = request.input.registrationId;
      const hold = await options.hold(id, signal);
      try {
        const prepared = await store.admission.run(() => {
          const { repositoryPath, selectedWorktreePath, port, launchPreset } = projectOf(id);
          const pinned = store.claimSlots().readSlot(id, options.now())?.claim?.worktreePath;
          return { repositoryPath, selectedWorktreePath, port, launchPreset, pinned };
        }, { signal });
        const trees = await worktrees(prepared.repositoryPath, signal ?? new AbortController().signal);
        // A claim can pin a tree without ever starting a server, including
        // on a verification-only registration. It does not change selection.
        const selected = trees.find(tree => tree.path === prepared.selectedWorktreePath);
        const path = request.operation === "preset.timeout_set" ? request.input.worktreePath
          : prepared.pinned ?? selected?.path ?? trees[0]?.path;
        if (!path || !trees.some(tree => tree.path === path)) throw conflict("worktree_unavailable");
        if (request.operation === "preset.timeout_set" && !discover(path).some(preset => preset.id === request.input.presetId)) {
          throw new OperationError("not_found", "preset_not_found");
        }
        const launch = request.operation === "config.tls_set" ? resolveLaunch(commands, prepared, path, request.input) : undefined;
        return {
          release: () => hold.release(),
          write(by, release, commit) {
            verify(request, release, prepared, path);
            const actor = claimAuditActor(by);
            const value = domain(() => store.writeConfiguration(request, actor, () => {
              // No await or open transaction between this callback, the runner's
              // fresh decision, its started record and the store's first write.
              verify(request, release, prepared, path);
              commit();
            }, launch));
            try { Promise.resolve(options.changed?.(id)).catch(() => undefined); } catch { /* best effort */ }
            return value;
          },
        };
      } catch (error) {
        hold.release();
        throw error;
      }
    },
    repositoryPath: id => projectOf(id).repositoryPath,
    async discover(repository, signal, worktreePath) {
      const trees = await worktrees(repository, signal);
      const paths = worktreePath === undefined ? trees.slice(0, 64) : trees.filter(tree => tree.path === worktreePath);
      if (worktreePath !== undefined && !paths.length) throw conflict("worktree_unavailable");
      let remaining = 256;
      const results = [];
      for (const { path } of paths) {
        if (remaining === 0) break;
        if (signal.aborted) throw unavailable("request_cancelled");
        // A broken manifest in one checkout must not hide other checkouts.
        // An omitted tree is undiscovered, distinct from a successful empty list.
        let found: TestPreset[];
        try { found = tests.discover(path); }
        catch { continue; }
        const presets = found.slice(0, remaining)
          .map(({ id, name, adapter, timeoutMs }) => ({ id, name, adapter, timeoutMs }));
        remaining -= presets.length;
        results.push({ worktreePath: path, presets });
      }
      if (paths.length && !results.length) throw unavailable("preset_discovery_unavailable");
      return results;
    },
    presets({ registrationId, repositoryPath, worktrees }, release, canRun) {
      const project = projectOf(registrationId);
      if (project.repositoryPath !== repositoryPath) throw conflict("resource_changed");
      const slot = canRun && active(release) ? slotFor(registrationId, release) : null;
      return { registrationId, worktrees: worktrees.map(({ worktreePath, presets }) => {
        const allowed = !!slot && !slot.legacyOccupied && (!slot.claim
          || (slot.claim.worktreePath === worktreePath && release.ownsSession(slot.claim.holder)));
        return { worktreePath, presets: presets.map(preset => ({
          id: preset.id, timeoutMs: project.testPresetTimeouts[preset.id] ?? preset.timeoutMs,
          enqueueable: allowed && eligible(project, worktreePath, preset, release.fullAuthority),
        })) };
      }) };
    },
  };
}
