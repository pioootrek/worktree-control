import { describe, expect, it } from "vitest";
import { dashboardFixture } from "../../../tests/ui/dashboard-fixture";
import { summaryOf, testRunFixture } from "../../../tests/ui/test-run-fixture";
import { NO_TEST_ACTIVITY, type TestActivity } from "@/features/verification/test-activity";
import { cacheBlock, currentMetrics, storageRows, sumKnown } from "./resource-summary";

describe("resource summary", () => {
  it("distinguishes missing measurements from a measured zero and keeps project-qualified rows", () => {
    const snapshot = dashboardFixture().projects[0];
    const other = structuredClone(snapshot); other.project.id = "other";
    const rows = storageRows([snapshot, other]);
    expect(rows[0].key).not.toBe(rows[1].key);
    expect(rows[0].storage.status).toBe("unmeasured");
    expect(sumKnown([null, null])).toBeNull();
    expect(sumKnown([null, 0])).toBe(0);
    expect(sumKnown([1024, null, 2048])).toBe(3072);
  });
  it("excludes stopped or stale server samples from current consumption", () => {
    const snapshot = dashboardFixture().projects[0];
    snapshot.runtime.resources.status = "available";
    expect(currentMetrics(snapshot)).toBe(false);
    snapshot.runtime.phase = "running";
    expect(currentMetrics(snapshot)).toBe(true);
    snapshot.runtime.resources.status = "stale";
    expect(currentMetrics(snapshot)).toBe(false);
  });
  it("blocks cleanup of active, reserved, measuring, testing or missing worktrees", () => {
    const snapshot: ReturnType<typeof dashboardFixture>["projects"][number] & { tests: TestActivity } = { ...dashboardFixture().projects[0], tests: NO_TEST_ACTIVITY };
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
});
