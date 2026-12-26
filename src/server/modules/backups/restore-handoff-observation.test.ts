import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { observeRestoreHandoff } from "@/server/infrastructure/sqlite/restore-handoff-observation";
import { privateDirectory } from "@/server/private-storage";
import { BackupError } from "./policy";
import { recordHash, writeRecord } from "./records";
import { assertNoUnfinishedBackupHandoff } from "./restore-operations";

vi.mock("node:fs", async original => ({ ...await original<typeof import("node:fs")>() }));

/**
 * The security fence observes this module's restore handoff without importing
 * it (`restore-handoff-observation.ts`). Both must accept exactly the same
 * records and agree on which are unfinished; the fence must see a rewrite that
 * keeps the operation ID, and must never take a corrupt, incomplete or unsafe
 * record, or a read error, for a finished or absent one.
 */
const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) { try { chmodSync(join(root, "state.sqlite3.backup-operations"), 0o700); } catch { /* Absent or a link. */ } rmSync(root, { recursive: true, force: true }); }
});
function database(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "handoff-observation-"))); roots.push(root);
  return join(root, "state.sqlite3");
}
const handoffFile = (path: string) => join(privateDirectory(`${path}.backup-operations`), "handoff.json");
const payload = (state: string, operationId: string = randomUUID()): Record<string, unknown> => ({ format: 1,
  actor: { actorId: "local-admin", backupId: "fixture-backup", idempotencyKey: "fixture" }, operationId, createdAt: "2026-12-17T00:00:00.000Z", state, authentication: null, local: true });
/** The record this release writes (D3-11). */
const format3 = (state: string, principal: Record<string, unknown> = { kind: "account", accountId: "alice" }): Record<string, unknown> => ({ format: 3, principal,
  actor: { actorId: principal.kind === "account" ? `account:${principal.accountId}` : principal.kind, backupId: "fixture-backup", idempotencyKey: "fixture" }, operationId: randomUUID(), createdAt: "2026-12-26T00:00:00.000Z", state,
  executionMode: principal.kind === "installation" ? "token" : "better-auth", authentication: state === "requested" ? null : { mode: "better-auth", generation: 1, token: null } });
function write(path: string, state: string, operationId: string): void { writeRecord(handoffFile(path), payload(state, operationId)); }
/** The handoff file's exact bytes: `record` as JSON, private. */
function writeBytes(path: string, record: unknown): void {
  const file = handoffFile(path); rmSync(file, { force: true });
  writeFileSync(file, typeof record === "string" ? record : JSON.stringify(record), { mode: 0o600 });
}
const unfinished = (path: string) => { try { assertNoUnfinishedBackupHandoff(path); return false; } catch { return true; } };
/** Whether the backups module itself refuses the record as unreadable (any error but its "unfinished" answer), as the fence must. */
const moduleRefuses = (path: string) => { try { assertNoUnfinishedBackupHandoff(path); return false; } catch (error) { return !(error instanceof BackupError && error.code === "backup_busy"); } };

describe("the fence's observation of the restore handoff", () => {
  it("is absent only when the directory or the record does not exist", () => {
    const path = database();
    expect(observeRestoreHandoff(path)).toEqual({ pending: false, digest: "absent" });
    mkdirSync(`${path}.backup-operations`, { mode: 0o700 });
    expect(observeRestoreHandoff(path)).toEqual({ pending: false, digest: "absent" });
  });

  it.each(["requested", "maintenance", "executing", "verified", "interrupted", "failed"])("agrees with this module that a %s handoff is unfinished or not", state => {
    const path = database();
    write(path, state, randomUUID());
    expect(observeRestoreHandoff(path).pending).toBe(unfinished(path));
    expect(observeRestoreHandoff(path).pending).toBe(["requested", "maintenance", "executing"].includes(state));
  });

  it("accepts a valid format 2 record with its execution authority", () => {
    const path = database();
    writeRecord(handoffFile(path), { ...payload("verified"), format: 2, executionMode: "token",
      authentication: { mode: "token", generation: 1, token: null } });
    expect(observeRestoreHandoff(path).pending).toBe(false);
    expect(unfinished(path)).toBe(false);
  });

  it.each(["requested", "maintenance", "executing", "verified", "interrupted", "failed"])("agrees with this module on a %s format 3 record of every principal", state => {
    for (const principal of [{ kind: "installation" }, { kind: "operator" }, { kind: "account", accountId: "alice" }]) {
      const path = database(); writeRecord(handoffFile(path), format3(state, principal));
      expect(observeRestoreHandoff(path).pending, String(principal.kind)).toBe(["requested", "maintenance", "executing"].includes(state));
      expect(unfinished(path)).toBe(observeRestoreHandoff(path).pending); expect(moduleRefuses(path)).toBe(false);
    }
  });

  it("changes its digest when the record changes under the same operation, and is passive", () => {
    const path = database(), operationId = randomUUID();
    write(path, "interrupted", operationId);
    const fsync = vi.spyOn(fs, "fsyncSync"), rename = vi.spyOn(fs, "renameSync"), open = vi.spyOn(fs, "openSync");
    const directory = `${path}.backup-operations`, entries = readdirSync(directory), bytes = readFileSync(handoffFile(path));
    const before = observeRestoreHandoff(path);
    expect(fsync).not.toHaveBeenCalled(); expect(rename).not.toHaveBeenCalled();
    for (const [, flags] of open.mock.calls) expect(Number(flags ?? 0) & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT)).toBe(0);
    expect(readdirSync(directory)).toEqual(entries); expect(readFileSync(handoffFile(path))).toEqual(bytes);
    vi.restoreAllMocks();
    expect(before.digest).toBe(createHash("sha256").update(bytes).digest("hex"));
    write(path, "failed", operationId);
    const after = observeRestoreHandoff(path);
    expect([before.pending, after.pending]).toEqual([false, false]);
    expect(after.digest).not.toBe(before.digest);
  });

  /** Files that look finished (or are not records at all) but are not this module's valid record. */
  const corrupt: Record<string, (path: string) => void> = {
    "invalid JSON": path => writeBytes(path, "{not json"),
    "an empty file": path => writeBytes(path, ""),
    "a duplicate key": path => { const p = payload("verified"); writeBytes(path, JSON.stringify({ payload: p, sha256: recordHash(p) }).replace('"state":"verified"', '"state":"requested","state":"verified"')); },
    "a finished state under a wrong checksum": path => writeBytes(path, { payload: payload("verified"), sha256: "0".repeat(64) }),
    "a finished state without a checksum": path => writeBytes(path, { payload: payload("interrupted") }),
    "a finished state under a non-canonical checksum": path => { const p = payload("failed"); writeBytes(path, { payload: p, sha256: createHash("sha256").update(JSON.stringify(p)).digest("hex") }); },
    "a finished state with an extra envelope field": path => { const p = payload("verified"); writeBytes(path, { payload: p, sha256: recordHash(p), note: "x" }); },
    "a finished state without its other fields, rehashed": path => { const p = { format: 1, state: "verified" }; writeBytes(path, { payload: p, sha256: recordHash(p) }); },
    "a finished state with an extra payload field, rehashed": path => { const p = { ...payload("interrupted"), extra: true }; writeBytes(path, { payload: p, sha256: recordHash(p) }); },
    "a finished state with an invalid operation, rehashed": path => { const p = payload("failed", "not-a-uuid"); writeBytes(path, { payload: p, sha256: recordHash(p) }); },
    "a finished state with invalid execution authority, rehashed": path => {
      const p = { ...payload("verified"), format: 2, executionMode: "open", local: false, actor: { actorId: "installation:x", backupId: "fixture-backup", idempotencyKey: "fixture" },
        authentication: { mode: "token", generation: 1, token: null } };
      writeBytes(path, { payload: p, sha256: recordHash(p) });
    },
    "a verified format 2 state without authentication, rehashed": path => { const p = { ...payload("verified"), format: 2, executionMode: "token" }; writeBytes(path, { payload: p, sha256: recordHash(p) }); },
    "a finished state in an unknown format, rehashed": path => { const p = { ...format3("interrupted"), format: 4 }; writeBytes(path, { payload: p, sha256: recordHash(p) }); },
    "a format 1 record that claims format 3, rehashed": path => { const p = { ...payload("interrupted"), format: 3 }; writeBytes(path, { payload: p, sha256: recordHash(p) }); },
    ...Object.fromEntries(Object.entries({
      "another principal than its actor": { principal: { kind: "operator" } }, "an account ID as the kind": { principal: { kind: "alice" } }, "a principal with a credential": { principal: { kind: "account", accountId: "alice", token: "x" } },
      "an account in token mode": { executionMode: "token" }, "the installation in the account mode": { principal: { kind: "installation" }, actor: { actorId: "installation", backupId: "fixture-backup", idempotencyKey: "fixture" } },
      "legacy execution": { executionMode: "legacy" }, "no captured policy": { authentication: null }, "the old local flag": { local: true }, "no principal": { principal: undefined },
    }).map(([name, patch]) => [`a verified format 3 record with ${name}, rehashed`, (path: string) => { const p = JSON.parse(JSON.stringify({ ...format3("verified"), ...patch })); writeBytes(path, { payload: p, sha256: recordHash(p) }); }])),
    "an unknown state, rehashed": path => { const p = payload("done"); writeBytes(path, { payload: p, sha256: recordHash(p) }); },
  };
  it.each(Object.keys(corrupt))("refuses %s, as this module does", name => {
    const path = database();
    corrupt[name]!(path);
    expect(() => observeRestoreHandoff(path)).toThrow();
    expect(moduleRefuses(path)).toBe(true);
  });

  it("refuses an oversized record", () => {
    const path = database(), p = { ...payload("verified"), actor: { actorId: "local-admin", backupId: "fixture-backup", idempotencyKey: "x".repeat(4 * 1024 * 1024) } };
    writeBytes(path, { payload: p, sha256: recordHash(p) });
    expect(() => observeRestoreHandoff(path)).toThrow();
  });

  it("refuses a link or a hard link in place of the record, a dangling link included, and never takes it for absence", () => {
    for (const make of [
      (path: string) => symlinkSync(join(path, "..", "missing.json"), handoffFile(path)),
      (path: string) => { const target = join(path, "..", "elsewhere.json"), p = payload("verified"); writeFileSync(target, JSON.stringify({ payload: p, sha256: recordHash(p) }), { mode: 0o600 }); symlinkSync(target, handoffFile(path)); },
      (path: string) => { write(path, "verified", randomUUID()); linkSync(handoffFile(path), join(path, "..", "second-name.json")); },
    ]) {
      const path = database();
      make(path);
      expect(() => observeRestoreHandoff(path)).toThrow();
    }
  });

  it("refuses a link, dangling or not, in place of the handoff directory", () => {
    for (const target of ["missing-operations", "elsewhere"]) {
      const path = database(), directory = join(path, "..", target);
      if (target === "elsewhere") { mkdirSync(directory, { mode: 0o700 }); const p = payload("verified"); writeFileSync(join(directory, "handoff.json"), JSON.stringify({ payload: p, sha256: recordHash(p) }), { mode: 0o600 }); }
      symlinkSync(directory, `${path}.backup-operations`);
      expect(() => observeRestoreHandoff(path)).toThrow();
    }
  });

  it("refuses a record others can read and does not mask a read error as absence", () => {
    const path = database();
    write(path, "verified", randomUUID());
    chmodSync(handoffFile(path), 0o644);
    expect(() => observeRestoreHandoff(path)).toThrow();
    if (process.getuid?.() === 0) return;
    const other = database();
    write(other, "verified", randomUUID());
    chmodSync(`${other}.backup-operations`, 0o000);
    expect(() => observeRestoreHandoff(other)).toThrowError(expect.objectContaining({ code: "EACCES" }));
  });
});
