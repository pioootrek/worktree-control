import type { GitWorktreeReader } from "@/server/git-worktrees";
import { GODOT_WEB_TLS_MESSAGE, NO_SERVER_MESSAGE, type LaunchCommandResolver, type NextTlsConfiguration } from "@/server/launch-command";
import { type LogWriter } from "@/server/log-writer";
import type { ProcessManager } from "@/server/process-manager";
import type { StateStore } from "@/server/state-store";
import { createHash } from "node:crypto";
import type { RuntimeCapacity } from "../lifecycle";
import { type LifecycleAccess, type OperationActor } from "../lifecycle";

/**
 * The controller's remaining in-process runtime steps: the stop and start of
 * an active environment-profile change, which already holds the project lock
 * (`ProfileRuntime`), and the HTTPS launch setting. Every runtime and claim
 * request of a client runs as the `runtime.*` and `claim.*` operations
 * (`RuntimeEffects`, D3-5).
 */
export class RuntimeService {
  constructor(
    private readonly store: Pick<StateStore, "updateProjectLaunch" | "recordProjectEvent">,
    private readonly git: Pick<GitWorktreeReader, "list">,
    private readonly processes: Pick<ProcessManager, "snapshot" | "start" | "stop">,
    private readonly logs: Pick<LogWriter, "controller">,
    private readonly commands: LaunchCommandResolver,
    private readonly lifecycle: LifecycleAccess & Pick<RuntimeCapacity, "acquireCapacity" | "releaseCapacity" | "capacityStatus">,
  ) {}

  private recordLaunch(projectId: string, worktreePath: string, actor: string): void {
    // Launch history is optional evidence, not part of process success or ownership.
    const actorRef = actor.startsWith("agent:mcp:") ? `mcp:${createHash("sha256").update(actor).digest("hex").slice(0, 12)}` : actor;
    try {
      this.store.recordProjectEvent(projectId, "worktree.launched", actorRef, { worktreePath });
    } catch {
      // Do not expose database errors or turn a healthy runtime into a failed receipt.
      try { this.logs.controller("worktree.launch_history_unavailable", { projectId, worktreePath, actor: actorRef }); } catch { /* diagnostics cannot change runtime outcome */ }
    }
  }

  async operateLocked(
    projectId: string,
    operation: "start" | "stop",
    worktreePath: string | undefined,
    actor: OperationActor,
  ): Promise<void> {
    actor.revalidate?.();
    const project = this.lifecycle.requireProject(projectId);
    if (project.launchPreset === "none") throw new Error(NO_SERVER_MESSAGE);
    if (operation === "stop") {
      this.lifecycle.assertReservationAllows(
        projectId,
        this.processes.snapshot(projectId).worktreePath ?? project.selectedWorktreePath,
        actor,
      );
      await this.processes.stop(projectId);
      this.logs.controller("project.stopped", { projectId });
      return;
    }
    const worktrees = await this.git.list(project.repositoryPath);
    const selected = this.lifecycle.resolveWorktree(project, worktrees, worktreePath);
    const verify = () => {
      actor.revalidate?.();
      this.lifecycle.assertReservationAllows(projectId, selected.path, actor);
    };
    verify();
    this.lifecycle.acquireCapacity(project);
    try {
      verify();
      const launch = this.commands.resolve(selected.path, project.port, project.launchPreset, {
        mode: project.tlsMode,
        keyPath: project.tlsKeyPath,
        certPath: project.tlsCertPath,
        caPath: project.tlsCaPath,
      }, { projectId, godotWeb: project.godotWeb });
      if (project.executable !== launch.executable || JSON.stringify(project.args) !== JSON.stringify(launch.args)) {
        this.store.updateProjectLaunch(projectId, {
          tlsMode: launch.tls.mode,
          tlsKeyPath: launch.tls.keyPath,
          tlsCertPath: launch.tls.certPath,
          tlsCaPath: launch.tls.caPath,
          executable: launch.executable,
          args: launch.args,
        });
      }
      if (actor.revalidate) await this.processes.start(this.lifecycle.requireProject(projectId), selected.path, verify);
      else await this.processes.start(this.lifecycle.requireProject(projectId), selected.path);
      // The spawn was authorized. Finish its evidence before the transport checks response authority.
      this.recordLaunch(projectId, selected.path, actor.owner);
    } finally {
      this.lifecycle.releaseCapacity(projectId);
    }
    this.logs.controller(`project.${operation}`, { projectId, worktreePath: selected.path });
  }

  async setProjectTls(projectId: string, input: NextTlsConfiguration): Promise<void> {
    await this.lifecycle.serialized(projectId, async () => {
      const project = this.lifecycle.requireProject(projectId);
      if (project.launchPreset === "none") throw new Error(NO_SERVER_MESSAGE);
      if (project.launchPreset === "godot-web") throw new Error(GODOT_WEB_TLS_MESSAGE);
      const phase = this.processes.snapshot(projectId).phase;
      if (phase === "running" || phase === "starting" || phase === "stopping") {
        throw new Error("Zatrzymaj serwer przed zmianą ustawień HTTPS.");
      }
      const worktrees = await this.git.list(project.repositoryPath);
      const selected = this.lifecycle.resolveWorktree(project, worktrees);
      this.lifecycle.assertReservationAllows(projectId, selected.path, { owner: "local-user" });
      if (project.launchPreset === "django") throw new Error("HTTPS zarządzany przez Worktree Control jest obecnie obsługiwany tylko dla Next.js.");
      const command = this.commands.resolve(selected.path, project.port, project.launchPreset, input);
      this.store.updateProjectLaunch(projectId, {
        tlsMode: command.tls.mode,
        tlsKeyPath: command.tls.keyPath,
        tlsCertPath: command.tls.certPath,
        tlsCaPath: command.tls.caPath,
        executable: command.executable,
        args: command.args,
      });
      this.logs.controller("project.tls_changed", {
        projectId,
        mode: command.tls.mode,
        keyPath: command.tls.keyPath,
        certPath: command.tls.certPath,
        caPath: command.tls.caPath,
      });
    });
  }
}
