import { pilotSummary } from "../../src/features/telemetry/telemetry-fixtures.test-support";
import type { TelemetryEntry, TelemetryMetrics, TelemetryPage, TelemetrySummary } from "../../src/features/telemetry/telemetry-types";
import {
  isTestRunOperationId, parseTestRunInput, testRunMutationIds, type TestRunInput, type TestRunOperationId,
} from "../../src/shared/contracts/test-run-operations";
import { decodeTestRunResult, type TestRunQueue } from "../../src/shared/contracts/test-run-results";

/**
 * The fixture's test-run store (D3-7). The fixture keeps runs on its own snapshot (`testRuns`) and the queue on its
 * dashboard (`testQueue`) and answers the dashboard's eleven `test_run.*` and `test_queue.*` operations from them as the runner decides them (`bootstrap/test-runs.ts`, `test-job-manager.ts`):
 *
 * - an enqueue and a cancellation carry an idempotency key and the tab's coordination handle; the queue limit carries
 *   no key; a read carries neither a key nor a need for a handle;
 * - the session that enqueued a run alone may cancel it (`forbidden`/`not_originating_session`), and a run that
 *   ended refuses (`conflict`/`run_terminal`);
 * - an administrative stop carries a key, needs no handle, ends any session's active run with its cleanup confirmed
 *   and answers the key as its request ID; a run that ended answers a confirmed stop without effect;
 * - an enqueue checks the claim slot: another session's claim refuses (`claim_held`), the page's own claim must be
 *   named exactly by `reservationId` and pin the same worktree;
 * - status, logs and summaries are separate answers: a status carries no output, and logs come only from
 *   `test_run.logs`;
 * - history and metrics select runs by their exact filters and by the window, `from <= queuedAt <= to`, as the
 *   controller does. Stored runs are stamped an hour before the fixture loaded, inside every window the page reads;
 *   a run the fixture enqueues or cancels is stamped by the controller's clock, which runs a second ahead of the
 *   browser's (`CONTROLLER_LEAD_MS`), so a window that ends at the browser's current second misses it.
 *
 * Every answer is checked with the shared result decoder before delivery; an answer the decoder refuses is reported
 * as a problem. Everything is synthetic.
 */

/** A run as the fixture stores it: the released summary plus what only the status and the logs release. */
export interface FixtureTestRun extends TelemetrySummary {
  /** Output lines, released by `test_run.logs` alone. */
  logs: string[];
  queuePosition: number | null;
  detailAvailable: boolean;
  /** The coordination handle that enqueued the run; `null` for a run of another session. */
  origin: string | null;
}

export type FixtureTestQueue = Pick<TestRunQueue, "limit" | "running" | "queued"> & Partial<Pick<TestRunQueue, "shortRunSlot" | "shortRunning">> & { /** Absent means the queue takes work. */ admissionAvailable?: boolean };

const WORKTREE = "/fixture/web";
/** The start of the minute an hour before this module loaded: what every stored run's times count from. */
const BASE = Math.floor(Date.now() / 60_000) * 60_000 - 3_600_000;
/** A stored run's time, `offsetMs` after the fixture's base. */
export const fixtureRunTime = (offsetMs = 0) => new Date(BASE + offsetMs).toISOString();
const NOW = fixtureRunTime();
/** How far the fixture controller's clock runs ahead of the browser's (the real clock in an unclocked page). */
export const CONTROLLER_LEAD_MS = 1_000;
const controllerNow = () => new Date(Date.now() + CONTROLLER_LEAD_MS).toISOString();

/** A run ID of the fixture, numbered, in the runner's grammar (a version 4 UUID). */
export const fixtureRunId = (n: number) => `7e570000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** A finished, passed run of the default `web` registration; telemetry is the pilot's, which no assertion reads. */
export function testRunFixture(overrides: Partial<FixtureTestRun> = {}): FixtureTestRun {
  const { registrationId: _pilot, ...summary } = pilotSummary({
    runId: fixtureRunId(1), presetId: "node:test", worktreePath: WORKTREE,
    sourceIdentity: { head: "abcdef123456", statusDigest: "clean", dirty: false },
    queuedAt: NOW, startedAt: NOW, finishedAt: fixtureRunTime(10_000),
    phase: "passed", processOutcome: "passed", attribution: "uncertain", sourceReasonCodes: ["dirty_source"], exitCode: 0, signal: null,
  });
  return { ...summary, registrationId: "web", logs: ["fixture result output"], queuePosition: null, detailAvailable: true, origin: null, ...overrides };
}

const active = (run: Pick<FixtureTestRun, "phase">) => run.phase === "queued" || run.phase === "running";

export function summaryOf(run: FixtureTestRun): TelemetrySummary {
  const { logs: _logs, queuePosition: _position, detailAvailable: _detail, origin: _origin, ...summary } = run;
  return structuredClone(summary);
}
export const entryOf = (run: FixtureTestRun): TelemetryEntry => ({ summary: summaryOf(run), detailAvailable: run.detailAvailable });

/** The full or compact status of a run: never its output. */
export function statusOf(run: FixtureTestRun, compact = false) {
  const head = run.sourceIdentity.head;
  const base = {
    runId: run.runId, registrationId: run.registrationId, worktreePath: run.worktreePath, presetId: run.presetId, phase: run.phase,
    queuePosition: run.phase === "queued" ? run.queuePosition ?? 1 : null, queuedAt: run.queuedAt, startedAt: run.startedAt, finishedAt: run.finishedAt,
    exitCode: run.exitCode, errorCode: run.phase === "failed" && run.exitCode === null ? "test_error" as const : null,
    releaseSafe: !active(run), cursor: `fixture.${run.phase}`,
  };
  if (compact) return { view: "compact" as const, ...base, source: { attribution: run.attribution, processOutcome: run.processOutcome } };
  return {
    view: "full" as const, ...base, signal: run.signal,
    source: {
      queuedHead: head, preflightHead: run.startedAt ? head : null, finishHead: active(run) ? null : head,
      attribution: run.attribution, queueComparison: "unknown" as const, executionComparison: "unknown" as const,
      processOutcome: run.processOutcome, reasonCodes: run.sourceReasonCodes,
    },
  };
}

/** Retention coverage of a synthetic store. */
export const fixtureCoverage = (runs: readonly Pick<TelemetrySummary, "queuedAt">[] = []): TelemetryPage["coverage"] => {
  const times = runs.map(run => run.queuedAt).sort();
  return {
    records: runs.length, bytes: runs.length * 1400, evicted: 0, lastPrunedAt: null, oldestQueuedAt: times[0] ?? null, newestQueuedAt: times.at(-1) ?? null,
    policy: { maxAgeMs: 2_592_000_000, perProjectRecords: 5000, perProjectBytes: 16_777_216, globalRecords: 50_000, globalBytes: 134_217_728, maxRecordBytes: 8192, pruneBatch: 64 },
    maintenancePending: false, historicalCompleteness: "not_guaranteed",
  };
};

type HistoryFilter = TelemetryPage["selection"]["filter"];
const filterOf = (input: HistoryFilter & { limit?: number; cursor?: string }): HistoryFilter => {
  const { limit: _limit, cursor: _cursor, ...filter } = input;
  return filter;
};

/** One page of history in the runner's order. */
export function historyPage(entries: readonly TelemetryEntry[], filter: HistoryFilter, nextCursor: string | null = null, scanned = entries.length, coverage = fixtureCoverage(entries.map(entry => entry.summary))): TelemetryPage {
  return {
    items: [...entries], nextCursor, order: "queuedAt_desc_runId_desc", coverage,
    selection: { filter, scanned, scanLimit: 1000, scanLimitReached: false, consistency: "live_keyset_not_snapshot" },
  };
}

function stat(values: number[], denominator: number) {
  const sorted = [...values].sort((a, b) => a - b), n = sorted.length;
  return { medianMs: n ? sorted[Math.floor((n - 1) / 2)] / 2 + sorted[Math.floor(n / 2)] / 2 : null, p95Ms: n ? sorted[Math.ceil(0.95 * n) - 1] : null, valid: n, missing: denominator - n, denominator };
}
type Population = keyof TelemetryMetrics["populations"];
const POPULATIONS: Population[] = ["completed_execution", "cancelled", "timed_out", "interrupted", "in_progress", "rejected", "other_incomplete"];

/** Metrics computed from the given summaries with the runner's published method. */
export function metricsFor(entries: readonly TelemetryEntry[], filter: HistoryFilter, matchedOverride?: number, coverage = fixtureCoverage(entries.map(entry => entry.summary))): TelemetryMetrics {
  const populations = {} as TelemetryMetrics["populations"];
  const resourcePopulations = { cpu: {} as TelemetryMetrics["resources"]["cpu"]["populations"], rss: {} as TelemetryMetrics["resources"]["rss"]["populations"] };
  const population = (s: TelemetrySummary): Population => s.telemetry.availability === "legacy_unknown" ? "other_incomplete"
    : s.phase === "passed" || s.phase === "failed" ? "completed_execution" : s.phase === "queued" || s.phase === "running" ? "in_progress" : s.phase;
  for (const name of POPULATIONS) {
    const group = entries.map(entry => entry.summary).filter(s => population(s) === name);
    const durations = {} as TelemetryMetrics["populations"][Population]["durations"];
    for (const key of ["queueMs", "prepareMs", "processMs", "cleanupMs", "finalizationMs", "totalMs"] as const) durations[key] = stat(group.flatMap(s => s.telemetry.durations[key] ?? []), group.length);
    populations[name] = { count: group.length, durations };
    for (const [kind, field] of [["cpu", "peakSampledCpuPercent"], ["rss", "peakSampledRssBytes"]] as const) {
      const values = group.flatMap(s => s.telemetry.resources[field] ?? []);
      const base = stat(values, group.length);
      const statuses = { pending: 0, sampled: 0, partial: 0, unavailable: 0, unsupported: 0, legacy_unknown: 0 };
      for (const s of group) statuses[s.telemetry.resources.status]++;
      resourcePopulations[kind][name] = {
        median: base.medianMs, p95: base.p95Ms, valid: base.valid, missing: base.missing, denominator: base.denominator, statuses,
        sampleCount: group.reduce((sum, s) => sum + s.telemetry.resources.sampleCount, 0), cpuIntervalCount: group.reduce((sum, s) => sum + s.telemetry.resources.cpuIntervalCount, 0),
      };
    }
  }
  const processOutcomes = { passed: 0, failed: 0, cancelled: 0, timed_out: 0, interrupted: 0, unknown: 0 };
  const sourceAttributions = { pending: 0, observed_match: 0, changed: 0, uncertain: 0, legacy_unknown: 0 };
  for (const { summary } of entries) { processOutcomes[summary.processOutcome ?? "unknown"]++; sourceAttributions[summary.attribution]++; }
  return {
    selection: { filter, scanned: entries.length + 2, scanLimit: 5000, truncated: false, matched: matchedOverride ?? entries.length, order: "queuedAt_desc_runId_desc" },
    processOutcomes, sourceAttributions, populations,
    method: { median: "sorted_midpoint_mean", p95: "nearest_rank_ceil_0.95_n", missing: "excluded_not_zero", population: "per_run_not_daily_percentiles" },
    resources: { cpu: { metric: "peak_sampled_cpu_percent", unit: "percent_one_core", populations: resourcePopulations.cpu }, rss: { metric: "peak_sampled_summed_rss", unit: "bytes", populations: resourcePopulations.rss }, runnerWait: "unavailable" },
    coverage,
  };
}

/** The operations the dashboard sends. */
export const DASHBOARD_TEST_OPERATIONS = [
  "test_run.enqueue", "test_run.cancel", "test_run.admin_stop", "test_queue.set", "test_run.read", "test_run.logs", "test_run.summary",
  "test_run.history_list", "test_run.metrics", "test_run.compare", "test_queue.read",
] as const satisfies readonly TestRunOperationId[];
export type DashboardTestOperation = (typeof DASHBOARD_TEST_OPERATIONS)[number];
export const isTestRunOperation = (operation: string): operation is TestRunOperationId => isTestRunOperationId(operation);
export const isTestRunMutation = (operation: string) => (testRunMutationIds as readonly string[]).includes(operation);
/** Writes that carry an idempotency key; `test_queue.set` carries none. */
export const isKeyedTestRunWrite = (operation: string) => operation === "test_run.enqueue" || operation === "test_run.cancel" || operation === "test_run.admin_stop";
/** Writes acting for the run's originating coordination session; an administrative stop acts under its permission. */
const isSessionBoundTestRunWrite = (operation: string) => operation === "test_run.enqueue" || operation === "test_run.cancel";

export interface Refusal { status: number; json: unknown }
const refusal = (category: string, status: number, reason: string, effect: string | null = "not_started"): Refusal =>
  ({ status, json: { error: { category, status, reason, retry: "none", effect } } });

export interface TestRunContext {
  snapshots: Array<{ project: { id: string }; testRuns: FixtureTestRun[]; testPresets: Array<{ worktreePath: string; presets: Array<{ id: string }> }>; worktrees: Array<{ path: string; head: string | null; dirty?: boolean | null }> }>;
  queue: FixtureTestQueue;
  /** The registration's claim as the registry holds it. */
  claim: (registrationId: string) => { relation: "own" | "other"; claimId: string; worktreePath: string } | undefined;
  /** Registrations the registry does not list: every operation on them is refused as absent. */
  unlisted: ReadonlySet<string>;
  /** The coordination handle of the request. */
  coordination: string | null;
  /** The request's key: an administrative stop answers it as its audit request ID. */
  idempotencyKey?: string | null;
  /** Numbers new run IDs. */
  clock: { runs: number };
}

/**
 * The runner's checks of one test-run request before any effect: a key on exactly the keyed writes (the fixture asks
 * one of an administrative stop too, which the dashboard always sends), the tab's coordination handle on an enqueue
 * and a cancellation, and an input the shared parser accepts. `problem` names a request outside the
 * contract, which the fixture records as an error; `refusal` is then the runner's answer.
 */
export function admitTestRun(operation: TestRunOperationId, rawInput: unknown, idempotencyKey: string | null, coordination: string | null):
  { input: TestRunInput<TestRunOperationId> } | { refusal: Refusal; problem: string } {
  const keyed = isKeyedTestRunWrite(operation);
  const effect = isTestRunMutation(operation) ? "not_started" : null;
  if (typeof rawInput === "object" && rawInput !== null && Object.hasOwn(rawInput, "idempotencyKey")) {
    return { refusal: refusal("invalid_request", 400, "invalid_input", effect), problem: `Test operation ${operation} carried the key in its body` };
  }
  if (keyed ? idempotencyKey === null || !/^[A-Za-z0-9._:-]{1,128}$/.test(idempotencyKey) : idempotencyKey !== null) {
    return { refusal: refusal("invalid_request", 400, keyed ? "idempotency_key_required" : "invalid_input", effect), problem: `Test operation ${operation} ${keyed ? "without a valid" : "with an"} Idempotency-Key` };
  }
  if (isSessionBoundTestRunWrite(operation) && coordination === null) {
    return { refusal: refusal("forbidden", 403, "coordination_required"), problem: `Test operation ${operation} sent without the tab's coordination handle` };
  }
  try { return { input: parseTestRunInput(operation, rawInput) }; } catch {
    return { refusal: refusal("invalid_request", 400, "invalid_input", effect), problem: `Test operation ${operation} input refused by the contract ${JSON.stringify(rawInput).slice(0, 512)}` };
  }
}

/**
 * Decides one admitted test-run operation over `context`, then checks the answer with the shared result decoder: an
 * answer it refuses becomes a `problem` and a 503.
 */
export function decideTestRun(operation: TestRunOperationId, input: TestRunInput<TestRunOperationId>, context: TestRunContext): Refusal & { problem?: string } {
  const answer = decide(operation, input, context);
  if (answer.status !== 200) return answer;
  try { return { status: 200, json: decodeTestRunResult(operation, answer.json) }; } catch {
    return { ...refusal("unavailable", 503, "invalid_fixture_answer", null), problem: `Fixture answer of ${operation} refused by the result decoder ${JSON.stringify(answer.json).slice(0, 512)}` };
  }
}

function decide(operation: TestRunOperationId, input: TestRunInput<TestRunOperationId>, context: TestRunContext): Refusal {
  const ok = (json: unknown): Refusal => ({ status: 200, json });
  const missing = () => refusal("not_found", 404, "resource_not_found", operation === "test_run.cancel" || operation === "test_run.admin_stop" ? "not_started" : null);
  const snapshotOf = (registrationId: string) => context.unlisted.has(registrationId) ? undefined : context.snapshots.find(snapshot => snapshot.project.id === registrationId);
  // A run belongs to the snapshot that holds it: a snapshot a test cloned keeps its runs under its own ID.
  const owned = (run: FixtureTestRun, registrationId: string): FixtureTestRun => run.registrationId === registrationId ? run : { ...run, registrationId };
  const found = (runId: string) => {
    for (const snapshot of context.snapshots) {
      if (context.unlisted.has(snapshot.project.id)) continue;
      const run = snapshot.testRuns.find(candidate => candidate.runId === runId);
      if (run) return { run, registrationId: snapshot.project.id };
    }
    return undefined;
  };
  const runOf = (runId: string) => {
    const hit = found(runId);
    return hit ? owned(hit.run, hit.registrationId) : undefined;
  };
  const queue = (): TestRunQueue => {
    const runs = context.snapshots.flatMap(snapshot => snapshot.testRuns);
    const running = Math.max(context.queue.running, runs.filter(run => run.phase === "running").length);
    const queued = Math.max(context.queue.queued, runs.filter(run => run.phase === "queued").length);
    const { limit, shortRunSlot = false, shortRunning = 0 } = context.queue;
    return { limit, shortRunSlot, running, shortRunning, queued, available: Math.max(0, limit - (running - shortRunning)), admissionAvailable: context.queue.admissionAvailable ?? true };
  };
  switch (operation) {
    case "test_queue.read": return ok(queue());
    case "test_queue.set": {
      const { limit, shortRunSlot } = input as TestRunInput<"test_queue.set">;
      context.queue.limit = limit;
      if (shortRunSlot !== undefined) context.queue.shortRunSlot = shortRunSlot;
      return ok(queue());
    }
    case "test_run.read": {
      const { runId, compact } = input as TestRunInput<"test_run.read">;
      const run = runOf(runId);
      return run ? ok(statusOf(run, compact)) : missing();
    }
    case "test_run.logs": {
      const { runId, limit } = input as TestRunInput<"test_run.logs">;
      const run = runOf(runId);
      return run ? ok({ lines: run.logs.slice(-limit), truncated: run.logs.length > limit || run.logs.length >= 200 }) : missing();
    }
    case "test_run.summary": {
      const run = runOf((input as TestRunInput<"test_run.summary">).runId);
      return run && !active(run) ? ok(entryOf(run)) : missing();
    }
    case "test_run.history_list": case "test_run.metrics": {
      const request = input as TestRunInput<"test_run.history_list">;
      const snapshot = snapshotOf(request.registrationId);
      if (!snapshot) return missing();
      const filter = filterOf(request as HistoryFilter);
      const from = Date.parse(request.from), to = Date.parse(request.to);
      const selected = snapshot.testRuns.filter(run => from <= Date.parse(run.queuedAt) && Date.parse(run.queuedAt) <= to
        && (!request.presetId || run.presetId === request.presetId)
        && (!request.worktreePath || run.worktreePath === request.worktreePath)
        && (!request.processOutcome || (run.processOutcome ?? "unknown") === request.processOutcome)
        && (!request.attribution || run.attribution === request.attribution)
        && (!request.active || active(run)))
        .sort((a, b) => b.queuedAt.localeCompare(a.queuedAt) || b.runId.localeCompare(a.runId));
      const entries = selected.map(run => entryOf(owned(run, snapshot.project.id)));
      if (operation === "test_run.metrics") return ok(metricsFor(entries, filter));
      const offset = request.cursor ? Number(request.cursor.slice("page.".length)) || 0 : 0;
      const limit = request.limit ?? 25;
      const page = entries.slice(offset, offset + limit);
      const next = offset + limit < entries.length ? `page.${offset + limit}` : null;
      return ok(historyPage(page, filter, next, entries.length, fixtureCoverage(snapshot.testRuns)));
    }
    case "test_run.compare": {
      const { leftRunId, rightRunId } = input as TestRunInput<"test_run.compare">;
      const left = runOf(leftRunId), right = runOf(rightRunId);
      if (!left || !right) return missing();
      const timing = (key: keyof TelemetrySummary["telemetry"]["durations"]) => {
        const l = left.telemetry.durations[key] ?? null, r = right.telemetry.durations[key] ?? null;
        return { leftMs: l, rightMs: r, deltaMs: l === null || r === null ? null : r - l };
      };
      const resource = (field: "peakSampledCpuPercent" | "peakSampledRssBytes") => {
        const l = left.telemetry.resources[field], r = right.telemetry.resources[field];
        return { left: l, right: r, delta: l === null || r === null ? null : r - l, interpretation: "descriptive_sampled_peaks_only" as const };
      };
      return ok({
        left: entryOf(left), right: entryOf(right),
        differences: { source: left.sourceIdentity.head !== right.sourceIdentity.head, command: left.commandDigest !== right.commandDigest, profile: left.profileDigest !== right.profileDigest, preset: left.presetId !== right.presetId, worktree: left.worktreePath !== right.worktreePath },
        timings: { queueMs: timing("queueMs"), prepareMs: timing("prepareMs"), processMs: timing("processMs"), cleanupMs: timing("cleanupMs"), finalizationMs: timing("finalizationMs"), totalMs: timing("totalMs") },
        populations: { left: "completed_execution", right: "completed_execution" },
        caveats: ["Git identities do not prove identical files, environment, tools or external services; matching runs do not prove unnecessary duplication or flakiness."],
        resources: { cpu: resource("peakSampledCpuPercent"), rss: resource("peakSampledRssBytes"), runnerWait: "unavailable" },
      });
    }
    case "test_run.cancel": {
      const hit = found((input as TestRunInput<"test_run.cancel">).runId);
      if (!hit) return missing();
      const run = hit.run;
      if (run.origin === null || run.origin !== context.coordination) return refusal("forbidden", 403, "not_originating_session");
      if (!active(run)) return refusal("conflict", 409, "run_terminal");
      run.phase = "cancelled";
      run.processOutcome = run.startedAt ? "cancelled" : null;
      run.finishedAt = controllerNow();
      run.queuePosition = null;
      return ok(statusOf(owned(run, hit.registrationId)));
    }
    case "test_run.admin_stop": {
      // Any session's run: the permission was decided by the caller. An active run is stopped and its cleanup
      // confirmed at once; an ended one needs no stop. A test overrides the answer for a pending or unresolved stop.
      const hit = found((input as TestRunInput<"test_run.admin_stop">).runId);
      if (!hit) return missing();
      const run = hit.run;
      const before = { phase: run.phase, cleanup: active(run) ? "pending" as const : "confirmed" as const };
      const stopped = active(run);
      if (stopped) {
        run.phase = "cancelled";
        run.processOutcome = run.startedAt ? "cancelled" : null;
        run.finishedAt = controllerNow();
        run.queuePosition = null;
      }
      return ok({
        requestId: context.idempotencyKey ?? "fixture-admin-request", runId: run.runId, registrationId: hit.registrationId,
        action: stopped ? "cancel" : "none", outcome: "confirmed", reason: "finalized", nextStep: "No action is needed.",
        waitedMs: stopped ? 40 : 0, before, after: { phase: run.phase, cleanup: "confirmed" },
        durableRecord: { write: "committed", phase: run.phase, cleanup: "confirmed", finalizedAt: run.finishedAt },
      });
    }
    case "test_run.enqueue": {
      const request = input as TestRunInput<"test_run.enqueue">;
      const snapshot = snapshotOf(request.registrationId);
      if (!snapshot) return missing();
      const worktree = snapshot.worktrees.find(candidate => candidate.path === request.worktreePath);
      if (!worktree) return refusal("invalid_request", 400, "worktree_not_found");
      if (!snapshot.testPresets.find(entry => entry.worktreePath === request.worktreePath)?.presets.some(preset => preset.id === request.presetId)) {
        return refusal("invalid_request", 400, "preset_not_found");
      }
      const claim = context.claim(request.registrationId);
      if (claim?.relation === "other") return refusal("claim_held", 409, "claim_held_by_another_session");
      if (claim?.claimId !== request.reservationId) return refusal("conflict", 409, "reservation_mismatch");
      if (claim && claim.worktreePath !== request.worktreePath) return refusal("conflict", 409, "claim_worktree_mismatch");
      // A full queue (`busy`/`queue_full`) is a test's override: the store admits every enqueue.
      const status = queue();
      const run = testRunFixture({
        runId: fixtureRunId(++context.clock.runs), registrationId: request.registrationId, presetId: request.presetId, worktreePath: request.worktreePath,
        sourceIdentity: { head: worktree.head, statusDigest: null, dirty: worktree.dirty ?? null },
        queuedAt: controllerNow(), startedAt: null, finishedAt: null, phase: "queued", processOutcome: null, attribution: "pending", sourceReasonCodes: [], exitCode: null,
        logs: ["fixture test output"], queuePosition: status.queued + 1, origin: context.coordination,
      });
      snapshot.testRuns.unshift(run);
      return ok(statusOf(run));
    }
    default: return refusal("not_found", 404, "operation_not_found", null);
  }
}
