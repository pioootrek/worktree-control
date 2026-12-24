import { describe, expect, it } from "vitest";
import type { McpStatus, ServerCapacityStatus, WorktreeStorageSnapshot } from "@/shared/contracts";
import type { WebExportStatus } from "@/shared/contracts/godot-web";
import type { McpDiagnosticsResponse, McpDiagnosticsSnapshot, McpSessionDiagnostics } from "@/shared/contracts/mcp-diagnostics";
import {
  CAPACITY_HOLDERS_MAX, MCP_DIAGNOSTICS_SESSIONS_MAX, RUNTIME_LOGS_MAX_BYTES, STORAGE_HISTORY_MAX, STORAGE_TOP_DIRECTORIES_MAX,
} from "@/shared/contracts/system-results";
import {
  capacityDetailResult, capacityReadResult, capacitySetResult, godotWebStatusResult, mcpDiagnosticsResult, runtimeLogsResult, storageResult,
} from "./system-projections";

const id = "11111111-1111-4111-8111-111111111111";
const at = "2026-12-24T12:00:00.000Z";
const SECRET = "private-value";
/** A producer that grew a field nobody reviewed for release. */
const grown = <T extends object>(value: T): T => ({ ...value, unreviewed: SECRET });

const snapshot = (worktreePath: string, change: Partial<WorktreeStorageSnapshot> = {}): WorktreeStorageSnapshot => grown({
  worktreePath, status: "available", totalBytes: 10, nextBytes: 1, nextCacheBytes: 1, nodeModulesBytes: 1, otherBytes: 8, measuredAt: at,
  topDirectories: [], history: [], error: null, ...change,
});

describe("storage", () => {
  it("adds history and directories for one worktree only, bounded to the newest and largest", () => {
    const point = (totalBytes: number) => grown({ measuredAt: at, totalBytes, nextBytes: 0, nextCacheBytes: 0, nodeModulesBytes: 0 });
    const detailed = snapshot("/code/a", {
      history: Array.from({ length: STORAGE_HISTORY_MAX + 2 }, (_, index) => point(index)),
      topDirectories: Array.from({ length: STORAGE_TOP_DIRECTORIES_MAX + 1 }, (_, index) => grown({ name: `d${index}`, bytes: index })),
    });
    const one = storageResult(id, [detailed]);
    expect(one.detail!.history.map(entry => entry.totalBytes)[0]).toBe(2);
    expect(one.detail!.history).toHaveLength(STORAGE_HISTORY_MAX);
    expect(one.detail!.topDirectories).toHaveLength(STORAGE_TOP_DIRECTORIES_MAX);
    const several = storageResult(id, [detailed, snapshot("/code/b")]);
    expect(several).not.toHaveProperty("detail");
    expect(JSON.stringify([one, several])).not.toContain(SECRET);
  });

  it("releases the fact of a failed scan, not its message", () => {
    const result = storageResult(id, [snapshot("/code/a", { status: "unavailable", error: `EACCES: ${SECRET}` })]);
    expect(result.snapshots[0]).toMatchObject({ status: "unavailable", scanFailed: true });
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });
});

describe("capacity", () => {
  const status = (count: number, projectName = "App"): ServerCapacityStatus => grown({
    enabled: true, limit: 2, used: count, available: 0,
    holders: Array.from({ length: count }, (_, index) => grown({ projectId: `registration-${index}`, projectName, phase: "running" as const })),
  });

  it("filters holders but not the count, and tells only the detail that some were left out", () => {
    expect(capacityReadResult(status(3), holder => holder === "registration-1"))
      .toEqual({ enabled: true, limit: 2, used: 3, available: 0, holders: [{ registrationId: "registration-1", registrationName: "App", phase: "running" }] });
    const many = capacityDetailResult(status(CAPACITY_HOLDERS_MAX + 1));
    expect(many).toMatchObject({ used: CAPACITY_HOLDERS_MAX + 1, holdersTruncated: true });
    expect(many.holders).toHaveLength(CAPACITY_HOLDERS_MAX);
    expect(capacitySetResult(status(1))).toEqual({ enabled: true, limit: 2, used: 1, available: 0 });
  });

  it("carries a stored name that the contract would refuse", () => {
    const [holder] = capacityDetailResult(status(1, `line\nbreak ${"x".repeat(188)}😀tail`)).holders;
    expect(holder.registrationName).toMatch(/^line break x+/);
    expect(holder.registrationName.length).toBeLessThanOrEqual(200);
  });
});

describe("runtime logs", () => {
  it("returns the newest lines, redacted, and says when something may be missing", () => {
    expect(runtimeLogsResult(id, ["first", "cookie=secret-cookie"], 40)).toMatchObject({ lines: ["first", "cookie=[redacted]"], truncated: false });
    expect(runtimeLogsResult(id, ["first", "second"], 1)).toMatchObject({ lines: ["second"], truncated: true });
    // The process manager keeps 400 lines, so a full buffer may have lost older ones.
    expect(runtimeLogsResult(id, Array.from({ length: 400 }, () => "line"), 400).truncated).toBe(true);
    expect(runtimeLogsResult(id, [], 40)).toMatchObject({ lines: [], truncated: false });
  });

  it("stays below the byte bound by cutting the oldest lines", () => {
    const result = runtimeLogsResult(id, Array.from({ length: 100 }, (_, index) => `${index} ${"ż".repeat(1_000)}`), 100);
    expect(Buffer.byteLength(JSON.stringify(result.lines))).toBeLessThanOrEqual(RUNTIME_LOGS_MAX_BYTES);
    expect(result.truncated).toBe(true);
    expect(result.lines.at(-1)).toMatch(/^99 /);
  });

  it("repairs a surrogate pair that a cut split", () => {
    const { lines } = runtimeLogsResult(id, [`${"x".repeat(3_999)}😀`], 1);
    expect(lines[0]).toHaveLength(4_000);
    expect(Buffer.from(lines[0]).toString()).toBe(lines[0]);
  });
});

describe("MCP diagnostics", () => {
  const server: McpStatus = grown({
    phase: "running", endpoint: "http://127.0.0.1:4318/mcp", transport: "streamable-http", network: "loopback", authentication: "bearer", activeSessions: 1,
  });
  const session = (label: number): McpSessionDiagnostics => grown({
    label, createdAt: at, initialized: true, closed: false, lastClientMessageAt: at, lastClientRequestAt: at, lastQualifyingActivityAt: null,
    lastTransportEndedAt: null, lastAutomaticRenewalAt: null, closeReason: null, openResponses: 0, sseResponses: 0, operations: 0, claims: 0,
    renewalTimers: 0, lifetimeTimers: 1, drainTimers: 0, renewalsSkippedByPolicy: 0, agentState: "unknown", transportState: "no-open-response",
    state: "open", transportPhase: "open", renewalPolicyState: "none", closeDueAt: null, closeDueReason: null, statusWaits: null,
  });
  const collected = (sessions: McpSessionDiagnostics[], change: Partial<McpDiagnosticsSnapshot> = {}): McpDiagnosticsResponse => grown({
    status: "enabled", statusWaits: grown({ waiters: 0, waiterTimers: 0 }),
    mcp: grown({
      schemaVersion: 3, observedAt: at, logicalSessions: sessions.length, initializingSessions: 0, drainingSessions: 0, connections: 0,
      openResponses: 0, sseResponses: 0, operations: 0, claims: 0, renewalTimers: 0, lifetimeTimers: 0, drainTimers: 0, runtimeRetryEntries: 0,
      resourceSubscriptions: 0, sdkInternalResources: "unknown", clientProcesses: "unknown", proxyProcesses: "unknown", automaticRenewals: 0,
      automaticRenewalFailures: 0, renewalsSkippedByPolicy: 0,
      closeReasons: {
        "client-delete": 1, "absolute-lifetime": 0, "authentication-policy": 0, "controller-shutdown": 0, "initialization-failed": 0,
        "transport-close": 0, "idle-expired": 0, "abandoned-transport": 0, "admission-refused": 0,
      },
      recentClosures: [grown({ at, reason: "client-delete" as const, operationsAtClose: 0 })],
      sessions, truncated: 0, omittedSessions: 0, sessionOrder: "newest first",
      controllerProcess: grown({ sampledAt: at, rssBytes: 1, heapUsedBytes: 1, cpuPercent: null }), processSampleAgeMs: -4, processSampleIntervalMs: 1_000,
      claimScope: "sessions", operationScope: "requests",
      admission: grown({ admittedSessions: 1, credentials: 1, largestCredentialSessions: 1, limit: 64, perCredentialLimit: 8 }),
      policy: grown({ claimRenewalIdleSeconds: 1, sessionIdleSeconds: 1, openSessionIdleSeconds: 1, reconnectGraceSeconds: 1, drainSeconds: 1, absoluteLifetimeSeconds: 1 }),
      ...change,
    }),
  });

  it("copies named fields only and keeps a clock step from refusing the whole answer", () => {
    const result = mcpDiagnosticsResult(collected([session(1)]), server, "127.0.0.1:4317");
    expect(result).toMatchObject({ server: { phase: "running" }, listen: "127.0.0.1:4317", mcp: { sessions: [{ label: 1 }], processSampleAgeMs: 0 } });
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it("counts the sessions beyond the bound", () => {
    const { mcp } = mcpDiagnosticsResult(collected(Array.from({ length: MCP_DIAGNOSTICS_SESSIONS_MAX + 2 }, (_, index) => session(index)),
      { truncated: 1, omittedSessions: 1 }), server, "127.0.0.1:4317");
    expect(mcp!.sessions).toHaveLength(MCP_DIAGNOSTICS_SESSIONS_MAX);
    expect(mcp).toMatchObject({ truncated: 3, omittedSessions: 3 });
  });

  it("answers a disabled MCP server without a snapshot", () => {
    expect(mcpDiagnosticsResult({ status: "disabled", mcp: null, statusWaits: { waiters: 0, waiterTimers: 0 } },
      { ...server, phase: "disabled", endpoint: null }, "127.0.0.1:4317")).toMatchObject({ mcp: null, status: "disabled", server: { endpoint: null } });
  });
});

describe("Godot Web status", () => {
  const status: WebExportStatus = grown({
    state: "failed", watcher: "watching", worktreePath: "/code/a", currentStale: true, activeRunId: null, pendingRebuild: false, lastRunId: id, lastChangeAt: at,
    current: grown({ id: "generation-1", publishedAt: at, runId: id, head: "abc", dirty: false, files: 1, bytes: 1 }),
    lastFailure: { code: "export_failed", runId: id, at, message: `exit ${SECRET}` },
  });

  it("leaves the failure text and the configuration out without their grants, and never copies an unnamed field", () => {
    const source = { registrationId: id, configured: true, status, config: null };
    const bare = godotWebStatusResult(source, { logs: false, config: false });
    expect(bare).not.toHaveProperty("config");
    expect(bare.export!.lastFailure).toEqual({ code: "export_failed", runId: id, at });
    expect(JSON.stringify(bare)).not.toContain(SECRET);
    const granted = godotWebStatusResult(source, { logs: true, config: true });
    expect(granted).toMatchObject({ config: null, export: { lastFailure: { message: `exit ${SECRET}` } } });
  });

  it("answers a registration without a preview", () => {
    expect(godotWebStatusResult({ registrationId: id, configured: false, status: null, config: null }, { logs: false, config: false }))
      .toEqual({ registrationId: id, configured: false, export: null });
  });
});
