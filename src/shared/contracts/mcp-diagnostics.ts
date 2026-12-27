/** Bounded observations shared by the owner CLI and dashboard. No credential or lease identifiers. */
export interface McpStatusWaitDiagnostics { waiters: number; waiterTimers: number; targets?: number; samplerTimers?: number }
/**
 * The MCP session budget (D1c-3) at one controller instant. Counts and
 * configured limits only; no session, credential or account identifiers. API
 * and unix bindings are not part of it.
 *
 * - `slots` = `pending` + `live` + `draining`, each slot counted once, exactly
 *   as admission counts them; `limit` and `ownerLimit` are the pool's global
 *   and per-owner bounds, `largestOwnerSlots` the most slots held by one
 *   budget owner (an account across its credentials, or the installation).
 * - `pending`: admitted initializes whose durable row does not exist yet.
 * - `live`: stored live MCP rows, `unused` of them never used;
 *   `oldestUnusedSeconds` is the age of the oldest unused one (null when
 *   none) and `firstUseSeconds` the deadline for its first use. A row whose
 *   credential was revoked stays counted until the next admission deletes it.
 * - `draining`: rows no longer live (expired, closed or invalidated) that
 *   accepted work still holds until it settles.
 * - `limiter`: the initialize rate limiter's retained account buckets, their
 *   cap and its configuration.
 * - `attempts`: initial admission decisions since the controller started,
 *   saturating. `admitted` means the budget admitted the attempt, not that
 *   the SDK session was later established.
 */
export interface McpCoordinationDiagnostics {
  observedAt: string;
  slots: number; limit: number; ownerLimit: number; largestOwnerSlots: number;
  pending: number; live: number; unused: number; draining: number;
  oldestUnusedSeconds: number | null; firstUseSeconds: number;
  limiter: { trackedOwners: number; maxOwners: number; ownerBurst: number; ownerRefillMs: number; globalBurst: number; globalRefillMs: number };
  attempts: { admitted: number; rateRefused: number; ownerRefused: number; globalRefused: number };
}
/**
 * What the MCP listener observes itself: its TCP connections, the requests to
 * the removed `/mcp` address since the controller started, and a sample of the
 * controller process.
 */
export interface McpListenerDiagnostics {
  schemaVersion: 2; observedAt: string; connections: number; removedAddressRequests: number;
  controllerProcess: { sampledAt: string; rssBytes: number; heapUsedBytes: number; cpuPercent: number | null };
  processSampleAgeMs: number; processSampleIntervalMs: number;
}
export interface McpDiagnosticsSnapshot extends McpListenerDiagnostics {
  /** The session budget; null when it could not be read. */
  coordination: McpCoordinationDiagnostics | null;
}
export interface McpDiagnosticsResponse {
  mcp: McpDiagnosticsSnapshot | null; status: "enabled" | "disabled"; statusWaits: McpStatusWaitDiagnostics;
}
