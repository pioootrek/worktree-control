import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ControlService } from "../../control-service";
import type { AuthenticatedPrincipal } from "../../modules/identity";
import { RuntimeAccessDenied, ScopedRuntimeError } from "../../modules/runtime";

function jsonContent(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

/** Only fixed scoped codes cross this boundary; unexpected failures never expose internal messages. */
async function safe<T>(operation: () => T | Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof RuntimeAccessDenied || error instanceof ScopedRuntimeError) throw new Error(`${error.code}: ${error.message}`);
    throw new Error("runtime_operation_failed: The scoped runtime operation failed.");
  }
}

type Api = Pick<ControlService, "scopedDiagnosticActions" | "scopedRuntimeLogs" | "scopedProjectStorage" | "scopedServerCapacity">;

export function registerScopedDiagnosticsTools(server: McpServer, service: Api, actor: AuthenticatedPrincipal) {
  const actions = service.scopedDiagnosticActions(actor);
  const annotations = { readOnlyHint: true, idempotentHint: true };
  const limit = z.number().int().min(1).max(100).optional();
  const projectId = z.string().uuid();
  if (actions.includes("logs:read")) {
    server.registerTool("get_runtime_logs", { description: "Bounded retained runtime log tail for an authorized project (explicit logs:read). Application logs may contain secrets.",
      inputSchema: { projectId, limit }, annotations }, async input => jsonContent(await safe(() => service.scopedRuntimeLogs(actor, input))));
  }
  if (actions.includes("storage:read")) server.registerTool("get_project_storage", { description: "Read cached size and bounded history for one project/worktree (storage:read). No scan, contents or cleanup.",
    inputSchema: { projectId, worktreePath: z.string().min(1).max(4096).optional() }, annotations },
  async input => jsonContent(await safe(() => service.scopedProjectStorage(actor, input))));
  if (actions.includes("capacity:read")) {
    server.registerTool("get_server_capacity", { description: "Aggregate server availability/counts (capacity:read). No holder identities.", annotations },
      async () => jsonContent(await safe(() => service.scopedServerCapacity(actor))));
    server.registerResource("server-capacity", "worktree-switcher://capacity", { description: "Authorized aggregate capacity counts", mimeType: "application/json" },
      async url => ({ contents: [{ uri: url.href, mimeType: "application/json", text: JSON.stringify(await safe(() => service.scopedServerCapacity(actor))) }] }));
  }
}
