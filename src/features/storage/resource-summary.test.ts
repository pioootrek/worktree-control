import { describe, expect, it } from "vitest";
import { browserSnapshot, dashboardFixture } from "../../../tests/ui/dashboard-fixture";
import { summaryOf, testRunFixture } from "../../../tests/ui/test-run-fixture";
import { NO_TEST_ACTIVITY } from "@/features/verification/test-activity";
import { cacheBlock, currentMetrics, resourceVerdict, storageRows, sumKnown } from "./resource-summary";

const webSnapshot = () => browserSnapshot(dashboardFixture().projects[0]);

describe("resource summary", () => {
  it("distinguishes missing measurements from a measured zero and keeps project-qualified rows", () => {
    const snapshot = webSnapshot();
    const other = structuredClone(snapshot); other.project.id = "other";
    const rows = storageRows([snapshot, other]);
    expect(rows[0].key).not.toBe(rows[1].key);
    expect(rows[0].storage.status).toBe("unmeasured");
    expect(sumKnown([null, null])).toBeNull();
    expect(sumKnown([null, 0])).toBe(0);
    expect(sumKnown([1024, null, 2048])).toBe(3072);
  });
  it("excludes stopped or stale server samples from current consumption", () => {
    const snapshot = webSnapshot();
    snapshot.runtime.resources.status = "available";
    expect(currentMetrics(snapshot)).toBe(false);
    snapshot.runtime.phase = "running";
    expect(currentMetrics(snapshot)).toBe(true);
    snapshot.runtime.resources.status = "stale";
    expect(currentMetrics(snapshot)).toBe(false);
  });
  it("blocks cleanup of active, reserved, measuring, testing or missing worktrees", () => {
    const snapshot = webSnapshot();
    const row = storageRows([snapshot])[0];
    expect(cacheBlock(row)).toBeNull();
    snapshot.runtime.phase = "running"; snapshot.runtime.worktreePath = row.worktree.path;
    expect(cacheBlock(row)).toBe("active");
    snapshot.runtime.phase = "stopped";
    // The pin is the registry's claim pin; a claim whose pin was not released protects nothing the browser can name.
    expect(cacheBlock(row, row.worktree.path)).toBe("reserved");
    expect(cacheBlock(row, "/another/worktree")).toBeNull();
    expect(cacheBlock(row, null)).toBeNull();
    row.storage.status = "scanning";
    expect(cacheBlock(row)).toBe("scanning");
    // A queued run of the worktree, as the registry's history released it (D3-7).
    row.storage.status = "available"; snapshot.tests = { runs: [summaryOf(testRunFixture({ phase: "queued", startedAt: null, finishedAt: null, processOutcome: null, exitCode: null }))], failure: null, truncated: false };
    expect(cacheBlock(row)).toBe("tests");
    snapshot.tests = NO_TEST_ACTIVITY; row.worktree.prunable = true;
    expect(cacheBlock(row)).toBe("missing");
  });
  it("states what runs and what is stored, and never calls a missing figure good", () => {
    const snapshot = webSnapshot();
    const path = snapshot.worktrees[0].path;
    const keys = () => resourceVerdict([snapshot]).sentences.map(({ key }) => key);
    expect(resourceVerdict([])).toEqual({ tone: "good", sentences: [{ key: "resourceView.noServers" }] });
    snapshot.storage = [];
    expect([resourceVerdict([snapshot]).tone, keys()]).toEqual(["unknown", ["resourceView.noServers", "resourceView.noSizes"]]);
    snapshot.storage = [{ worktreePath: path, status: "available", totalBytes: 2 * 1024 ** 3, nextBytes: 1024 ** 3, nextCacheBytes: 0, nodeModulesBytes: 0, otherBytes: 0, measuredAt: "2026-01-01T12:00:00.000Z", scanFailed: false }];
    expect(resourceVerdict([snapshot])).toEqual({ tone: "good", sentences: [
      { key: "resourceView.noServers" }, { key: "resourceView.diskWithNext", values: { total: "2.0 GiB", next: "1.0 GiB" } },
    ] });
    // One tree of two without a size: the sum is known, the state of the disk is not. A tree that is gone has none.
    const second = { ...snapshot.worktrees[0], path: `${path}-second` };
    const partly = { ...snapshot, worktrees: [snapshot.worktrees[0], second] };
    expect(resourceVerdict([partly])).toMatchObject({ tone: "unknown", sentences: [{ key: "resourceView.noServers" }, { key: "resourceView.diskWithNext" }] });
    expect(resourceVerdict([{ ...partly, worktrees: [snapshot.worktrees[0], { ...second, prunable: true }] }]).tone).toBe("good");
    snapshot.storageFailure = "busy";
    expect(resourceVerdict([snapshot]).tone).toBe("unknown");
    snapshot.storageFailure = null;
    expect(resourceVerdict([{ ...snapshot, worktrees: [], discovery: { ...snapshot.discovery, result: null, receivedAt: null } }])).toEqual({ tone: "unknown", sentences: [
      { key: "resourceView.noServers" }, { key: "resourceView.treesUnreadIn", values: { count: 1 } },
    ] });
    snapshot.runtime.phase = "running";
    expect([resourceVerdict([snapshot]).tone, keys()]).toEqual(["unknown", ["resourceView.activeServers", "resourceView.notMeasuredYet", "resourceView.diskWithNext"]]);
    snapshot.runtime.resources = { ...snapshot.runtime.resources, status: "available", currentRssBytes: 3 * 1024 ** 3, warningThresholdBytes: 2 * 1024 ** 3 };
    expect(resourceVerdict([snapshot])).toMatchObject({ tone: "attention", sentences: [
      { key: "resourceView.overThreshold", values: { name: "Fixture Web", value: "3.0 GiB", threshold: "2.0 GiB" } }, { key: "resourceView.activeServers" }, { key: "resourceView.diskWithNext" },
    ] });
  });
});
