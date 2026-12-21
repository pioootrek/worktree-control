import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { legacyKnowledgeSchemas } from "@/shared/contracts/knowledge";
import type { ControlService } from "@/server/control-service";
import type { AuthenticatedPrincipal } from "@/server/modules/identity";
import { knowledgeFailure } from "@/server/modules/knowledge";

const operationDescriptions: Record<string, string> = {
  link_runtime: "Link, re-point or unlink (runtimeProjectId null) the runtime project of a Knowledge project. Only the owner or the installation may call it; agents, workers and ordinary accounts are refused even with knowledge:write. Required: projectId, expectedRevision, runtimeProjectId, idempotencyKey. No runtime claim or server operation.",
};

/**
 * Scoped sessions expose knowledge only; legacy runtime sessions never enter here.
 * Only the three project lifecycle writes the legacy listener still serves
 * are registered: the content operations, thread creation (D3-2b) and the
 * attachment family (D3-2c) are `knowledge_<name>` on `/mcp/operations`, and
 * the former project reads are replaced there by `project_list` and
 * `project_status` (dispositions rows 7.13 and 7.14); all are unknown tools
 * here.
 */
export function registerKnowledgeTools(server: McpServer, service: ControlService, actor: AuthenticatedPrincipal): void {
  for (const [operation, schema] of Object.entries(legacyKnowledgeSchemas)) {
    server.registerTool(`knowledge_${operation}`, {
      description: operationDescriptions[operation] ?? `${operation.replaceAll("_", " ")} in project knowledge. Writes require a stable idempotencyKey; reuse it for an identical retry. Read pages expose nextOffset. No runtime claim or server operation.`,
      inputSchema: schema,
      annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false, openWorldHint: false },
    }, async (input: unknown) => {
      try {
        const result = service.executeKnowledge({ operation, input }, actor);
        return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
      } catch (error) {
        return { isError: true, content: [{ type: "text" as const, text: JSON.stringify(knowledgeFailure(error).body) }] };
      }
    });
  }
}
