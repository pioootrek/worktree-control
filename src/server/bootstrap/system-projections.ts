import type { McpStatus, ServerCapacityStatus, WorktreeStorageSnapshot } from "@/shared/contracts";
import type { GodotWebConfig, WebExportStatus } from "@/shared/contracts/godot-web";
import type { McpDiagnosticsResponse, McpDiagnosticsSnapshot, McpStatusWaitDiagnostics } from "@/shared/contracts/mcp-diagnostics";
import { RUNTIME_LOGS_MAX_LIMIT } from "@/shared/contracts/system-operations";
import {
  CAPACITY_HOLDERS_MAX, decodeSystemResult, MCP_DIAGNOSTICS_SESSIONS_MAX, RUNTIME_LOGS_MAX_BYTES, STORAGE_HISTORY_MAX, STORAGE_TOP_DIRECTORIES_MAX,
  type SystemReleaseGrants, type SystemResult,
} from "@/shared/contracts/system-results";
import { boundedLogs } from "../modules/status";

/**
 * Release projections of the system operations (D3-8a). Pure: no store, no
 * filesystem and no authorization. Each names the fields it copies and returns
 * the `decodeSystemResult` copy, so a value outside the closed schema is
 * `malformed_result` instead of a leak.
 */

const LINE_LIMIT = 4000;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
/** A cut can split a surrogate pair, which the contract refuses. */
const wellFormed = (value: string) => Buffer.from(value, "utf8").toString("utf8");
const nonNegative = (value: number) => Math.max(0, value);

/** Only the named fields that are present. */
function fields<T extends object, K extends keyof T>(source: T, keys: readonly K[]): Pick<T, K> {
  return Object.fromEntries(keys.filter(key => source[key] !== undefined).map(key => [key, source[key]])) as Pick<T, K>;
}

export function storageResult(registrationId: string, snapshots: readonly WorktreeStorageSnapshot[]): SystemResult<"storage.read"> {
  const [only] = snapshots;
  return decodeSystemResult("storage.read", {
    registrationId,
    snapshots: snapshots.map(snapshot => ({
      ...fields(snapshot, ["worktreePath", "status", "measuredAt", "totalBytes", "nextBytes", "nextCacheBytes", "nodeModulesBytes", "otherBytes"]),
      scanFailed: snapshot.error !== null,
    })),
    ...(snapshots.length === 1 ? { detail: {
      worktreePath: only.worktreePath,
      history: only.history.slice(-STORAGE_HISTORY_MAX)
        .map(point => fields(point, ["measuredAt", "totalBytes", "nextBytes", "nextCacheBytes", "nodeModulesBytes"])),
      topDirectories: only.topDirectories.slice(0, STORAGE_TOP_DIRECTORIES_MAX).map(entry => fields(entry, ["name", "bytes"])),
    } } : {}),
  });
}

const capacitySettings = (status: ServerCapacityStatus) => fields(status, ["enabled", "limit", "used", "available"]);
const capacityHolders = (holders: ServerCapacityStatus["holders"]) => holders.slice(0, CAPACITY_HOLDERS_MAX).map(holder => ({
  registrationId: holder.projectId, registrationName: wellFormed(holder.projectName.replace(CONTROL, " ").slice(0, 200)), phase: holder.phase,
}));

export function capacitySetResult(status: ServerCapacityStatus): SystemResult<"capacity.set"> {
  return decodeSystemResult("capacity.set", capacitySettings(status));
}

/** `used` stays the count of every slot; a caller is never told that holders were left out. */
export function capacityReadResult(status: ServerCapacityStatus, granted: (registrationId: string) => boolean): SystemResult<"capacity.read"> {
  return decodeSystemResult("capacity.read", {
    ...capacitySettings(status), holders: capacityHolders(status.holders.filter(holder => granted(holder.projectId))),
  });
}

export function capacityDetailResult(status: ServerCapacityStatus): SystemResult<"capacity.detail_read"> {
  return decodeSystemResult("capacity.detail_read", {
    ...capacitySettings(status), holders: capacityHolders(status.holders), holdersTruncated: status.holders.length > CAPACITY_HOLDERS_MAX,
  });
}

/** `retained` is everything the process manager keeps: a full buffer or a line of its maximum length may already be cut. */
export function runtimeLogsResult(registrationId: string, retained: readonly string[], limit: number): SystemResult<"runtime_logs.read"> {
  const mayBeCut = retained.length >= RUNTIME_LOGS_MAX_LIMIT || retained.slice(-limit).some(line => line.length >= LINE_LIMIT);
  const { lines, truncated, observedAt } = boundedLogs(retained, limit, mayBeCut, RUNTIME_LOGS_MAX_BYTES);
  return decodeSystemResult("runtime_logs.read", { registrationId, lines: lines.map(wellFormed), truncated, observedAt });
}

const waits = (value: McpStatusWaitDiagnostics) => fields(value, ["waiters", "waiterTimers", "targets", "samplerTimers"]);

function mcpSnapshot(value: McpDiagnosticsSnapshot) {
  const sessions = value.sessions.slice(0, MCP_DIAGNOSTICS_SESSIONS_MAX);
  const left = value.sessions.length - sessions.length;
  const { coordination } = value;
  return {
    ...fields(value, [
      "schemaVersion", "observedAt", "logicalSessions", "initializingSessions", "drainingSessions", "connections", "openResponses", "sseResponses",
      "operations", "claims", "renewalTimers", "lifetimeTimers", "drainTimers", "runtimeRetryEntries", "resourceSubscriptions", "sdkInternalResources",
      "clientProcesses", "proxyProcesses", "claimScope", "operationScope", "sessionOrder", "automaticRenewals", "automaticRenewalFailures",
      "renewalsSkippedByPolicy",
    ]),
    closeReasons: { ...value.closeReasons },
    recentClosures: value.recentClosures.slice(-100).map(closure => fields(closure, ["at", "reason", "operationsAtClose"])),
    sessions: sessions.map(session => ({
      ...fields(session, [
        "label", "createdAt", "initialized", "closed", "lastClientMessageAt", "lastClientRequestAt", "lastQualifyingActivityAt",
        "lastTransportEndedAt", "lastAutomaticRenewalAt", "closeReason", "openResponses", "sseResponses", "operations", "claims", "renewalTimers",
        "lifetimeTimers", "drainTimers", "renewalsSkippedByPolicy", "agentState", "transportState", "state", "transportPhase", "renewalPolicyState",
        "closeDueAt", "closeDueReason",
      ]),
      statusWaits: session.statusWaits && waits(session.statusWaits),
    })),
    truncated: value.truncated + left, omittedSessions: value.omittedSessions + left,
    controllerProcess: {
      ...fields(value.controllerProcess, ["sampledAt", "rssBytes", "heapUsedBytes"]),
      cpuPercent: value.controllerProcess.cpuPercent === null ? null : nonNegative(value.controllerProcess.cpuPercent),
    },
    // The age compares two wall clock readings.
    processSampleAgeMs: nonNegative(value.processSampleAgeMs), processSampleIntervalMs: value.processSampleIntervalMs,
    admission: fields(value.admission, ["admittedSessions", "credentials", "largestCredentialSessions", "limit", "perCredentialLimit"]),
    policy: fields(value.policy, [
      "claimRenewalIdleSeconds", "sessionIdleSeconds", "openSessionIdleSeconds", "reconnectGraceSeconds", "drainSeconds", "absoluteLifetimeSeconds",
    ]),
    ...(coordination === undefined ? {} : { coordination: coordination && {
      ...fields(coordination, [
        "observedAt", "slots", "limit", "ownerLimit", "largestOwnerSlots", "legacy", "pending", "live", "unused", "draining", "oldestUnusedSeconds",
        "firstUseSeconds",
      ]),
      limiter: fields(coordination.limiter, ["trackedOwners", "maxOwners", "ownerBurst", "ownerRefillMs", "globalBurst", "globalRefillMs"]),
      attempts: fields(coordination.attempts, ["admitted", "rateRefused", "ownerRefused", "globalRefused"]),
    } }),
  };
}

export function mcpDiagnosticsResult(value: McpDiagnosticsResponse, server: McpStatus, listen: string): SystemResult<"diagnostics.mcp"> {
  return decodeSystemResult("diagnostics.mcp", {
    server: fields(server, ["phase", "endpoint", "transport", "network", "authentication", "activeSessions"]),
    listen, status: value.status, mcp: value.mcp && mcpSnapshot(value.mcp), statusWaits: waits(value.statusWaits),
  });
}

export interface GodotWebStatusSource {
  registrationId: string;
  /** The registration uses the `godot-web` launch preset. */
  configured: boolean;
  status: WebExportStatus | null;
  config: GodotWebConfig | null;
}

export function godotWebStatusResult({ registrationId, configured, status, config }: GodotWebStatusSource,
  grants: SystemReleaseGrants): SystemResult<"godot_web.status"> {
  const failure = status?.lastFailure;
  return decodeSystemResult("godot_web.status", {
    registrationId, configured,
    export: status && {
      ...fields(status, ["state", "watcher", "worktreePath", "currentStale", "activeRunId", "pendingRebuild", "lastRunId", "lastChangeAt"]),
      current: status.current && fields(status.current, ["id", "publishedAt", "runId", "head", "dirty", "files", "bytes"]),
      lastFailure: failure ? {
        ...fields(failure, ["code", "runId", "at"]),
        ...(grants.logs ? { message: wellFormed(failure.message.slice(0, LINE_LIMIT)) } : {}),
      } : null,
    },
    ...(grants.config ? { config } : {}),
  });
}
