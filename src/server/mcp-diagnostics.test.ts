import { afterEach, expect, it, vi } from "vitest";
import { McpDiagnostics } from "./mcp-diagnostics";
import { mcpDiagnosticsAdminHandler } from "./mcp-diagnostics-admin";
import type { McpCloseReason, McpCoordinationDiagnostics, McpDiagnosticsResponse, McpDiagnosticsSnapshot, McpSessionDiagnostics } from "@/shared/contracts/mcp-diagnostics";
afterEach(() => vi.useRealTimers());
it("bounds details/history independently of exact aggregate counts and prunes history", () => {
  vi.useFakeTimers();
  const diagnostics = new McpDiagnostics();
  const sessions = Array.from({ length: 100 }, () => diagnostics.create());
  for (const entry of sessions) diagnostics.initialize(entry);
  expect(diagnostics.snapshot()).toMatchObject({ logicalSessions: 100, initializingSessions: 0, omittedSessions: 68 });
  expect(diagnostics.snapshot().sessions).toHaveLength(32);
  for (const entry of sessions) diagnostics.close(entry, "client-delete");
  expect(diagnostics.snapshot()).toMatchObject({ logicalSessions: 0, drainingSessions: 0, closeReasons: { "client-delete": 100 } });
  expect(diagnostics.snapshot().recentClosures).toHaveLength(64);
  vi.advanceTimersByTime(15 * 60_000 + 1);
  expect(diagnostics.snapshot().recentClosures).toEqual([]);
});
it("keeps unknown agent liveness, separates messages from renewal, and counts work until it settles", () => {
  const d = new McpDiagnostics(), s = d.create();
  d.initialize(s); d.change(s, "operations", 1); d.clientMessage(s, true);
  const last = s.lastClientRequestAt;
  d.renewed(s, true);
  expect(s.lastClientRequestAt).toBe(last);
  expect(d.snapshot().sessions[0]).toMatchObject({ agentState: "unknown", transportState: "no-open-response", operations: 1 });
  d.close(s, "controller-shutdown"); d.close(s, "client-delete");
  expect(d.snapshot()).toMatchObject({ logicalSessions: 0, drainingSessions: 1, operations: 1, closeReasons: { "controller-shutdown": 1, "client-delete": 0 } });
  d.change(s, "operations", -1);
  expect(d.snapshot()).toMatchObject({ drainingSessions: 0, operations: 0, sessions: [] });
});
it("caches process samples for five seconds without a sampling timer", () => {
  vi.useFakeTimers();
  const d = new McpDiagnostics(), first = d.snapshot().controllerProcess;
  vi.advanceTimersByTime(4999);
  expect(d.snapshot().controllerProcess).toBe(first);
  vi.advanceTimersByTime(1);
  expect(d.snapshot().controllerProcess).not.toBe(first);
  expect(vi.getTimerCount()).toBe(0);
});
it("validates the exact local admin read and rejects extra fields without reading", async () => {
  const read = vi.fn(async () => ({ mcp: null })), handler = mcpDiagnosticsAdminHandler(read);
  for (const body of [null, [], {}, { command: "other" }, { command: "mcp-diagnostics", token: "secret" }]) expect(() => handler(body)).toThrow("Invalid MCP diagnostics request.");
  expect(read).not.toHaveBeenCalled();
  expect(await handler({ command: "mcp-diagnostics" })).toEqual({ mcp: null });
});
it("orders bounded details by claims, open responses and recent activity, and reports truncation", () => {
  const d = new McpDiagnostics();
  const entries = Array.from({ length: 40 }, () => d.create());
  entries.forEach((entry, index) => { d.initialize(entry); d.qualifyingActivity(entry, new Date(Date.UTC(2026, 9, 7, 12, index)).toISOString()); });
  d.change(entries[3]!, "claims", 1);
  d.change(entries[5]!, "renewalTimers", 1);
  d.change(entries[1]!, "openResponses", 1);
  d.change(entries[0]!, "operations", 1);
  d.renewalSkipped(entries[3]!);
  d.refused();
  const snapshot = d.snapshot();
  // Claim holders and renewal timers (most recent first), then open responses or running operations, then recent activity.
  expect(snapshot.sessions.map(entry => entry.label)).toEqual([6, 4, 2, 1, ...Array.from({ length: 28 }, (_, index) => 40 - index)]);
  expect(snapshot).toMatchObject({ truncated: 8, omittedSessions: 8, renewalsSkippedByPolicy: 1, closeReasons: { "admission-refused": 1 }, logicalSessions: 40 });
  expect(snapshot.sessions[1]).toMatchObject({ renewalsSkippedByPolicy: 1, lastQualifyingActivityAt: "2026-10-07T12:03:00.000Z" });
});
it("keeps the whole owner CLI reply within its 64 KiB socket bound with every detail, the full history and the shared budget at their widest", async () => {
  // The collector's own bounds, from real observations: 32 retained details and 64 recent closures.
  const d = new McpDiagnostics();
  const entries = Array.from({ length: 100 }, () => d.create());
  for (const entry of entries) d.initialize(entry);
  for (const entry of entries.slice(0, 64)) d.close(entry, "authentication-policy");
  const base = d.snapshot();
  expect(base.sessions).toHaveLength(32);
  expect(base.recentClosures).toHaveLength(64);
  // Then every field at its widest JSON: the largest safe integer, the longest Date string, the longest value of each enumeration.
  const n = Number.MAX_SAFE_INTEGER, at = new Date(8.64e15).toISOString(), reason: McpCloseReason = "authentication-policy";
  expect(at).toHaveLength(27);
  const waits = { waiters: n, waiterTimers: n, targets: n, samplerTimers: n };
  const sessions = base.sessions.map((): McpSessionDiagnostics => ({
    label: n, createdAt: at, initialized: false, closed: false,
    lastClientMessageAt: at, lastClientRequestAt: at, lastQualifyingActivityAt: at, lastTransportEndedAt: at, lastAutomaticRenewalAt: at, closeReason: reason,
    openResponses: n, sseResponses: n, operations: n, claims: n, renewalTimers: n, lifetimeTimers: n, drainTimers: n, renewalsSkippedByPolicy: n,
    agentState: "unknown", transportState: "no-open-response", state: "draining", transportPhase: "request-only", renewalPolicyState: "stopped-idle",
    closeDueAt: at, closeDueReason: reason, statusWaits: waits,
  }));
  const coordination: McpCoordinationDiagnostics = {
    observedAt: at, slots: n, limit: n, ownerLimit: n, largestOwnerSlots: n, legacy: n, pending: n, live: n, unused: n, draining: n,
    oldestUnusedSeconds: n, firstUseSeconds: n,
    limiter: { trackedOwners: n, maxOwners: n, ownerBurst: n, ownerRefillMs: n, globalBurst: n, globalRefillMs: n },
    attempts: { admitted: n, rateRefused: n, ownerRefused: n, globalRefused: n },
  };
  // Typed literals: a field added to the contract must be filled here too.
  const mcp: McpDiagnosticsSnapshot = {
    schemaVersion: base.schemaVersion, observedAt: at, logicalSessions: n, initializingSessions: n, drainingSessions: n, connections: n,
    openResponses: n, sseResponses: n, operations: n, claims: n, renewalTimers: n, lifetimeTimers: n, drainTimers: n, runtimeRetryEntries: n,
    resourceSubscriptions: n, sdkInternalResources: base.sdkInternalResources, clientProcesses: base.clientProcesses, proxyProcesses: base.proxyProcesses,
    automaticRenewals: n, automaticRenewalFailures: n, renewalsSkippedByPolicy: n,
    closeReasons: Object.fromEntries(Object.keys(base.closeReasons).map(key => [key, n])) as Record<McpCloseReason, number>,
    recentClosures: base.recentClosures.map(() => ({ at, reason, operationsAtClose: n })),
    sessions, truncated: n, omittedSessions: n, sessionOrder: base.sessionOrder,
    controllerProcess: { sampledAt: at, rssBytes: n, heapUsedBytes: n, cpuPercent: -Number.MAX_VALUE },
    processSampleAgeMs: n, processSampleIntervalMs: n, claimScope: base.claimScope, operationScope: base.operationScope,
    admission: { admittedSessions: n, credentials: n, largestCredentialSessions: n, limit: n, perCredentialLimit: n },
    policy: { claimRenewalIdleSeconds: n, sessionIdleSeconds: n, openSessionIdleSeconds: n, reconnectGraceSeconds: n, drainSeconds: n, absoluteLifetimeSeconds: n },
    coordination,
  };
  expect(Object.keys(mcp.closeReasons)).toHaveLength(9);
  const response: McpDiagnosticsResponse = { mcp, status: "enabled", statusWaits: waits };
  const result = await mcpDiagnosticsAdminHandler(async () => response)({ command: "mcp-diagnostics" });
  // The admin socket answers `{ result }`; `mcp diagnostics` refuses more than 64 KiB of it (src/cli/index.ts).
  expect(Buffer.byteLength(JSON.stringify({ result }))).toBeLessThanOrEqual(64 * 1024);
});
