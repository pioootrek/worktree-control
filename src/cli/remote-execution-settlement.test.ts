import { describe, expect, it, vi } from "vitest";
import { hasUnconfirmedRemoteExecution, type WorkerReceiptSummary } from "../server/modules/remote-verification";
import type { TestRun } from "../shared/contracts";
import { assessReconciledReceipts, readReconciledReceipts, remoteExecutionSettled } from "./remote-execution-settlement";

const receipt = (attemptId: string, localRunId: string, extra: Record<string, unknown> = {}) =>
  ({ assignment: { attemptId }, localRunId, cleanup: "pending", lastPhase: "running", reportCount: 1, acknowledgedSequence: 1, cancellationRequested: false, ...extra }) as unknown as WorkerReceiptSummary;
const audit = { recovery: { provenance: { attemptId: "a-1", localRunId: "r-1", boot: "boot-1", signature: "p-1" },
  audit: { operationId: "op-1", principalId: "owner", attemptId: "a-1", boot: "boot-2", provenanceSignature: "p-1", signature: "s-1" } } };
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

  it("recognizes the same policy inputs read again and nothing whose policy inputs changed, including an audit added later", () => {
    const verified = receipt("a-1", "r-1", audit);
    const evidence = assessReconciledReceipts([verified, receipt("a-9", "r-9")], each => each === verified);
    expect(evidence.has(JSON.parse(JSON.stringify(verified)) as WorkerReceiptSummary)).toBe(true);
    // Report progress is not a policy input.
    expect(evidence.has(receipt("a-1", "r-1", { ...audit, cleanup: "unknown" }))).toBe(true);
    expect(evidence.has(receipt("a-1", "r-2", audit))).toBe(false);
    expect(evidence.has(receipt("a-1", "r-1", { recovery: { ...audit.recovery, audit: { operationId: "op-2", principalId: "owner" } } }))).toBe(false);
    expect(evidence.has(receipt("a-9", "r-9", audit))).toBe(false);
    // A malformed receipt is not recognized and does not throw.
    expect(evidence.has({} as WorkerReceiptSummary)).toBe(false);
  });

  // The trusted policy's own gate: it never confirms a receipt without an audit (`WorkerRecoveryService.isReconciled`).
  const auditedOnly = (each: WorkerReceiptSummary) => !!each.recovery?.audit;
  /** The receipt the controller assessed at startup: still running, one report, acknowledged. */
  const running = () => receipt("a-1", "r-1", audit);
  /** Progress the worker made after the assessment: a collected report or ACK. None of it is a policy input. */
  const progress: Record<string, Record<string, unknown>> = {
    "collected success": { ...audit, lastPhase: "succeeded", cleanup: "confirmed", reportCount: 2, acknowledgedSequence: 1 },
    "collected success, acknowledged": { ...audit, lastPhase: "succeeded", cleanup: "confirmed", reportCount: 2, acknowledgedSequence: 2 },
    "collected uncertain": { ...audit, lastPhase: "uncertain", cleanup: "unknown", reportCount: 2, acknowledgedSequence: 1 },
    "collected uncertain, acknowledged": { ...audit, lastPhase: "uncertain", cleanup: "unknown", reportCount: 2, acknowledgedSequence: 2 },
    "collected without cleanup": { ...audit, lastPhase: "failed", cleanup: null, reportCount: 3, acknowledgedSequence: 3 },
    "cancellation requested": { ...audit, cancellationRequested: true },
  };

  it("a running receipt verified at startup stays recognized after later reports and ACKs: they are not policy inputs", () => {
    const evidence = assessReconciledReceipts([running()], auditedOnly);
    for (const [name, change] of Object.entries(progress)) {
      const later = receipt("a-1", "r-1", change);
      expect(evidence.has(later), name).toBe(true);
      // The owner, and another registration, stay settled, also once the local run is gone.
      for (const read of [runs({ "r-1": terminal("reg-a") }), runs({})]) {
        for (const id of ["reg-a", "reg-b"]) expect(remoteExecutionSettled(id, [later], read, evidence), `${name} ${id}`).toBe(true);
      }
    }
  });

  it("a verified receipt whose assignment, local run ID, provenance or audit changed, or whose audit or journal is gone, is not recognized", () => {
    const evidence = assessReconciledReceipts([running()], auditedOnly);
    const { provenance, audit: sealed } = audit.recovery;
    const changed: Record<string, WorkerReceiptSummary> = {
      "assignment field": { ...running(), assignment: { attemptId: "a-1", workerId: "worker-2" } } as unknown as WorkerReceiptSummary,
      "assignment attempt": receipt("a-2", "r-1", audit),
      "local run ID": receipt("a-1", "r-2", audit),
      "provenance boot": receipt("a-1", "r-1", { recovery: { provenance: { ...provenance, boot: "boot-3" }, audit: sealed } }),
      "provenance attempt": receipt("a-1", "r-1", { recovery: { provenance: { ...provenance, attemptId: "a-2" }, audit: sealed } }),
      "provenance field added": receipt("a-1", "r-1", { recovery: { provenance: { ...provenance, extra: 1 }, audit: sealed } }),
      "audit boot": receipt("a-1", "r-1", { recovery: { provenance, audit: { ...sealed, boot: "boot-1" } } }),
      "audit attempt": receipt("a-1", "r-1", { recovery: { provenance, audit: { ...sealed, attemptId: "a-2" } } }),
      "audit signature": receipt("a-1", "r-1", { recovery: { provenance, audit: { ...sealed, signature: "s-2" } } }),
      "audit removed": receipt("a-1", "r-1", { recovery: { provenance } }),
      "journal removed": receipt("a-1", "r-1"),
      "journal field added": receipt("a-1", "r-1", { recovery: { ...audit.recovery, extra: 1 } }),
    };
    const read = runs({ "r-1": terminal("reg-a") });
    for (const [name, each] of Object.entries(changed)) {
      expect(evidence.has(each), name).toBe(false);
      // Unrecognized, a pending running receipt blocks its owner, so only a later boot's assessment settles it.
      if (each.localRunId === "r-1") expect(remoteExecutionSettled("reg-a", [each], read, evidence), name).toBe(false);
    }
    // Changed policy inputs are not rescued by progress the worker made since.
    expect(evidence.has(receipt("a-1", "r-2", progress["collected success"]))).toBe(false);
  });

  it("an uncollected receipt without an audit is never recognized: it still blocks its owner until the worker collects it", () => {
    const finished = { ...terminal("reg-a"), phase: "passed", telemetry: { finalizedAt: "2026-12-01T00:00:00.000Z", cleanup: "confirmed" } } as unknown as TestRun;
    const uncollected = receipt("a-1", "r-1", { cleanup: null, lastPhase: "running" });
    const evidence = assessReconciledReceipts([uncollected], auditedOnly);
    expect(evidence.has(uncollected)).toBe(false);
    expect(remoteExecutionSettled("reg-a", [uncollected], runs({ "r-1": finished }), evidence)).toBe(false);
    expect(remoteExecutionSettled("reg-b", [uncollected], runs({ "r-1": finished }), evidence)).toBe(true);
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

  // A local run finished with confirmed (or not required) cleanup, before the worker collected it into the receipt.
  const finalized = (projectId: string, cleanup: string) =>
    ({ ...terminal(projectId), phase: "passed", telemetry: { finalizedAt: "2026-12-01T00:00:00.000Z", cleanup } }) as unknown as TestRun;
  const uncollected = (attemptId: string, localRunId: string) => receipt(attemptId, localRunId, { cleanup: null, lastPhase: "running" });
  const collected = (attemptId: string, localRunId: string, cleanup: string) => receipt(attemptId, localRunId, { cleanup, lastPhase: "succeeded", reportCount: 2 });

  it("before the worker collected a finished local run, its telemetry settles nothing: the owner is refused, another registration is free", () => {
    for (const cleanup of ["confirmed", "not_required"]) {
      const read = runs({ "r-1": finalized("reg-a", cleanup) });
      // The startup admission block, which may read the local run, does not block: only settlement waits for the receipt.
      expect(hasUnconfirmedRemoteExecution([uncollected("a-1", "r-1")], read)).toBe(false);
      expect(remoteExecutionSettled("reg-a", [uncollected("a-1", "r-1")], read, none), cleanup).toBe(false);
      expect(remoteExecutionSettled("reg-b", [uncollected("a-1", "r-1")], read, none), cleanup).toBe(true);
    }
  });

  it("after the worker collected it the receipt stands on its own, also once the local run is gone", () => {
    for (const cleanup of ["confirmed", "not_required"]) {
      const read = runs({ "r-1": finalized("reg-a", cleanup) });
      for (const id of ["reg-a", "reg-b"]) expect(remoteExecutionSettled(id, [collected("a-1", "r-1", cleanup)], read, none), cleanup).toBe(true);
      // A settled receipt needs no local run: none is read, and a detach that removed it leaves nothing unconfirmed.
      expect(read).not.toHaveBeenCalled();
      for (const id of ["reg-a", "reg-b"]) expect(remoteExecutionSettled(id, [collected("a-1", "r-1", cleanup)], runs({}), none), cleanup).toBe(true);
    }
    // An uncertain outcome with confirmed cleanup is as final; an unknown cleanup collected from the run is not.
    expect(remoteExecutionSettled("reg-a", [receipt("a-1", "r-1", { cleanup: "confirmed", lastPhase: "uncertain" })], runs({}), none)).toBe(true);
    expect(remoteExecutionSettled("reg-b", [receipt("a-1", "r-1", { cleanup: "unknown", lastPhase: "uncertain" })], runs({}), none)).toBe(false);
  });

  it("an attempt that provably never started settles, also when its run ended uncollected or is gone; a contradiction does not", () => {
    const unstarted = receipt("a-1", "r-1", { mayHaveStarted: false, cleanup: null, lastPhase: "preparing" });
    for (const read of [runs({ "r-1": finalized("reg-a", "not_required") }), runs({ "r-1": terminal("reg-a") }), runs({})]) {
      expect(remoteExecutionSettled("reg-a", [unstarted], read, none)).toBe(true);
    }
    for (const change of [{ mayHaveStarted: true }, { mayHaveStarted: undefined }, { lastPhase: "running" }, { cleanup: "unknown" }, { recovery: { provenance: {} } }]) {
      expect(remoteExecutionSettled("reg-a", [{ ...unstarted, ...change } as unknown as WorkerReceiptSummary], runs({ "r-1": terminal("reg-a") }), none), JSON.stringify(change)).toBe(false);
    }
  });

  it("an uncollected execution whose local run is missing or names no registration refuses every registration", () => {
    for (const read of [runs({}), runs({ "r-1": { ...finalized("reg-a", "confirmed"), projectId: "" } as TestRun })]) {
      for (const id of ["reg-a", "reg-b"]) expect(remoteExecutionSettled(id, [uncollected("a-1", "r-1")], read, none)).toBe(false);
    }
  });

  it("one blocking receipt among settled ones decides, and only for its own registration", () => {
    const read = runs({ "r-1": finalized("reg-a", "confirmed"), "r-2": terminal("reg-b"), "r-3": finalized("reg-a", "not_required") });
    // A receipt of reg-a that stands on its own, and an unconfirmed one of reg-b.
    expect(remoteExecutionSettled("reg-a", [collected("a-1", "r-1", "confirmed"), receipt("a-2", "r-2")], read, none)).toBe(true);
    expect(remoteExecutionSettled("reg-b", [collected("a-1", "r-1", "confirmed"), receipt("a-2", "r-2")], read, none)).toBe(false);
    // An uncollected receipt of reg-a decides for reg-a; reg-c stays free.
    const mixed = [collected("a-1", "r-1", "confirmed"), receipt("a-2", "r-2"), uncollected("a-3", "r-3")];
    expect(remoteExecutionSettled("reg-a", mixed, read, none)).toBe(false);
    expect(remoteExecutionSettled("reg-c", mixed, read, none)).toBe(true);
    // Only the blocking receipts' local runs were read to attribute them, once per call.
    expect(read.mock.calls.map(([id]) => id).sort()).toEqual(["r-2", "r-2", "r-2", "r-2", "r-3", "r-3"]);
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
