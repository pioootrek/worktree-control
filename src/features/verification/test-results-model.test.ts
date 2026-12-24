import { describe, expect, it } from "vitest";
import { browserSnapshot, dashboardFixture } from "../../../tests/ui/dashboard-fixture";
import { fixtureRunId, fixtureRunTime, summaryOf, testRunFixture, type FixtureTestRun } from "../../../tests/ui/test-run-fixture";
import { NO_DISCOVERY } from "@/features/projects/registration-snapshot";
import { executionResult, latestTestResults, runsAvailability, testResults } from "./test-results-model";

/** The fixture's `web` snapshot with `runs` as the registry's history released them. */
function snapshotWith(runs: FixtureTestRun[], id = "web") {
  const snapshot = browserSnapshot(dashboardFixture().projects[0]);
  snapshot.project.id = id;
  return { ...snapshot, tests: { runs: runs.map(run => summaryOf({ ...run, registrationId: id })), failure: null, truncated: false } };
}
const matched = (head: string, overrides: Partial<FixtureTestRun> = {}) =>
  testRunFixture({ attribution: "observed_match", sourceReasonCodes: [], sourceIdentity: { head, statusDigest: "clean", dirty: false }, ...overrides });

describe("test result presentation", () => {
  it("separates successful execution from a failed queue assessment", () => {
    const run = summaryOf(testRunFixture({ phase: "failed" }));
    expect(executionResult(run)).toBe("passed");
    expect(executionResult({ ...run, phase: "running" })).toBe("running");
    expect(executionResult({ ...run, processOutcome: null })).toBe("failed");
  });

  it("keeps registration-qualified latest completed results and does not hide failures behind cancellation", () => {
    const failed = testRunFixture({ runId: fixtureRunId(1), phase: "failed", processOutcome: "failed" });
    const passed = testRunFixture({ runId: fixtureRunId(2), queuedAt: fixtureRunTime(60_000) });
    const cancelled = testRunFixture({ runId: fixtureRunId(3), phase: "cancelled", processOutcome: "cancelled", queuedAt: fixtureRunTime(120_000) });
    const other = snapshotWith([{ ...failed, runId: fixtureRunId(4) }], "other");
    const latest = latestTestResults(testResults([snapshotWith([failed, passed, cancelled]), other]));
    expect(latest.map((r) => r.run.runId)).toEqual([fixtureRunId(2), fixtureRunId(4)]);
    expect(latest.filter((r) => r.failed)).toHaveLength(1);
  });

  it("only calls source current with a clean matching identity and a current discovery", () => {
    const snapshot = snapshotWith([]);
    const head = snapshot.worktrees[0].head;
    snapshot.tests = { ...snapshot.tests, runs: [summaryOf(matched(head))] };
    expect(testResults([snapshot])[0].freshness).toBe("current");
    snapshot.worktrees[0].dirty = true;
    expect(testResults([snapshot])[0]).toMatchObject({ freshness: "unknown", reasons: ["current_dirty"] });
    snapshot.worktrees[0].dirty = false; snapshot.worktrees[0].head = "new-head";
    expect(testResults([snapshot])[0]).toMatchObject({ freshness: "older", reasons: ["head_changed"] });
    snapshot.worktrees[0].head = head; snapshot.discovery.result = "unavailable";
    expect(testResults([snapshot])[0]).toMatchObject({ freshness: "unknown", reasons: ["discovery_unavailable"], sourceAtRun: "observed_match" });
    snapshot.discovery = { ...snapshot.discovery, result: "complete", loading: true };
    expect(testResults([snapshot])[0]).toMatchObject({ freshness: "unknown", reasons: ["discovery_loading"] });
    // Another tree's unread status says nothing of this one; this one's own does.
    snapshot.discovery = { ...snapshot.discovery, result: "partial", loading: false };
    expect(testResults([snapshot])[0].freshness).toBe("current");
    snapshot.worktrees[0].dirty = null;
    expect(testResults([snapshot])[0]).toMatchObject({ freshness: "unknown", reasons: ["status_error"] });
    snapshot.worktrees[0].dirty = false;
    // A run that observed local changes never certifies the source, even at the same HEAD.
    snapshot.tests = { ...snapshot.tests, runs: [summaryOf(matched(head, { sourceIdentity: { head, statusDigest: "dirty", dirty: true } }))] };
    expect(testResults([snapshot])[0]).toMatchObject({ freshness: "unknown", reasons: ["observed_dirty"] });
  });

  it("describes a run that changed before it started by its observed HEAD", () => {
    const run = testRunFixture({ phase: "failed", startedAt: null, exitCode: null, processOutcome: null, attribution: "changed", sourceIdentity: { head: "other-head", statusDigest: null, dirty: false } });
    const row = testResults([snapshotWith([run])])[0];
    expect(row).toMatchObject({ result: "failed", freshness: "older", reasons: ["head_changed", "source_changed"] });
    expect(row.run.sourceIdentity.head).toBe("other-head");
  });

  it("does not describe cancelled pre-start or legacy runs as pending forever", () => {
    const cancelled = testRunFixture({ runId: fixtureRunId(1), phase: "cancelled", startedAt: null, attribution: "pending", processOutcome: "cancelled" });
    const legacy = testRunFixture({ runId: fixtureRunId(2), attribution: "legacy_unknown", processOutcome: null });
    const rows = testResults([snapshotWith([cancelled, legacy])]);
    expect(rows.find((row) => row.run.runId === fixtureRunId(1))).toMatchObject({ result: "cancelled", freshness: "unknown", sourceAtRun: "not_started", reasons: ["not_started"] });
    expect(rows.find((row) => row.run.runId === fixtureRunId(2))).toMatchObject({ result: "passed", freshness: "unknown", sourceAtRun: "legacy_unknown" });
    expect(rows.find((row) => row.run.runId === fixtureRunId(2))!.reasons).toContain("legacy_source");
  });

  it("keeps an active run pending, whatever the worktree shows", () => {
    const snapshot = snapshotWith([testRunFixture({ phase: "running", finishedAt: null, processOutcome: null, exitCode: null, attribution: "pending" })]);
    snapshot.worktrees[0].dirty = true;
    expect(testResults([snapshot])[0]).toMatchObject({ result: "running", active: true, freshness: "pending", reasons: [] });
    expect(latestTestResults(testResults([snapshot]))).toEqual([]);
  });

  it("shows both known local changes and a failed discovery without certifying freshness", () => {
    const snapshot = snapshotWith([]);
    snapshot.tests = { ...snapshot.tests, runs: [summaryOf(matched(snapshot.worktrees[0].head))] };
    snapshot.worktrees[0].dirty = true;
    snapshot.discovery.result = "unavailable";
    expect(testResults([snapshot])[0]).toMatchObject({ freshness: "unknown", reasons: ["current_dirty", "discovery_unavailable"] });
    snapshot.worktrees = [];
    expect(testResults([snapshot])[0].reasons).toContain("missing_worktree");
    // Before the first discovery nothing is known to be missing.
    snapshot.discovery = NO_DISCOVERY;
    expect(testResults([snapshot])[0].reasons).toEqual(["discovery_missing"]);
  });

  it("offers counts only once a registration's runs were read", () => {
    const read = { tests: { runs: [], failure: null } }, pending = { tests: { runs: null, failure: null } }, failed = { tests: { runs: null, failure: "access" as const } };
    expect(runsAvailability([])).toBe("ready");
    expect(runsAvailability([failed, pending, read])).toBe("ready");
    expect(runsAvailability([pending, pending])).toBe("loading");
    expect(runsAvailability([failed, pending])).toBe("loading");
    expect(runsAvailability([failed, failed])).toBe("unread");
  });

  it("shows nothing for a registration whose runs were not read", () => {
    const snapshot = { ...snapshotWith([]), tests: { runs: null, failure: "access" as const, truncated: false } };
    expect(testResults([snapshot])).toEqual([]);
  });
});
