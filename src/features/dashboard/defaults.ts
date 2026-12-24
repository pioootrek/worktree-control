import type { McpDiagnosticsDto } from "@/shared/contracts/system-results";

/** Shown when the MCP listener's state could not be read. */
export const UNKNOWN_MCP_STATUS: McpDiagnosticsDto["server"] = {
  phase: "unknown",
  endpoint: null,
  transport: "streamable-http",
  network: "loopback",
  authentication: "bearer",
  activeSessions: 0,
};
