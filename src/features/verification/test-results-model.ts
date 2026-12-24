import type { TestSourceAttribution } from "@/shared/contracts";
import type { TranslationKey } from "@/i18n/messages";
import type { ConfiguredSnapshot } from "@/features/configuration/configuration-model";
import { presetParts } from "@/features/configuration/configuration-model";
import { activeRun, type TestRunEntry } from "./test-activity";

/**
 * How the dashboards present retained runs (D3-7). Every row comes from `test_run.history_list`: ids, preset, phase,
 * outcome, timestamps and the source identity, never a command, output or holder. Freshness compares that identity
 * with the snapshot's last worktree discovery, so it can only ever confirm a clean, matching HEAD.
 */
export type FreshnessReason = "not_started" | "source_changed" | "source_uncertain" | "legacy_source" | "source_pending"
  | "observed_dirty" | "missing_worktree" | "status_error" | "current_dirty" | "missing_head"
  | "discovery_missing" | "discovery_loading" | "discovery_unavailable" | "head_changed";

export type TestResultKind = TestRunEntry["phase"];

/** The command's own result: a queue assessment never hides what the process did. */
export function executionResult(run: Pick<TestRunEntry, "phase" | "processOutcome">): TestResultKind {
  return run.phase === "queued" || run.phase === "running" ? run.phase : run.processOutcome ?? run.phase;
}

type Snapshot = Pick<ConfiguredSnapshot, "project" | "worktrees" | "discovery" | "tests">;

/** The trees shown are those of the last discovery, which succeeded and is not being repeated. */
export const discoveryCurrent = ({ result, loading }: Snapshot["discovery"]): boolean => !loading && result !== null && result !== "unavailable";

export function testResults<S extends Snapshot>(snapshots: readonly S[]) {
  return snapshots.flatMap((snapshot) => (snapshot.tests.runs ?? []).map((run) => {
    const result = executionResult(run);
    const active = activeRun(run);
    const worktree = snapshot.worktrees.find((w) => w.path === run.worktreePath);
    const head = run.sourceIdentity.head;
    const current = !active && run.attribution === "observed_match" && run.sourceIdentity.dirty === false && head !== null
      && head === worktree?.head && worktree?.dirty === false && discoveryCurrent(snapshot.discovery);
    const freshness: "pending" | "current" | "older" | "unknown" = active ? "pending" : current ? "current"
      : head && worktree?.head && head !== worktree.head ? "older" : "unknown";
    const reasons: FreshnessReason[] = [];
    const add = (condition: boolean, reason: FreshnessReason) => { if (condition) reasons.push(reason); };
    if (!active && !current && !run.startedAt && run.attribution === "pending") {
      reasons.push("not_started");
    } else if (!active && !current) {
      add(freshness === "older", "head_changed");
      add(run.attribution === "changed", "source_changed");
      add(run.attribution === "legacy_unknown", "legacy_source");
      add(run.attribution === "uncertain", "source_uncertain");
      add(run.attribution === "pending" && !!run.startedAt, "source_pending");
      add(run.sourceIdentity.dirty === true, "observed_dirty");
      add(!worktree && snapshot.discovery.receivedAt !== null, "missing_worktree");
      add(worktree?.dirty === null, "status_error");
      add(worktree?.dirty === true, "current_dirty");
      add(!!worktree && !worktree.head || !head, "missing_head");
      add(snapshot.discovery.loading, "discovery_loading");
      add(!snapshot.discovery.loading && snapshot.discovery.result === null, "discovery_missing");
      add(!snapshot.discovery.loading && snapshot.discovery.result === "unavailable", "discovery_unavailable");
    }
    const sourceAtRun: TestSourceAttribution | "not_started" | "unfinished" = !active && run.attribution === "pending"
      ? run.startedAt ? "unfinished" : "not_started" : run.attribution;
    return {
      snapshot, run, result, active, freshness, reasons, worktree, sourceAtRun,
      presetName: presetParts(run.presetId).name,
      branch: worktree?.branch ?? null,
      failed: ["failed", "timed_out", "interrupted"].includes(result),
    };
  })).sort((a, b) => Date.parse(b.run.queuedAt) - Date.parse(a.run.queuedAt) || b.run.runId.localeCompare(a.run.runId));
}
export type TestResult<S extends Snapshot = Snapshot> = ReturnType<typeof testResults<S>>[number];

/**
 * What the reads of the shown registrations allow: counts and lists once any was read, a loading state while none was
 * and one is still pending, and the failures alone once every read failed.
 */
export function runsAvailability(snapshots: ReadonlyArray<{ tests: Pick<ConfiguredSnapshot["tests"], "runs" | "failure"> }>): "ready" | "loading" | "unread" {
  if (!snapshots.length || snapshots.some(({ tests }) => tests.runs !== null)) return "ready";
  return snapshots.some(({ tests }) => tests.failure === null) ? "loading" : "unread";
}

export type CodeState = TestResult["freshness"] | "local" | "localLastRead";

/** Whether the run saw the code as the last discovery found it; local changes are known, not unknown. */
export function codeState(row: Pick<TestResult, "freshness" | "worktree"> & { snapshot: Pick<Snapshot, "discovery"> }): CodeState {
  if (row.freshness !== "unknown" || !row.worktree?.dirty) return row.freshness;
  return discoveryCurrent(row.snapshot.discovery) ? "local" : "localLastRead";
}

export const runPlace = (row: Pick<TestResult, "branch" | "run">): string =>
  row.branch ?? row.run.worktreePath.split("/").filter(Boolean).at(-1) ?? row.run.worktreePath;

export type TestsState = "none" | "failing" | "failed" | "outdated" | "unknown" | "passed";

/**
 * What the latest results say about the code on screen, and the results that decide it. `read` is false when the last
 * read of the runs failed: they may be old, so nothing is called passed or untested.
 */
export function testsState<R extends Pick<TestResult, "failed" | "freshness" | "worktree">>(latest: readonly R[], read: boolean): { state: TestsState; rows: R[] } {
  const failed = latest.filter(row => row.failed);
  const failing = failed.filter(row => row.freshness === "current");
  if (failing.length) return { state: "failing", rows: failing };
  if (failed.length) return { state: "failed", rows: failed };
  const outdated = latest.filter(row => row.freshness === "older" || row.worktree?.dirty);
  if (outdated.length) return { state: "outdated", rows: outdated };
  const unknown = latest.filter(row => row.freshness !== "current");
  if (unknown.length || !read) return { state: "unknown", rows: unknown };
  return { state: latest.length ? "passed" : "none", rows: [...latest] };
}

/** Latest completed, non-cancelled run per registration/worktree/preset. */
export function latestTestResults<R extends { active: boolean; result: TestResultKind; snapshot: { project: { id: string } }; run: { worktreePath: string; presetId: string } }>(rows: readonly R[]): R[] {
  const latest = new Map<string, R>();
  for (const row of rows) {
    if (row.active || row.result === "cancelled") continue;
    const key = JSON.stringify([row.snapshot.project.id, row.run.worktreePath, row.run.presetId]);
    if (!latest.has(key)) latest.set(key, row);
  }
  return [...latest.values()];
}

export function testDuration(run: Pick<TestRunEntry, "startedAt" | "finishedAt">, now: number) {
  if (!run.startedAt) return "—";
  const seconds = Math.max(0, Math.floor(((run.finishedAt ? Date.parse(run.finishedAt) : now) - Date.parse(run.startedAt)) / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** The label of a result kind. */
export const resultKey = (result: TestResultKind): TranslationKey => `testPhase.${result}` as TranslationKey;
