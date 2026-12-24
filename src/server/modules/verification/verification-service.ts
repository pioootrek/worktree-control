import { admissionOf } from "@/server/database-admission";
import type { GitWorktreeReader } from "@/server/git-worktrees";
import { type LogWriter } from "@/server/log-writer";
import { projectTestPreset, testPresetTimeoutSchema } from "./preset-timeout";
import { redactProject, resolveTestEnvironment, testProfileFor } from "../environments";
import type { StateStore, VerificationRequester } from "@/server/state-store";
import { presetArgumentsOf, type ProjectTestCommandResolver } from "@/server/test-command";
import type { VerificationJobs } from "./verification-jobs";
import type { Project, TestQueueStatus, TestRun, WorktreeTestPresets } from "@/shared/contracts";
import { type LifecycleAccess, type OperationActor } from "../lifecycle";

export class VerificationService {
  constructor(
    private readonly store: Pick<StateStore, "getTestQueueSettings" | "countTestRuns" | "getTestRun" | "setProjectTestPresetTimeout">,
    private readonly git: Pick<GitWorktreeReader, "list"> & Partial<Pick<GitWorktreeReader, "observe">>,
    private readonly logs: Pick<LogWriter, "controller">,
    private readonly testCommands: Pick<ProjectTestCommandResolver, "resolve" | "discover">,
    private readonly lifecycle: LifecycleAccess,
    private readonly tests?: VerificationJobs,
  ) {
    if (this.git.observe && this.tests?.configureSourceObserver) {
      this.tests.configureSourceObserver(async (run, stage) => this.lifecycle.serialized(run.projectId, async () => {
        const current = () => {
          if (stage !== "preflight" || !this.tests?.revalidateRequester) return;
          if (!("id" in run) || typeof run.id !== "string") throw new Error("Test source identity is unavailable.");
          this.tests.revalidateRequester(run.id);
        };
        current();
        const project = this.lifecycle.requireProject(run.projectId);
        const worktrees = await admissionOf(this.store).idle(() => this.git.list(project.repositoryPath));
        current();
        const worktree = this.lifecycle.resolveWorktree(project, worktrees, run.worktreePath);
        // Re-validates the stored caller arguments against the current allowlist.
        const command = this.testCommands.resolve(worktree.path, run.presetId, presetArgumentsOf(run));
        if (command.cwd !== run.cwd || command.executable !== run.executable || JSON.stringify(command.args) !== JSON.stringify(run.args)) {
          throw new Error("Definicja polecenia testowego zmieniła się po dodaniu do kolejki.");
        }
        const observed = await admissionOf(this.store).idle(() => this.git.observe!(worktree.path));
        current();
        return observed;
      }));
    }
  }

  testQueueStatus(): TestQueueStatus {
    if (this.tests) return this.tests.status();
    return {
      ...this.store.getTestQueueSettings(),
      running: this.store.countTestRuns(["running"]),
      queued: this.store.countTestRuns(["queued"]),
    };
  }

  setTestQueueLimit(limit: number, shortRunSlot?: boolean): TestQueueStatus {
    const status = this.requireTests().setLimit(limit, shortRunSlot);
    this.logs.controller("test_queue.updated", { limit, shortRunSlot: status.shortRunSlot === true });
    return status;
  }

  async enqueueTest(
    projectId: string,
    worktreePath: string,
    presetId: string,
    actor: OperationActor = { owner: "local-user" },
    idempotencyKey?: string,
    requester?: VerificationRequester,
    validateEnvironment?: (project: Project, preset: import("@/shared/contracts").TestPreset) => void,
    presetArgs: readonly string[] = [],
  ): Promise<TestRun> {
    actor.revalidate?.();
    return this.lifecycle.serialized(projectId, async () => {
      actor.revalidate?.();
      const project = this.lifecycle.requireProject(projectId);
      const worktrees = await admissionOf(this.store).idle(() => this.git.list(project.repositoryPath));
      actor.revalidate?.();
      const worktree = this.lifecycle.resolveWorktree(project, worktrees, worktreePath);
      this.lifecycle.assertReservationAllows(projectId, worktree.path, actor);
      if (idempotencyKey && this.tests?.replay) {
        const repeated = this.tests.replay(actor.owner, idempotencyKey, projectId, worktree.path, presetId, presetArgs);
        if (repeated) return repeated;
      }
      if (requester && !this.testCommands.discover(worktree.path).some(preset => preset.id === presetId)) {
        throw new Error("Test preset is not discovered.");
      }
      const resolved = this.testCommands.resolve(worktree.path, presetId, presetArgs);
      const command = { ...resolved, preset: projectTestPreset(project, resolved.preset) };
      validateEnvironment?.(project, command.preset);
      const environment = resolveTestEnvironment({
        project,
        worktree,
        profile: testProfileFor(project, command.preset),
      });
      const sourceObservation = this.git.observe ? await admissionOf(this.store).idle(() => this.git.observe!(worktree.path)) : undefined;
      actor.revalidate?.();
      this.lifecycle.assertReservationAllows(projectId, worktree.path, actor);
      const run = this.requireTests().enqueue({
        requester,
        projectId,
        worktree,
        command,
        environment,
        actor: actor.owner,
        idempotencyKey,
        sourceObservation,
      });
      this.logs.controller("test_run.queued", {
        runId: run.id,
        projectId,
        worktreePath: worktree.path,
        presetId,
        actor: actor.owner,
        environmentMode: environment.mode,
        environmentProfile: environment.profile,
        inheritedServerProfile: environment.inheritedServerProfile,
        variableNames: environment.variableNames,
      });
      return run;
    });
  }

  async setTestPresetTimeout(projectId: string, presetId: string, timeoutMs: number | null, actor: OperationActor = { owner: "local-user" }) {
    const input = testPresetTimeoutSchema.parse({ presetId, timeoutMs });
    return this.lifecycle.serialized(projectId, async () => {
      const project = this.lifecycle.requireProject(projectId);
      this.lifecycle.assertReservationAllows(projectId, project.selectedWorktreePath, actor);
      this.store.setProjectTestPresetTimeout(projectId, input.presetId, input.timeoutMs, actor.owner);
      this.logs.controller("project.test_preset_timeout_set", { projectId, ...input, actor: actor.owner });
      return redactProject(this.lifecycle.requireProject(projectId));
    });
  }

  async cancelTest(runId: string, actor: OperationActor = { owner: "local-user" }): Promise<TestRun> {
    const run = this.store.getTestRun(runId);
    if (!run) throw new Error("Nie znaleziono uruchomienia testu.");
    this.lifecycle.requireProject(run.projectId);
    const cancelled = await this.requireTests().cancel(runId, actor.owner, actor.revalidate);
    this.logs.controller("test_run.cancelled", { runId, projectId: run.projectId, actor: actor.owner });
    return cancelled;
  }

  testRun(runId: string): TestRun {
    const run = this.store.getTestRun(runId);
    if (!run) throw new Error("Nie znaleziono uruchomienia testu.");
    return run;
  }

  private requireTests(): NonNullable<VerificationService["tests"]> {
    if (!this.tests) throw new Error("Kolejka testów nie jest dostępna w tym trybie kontrolera.");
    return this.tests;
  }

  discoverPresets(project: Project, worktreePath: string): WorktreeTestPresets {
    try {
      const presets = this.testCommands.discover(worktreePath)
        .map((preset) => ({ ...projectTestPreset(project, preset), profile: testProfileFor(project, preset).name }));
      return { worktreePath, presets, error: null };
    } catch (error) {
      return { worktreePath, presets: [], error: error instanceof Error ? error.message : String(error) };
    }
  }
}
