import { z } from "zod";
import { isClaimWorktreePath } from "./claims";
import { copyConfigurationData, registrationId } from "./configuration-fields";
import { godotWebConfigSchema } from "./godot-web";
import {
  CAPACITY_MAX_LIMIT, CAPACITY_MIN_LIMIT, RUNTIME_LOGS_MAX_LIMIT, STORAGE_READ_MAX_PATHS, isSystemOperationId, type SystemOperationId,
} from "./system-operations";

/**
 * Release DTOs of the twelve system operations (D3-8a). Browser-safe.
 *
 * Each schema is closed: an unknown key anywhere is `malformed_result`.
 * Fields that need a second permission are absent without it, never null
 * (`SystemReleaseGrants`): slot holders under `claims:manage` per project,
 * the text of a Godot Web failure under `logs:read`, its configuration under
 * `config:read`. Never part of any of them: a token, a session or credential
 * identifier, a claim, an environment value or a free scan or export error.
 */

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const code = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
/** Closed enumerations that the producer spells with hyphens. */
const label = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/);
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const amount = z.number().nonnegative().max(Number.MAX_SAFE_INTEGER);
const instant = z.string().max(32).regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/)
  .refine(value => Number.isFinite(Date.parse(value)));
const worktreePath = z.string().refine(isClaimWorktreePath);
const path = z.string().min(1).max(4096).refine(value => !CONTROL.test(value));
const text = (max: number) => z.string().max(max).refine(value => !CONTROL.test(value));
const utf8Bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

// Storage -------------------------------------------------------------------

export const STORAGE_HISTORY_MAX = 16;
export const STORAGE_TOP_DIRECTORIES_MAX = 5;
const bytes = count.nullable();
const storageSnapshot = z.strictObject({
  worktreePath,
  status: z.enum(["unmeasured", "pending", "scanning", "available", "unavailable"]),
  measuredAt: instant.nullable(),
  totalBytes: bytes, nextBytes: bytes, nextCacheBytes: bytes, nodeModulesBytes: bytes, otherBytes: bytes,
  /** The last scan failed; its message can name files, so only the fact is released. */
  scanFailed: z.boolean(),
});
const storageDetail = z.strictObject({
  worktreePath,
  history: z.array(z.strictObject({ measuredAt: instant, totalBytes: count, nextBytes: count, nextCacheBytes: count, nodeModulesBytes: count }))
    .max(STORAGE_HISTORY_MAX),
  topDirectories: z.array(z.strictObject({ name: z.string().min(1).max(1024), bytes: count })).max(STORAGE_TOP_DIRECTORIES_MAX),
});
const storageRead = z.strictObject({
  registrationId,
  snapshots: z.array(storageSnapshot).min(1).max(STORAGE_READ_MAX_PATHS),
  /** Present exactly when the read covers one worktree. */
  detail: storageDetail.optional(),
}).refine(value => (value.snapshots.length === 1) === (value.detail !== undefined)
  && (value.detail === undefined || value.detail.worktreePath === value.snapshots[0].worktreePath));

// Capacity ------------------------------------------------------------------

const capacitySettings = {
  enabled: z.boolean(), limit: z.number().int().min(CAPACITY_MIN_LIMIT).max(CAPACITY_MAX_LIMIT),
  used: count, available: count.nullable(),
};
const slotPhase = z.enum(["starting", "running", "stopping"]);
/** Bounded by the registrations of one installation; the rest is only counted. */
export const CAPACITY_HOLDERS_MAX = 128;
const holders = z.array(z.strictObject({ registrationId, registrationName: text(200), phase: slotPhase })).max(CAPACITY_HOLDERS_MAX);
const capacityRead = z.strictObject({
  ...capacitySettings,
  /** Only the slots of projects in which the caller holds `claims:manage`; `used` counts every slot. */
  holders,
});
const capacityDetail = z.strictObject({ ...capacitySettings, holders, holdersTruncated: z.boolean() });

// Runtime logs --------------------------------------------------------------

export const RUNTIME_LOGS_MAX_BYTES = 64 * 1024;
const runtimeLogs = z.strictObject({
  registrationId,
  lines: z.array(z.string().max(4000)).max(RUNTIME_LOGS_MAX_LIMIT).refine(lines => utf8Bytes(lines) <= RUNTIME_LOGS_MAX_BYTES),
  /** Older or longer output is, or may be, missing from `lines`. */
  truncated: z.boolean(),
  // No time of the read: `/mcp/operations` repeats a read before it answers and refuses one that changed.
});

// MCP diagnostics -----------------------------------------------------------

export const MCP_DIAGNOSTICS_SESSIONS_MAX = 100;
const waits = z.strictObject({ waiters: count, waiterTimers: count, targets: count.optional(), samplerTimers: count.optional() });
const mcpSession = z.strictObject({
  label: count, createdAt: instant, initialized: z.boolean(), closed: z.boolean(),
  lastClientMessageAt: instant.nullable(), lastClientRequestAt: instant.nullable(), lastQualifyingActivityAt: instant.nullable(),
  lastTransportEndedAt: instant.nullable(), lastAutomaticRenewalAt: instant.nullable(), closeReason: label.nullable(),
  openResponses: count, sseResponses: count, operations: count, claims: count,
  renewalTimers: count, lifetimeTimers: count, drainTimers: count, renewalsSkippedByPolicy: count,
  agentState: z.literal("unknown"), transportState: z.enum(["closed", "response-open", "no-open-response"]),
  state: z.enum(["open", "draining", "closed"]), transportPhase: z.enum(["open", "interrupted", "request-only", "closed"]),
  renewalPolicyState: z.enum(["none", "renewing", "stopped-idle"]),
  closeDueAt: instant.nullable(), closeDueReason: label.nullable(), statusWaits: waits.nullable(),
});
const mcpCoordination = z.strictObject({
  observedAt: instant, slots: count, limit: count, ownerLimit: count, largestOwnerSlots: count,
  legacy: count, pending: count, live: count, unused: count, draining: count, oldestUnusedSeconds: count.nullable(), firstUseSeconds: count,
  limiter: z.strictObject({ trackedOwners: count, maxOwners: count, ownerBurst: count, ownerRefillMs: count, globalBurst: count, globalRefillMs: count }),
  attempts: z.strictObject({ admitted: count, rateRefused: count, ownerRefused: count, globalRefused: count }),
});
const mcpSnapshot = z.strictObject({
  schemaVersion: count, observedAt: instant, logicalSessions: count, initializingSessions: count, drainingSessions: count,
  connections: count, openResponses: count, sseResponses: count, operations: count, claims: count,
  renewalTimers: count, lifetimeTimers: count, drainTimers: count, runtimeRetryEntries: count, resourceSubscriptions: count,
  // Fixed texts of the snapshot that say what a counter covers.
  sdkInternalResources: text(200), clientProcesses: text(200), proxyProcesses: text(200), claimScope: text(200), operationScope: text(200), sessionOrder: text(200),
  automaticRenewals: count, automaticRenewalFailures: count, renewalsSkippedByPolicy: count,
  closeReasons: z.record(label, count).refine(value => Object.keys(value).length <= 32),
  recentClosures: z.array(z.strictObject({ at: instant, reason: label, operationsAtClose: count })).max(100),
  sessions: z.array(mcpSession).max(MCP_DIAGNOSTICS_SESSIONS_MAX), truncated: count, omittedSessions: count,
  controllerProcess: z.strictObject({ sampledAt: instant, rssBytes: count, heapUsedBytes: count, cpuPercent: amount.nullable() }),
  processSampleAgeMs: amount, processSampleIntervalMs: amount,
  admission: z.strictObject({ admittedSessions: count, credentials: count, largestCredentialSessions: count, limit: count, perCredentialLimit: count }),
  policy: z.strictObject({
    claimRenewalIdleSeconds: amount, sessionIdleSeconds: amount, openSessionIdleSeconds: amount,
    reconnectGraceSeconds: amount, drainSeconds: amount, absoluteLifetimeSeconds: amount,
  }),
  coordination: mcpCoordination.nullable().optional(),
});
const mcpDiagnostics = z.strictObject({
  /** The MCP listener as the controller runs it. */
  server: z.strictObject({
    phase: z.enum(["running", "stopped", "disabled", "unknown"]), endpoint: z.string().min(1).max(300).nullable(),
    transport: z.literal("streamable-http"), network: z.literal("loopback"), authentication: z.enum(["bearer", "none"]), activeSessions: count,
  }),
  /** `host:port` of the API listener, so an open installation can show what it exposes. */
  listen: z.string().min(1).max(300).refine(value => !CONTROL.test(value)),
  status: z.enum(["enabled", "disabled"]),
  mcp: mcpSnapshot.nullable(),
  statusWaits: waits,
});

// Directories ---------------------------------------------------------------

export const DIRECTORY_ENTRIES_MAX = 500;
const directoryEntry = z.strictObject({ name: z.string().min(1).max(1024), path });
const directory = z.strictObject({
  root: path, current: path, parent: path.nullable(),
  directories: z.array(directoryEntry).max(DIRECTORY_ENTRIES_MAX), files: z.array(directoryEntry).max(DIRECTORY_ENTRIES_MAX),
  /** Entries beyond the bound, or whose name the contract cannot carry, are left out. */
  truncated: z.boolean(),
});

// Godot Web -----------------------------------------------------------------

const godotWebStatus = z.strictObject({
  registrationId,
  /** The registration uses the `godot-web` launch preset. */
  configured: z.boolean(),
  /** Null when no preview has run since the controller started. */
  export: z.strictObject({
    state: z.enum(["stopped", "idle", "queued", "building", "ready", "failed"]),
    watcher: z.enum(["stopped", "watching", "limit_exceeded", "unavailable"]),
    worktreePath: worktreePath.nullable(),
    current: z.strictObject({
      id: z.string().min(1).max(160).regex(/^[A-Za-z0-9._:-]+$/), publishedAt: instant, runId: z.string().uuid(),
      head: z.string().min(1).max(128).regex(/^[A-Za-z0-9._:+/=-]+$/).nullable(), dirty: z.boolean().nullable(), files: count, bytes: count,
    }).nullable(),
    currentStale: z.boolean(), activeRunId: z.string().uuid().nullable(), pendingRebuild: z.boolean(), lastRunId: z.string().uuid().nullable(),
    lastChangeAt: instant.nullable(),
    lastFailure: z.strictObject({
      code, runId: z.string().uuid().nullable(), at: instant,
      /** `logs:read`. */
      message: z.string().max(4000).optional(),
    }).nullable(),
  }).nullable(),
  /** `config:read`. */
  config: godotWebConfigSchema.nullable().optional(),
});

const resultSchemas = {
  "storage.read": storageRead,
  /** `already_pending`: a scan of this worktree was queued or running and answers this request as well. */
  "storage.refresh": z.strictObject({ registrationId, worktreePath, outcome: z.enum(["queued", "already_pending"]) }),
  /** `removed: false`: there was no cache directory. */
  "storage.cache_delete": z.strictObject({ registrationId, worktreePath, cache: z.literal("next"), removed: z.boolean() }),
  "capacity.read": capacityRead,
  "capacity.detail_read": capacityDetail,
  "capacity.set": z.strictObject(capacitySettings),
  "runtime_logs.read": runtimeLogs,
  "diagnostics.mcp": mcpDiagnostics,
  "directory.browse": directory,
  /** A receipt without the configuration: `godot_web.status` shows it to `config:read`. */
  "godot_web.configure": z.strictObject({ registrationId, configured: z.boolean() }),
  "godot_web.status": godotWebStatus,
  /** `coalesced`: an export was in flight; one more follows it. */
  "godot_web.rebuild": z.strictObject({ registrationId, outcome: z.enum(["requested", "coalesced"]) }),
} satisfies Record<SystemOperationId, z.ZodType>;

type SystemResults = { [K in SystemOperationId]: z.output<(typeof resultSchemas)[K]> };
export type SystemResult<N extends SystemOperationId> = SystemResults[N];
export type StorageSnapshotDto = z.output<typeof storageSnapshot>;
export type StorageDetailDto = z.output<typeof storageDetail>;
export type CapacityDto = z.output<typeof capacityRead>;
export type McpDiagnosticsDto = z.output<typeof mcpDiagnostics>;
export type GodotWebStatusDto = z.output<typeof godotWebStatus>;

/** Gates decided at release for the caller and the resolved project. */
export interface SystemReleaseGrants {
  /** `logs:read`: `export.lastFailure.message` of `godot_web.status`. */
  readonly logs: boolean;
  /** `config:read`: `config` of `godot_web.status`. */
  readonly config: boolean;
}

/** Below the 256 KiB transport ceiling, so an accepted result always fits. */
export const SYSTEM_RESULT_MAX_BYTES = 248 * 1024;

/** Return a fresh, allowlisted DTO. Callers match its target to their request. */
export function decodeSystemResult<N extends SystemOperationId>(name: N, raw: unknown): SystemResult<N> {
  try {
    if (isSystemOperationId(name)) {
      const schema: z.ZodType = resultSchemas[name];
      const result = schema.safeParse(copyConfigurationData(raw, "result"));
      if (result.success) {
        const json = JSON.stringify(result.data);
        if (new TextEncoder().encode(json).byteLength <= SYSTEM_RESULT_MAX_BYTES) return JSON.parse(json) as SystemResult<N>;
      }
    }
  } catch {
    // The error must never carry the result or a nested exception.
  }
  throw new Error("malformed_result");
}
