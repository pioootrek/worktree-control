/** Bounded observations shared by the owner CLI and dashboard. No credential or lease identifiers. */
export type McpCloseReason = "client-delete" | "absolute-lifetime" | "authentication-policy" | "controller-shutdown" | "initialization-failed" | "transport-close" | "idle-expired" | "abandoned-transport" | "admission-refused";
export interface McpStatusWaitDiagnostics { waiters: number; waiterTimers: number; targets?: number; samplerTimers?: number }
export interface McpSessionDiagnostics {
  label: number; createdAt: string; initialized: boolean; closed: boolean;
  lastClientMessageAt: string | null; lastClientRequestAt: string | null; lastQualifyingActivityAt: string | null;
  lastTransportEndedAt: string | null; lastAutomaticRenewalAt: string | null; closeReason: McpCloseReason | null;
  openResponses: number; sseResponses: number; operations: number; claims: number;
  renewalTimers: number; lifetimeTimers: number; drainTimers: number; renewalsSkippedByPolicy: number;
  agentState: "unknown"; transportState: "closed" | "response-open" | "no-open-response";
  state: "open" | "draining" | "closed";
  transportPhase: "open" | "interrupted" | "request-only" | "closed";
  renewalPolicyState: "none" | "renewing" | "stopped-idle";
  closeDueAt: string | null; closeDueReason: McpCloseReason | null; statusWaits: McpStatusWaitDiagnostics | null;
}
/**
 * The shared MCP logical session budget (D1c-3): legacy `/mcp` leases and
 * durable `/mcp/operations` bindings together, at one controller instant.
 * Counts and configured limits only; no session, credential or account
 * identifiers. API and unix bindings are not part of it.
 *
 * - `slots` = `legacy` + `pending` + `live` + `draining`, each slot counted
 *   once, exactly as admission counts them; `limit` and `ownerLimit` are the
 *   pool's global and per-owner bounds, `largestOwnerSlots` the most slots
 *   held by one budget owner (an account across its credentials, or the
 *   installation).
 * - `legacy`: admitted legacy leases not yet released, including those
 *   signalled to drain after revocation.
 * - `pending`: admitted initializes whose durable row does not exist yet.
 * - `live`: stored live MCP rows, `unused` of them never used;
 *   `oldestUnusedSeconds` is the age of the oldest unused one (null when
 *   none) and `firstUseSeconds` the deadline for its first use. A row whose
 *   credential was revoked stays counted until the next admission deletes it.
 * - `draining`: rows no longer live (expired, closed or invalidated) that
 *   accepted work still holds until it settles.
 * - `limiter`: the initialize rate limiter's retained account buckets, their
 *   cap and its configuration.
 * - `attempts`: initial admission decisions since the controller started, on
 *   both MCP paths, saturating. `admitted` means the budget admitted the
 *   attempt, not that the SDK session was later established.
 */
export interface McpCoordinationDiagnostics {
  observedAt: string;
  slots: number; limit: number; ownerLimit: number; largestOwnerSlots: number;
  legacy: number; pending: number; live: number; unused: number; draining: number;
  oldestUnusedSeconds: number | null; firstUseSeconds: number;
  limiter: { trackedOwners: number; maxOwners: number; ownerBurst: number; ownerRefillMs: number; globalBurst: number; globalRefillMs: number };
  attempts: { admitted: number; rateRefused: number; ownerRefused: number; globalRefused: number };
}
export interface McpDiagnosticsSnapshot {
  schemaVersion: number; observedAt: string; logicalSessions: number; initializingSessions: number; drainingSessions: number;
  connections: number; openResponses: number; sseResponses: number; operations: number; claims: number;
  renewalTimers: number; lifetimeTimers: number; drainTimers: number; runtimeRetryEntries: number;
  resourceSubscriptions: number; sdkInternalResources: string; clientProcesses: string; proxyProcesses: string;
  automaticRenewals: number; automaticRenewalFailures: number; renewalsSkippedByPolicy: number;
  closeReasons: Record<McpCloseReason, number>;
  recentClosures: Array<{ at: string; reason: McpCloseReason; operationsAtClose: number }>;
  sessions: McpSessionDiagnostics[]; truncated: number; omittedSessions: number; sessionOrder: string;
  controllerProcess: { sampledAt: string; rssBytes: number; heapUsedBytes: number; cpuPercent: number | null };
  processSampleAgeMs: number; processSampleIntervalMs: number; claimScope: string; operationScope: string;
  admission: { admittedSessions: number; credentials: number; largestCredentialSessions: number; limit: number; perCredentialLimit: number };
  policy: { claimRenewalIdleSeconds: number; sessionIdleSeconds: number; openSessionIdleSeconds: number; reconnectGraceSeconds: number; drainSeconds: number; absoluteLifetimeSeconds: number };
  /** The shared logical budget; absent when the controller does not report it, null when it could not be read. */
  coordination?: McpCoordinationDiagnostics | null;
}
export interface McpDiagnosticsResponse {
  mcp: McpDiagnosticsSnapshot | null; status: "enabled" | "disabled"; statusWaits: McpStatusWaitDiagnostics;
}
