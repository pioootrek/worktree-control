import { describe, expect, it } from "vitest";
import { DEFAULT_GODOT_WEB_CONFIG } from "./godot-web";
import { systemOperationIds, type SystemOperationId } from "./system-operations";
import { DIRECTORY_ENTRIES_MAX, STORAGE_HISTORY_MAX, decodeSystemResult, type SystemResult } from "./system-results";

const registrationId = "reg-1";
const worktreePath = "/repo/main";
const at = "2026-12-24T10:00:00.000Z";
const runId = "4f9a8b8e-3c51-4c55-9a0f-1d6d5a3f0b21";
const snapshot = {
  worktreePath, status: "available" as const, measuredAt: at, totalBytes: 10, nextBytes: 4, nextCacheBytes: 2, nodeModulesBytes: 3, otherBytes: 3, scanFailed: false,
};
const point = { measuredAt: at, totalBytes: 10, nextBytes: 4, nextCacheBytes: 2, nodeModulesBytes: 3 };
const capacity = { enabled: true, limit: 2, used: 1, available: 1 };
const holder = { registrationId, registrationName: "Alpha", phase: "running" as const };

const fixtures: { [N in SystemOperationId]: SystemResult<N> } = {
  "storage.read": { registrationId, snapshots: [snapshot], detail: { worktreePath, history: [point], topDirectories: [{ name: "src", bytes: 1 }] } },
  "storage.refresh": { registrationId, worktreePath, outcome: "queued" },
  "storage.cache_delete": { registrationId, worktreePath, cache: "next", removed: true },
  "capacity.read": { ...capacity, holders: [holder] },
  "capacity.detail_read": { ...capacity, holders: [holder], holdersTruncated: false },
  "capacity.set": capacity,
  "runtime_logs.read": { registrationId, lines: ["ready"], truncated: false, observedAt: at },
  "diagnostics.mcp": {
    server: { phase: "running", endpoint: "http://127.0.0.1:4570/mcp", transport: "streamable-http", network: "loopback", authentication: "bearer", activeSessions: 0 },
    listen: "127.0.0.1:4569", status: "disabled", mcp: null, statusWaits: { waiters: 0, waiterTimers: 0 },
  },
  "directory.browse": { root: "/repo", current: "/repo", parent: null, directories: [{ name: "a", path: "/repo/a" }], files: [], truncated: false },
  "godot_web.configure": { registrationId, configured: true },
  "godot_web.status": {
    registrationId, configured: true, config: DEFAULT_GODOT_WEB_CONFIG,
    export: {
      state: "failed", watcher: "watching", worktreePath, current: { id: "gen-1", publishedAt: at, runId, head: "abcdef1", dirty: false, files: 3, bytes: 9 },
      currentStale: true, activeRunId: null, pendingRebuild: false, lastRunId: runId, lastChangeAt: at,
      lastFailure: { code: "export_failed", runId, at, message: "boom" },
    },
  },
  "godot_web.rebuild": { registrationId, outcome: "coalesced" },
};
const malformed = (id: SystemOperationId, raw: unknown) => expect(() => decodeSystemResult(id, raw), id).toThrowError(/^malformed_result$/);

describe("system operation results", () => {
  it("accepts each DTO as fresh data and refuses unknown keys", () => {
    expect(Object.keys(fixtures)).toStrictEqual([...systemOperationIds]);
    for (const id of systemOperationIds) {
      const result = decodeSystemResult(id, fixtures[id]);
      expect(result, id).toStrictEqual(fixtures[id]);
      expect(result).not.toBe(fixtures[id]);
      for (const extra of [{ token: "t" }, { claimId: "c" }, { error: "x" }]) malformed(id, { ...fixtures[id], ...extra });
      malformed(id, null);
    }
    malformed("nope" as SystemOperationId, {});
  });

  it("carries history exactly for a single worktree and never a scan message", () => {
    const { detail } = fixtures["storage.read"];
    const other = { ...snapshot, worktreePath: "/repo/other" };
    expect(decodeSystemResult("storage.read", { registrationId, snapshots: [snapshot, other] }).snapshots).toHaveLength(2);
    malformed("storage.read", { registrationId, snapshots: [snapshot] });
    malformed("storage.read", { registrationId, snapshots: [snapshot, other], detail });
    malformed("storage.read", { registrationId, snapshots: [other], detail });
    malformed("storage.read", { registrationId, snapshots: [{ ...snapshot, error: "/secret" }], detail });
    malformed("storage.read", { registrationId, snapshots: [snapshot], detail: { ...detail, history: Array(STORAGE_HISTORY_MAX + 1).fill(point) } });
  });

  it("allows the gated Godot fields to be absent", () => {
    const status = fixtures["godot_web.status"];
    const failure = { code: "export_failed", runId, at };
    const released = { registrationId, configured: true, export: { ...status.export, lastFailure: failure } };
    expect(decodeSystemResult("godot_web.status", released)).toStrictEqual(released);
    malformed("godot_web.status", { ...status, publishedPath: "/state/x" });
  });

  it("bounds logs and directory listings", () => {
    malformed("runtime_logs.read", { ...fixtures["runtime_logs.read"], lines: Array(400).fill("x".repeat(400)) });
    malformed("directory.browse", { ...fixtures["directory.browse"], directories: Array(DIRECTORY_ENTRIES_MAX + 1).fill({ name: "a", path: "/repo/a" }) });
    malformed("diagnostics.mcp", { ...fixtures["diagnostics.mcp"], sessionSecret: "s" });
  });
});
