import { fork, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { SnapshotVerifier } from "./snapshot-verifier";

vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(), fork: vi.fn(),
}));
const roots: string[] = [];
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "snapshot-verifier-")); roots.push(root);
  const child = Object.assign(new EventEmitter(), { send: vi.fn(), kill: vi.fn() }) as unknown as ChildProcess;
  vi.mocked(fork).mockReturnValue(child);
  return { root, child, verifier: new SnapshotVerifier(root, 1) };
}
it("bounds verification to one child and waits for its exit before cleaning the clone", async () => {
  const f = fixture(), pending = f.verifier.verify("/server/catalog/id");
  await vi.waitFor(() => expect(fork).toHaveBeenCalledOnce());
  await expect(f.verifier.verify("/server/catalog/other")).rejects.toThrow("backup_busy");
  f.child.emit("message", { manifest: { formatVersion: 1, applicationVersion: "fixture", createdAt: "2026-10-01T00:00:00Z", database: { file: "state.sqlite3", size: 1, sha256: "a".repeat(64), schemaVersion: 1 }, attachments: [] } });
  let finished = false; void pending.then(() => { finished = true; });
  await Promise.resolve(); expect(finished).toBe(false); expect(readdirSync(f.root)).toHaveLength(1);
  f.child.emit("close", 0); await pending;
  expect(readdirSync(f.root)).toEqual([]); await f.verifier.close();
});
it.each(["timeout", "shutdown", "a caller that left"])("kills only its own verifier and accounts for %s before cleanup", async mode => {
  const f = fixture(), caller = new AbortController(), pending = f.verifier.verify("/server/catalog/id", caller.signal);
  const rejected = expect(pending).rejects.toThrow("backup_failed");
  await vi.waitFor(() => expect(fork).toHaveBeenCalledOnce());
  let closing: Promise<void> | undefined;
  if (mode === "timeout") await vi.waitFor(() => expect(f.child.kill).toHaveBeenCalledWith("SIGKILL"), { timeout: 1500 });
  else if (mode === "shutdown") closing = f.verifier.close();
  else caller.abort();
  expect(f.child.kill).toHaveBeenCalledWith("SIGKILL");
  expect(readdirSync(f.root)).toHaveLength(1);
  f.child.emit("close", null); await rejected; await closing;
  expect(readdirSync(f.root)).toEqual([]);
  await f.verifier.close(); await expect(f.verifier.verify("/server/catalog/id")).rejects.toThrow("backup_busy");
});
it("answers the child's verdict on the copy, and nothing it says once it was stopped", async () => {
  const f = fixture(), judged = expect(f.verifier.verify("/server/catalog/id")).rejects.toThrow("backup_invalid");
  await vi.waitFor(() => expect(fork).toHaveBeenCalledOnce()); f.child.emit("message", { invalid: true }); f.child.emit("close", 1); await judged;
  const caller = new AbortController(), stopped = expect(f.verifier.verify("/server/catalog/id", caller.signal)).rejects.toThrow("backup_failed");
  await vi.waitFor(() => expect(fork).toHaveBeenCalledTimes(2)); caller.abort(); f.child.emit("message", { invalid: true }); f.child.emit("close", null); await stopped;
  expect(readdirSync(f.root)).toEqual([]);
});
it("starts no child for a caller that has left, and ignores one that leaves afterwards", async () => {
  const f = fixture(); await expect(f.verifier.verify("/server/catalog/id", AbortSignal.abort())).rejects.toThrow("backup_failed");
  expect(fork).not.toHaveBeenCalled(); expect(readdirSync(f.root)).toEqual([]);
  const caller = new AbortController(), pending = expect(f.verifier.verify("/server/catalog/id", caller.signal)).rejects.toThrow("backup_failed");
  await vi.waitFor(() => expect(fork).toHaveBeenCalledOnce()); f.child.emit("close", 1); await pending;
  caller.abort(); expect(f.child.kill).not.toHaveBeenCalled();
});
