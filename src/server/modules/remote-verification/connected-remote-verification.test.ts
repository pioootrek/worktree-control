// test-tier: heavy (network listeners, child processes)
import { configurationFixture } from "@/server/configuration-fixture";
import { randomUUID } from "node:crypto";
import { WorkerRecoveryService } from "./index";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createServer, type Server } from "node:http";
import { AuthenticationRequestBudget } from "@/server/bootstrap/authentication-request-budget";
import { initializeOperationRetention } from "@/server/bootstrap/operation-retention";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { acquireControllerLock, ControllerAlreadyRunningError } from "@/server/controller-lock";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { execFileSync, fork } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SqliteStateStore } from "@/server/sqlite-store";
import { ownedFixtureDatabase } from "@/server/unmanaged-sqlite-fixture";
import { scopedAgent, tokenModeIdentity } from "@/server/infrastructure/sqlite/fixtures/token-mode-identity";
import { ProjectLifecycle } from "@/server/modules/lifecycle";
import { GitCommandAdmission, SystemGitWorktreeReader } from "@/server/git-worktrees";
import { LinuxWorkerRecoveryHost, SystemRemoteVerificationWorkspacePreparer, SystemRemoteWorkerExecution } from "@/server/infrastructure/git";
import { ProcessManager } from "@/server/process-manager";
import { OwnedProcessGroup } from "@/server/owned-process-group";
import { TestJobManager } from "@/server/test-job-manager";
import { nullLogWriter } from "@/server/log-writer";
import { NodeTestCommandAdapter, ProjectTestCommandResolver } from "@/server/test-command";
import { createOperationsHttp } from "@/server/transports/operations-http";
import { createOperationsMcp } from "@/server/transports/operations-mcp";
import { createRemoteVerificationServer } from "@/server/transports/remote-verification-http";
import { HttpRemoteWorkerTransport } from "@/server/transports/remote-worker-http";
import { RemoteVerificationAttemptService } from "./remote-verification-attempt-service";
import { RemoteVerificationWorker } from "./remote-worker";
import { REMOTE_REPORT_MAX_ENVELOPE_BYTES } from "@/shared/contracts/remote-verification";
import type { RemoteInput, RemoteOperationId } from "@/shared/contracts/remote-operations";
import type { RemoteResult } from "@/shared/contracts/remote-results";
import type { RemoteWorkerReport } from "@/shared/contracts/remote-verification";
import { addRegistration } from "../../../../tests/support/stored-state";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose(); vi.unstubAllEnvs(); });
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
class FixtureNodeAdapter extends NodeTestCommandAdapter {
  override resolve(path: string, presetId: string) { const resolved = super.resolve(path, presetId); return { ...resolved, executable: process.execPath, args: ["check.cjs"] }; }
}

async function fixture(realCommands = false) {
  const root = mkdtempSync(join(tmpdir(), "wtc-connected-remote-"));
  cleanup.push(async () => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, "remote.git"), seed = join(root, "seed"), human = join(root, "human"), cache = join(root, "cache"), workspaces = join(root, "attempts");
  execFileSync("git", ["init", "-q", "--bare", "--initial-branch=main", remote]);
  execFileSync("git", ["init", "-q", "-b", "main", seed]);
  git(seed, "config", "user.email", "fixture@example.invalid"); git(seed, "config", "user.name", "Fixture");
  writeFileSync(join(seed, "package.json"), JSON.stringify({ scripts: { test: "node check.cjs" } }));
  const commit = (script: string, message: string) => {
    writeFileSync(join(seed, "check.cjs"), script); git(seed, "add", "."); git(seed, "commit", "-qm", message); return git(seed, "rev-parse", "HEAD");
  };
  const failedSha = commit("console.log('FAIL:'+process.env.CONTROLLER_SECRET);process.exit(1)", "failing check");
  git(seed, "remote", "add", "origin", remote); git(seed, "push", "-q", "-u", "origin", "main");
  execFileSync("git", ["clone", "-q", remote, human]); execFileSync("git", ["clone", "-q", "--no-checkout", remote, cache]);
  const fixedSha = commit("for(let i=0;i<240;i++)console.log('x'.repeat(2100));console.log('PASS:'+process.env.CONTROLLER_SECRET);", "fixed check");
  git(seed, "push", "-q", "origin", "main");
  writeFileSync(join(human, "uncommitted.txt"), "preserve human work");
  const controllerPath = join(root, "controller.sqlite3"), controllerStore = new SqliteStateStore(controllerPath);
  const workerStore = new SqliteStateStore(join(root, "worker.sqlite3"));
  cleanup.push(async () => { workerStore.close(); });
  // The controller is in token mode: one installation token submits requests, registers the worker and is what the worker signs in with.
  const { installation, authentication, installationToken } = tokenModeIdentity(controllerStore);
  const at = new Date().toISOString();
  controllerStore.saveKnowledgeProject({ id: "remote-project", name: "Fixture", status: "active", revision: 1, createdAt: at, updatedAt: at }, "fixture");
  const local = addRegistration(workerStore, { name: "Worker fixture", repositoryPath: human, port: 3199, executable: "", args: [], launchPreset: "none" });
  const listen = async (server: Pick<Server, "listen" | "address">) => {
    await new Promise<void>(resolve => { server.listen(0, "127.0.0.1", () => resolve()); });
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  };
  const mounted = async (adapter: { handle: ReturnType<typeof createOperationsHttp>["handle"]; stop(): void; drain(): Promise<unknown> }) => {
    const server = createServer((request, response) => { void adapter.handle(request, response); });
    const close = async () => { adapter.stop(); await adapter.drain(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); };
    return { origin: await listen(server), close };
  };
  /** A controller over its store: the operations with the listener of the dashboard and the one of the workers. */
  const start = async (store: SqliteStateStore) => {
    let stopped: Promise<void> | null = null;
    const open: Array<() => Promise<void>> = [async () => store.close()];
    const stop = () => stopped ??= (async () => { for (const close of open.reverse()) await close(); })();
    cleanup.push(stop);
    const retention = await initializeOperationRetention({ store, now: Date.now, logs: nullLogWriter });
    const operations = buildOperationsRuntime({
      store, activeMode: "token", now: Date.now, logs: nullLogWriter, provider: null, retention,
      listeners: { api: () => true, mcp: () => true, worker: () => true, unix: () => true },
      eligibility: { controllerEligible: () => true, providerSessionEligible: () => false }, requestBudget: new AuthenticationRequestBudget(16, 4),
      projectReads: { placement: { statusSummary: () => ({ phase: "stopped" as const, worktreePath: null, startedAt: null }) }, git: { listTrees: async () => [], worktreeDirty: async () => false } },
    });
    if (!operations.supported) throw new Error("token mode expected");
    const api = await mounted(createOperationsHttp({ runtime: operations, listener: "api" }));
    open.push(api.close);
    const server = createRemoteVerificationServer({ operations, allowLoopbackHttpFixture: true });
    open.push(server.close);
    const origin = await listen(server.server);
    return { store, operations, api: api.origin, origin, stop, workerTransport: new HttpRemoteWorkerTransport(origin, "worker", () => token, true) };
  };
  let token = installationToken;
  let controller = await start(controllerStore);
  const post = (base: string, operation: string, input: unknown, bearer: string | null, key?: string) => fetch(`${base}/api/operations/${operation}`, {
    method: "POST", headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}), ...(key ? { "Idempotency-Key": key } : {}) }, body: JSON.stringify(input),
  });
  /** One operation as the installation: its result, or an error with the reason of the refusal. */
  const call = async <N extends RemoteOperationId>(operation: N, input: RemoteInput<N>, key?: string): Promise<RemoteResult<N>> => {
    const reply = await post(operation.startsWith("worker.") && operation !== "worker.register" ? controller.origin : controller.api, operation, input, token, key);
    const body = await reply.json() as RemoteResult<N> & { error?: { reason: string } };
    if (!reply.ok) throw new Error(body.error?.reason ?? `status ${reply.status}`);
    return body;
  };
  const register = (presetIds = ["node:test"]) => call("worker.register", { projectId: "remote-project", workerId: "worker", name: "Fixture", presetIds });
  await register();
  const processes = new ProcessManager(() => undefined, nullLogWriter);
  const lifecycle = new ProjectLifecycle(workerStore, processes);
  const admission = new GitCommandAdmission();
  const reader = new SystemGitWorktreeReader(admission);
  const jobs = new TestJobManager(workerStore, nullLogWriter);
  let workerRetired = false, unknownCleanup = false;
  cleanup.push(async () => {
    if (unknownCleanup) await expect(jobs.shutdown()).rejects.toThrow(); else if (!workerRetired) await jobs.shutdown();
    reader.close();
  });
  const mappings = [{ projectId: "remote-project", localProjectId: local.id, sourceCachePath: cache, sourceRemote: "origin", presetIds: ["node:test"] }];
  const execution = new SystemRemoteWorkerExecution("worker", mappings, workerStore, lifecycle, reader, new ProjectTestCommandResolver([realCommands ? new NodeTestCommandAdapter() : new FixtureNodeAdapter()]), new SystemRemoteVerificationWorkspacePreparer(workspaces, admission), workspaces, new WorkerRecoveryService(workerStore.remoteConnection, new LinuxWorkerRecoveryHost(join(root, "worker.sqlite3"))), join(root, "worker.sqlite3"));
  let disconnected = false;
  let pollDisconnected = false;
  let loseAck = false;
  const transport = {
    poll: () => { if (pollDisconnected) return Promise.reject(new Error("fixture poll disconnected")); return controller.workerTransport.poll(); },
    report: async (report: RemoteWorkerReport) => {
      if (disconnected) throw new Error("fixture upload disconnected");
      await controller.workerTransport.report(report);
      if (loseAck) { loseAck = false; throw new Error("fixture ACK lost"); }
    },
  };
  const worker = new RemoteVerificationWorker("worker", workerStore.remoteConnection, jobs, id => workerStore.getTestRun(id), execution, transport);
  cleanup.push(() => worker.close());
  const submit = async (sha: string, key = sha) => {
    const { requestId: id } = await call("remote_verification.submit", { projectId: "remote-project", workerId: "worker", commitSha: sha, presetId: "node:test" }, key);
    return { id };
  };
  /** The request with its report and that report's output, which are two reads. */
  const status = async (requestId: string) => {
    const { report, ...request } = await call("remote_verification.get", { requestId });
    const { sequence, logs } = await call("remote_verification.get_logs", { requestId });
    return { ...request, result: report && sequence === report.sequence ? { ...report, logs } : null };
  };
  const finish = async (requestId: string) => {
    await vi.waitFor(async () => { await worker.tick(); expect((await status(requestId)).phase).toBe("completed"); }, { timeout: 15_000, interval: 40 });
    return status(requestId);
  };
  const recover = () => new RemoteVerificationAttemptService(controller.store, controller.store.remoteConnection).recoverInterruptedAttempts();
  /** Another controller process over the same database, which recovers as every start does. */
  const restart = async () => { await controller.stop(); controller = await start(new SqliteStateStore(controllerPath)); return recover(); };
  const retireWorker = async () => { await worker.close(); await jobs.shutdown(); workerStore.close(); workerRetired = true; };
  const connectMcp = async () => {
    const mcp = await mounted(createOperationsMcp({ runtime: controller.operations })), endpoint = new URL("/mcp/operations", mcp.origin);
    cleanup.push(mcp.close);
    const client = new Client({ name: "remote-verification-fixture", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    cleanup.push(() => client.close());
    return client;
  };
  return { root, seed, human, workspaces, failedSha, fixedSha, connectMcp, retireWorker, expectUnknownCleanup: () => { unknownCleanup = true; }, jobs, get controllerStore() { return controller.store; }, workerStore, installation, installationToken,
    rotate: () => { token = authentication.rotateToken("fixture").token; }, post, call, register, status, recover, restart, get origin() { return controller.origin; }, worker, transport, execution, mappings, submit, finish,
    disconnect: (value: boolean) => { disconnected = value; }, disconnectPoll: (value: boolean) => { pollDisconnected = value; }, loseAck: () => { loseAck = true; }, commit };
}

describe("connected remote verification (isolated fixtures, not real-worker acceptance)", () => {
  it("submits failing/fixed pushed commits and reads their results/logs through an actual MCP client and default command adapter", async () => {
    const f = await fixture(true);
    const client = await f.connectMcp();
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(expect.arrayContaining([
      "remote_verification_submit", "remote_verification_get", "remote_verification_get_logs", "remote_verification_cancel",
    ]));
    const call = async <N extends RemoteOperationId>(name: N, args: RemoteInput<N> & { idempotencyKey?: string }) => {
      const result = await client.callTool({ name: name.replace(".", "_"), arguments: args });
      expect(result.isError).not.toBe(true);
      return result.structuredContent as unknown as RemoteResult<N>;
    };
    const requests: string[] = [];
    for (const [sha, expected] of [[f.failedSha, "failed"], [f.fixedSha, "succeeded"]]) {
      const input = { projectId: "remote-project", workerId: "worker", commitSha: sha, presetId: "node:test", idempotencyKey: sha };
      const { requestId } = await call("remote_verification.submit", input);
      requests.push(requestId);
      expect((await call("remote_verification.submit", input)).requestId).toBe(requestId);
      await vi.waitFor(async () => {
        await f.worker.tick();
        expect((await call("remote_verification.get", { requestId })).attempt).toMatchObject({ phase: expected, executedCommitSha: sha });
      }, { timeout: 15_000, interval: 50 });
      expect((await call("remote_verification.get_logs", { requestId })).logs.join("\n")).toContain(expected === "failed" ? "FAIL:" : "PASS:");
      const result = await call("remote_verification.get", { requestId });
      console.info("remote-fixture-result", JSON.stringify({ fixtureOnly: true, requestId,
        attemptId: result.attempt?.attemptId, requestedCommitSha: sha, executedCommitSha: result.report?.executedCommitSha,
        phase: result.attempt?.phase, exitCode: result.report?.exitCode }));
    }
    expect(requests[0]).not.toBe(requests[1]);
    expect(f.workerStore.listTestRuns()).toHaveLength(2);
    const { requestId: pending } = await call("remote_verification.submit", { projectId: "remote-project", workerId: "worker", commitSha: f.fixedSha, presetId: "node:test", idempotencyKey: "cancel-before-delivery" });
    expect(await call("remote_verification.cancel", { requestId: pending })).toMatchObject({ phase: "cancelled", cancellationRequested: true });
    await f.worker.tick();
    expect((await call("remote_verification.get", { requestId: pending })).phase).toBe("cancelled");
    expect(f.workerStore.listTestRuns()).toHaveLength(2);
  }, 40_000);

  it.each([
    { edge: "confirmed", name: "quarantines real worker process death and restart without replaying the accepted command" },
    { edge: "pending", name: "requires protected fence recovery after real worker death during an authority transaction" },
  ] as const)("$name", async ({ edge }) => {
    const f = await fixture(true);
    const startedFile = join(f.root, "executions"), finishedFile = join(f.root, "process-finished"), descendantFile = join(f.root, "descendant-alive"), launcherFile = join(f.root, "launcher-finished");
    const releaseLauncher = join(f.root, "release-launcher"), releaseDescendant = join(f.root, "release-descendant");
    let workerCrashed = false;
    cleanup.push(async () => {
      writeFileSync(releaseLauncher, "release"); writeFileSync(releaseDescendant, "release");
      if (workerCrashed && existsSync(descendantFile)) await vi.waitFor(() => expect(existsSync(finishedFile)).toBe(true), { timeout: 10_000 });
    });
    const descendant = `const fs=require('node:fs');setInterval(()=>{fs.writeFileSync(${JSON.stringify(descendantFile)},String(Date.now()));if(fs.existsSync(${JSON.stringify(releaseDescendant)})){fs.writeFileSync(${JSON.stringify(finishedFile)},'done');process.exit(0)}},50);setTimeout(()=>process.exit(2),60000);`;
    const sha = f.commit(`const fs=require('node:fs');fs.appendFileSync(${JSON.stringify(startedFile)},'run\\n');require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{stdio:'ignore'});setInterval(()=>{if(fs.existsSync(${JSON.stringify(releaseLauncher)})){fs.writeFileSync(${JSON.stringify(launcherFile)},'done');process.exit(0)}},50);setTimeout(()=>process.exit(2),60000);`, "crash fixture");
    git(f.seed, "push", "-q", "origin", "main");
    await f.retireWorker();
    const tokenFile = join(f.root, "private-worker-token"), configFile = join(f.root, "worker-config.json");
    writeFileSync(tokenFile, f.installationToken, { mode: 0o600 });
    writeFileSync(configFile, JSON.stringify({ version: 1, worker: { workerId: "worker", origin: f.origin, tokenFile, workspaceRoot: f.workspaces, allowLoopbackHttpFixture: true, mappings: f.mappings } }));
    const launch = async () => {
      const child = fork(fileURLToPath(new URL("./fixtures/remote-worker-process.ts", import.meta.url)), [join(f.root, "worker.sqlite3"), join(f.root, "worker.lock"), configFile], { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "pipe", "ipc"] });
      const exited = once(child, "exit");
      let crashRequested = false;
      let stderr = "";
      child.stderr?.on("data", chunk => { stderr = (stderr + String(chunk)).slice(-2000); });
      cleanup.push(async () => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        if (crashRequested) child.kill("SIGKILL");
        else child.send("close");
        await exited;
      });
      const ready = await Promise.race([
        once(child, "message").then(([message]) => message as { ready: boolean; admissionBlockReason: string | null }),
        exited.then(() => { throw new Error(`Worker fixture exited before ready: ${stderr}`); }),
      ]);
      expect(ready.ready).toBe(true);
      const freeze = async (edge: "confirmed" | "pending") => {
        const boundary = once(child, "message");
        crashRequested = true;
        child.send(`crash-${edge}`);
        return Promise.race([
          boundary.then(([message]) => message),
          exited.then(() => { throw new Error(`Worker fixture exited before crash boundary: ${stderr}`); }),
        ]);
      };
      return { child, exited, ready, freeze };
    };
    const request = await f.submit(sha);
    const first = await launch();
    await vi.waitFor(async () => expect((await f.status(request.id)).attempt?.phase).toBe("running"), { timeout: 10_000 });
    await vi.waitFor(() => expect(existsSync(descendantFile)).toBe(true), { timeout: 10_000 });
    // An unfinished ordinary transaction shows the format-3 announcement (S1-3).
    expect(await first.freeze(edge)).toEqual({ crash: `crash-${edge}`, fenceState: edge === "pending" ? "announced" : edge,
      attemptId: (await f.status(request.id)).attempt!.attemptId });
    // Both singleton owners remain held at the crash boundary.
    expect(() => acquireControllerLock(join(f.root, "worker.lock"))).toThrow(ControllerAlreadyRunningError);
    expect(() => new SqliteStateStore(join(f.root, "worker.sqlite3"))).toThrow(ControllerAlreadyRunningError);
    first.child.kill("SIGKILL");
    expect(await first.exited).toEqual([null, "SIGKILL"]);
    workerCrashed = true;
    // A real descendant outlives both the killed worker and its finite launcher.
    // Hold the launcher until after the crash so ordinary owned cleanup cannot
    // win the race. Only fixture control files release the surviving processes.
    writeFileSync(releaseLauncher, "release");
    await vi.waitFor(() => expect(existsSync(launcherFile)).toBe(true), { timeout: 10_000 });
    const heartbeat = readFileSync(descendantFile, "utf8");
    await vi.waitFor(() => expect(readFileSync(descendantFile, "utf8")).not.toBe(heartbeat), { timeout: 10_000 });
    expect(existsSync(finishedFile)).toBe(false);
    if (edge === "pending") {
      // A crash during an authority write is fenced before worker recovery can
      // inspect receipts. Never adopt or erase this witness to reach that layer.
      // security-fence.test.ts covers protected resume at real commit/crash edges.
      const witnessPath = join(f.root, "worker.sqlite3.security", "witness.json");
      const witness = readFileSync(witnessPath);
      expect(JSON.parse(witness.toString()).payload.state).toBe("announced");
      expect(() => new SqliteStateStore(join(f.root, "worker.sqlite3"))).toThrowError(
        expect.objectContaining({ code: "security_fence_recovery_required" }));
      await expect(launch()).rejects.toThrow("security_fence_recovery_required");
      expect(readFileSync(witnessPath)).toEqual(witness);
      expect(readFileSync(startedFile, "utf8")).toBe("run\n");
      return; // The registered cleanup releases and confirms the surviving descendant.
    }
    const inspectionLock = acquireControllerLock(join(f.root, "worker.lock"));
    try {
      const inspectionStore = new SqliteStateStore(join(f.root, "worker.sqlite3"));
      try {
        const host = new LinuxWorkerRecoveryHost(join(f.root, "worker.sqlite3"));
        const attemptId = inspectionStore.remoteConnection.receipts()[0].assignment.attemptId;
        const before = inspectionStore.remoteConnection.receipt(attemptId);
        const recovery = new WorkerRecoveryService(inspectionStore.remoteConnection, host), commit = vi.fn();
        expect(recovery.inspect(attemptId)).toMatchObject({ blocked: true, recoverable: false, code: "recovery_same_boot_unconfirmed" });
        expect(() => recovery.reconcile(attemptId, "same-boot-refused", commit)).toThrow("recovery_same_boot_unconfirmed");
        expect(commit).not.toHaveBeenCalled();
        expect(inspectionStore.remoteConnection.receipt(attemptId)).toEqual(before);
      } finally { inspectionStore.close(); }
    } finally { inspectionLock.release(); }
    const second = await launch();
    expect(second.ready.admissionBlockReason).toBe("remote_execution_cleanup_unconfirmed");
    await vi.waitFor(async () => expect((await f.status(request.id)).attempt?.phase).toBe("uncertain"), { timeout: 10_000 });
    const next = await f.submit(f.fixedSha, "after-worker-crash");
    await vi.waitFor(async () => expect((await f.status(next.id)).attempt).toMatchObject({ phase: "failed", failureKind: "setup" }), { timeout: 10_000 });
    expect(readFileSync(startedFile, "utf8")).toBe("run\n");
    writeFileSync(releaseDescendant, "release");
    await vi.waitFor(() => expect(existsSync(finishedFile)).toBe(true), { timeout: 10_000 });
    second.child.send("close"); await second.exited;
  }, 35_000);

  it("executes distinct pushed failing/fixed SHAs through the finite queue, preserves human work, bounds output and replays submissions/delivery", async () => {
    const f = await fixture(); vi.stubEnv("CONTROLLER_SECRET", "must-not-inherit");
    const failed = await f.submit(f.failedSha);
    expect((await f.submit(f.failedSha)).id).toBe(failed.id);
    const failedResult = await f.finish(failed.id);
    expect(failedResult.attempt).toMatchObject({ phase: "failed", executedCommitSha: f.failedSha, failureKind: "execution" });
    expect(failedResult.result?.logs.join("\n")).toContain("FAIL:undefined");
    const fixed = await f.submit(f.fixedSha);
    const fixedResult = await f.finish(fixed.id);
    expect(fixedResult.attempt).toMatchObject({ phase: "succeeded", executedCommitSha: f.fixedSha });
    expect(fixedResult.result?.localRunId).not.toBe(failedResult.result?.localRunId);
    expect(fixedResult.result).toMatchObject({ presetFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/), environmentFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/), exitCode: 0 });
    expect(fixedResult.result!.logs.length).toBeLessThanOrEqual(200);
    expect(fixedResult.result!.logs.every(line => line.length <= 2000)).toBe(true);
    expect(fixedResult.result!.logs.join("\n")).toContain("PASS:undefined");
    expect(git(f.human, "rev-parse", "HEAD")).toBe(f.failedSha);
    expect(readFileSync(join(f.human, "uncommitted.txt"), "utf8")).toBe("preserve human work");
    expect(existsSync(join(f.workspaces, fixedResult.attempt!.attemptId))).toBe(false);
    expect(f.workerStore.listTestRuns()).toHaveLength(2);
    await f.worker.tick(); expect(f.workerStore.listTestRuns()).toHaveLength(2);
  }, 30_000);

  it("durably retries a disconnected result and lost ACK without another execution, rejects changed terminal reports", async () => {
    const f = await fixture(); const request = await f.submit(f.fixedSha);
    f.disconnect(true); await expect(f.worker.tick()).rejects.toThrow("disconnected");
    await vi.waitFor(() => expect(f.workerStore.listTestRuns()[0]?.telemetry?.finalizedAt).toBeTruthy(), { timeout: 10_000 });
    await expect(f.worker.tick()).rejects.toThrow();
    const receipt = f.workerStore.remoteConnection.receipt(f.workerStore.remoteConnection.receipts()[0].assignment.attemptId)!;
    expect(receipt.reports.at(-1)?.phase).toBe("succeeded");
    f.disconnect(false); f.loseAck(); await expect(f.worker.tick()).rejects.toThrow("ACK lost");
    const result = await f.finish(request.id);
    expect(result.attempt?.phase).toBe("succeeded");
    expect(f.workerStore.listTestRuns()).toHaveLength(1);
    const again = (report: RemoteWorkerReport) => f.call("worker.report", { version: 2, workerId: "worker", report });
    expect(await again(result.result!)).toEqual({ version: 2, acceptedSequence: result.result!.sequence });
    await expect(again({ ...result.result!, logs: ["changed"] })).rejects.toThrow("report_conflict");
  }, 30_000);

  it.each(["poll", "report"] as const)("pins completion before its first collection while an HTTP %s is in flight, then recovers exact SHA evidence", async location => {
    const f = await fixture();
    const finishFile = join(f.root, "allow-finish");
    const sha = f.commit(`const fs=require('node:fs');const timer=setInterval(()=>{if(fs.existsSync(${JSON.stringify(finishFile)})){clearInterval(timer);console.log('PASS');}},10);`, "controlled completion");
    git(f.seed, "push", "-q", "origin", "main");
    const request = await f.submit(sha);
    const poll = f.transport.poll, upload = f.transport.report;
    let hold = location === "report";
    let entered!: () => void, release!: () => void;
    const blocked = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const disconnectInFlight = async () => {
      hold = false; entered(); await gate;
      throw new Error("fixture in-flight disconnected");
    };
    f.transport.poll = async () => {
      const result = await poll(); // Exercise the actual authenticated HTTP request.
      if (location === "poll" && hold) await disconnectInFlight();
      return result;
    };
    f.transport.report = async input => {
      await upload(input);
      if (location === "report" && hold) await disconnectInFlight();
    };
    if (location === "poll") { await f.worker.tick(); hold = true; }
    const pending = expect(f.worker.tick()).rejects.toThrow("fixture in-flight disconnected");
    let runId!: string, projectId!: string;
    try {
      await blocked;
      writeFileSync(finishFile, "finish");
      await vi.waitFor(() => expect(f.workerStore.listTestRuns()[0]?.telemetry?.finalizedAt).toBeTruthy(), { timeout: 10_000 });
      const run = f.workerStore.listTestRuns()[0];
      runId = run.id; projectId = run.projectId;
      const receipt = f.workerStore.remoteConnection.receipts()[0];
      expect(receipt.lastPhase).toBe("running");
      // Normal retention runs BEFORE any network tick can collect the final run.
      for (let index = 0; index < 51; index++) f.workerStore.saveTestRun({ ...run,
        id: `newer-local-${index}`, actor: "local-user", queuedAt: new Date(Date.parse(run.queuedAt) + index + 1).toISOString(),
      });
      expect(f.workerStore.getTestRun(runId)).toMatchObject({ phase: "passed", telemetry: { cleanup: "confirmed" }, source: { finish: { head: sha } } });
      expect(f.workerStore.listTestRuns(projectId, 500)).toHaveLength(51); // 50 normal details plus one bounded pin.
      expect(f.workerStore.remoteConnection.receipt(receipt.assignment.attemptId)?.reports.at(-1)?.phase).toBe("running");
    } finally { release(); await pending; }
    await f.retireWorker();
    const reopened = new SqliteStateStore(join(f.root, "worker.sqlite3"));
    const jobs = { enqueue: vi.fn(), cancel: vi.fn(), blockAdmission: vi.fn() }, execution = { resolve: vi.fn() };
    const restarted = new RemoteVerificationWorker("worker", reopened.remoteConnection, jobs, id => reopened.getTestRun(id), execution, { poll, report: upload });
    try {
      const receipt = reopened.remoteConnection.receipts()[0];
      const terminal = reopened.remoteConnection.receipt(receipt.assignment.attemptId)!.reports.at(-1)!;
      expect(terminal).toMatchObject({ phase: "succeeded", executedCommitSha: sha, localRunId: runId,
        execution: { cleanup: "confirmed" }, source: { attribution: "observed_match", finishCommitSha: sha },
      });
      // Once the report is durable, retention can reclaim its pinned details.
      const newest = reopened.listTestRuns(projectId)[0];
      reopened.saveTestRun({ ...newest, id: "after-recovery", queuedAt: new Date(Date.parse(newest.queuedAt) + 1).toISOString() });
      expect(reopened.getTestRun(runId)).toBeNull();
      expect(reopened.listTestRuns(projectId, 500)).toHaveLength(50);
      f.recover();
      await restarted.tick();
      expect(await f.status(request.id)).toMatchObject({ attempt: { phase: "succeeded", executedCommitSha: sha }, result: terminal });
      expect(jobs.blockAdmission).not.toHaveBeenCalled();
      expect(jobs.enqueue).not.toHaveBeenCalled(); expect(execution.resolve).not.toHaveBeenCalled();
    } finally { await restarted.close(); reopened.close(); }
  }, 30_000);

  it.each(["\0", "漢", "😀"])("bounds serialized envelopes for %j output before persistence and replays them over HTTP", async character => {
    const f = await fixture();
    const sha = f.commit(`for(let i=0;i<240;i++)console.log(${JSON.stringify(character)}.repeat(2100));`, "escaped or multibyte logs");
    git(f.seed, "push", "-q", "origin", "main");
    const request = await f.submit(sha);
    f.disconnect(true);
    await expect(f.worker.tick()).rejects.toThrow("disconnected");
    await vi.waitFor(() => expect(f.workerStore.listTestRuns()[0]?.telemetry?.finalizedAt).toBeTruthy(), { timeout: 10_000 });
    await expect(f.worker.tick()).rejects.toThrow("disconnected");
    const assignment = f.workerStore.remoteConnection.receipts()[0].assignment;
    const terminal = f.workerStore.remoteConnection.receipt(assignment.attemptId)!.reports.at(-1)!;
    const envelope = (report: RemoteWorkerReport) => JSON.stringify({ version: 2, workerId: "worker", report });
    // Where the output's chunks split decides whether the cut of a line leaves half a character, which a report replaces.
    const originalTail = f.workerStore.listTestRuns()[0].logs.slice(-200).map(line => Buffer.from(line.slice(0, 2000)).toString());
    expect(Buffer.byteLength(envelope({ ...terminal, logs: originalTail }))).toBeGreaterThan(REMOTE_REPORT_MAX_ENVELOPE_BYTES);
    if (character === "\0") expect(Buffer.byteLength(envelope({ ...terminal, logs: originalTail }))).toBeGreaterThan(2 * 1024 * 1024);
    expect(Buffer.byteLength(envelope(terminal))).toBeLessThanOrEqual(REMOTE_REPORT_MAX_ENVELOPE_BYTES);
    expect(terminal.logs.length).toBeGreaterThan(0);
    expect(terminal.logs).toEqual(originalTail.slice(-terminal.logs.length));
    const immutable = JSON.stringify(terminal);
    const upload = f.transport.report;
    const replayed: string[] = [];
    let loseTerminalAck = true;
    f.transport.report = async input => {
      await upload(input); // Actual authenticated HTTP listener and controller acceptance.
      if (input.sequence === terminal.sequence) {
        replayed.push(JSON.stringify(input));
        if (loseTerminalAck) { loseTerminalAck = false; throw new Error("terminal ACK lost"); }
      }
    };
    f.disconnect(false);
    await expect(f.worker.tick()).rejects.toThrow("terminal ACK lost");
    const result = await f.finish(request.id);
    expect(result.attempt?.phase).toBe("succeeded");
    expect(result.result).toEqual(terminal);
    expect(replayed).toEqual([immutable, immutable]);
    expect(JSON.stringify(f.workerStore.remoteConnection.receipt(assignment.attemptId)!.reports.at(-1))).toBe(immutable);
  }, 30_000);

  it("persists the resolved remote command and environment names before spawn and after reopening", async () => {
    const f = await fixture();
    const local = f.workerStore.listProjects()[0];
    const profiles = configurationFixture(f.workerStore, local.id);
    profiles.testProfile({ name: "node-test", policy: { mode: "clean", serverProfile: null }, environment: {}, nodeEnv: "test", requiredVariables: [] });
    profiles.assign("node:test", "node-test");
    const original = f.execution.resolve.bind(f.execution);
    let beforeSpawn: ReturnType<SqliteStateStore["getTestRun"]> = null;
    vi.spyOn(f.execution, "resolve").mockImplementation(async (assignment, receipt, running) => {
      const input = await original(assignment, receipt, running);
      const starting = input.preparation!.starting;
      input.preparation!.starting = () => {
        starting?.();
        // Preparation's preflight checkpoint must already contain the resolved command.
        beforeSpawn = f.workerStore.getTestRun(receipt.localRunId);
        expect(beforeSpawn).toMatchObject({ executable: process.execPath, args: ["check.cjs"], environmentVariableNames: expect.arrayContaining(["NODE_ENV"]) });
      };
      return input;
    });
    const result = await f.finish((await f.submit(f.fixedSha)).id);
    expect(result.attempt?.phase).toBe("succeeded");
    expect(beforeSpawn).not.toBeNull();
    const runId = f.workerStore.listTestRuns()[0].id;
    await f.retireWorker();
    const reopened = new SqliteStateStore(join(f.root, "worker.sqlite3"));
    try {
      expect(reopened.getTestRun(runId)).toMatchObject({ executable: process.execPath, args: ["check.cjs"],
        environmentVariableNames: ["CI", "COREPACK_ENABLE_NETWORK", "COREPACK_ENABLE_PROJECT_SPEC", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_TERMINAL_PROMPT",
          "HOME", "LANG", "NODE_ENV", "PATH", "PNPM_HOME", "TEMP", "TMP", "TMPDIR", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME",
          "npm_config_cache", "npm_config_globalconfig", "npm_config_userconfig", "pnpm_config_engine_strict", "pnpm_config_pm_on_fail"].sort() });
    } finally { reopened.close(); }
  }, 30_000);

  it("rejects unpushed commits as setup failure without substituting branch HEAD", async () => {
    const f = await fixture(); const missing = f.commit("process.exit(0)", "not pushed");
    const result = await f.finish((await f.submit(missing)).id);
    expect(result.attempt).toMatchObject({ phase: "failed", failureKind: "setup", executedCommitSha: null });
    expect(f.workerStore.listTestRuns()[0].startedAt).toBeNull();
  }, 30_000);

  it("revalidates local presets/profiles and reservations, and never uses the human checkout as a source cache", async () => {
    const f = await fixture();
    // The broker allows the preset; this machine's own mapping does not.
    f.mappings[0].presetIds = [];
    const refused = await f.finish((await f.submit(f.failedSha)).id);
    expect(refused.attempt).toMatchObject({ phase: "failed", failureKind: "setup", errorCode: "local_mapping_forbidden" });
    expect(f.workerStore.listTestRuns()).toHaveLength(0);
    f.mappings[0].presetIds = ["node:test"];
    const local = f.workerStore.listProjects()[0];
    // A live coordination-session claim through the claim slot writer, the only claim issuer at schema 61 (D3-4/D3-5).
    const claimed = f.workerStore.claimSlots().acquire({ registrationId: local.id, claimId: randomUUID(), worktreePath: f.human, reason: null,
      holder: { id: randomUUID(), generation: 1, binding: { kind: "credential", path: "provider_session", credentialId: "human-fixture", generation: 1 } },
      ttlMs: 600_000, now: Date.now() });
    if (claimed.outcome !== "acquired") throw new Error(`Fixture claim refused: ${claimed.outcome}`);
    const reserved = await f.finish((await f.submit(f.fixedSha)).id);
    expect(reserved.attempt).toMatchObject({ phase: "failed", failureKind: "setup" });
    expect(f.workerStore.listTestRuns()[0].startedAt).toBeNull();
    expect(f.workerStore.claimSlots().forceRelease({ registrationId: local.id, claimId: claimed.claim.claimId, now: Date.now(), by: "fixture" }).outcome).toBe("released");
    const profiles = configurationFixture(f.workerStore, local.id);
    profiles.testProfile({ name: "secret-profile", policy: { mode: "inherit-server-profile", serverProfile: "default" }, environment: {}, nodeEnv: null, requiredVariables: [] });
    profiles.assign("node:test", "secret-profile");
    const secretProfile = await f.finish((await f.submit(f.fixedSha, "secret-profile")).id);
    expect(secretProfile.attempt).toMatchObject({ phase: "failed", failureKind: "setup" });
    expect(f.workerStore.listTestRuns().every(run => run.startedAt === null)).toBe(true);
    profiles.assign("node:test", null);
    f.mappings[0].sourceCachePath = f.human;
    const humanCache = await f.finish((await f.submit(f.fixedSha, "human-cache-forbidden")).id);
    expect(humanCache.attempt).toMatchObject({ phase: "failed", failureKind: "setup" });
    expect(f.workerStore.listTestRuns().every(run => run.startedAt === null)).toBe(true);
    expect(git(f.human, "rev-parse", "HEAD")).toBe(f.failedSha);
  }, 30_000);

  it("retains offline cancellation through controller recovery and confirms descendant teardown", async () => {
    const f = await fixture();
    const sha = f.commit("const {spawn}=require('node:child_process');const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});console.log('DESCENDANT:'+child.pid);setInterval(()=>{},1000);", "long check with descendant");
    git(f.seed, "push", "-q", "origin", "main");
    const request = await f.submit(sha);
    await f.worker.tick();
    let descendant = 0;
    await vi.waitFor(() => {
      const run = f.workerStore.listTestRuns()[0];
      const line = run?.logs.find(line => line.startsWith("DESCENDANT:"));
      expect(line).toBeTruthy(); descendant = Number(line!.slice("DESCENDANT:".length));
    }, { timeout: 10_000 });
    f.disconnectPoll(true);
    expect(await f.call("remote_verification.cancel", { requestId: request.id })).toEqual({ requestId: request.id, phase: "assigned", cancellationRequested: true });
    expect(() => process.kill(descendant, 0)).not.toThrow();
    f.recover();
    expect(await f.status(request.id)).toMatchObject({ cancellationRequested: true, phase: "assigned", attempt: { phase: "uncertain" } });
    await expect(f.worker.tick()).rejects.toThrow("poll disconnected");
    f.disconnectPoll(false);
    await vi.waitFor(async () => { await f.worker.tick(); expect((await f.status(request.id)).attempt?.phase).toBe("cancelled"); }, { timeout: 10_000 });
    expect(f.workerStore.listTestRuns()[0].telemetry?.cleanup).toBe("confirmed");
    await vi.waitFor(() => {
      try { process.kill(descendant, 0); }
      catch (error) { expect((error as NodeJS.ErrnoException).code).toBe("ESRCH"); return; }
      // Linux zombies cannot execute and are already excluded by the owned-tree verifier.
      expect(readFileSync(`/proc/${descendant}/stat`, "utf8").split(") ")[1]?.startsWith("Z ")).toBe(true);
    }, { timeout: 5000 });
    expect(f.workerStore.listTestRuns()).toHaveLength(1);
  }, 30_000);

  it.each([
    { end: "uncertain", reason: "preparation_cleanup_unconfirmed", cleanup: "failed" },
    { end: "cancelled", reason: "preparation_cancelled", cleanup: "confirmed" },
  ] as const)("the broker takes the end of a preparation stopped by a cancellation: $end, with its reason", async ({ end, reason, cleanup: confirmed }) => {
    const f = await fixture(), helper = join(f.root, "upload-pack.cjs"), fetching = join(f.root, "fetching");
    writeFileSync(helper, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(fetching)},'1');setInterval(()=>{},1000)`); chmodSync(helper, 0o755);
    git(join(f.root, "cache"), "config", "remote.origin.uploadpack", helper);
    const request = await f.submit(f.fixedSha);
    await f.worker.tick();
    await vi.waitFor(() => expect(existsSync(fetching)).toBe(true), { timeout: 10_000 });
    let stopOwned: (() => Promise<void>) | undefined;
    const original = OwnedProcessGroup.prototype.stop, stop = vi.spyOn(OwnedProcessGroup.prototype, "stop");
    if (end === "uncertain") {
      f.expectUnknownCleanup();
      stop.mockImplementationOnce(function (this: OwnedProcessGroup) { stopOwned = original.bind(this); return Promise.reject(new Error("fixture cleanup unavailable")); });
    }
    try {
      await f.call("remote_verification.cancel", { requestId: request.id });
      await vi.waitFor(async () => { await f.worker.tick(); expect((await f.status(request.id)).attempt?.phase).toBe(end); }, { timeout: 10_000, interval: 40 });
      const { attempt, result, executionUncertain } = await f.status(request.id);
      expect(attempt).toMatchObject({ failureKind: null, errorCode: null });
      expect(executionUncertain).toBe(end === "uncertain");
      expect(result).toMatchObject({ phase: end, sequence: 2, source: { reasonCodes: expect.arrayContaining([reason]) }, execution: { startedAt: null, cleanup: confirmed } });
      // Acknowledged, so the worker does not send it for ever.
      expect(f.workerStore.remoteConnection.receipts()).toMatchObject([{ lastPhase: end, reportCount: 2, acknowledgedSequence: 2, mayHaveStarted: true }]);
      expect(f.jobs.status().admissionBlockReason).toBe(end === "uncertain" ? "remote_execution_cleanup_unconfirmed" : undefined);
    } finally { stop.mockRestore(); await stopOwned?.(); }
  }, 30_000);

  it("reaches a valid request behind any number of submitters who may not run tests, in its page and in the next", async () => {
    const f = await fixture(), valid = ["valid-in-first-page", "valid-in-second-page"];
    const order = [...Array.from({ length: 40 }, (_, index) => `refused-${index}`), valid[0]!, ...Array.from({ length: 100 }, (_, index) => `refused-${index + 40}`), valid[1]!];
    f.controllerStore.remoteConnection.atomic(() => order.forEach((id, index) => {
      const at = new Date(Date.parse("2026-12-26T10:00:00.000Z") + index * 1000).toISOString(), own = valid.includes(id);
      // An agent account without a role: every submitter is another one.
      if (!own) f.controllerStore.savePrincipal({ id: `agent-${id}`, kind: "agent", status: "active" }, "fixture");
      f.controllerStore.createRemoteVerificationRequest({ id, projectId: "remote-project", workerId: "worker", requestedBy: own ? "installation" : `agent-${id}`,
        commitSha: f.fixedSha, presetId: "node:test", phase: "pending", createdAt: at, updatedAt: at });
    }));
    const reached = new Set<string>();
    // Two pages of waiting requests, each seen twice.
    for (let poll = 0; poll < 4; poll++) for (const { requestId } of (await f.transport.poll()).assignments) reached.add(requestId);
    expect([...reached].sort()).toEqual([...valid].sort());
    for (const id of order) expect(f.controllerStore.getRemoteVerificationRequest(id)?.phase, id).toBe(valid.includes(id) ? "assigned" : "pending");
  }, 30_000);

  describe("an assignment whose answer was lost with the controller", () => {
    const attempts = (store: SqliteStateStore) => ownedFixtureDatabase(store).prepare("SELECT id, phase FROM remote_verification_attempts").all();
    async function lost(submitter = "installation") {
      const f = await fixture(), at = new Date().toISOString(), requestId = "lost";
      if (submitter !== "installation") {
        f.controllerStore.savePrincipal({ id: submitter, kind: "agent", status: "active" }, "fixture");
        ownedFixtureDatabase(f.controllerStore).prepare("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,'operator','project','remote-project',?)").run(submitter, at);
      }
      f.controllerStore.createRemoteVerificationRequest({ id: requestId, projectId: "remote-project", workerId: "worker", requestedBy: submitter, commitSha: f.fixedSha, presetId: "node:test", phase: "pending", createdAt: at, updatedAt: at });
      // The controller committed the assignment; the worker never saw it.
      const { assignments: [assignment] } = await f.transport.poll();
      expect(assignment).toMatchObject({ requestId });
      return { f, requestId, attemptId: assignment!.attemptId };
    }

    it("is delivered again after the restart as the same attempt, and runs once", async () => {
      const { f, requestId, attemptId } = await lost();
      expect(await f.restart()).toBe(0);
      expect(attempts(f.controllerStore)).toEqual([{ id: attemptId, phase: "assigned" }]);
      expect((await f.finish(requestId)).attempt).toMatchObject({ attemptId, phase: "succeeded", executedCommitSha: f.fixedSha });
      expect(attempts(f.controllerStore)).toEqual([{ id: attemptId, phase: "succeeded" }]);
      expect(f.workerStore.listTestRuns()).toHaveLength(1);
      expect((await f.transport.poll()).assignments).toEqual([]);
    }, 30_000);

    it("is not delivered once its submitter lost the right to run tests", async () => {
      const { f, requestId, attemptId } = await lost("agent-submitter");
      expect(await f.restart()).toBe(0);
      const database = ownedFixtureDatabase(f.controllerStore);
      database.prepare("DELETE FROM account_grants WHERE account_id='agent-submitter'").run();
      for (let poll = 0; poll < 2; poll++) await f.worker.tick();
      expect(attempts(f.controllerStore)).toEqual([{ id: attemptId, phase: "assigned" }]);
      expect(f.workerStore.listTestRuns()).toEqual([]);
      // The right alone held it back.
      database.prepare("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES('agent-submitter','operator','project','remote-project',?)").run(new Date().toISOString());
      expect((await f.transport.poll()).assignments).toMatchObject([{ requestId, attemptId }]);
    }, 30_000);

    it("is not delivered to a worker registered again under another generation", async () => {
      const { f, requestId, attemptId } = await lost();
      expect(await f.restart()).toBe(0);
      const worker = f.controllerStore.getRemoteWorker("worker")!;
      // Token mode has one executor, so no operation here advances a generation.
      f.controllerStore.saveRemoteWorkerRegistration({ ...worker, generation: worker.generation + 1 }, { workerId: "worker", projectId: "remote-project", presetIds: ["node:test"] }, "fixture");
      for (let poll = 0; poll < 2; poll++) await f.worker.tick();
      expect(await f.status(requestId)).toMatchObject({ phase: "completed", attempt: { attemptId, phase: "uncertain" } });
      expect(f.workerStore.listTestRuns()).toEqual([]);
    }, 30_000);

    it("does not run again when its worker had stored it before the crash", async () => {
      const f = await fixture(), { id } = await f.submit(f.fixedSha);
      f.disconnect(true);
      await expect(f.worker.tick()).rejects.toThrow("disconnected");
      const [{ assignment: { attemptId } }] = f.workerStore.remoteConnection.receipts();
      expect(await f.restart()).toBe(0);
      const poll = vi.spyOn(f.transport, "poll");
      await expect(f.worker.tick()).rejects.toThrow("disconnected");
      expect((await poll.mock.results[0]!.value).assignments).toMatchObject([{ attemptId }]);
      f.disconnect(false);
      expect((await f.finish(id)).attempt).toMatchObject({ attemptId, phase: "succeeded" });
      expect(attempts(f.controllerStore)).toEqual([{ id: attemptId, phase: "succeeded" }]);
      expect(f.workerStore.listTestRuns()).toHaveLength(1);
    }, 30_000);
  });

  it("fails closed on protocol, credential, worker, assignment, preset, withdrawal and token rotation", async () => {
    const f = await fixture(), waiting = await f.submit(f.failedSha);
    const poll = async (bearer: string | null, version = 2, workerId = "worker") => {
      const reply = await f.post(f.origin, "worker.poll", { version, workerId }, bearer);
      return { status: reply.status, reason: (await reply.json() as { error?: { reason: string } }).error?.reason };
    };
    // An agent's token opens nothing in token mode.
    const { token: agentToken } = scopedAgent(f.controllerStore, f, { id: "no-grant-agent", label: "no grant" });
    for (const bearer of [null, agentToken]) expect((await poll(bearer)).status).toBe(401);
    expect((await poll(f.installationToken, 1)).status).toBe(400);
    expect(await poll(f.installationToken, 2, "other-worker")).toEqual({ status: 403, reason: "worker_not_registered" });
    expect((await f.status(waiting.id)).attempt).toBeNull();
    await expect(f.call("worker.report", { version: 2, workerId: "worker", report: { attemptId: "unassigned", sequence: 1, phase: "preparing", localRunId: "run", logs: [] } })).rejects.toThrow("resource_not_found");
    await expect(f.call("remote_verification.submit", { projectId: "remote-project", workerId: "worker", commitSha: f.failedSha, presetId: "node:build" }, "wrong-preset")).rejects.toThrow("preset_unavailable");
    // Withdrawn, the project gives the worker no work; the request waits.
    await f.register([]);
    expect((await f.transport.poll()).assignments).toEqual([]);
    expect(await f.status(waiting.id)).toMatchObject({ phase: "pending", attempt: null });
    await f.register();
    // A rotated installation token ends the old one at once and cancels what it asked for and nobody started.
    f.rotate();
    expect((await poll(f.installationToken)).status).toBe(401);
    expect((await f.transport.poll()).assignments).toEqual([]);
    expect(await f.status(waiting.id)).toMatchObject({ phase: "cancelled", attempt: null });
    expect(() => new HttpRemoteWorkerTransport("http://example.invalid", "worker", () => "secret", true)).toThrow("https_required");
  });
});
