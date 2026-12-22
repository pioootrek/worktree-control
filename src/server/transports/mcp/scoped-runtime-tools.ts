import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ScopedConfigurationReceipt } from "@/shared/contracts/scoped-configuration";
import { runStatusWaitSchema } from "@/shared/contracts/scoped-verification";
import type { ControlService } from "../../control-service";
import type { AuthenticatedPrincipal } from "../../modules/identity";
import { RuntimeAccessDenied, ScopedRuntimeError } from "../../modules/runtime";

export interface ScopedSessionPort {
  owner(): string;
  closing(): boolean;
  claimToken(projectId: string, reservationId: string): string;
  runOperation<T extends ScopedConfigurationReceipt>(idempotencyKey: string, fingerprint: string, execute: () => Promise<T>, beforeReplay: () => void): Promise<T>;
}

export function jsonContent(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

/** Only fixed scoped codes cross this boundary; unexpected failures never expose internal messages. */
export async function safe<T>(operation: () => T | Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof RuntimeAccessDenied || error instanceof ScopedRuntimeError) throw new Error(`${error.code}: ${error.message}`);
    throw new Error("runtime_operation_failed: The scoped runtime operation failed.");
  }
}

/**
 * Only the agent's test-run wait stays here. Project waits, claims and
 * managed-server changes live on the operations listener.
 */
export function registerScopedRuntimeTools(server: McpServer, service: Pick<ControlService, "waitForScopedTestChange">, actor: AuthenticatedPrincipal, session: ScopedSessionPort): void {
  const scoped = () => ({ owner: session.owner() });
  server.registerTool("wait_for_status_change", {
    description: "Wait up to 20 seconds for one own test run cursor. Current authority is rechecked before delivery. A project change is project.wait.",
    inputSchema: runStatusWaitSchema,
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, async ({ runId, cursor, timeoutMs }, extra) => jsonContent(await safe(() =>
    service.waitForScopedTestChange(actor, scoped(), { runId, cursor, timeoutMs }, extra.signal, () => session.closing()))));
}
