import type { CapacityView } from "@/features/runtime/capacity-dialog";
import type { McpDiagnosticsDto } from "@/shared/contracts/system-results";

export const EMPTY_CAPACITY: CapacityView = { enabled: false, limit: 2, used: 0, holders: [] };

/** Shown when the MCP listener's state could not be read. */
export const UNKNOWN_MCP_STATUS: McpDiagnosticsDto["server"] = {
  phase: "unknown",
  endpoint: null,
  transport: "streamable-http",
  network: "loopback",
  authentication: "bearer",
  activeSessions: 0,
};
