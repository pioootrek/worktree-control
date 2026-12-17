import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { observeRestoreHandoff } from "@/server/infrastructure/sqlite/restore-handoff-observation";
import { privateDirectory } from "@/server/private-storage";
import { writeRecord } from "./records";
import { assertNoUnfinishedBackupHandoff } from "./restore-operations";

/**
 * The security fence observes this module's restore handoff without importing
 * it (`restore-handoff-observation.ts`). Both must agree on which records are
 * unfinished, and the fence must see a rewrite that keeps the operation ID.
 */
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function database(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "handoff-observation-"))); roots.push(root);
  return join(root, "state.sqlite3");
}
const handoffFile = (path: string) => join(privateDirectory(`${path}.backup-operations`), "handoff.json");
function write(path: string, state: string, operationId: string): void {
  writeRecord(handoffFile(path), { format: 1, actor: { actorId: "local-admin", backupId: "fixture-backup", idempotencyKey: "fixture" }, operationId,
    createdAt: "2026-12-17T00:00:00.000Z", state, authentication: null, local: true });
}
const unfinished = (path: string) => { try { assertNoUnfinishedBackupHandoff(path); return false; } catch { return true; } };

describe("the fence's observation of the restore handoff", () => {
  it("is not pending without a record", () => {
    expect(observeRestoreHandoff(database())).toEqual({ pending: false, digest: "absent" });
  });

  it.each(["requested", "maintenance", "executing", "verified", "interrupted", "failed"])("agrees with this module that a %s handoff is unfinished or not", state => {
    const path = database();
    write(path, state, randomUUID());
    expect(observeRestoreHandoff(path).pending).toBe(unfinished(path));
    expect(observeRestoreHandoff(path).pending).toBe(["requested", "maintenance", "executing"].includes(state));
  });

  it("changes its digest when the record changes under the same operation, and treats an unreadable state as pending", () => {
    const path = database(), operationId = randomUUID();
    write(path, "interrupted", operationId);
    const before = observeRestoreHandoff(path);
    write(path, "failed", operationId);
    const after = observeRestoreHandoff(path);
    expect([before.pending, after.pending]).toEqual([false, false]);
    expect(after.digest).not.toBe(before.digest);
    writeFileSync(handoffFile(path), "{not json");
    expect(observeRestoreHandoff(path).pending).toBe(true);
  });
});
