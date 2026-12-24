import { describe, expect, it } from "vitest";

import type { DiscoveredWorktree, RegistrationWorktrees } from "@/shared/contracts/operations";
import type { StorageSnapshotDto } from "@/shared/contracts/system-results";
import { NO_DISCOVERY, registrationSnapshot, withStorage, withWorktrees, type RegistrationEntry } from "./registration-snapshot";

const STARTED = "2026-01-02T00:00:00Z";
const summary = (extra: object = {}) => ({ registrationId: "web", name: "Web", port: 3000, phase: "stopped", worktreePath: "/w", claim: "none", mappingVersion: 1, ...extra }) as RegistrationEntry;
const placed = (extra: object = {}) => summary({ selectedWorktreePath: "/w", startedAt: null, managedServer: true, failure: null, repositoryPath: "/r", ...extra });
const running = { phase: "running", startedAt: STARTED };
const tree = (path: string, lastLaunchedAt: string | null = null): DiscoveredWorktree => ({
  path, branch: path, head: "abcdef1", shortHead: "abcdef1", detached: false, locked: false, prunable: false, dirty: false,
  insights: { lastCommitAt: null, merged: false, mergedInto: "main", isDefaultBranch: false, lastLaunchedAt },
});
const listing = (extra: Partial<RegistrationWorktrees> = {}) =>
  ({ ok: true as const, value: { registrationId: "web", discovery: "complete", worktrees: [tree("/w")], worktreesTruncated: false, ...extra } as RegistrationWorktrees });

describe("registrationSnapshot", () => {
  it("shows no server tree while stopped and keeps what other reads gave", () => {
    const first = registrationSnapshot(placed(), null);
    expect(first).toMatchObject({ runtime: { phase: "stopped", worktreePath: null }, worktrees: [], discovery: NO_DISCOVERY });
    const read = withWorktrees(first, listing(), 5);
    expect(registrationSnapshot(placed({ name: "Renamed" }), null, read)).toMatchObject({ project: { name: "Renamed" }, worktrees: read.worktrees, discovery: { result: "complete", receivedAt: 5 } });
  });

  it("fills a summary with the last placement, but never with another run's start or an earlier failure", () => {
    const before = registrationSnapshot(placed(running), null);
    expect(registrationSnapshot(summary({ phase: "running" }), "busy", before)).toMatchObject({ project: { repositoryPath: "/r" }, runtime: { startedAt: STARTED }, detailFailure: "busy" });
    expect(registrationSnapshot(summary({ phase: "running", worktreePath: "/other" }), "busy", before).runtime.startedAt).toBeNull();
    expect(registrationSnapshot(summary({ phase: "failed" }), "busy", before).runtime.failure).toEqual({ code: "unknown" });
    const failed = registrationSnapshot(placed({ phase: "failed", failure: { code: "port_in_use" } }), null, before);
    expect(registrationSnapshot(summary({ phase: "failed" }), "busy", failed).runtime.failure).toEqual({ code: "port_in_use" });
    expect(registrationSnapshot(summary(), "busy", failed).runtime.failure).toBeNull();
  });

  it("notes a launch seen since the discovery", () => {
    const read = withWorktrees(registrationSnapshot(placed(), null), listing({ worktrees: [tree("/w", "2025-01-01T00:00:00Z"), tree("/other")] }), 5);
    const stopped = registrationSnapshot(placed(), null, registrationSnapshot(placed(running), null, read));
    expect(stopped.worktrees.map(entry => entry.insights?.lastLaunchedAt)).toEqual([STARTED, null]);
  });
});

describe("withWorktrees", () => {
  const read = withWorktrees(registrationSnapshot(placed(), null), listing({ worktreesTruncated: true }), 5);

  it("keeps the last trees as unavailable after a failed discovery", () => {
    for (const failed of [listing({ discovery: "unavailable", worktrees: [] }), { ok: false as const, failure: "busy" as const }]) {
      const after = withWorktrees(read, failed, 9);
      expect(after.worktrees).toEqual(read.worktrees);
      expect(after.discovery).toEqual({ result: "unavailable", truncated: true, receivedAt: 5, loading: false });
    }
  });

  it("drops them once access is refused", () => {
    expect(withWorktrees(read, { ok: false, failure: "access" }, 9)).toMatchObject({ worktrees: [], discovery: { result: "unavailable", truncated: false, receivedAt: null } });
  });
});

describe("withStorage", () => {
  it("keeps the last sizes beside a failure, except after a refusal of access", () => {
    const sizes = [{ worktreePath: "/w" } as StorageSnapshotDto];
    const read = withStorage(registrationSnapshot(placed(), null), { ok: true, value: sizes });
    expect(withStorage(read, { ok: false, failure: "busy" })).toMatchObject({ storage: sizes, storageFailure: "busy" });
    expect(withStorage(read, { ok: false, failure: "access" })).toMatchObject({ storage: [], storageFailure: "access" });
  });
});
