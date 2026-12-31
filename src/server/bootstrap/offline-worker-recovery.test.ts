// test-tier: heavy (durable SQLite stores)
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkerRecoveryRequest } from "@/shared/contracts/worker-recovery-operations";
import { WORKER_RECOVERY_ATTEMPTS, type WorkerRecoveryResult } from "@/shared/contracts/worker-recovery-results";
import { acquireControllerLock, type ControllerLock } from "../controller-lock";
import { LinuxWorkerRecoveryHost } from "../infrastructure/git";
import { createFencedDatabase, RELEASED_SCHEMA_VERSION } from "../infrastructure/sqlite/fixtures/released-schema";
import { WorkerRecoveryService, type WorkerReceipt, type WorkerRecoveryHost } from "../modules/remote-verification";
import { ownerRecoveryAudit } from "../modules/remote-verification/fixtures/owner-recovery-audit";
import { resolveAppPaths } from "../paths";
import { SqliteStateStore } from "../sqlite-store";
import { ownedFixtureDatabase } from "../unmanaged-sqlite-fixture";
import { runOfflineWorkerRecovery } from "./offline-worker-recovery";

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
// Every reboot here is simulated through the probe of the host adapter.
const before = "11111111-1111-4111-8111-111111111111", after = "22222222-2222-4222-8222-222222222222", machine = "a".repeat(64);

const inspect = (attemptId?: string): WorkerRecoveryRequest => ({ operation: "worker.recovery_inspect", input: attemptId === undefined ? {} : { attemptId } });
const reconcile = (attemptId: string, operationId: string): WorkerRecoveryRequest => ({ operation: "worker.recovery_reconcile", input: { attemptId, operationId } });
const receiptOf = (attemptId: string): WorkerReceipt => ({ assignment: { attemptId, requestId: `request-${attemptId}`, workerId: "worker", projectId: "project", presetId: "node:test", commitSha: "a".repeat(40) },
  localRunId: `run-${attemptId}`, cancellationRequested: false, reports: [], acknowledgedSequence: 0 });

function fixture(attempts: readonly string[] = ["attempt"]) {
  const root = mkdtempSync(join(tmpdir(), "worker-recovery-")); roots.push(root);
  const paths = resolveAppPaths(join(root, "data"), join(root, "state")), workspaces = join(root, "attempts"), cache = join(root, "cache");
  const identity = { host: machine, boot: before };
  const host = () => new LinuxWorkerRecoveryHost(paths.databasePath, () => ({ ...identity }));
  const stored = <T>(action: (store: SqliteStateStore) => T): T => { const store = new SqliteStateStore(paths.databasePath); try { return action(store); } finally { store.close(); } };
  stored(store => {
    for (const path of [workspaces, cache]) mkdirSync(path, { mode: 0o700 });
    const service = new WorkerRecoveryService(store.remoteConnection, host());
    for (const attemptId of attempts) { const receipt = receiptOf(attemptId); store.remoteConnection.accept(receipt); service.recordStart(receipt, workspaces, cache); }
  });
  const receipt = (attemptId = "attempt") => stored(store => store.remoteConnection.receipt(attemptId)!);
  /** Runs under a lock of its own, as the command does. */
  const run = async (request: WorkerRecoveryRequest, adapter: WorkerRecoveryHost = host()) => {
    const lock = acquireControllerLock(paths.controllerLockPath);
    try { return await runOfflineWorkerRecovery(request, { paths, lock, host: adapter }); } finally { lock.release(); }
  };
  const seen = async (attemptId?: string) => {
    const outcome = await run(inspect(attemptId));
    if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
    return outcome.value as WorkerRecoveryResult<"worker.recovery_inspect">;
  };
  const rewrite = (attemptId: string, change: (receipt: WorkerReceipt) => void) => stored(store => {
    const value = store.remoteConnection.receipt(attemptId)!; change(value);
    ownedFixtureDatabase(store).prepare("UPDATE remote_worker_receipts SET payload_json=? WHERE attempt_id=?").run(JSON.stringify(value), attemptId);
  });
  return { root, paths, workspaces, cache, host, stored, receipt, run, seen, rewrite, reboot() { identity.boot = after; }, move() { identity.host = "b".repeat(64); } };
}
const refused = (category: string, reason: string, effect: string | null) => ({ ok: false, error: { category, reason, effect } });
/**
 * Every file of the installation, so a write anywhere beside the database shows
 * too. The two sidecars are left out: a read-only connection to a WAL database
 * creates them and cannot remove them.
 */
const files = (directory: string): Record<string, string> => Object.fromEntries(readdirSync(directory, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile() && !/\.sqlite3-(?:wal|shm)$/.test(entry.name))
  .map(entry => { const path = join(entry.parentPath, entry.name); return [path, readFileSync(path).toString("base64")]; }));
/** The files are as they were, and no page of the database waits in its WAL. */
function expectUnwritten(f: ReturnType<typeof fixture>, state: Record<string, string>): void {
  expect(files(f.root)).toEqual(state);
  const wal = `${f.paths.databasePath}-wal`;
  if (existsSync(wal)) expect(statSync(wal).size).toBe(0);
}

describe("the recovery of a stopped worker", () => {
  it("refuses in the same boot, and after a reboot releases the attempt once in the operator's name", async () => {
    const f = fixture(), saved = f.receipt();
    expect(await f.seen("attempt")).toEqual({ truncated: false, attempts: [{
      attemptId: "attempt", localRunId: "run-attempt", workerId: "worker", lastPhase: null, cleanup: null, acknowledgedSequence: 0, blocked: true, recoverable: false,
      code: "recovery_same_boot_unconfirmed", provenance: { boot: before, retainedPaths: [join(f.workspaces, "attempt"), join(f.workspaces, ".home-attempt"), join(f.workspaces, ".tmp-attempt"), f.cache] }, recovery: null,
    }] });
    expect(await f.run(reconcile("attempt", "operation"))).toMatchObject(refused("conflict", "recovery_same_boot_unconfirmed", "not_started"));
    expect(f.receipt()).toEqual(saved);
    f.reboot();
    expect((await f.seen()).attempts).toMatchObject([{ blocked: true, recoverable: true, code: "recovery_ready_after_reboot" }]);
    const done = await f.run(reconcile("attempt", "operation"));
    expect(done).toMatchObject({ ok: true, value: { operationId: "operation", attemptId: "attempt", principalId: "operator", authenticationMethod: "local_lock", boot: after, processExit: "same-host-different-boot", artifacts: "retained-excluded" } });
    expect(f.receipt().recovery!.audit).toMatchObject({ version: 2, principalId: "operator", authenticationMethod: "local_lock" });
    // The same request again answers the same recovery; another one does not replace it.
    expect(await f.run(reconcile("attempt", "operation"))).toEqual(done);
    expect(await f.run(reconcile("attempt", "another"))).toMatchObject(refused("conflict", "recovery_operation_conflict", "not_started"));
    expect(await f.seen("attempt")).toMatchObject({ attempts: [{ blocked: false, recoverable: false, code: "reconciled_artifacts_retained", recovery: (done as { value: object }).value }] });
  });

  it("gives an operation ID to one attempt alone", async () => {
    const f = fixture(["one", "two"]); f.reboot();
    expect(await f.run(reconcile("one", "operation"))).toMatchObject({ ok: true });
    expect(await f.run(reconcile("two", "operation"))).toMatchObject(refused("conflict", "recovery_operation_conflict", "not_started"));
    expect((await f.seen()).attempts.map(({ attemptId, blocked }) => [attemptId, blocked])).toEqual([["two", true], ["one", false]]);
  });

  it("refuses an unknown attempt and one that needs no recovery", async () => {
    const f = fixture(); f.reboot();
    expect(await f.run(inspect("missing"))).toMatchObject(refused("not_found", "worker_receipt_missing", null));
    expect(await f.run(reconcile("missing", "operation"))).toMatchObject(refused("not_found", "worker_receipt_missing", "not_started"));
    f.rewrite("attempt", value => { value.reports.push({ version: 1, attemptId: "attempt", localRunId: value.localRunId, sequence: 1, phase: "succeeded", execution: { queuedAt: null, startedAt: null, finishedAt: null, termination: "exited", cleanup: "confirmed" } } as never); });
    expect(await f.run(reconcile("attempt", "operation"))).toMatchObject(refused("conflict", "recovery_not_required", "not_started"));
    expect(await f.seen("attempt")).toMatchObject({ attempts: [{ blocked: false, recoverable: false, cleanup: "confirmed", lastPhase: "succeeded" }] });
  });

  it("refuses the evidence of another host and a tampered journal", async () => {
    const foreign = fixture(); foreign.reboot(); foreign.move();
    expect(await foreign.seen("attempt")).toMatchObject({ attempts: [{ blocked: true, recoverable: false, code: "recovery_host_changed", provenance: null }] });
    expect(await foreign.run(reconcile("attempt", "operation"))).toMatchObject(refused("conflict", "recovery_host_changed", "not_started"));
    expect(foreign.receipt().recovery!.audit).toBeUndefined();
    for (const [change, code, category] of [
      [(value: WorkerReceipt) => { value.recovery!.provenance.boot = "33333333-3333-4333-8333-333333333333"; }, "recovery_provenance_invalid", "conflict"],
      [(value: WorkerReceipt) => { value.recovery!.provenance.retainedPaths[3] = "/etc"; }, "recovery_provenance_invalid", "conflict"],
      [(value: WorkerReceipt) => { delete value.recovery; }, "recovery_provenance_missing", "conflict"],
      [(value: WorkerReceipt) => { value.recovery = { invalid: true } as never; }, "recovery_evidence_unavailable_or_invalid", "unavailable"],
    ] as const) {
      const f = fixture(); f.reboot(); f.rewrite("attempt", change); const saved = f.receipt();
      expect(await f.seen("attempt"), code).toMatchObject({ attempts: [{ blocked: true, recoverable: false, code, provenance: null, recovery: null }] });
      expect(await f.run(reconcile("attempt", "operation")), code).toMatchObject(refused(category, code, "not_started"));
      expect(f.receipt()).toEqual(saved);
    }
  });

  it("keeps an attempt an earlier owner released, and does not repeat it in the operator's name", async () => {
    const f = fixture(); f.reboot();
    f.stored(store => { const { provenance } = store.remoteConnection.receipt("attempt")!.recovery!; store.remoteConnection.saveRecovery("attempt", { provenance, audit: ownerRecoveryAudit(f.paths.databasePath, provenance, "owner-operation", after) }); });
    const saved = f.receipt(), answer = await f.seen("attempt");
    expect(answer).toMatchObject({ attempts: [{ blocked: false, code: "reconciled_artifacts_retained", recovery: { operationId: "owner-operation", principalId: "former-owner", authenticationMethod: "owner_session" } }] });
    expect(JSON.stringify(answer)).not.toContain("former-owner-session");
    for (const operation of ["owner-operation", "another"]) expect(await f.run(reconcile("attempt", operation))).toMatchObject(refused("conflict", "recovery_operation_conflict", "not_started"));
    expect(f.receipt()).toEqual(saved);
  });

  it("lists what can be released first, then what stays blocked, and says when the list is cut", async () => {
    const f = fixture(["done", "stuck", "ready"]); f.reboot();
    expect(await f.run(reconcile("done", "operation"))).toMatchObject({ ok: true });
    f.rewrite("stuck", value => { delete value.recovery; });
    expect((await f.seen()).attempts.map(({ attemptId }) => attemptId)).toEqual(["ready", "stuck", "done"]);
    f.stored(store => { for (let index = 0; index < WORKER_RECOVERY_ATTEMPTS; index++) store.remoteConnection.accept(receiptOf(`old-${index}`)); });
    const cut = await f.seen();
    expect(cut).toMatchObject({ truncated: true }); expect(cut.attempts).toHaveLength(WORKER_RECOVERY_ATTEMPTS); expect(cut.attempts[0]!.attemptId).toBe("ready");
    expect(await f.seen("done")).toMatchObject({ truncated: false, attempts: [{ attemptId: "done" }] });
  });
});

describe("the authority of the held lock", () => {
  it("does neither operation without the lock, and writes nothing", async () => {
    const f = fixture(); f.reboot(); const saved = f.receipt(), state = files(f.root);
    const released = acquireControllerLock(f.paths.controllerLockPath); released.release();
    const copy: ControllerLock = { held: () => false, release() {} };
    for (const lock of [released, copy]) for (const request of [inspect("attempt"), reconcile("attempt", "operation")]) {
      const outcome = await runOfflineWorkerRecovery(request, { paths: f.paths, lock, host: f.host() });
      expect(outcome).toMatchObject({ ok: false, error: { effect: request.operation === "worker.recovery_reconcile" ? "not_started" : null } });
      expect(JSON.stringify(outcome)).not.toContain(f.root);
    }
    expectUnwritten(f, state); expect(f.receipt()).toEqual(saved);
  });

  it("writes no audit when the lock is lost after the assessment", async () => {
    const f = fixture(); f.reboot(); const saved = f.receipt(), adapter = f.host(), sign = adapter.audit.bind(adapter);
    // The last step before the commit point.
    vi.spyOn(adapter, "audit").mockImplementation((...args) => { const audit = sign(...args); unlinkSync(f.paths.controllerLockPath); return audit; });
    const lock = acquireControllerLock(f.paths.controllerLockPath);
    try { expect(await runOfflineWorkerRecovery(reconcile("attempt", "operation"), { paths: f.paths, lock, host: adapter })).toMatchObject(refused("unauthenticated", "offline_lock_not_held", "not_started")); }
    finally { try { lock.release(); } catch { /* It is gone. */ } }
    expect(adapter.audit).toHaveBeenCalledTimes(1);
    expect(f.receipt()).toEqual(saved);
  });

  it("reads no credential", async () => {
    const f = fixture(); f.reboot();
    for (const name of ["WORKTREE_CONTROL_TOKEN", "WORKTREE_CONTROL_OWNER_TOKEN"]) vi.stubEnv(name, "FAKE_INVALID_CREDENTIAL");
    expect(await f.run(reconcile("attempt", "operation"))).toMatchObject({ ok: true, value: { principalId: "operator" } });
  });
});

describe("the opening of the database", () => {
  it("inspects without writing to the database or to any other file of the installation, the anchor included", async () => {
    const f = fixture(), state = files(f.root);
    await f.seen(); await f.seen("attempt"); await f.run(inspect("missing"));
    expectUnwritten(f, state);
    const anchor = `${f.paths.databasePath}.worker-recovery-key`; unlinkSync(anchor);
    expect(await f.seen("attempt")).toMatchObject({ attempts: [{ blocked: true, code: "recovery_evidence_unavailable_or_invalid" }] });
    expect(existsSync(anchor)).toBe(false);
  });

  it("stops both operations at the security fence, at a database that needs the upgrade and at an intermediate schema", async () => {
    const f = fixture(); f.reboot(); const witness = join(`${f.paths.databasePath}.security`, "witness.json"), kept = readFileSync(witness);
    renameSync(witness, `${witness}.gone`); const database = readFileSync(f.paths.databasePath);
    for (const request of [inspect(), reconcile("attempt", "operation")]) await expect(f.run(request)).rejects.toThrow(/security_fence/);
    expect(readFileSync(f.paths.databasePath)).toEqual(database); expect(existsSync(witness)).toBe(false);
    writeFileSync(witness, kept, { mode: 0o600 });

    for (const [version, code] of [[RELEASED_SCHEMA_VERSION, "upgrade_required"], [56, "upgrade_intermediate_schema"]] as const) {
      const root = mkdtempSync(join(tmpdir(), "worker-recovery-old-")); roots.push(root);
      const paths = resolveAppPaths(join(root, "data"), join(root, "state")); mkdirSync(paths.dataDirectory, { recursive: true, mode: 0o700 });
      createFencedDatabase(paths.databasePath, version); const old = readFileSync(paths.databasePath);
      for (const request of [inspect(), reconcile("attempt", "operation")]) {
        const lock = acquireControllerLock(paths.controllerLockPath);
        try { await expect(runOfflineWorkerRecovery(request, { paths, lock }), `schema ${version}`).rejects.toMatchObject({ code }); } finally { lock.release(); }
      }
      expect(readFileSync(paths.databasePath)).toEqual(old);
    }
  });

  it("names no file of the host when the database cannot be read or closed", async () => {
    const f = fixture(); f.reboot();
    writeFileSync(f.paths.databasePath, "not a database", { mode: 0o600 });
    for (const request of [inspect(), reconcile("attempt", "operation")]) {
      const text = await f.run(request).then(outcome => { expect(outcome.ok).toBe(false); return JSON.stringify(outcome); }, (error: Error) => error.message);
      expect(text).not.toContain(f.root);
    }
  });

  it("says that the audit was written when only the closing failed", async () => {
    const f = fixture(); f.reboot();
    const close = vi.spyOn(SqliteStateStore.prototype, "closeAfterDrain").mockImplementationOnce(async function (this: SqliteStateStore) { this.close(); throw new Error(`EIO ${f.root}`); });
    const outcome = await f.run(reconcile("attempt", "operation"));
    expect(outcome).toMatchObject(refused("unavailable", "worker_recovery_failed", "committed")); expect(JSON.stringify(outcome)).not.toContain(f.root);
    expect(close).toHaveBeenCalledTimes(1); expect(f.receipt().recovery!.audit).toMatchObject({ operationId: "operation" });
  });
});
