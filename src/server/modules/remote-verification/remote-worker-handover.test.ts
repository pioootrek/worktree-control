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
import type { EnqueueTestInput } from "@/server/modules/verification";
import { SqliteStateStore } from "@/server/sqlite-store";
import { TestJobManager } from "@/server/test-job-manager";
import { ownedFixtureDatabase } from "@/server/unmanaged-sqlite-fixture";
import type { TestRun } from "@/shared/contracts";
import type { RemoteAssignment, RemoteWorkerReport } from "@/shared/contracts/remote-verification";
import { hasUnconfirmedRemoteExecution, RemoteVerificationWorker, type WorkerReceipt } from "./index";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { vi.restoreAllMocks(); for (const dispose of cleanup.splice(0).reverse()) await dispose(); });

const BLOCK = "remote_execution_cleanup_unconfirmed";
const assignment: RemoteAssignment = { requestId: "request", attemptId: "attempt", projectId: "remote-project", workerId: "worker", presetId: "node:test", commitSha: "a".repeat(40) };
const unstarted = { phase: "failed", failureKind: "setup", errorCode: "worker_stopped_before_queue" };
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "wtc-remote-handover-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const databasePath = join(root, "worker.sqlite3"), human = join(root, "human");
  mkdirSync(human);
  const stored = <T>(action: (store: SqliteStateStore) => T): T => { const store = new SqliteStateStore(databasePath); try { return action(store); } finally { store.close(); } };
  const project = stored(store => store.addProject({ name: "Worker", repositoryPath: human, port: 3198, executable: "", args: [], launchPreset: "none" }));
  return { root, databasePath, human, project, stored };
}
/** The broker's rule: an attempt is offered until the first report about it. */
function broker() {
  const reports: RemoteWorkerReport[] = [];
  return { reports, poll: () => ({ version: 2 as const, assignments: reports.length ? [] : [assignment], cancellations: [] }),
    report(input: RemoteWorkerReport) { if (!reports.some(report => report.sequence === input.sequence)) reports.push(input); } };
}

describe("a worker process that dies while it accepts an assignment", () => {
  async function launched(f: ReturnType<typeof fixture>) {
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
      // No clone is there: a run that does reach the queue ends in its preparation.
      mappings: [{ projectId: "remote-project", localProjectId: f.project.id, sourceCachePath: join(f.root, "absent"), sourceRemote: "origin", presetIds: ["node:test"] }] } }));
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
    { edge: "after-receipt", stored: { handedOver: false, reports: [] }, blocked: null, ends: "unstarted" },
    { edge: "after-first-report", stored: { handedOver: false, reports: [{ phase: "preparing" }] }, blocked: null, ends: "unstarted" },
    { edge: "after-flag", stored: { handedOver: true, reports: [{ phase: "preparing" }] }, blocked: BLOCK, ends: "uncertain" },
    { edge: "after-enqueue", stored: { handedOver: true, reports: [{ phase: "preparing" }] }, blocked: BLOCK, ends: "uncertain" },
  ])("$edge: the next start blocks only what may have run, and never hands the attempt over twice", async ({ edge, stored, blocked, ends }) => {
    const f = fixture(), { remote, launch } = await launched(f);
    expect(await (await launch(edge)).exited).toEqual([null, "SIGKILL"]);
    expect(remote.reports).toEqual([]);
    const [receipt, queued] = f.stored(store => [store.remoteConnection.receipt("attempt"), ownedFixtureDatabase(store).prepare("SELECT count(*) n FROM test_runs").pluck().get()]);
    if (stored) expect(receipt).toMatchObject(stored); else expect(receipt).toBeNull();
    expect(queued).toBe(edge === "after-enqueue" ? 1 : 0);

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
      expect(runs).toHaveLength(edge === "after-enqueue" || ends === "runs" ? 1 : 0);
      expect(runs.every(run => run.startedAt === null)).toBe(true);
      expect(hasUnconfirmedRemoteExecution(store.remoteConnection.receipts(), id => store.getTestRun(id))).toBe(blocked !== null);
    });
  }, 40_000);
});

describe("a worker loop that stops while it accepts an assignment", () => {
  function loop(f: ReturnType<typeof fixture>, options: { resolve?: () => Promise<void>; cancelled?: boolean } = {}) {
    const store = new SqliteStateStore(f.databasePath), jobs = new TestJobManager(store, nullLogWriter), remote = broker();
    let open = true;
    const close = async () => { if (!open) return; open = false; await worker.close(); await jobs.shutdown(); store.close(); };
    const input = (): EnqueueTestInput => ({ projectId: f.project.id, actor: "remote-worker:worker",
      worktree: { path: f.human, head: assignment.commitSha, shortHead: "aaaaaaaa", branch: null, detached: true, dirty: false, locked: false, prunable: false },
      command: { preset: { id: "node:test", name: "test", adapter: "node", timeoutMs: 5000 }, executable: process.execPath, args: ["-e", ""], cwd: f.human },
      environment: { environment: {}, mode: "clean", profile: "unit", inheritedServerProfile: null, variableNames: [] },
      preparation: { prepare: () => Promise.reject(new Error("fixture_preparation")), observe: () => Promise.reject(new Error("unused")), dispose: async () => undefined } } as unknown as EnqueueTestInput);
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
    expect(first.store.remoteConnection.receipts()).toMatchObject([{ handedOver: false, lastPhase: "preparing" }]);
    const closing = first.worker.close();
    release(); await ticking; await closing;
    expect(enqueue).not.toHaveBeenCalled();
    expect(first.store.remoteConnection.receipt("attempt")).toMatchObject({ handedOver: false, reports: [{ phase: "preparing" }, unstarted] });
    await first.close();
    const second = loop(f);
    expect(second.jobs.status().admissionBlockReason).toBeUndefined();
    await second.worker.tick();
    expect(second.remote.reports).toMatchObject([{ phase: "preparing" }, unstarted]);
    expect(second.store.listTestRuns()).toEqual([]);
  });

  it("ends a stored attempt as cancelled when its cancellation was stored with it", async () => {
    const f = fixture();
    f.stored(store => store.remoteConnection.accept({ assignment, localRunId: "run", handedOver: false, cancellationRequested: true, reports: [], acknowledgedSequence: 0 }));
    const { jobs, worker, remote, store } = loop(f, { cancelled: true });
    expect(jobs.status().admissionBlockReason).toBeUndefined();
    await worker.tick();
    expect(remote.reports).toMatchObject([{ phase: "preparing" }, { phase: "cancelled" }]);
    expect(store.listTestRuns()).toEqual([]);
  });

  it("records the hand-over before the queue has the run, and takes a queue failure after that for no proof", async () => {
    const f = fixture(), { store, jobs, worker } = loop(f), enqueue = jobs.enqueue.bind(jobs);
    let atEnqueue: WorkerReceipt | null = null;
    vi.spyOn(jobs, "enqueue").mockImplementation(input => { atEnqueue = store.remoteConnection.receipt("attempt"); enqueue(input); throw new Error("after the run was stored"); });
    await worker.tick();
    expect(atEnqueue).toMatchObject({ handedOver: true, reports: [{ phase: "preparing" }] });
    // The run exists, so its own end is reported and not the failure of the queue.
    await vi.waitFor(async () => { await worker.tick(); expect(store.remoteConnection.receipts()[0]).toMatchObject({ lastPhase: "failed" }); }, { timeout: 5000 });
    const [run] = store.listTestRuns() as TestRun[];
    expect(run?.id).toBe(store.remoteConnection.receipts()[0]!.localRunId);
    expect(store.remoteConnection.receipt("attempt")!.reports).toMatchObject([{ phase: "preparing" }, { phase: "failed", failureKind: "setup", execution: { startedAt: null } }]);
    expect(store.remoteConnection.receipt("attempt")!.reports[1]!.errorCode).not.toBe("admission_failed");
  });
});

it.each([
  ["no flag, as an older worker wrote it", {}, true],
  ["a turned flag", { handedOver: true }, true],
  ["an unturned flag", { handedOver: false }, false],
  ["an unturned flag beside a recovery record", { handedOver: false, recovery: { provenance: {} } }, true],
] as const)("without a local run, %s decides whether admission blocks", (_label, change, blocks) => {
  const f = fixture();
  f.stored(store => {
    store.remoteConnection.accept({ assignment, localRunId: "run", cancellationRequested: false, reports: [], acknowledgedSequence: 0, ...change } as unknown as WorkerReceipt);
    const [summary] = store.remoteConnection.receipts();
    expect(summary).toMatchObject(change);
    expect("handedOver" in summary!).toBe("handedOver" in change);
    expect(hasUnconfirmedRemoteExecution([summary!], () => null)).toBe(blocks);
    // Only the literal boolean is the evidence.
    ownedFixtureDatabase(store).prepare("UPDATE remote_worker_receipts SET payload_json=json_set(payload_json,'$.handedOver',0)").run();
    expect(() => store.remoteConnection.receipts()).toThrow("worker_receipt_metadata_invalid");
  });
});
