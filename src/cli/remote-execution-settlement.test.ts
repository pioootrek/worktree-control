import { describe, expect, it, vi } from "vitest";
import { hasUnconfirmedRemoteExecution, type WorkerReceiptSummary } from "../server/modules/remote-verification";
import type { TestRun } from "../shared/contracts";
import { assessReconciledReceipts, readReconciledReceipts, remoteExecutionSettled } from "./remote-execution-settlement";

const receipt = (attemptId: string, localRunId: string, extra: Record<string, unknown> = {}) =>
  ({ assignment: { attemptId }, localRunId, cleanup: "pending", lastPhase: "running", reportCount: 1, acknowledgedSequence: 1, cancellationRequested: false, ...extra }) as unknown as WorkerReceiptSummary;
const audit = { recovery: { provenance: { attemptId: "a-1" }, audit: { operationId: "op-1", principalId: "owner" } } };
/** A local run left terminal by a restart: its cleanup was never confirmed. */
const terminal = (projectId: string) => ({ id: "run", projectId, phase: "failed", telemetry: { finalizedAt: null, cleanup: "unknown" } }) as unknown as TestRun;
const runs = (table: Record<string, TestRun>) => vi.fn((id: string) => table[id] ?? null);
const none = assessReconciledReceipts([], () => true);
/** The admission stubs below are narrower than the store's generic `run`. */
type Source = Parameters<typeof readReconciledReceipts>[0];

describe("pre-assessed reconciled receipts (D3-3b)", () => {
  it("asks the policy once per receipt, keeps only what it confirmed, and confirms nothing when it throws", () => {
    const [kept, refused, failing] = [receipt("a-1", "r-1", audit), receipt("a-2", "r-2", audit), receipt("a-3", "r-3", audit)];
    const policy = vi.fn((each: WorkerReceiptSummary) => {
      if (each === failing) throw new Error("host unreadable");
      return each === kept;
    });
    const evidence = assessReconciledReceipts([kept, refused, failing], policy);
    expect(policy).toHaveBeenCalledTimes(3);
    expect([kept, refused, failing].map(each => evidence.has(each))).toEqual([true, false, false]);
    // Answers other than a literal true confirm nothing.
    expect(assessReconciledReceipts([kept], () => "yes" as unknown as boolean).has(kept)).toBe(false);
  });

  it("recognizes the same content read again and nothing that changed, including an audit added later", () => {
    const verified = receipt("a-1", "r-1", audit);
    const evidence = assessReconciledReceipts([verified, receipt("a-9", "r-9")], each => each === verified);
    expect(evidence.has(JSON.parse(JSON.stringify(verified)) as WorkerReceiptSummary)).toBe(true);
    expect(evidence.has(receipt("a-1", "r-1", { ...audit, cleanup: "unknown" }))).toBe(false);
    expect(evidence.has(receipt("a-1", "r-2", audit))).toBe(false);
    expect(evidence.has(receipt("a-1", "r-1", { recovery: { ...audit.recovery, audit: { operationId: "op-2", principalId: "owner" } } }))).toBe(false);
    expect(evidence.has(receipt("a-9", "r-9", audit))).toBe(false);
    // A malformed receipt is not recognized and does not throw.
    expect(evidence.has({} as WorkerReceiptSummary)).toBe(false);
  });

  it("reads the receipts in one admitted phase and runs the policy only after it", async () => {
    let admitted = false;
    const listed = [receipt("a-1", "r-1", audit)];
    const store = {
      admission: { run: vi.fn(async <T>(work: () => T) => { admitted = true; try { return work(); } finally { admitted = false; } }) },
      remoteConnection: { receipts: vi.fn(() => { expect(admitted).toBe(true); return listed; }) },
    };
    const policy = vi.fn(() => { expect(admitted).toBe(false); return true; });
    const evidence = await readReconciledReceipts(store as unknown as Source, policy);
    expect(store.admission.run).toHaveBeenCalledTimes(1);
    expect(store.remoteConnection.receipts).toHaveBeenCalledTimes(1);
    expect(policy).toHaveBeenCalledTimes(1);
    expect(evidence.has(listed[0])).toBe(true);
  });

  it("an unreadable receipt store gives empty evidence without asking the policy", async () => {
    const policy = vi.fn(() => true);
    const refused = await readReconciledReceipts({ admission: { run: async () => { throw new Error("database_busy"); } }, remoteConnection: { receipts: () => [] } } as unknown as Source, policy);
    const failed = await readReconciledReceipts({ admission: { run: async <T>(work: () => T) => work() },
      remoteConnection: { receipts: () => { throw new Error("worker_receipt_capacity_exhausted"); } } } as unknown as Source, policy);
    expect(policy).not.toHaveBeenCalled();
    expect(refused.has(receipt("a-1", "r-1", audit))).toBe(false);
    expect(failed.has(receipt("a-1", "r-1", audit))).toBe(false);
  });

  it("agrees with the startup admission block on unchanged receipts", () => {
    const table = { "r-1": terminal("reg-a"), "r-2": terminal("reg-b") };
    const receipts = [receipt("a-1", "r-1", audit), receipt("a-2", "r-2", audit)];
    for (const confirmed of [[], ["a-1"], ["a-1", "a-2"]]) {
      const policy = (each: WorkerReceiptSummary) => confirmed.includes(each.assignment.attemptId);
      const evidence = assessReconciledReceipts(receipts, policy);
      expect(hasUnconfirmedRemoteExecution(receipts, id => table[id as keyof typeof table] ?? null, each => evidence.has(each)))
        .toBe(hasUnconfirmedRemoteExecution(receipts, id => table[id as keyof typeof table] ?? null, policy));
    }
  });
});

describe("remote execution settlement of a registration (D3-3b)", () => {
  it("refuses the owner of an unconfirmed execution whose local run is terminal, and only that owner", () => {
    const read = runs({ "r-1": terminal("reg-a") });
    expect(remoteExecutionSettled("reg-a", [receipt("a-1", "r-1")], read, none)).toBe(false);
    expect(remoteExecutionSettled("reg-b", [receipt("a-1", "r-1")], read, none)).toBe(true);
  });

  it("refuses every registration when the owner is unknown: no local run, or one without a registration", () => {
    for (const read of [runs({}), runs({ "r-1": { ...terminal("reg-a"), projectId: "" } as TestRun }), runs({ "r-1": { ...terminal("reg-a"), projectId: undefined } as unknown as TestRun })]) {
      for (const id of ["reg-a", "reg-b"]) expect(remoteExecutionSettled(id, [receipt("a-1", "r-1")], read, none)).toBe(false);
    }
  });

  it("settles confirmed cleanup, a finished admission failure and a verified unchanged reconciliation; never an unverified audit", () => {
    const read = runs({ "r-1": terminal("reg-a") });
    expect(remoteExecutionSettled("reg-a", [receipt("a-1", "r-1", { cleanup: "confirmed" })], read, none)).toBe(true);
    expect(remoteExecutionSettled("reg-a", [receipt("a-1", "r-1", { cleanup: null, lastPhase: "failed" })], read, none)).toBe(true);
    // An audit is unconfirmed whatever its cleanup says, until the policy verified it.
    const audited = receipt("a-1", "r-1", { ...audit, cleanup: "confirmed" });
    expect(remoteExecutionSettled("reg-a", [audited], read, none)).toBe(false);
    expect(remoteExecutionSettled("reg-b", [audited], read, none)).toBe(true);
    expect(remoteExecutionSettled("reg-a", [audited], read, assessReconciledReceipts([audited], () => true))).toBe(true);
  });

  it("a local run finalized with confirmed cleanup settles; one blocking receipt among others decides", () => {
    const finalized = { ...terminal("reg-a"), telemetry: { finalizedAt: "2026-12-01T00:00:00.000Z", cleanup: "confirmed" } } as unknown as TestRun;
    const read = runs({ "r-1": finalized, "r-2": terminal("reg-b"), "r-3": terminal("reg-a") });
    expect(remoteExecutionSettled("reg-a", [receipt("a-1", "r-1")], read, none)).toBe(true);
    expect(remoteExecutionSettled("reg-a", [receipt("a-1", "r-1"), receipt("a-2", "r-2")], read, none)).toBe(true);
    expect(remoteExecutionSettled("reg-a", [receipt("a-1", "r-1"), receipt("a-2", "r-2"), receipt("a-3", "r-3")], read, none)).toBe(false);
  });

  it("reads each local run at most once per call, refuses an empty ID and lets a failed read reach the caller", () => {
    const read = runs({ "r-1": terminal("reg-b") });
    expect(remoteExecutionSettled("reg-a", [receipt("a-1", "r-1"), receipt("a-2", "r-1")], read, none)).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
    expect(remoteExecutionSettled("", [], read, none)).toBe(false);
    expect(remoteExecutionSettled("reg-a", [], read, none)).toBe(true);
    expect(() => remoteExecutionSettled("reg-a", [receipt("a-1", "r-1")], () => { throw new Error("database_busy"); }, none)).toThrow("database_busy");
  });
});
