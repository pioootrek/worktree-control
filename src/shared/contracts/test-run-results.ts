import { z } from "zod";
import { isClaimWorktreePath } from "./claims";
import { registrationId, storedPresetId } from "./configuration-fields";
import {
  TEST_QUEUE_MAX_LIMIT, TEST_QUEUE_MIN_LIMIT, TEST_RUN_HISTORY_MAX_LIMIT, TEST_RUN_KEY_PATTERN, TEST_RUN_LOGS_MAX_LIMIT,
  isTestRunOperationId, runId, testRunCursor, type TestRunOperationId,
} from "./test-run-operations";

/**
 * Release DTOs of the fourteen test-run operations (D3-7). Browser-safe.
 *
 * Each schema is closed: an unknown key anywhere is `malformed_result`.
 * Allowed to every holder of `tests:read` (dispositions 4.9): identifiers,
 * preset ID, phase, outcome, timestamps, bounded counts, durations and fixed
 * codes. Never part of a status, history, summary, metrics or comparison
 * DTO: a raw command, arguments, cwd, output, environment names or values,
 * a requester, session, credential or claim holder, a project ID, or free
 * error text. `test_run.logs` carries redacted bounded lines only.
 * `test_run.admin_inspect` adds its gated groups only under the grants of
 * `TestRunInspectGrants`; an ungranted group is absent, never null.
 */

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const code = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const duration = z.number().nonnegative().max(Number.MAX_SAFE_INTEGER);
const instant = z.string().max(32).regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/)
  .refine(value => Number.isFinite(Date.parse(value)));
const text = (max: number) => z.string().max(max).refine(value => !CONTROL.test(value));
/** A git object name, a status digest or the summary writer's `sha256:` identity. */
const identity = z.string().min(1).max(128).regex(/^[A-Za-z0-9._:+/=-]+$/);
const worktreePath = z.string().refine(isClaimWorktreePath);
/** History keeps a path of up to 1024 units or its `sha256:` identity. */
const historyPath = z.string().min(1).max(1024).refine(value => !CONTROL.test(value));
const exitCode = z.number().int().min(-2_147_483_648).max(4_294_967_295).nullable();
const signal = z.string().regex(/^[A-Z][A-Z0-9+-]{0,31}$/).nullable();
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);

export const testRunPhases = ["queued", "running", "passed", "failed", "cancelled", "timed_out", "interrupted"] as const;
const phase = z.enum(testRunPhases);
const attribution = z.enum(["pending", "observed_match", "changed", "uncertain", "legacy_unknown"]);
const processOutcome = z.enum(["passed", "failed", "cancelled", "timed_out", "interrupted"]);
const comparison = z.enum(["match", "changed", "unknown"]);
const reasonCodes = z.array(code).max(12);
const cleanup = z.enum(["unknown", "pending", "confirmed", "failed", "not_required"]);

const statusBase = {
  runId, registrationId, worktreePath, presetId: storedPresetId, phase,
  queuePosition: z.number().int().positive().max(1_000_000).nullable(),
  queuedAt: instant, startedAt: instant.nullable(), finishedAt: instant.nullable(),
  exitCode, errorCode: z.literal("test_error").nullable(),
  /** One run's cleanup is confirmed and durable; nothing about other runs or the worktree. */
  releaseSafe: z.boolean(),
  /** Digest of the compact view and the controller epoch; equal in both views. */
  cursor: testRunCursor,
};
const fullStatus = z.strictObject({
  view: z.literal("full"), ...statusBase, signal,
  source: z.strictObject({
    queuedHead: identity.nullable(), preflightHead: identity.nullable(), finishHead: identity.nullable(),
    attribution, queueComparison: comparison, executionComparison: comparison,
    processOutcome: processOutcome.nullable(), reasonCodes,
  }),
});
const compactStatus = z.strictObject({
  view: z.literal("compact"), ...statusBase,
  source: z.strictObject({ attribution, processOutcome: processOutcome.nullable() }),
});
const status = z.discriminatedUnion("view", [fullStatus, compactStatus]);

const queue = z.strictObject({
  limit: z.number().int().min(TEST_QUEUE_MIN_LIMIT).max(TEST_QUEUE_MAX_LIMIT),
  // One extra slot that only a short run may take while every regular slot is in use.
  shortRunSlot: z.boolean(),
  // `running` includes the run in the extra slot (`shortRunning`); `available` counts regular slots only.
  running: count, shortRunning: count, queued: count, available: count,
  // False while the queue admits no further run, whatever `available` says. The reason stays internal.
  admissionAvailable: z.boolean(),
});

// Redacted with the controller's credential patterns, 4000 units a line and
// 15 KiB for all lines. Application output can still hold secrets.
const logs = z.strictObject({
  lines: z.array(z.string().max(4000)).max(TEST_RUN_LOGS_MAX_LIMIT)
    .refine(lines => new TextEncoder().encode(JSON.stringify(lines)).byteLength <= 16 * 1024),
  // Older or longer output is, or may be, missing from `lines`.
  truncated: z.boolean(),
});

const durationKeys = ["queueMs", "prepareMs", "processMs", "cleanupMs", "finalizationMs", "totalMs"] as const;
const populationKeys = ["completed_execution", "cancelled", "timed_out", "interrupted", "in_progress", "rejected", "other_incomplete"] as const;
const resourceStatuses = ["pending", "sampled", "partial", "unavailable", "unsupported", "legacy_unknown"] as const;
const resourceReasons = z.enum([
  "not_started", "legacy_unknown", "unsupported", "identity_unavailable", "identity_lost", "read_failed", "incomplete_scan",
  "membership_changed", "counter_gap", "no_cpu_interval", "inflight_discarded", "controller_interrupted", "process_churn", "group_exited",
]);
const keyed = <K extends string, T extends z.ZodType>(keys: readonly K[], value: T) =>
  z.strictObject(Object.fromEntries(keys.map(key => [key, value])) as Record<K, T>);
const nullableDuration = duration.nullable();

const resources = z.strictObject({
  version: z.literal(1), source: z.literal("linux_proc_process_group"), cpuNormalization: z.literal("one_core_100_percent"),
  coverage: z.literal("sampled_members_remaining_in_owned_pgid"), status: z.enum(resourceStatuses),
  intervalMs: count.nullable(), sampleCount: count, attemptCount: count, missingSampleCount: count, partialSampleCount: count,
  cpuIntervalCount: count, observedCpuWindowMs: duration, peakSampledRssBytes: count.nullable(),
  peakSampledCpuPercent: duration.nullable(), peakSampledProcessCount: count.nullable(),
  firstSampledAt: instant.nullable(), lastSampledAt: instant.nullable(), reasons: z.array(resourceReasons).max(14),
});
const telemetry = z.strictObject({
  version: z.literal(1), resources, availability: z.enum(["observed", "partial", "legacy_unknown"]),
  admittedAt: instant.nullable(), prepareFinishedAt: instant.nullable(), spawnedAt: instant.nullable(),
  exitedAt: instant.nullable(), stopRequestedAt: instant.nullable(), cleanupStartedAt: instant.nullable(),
  cleanupFinishedAt: instant.nullable(), finalizationStartedAt: instant.nullable(), finalizedAt: instant.nullable(),
  recoveredAt: instant.nullable(),
  durations: z.strictObject({ ...keyed(durationKeys, nullableDuration).shape, runnerWaitMs: z.null() }),
  termination: z.enum(["exit", "cancel", "timeout", "interruption", "spawn_error", "rejected", "unknown"]),
  cleanup,
});
/** The retained summary with the registration in place of the project. */
const summary = z.strictObject({
  version: z.literal(1), runId, registrationId, presetId: storedPresetId, worktreePath: historyPath,
  // Equality digests of the stored command and profile policy: never the
  // command, its arguments or an environment value.
  commandDigest: sha256, profileDigest: sha256,
  sourceIdentity: z.strictObject({ head: identity.nullable(), statusDigest: identity.nullable(), dirty: z.boolean().nullable() }),
  queuedAt: instant, startedAt: instant.nullable(), finishedAt: instant.nullable(), phase,
  processOutcome: processOutcome.nullable(), attribution, sourceReasonCodes: reasonCodes, exitCode, signal, telemetry,
});
const entry = z.strictObject({ summary, detailAvailable: z.boolean() });
const filter = z.strictObject({
  registrationId, from: instant, to: instant, presetId: storedPresetId.optional(), worktreePath: worktreePath.optional(),
  head: identity.optional(), statusDigest: identity.optional(), dirty: z.boolean().optional(),
  processOutcome: z.enum(["passed", "failed", "cancelled", "timed_out", "interrupted", "unknown"]).optional(),
  attribution: attribution.optional(), active: z.literal(true).optional(),
});
const coverage = z.strictObject({
  records: count, bytes: count, evicted: count, lastPrunedAt: instant.nullable(),
  oldestQueuedAt: instant.nullable(), newestQueuedAt: instant.nullable(),
  policy: z.strictObject({
    maxAgeMs: count, perProjectRecords: count, perProjectBytes: count, globalRecords: count, globalBytes: count,
    maxRecordBytes: count, pruneBatch: count,
  }),
  maintenancePending: z.boolean(), historicalCompleteness: z.literal("not_guaranteed"),
});
const order = z.literal("queuedAt_desc_runId_desc");
const history = z.strictObject({
  items: z.array(entry).max(TEST_RUN_HISTORY_MAX_LIMIT),
  nextCursor: z.string().min(1).max(2048).regex(/^[A-Za-z0-9_.-]+$/).nullable(), order,
  selection: z.strictObject({
    filter, scanned: count, scanLimit: count, scanLimitReached: z.boolean(), consistency: z.literal("live_keyset_not_snapshot"),
  }),
  coverage,
});
const statistic = z.strictObject({ medianMs: nullableDuration, p95Ms: nullableDuration, valid: count, missing: count, denominator: count });
const resourceStatistic = z.strictObject({
  median: duration.nullable(), p95: duration.nullable(), valid: count, missing: count, denominator: count,
  statuses: keyed(resourceStatuses, count), sampleCount: count, cpuIntervalCount: count,
});
const resourcePopulations = keyed(populationKeys, resourceStatistic);
const metrics = z.strictObject({
  selection: z.strictObject({ filter, scanned: count, scanLimit: count, truncated: z.boolean(), matched: count, order }),
  processOutcomes: keyed(["passed", "failed", "cancelled", "timed_out", "interrupted", "unknown"] as const, count),
  sourceAttributions: keyed(attribution.options, count),
  populations: keyed(populationKeys, z.strictObject({ count, durations: keyed(durationKeys, statistic) })),
  method: z.strictObject({
    median: z.literal("sorted_midpoint_mean"), p95: z.literal("nearest_rank_ceil_0.95_n"),
    missing: z.literal("excluded_not_zero"), population: z.literal("per_run_not_daily_percentiles"),
  }),
  resources: z.strictObject({
    cpu: z.strictObject({ metric: z.literal("peak_sampled_cpu_percent"), unit: z.literal("percent_one_core"), populations: resourcePopulations }),
    rss: z.strictObject({ metric: z.literal("peak_sampled_summed_rss"), unit: z.literal("bytes"), populations: resourcePopulations }),
    runnerWait: z.literal("unavailable"),
  }),
  coverage,
});
const signedDuration = z.number().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER).nullable();
const resourceComparison = z.strictObject({
  left: duration.nullable(), right: duration.nullable(), delta: signedDuration, interpretation: z.literal("descriptive_sampled_peaks_only"),
});
const population = z.enum(populationKeys);
const compare = z.strictObject({
  left: entry, right: entry,
  differences: z.strictObject({ source: z.boolean(), command: z.boolean(), profile: z.boolean(), preset: z.boolean(), worktree: z.boolean() }),
  timings: keyed(durationKeys, z.strictObject({ leftMs: nullableDuration, rightMs: nullableDuration, deltaMs: signedDuration })),
  populations: z.strictObject({ left: population, right: population }),
  // Fixed controller sentences, never data of either run.
  caveats: z.array(text(1200)).max(8),
  resources: z.strictObject({ cpu: resourceComparison, rss: resourceComparison, runnerWait: z.literal("unavailable") }),
});

const resolutionState = z.enum(["pending", "confirmed", "unresolved"]);
const resolutionReason = z.enum([
  "queued", "preparing", "running", "stop_in_progress", "finalizing", "finalized", "process_cleanup_unconfirmed",
  "preparation_cleanup_unconfirmed", "workspace_cleanup_failed", "finalization_not_durable", "ownership_lost_after_restart",
  "ownership_unknown", "cleanup_evidence_unavailable", "run_not_found",
]);
const stopEffect = z.enum(["cancel", "cleanup_retry", "join", "none"]);
const persistence = z.enum(["committed", "pending", "failed"]);
const nextStep = text(1200);
const durableRecord = z.strictObject({ write: persistence, phase: phase.nullable(), cleanup: cleanup.nullable(), finalizedAt: instant.nullable() });
const inspectRun = z.strictObject({
  runId, worktreePath, worktreeHead: identity.nullable(), presetId: storedPresetId, presetName: text(160), phase,
  queuedAt: instant, startedAt: instant.nullable(), finishedAt: instant.nullable(), exitCode, signal,
  telemetry: z.strictObject({
    availability: z.enum(["observed", "partial", "legacy_unknown"]),
    termination: z.enum(["exit", "cancel", "timeout", "interruption", "spawn_error", "rejected", "unknown"]),
    cleanup, spawnedAt: instant.nullable(), exitedAt: instant.nullable(), stopRequestedAt: instant.nullable(),
    cleanupFinishedAt: instant.nullable(), finalizedAt: instant.nullable(), recoveredAt: instant.nullable(),
  }).nullable(),
  source: z.strictObject({ attribution, processOutcome: processOutcome.nullable(), reasonCodes }),
  /** Grant `holder` (`claims:manage`): the coarse requester class, never an identifier. */
  requesterKind: z.enum(["installation", "human", "agent", "remote_worker", "controller", "other"]).optional(),
  /** Grant `config` (`config:read`). */
  command: z.strictObject({
    executable: text(501), args: z.array(text(501)).max(32), cwd: z.string().refine(isClaimWorktreePath),
  }).optional(),
  /** Grant `logs` (`logs:read`): bounded free error text. */
  error: text(501).nullable().optional(),
});
const auditRecord = z.strictObject({
  at: instant, event: z.enum(["test_run.admin_stop_requested", "test_run.admin_stop_result"]),
  requestId: z.string().regex(TEST_RUN_KEY_PATTERN),
  operator: z.strictObject({ kind: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/), uid: z.number().int().nonnegative().nullable(), user: text(64).nullable() }).nullable(),
  reason: text(200),
  action: z.enum(["cancel", "cleanup_retry", "join", "none", "undetermined"]).optional(),
  outcome: resolutionState.optional(),
  outcomeReason: z.union([resolutionReason, z.literal("stop_request_failed")]).optional(),
  phaseBefore: phase.nullable().optional(), phaseAfter: phase.nullable().optional(), cleanupAfter: cleanup.nullable().optional(),
  durablePhaseAfter: phase.nullable().optional(), persistenceAfter: persistence.nullable().optional(),
});
const inspect = z.strictObject({
  runId, registrationId, found: z.boolean(), run: inspectRun.nullable(),
  ownership: z.strictObject({
    processGroup: z.enum(["owned_live", "owned_exited", "not_owned"]), stopping: z.boolean(), preparing: z.boolean(),
    preparationActive: z.boolean(), preparationCleanupUnconfirmed: z.boolean(), finalizing: z.boolean(),
    queueClosed: z.boolean(), admissionBlockReason: code.nullable(),
  }).nullable(),
  durableRecord: durableRecord.nullable(),
  resolution: z.strictObject({ state: resolutionState, reason: resolutionReason, nextStep, stopEffect }),
  /** Grant `audit` (`runtime:administer`): the newest administration records of this run. */
  audit: z.array(auditRecord).max(10).optional(),
}).refine(value => value.found === (value.run !== null) && value.found === (value.ownership !== null)
  && value.found === (value.durableRecord !== null));
const adminStop = z.strictObject({
  requestId: z.string().regex(TEST_RUN_KEY_PATTERN), runId, registrationId,
  action: z.enum(["cancel", "cleanup_retry", "join", "none", "undetermined"]),
  outcome: resolutionState, reason: z.union([resolutionReason, z.literal("stop_request_failed")]), nextStep,
  waitedMs: z.number().int().nonnegative().max(600_000),
  before: z.strictObject({ phase, cleanup: cleanup.nullable() }).nullable(),
  after: z.strictObject({ phase, cleanup: cleanup.nullable() }).nullable(),
  durableRecord: durableRecord.nullable(),
});

const resultSchemas = {
  "test_run.enqueue": fullStatus,
  "test_run.read": status,
  "test_run.logs": logs,
  "test_run.cancel": fullStatus,
  "test_run.wait": z.strictObject({ changed: z.boolean(), status: compactStatus }),
  "test_run.history_list": history,
  "test_run.summary": entry,
  "test_run.metrics": metrics,
  "test_run.compare": compare,
  "test_run.lookup_intent": z.discriminatedUnion("outcome", [
    z.strictObject({ outcome: z.literal("found"), status: fullStatus }),
    // Neither answer is evidence of quiescence: no run, no cleanup, no absence.
    z.strictObject({ outcome: z.enum(["unavailable", "ambiguous"]), releaseSafe: z.literal(false) }),
  ]),
  "test_run.admin_inspect": inspect,
  "test_run.admin_stop": adminStop,
  "test_queue.read": queue,
  "test_queue.set": queue,
} satisfies Record<TestRunOperationId, z.ZodType>;

type TestRunResults = { [K in TestRunOperationId]: z.output<(typeof resultSchemas)[K]> };
export type TestRunResult<N extends TestRunOperationId> = TestRunResults[N];
export type TestRunFullStatus = z.output<typeof fullStatus>;
export type TestRunCompactStatus = z.output<typeof compactStatus>;
export type TestRunStatus = TestRunFullStatus | TestRunCompactStatus;
export type TestRunSummaryEntryDto = z.output<typeof entry>;
export type TestRunQueue = z.output<typeof queue>;

/** Gates of `test_run.admin_inspect` (dispositions 4.7), each decided at release. */
export interface TestRunInspectGrants {
  /** `claims:manage`: `run.requesterKind`. */
  readonly holder: boolean;
  /** `config:read`: `run.command`. */
  readonly config: boolean;
  /** `logs:read`: `run.error`. */
  readonly logs: boolean;
  /** `runtime:administer`: `audit`. */
  readonly audit: boolean;
}

export const TEST_RUN_RESULT_MAX_BYTES = 1024 * 1024;
const illFormed = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * A bounded plain-data snapshot: own enumerable data properties read once,
 * no getter, iterator or `toJSON`, at most eight levels below the root.
 */
function copyResult(raw: unknown): unknown {
  let remaining = 200_000;
  let units = TEST_RUN_RESULT_MAX_BYTES;
  const fail = () => new Error("malformed_result");
  const string = (value: string) => {
    units -= value.length;
    if (units < 0 || illFormed.test(value)) throw fail();
    return value;
  };
  const property = (object: object, key: string, depth: number): unknown => {
    const field = Object.getOwnPropertyDescriptor(object, key);
    if (!field?.enumerable || !("value" in field)) throw fail();
    return copy(field.value, depth + 1);
  };
  function copy(value: unknown, depth: number): unknown {
    if (--remaining < 0 || depth > 8) throw fail();
    if (value === null || typeof value === "boolean") return value;
    if (typeof value === "string") return string(value);
    if (typeof value === "number" && Number.isFinite(value)) return value === 0 ? 0 : value;
    if (typeof value !== "object") throw fail();
    const prototype: unknown = Object.getPrototypeOf(value);
    if (Array.isArray(value)) {
      if (prototype !== Array.prototype) throw fail();
      const length: unknown = Object.getOwnPropertyDescriptor(value, "length")?.value;
      if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0 || length > remaining) throw fail();
      if (Reflect.ownKeys(value).length !== length + 1) throw fail();
      const items: unknown[] = [];
      for (let index = 0; index < length; index++) items.push(property(value, String(index), depth));
      return items;
    }
    if (prototype !== Object.prototype && prototype !== null) throw fail();
    const keys = Reflect.ownKeys(value);
    if (keys.length > remaining) throw fail();
    const result = Object.create(null) as Record<string, unknown>;
    for (const key of keys) {
      if (typeof key !== "string" || key === "__proto__" || key === "toJSON") throw fail();
      result[string(key)] = property(value, key, depth);
    }
    return result;
  }
  return copy(raw, 0);
}

/** Return a fresh, allowlisted DTO. Callers match its target to their request. */
export function decodeTestRunResult<N extends TestRunOperationId>(name: N, raw: unknown): TestRunResult<N> {
  try {
    if (isTestRunOperationId(name)) {
      const schema: z.ZodType = resultSchemas[name];
      const result = schema.safeParse(copyResult(raw));
      if (result.success) {
        const json = JSON.stringify(result.data);
        if (new TextEncoder().encode(json).byteLength <= TEST_RUN_RESULT_MAX_BYTES) return JSON.parse(json) as TestRunResult<N>;
      }
    }
  } catch {
    // The error must never carry the result or a nested exception.
  }
  throw new Error("malformed_result");
}
