import type { DashboardChangeKind, McpStatus } from "@/shared/contracts";
import type { McpDiagnosticsResponse } from "@/shared/contracts/mcp-diagnostics";
import type { DirectoryBrowser } from "../directory-browser";
import type { LogWriter } from "../log-writer";
import type { GodotWebService } from "../modules/godot-web";
import type { ProjectLifecycle } from "../modules/lifecycle";
import { OperationError, type SystemOperationPorts, type WorktreeGit } from "../modules/operations";
import type { ProcessManager } from "../process-manager";
import type { SqliteStateStore } from "../sqlite-store";
import type { WorktreeCacheCleaner, WorktreeStorageManager } from "../worktree-storage";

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
  /** The controller's change events (`EventStream.publish`). */
  changed(change: { kinds: DashboardChangeKind[]; projectIds?: string[] }): void;
  cacheCleaner?: WorktreeCacheCleaner;
  now?(): number;
}

/** D3-8a: the ports of the system operations over the controller's one store, lifecycle and services. */
export function systemPorts(store: SqliteStateStore, options: SystemOptions): SystemOperationPorts {
  void store; void options;
  throw new OperationError("unavailable", "system_operations_unavailable");
}
