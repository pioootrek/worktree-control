import { lstat, mkdir, readFile, realpath, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { GitWorktreeReader } from "@/server/git-worktrees";
import type { ProjectLifecycle } from "@/server/modules/lifecycle";
import { testProfileFor } from "@/server/modules/environments";
import type { ResolvedTestEnvironment } from "@/server/modules/environments";
import { fingerprint, type RemoteVerificationWorkspace, type RemoteVerificationWorkspacePreparer, type RemoteWorkerExecution, type WorkerRecoveryService, type WorkerReceipt, remoteDependencySetupSchema, remotePreparationTimeoutSchema, type RemoteDependencySetupPolicy } from "@/server/modules/remote-verification";
import type { StateStore } from "@/server/state-store";
import { admissionOf } from "@/server/database-admission";
import type { ProjectTestCommandResolver, TestCommand } from "@/server/test-command";
import type { Project } from "@/shared/contracts";
import type { RemoteAssignment, RemoteWorkerReport } from "@/shared/contracts/remote-verification";
import { PreparationError, PreparationSession, type VerificationPreparationContext, projectTestPreset, type EnqueueTestInput } from "@/server/modules/verification";

import { isRemoteFailureCode, type RemoteFailureCode } from "@/shared/contracts/remote-setup-failures";
import { workerPathProblems, type WorkerSetupProblem } from "./remote-worker-check";
import { dependencyIdentity, preparePnpmDependencies } from "./remote-worker-dependencies";
import { within } from "./remote-worker-recovery";
import { RemoteVerificationWorkspaceError } from "./remote-verification-workspace";

type Manifest = Partial<Record<"dependencies" | "devDependencies" | "optionalDependencies" | "peerDependencies", Record<string, unknown>>>;

export interface RemoteWorkerProjectMapping {
  projectId: string;
  localProjectId: string;
  sourceCachePath: string;
  sourceRemote: string;
  presetIds: string[];
  dependencySetup?: RemoteDependencySetupPolicy;
  preparationTimeoutMs?: number;
}

/** For this machine's log only: which path is wrong, or the system's code of an error without a code of ours. */
export interface WorkerSetupFailure { attemptId: string; code: string; cause: string | null; exitCode: number | null; problems: WorkerSetupProblem[] }

const WORKSPACE_CODES: Readonly<Record<string, RemoteFailureCode>> = {
  source_unavailable: "source_unavailable", commit_unavailable: "commit_unavailable", operation_unavailable: "source_command_failed",
};
/** Runs one step that has a single meaning when it fails. */
function step<T>(code: RemoteFailureCode, operation: () => T): T {
  try { return operation(); }
  catch (error) { throw new PreparationError(code, false, null, { cause: error }); }
}
/** The system's code or a fixed name. Any other text can hold a path. */
function causeOf(error: unknown): string | null {
  const known = error instanceof PreparationError ? error.cause : error;
  if (!(known instanceof Error)) return null;
  const code = (known as NodeJS.ErrnoException).code;
  return typeof code === "string" ? code : /^[a-z][a-z0-9_]{0,127}$/.test(known.message) ? known.message : known.name;
}

/** Privileged local adapter. No filesystem location or command comes from a delivery. */
export class SystemRemoteWorkerExecution implements RemoteWorkerExecution {
  constructor(
    private readonly workerId: string,
    private readonly mappings: RemoteWorkerProjectMapping[],
    private readonly store: Pick<StateStore, "listProjects">,
    private readonly lifecycle: ProjectLifecycle,
    private readonly git: GitWorktreeReader,
    private readonly commands: ProjectTestCommandResolver,
    private readonly preparer: RemoteVerificationWorkspacePreparer,
    private readonly workspaceRoot: string,
    private readonly recovery: WorkerRecoveryService,
    private readonly databasePath: string,
    private readonly failed: (failure: WorkerSetupFailure) => void = () => undefined,
  ) {}
  /**
   * Gives a failure its fixed code. A refused path or project is named by the check that the worker also runs at its
   * start; the paths go to the local log alone. Without a better code the error stays as it is: the queue then
   * reports `preparation_failed`, and this log has its cause.
   */
  private explained(error: unknown, context: VerificationPreparationContext | null, mapping: RemoteWorkerProjectMapping, attemptId: string): unknown {
    // The queue names the end of a stopped preparation itself.
    if (context?.signal.aborted) return error;
    let code: string | null = null, problems: WorkerSetupProblem[] = [];
    if (error instanceof PreparationError) code = error.code;
    else if (error instanceof RemoteVerificationWorkspaceError) code = WORKSPACE_CODES[error.code] ?? "workspace_invalid";
    else {
      try { problems = workerPathProblems({ workspaceRoot: this.workspaceRoot, mappings: [mapping], projects: this.store.listProjects(), databasePath: this.databasePath }); }
      catch { /* The first error stays the reason. */ }
      const system = (error as NodeJS.ErrnoException | null)?.code;
      if (problems.length) code = problems[0]!.code;
      else if (system === "ENOSPC" || system === "EDQUOT") code = "worker_disk_full" satisfies RemoteFailureCode;
      else if (error instanceof Error && isRemoteFailureCode(error.message)) code = error.message;
      else if (error instanceof Error && error.message.startsWith("recovery_")) code = "worker_recovery_blocked" satisfies RemoteFailureCode;
    }
    try { this.failed({ attemptId, code: code ?? "preparation_failed", cause: causeOf(error), exitCode: error instanceof PreparationError ? error.exitCode : null, problems }); }
    catch { /* Diagnostics never change the result. */ }
    return code === null || error instanceof PreparationError ? error : new PreparationError(code, false, null, { cause: error });
  }
  async resolve(assignment: RemoteAssignment, receipt: WorkerReceipt, running: (evidence: Partial<RemoteWorkerReport>) => void): Promise<EnqueueTestInput> {
    const mapping = this.mapping(assignment);
    step("worker_project_unknown", () => this.lifecycle.requireProject(mapping.localProjectId));
    if (mapping.dependencySetup && !remoteDependencySetupSchema.safeParse(mapping.dependencySetup).success) throw new PreparationError("dependency_policy_invalid");
    const preparationTimeoutMs = remotePreparationTimeoutSchema.parse(mapping.preparationTimeoutMs ?? 10 * 60_000);
    const path = join(this.workspaceRoot, assignment.attemptId);
    const worktree = { path, head: assignment.commitSha, shortHead: assignment.commitSha.slice(0, 8), branch: null, detached: true, dirty: false, locked: false, prunable: false };
    // A user-local Node installation supplies the worker's trusted runtime and npm.
    // Do not inherit the controller's arbitrary PATH entries into verification.
    const environment: ResolvedTestEnvironment = {
      environment: { PATH: `${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`, LANG: "C.UTF-8", CI: "1", HOME: join(this.workspaceRoot, `.home-${assignment.attemptId}`), TMPDIR: join(this.workspaceRoot, `.tmp-${assignment.attemptId}`) },
      mode: "clean" as const, profile: "remote-secret-free-v2", inheritedServerProfile: null, variableNames: ["PATH", "LANG", "CI", "HOME", "TMPDIR"],
    };
    const home = environment.environment.HOME;
    const temporary = environment.environment.TMPDIR;
    Object.assign(environment.environment, {
      XDG_CACHE_HOME: join(home, "cache"), XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"), XDG_STATE_HOME: join(home, "state"),
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
      COREPACK_ENABLE_NETWORK: "0", COREPACK_ENABLE_PROJECT_SPEC: "0",
      npm_config_userconfig: join(home, "user.npmrc"), npm_config_globalconfig: join(home, "global.npmrc"),
      pnpm_config_pm_on_fail: "error", pnpm_config_engine_strict: "true",
      PNPM_HOME: join(home, "pnpm"), npm_config_cache: join(home, "npm-cache"), TMP: temporary, TEMP: temporary,
    });
    let context: VerificationPreparationContext | null = null;
    let localSession: PreparationSession | null = null;
    let dependencyFingerprint: string | null = null;
    let definitionCommand: TestCommand | null = null;
    let releaseCache: (() => void) | null = null;
    let unsafeCleanup = false;
    let ownsHome = false, ownsTemporary = false;
    let workspace: RemoteVerificationWorkspace | null = null;
    let releaseWorkspace: (() => void) | null = null;
    let command: TestCommand | null = null;
    let presetFingerprint: string | null = null;
    // Capture safety evidence while still in the SQL-free phase. idle() can
    // replace its error if re-admission fails; that must never clear ownership.
    const idleOwned = <T>(operation: () => Promise<T>): Promise<T> => this.idle(async () => {
      try { return await operation(); }
      catch (error) {
        if (error instanceof PreparationError && error.cleanupUnconfirmed) unsafeCleanup = true;
        throw error;
      }
    });
    const observeSource = () => idleOwned(() => this.observe(path, context!, environment.environment));
    const preset = { id: assignment.presetId, name: assignment.presetId.split(":").slice(1).join(":"), adapter: assignment.presetId.split(":")[0] as "node", timeoutMs: 15 * 60_000 };
    return {
      projectId: mapping.localProjectId, worktree,
      command: { preset, executable: "", args: [], cwd: path }, environment, actor: `remote-worker:${this.workerId}`,
      preparation: {
        timeoutMs: preparationTimeoutMs,
        prepare: async supplied => {
          context = supplied ?? (localSession = new PreparationSession(preparationTimeoutMs));
          try { return await this.serializedPreparation(context, mapping.localProjectId, async () => {
            context!.throwIfAborted();
            this.mapping(assignment);
            const project = this.project(mapping, path);
            const cache = await realpath(mapping.sourceCachePath);
            // A linked human worktree has a .git file. Only an independent worker-owned clone is allowed.
            if (!(await lstat(join(cache, ".git"))).isDirectory()) throw new Error("independent_source_cache_required" satisfies RemoteFailureCode);
            for (const candidate of this.store.listProjects()) {
              // Preserve lexical containment even if an unrelated registration has
              // disappeared. Existing paths must also pass canonical/symlink checks.
              this.assertIndependentCache(resolve(candidate.repositoryPath), resolve(mapping.sourceCachePath));
              this.assertIndependentCache(resolve(candidate.repositoryPath), cache);
              let repository: string;
              try { repository = await realpath(candidate.repositoryPath); }
              catch (error) {
                if (candidate.id !== project.id && (error as NodeJS.ErrnoException).code === "ENOENT") continue;
                throw error;
              }
              this.assertIndependentCache(repository, cache);
            }
            await mkdir(this.workspaceRoot, { recursive: true, mode: 0o700 });
            if (!(await lstat(this.workspaceRoot)).isDirectory() || (await lstat(this.workspaceRoot)).isSymbolicLink()) throw new PreparationError("workspace_root_invalid");
            // Commit boot/installation/path provenance, and that a process may have
            // started, before any Git/setup command or execution can spawn, including
            // the launcher-death crash window. Until here a crash left nothing running.
            this.recovery.recordStart(receipt, this.workspaceRoot, cache);
            await mkdir(home, { mode: 0o700 });
            ownsHome = true;
            await mkdir(temporary, { mode: 0o700 });
            ownsTemporary = true;
            context!.throwIfAborted();
            releaseWorkspace = this.lifecycle.acquireMaintenance(project.id, path);
            if (!releaseWorkspace) throw new PreparationError("source_cache_busy");
            releaseCache = this.lifecycle.acquireMaintenance(project.id, cache);
            if (!releaseCache) throw new PreparationError("source_cache_busy");
            try {
              // Fetch/checkout is long and SQL-free: wait for it without holding database admission.
              workspace = await idleOwned(async () => {
                const prepared = await this.preparer.prepare({ requestId: assignment.attemptId, projectId: assignment.projectId, repositoryPath: cache, sourceRemote: mapping.sourceRemote, commitSha: assignment.commitSha, preparation: context!, environment: environment.environment });
                // idle() may fail while re-admitting us after checkout succeeded.
                // Retain cleanup ownership before that boundary can lose the result.
                workspace = prepared;
                return prepared;
              });
              this.mapping(assignment);
            } catch (error) {
              unsafeCleanup ||= error instanceof PreparationError && error.cleanupUnconfirmed;
              throw error;
            } finally { if (!unsafeCleanup) { releaseCache?.(); releaseCache = null; } }
            if (workspace.path !== path || workspace.executedCommitSha !== assignment.commitSha) throw new PreparationError("source_mismatch");
            const manifest = await this.manifest(path);
            command = step("preset_unavailable", () => this.commands.resolve(path, assignment.presetId));
            const profile = testProfileFor(project, command.preset);
            if (profile.policy.mode !== "clean" || Object.keys(profile.environment).length || profile.requiredVariables.length) throw new PreparationError("secret_free_profile_required");
            if (profile.nodeEnv) environment.environment.NODE_ENV = profile.nodeEnv;
            environment.variableNames = Object.keys(environment.environment).sort();
            if (!mapping.dependencySetup && [manifest.dependencies, manifest.devDependencies, manifest.optionalDependencies, manifest.peerDependencies].some(deps => Object.keys(deps ?? {}).length)) throw new PreparationError("dependency_setup_disabled");
            command = { ...command, preset: projectTestPreset(project, command.preset) };
            if (command.preset.adapter !== "node" || /(?:^|:)(?:ui|e2e|integration|watch|dev)(?::|$)/.test(command.preset.name)) throw new PreparationError("remote_preset_not_supported");
            definitionCommand = command;
            if (mapping.dependencySetup) {
              try {
                // Dependency installation never holds admission; the mapping is rechecked once it finishes.
                const prepared = await idleOwned(() => preparePnpmDependencies({ path, policy: mapping.dependencySetup!, context: context!, environment: environment.environment, toolDirectory: join(home, "bin") }));
                this.mapping(assignment);
                dependencyFingerprint = prepared.fingerprint;
                command = { ...command, executable: prepared.executable, args: [...prepared.args, command.preset.name] };
              } catch (error) { unsafeCleanup ||= error instanceof PreparationError && error.cleanupUnconfirmed; throw error; }
            }
            presetFingerprint = await this.definitionFingerprint(path, definitionCommand);
            environment.variableNames = Object.keys(environment.environment).sort();
            const sourceObservation = await observeSource();
            if (!sourceObservation.complete || sourceObservation.head !== assignment.commitSha || sourceObservation.dirty) throw new PreparationError("source_mismatch");
            context!.throwIfAborted();
            return { worktree, command, environment, sourceObservation };
          }); } catch (error) { throw this.explained(error, context, mapping, assignment.attemptId); }
        },
        observe: async (_run, stage) => this.serializedPreparation(context!, mapping.localProjectId, async () => {
          if (stage === "preflight") {
            this.mapping(assignment);
            const project = this.project(mapping, path);
            const resolved = step("preset_unavailable", () => this.commands.resolve(path, assignment.presetId));
            if (!command || !definitionCommand || presetFingerprint !== await this.definitionFingerprint(path, { ...resolved, preset: projectTestPreset(project, resolved.preset) })) throw new PreparationError("preset_changed");
            const profile = testProfileFor(project, command.preset);
            if (profile.policy.mode !== "clean" || Object.keys(profile.environment).length || profile.requiredVariables.length || (profile.nodeEnv ?? undefined) !== environment.environment.NODE_ENV) throw new PreparationError("secret_free_profile_required");
          }
          return observeSource();
        }).catch(error => { throw this.explained(error, context, mapping, assignment.attemptId); }),
        starting: () => {
          this.mapping(assignment);
          this.project(mapping, path);
          context?.throwIfAborted();
          if (!presetFingerprint || !workspace || receipt.cancellationRequested) throw new Error("execution_not_authorized");
        },
        started: () => {
          if (!presetFingerprint || !workspace) throw new Error("execution_evidence_unavailable");
          running({ executedCommitSha: workspace.executedCommitSha, presetFingerprint, environmentFingerprint: fingerprint({ policy: "remote-secret-free-v2", dependencySetup: dependencyFingerprint ?? "disabled", preparationTimeoutMs, controllerNode: process.version, platform: process.platform, arch: process.arch, environment: { ...Object.fromEntries(Object.entries(environment.environment).map(([key, value]) => [key, value.replaceAll(home, "fresh-home").replaceAll(temporary, "fresh-tmp")])) } }) });
        },
        dispose: async () => {
          localSession?.close();
          if (unsafeCleanup) throw new PreparationError("preparation_cleanup_unconfirmed", true);
          try {
            if (workspace) await this.preparer.cleanup(workspace);
            if (ownsHome) await rm(home, { recursive: true, force: true });
            if (ownsTemporary) await rm(temporary, { recursive: true, force: true });
          } catch { throw new PreparationError("workspace_cleanup_failed", true); }
          releaseWorkspace?.(); releaseWorkspace = null;
          releaseCache?.(); releaseCache = null;
        },
      },
    };
  }
  private idle<T>(operation: () => Promise<T>): Promise<T> { return admissionOf(this.store).idle(operation); }

  private async serializedPreparation<T>(context: VerificationPreparationContext, projectId: string, operation: () => Promise<T>): Promise<T> {
    let started = false;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { entered = resolve; });
    const pending = this.lifecycle.serialized(projectId, async () => {
      context.throwIfAborted();
      started = true; entered();
      return operation();
    });
    void pending.then(entered, entered);
    try { await context.wait(gate); }
    catch (error) { if (!started) throw error; }
    return pending;
  }
  private observe(path: string, context: VerificationPreparationContext, environment: Record<string, string>) {
    return this.git.observe(path, { signal: context.signal, execute: (args, signal) => context.command({ executable: "git", args, cwd: path,
      environment, signal, timeoutMs: 10_000, errorCode: "source_observation_failed" }) });
  }
  private assertIndependentCache(repository: string, cache: string): void {
    if (within(repository, cache)) throw new Error("independent_source_cache_required" satisfies RemoteFailureCode);
  }
  /** The registered project, unless somebody else holds it. */
  private project(mapping: RemoteWorkerProjectMapping, path: string): Project {
    const project = step("worker_project_unknown", () => this.lifecycle.requireProject(mapping.localProjectId));
    step("project_reserved", () => this.lifecycle.assertReservationAllows(project.id, path, { owner: `remote-worker:${this.workerId}` }));
    return project;
  }
  private async manifest(path: string): Promise<Manifest> {
    try {
      const value: unknown = JSON.parse(await readFile(join(path, "package.json"), "utf8"));
      if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("not_an_object");
      return value;
    } catch (error) { throw new PreparationError("project_manifest_invalid", false, null, { cause: error }); }
  }
  /** The configuration file of this machine alone decides what a delivery may run here. */
  private mapping(assignment: RemoteAssignment): RemoteWorkerProjectMapping {
    const mapping = this.mappings.find(x => x.projectId === assignment.projectId);
    if (assignment.workerId !== this.workerId || !mapping || !mapping.presetIds.includes(assignment.presetId)) throw new PreparationError("local_mapping_forbidden");
    return mapping;
  }
  private async definitionFingerprint(path: string, command: TestCommand): Promise<string> {
    return fingerprint({ executable: command.executable, args: command.args, preset: command.preset, metadata: await dependencyIdentity(path) });
  }
}
