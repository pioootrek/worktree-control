import type { McpCoordinationDiagnostics } from "../../src/shared/contracts/mcp-diagnostics";
import type { McpDiagnosticsDto } from "../../src/shared/contracts/system-results";

/** A reading of the session budget whose numbers differ, so a test can tell them apart. */
export function mcpCoordinationFixture(observedAt: string): McpCoordinationDiagnostics {
  return {
    observedAt, slots: 14, limit: 64, ownerLimit: 32, largestOwnerSlots: 9,
    pending: 3, live: 10, unused: 2, draining: 1, oldestUnusedSeconds: 45, firstUseSeconds: 120,
    limiter: { trackedOwners: 3, maxOwners: 256, ownerBurst: 8, ownerRefillMs: 10_000, globalBurst: 16, globalRefillMs: 5_000 },
    attempts: { admitted: 23, rateRefused: 4, ownerRefused: 5, globalRefused: 0 },
  };
}
/** An answer of `diagnostics.mcp` (D3-8a). */
export function mcpDiagnosticsFixture(): McpDiagnosticsDto {
  const observedAt = new Date().toISOString();
  const at = (seconds: number) => new Date(Date.parse(observedAt) - seconds * 1000).toISOString();
  return { status: "enabled", listen: "127.0.0.1:47831", server: {
    phase: "running", endpoint: "http://127.0.0.1:47832/mcp/operations", transport: "streamable-http", network: "loopback", authentication: "bearer",
  }, statusWaits: { waiters: 0, waiterTimers: 0, targets: 0, samplerTimers: 0 }, mcp: {
    schemaVersion: 2, observedAt, connections: 6, removedAddressRequests: 0,
    controllerProcess: { sampledAt: at(2), rssBytes: 128 * 1024 ** 2, heapUsedBytes: 64 * 1024 ** 2, cpuPercent: null },
    processSampleAgeMs: 2000, processSampleIntervalMs: 5000,
    coordination: mcpCoordinationFixture(at(1)),
  } };
}
