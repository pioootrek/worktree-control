import { describe, expect, it } from "vitest";

import { browserSnapshot, dashboardFixture, type FixtureSnapshot } from "../../../tests/ui/dashboard-fixture";
import type { RegistrationSnapshot } from "./registration-snapshot";
import { filterWorktrees, worktreeInsights, type ClaimPin, type WorktreeFilter, type WorktreeSort } from "./worktree-insights";

const NOW = Date.parse("2026-01-01");
const LONG_AGO = "2025-01-01T00:00:00Z";
const UNCLAIMED: ClaimPin = { relation: "none", claimWorktreePath: null };

type Tree = Partial<FixtureSnapshot["worktrees"][number]>;
/** A stopped registration whose trees were each committed to and launched a year ago, unless a tree says otherwise. */
function snapshotOf(trees: Record<string, Tree>, launched: Record<string, string> = {}): RegistrationSnapshot {
  const fixture = dashboardFixture().projects[0];
  const base = fixture.worktrees[0];
  fixture.worktrees = Object.entries(trees).map(([branch, tree]) => ({ ...base, path: `/${branch}`, branch, isDefaultBranch: false, lastCommitAt: LONG_AGO, ...tree }));
  fixture.lastLaunchedAt = { ...Object.fromEntries(Object.keys(trees).map(branch => [`/${branch}`, LONG_AGO])), ...launched };
  return browserSnapshot(fixture);
}
/** The one row of a merged tree nobody uses, which is offered for cleanup, after `change`. */
function cleanupSignals(change: (snapshot: RegistrationSnapshot) => void = () => undefined, claim = UNCLAIMED) {
  const snapshot = snapshotOf({ done: { merged: true } });
  change(snapshot);
  const [{ inactive, merged }] = worktreeInsights(snapshot, NOW, claim);
  return { inactive, merged };
}
const facts = (snapshot: RegistrationSnapshot) => snapshot.worktrees[0].insights!;

describe("worktree insights", () => {
  it("offers a tree for cleanup only when every fact about it is known", () => {
    expect(cleanupSignals()).toEqual({ inactive: true, merged: true });
    const unknown = { inactive: null, merged: null };
    expect(cleanupSignals(snapshot => { snapshot.worktrees[0].dirty = null; })).toEqual(unknown);
    expect(cleanupSignals(snapshot => { facts(snapshot).isDefaultBranch = null; })).toEqual(unknown);
    expect(cleanupSignals(snapshot => { facts(snapshot).merged = null; })).toEqual(unknown);
    expect(cleanupSignals(snapshot => { delete snapshot.worktrees[0].insights; })).toEqual(unknown);
    // The trees of an earlier discovery, after the last one failed.
    expect(cleanupSignals(snapshot => { snapshot.discovery.result = "unavailable"; })).toEqual(unknown);
    // A claim whose pinned tree was not released may pin this one.
    expect(cleanupSignals(undefined, { relation: "other", claimWorktreePath: null })).toEqual(unknown);
    // Without a commit or launch time the tree is not known to be unused; its merge state is still a fact.
    expect(cleanupSignals(snapshot => { facts(snapshot).lastCommitAt = null; })).toEqual({ inactive: null, merged: true });
    expect(cleanupSignals(snapshot => { facts(snapshot).lastLaunchedAt = null; })).toEqual({ inactive: null, merged: true });
  });

  it("never offers the default branch or a dirty, locked, claimed or running tree", () => {
    const kept = { inactive: false, merged: false };
    expect(cleanupSignals(snapshot => { facts(snapshot).isDefaultBranch = true; })).toEqual(kept);
    expect(cleanupSignals(snapshot => { snapshot.worktrees[0].dirty = true; })).toEqual(kept);
    expect(cleanupSignals(snapshot => { snapshot.worktrees[0].locked = true; })).toEqual(kept);
    expect(cleanupSignals(undefined, { relation: "other", claimWorktreePath: "/done" })).toEqual(kept);
    for (const phase of ["starting", "running", "stopping"] as const) {
      expect(cleanupSignals(snapshot => { Object.assign(snapshot.runtime, { phase, worktreePath: "/done" }); })).toEqual(kept);
    }
    // A claim or a server of another tree does not protect this one.
    expect(cleanupSignals(undefined, { relation: "own", claimWorktreePath: "/other" })).toEqual({ inactive: true, merged: true });
    expect(cleanupSignals(snapshot => { Object.assign(snapshot.runtime, { phase: "running", worktreePath: "/other" }); })).toEqual({ inactive: true, merged: true });
  });

  it("counts recent work of either kind as use", () => {
    expect(cleanupSignals(snapshot => { facts(snapshot).lastCommitAt = "2025-12-20T00:00:00Z"; }).inactive).toBe(false);
    expect(cleanupSignals(snapshot => { facts(snapshot).lastLaunchedAt = "2025-12-20T00:00:00Z"; }).inactive).toBe(false);
  });

  it("combines filters, counts overlapping review signals once, and sorts unknown values last in either direction", () => {
    const snapshot = snapshotOf({ merged: { merged: true }, active: {}, unknown: { merged: null } }, { "/active": "2025-12-31T00:00:00Z" });
    snapshot.worktrees[2].insights!.lastLaunchedAt = null;
    const rows = worktreeInsights(snapshot, NOW, UNCLAIMED);
    const names = (query: string, filter: WorktreeFilter, sort: WorktreeSort) =>
      filterWorktrees(rows, query, filter, sort).map(row => row.worktree.branch);
    expect(names("", "review", "name")).toEqual(["merged"]);
    expect(names("", "both", "name")).toEqual(["merged"]);
    expect(names("active", "merged", "name")).toEqual([]);
    // An unknown merge state is neither merged nor unmerged.
    expect(names("", "unmerged", "name")).toEqual(["active"]);
    expect(names("", "all", "launched-desc")).toEqual(["active", "merged", "unknown"]);
    expect(names("", "all", "launched-asc")).toEqual(["merged", "active", "unknown"]);
  });
});
