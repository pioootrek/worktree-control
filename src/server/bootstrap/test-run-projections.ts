import { createHash } from "node:crypto";
import type { TestQueueStatus, TestRunResources, TestRunSummary, TestRunTelemetry } from "@/shared/contracts";
import {
  decodeTestRunResult, type TestRunCompactStatus, type TestRunFullStatus, type TestRunInspectGrants, type TestRunResult,
} from "@/shared/contracts/test-run-results";
import type {
  TestHistoryCoverage, TestHistoryFilter, TestHistoryPage, TestMetrics, TestResourceStatistic, TestRunComparison, TestSummaryEntry,
} from "@/shared/contracts/verification-history";
import { boundedLogs } from "../modules/status";
import {
  emptyRunResources, nextStep, resolveRun, runOutputMayBeCut, type TestRunInspection, type TestRunOwnershipEvidence, type TestRunStopResult,
} from "../modules/verification";
import type { TestRunStatusRecord } from "../state-store";

/**
 * Release projections of the test-run operations (D3-7). Pure: no store,
 * no clock beyond `boundedLogs`, no authorization. Each builds its DTO field
 * by field from an internal record, never by spreading it, and returns the
 * `decodeTestRunResult` copy, so a value outside the closed schema is
 * `malformed_result` instead of a leak. The caller decides authority first,
 * maps the run's project to its registration and passes inspection grants.
 */

const CODE = /^[a-z][a-z0-9_]{0,63}$/;
const IDENTITY = /^[A-Za-z0-9._:+/=-]{1,128}$/;
const SIGNAL = /^[A-Z][A-Z0-9+-]{0,31}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

const identity = (value: string | null | undefined): string | null => typeof value === "string" && IDENTITY.test(value) ? value : null;
const signal = (value: string | null): string | null => value !== null && SIGNAL.test(value) ? value : null;
const reasonCodes = (codes: readonly string[]): string[] =>
  [...new Set(codes.map(code => CODE.test(code) ? code : "source_evidence_incomplete"))].slice(0, 12);
const nonNegative = (value: number | null | undefined): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
/** Bounded display text: controls become spaces, an overflow ends in an ellipsis. */
const bounded = (value: string, limit: number): string => {
  const clean = value.replace(CONTROL, " ");
  return clean.length > limit ? `${clean.slice(0, limit)}…` : clean;
};

/** The one-run release fact: confirmed cleanup and a durable terminal record. */
export function testRunReleaseSafe(evidence: TestRunOwnershipEvidence | null): boolean {
  return resolveRun(evidence).state === "confirmed";
}

export interface TestRunStatusSource {
  registrationId: string;
  /** The newest record: the owner's live snapshot when it holds one, else the stored status. */
  run: TestRunStatusRecord;
  /** `administrativeEvidence(runId)`; `null` never proves release. */
  evidence: TestRunOwnershipEvidence | null;
  /** The controller's wait epoch, so a restart invalidates every cursor. */
  epoch: string;
}

type CompactFields = Omit<TestRunCompactStatus, "view" | "cursor">;

function compactFields({ registrationId, run, evidence }: TestRunStatusSource): CompactFields {
  return {
    runId: run.id, registrationId, worktreePath: run.worktreePath, presetId: run.presetId, phase: run.phase,
    queuePosition: run.phase === "queued" ? run.queuePosition : null,
    queuedAt: run.queuedAt, startedAt: run.startedAt, finishedAt: run.finishedAt,
    exitCode: run.exitCode, errorCode: run.error ? "test_error" : null,
    releaseSafe: testRunReleaseSafe(evidence),
    source: { attribution: run.source.attribution, processOutcome: run.source.processOutcome },
  };
}

/**
 * The wait cursor: a digest of the compact view in a fixed field order and
 * of the epoch. Heads and reason codes are outside it; a change of phase,
 * position, outcome or release safety changes it.
 */
export function testRunStatusCursor(epoch: string, view: CompactFields): string {
  const ordered = [
    1, epoch, view.runId, view.registrationId, view.worktreePath, view.presetId, view.phase, view.queuePosition,
    view.queuedAt, view.startedAt, view.finishedAt, view.exitCode, view.errorCode, view.releaseSafe,
    view.source.attribution, view.source.processOutcome,
  ];
  return `t1.${createHash("sha256").update(JSON.stringify(ordered)).digest("base64url")}`;
}

export function testRunCompactStatus(source: TestRunStatusSource): TestRunCompactStatus {
  const fields = compactFields(source);
  const status: TestRunCompactStatus = { view: "compact", ...fields, cursor: testRunStatusCursor(source.epoch, fields) };
  return decodeTestRunResult("test_run.wait", { changed: false, status }).status;
}

export function testRunFullStatus(source: TestRunStatusSource): TestRunFullStatus {
  const fields = compactFields(source);
  const { run } = source;
  const status: TestRunFullStatus = {
    view: "full", ...fields, signal: signal(run.signal),
    source: {
      queuedHead: identity(run.source.enqueue?.head ?? run.worktreeHead),
      preflightHead: identity(run.source.preflight?.head), finishHead: identity(run.source.finish?.head),
      attribution: run.source.attribution, queueComparison: run.source.queueComparison,
      executionComparison: run.source.executionComparison, processOutcome: run.source.processOutcome,
      reasonCodes: reasonCodes(run.source.reasonCodes),
    },
    cursor: testRunStatusCursor(source.epoch, fields),
  };
  return decodeTestRunResult("test_run.enqueue", status);
}

/** `test_run.read`; `compact` selects the view a wait observes. */
export function testRunReadResult(source: TestRunStatusSource, compact: boolean): TestRunResult<"test_run.read"> {
  return compact ? testRunCompactStatus(source) : testRunFullStatus(source);
}

/** `test_run.wait`: `changed` compares the caller's cursor with the observation. */
export function testRunWaitResult(cursor: string, status: TestRunCompactStatus): TestRunResult<"test_run.wait"> {
  return decodeTestRunResult("test_run.wait", { changed: status.cursor !== cursor, status });
}

/** Only one exact stored match proves an outcome; neither refusal is evidence of quiescence. */
export function testRunLookupResult(found: TestRunFullStatus | "unavailable" | "ambiguous"): TestRunResult<"test_run.lookup_intent"> {
  return decodeTestRunResult("test_run.lookup_intent",
    typeof found === "string" ? { outcome: found, releaseSafe: false } : { outcome: "found", status: found });
}

/**
 * The controller's credential redaction, the newest `limit` lines and its byte
 * bound. The job owner keeps only the newest lines and cuts long ones, so a
 * full tail or a line of that length counts as `truncated` too.
 */
export function testRunLogsResult(lines: readonly string[], limit: number): TestRunResult<"test_run.logs"> {
  const bounded = boundedLogs(lines, limit, runOutputMayBeCut(lines));
  return decodeTestRunResult("test_run.logs", { lines: bounded.lines, truncated: bounded.truncated });
}

/** Counts and whether the queue takes work; never a run, a requester or the admission block reason. */
export function testQueueResult(status: TestQueueStatus, admissionAvailable: boolean): TestRunResult<"test_queue.read"> {
  const { limit, shortRunSlot = false, running, shortRunning = 0, queued } = status;
  return decodeTestRunResult("test_queue.read", {
    limit, shortRunSlot, running, shortRunning, queued, available: Math.max(0, limit - (running - shortRunning)),
    admissionAvailable,
  });
}

function resources(value: TestRunResources | undefined): TestRunResources {
  const r = value ?? emptyRunResources();
  return {
    version: r.version, source: r.source, cpuNormalization: r.cpuNormalization, coverage: r.coverage, status: r.status,
    intervalMs: r.intervalMs, sampleCount: r.sampleCount, attemptCount: r.attemptCount, missingSampleCount: r.missingSampleCount,
    partialSampleCount: r.partialSampleCount, cpuIntervalCount: r.cpuIntervalCount, observedCpuWindowMs: r.observedCpuWindowMs,
    peakSampledRssBytes: r.peakSampledRssBytes, peakSampledCpuPercent: nonNegative(r.peakSampledCpuPercent),
    peakSampledProcessCount: r.peakSampledProcessCount, firstSampledAt: r.firstSampledAt, lastSampledAt: r.lastSampledAt,
    reasons: [...new Set(r.reasons)],
  };
}

function telemetry(t: TestRunTelemetry): TestRunTelemetry {
  const d = t.durations;
  return {
    version: t.version, resources: resources(t.resources), availability: t.availability,
    admittedAt: t.admittedAt, prepareFinishedAt: t.prepareFinishedAt, spawnedAt: t.spawnedAt, exitedAt: t.exitedAt,
    stopRequestedAt: t.stopRequestedAt, cleanupStartedAt: t.cleanupStartedAt, cleanupFinishedAt: t.cleanupFinishedAt,
    finalizationStartedAt: t.finalizationStartedAt, finalizedAt: t.finalizedAt, recoveredAt: t.recoveredAt,
    durations: {
      queueMs: nonNegative(d.queueMs), prepareMs: nonNegative(d.prepareMs), processMs: nonNegative(d.processMs),
      cleanupMs: nonNegative(d.cleanupMs), finalizationMs: nonNegative(d.finalizationMs), totalMs: nonNegative(d.totalMs),
      runnerWaitMs: null,
    },
    termination: t.termination, cleanup: t.cleanup,
  };
}

function summary(registrationId: string, s: TestRunSummary) {
  return {
    version: s.version, runId: s.runId, registrationId, presetId: s.presetId, worktreePath: s.worktreePath,
    commandDigest: s.commandDigest, profileDigest: s.profileDigest,
    sourceIdentity: { head: identity(s.sourceIdentity.head), statusDigest: identity(s.sourceIdentity.statusDigest), dirty: s.sourceIdentity.dirty },
    queuedAt: s.queuedAt, startedAt: s.startedAt, finishedAt: s.finishedAt, phase: s.phase,
    processOutcome: s.processOutcome, attribution: s.attribution, sourceReasonCodes: reasonCodes(s.sourceReasonCodes),
    exitCode: s.exitCode, signal: signal(s.signal), telemetry: telemetry(s.telemetry),
  };
}

const entry = (registrationId: string, e: TestSummaryEntry) => ({ summary: summary(registrationId, e.summary), detailAvailable: e.detailAvailable });

/** `test_run.summary`, with the registration the caller addressed in place of the project. */
export function testRunSummaryResult(registrationId: string, value: TestSummaryEntry): TestRunResult<"test_run.summary"> {
  return decodeTestRunResult("test_run.summary", entry(registrationId, value));
}

function filter(registrationId: string, f: TestHistoryFilter) {
  return {
    registrationId, from: f.from, to: f.to,
    ...(f.presetId !== undefined ? { presetId: f.presetId } : {}), ...(f.worktreePath !== undefined ? { worktreePath: f.worktreePath } : {}),
    ...(f.head !== undefined ? { head: f.head } : {}), ...(f.statusDigest !== undefined ? { statusDigest: f.statusDigest } : {}),
    ...(f.dirty !== undefined ? { dirty: f.dirty } : {}), ...(f.processOutcome !== undefined ? { processOutcome: f.processOutcome } : {}),
    ...(f.attribution !== undefined ? { attribution: f.attribution } : {}), ...(f.active !== undefined ? { active: f.active } : {}),
  };
}

function coverage(c: TestHistoryCoverage) {
  const p = c.policy;
  return {
    records: c.records, bytes: c.bytes, evicted: c.evicted, lastPrunedAt: c.lastPrunedAt,
    oldestQueuedAt: c.oldestQueuedAt, newestQueuedAt: c.newestQueuedAt,
    policy: {
      maxAgeMs: p.maxAgeMs, perProjectRecords: p.perProjectRecords, perProjectBytes: p.perProjectBytes,
      globalRecords: p.globalRecords, globalBytes: p.globalBytes, maxRecordBytes: p.maxRecordBytes, pruneBatch: p.pruneBatch,
    },
    maintenancePending: c.maintenancePending, historicalCompleteness: c.historicalCompleteness,
  };
}

/** `test_run.history_list`: active runs appear with the summary written at enqueue. */
export function testRunHistoryResult(registrationId: string, page: TestHistoryPage): TestRunResult<"test_run.history_list"> {
  const s = page.selection;
  return decodeTestRunResult("test_run.history_list", {
    items: page.items.map(item => entry(registrationId, item)), nextCursor: page.nextCursor, order: page.order,
    selection: { filter: filter(registrationId, s.filter), scanned: s.scanned, scanLimit: s.scanLimit,
      scanLimitReached: s.scanLimitReached, consistency: s.consistency },
    coverage: coverage(page.coverage),
  });
}

const POPULATIONS = ["completed_execution", "cancelled", "timed_out", "interrupted", "in_progress", "rejected", "other_incomplete"] as const;
const DURATIONS = ["queueMs", "prepareMs", "processMs", "cleanupMs", "finalizationMs", "totalMs"] as const;
const RESOURCE_STATUSES = ["pending", "sampled", "partial", "unavailable", "unsupported", "legacy_unknown"] as const;
const map = <K extends string, T>(keys: readonly K[], value: (key: K) => T) =>
  Object.fromEntries(keys.map(key => [key, value(key)])) as Record<K, T>;

function resourceStatistic(s: TestResourceStatistic) {
  return {
    median: nonNegative(s.median), p95: nonNegative(s.p95), valid: s.valid, missing: s.missing, denominator: s.denominator,
    statuses: map(RESOURCE_STATUSES, key => s.statuses[key]), sampleCount: s.sampleCount, cpuIntervalCount: s.cpuIntervalCount,
  };
}

export function testRunMetricsResult(registrationId: string, m: TestMetrics): TestRunResult<"test_run.metrics"> {
  const s = m.selection;
  return decodeTestRunResult("test_run.metrics", {
    selection: { filter: filter(registrationId, s.filter), scanned: s.scanned, scanLimit: s.scanLimit, truncated: s.truncated, matched: s.matched, order: s.order },
    processOutcomes: map(["passed", "failed", "cancelled", "timed_out", "interrupted", "unknown"] as const, key => m.processOutcomes[key]),
    sourceAttributions: map(["pending", "observed_match", "changed", "uncertain", "legacy_unknown"] as const, key => m.sourceAttributions[key]),
    populations: map(POPULATIONS, key => ({
      count: m.populations[key].count,
      durations: map(DURATIONS, d => {
        const stat = m.populations[key].durations[d];
        return { medianMs: nonNegative(stat.medianMs), p95Ms: nonNegative(stat.p95Ms), valid: stat.valid, missing: stat.missing, denominator: stat.denominator };
      }),
    })),
    method: { median: m.method.median, p95: m.method.p95, missing: m.method.missing, population: m.method.population },
    resources: {
      cpu: { metric: m.resources.cpu.metric, unit: m.resources.cpu.unit, populations: map(POPULATIONS, key => resourceStatistic(m.resources.cpu.populations[key])) },
      rss: { metric: m.resources.rss.metric, unit: m.resources.rss.unit, populations: map(POPULATIONS, key => resourceStatistic(m.resources.rss.populations[key])) },
      runnerWait: m.resources.runnerWait,
    },
    coverage: coverage(m.coverage),
  });
}

/** Each side names the registration through which the caller was authorized to read it. */
export function testRunComparisonResult(left: string, right: string, c: TestRunComparison): TestRunResult<"test_run.compare"> {
  const resource = (r: TestRunComparison["resources"]["cpu"]) => ({ left: r.left, right: r.right, delta: r.delta, interpretation: r.interpretation });
  return decodeTestRunResult("test_run.compare", {
    left: entry(left, c.left), right: entry(right, c.right),
    differences: { source: c.differences.source, command: c.differences.command, profile: c.differences.profile,
      preset: c.differences.preset, worktree: c.differences.worktree },
    timings: map(DURATIONS, key => ({ leftMs: c.timings[key].leftMs, rightMs: c.timings[key].rightMs, deltaMs: c.timings[key].deltaMs })),
    populations: { left: c.populations.left, right: c.populations.right },
    caveats: [...c.caveats],
    resources: { cpu: resource(c.resources.cpu), rss: resource(c.resources.rss), runnerWait: c.resources.runnerWait },
  });
}

/** Grants of a caller without any gated permission. */
export const NO_TEST_RUN_INSPECT_GRANTS: TestRunInspectGrants = Object.freeze({ holder: false, config: false, logs: false, audit: false });

/**
 * `test_run.admin_inspect` (dispositions 4.7): ownership, persistence and
 * resolution evidence for every `tests:read` holder. Requester class, the
 * command, error text and audit appear only under their grants.
 */
export function testRunInspectResult(registrationId: string, inspection: TestRunInspection, grants: TestRunInspectGrants): TestRunResult<"test_run.admin_inspect"> {
  const run = inspection.run;
  const o = inspection.ownership;
  const d = inspection.durableRecord;
  const t = run?.telemetry ?? null;
  return decodeTestRunResult("test_run.admin_inspect", {
    runId: inspection.runId, registrationId, found: inspection.found,
    run: run ? {
      runId: run.id, worktreePath: run.worktreePath, worktreeHead: identity(run.worktreeHead), presetId: run.presetId,
      presetName: bounded(run.presetName, 159), phase: run.phase, queuedAt: run.queuedAt, startedAt: run.startedAt,
      finishedAt: run.finishedAt, exitCode: run.exitCode, signal: signal(run.signal),
      telemetry: t ? {
        availability: t.availability, termination: t.termination, cleanup: t.cleanup, spawnedAt: t.spawnedAt, exitedAt: t.exitedAt,
        stopRequestedAt: t.stopRequestedAt, cleanupFinishedAt: t.cleanupFinishedAt, finalizedAt: t.finalizedAt, recoveredAt: t.recoveredAt,
      } : null,
      source: { attribution: run.source.attribution, processOutcome: run.source.processOutcome, reasonCodes: reasonCodes(run.source.reasonCodes) },
      ...(grants.holder ? { requesterKind: run.requesterKind } : {}),
      ...(grants.config ? { command: {
        executable: bounded(run.command.executable, 500), args: run.command.args.slice(0, 32).map(arg => bounded(arg, 500)), cwd: run.command.cwd,
      } } : {}),
      ...(grants.logs ? { error: run.error === null ? null : bounded(run.error, 500) } : {}),
    } : null,
    ownership: o ? {
      processGroup: o.processGroup, stopping: o.stopping, preparing: o.preparing, preparationActive: o.preparationActive,
      preparationCleanupUnconfirmed: o.preparationCleanupUnconfirmed, finalizing: o.finalizing, queueClosed: o.queueClosed,
      admissionBlockReason: o.admissionBlockReason === null ? null : CODE.test(o.admissionBlockReason) ? o.admissionBlockReason : "admission_blocked",
    } : null,
    durableRecord: d ? { write: d.write, phase: d.phase, cleanup: d.cleanup, finalizedAt: d.finalizedAt } : null,
    resolution: {
      state: inspection.resolution.state, reason: inspection.resolution.reason,
      nextStep: nextStep(inspection.resolution.reason, inspection.runId), stopEffect: inspection.resolution.stopEffect,
    },
    ...(grants.audit ? { audit: inspection.audit.slice(0, 10).map(record => ({
      at: record.at, event: record.event, requestId: record.requestId,
      operator: record.operator ? {
        kind: record.operator.kind, uid: record.operator.uid, user: record.operator.user === null ? null : bounded(record.operator.user, 63),
      } : null,
      reason: bounded(record.reason, 199),
      ...(record.action !== undefined ? { action: record.action } : {}),
      ...(record.outcome !== undefined ? { outcome: record.outcome } : {}),
      ...(record.outcomeReason !== undefined ? { outcomeReason: record.outcomeReason } : {}),
      ...(record.phaseBefore !== undefined ? { phaseBefore: record.phaseBefore } : {}),
      ...(record.phaseAfter !== undefined ? { phaseAfter: record.phaseAfter } : {}),
      ...(record.cleanupAfter !== undefined ? { cleanupAfter: record.cleanupAfter } : {}),
      ...(record.durablePhaseAfter !== undefined ? { durablePhaseAfter: record.durablePhaseAfter } : {}),
      ...(record.persistenceAfter !== undefined ? { persistenceAfter: record.persistenceAfter } : {}),
    })) } : {}),
  });
}

const STOP_FAILED = "The controller refused or failed the stop request. Inspect the run with test_run.admin_inspect before retrying.";

/**
 * `test_run.admin_stop`: the typed outcome and phases only. No command and
 * no failure text: the next step is fixed for every reason, so a caller with
 * `runtime:administer` alone learns nothing that `config:read` or
 * `logs:read` gates.
 */
export function testRunAdminStopResult(registrationId: string, result: TestRunStopResult): TestRunResult<"test_run.admin_stop"> {
  const d = result.durableRecord;
  return decodeTestRunResult("test_run.admin_stop", {
    requestId: result.requestId, runId: result.runId, registrationId, action: result.action, outcome: result.outcome,
    reason: result.reason, nextStep: result.reason === "stop_request_failed" ? STOP_FAILED : nextStep(result.reason, result.runId),
    waitedMs: Math.min(600_000, Math.max(0, Math.round(result.waitedMs))),
    before: result.before ? { phase: result.before.phase, cleanup: cleanupCode(result.before.cleanup) } : null,
    after: result.run ? { phase: result.run.phase, cleanup: result.run.telemetry?.cleanup ?? null } : null,
    durableRecord: d ? { write: d.write, phase: d.phase, cleanup: d.cleanup, finalizedAt: d.finalizedAt } : null,
  });
}

const CLEANUP = new Set(["unknown", "pending", "confirmed", "failed", "not_required"]);
function cleanupCode(value: string | null): TestRunTelemetry["cleanup"] | null {
  return value !== null && CLEANUP.has(value) ? value as TestRunTelemetry["cleanup"] : null;
}
