import type { McpDiagnosticsDto } from "@/shared/contracts/system-results";

export type McpSnapshotView = NonNullable<McpDiagnosticsDto["mcp"]>;

export interface McpDiagnosticsRead {
  body: McpDiagnosticsDto | null;
  receivedAt: number;
  loading: boolean;
  error: "unauthorized" | "forbidden" | "failed" | null;
}
