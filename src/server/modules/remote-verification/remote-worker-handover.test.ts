// test-tier: heavy (child processes, durable SQLite stores)
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nullLogWriter } from "@/server/log-writer";
import { LinuxWorkerRecoveryHost, linuxRecoveryIdentity } from "@/server/infrastructure/git";
import { PreparationError, type EnqueueTestInput, type VerificationPreparationContext } from "@/server/modules/verification";
import { SqliteStateStore } from "@/server/sqlite-store";
import { TestJobManager } from "@/server/test-job-manager";
import { ownedFixtureDatabase } from "@/server/unmanaged-sqlite-fixture";
import type { TestRun } from "@/shared/contracts";
import type { RemoteAssignment, RemoteWorkerReport } from "@/shared/contracts/remote-verification";
import { hasUnconfirmedRemoteExecution, RemoteVerificationWorker, WorkerRecoveryService, type WorkerReceipt } from "./index";
import { addRegistration } from "../../../../tests/support/stored-state";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const dispose of cleanup.splice(0).reverse()) await dispose(); });

const BLOCK = "remote_execution_cleanup_unconfirmed";
const assignment: RemoteAssignment = { requestId: "request", attemptId: "attempt", projectId: "remote-project", workerId: "worker", presetId: "node:test", commitSha: "a".repeat(40) };
const unstarted = { phase: "failed", failureKind: "setup", errorCode: "run_not_started" };
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "wtc-remote-handover-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const databasePath = join(root, "worker.sqlite3"), human = join(root, "human");
  mkdirSync(human);
  const stored = <T>(action: (store: SqliteStateStore) => T): T => { const store = new SqliteStateStore(databasePath); try { return action(store); } finally { store.close(); } };
  const project = stored(store => addRegistration(store, { name: "Worker", repositoryPath: human, port: 3198, executable: "", args: [], launchPreset: "none" }));
  return { root, databasePath, human, project, stored };
}
/** The broker's rule: an attempt is offered until the first report about it. */
function broker() {
  const reports: RemoteWorkerReport[] = [];
  return { reports, poll: () => ({ version: 2 as const, assignments: reports.length ? [] : [assignment], cancellations: [] }),
    report(input: RemoteWorkerReport) { if (!reports.some(report => report.sequence === input.sequence)) reports.push(input); } };
}

describe("a worker process that dies before or at the start of an attempt", () => {
  async function launched(f: ReturnType<typeof fixture>, cache: string) {
    const remote = broker();
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => {
        const input = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { report?: RemoteWorkerReport };
        if (input.report) remote.report(input.report);
        response.writeHead(200); response.end(JSON.stringify(input.report ? { version: 2, acceptedSequence: input.report.sequence } : remote.poll()));
      });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
    const config = join(f.root, "worker.json");
    writeFileSync(config, JSON.stringify({ version: 1, worker: { workerId: "worker", origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, workspaceRoot: join(f.root, "attempts"), allowLoopbackHttpFixture: true,
      mappings: [{ projectId: "remote-project", localProjectId: f.project.id, sourceCachePath: cache, sourceRemote: "origin", presetIds: ["node:test"] }] } }));
    const launch = async (edge?: string) => {
      const child = fork(fileURLToPath(new URL("./fixtures/remote-worker-process.ts", import.meta.url)), [f.databasePath, join(f.root, "worker.lock"), config, ...(edge ? [edge] : [])], { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "pipe", "ipc"] });
      const exited = once(child, "exit");
      let stderr = "";
      child.stderr?.on("data", chunk => { stderr = (stderr + String(chunk)).slice(-2000); });
      cleanup.push(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await exited; } });
      const { admissionBlockReason } = await Promise.race([
        once(child, "message").then(([message]) => message as { admissionBlockReason: string | null }),
        exited.then(() => { throw new Error(`Worker fixture exited before ready: ${stderr}`); }),
      ]);
      return { exited, admissionBlockReason, close: async () => { child.send("close"); await exited; } };
    };
    return { remote, launch };
  }

  it.each([
    { edge: "before-receipt", stored: null, blocked: null, ends: "runs" },
    { edge: "after-receipt", stored: { mayHaveStarted: false, reports: [] }, blocked: null, ends: "unstarted" },
    { edge: "after-first-report", stored: { mayHaveStarted: false, reports: [{ phase: "preparing" }] }, blocked: null, ends: "unstarted" },
    { edge: "before-enqueue", stored: { mayHaveStarted: false, reports: [{ phase: "preparing" }] }, blocked: null, ends: "unstarted" },
    { edge: "after-enqueue", stored: { mayHaveStarted: false, reports: [{ phase: "preparing" }] }, blocked: null, ends: "unstarted" },
    { edge: "before-marker", stored: { mayHaveStarted: false, reports: [{ phase: "preparing" }] }, blocked: null, ends: "unstarted" },
    { edge: "after-marker", stored: { mayHaveStarted: true, reports: [{ phase: "preparing" }], recovery: { provenance: { attemptId: "attempt" } } }, blocked: BLOCK, ends: "uncertain" },
  ])("$edge: the next start blocks only what may have run, and never runs the attempt twice", async ({ edge, stored, blocked, ends }) => {
    const f = fixture(), cache = join(f.root, "cache"), enqueued = ["after-enqueue", "before-marker", "after-marker"].includes(edge);
    // Only these edges need a preparation that gets as far as the marker. Without a clone it ends before that.
    if (edge.endsWith("-marker")) mkdirSync(join(cache, ".git"), { recursive: true, mode: 0o700 });
    const { remote, launch } = await launched(f, cache);
    expect(await (await launch(edge)).exited).toEqual([null, "SIGKILL"]);
    // The preparation runs beside the loop, which may have sent the first report before a marker edge, and no other.
    expect(remote.reports.map(report => report.phase)).toEqual(edge.endsWith("-marker") && remote.reports.length ? ["preparing"] : []);
    const [receipt, queued] = f.stored(store => [store.remoteConnection.receipt("attempt"), ownedFixtureDatabase(store).prepare("SELECT count(*) n FROM test_runs").pluck().get()]);
    if (stored) expect(receipt).toMatchObject(stored); else expect(receipt).toBeNull();
    expect(queued).toBe(enqueued ? 1 : 0);
    if (stored && !blocked) expect(receipt).not.toHaveProperty("recovery");

    const second = await launch();
    expect(second.admissionBlockReason).toBe(blocked);
    await vi.waitFor(() => expect(remote.reports.at(-1)?.phase).toBe(ends === "uncertain" ? "uncertain" : "failed"), { timeout: 10_000 });
    await second.close();
    const phases = remote.reports.map(report => report.phase);
    if (ends === "unstarted") {
      expect(phases).toEqual(["preparing", "failed"]);
      expect(remote.reports[1]).toMatchObject(unstarted);
      expect(remote.reports[1]).not.toHaveProperty("execution");
    } else expect(phases).toEqual(["preparing", ends === "runs" ? "failed" : "uncertain"]);
    f.stored(store => {
      const runs = store.listTestRuns();
      // The attempt nothing had stored is delivered again and has its one run; the others get none now.
      expect(runs).toHaveLength(enqueued || ends === "runs" ? 1 : 0);
      expect(runs.every(run => run.startedAt === null && run.phase === (enqueued ? "interrupted" : "failed"))).toBe(true);
      expect(hasUnconfirmedRemoteExecution(store.remoteConnection.receipts(), id => store.getTestRun(id))).toBe(blocked !== null);
      const { host, boot } = linuxRecoveryIdentity(), connection = store.remoteConnection;
      const recovery = (at: string) => new WorkerRecoveryService(connection, new LinuxWorkerRecoveryHost(f.databasePath, () => ({ host, boot: at })));
      const later = recovery("22222222-2222-4222-8222-222222222222");
      if (!blocked) { expect(() => later.reconcile("attempt", "operation", () => undefined)).toThrow("recovery_not_required"); return; }
      // The journal stored with the marker is what a recovery after a reboot needs.
      expect(recovery(boot).inspect("attempt")).toMatchObject({ blocked: true, recoverable: false, code: "recovery_same_boot_unconfirmed" });
      later.reconcile("attempt", "operation", () => undefined);
      expect(later.inspect("attempt")).toMatchObject({ blocked: false, code: "reconciled_artifacts_retained" });
    });
  }, 40_000);
});

describe("a worker loop that stops before an attempt started", () => {
  function loop(f: ReturnType<typeof fixture>, options: { resolve?: () => Promise<void>; prepare?: (context: VerificationPreparationContext) => Promise<never>; cancelled?: boolean } = {}) {
    const store = new SqliteStateStore(f.databasePath), jobs = new TestJobManager(store, nullLogWriter), remote = broker();
    let open = true;
    const close = async () => { if (!open) return; open = false; await worker.close(); await jobs.shutdown(); store.close(); };
    const input = (): EnqueueTestInput => ({ projectId: f.project.id, actor: "remote-worker:worker",
      worktree: { path: f.human, head: assignment.commitSha, shortHead: "aaaaaaaa", branch: null, detached: true, dirty: false, locked: false, prunable: false },
      command: { preset: { id: "node:test", name: "test", adapter: "node", timeoutMs: 5000 }, executable: process.execPath, args: ["-e", ""], cwd: f.human },
      environment: { environment: {}, mode: "clean", profile: "unit", inheritedServerProfile: null, variableNames: [] },
      preparation: { prepare: options.prepare ?? (() => Promise.reject(new Error("fixture_preparation"))), observe: () => Promise.reject(new Error("unused")), dispose: async () => undefined } } as unknown as EnqueueTestInput);
    const worker = new RemoteVerificationWorker("worker", store.remoteConnection, jobs, id => store.getTestRun(id),
      { resolve: async () => { await options.resolve?.(); return input(); } },
      { poll: async () => ({ ...remote.poll(), cancellations: options.cancelled ? ["attempt"] : [] }), report: async report => remote.report(report) });
    cleanup.push(close);
    return { store, jobs, worker, remote, close };
  }

  it("ends the attempt as not started, and the next start neither blocks nor runs it", async () => {
    const f = fixture();
    let entered!: () => void, release!: () => void;
    const resolving = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
    const first = loop(f, { resolve: async () => { entered(); await gate; } }), enqueue = vi.spyOn(first.jobs, "enqueue");
    const ticking = first.worker.tick(); await resolving;
    expect(first.store.remoteConnection.receipts()).toMatchObject([{ mayHaveStarted: false, lastPhase: "preparing" }]);
    const closing = first.worker.close();
    release(); await ticking; await closing;
    expect(enqueue).not.toHaveBeenCalled();
    expect(first.store.remoteConnection.receipt("attempt")).toMatchObject({ mayHaveStarted: false, reports: [{ phase: "preparing" }, unstarted] });
    await first.close();
    const second = loop(f);
    expect(second.jobs.status().admissionBlockReason).toBeUndefined();
    await second.worker.tick();
    expect(second.remote.reports).toMatchObject([{ phase: "preparing" }, unstarted]);
    expect(second.store.listTestRuns()).toEqual([]);
  });

  it("ends a stored attempt as cancelled when its cancellation was stored with it", async () => {
    const f = fixture();
    f.stored(store => store.remoteConnection.accept({ assignment, localRunId: "run", mayHaveStarted: false, cancellationRequested: true, reports: [], acknowledgedSequence: 0 }));
    const { jobs, worker, remote, store } = loop(f, { cancelled: true });
    expect(jobs.status().admissionBlockReason).toBeUndefined();
    await worker.tick();
    expect(remote.reports).toMatchObject([{ phase: "preparing" }, { phase: "cancelled" }]);
    expect(store.listTestRuns()).toEqual([]);
  });

  it("takes a queue failure after the run was stored for no proof: the run reports its own end", async () => {
    const f = fixture(), { store, jobs, worker } = loop(f), enqueue = jobs.enqueue.bind(jobs);
    let atEnqueue: WorkerReceipt | null = null;
    vi.spyOn(jobs, "enqueue").mockImplementation(input => { atEnqueue = store.remoteConnection.receipt("attempt"); enqueue(input); throw new Error("after the run was stored"); });
    await worker.tick();
    expect(atEnqueue).toMatchObject({ mayHaveStarted: false, reports: [{ phase: "preparing" }] });
    // The run exists, so its own end is reported and not the failure of the queue.
    await vi.waitFor(async () => { await worker.tick(); expect(store.remoteConnection.receipts()[0]).toMatchObject({ lastPhase: "failed" }); }, { timeout: 5000 });
    const [run] = store.listTestRuns() as TestRun[];
    expect(run?.id).toBe(store.remoteConnection.receipts()[0]!.localRunId);
    expect(store.remoteConnection.receipt("attempt")!.reports).toMatchObject([{ phase: "preparing" }, { phase: "failed", failureKind: "setup", execution: { startedAt: null } }]);
    expect(store.remoteConnection.receipt("attempt")!.reports[1]!.errorCode).not.toBe("admission_failed");
  });

  /** Holds the run in its preparation, before the marker. */
  const held = () => {
    let refuse!: (error: Error) => void;
    const gate = new Promise<never>((_resolve, reject) => { refuse = reject; });
    return { refuse, prepare: (context: VerificationPreparationContext) => context.wait(gate) };
  };

  it("leaves a waiting run alone however often it looks, and reports the reason with which the run ends", async () => {
    const f = fixture(), { refuse, prepare } = held(), { store, worker, remote } = loop(f, { prepare });
    for (let index = 0; index < 4; index++) await worker.tick();
    expect(store.remoteConnection.receipts()).toMatchObject([{ mayHaveStarted: false, lastPhase: "preparing", reportCount: 1 }]);
    expect(store.listTestRuns()).toMatchObject([{ phase: "queued" }]);
    refuse(new PreparationError("fixture_refused"));
    await vi.waitFor(async () => { await worker.tick(); expect(remote.reports).toHaveLength(2); }, { timeout: 5000 });
    expect(remote.reports).toMatchObject([{ phase: "preparing" }, { phase: "failed", failureKind: "setup", errorCode: "fixture_refused", execution: { startedAt: null, cleanup: "confirmed" } }]);
  });

  it("ends an attempt whose waiting run was removed", async () => {
    const f = fixture(), { prepare } = held(), { store, worker, remote } = loop(f, { prepare });
    await worker.tick();
    const removed = vi.spyOn(store, "getTestRun").mockReturnValue(null);
    await worker.tick();
    removed.mockRestore();
    expect(remote.reports).toMatchObject([{ phase: "preparing" }, unstarted]);
  });

  it.each([
    ["was still waiting", false, unstarted],
    ["had failed before the worker read it", true, { phase: "failed", failureKind: "setup", errorCode: "fixture_refused" }],
  ] as const)("after an orderly stop, an attempt whose run %s ends once and does not run again", async (_label, fails, end) => {
    const f = fixture(), { refuse, prepare } = held(), first = loop(f, { prepare });
    await first.worker.tick();
    if (fails) {
      refuse(new PreparationError("fixture_refused"));
      await vi.waitFor(() => expect(first.store.listTestRuns()[0]?.telemetry?.finalizedAt).toBeTruthy(), { timeout: 5000 });
    }
    await first.close();
    const second = loop(f);
    expect(second.jobs.status().admissionBlockReason).toBeUndefined();
    for (let index = 0; index < 3; index++) await second.worker.tick();
    // The fixture's broker is a new one: it has only what the second worker sent.
    expect(second.store.remoteConnection.receipt("attempt")!.reports).toMatchObject([{ phase: "preparing" }, end]);
    expect(second.remote.reports.at(-1)).toMatchObject(end);
    expect(second.store.listTestRuns()).toMatchObject([{ phase: fails ? "failed" : "cancelled", startedAt: null }]);
  });
});

it.each([
  ["no marker, as an older worker wrote it", {}, true],
  ["a turned marker", { mayHaveStarted: true }, true],
  ["an unturned marker", { mayHaveStarted: false }, false],
  ["an unturned marker beside a recovery record", { mayHaveStarted: false, recovery: { provenance: {} } }, true],
] as const)("without a local run, %s decides whether admission blocks", (_label, change, blocks) => {
  const f = fixture();
  f.stored(store => {
    store.remoteConnection.accept({ assignment, localRunId: "run", cancellationRequested: false, reports: [], acknowledgedSequence: 0, ...change } as unknown as WorkerReceipt);
    const [summary] = store.remoteConnection.receipts();
    expect(summary).toMatchObject(change);
    expect("mayHaveStarted" in summary!).toBe("mayHaveStarted" in change);
    expect(hasUnconfirmedRemoteExecution([summary!], () => null)).toBe(blocks);
    // Only the literal boolean is the evidence.
    ownedFixtureDatabase(store).prepare("UPDATE remote_worker_receipts SET payload_json=json_set(payload_json,'$.mayHaveStarted',0)").run();
    expect(() => store.remoteConnection.receipts()).toThrow("worker_receipt_metadata_invalid");
  });
});
