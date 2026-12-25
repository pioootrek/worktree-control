import { describe, expect, it } from "vitest";

import type { TestRun } from "@/shared/contracts";
import type { DatabaseAdmission } from "../database-admission";
import { summarizeTestRun } from "../infrastructure/sqlite/test-summary-queries";
import {
  emptyTelemetry, TestRunAdministration, VerificationHistoryService,
  type TestRunAdministrationRecord, type TestRunOwnershipEvidence,
} from "../modules/verification";
import { legacySourceEvidence } from "../test-source-attribution";
import {
  NO_TEST_RUN_INSPECT_GRANTS, testQueueResult, testRunAdminStopResult, testRunCompactStatus, testRunComparisonResult,
  testRunFullStatus, testRunHistoryResult, testRunInspectResult, testRunLogsResult, testRunLookupResult, testRunMetricsResult,
  testRunReadResult, testRunSummaryResult, testRunWaitResult, type TestRunStatusSource,
} from "./test-run-projections";

const SECRET = "wtc-synthetic-secret";
const projectId = "11111111-1111-4111-8111-111111111111";
const registrationId = "reg-app";
const runId = "4f9a8b8e-3c51-4c55-9a0f-1d6d5a3f0b21";
const otherRunId = "0d5e7a7c-5e8b-4b9e-8f3a-2b7c6d5e4f30";
const at = (minute: number) => `2026-12-20T10:${String(minute).padStart(2, "0")}:00.000Z`;

function run(overrides: Partial<TestRun> = {}, telemetry: Partial<NonNullable<TestRun["telemetry"]>> = {}): TestRun {
  return {
    id: runId, projectId, worktreePath: "/repo/main", worktreeHead: "abcdef1", worktreeBranch: "main", worktreeDirty: false,
    presetId: "node:test", presetName: "test", adapter: "node", actor: `agent:mcp:${SECRET}`, phase: "running", queuePosition: null,
    executable: "pnpm", args: ["test", `--token=${SECRET}`], cwd: "/repo/main", queuedAt: at(0), startedAt: at(1), finishedAt: null,
    exitCode: null, signal: null, error: `failed with ${SECRET}`, logs: [`log ${SECRET}`], environmentMode: "clean",
    environmentProfile: "unit", inheritedServerProfile: null, environmentVariableNames: ["APP_SECRET"],
    source: { ...legacySourceEvidence(), reasonCodes: ["legacy_evidence_unavailable", "Free Text"] },
    telemetry: { ...emptyTelemetry("observed"), ...telemetry }, ...overrides,
  };
}

function evidence(live: TestRun, overrides: Partial<TestRunOwnershipEvidence> = {}): TestRunOwnershipEvidence {
  return {
    run: live, durable: live, persistence: "committed", ownedProcess: null, preparing: false, preparationActive: false,
    preparationCleanupUnconfirmed: false, finalizing: false, queueClosed: false, admissionBlockReason: null, ...overrides,
  };
}

const finished = run({ phase: "passed", exitCode: 0, finishedAt: at(3) }, {
  spawnedAt: at(1), exitedAt: at(2), finalizedAt: at(3), cleanup: "confirmed", termination: "exit",
});
const source = (live: TestRun, extra: Partial<TestRunStatusSource> = {}): TestRunStatusSource =>
  ({ registrationId, run: live, evidence: evidence(live), epoch: "epoch-1", ...extra });
const leaks = (value: unknown) => {
  const json = JSON.stringify(value);
  for (const forbidden of [SECRET, projectId, "APP_SECRET", "pnpm", "actor", "Free Text"]) expect(json).not.toContain(forbidden);
};

describe("test-run status projections", () => {
  it("projects the safe status in both views with one cursor", () => {
    const full = testRunFullStatus(source(finished));
    const compact = testRunCompactStatus(source(finished));
    expect(full).toStrictEqual({
      view: "full", runId, registrationId, worktreePath: "/repo/main", presetId: "node:test", phase: "passed",
      queuePosition: null, queuedAt: at(0), startedAt: at(1), finishedAt: at(3), exitCode: 0, errorCode: "test_error",
      releaseSafe: true, signal: null, cursor: full.cursor,
      source: {
        queuedHead: "abcdef1", preflightHead: null, finishHead: null, attribution: "legacy_unknown",
        queueComparison: "unknown", executionComparison: "unknown", processOutcome: null,
        reasonCodes: ["legacy_evidence_unavailable", "source_evidence_incomplete"],
      },
    });
    expect(compact.source).toStrictEqual({ attribution: "legacy_unknown", processOutcome: null });
    expect(compact.cursor).toBe(full.cursor);
    expect(testRunReadResult(source(finished), true)).toStrictEqual(compact);
    expect(testRunReadResult(source(finished), false)).toStrictEqual(full);
    leaks(full);
  });

  it("proves release only from confirmed durable evidence", () => {
    expect(testRunFullStatus(source(finished, { evidence: null })).releaseSafe).toBe(false);
    expect(testRunFullStatus(source(finished, { evidence: evidence(finished, { persistence: "pending" }) })).releaseSafe).toBe(false);
    expect(testRunFullStatus(source(run())).releaseSafe).toBe(false);
  });

  it("changes the cursor with the observed view and the epoch, and reports changes to a waiter", () => {
    const queued = testRunCompactStatus(source(run({ phase: "queued", queuePosition: 2, startedAt: null })));
    expect(queued.queuePosition).toBe(2);
    const moved = testRunCompactStatus(source(run({ phase: "queued", queuePosition: 1, startedAt: null })));
    const restarted = testRunCompactStatus(source(run({ phase: "queued", queuePosition: 2, startedAt: null }), { epoch: "epoch-2" }));
    expect(new Set([queued.cursor, moved.cursor, restarted.cursor]).size).toBe(3);
    expect(testRunWaitResult(queued.cursor, queued)).toStrictEqual({ changed: false, status: queued });
    expect(testRunWaitResult("never-issued", queued)).toStrictEqual({ changed: true, status: queued });
    // A running run never shows a stale queue position.
    expect(testRunCompactStatus(source(run({ queuePosition: 4 }))).queuePosition).toBeNull();
  });

  it("answers an intent lookup without claiming quiescence", () => {
    const status = testRunFullStatus(source(finished));
    expect(testRunLookupResult(status)).toStrictEqual({ outcome: "found", status });
    expect(testRunLookupResult("unavailable")).toStrictEqual({ outcome: "unavailable", releaseSafe: false });
    expect(testRunLookupResult("ambiguous")).toStrictEqual({ outcome: "ambiguous", releaseSafe: false });
  });

  it("refuses a record outside the closed schema instead of releasing it", () => {
    expect(() => testRunFullStatus(source(run({ worktreePath: "relative" })))).toThrowError(/^malformed_result$/);
    expect(() => testRunFullStatus(source({ ...run(), presetId: " padded" }))).toThrowError(/^malformed_result$/);
  });
});

describe("test-run logs and queue projections", () => {
  it("redacts controller credentials and bounds the lines", () => {
    const lines = ["first", `authorization: Bearer ${SECRET}`, "x".repeat(5000)];
    const result = testRunLogsResult(lines, 2);
    expect(Object.keys(result)).toStrictEqual(["lines", "truncated"]);
    expect(result.truncated).toBe(true);
    expect(result.lines).toHaveLength(2);
    expect(result.lines[0]).toBe("authorization: [redacted]");
    expect(result.lines[1]).toHaveLength(4000);
    const large = testRunLogsResult(Array.from({ length: 100 }, () => "y".repeat(1000)), 200);
    expect(large.lines.length).toBeLessThan(16);
    expect(large.truncated).toBe(true);
  });

  it("says when output is missing or may be", () => {
    const lines = (length: number) => Array.from({ length }, (_, index) => `line ${index}`);
    expect(testRunLogsResult(lines(3), 3)).toStrictEqual({ lines: lines(3), truncated: false });
    expect(testRunLogsResult(lines(3), 2).truncated).toBe(true);
    expect(testRunLogsResult(["x".repeat(4001)], 1).truncated).toBe(true);
    // The job owner cuts a line at 2000 characters.
    expect(testRunLogsResult(["x".repeat(1999)], 1).truncated).toBe(false);
    expect(testRunLogsResult(["x".repeat(2000)], 1).truncated).toBe(true);
    // The job owner keeps the newest 200 lines: a full tail may have lost earlier ones.
    expect(testRunLogsResult(lines(199), 200).truncated).toBe(false);
    expect(testRunLogsResult(lines(200), 200)).toStrictEqual({ lines: lines(200), truncated: true });
  });

  it("returns counts and whether the queue takes work, never the block reason", () => {
    expect(testQueueResult({ limit: 2, running: 3, queued: 1, admissionBlockReason: "remote_execution_cleanup_unconfirmed" }, false))
      .toStrictEqual({ limit: 2, shortRunSlot: false, running: 3, shortRunning: 0, queued: 1, available: 0, admissionAvailable: false });
  });

  it("counts the run in the short-run slot as running, never against the regular slots", () => {
    expect(testQueueResult({ limit: 2, shortRunSlot: true, running: 2, shortRunning: 1, queued: 0 }, true))
      .toStrictEqual({ limit: 2, shortRunSlot: true, running: 2, shortRunning: 1, queued: 0, available: 1, admissionAvailable: true });
  });
});

describe("test-run history projections", () => {
  const summaries = [finished, run({ id: otherRunId, queuedAt: at(5), worktreePath: "/repo/feature" })].map(summarizeTestRun);
  const coverage = {
    records: 2, bytes: 100, evicted: 0, lastPrunedAt: null, oldestQueuedAt: at(0), newestQueuedAt: at(5),
    policy: { maxAgeMs: 1, perProjectRecords: 1, perProjectBytes: 1, globalRecords: 1, globalBytes: 1, maxRecordBytes: 1, pruneBatch: 1 },
    maintenancePending: false, historicalCompleteness: "not_guaranteed" as const,
  };
  const history = new VerificationHistoryService({
    getProject: (id: string) => (id === projectId ? { id } : null) as never,
    getTestSummary: (_project: string, id: string) => {
      const summary = summaries.find(s => s.runId === id);
      return summary ? { summary, detailAvailable: true } : null;
    },
    scanTestHistory: (_input, scanLimit, accept, matchLimit) => {
      const items = summaries.map(summary => ({ summary, detailAvailable: true })).filter(accept).slice(0, matchLimit);
      return { items, scanned: Math.min(scanLimit, summaries.length), more: false, last: null, ceiling: null } as never;
    },
    getTestHistoryCoverage: () => coverage,
  });
  const filter = { projectId, from: at(0), to: at(30) };

  it("replaces the project with the registration and keeps active runs", () => {
    const page = testRunHistoryResult(registrationId, history.list(filter));
    expect(page.items.map(item => [item.summary.runId, item.summary.phase])).toStrictEqual([[runId, "passed"], [otherRunId, "running"]]);
    expect(page.selection.filter).toStrictEqual({ registrationId, from: at(0), to: at(30) });
    expect(page.items[0]!.summary.registrationId).toBe(registrationId);
    expect(page.items[0]!.summary.commandDigest).toMatch(/^[0-9a-f]{64}$/);
    leaks(page);
    const entry = testRunSummaryResult(registrationId, history.summary({ projectId, runId }));
    expect(entry).toStrictEqual(page.items[0]);
  });

  it("projects metrics and a comparison across registrations", () => {
    const metrics = testRunMetricsResult(registrationId, history.metrics(filter));
    expect(metrics.selection.matched).toBe(2);
    expect(metrics.populations.in_progress.count).toBe(1);
    leaks(metrics);
    const comparison = history.compareEntries(history.summary({ projectId, runId }), history.summary({ projectId, runId: otherRunId }));
    const result = testRunComparisonResult(registrationId, "reg-other", comparison);
    expect(result.left.summary.registrationId).toBe(registrationId);
    expect(result.right.summary.registrationId).toBe("reg-other");
    expect(result.differences.worktree).toBe(true);
    expect(result.caveats.length).toBeGreaterThan(0);
    leaks(result);
  });
});

describe("test-run administration projections", () => {
  const records: TestRunAdministrationRecord[] = [{
    at: at(4), event: "test_run.admin_stop_result", requestId: "request-0001", runId, projectId, reason: "stuck run",
    operator: { kind: "local-admin-socket", uid: 1000, user: "operator" }, action: "none", outcome: "confirmed", outcomeReason: "finalized",
  }];
  const admitted = async <T>(operation: () => T | Promise<T>) => operation();
  const admission = { run: admitted, detached: admitted } as unknown as DatabaseAdmission;
  const administration = (live: TestRunOwnershipEvidence | null, stop?: () => never) => new TestRunAdministration({
    jobs: {
      administrativeEvidence: () => live,
      administrativeStopAdmitted: stop ?? (() => ({ action: "none" as const, before: live })),
    },
    audit: { recordTestRunAdministration: () => undefined, listTestRunAdministration: () => records },
    admission,
    now: () => 0, sleep: async () => undefined,
  });

  it("classifies the stored actor without releasing it", () => {
    const kinds: Record<string, "human" | "agent"> = { person: "human", robot: "agent" };
    const of = (actor: string) => new TestRunAdministration({
      jobs: { administrativeEvidence: () => evidence(run({ actor })), administrativeStopAdmitted: () => { throw new Error("unexpected"); } },
      audit: { recordTestRunAdministration: () => undefined, listTestRunAdministration: () => [] }, admission,
      accountKind: id => kinds[id] ?? null,
    }).inspectAdmitted(runId, false).run?.requesterKind;
    expect(["installation", "operator", "local-user", "account:person", "account:robot", "account:gone", "human:x", "agent:mcp:x", "unknown"].map(of))
      .toEqual(["installation", "installation", "installation", "human", "agent", "other", "human", "agent", "other"]);
  });

  it("shows evidence to every reader and gated groups only under their grants", async () => {
    const inspection = administration(evidence(run(), { admissionBlockReason: "Free text block" })).inspectAdmitted(runId, true);
    const plain = testRunInspectResult(registrationId, inspection, NO_TEST_RUN_INSPECT_GRANTS);
    expect(plain.run).not.toHaveProperty("requesterKind");
    expect(plain.run).not.toHaveProperty("command");
    expect(plain.run).not.toHaveProperty("error");
    expect(plain).not.toHaveProperty("audit");
    expect(plain.ownership).toMatchObject({ processGroup: "not_owned", admissionBlockReason: "admission_blocked" });
    expect(plain.resolution).toMatchObject({ state: "unresolved", reason: "ownership_unknown", stopEffect: "none" });
    leaks(plain);

    const all = testRunInspectResult(registrationId, inspection, { holder: true, config: true, logs: true, audit: true });
    expect(all.run).toMatchObject({
      requesterKind: "agent", command: { executable: "pnpm", args: ["test", `--token=${SECRET}`], cwd: "/repo/main" }, error: `failed with ${SECRET}`,
    });
    expect(all.audit).toStrictEqual([{
      at: at(4), event: "test_run.admin_stop_result", requestId: "request-0001", reason: "stuck run",
      operator: { kind: "local-admin-socket", uid: 1000, user: "operator" }, action: "none", outcome: "confirmed", outcomeReason: "finalized",
    }]);
    expect(JSON.stringify(all)).not.toContain(projectId);
    for (const gate of ["holder", "config", "logs", "audit"] as const) {
      const one = testRunInspectResult(registrationId, inspection, { ...NO_TEST_RUN_INSPECT_GRANTS, [gate]: true });
      expect(Object.keys(one.run!).filter(key => ["requesterKind", "command", "error"].includes(key)))
        .toStrictEqual({ holder: ["requesterKind"], config: ["command"], logs: ["error"], audit: [] }[gate]);
      expect("audit" in one).toBe(gate === "audit");
    }
  });

  it("projects an unknown run as not found", async () => {
    const result = testRunInspectResult(registrationId, administration(null).inspectAdmitted(runId, true), NO_TEST_RUN_INSPECT_GRANTS);
    expect(result).toMatchObject({ found: false, run: null, ownership: null, durableRecord: null, resolution: { reason: "run_not_found" } });
  });

  it("returns the typed stop outcome without command or failure text", async () => {
    const live = evidence(finished);
    const stopped = testRunAdminStopResult(registrationId,
      await administration(live).stopAuthorized({ runId, reason: "stuck run", waitMs: 0, requestId: "request-0002" }, { kind: "installation" }, () => undefined));
    expect(stopped).toStrictEqual({
      requestId: "request-0002", runId, registrationId, action: "none", outcome: "confirmed", reason: "finalized",
      nextStep: "Nothing to do: cleanup is confirmed and the terminal state is durable.", waitedMs: 0,
      before: { phase: "passed", cleanup: "confirmed" }, after: { phase: "passed", cleanup: "confirmed" },
      durableRecord: { write: "committed", phase: "passed", cleanup: "confirmed", finalizedAt: at(3) },
    });
    const failed = testRunAdminStopResult(registrationId, await administration(live, () => { throw new Error(SECRET); })
      .stopAuthorized({ runId, reason: "stuck run", waitMs: 0, requestId: "request-0003" }, { kind: "installation" }, () => undefined));
    expect(failed).toMatchObject({ action: "undetermined", outcome: "unresolved", reason: "stop_request_failed" });
    leaks(failed);
  });
});
