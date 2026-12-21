// test-tier: heavy (child processes, Git repositories, admin sockets)
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listenAdminSocket } from "../server/admin-socket";
import { AuthenticationRequestBudget } from "../server/bootstrap/authentication-request-budget";
import { initializeOperationRetention } from "../server/bootstrap/operation-retention";
import { buildOperationsRuntime } from "../server/bootstrap/operations-runtime";
import * as locks from "../server/controller-lock";
import { SystemGitWorktreeReader } from "../server/git-worktrees";
import type { WorkerReceiptSummary } from "../server/modules/remote-verification";
import { resolveAppPaths } from "../server/paths";
import * as stores from "../server/sqlite-store";
import { ownedFixtureDatabase } from "../server/unmanaged-sqlite-fixture";
import * as contracts from "../shared/contracts/project-mutations";
import { createOfflineProjectMutations, type OfflineProjectMutationStore } from "./project-mutation-offline";
import { assessReconciledReceipts, type ReconciledReceipts } from "./remote-execution-settlement";
import { PROJECT_MUTATION_REQUEST_BYTES, runProjectMutationCommand, runProjectsCommand } from "./session-describe";

vi.mock("../shared/contracts/project-mutations", async importOriginal => ({ ...await importOriginal<typeof import("../shared/contracts/project-mutations")>() }));

type ProjectMutationRequest = contracts.ProjectMutationRequest;
/** A printed DTO, read field by field in the assertions. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = Record<string, any>;
const RealStore = stores.SqliteStateStore;
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); });

const notStarted = (category: string, reason: string) => ({ category, reason, effect: "not_started" });
const unknown = { category: "outcome_unknown", status: 409, reason: "admin_outcome_unknown", retry: "inspect_first", effect: "unknown" };

function fixture(mode = "token") {
  const root = mkdtempSync(join(tmpdir(), "cli-project-mutations-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolveAppPaths(join(root, "data"), join(root, "state"));
  const store = new RealStore(paths.databasePath);
  store.saveAuthenticationPolicy({ ...store.getAuthenticationPolicy(), mode: mode as "token" }, "fixture", "fixture");
  store.close();
  const lines: string[] = [], errors: string[] = [];
  const output = { write: (line: string) => { lines.push(line); }, reportError: (line: string) => { errors.push(line); } };
  const run = (command: ProjectMutationRequest & { idempotencyKey?: string }) => runProjectMutationCommand(command, paths, output);
  const last = () => JSON.parse(lines.pop()!) as Loose;
  const refusals = () => errors.splice(0).map(line => JSON.parse(line) as { error: Record<string, unknown> });
  return { root, paths, lines, errors, output, run, last, refusals };
}
type Fixture = ReturnType<typeof fixture>;

/** Every offline store opens under strict admission: core SQL outside an admitted phase is refused. */
function observe() {
  const opened: stores.SqliteStateStore[] = [];
  const realOpen = RealStore.open.bind(RealStore);
  vi.spyOn(RealStore, "open").mockImplementation((path, lock, connectionOptions) => {
    const store = realOpen(path, lock, { ...connectionOptions, admission: "strict" });
    opened.push(store); return store;
  });
  return { opened, acquire: vi.spyOn(locks, "acquireControllerLock") };
}

/** A Git repository with one commit, isolated from the user's configuration. */
function repository(root: string, name: string): string {
  const path = join(root, name);
  mkdirSync(path);
  const env = { NODE_ENV: "test" as const, PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid" };
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: path, env });
  execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "init"], { cwd: path, env });
  return path;
}

const idempotencyRows = (f: Fixture) => {
  const store = new RealStore(f.paths.databasePath);
  try { return (ownedFixtureDatabase(store).prepare("SELECT count(*) AS n FROM operation_idempotency").get() as { n: number }).n; }
  finally { store.close(); }
};

describe("project mutation command: refusals before the lock (D3-3b)", () => {
  it("refuses an input the contract refuses, an unframable key and an oversized request before taking the lock", async () => {
    const f = fixture(), seen = observe();
    const invalid: ReadonlyArray<unknown> = [
      { operation: "project.create", input: { name: "   " } },
      { operation: "project.create", input: { name: "Alpha", idempotencyKey: "k" } },
      { operation: "project.archive", input: { projectId: "project-a", expectedRevision: 0 } },
      { operation: "registration.attach", input: { projectId: "project-a", name: "a", repositoryPath: "relative/path" } },
      { operation: "registration.detach", input: { registrationId: "r", expectedMappingVersion: Number.MAX_SAFE_INTEGER + 1 } },
      { operation: "registration.move", input: { registrationId: "r", expectedMappingVersion: 1 } },
      { operation: "project.delete", input: { projectId: "project-a" } },
    ];
    for (const command of invalid) {
      await expect(f.run(command as ProjectMutationRequest), JSON.stringify(command)).rejects.toMatchObject({ error: notStarted("invalid_request", "invalid_input") });
    }
    await expect(f.run({ operation: "project.create", input: { name: "Alpha" }, idempotencyKey: "not a key" }))
      .rejects.toMatchObject({ error: notStarted("invalid_request", "invalid_idempotency_key") });
    // No valid input reaches the ceiling today; a contract that admitted one would still be refused before anything is sent.
    const oversized = { projectId: "project-a", name: "x".repeat(PROJECT_MUTATION_REQUEST_BYTES), repositoryPath: "/r", launchPreset: "auto" };
    vi.spyOn(contracts, "parseProjectMutation").mockReturnValueOnce(oversized as never).mockReturnValueOnce({ name: oversized.name } as never);
    await expect(f.run({ operation: "registration.attach", input: oversized as never })).rejects.toMatchObject({ error: { ...notStarted("payload_too_large", "request_too_large"), status: 413 } });
    await expect(f.run({ operation: "project.create", input: { name: "x" } })).rejects.toMatchObject({ error: notStarted("payload_too_large", "request_too_large") });
    expect(seen.acquire).not.toHaveBeenCalled(); expect(seen.opened).toEqual([]);
    expect(f.lines).toEqual([]); expect(f.errors).toEqual([]);
  });
});

describe("project mutation command offline, under the held lock (D3-3b)", () => {
  it.each(["open", "token", "better-auth"])("%s: create, archive and restore write inside admission without retention; a key is refused before any effect", async mode => {
    const f = fixture(mode), seen = observe();
    await runProjectMutationCommand({ operation: "project.create", input: { name: "  Alpha " } }, f.paths, {
      write: line => { seen.opened[0]!.getAuthenticationPolicy(); f.output.write(line); }, reportError: f.output.reportError,
    });
    const created = f.last();
    expect(created).toEqual({ project: { projectId: expect.any(String), name: "Alpha", status: "active", revision: 1 }, registration: null });
    expect(existsSync(f.paths.controllerLockPath)).toBe(false);
    const projectId = created.project.projectId as string;
    await f.run({ operation: "project.archive", input: { projectId, expectedRevision: 1 } });
    expect(f.last()).toEqual({ project: { projectId, name: "Alpha", status: "archived", revision: 2 } });
    // A stale revision is refused inside admission, before the effect, on standard error.
    await f.run({ operation: "project.restore", input: { projectId, expectedRevision: 1 } });
    expect(f.refusals()).toEqual([{ error: expect.objectContaining({ category: "conflict", effect: "not_started" }) }]);
    await f.run({ operation: "project.restore", input: { projectId, expectedRevision: 2 }, idempotencyKey: "k-1" });
    expect(f.refusals()).toEqual([{ error: { category: "unavailable", status: 503, reason: "idempotency_unavailable", retry: "none", effect: "not_started" } }]);
    await f.run({ operation: "project.restore", input: { projectId, expectedRevision: 2 } });
    expect(f.last()).toEqual({ project: { projectId, name: "Alpha", status: "active", revision: 3 } });
    expect(f.lines).toEqual([]);
    // Every store opened under the lock and closed before its release; nothing was retained.
    expect(seen.opened).toHaveLength(5);
    expect(seen.acquire.mock.calls.filter(([path]) => path === f.paths.controllerLockPath)).toHaveLength(5);
    expect(existsSync(f.paths.controllerLockPath)).toBe(false);
    vi.restoreAllMocks();
    expect(idempotencyRows(f)).toBe(0);
  });

  it("registers a real repository, pages its status, moves and detaches it, and removes only its own preview generations", async () => {
    const f = fixture("token");
    const alphaRepository = repository(f.root, "alpha"), betaRepository = repository(f.root, "beta");
    await f.run({ operation: "project.create", input: { name: "Alpha", registration: { repositoryPath: alphaRepository, port: 4517, launchPreset: "none" } } });
    const alpha = f.last();
    const registrationId = alpha.registration.registrationId as string;
    expect(alpha).toEqual({ project: { projectId: expect.any(String), name: "Alpha", status: "active", revision: 1 },
      registration: { registrationId: expect.any(String), projectId: alpha.project.projectId, name: "Alpha", port: 4517, mappingVersion: expect.any(Number) } });
    await f.run({ operation: "project.create", input: { name: "Beta" } });
    const beta = f.last().project.projectId as string;
    await f.run({ operation: "registration.attach", input: { projectId: beta, name: "beta-repo", repositoryPath: betaRepository, port: 4518, launchPreset: "none" } });
    const attached = f.last().registration as { registrationId: string; mappingVersion: number };
    expect(attached).toMatchObject({ projectId: beta, name: "beta-repo", port: 4518 });
    // The same repository again, or the same port, is refused before any write.
    await f.run({ operation: "registration.attach", input: { projectId: beta, name: "again", repositoryPath: alphaRepository, port: 4519, launchPreset: "none" } });
    await f.run({ operation: "registration.attach", input: { projectId: beta, name: "port", repositoryPath: repository(f.root, "gamma"), port: 4518, launchPreset: "none" } });
    expect(f.refusals().map(({ error }) => error.effect)).toEqual(["not_started", "not_started"]);

    const status = async (projectId: string, ...flags: string[]) => {
      await runProjectsCommand(["status", projectId, ...flags], f.paths, f.output.write); return f.last();
    };
    expect((await status(alpha.project.projectId, "--compact")).registrations).toEqual([expect.objectContaining({ registrationId, mappingVersion: alpha.registration.mappingVersion })]);

    // A guessed mapping version is a conflict; the observed one moves the registration under a newer version.
    await f.run({ operation: "registration.move", input: { registrationId, expectedMappingVersion: alpha.registration.mappingVersion + 1000, destinationProjectId: beta } });
    expect(f.refusals()).toEqual([{ error: expect.objectContaining({ category: "conflict", effect: "not_started" }) }]);
    await f.run({ operation: "registration.move", input: { registrationId, expectedMappingVersion: alpha.registration.mappingVersion, destinationProjectId: beta } });
    const moved = f.last().registration as { mappingVersion: number };
    expect(moved).toMatchObject({ registrationId, projectId: beta, name: "Alpha", port: 4517 });
    expect(moved.mappingVersion).toBeGreaterThan(alpha.registration.mappingVersion);
    const [first, second] = [registrationId, attached.registrationId].sort();
    const page = await status(beta, "--after-registration-id", first!);
    expect(page.registrations.map((entry: { registrationId: string }) => entry.registrationId)).toEqual([second]);
    expect(page).toMatchObject({ compact: false, registrationsTruncated: false });

    const generations = join(f.paths.stateDirectory, "godot-web");
    mkdirSync(join(generations, registrationId, "generations"), { recursive: true });
    mkdirSync(join(generations, attached.registrationId), { recursive: true });
    writeFileSync(join(generations, attached.registrationId, "state.json"), "{}");
    await f.run({ operation: "registration.detach", input: { registrationId, expectedMappingVersion: moved.mappingVersion } });
    expect(f.last()).toEqual({ registrationId, projectId: beta, detached: true });
    expect(existsSync(join(generations, registrationId))).toBe(false);
    expect(existsSync(join(generations, attached.registrationId, "state.json"))).toBe(true);
    // The project, its other registration and its history remain.
    expect(await status(beta, "--compact")).toMatchObject({ projectId: beta, registrations: [expect.objectContaining({ registrationId: attached.registrationId })] });
    expect(f.lines).toEqual([]); expect(f.errors).toEqual([]);
    expect(existsSync(f.paths.controllerLockPath)).toBe(false);
  }, 30_000);
});

describe("offline project mutation composition (D3-3b)", () => {
  type Run = { projectId: string; phase?: string; telemetry?: { finalizedAt: string | null; cleanup: string } };
  const none: ReconciledReceipts = assessReconciledReceipts([], () => true);
  function composition(state: { active?: number; receipts?: Partial<WorkerReceiptSummary>[]; runs?: Record<string, Run>; present?: boolean;
    reconciled?: ReconciledReceipts } = {}) {
    const root = mkdtempSync(join(tmpdir(), "cli-offline-projects-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const store = {
      countTestRuns: vi.fn(() => state.active ?? 0),
      getTestRun: (id: string) => state.runs?.[id] ?? null,
      getProject: vi.fn(() => (state.present ? { id: "present" } : null)),
      setProjectGodotWeb: vi.fn(), recordProjectEvent: vi.fn(),
      remoteConnection: { receipts: () => (state.receipts ?? []) as WorkerReceiptSummary[] },
      admission: { run: async <T>(work: () => T) => work() },
    } as unknown as OfflineProjectMutationStore;
    const git = { canonicalRepositoryPath: vi.fn(), list: vi.fn(), observe: vi.fn() };
    const built = createOfflineProjectMutations({ store, git: git as never, stateDirectory: root, reconciled: state.reconciled ?? none });
    return { ...built, store, git, root, state };
  }

  it("settlement refuses durable queued or running runs and unconfirmed remote executions of the registration or of an unknown run", () => {
    const unconfirmed = { localRunId: "run-1", cleanup: "unknown", lastPhase: "running" as const };
    expect(composition().options.registrationSettled("reg-a")).toBe(true);
    const queued = composition({ active: 1 });
    expect(queued.options.registrationSettled("reg-a")).toBe(false);
    expect(queued.store.countTestRuns).toHaveBeenCalledWith(["queued", "running"], "reg-a");
    expect(composition({ receipts: [unconfirmed], runs: { "run-1": { projectId: "reg-a" } } }).options.registrationSettled("reg-a")).toBe(false);
    expect(composition({ receipts: [unconfirmed], runs: { "run-1": { projectId: "reg-b" } } }).options.registrationSettled("reg-a")).toBe(true);
    expect(composition({ receipts: [unconfirmed] }).options.registrationSettled("reg-a")).toBe(false);
    expect(composition({ receipts: [{ ...unconfirmed, cleanup: "confirmed" }], runs: { "run-1": { projectId: "reg-a" } } }).options.registrationSettled("reg-a")).toBe(true);
    expect(composition().options.registrationSettled("")).toBe(false);
  });

  // An attempt whose controller restarted mid-run: the local run's row is terminal, its cleanup was never confirmed.
  const interrupted = { assignment: { attemptId: "attempt-1" }, localRunId: "run-1", cleanup: "pending", lastPhase: "running", reportCount: 1 } as unknown as WorkerReceiptSummary;
  const terminal = { projectId: "reg-a", phase: "failed", telemetry: { finalizedAt: null, cleanup: "unknown" } };
  const audited = { ...interrupted, recovery: { provenance: { attemptId: "attempt-1" }, audit: { operationId: "op-1", principalId: "owner" } } } as unknown as WorkerReceiptSummary;

  it("a terminal local run after a restart does not settle a remote execution with unconfirmed cleanup; another registration stays free", () => {
    const c = composition({ receipts: [interrupted], runs: { "run-1": terminal } });
    expect(c.options.registrationSettled("reg-a")).toBe(false);
    expect(c.options.registrationSettled("reg-b")).toBe(true);
    // No durable queued or running run exists: only the receipt refuses it.
    expect(c.store.countTestRuns).toHaveBeenCalledWith(["queued", "running"], "reg-a");
  });

  it("an unconfirmed execution whose local run is gone, as after a detach that lost it, refuses every registration", () => {
    const c = composition({ receipts: [interrupted] });
    for (const id of ["reg-a", "reg-b", "reg-c"]) expect(c.options.registrationSettled(id)).toBe(false);
  });

  it("a local run that finished with confirmed or unneeded cleanup settles nothing until the worker collected it, also after a restart", () => {
    for (const cleanup of ["confirmed", "not_required"]) {
      const finished = { projectId: "reg-a", phase: "passed", telemetry: { finalizedAt: "2026-12-01T00:00:00.000Z", cleanup } };
      const uncollected = { ...interrupted, cleanup: null, lastPhase: "running" } as unknown as WorkerReceiptSummary;
      const collected = { ...interrupted, cleanup, lastPhase: "succeeded", reportCount: 2 } as unknown as WorkerReceiptSummary;
      // Before the worker collected it: only the local run holds the evidence, which a detach would remove.
      const c = composition({ receipts: [uncollected], runs: { "run-1": finished } });
      expect(c.options.registrationSettled("reg-a"), cleanup).toBe(false);
      expect(c.options.registrationSettled("reg-b"), cleanup).toBe(true);
      // Collected: the receipt stands on its own.
      c.state.receipts = [collected];
      expect(c.options.registrationSettled("reg-a"), cleanup).toBe(true);
      // After a restart, with evidence assessed again over the stored receipts, the answer is the same;
      // once a detach removed the local run, the collected receipt stays settled for everyone.
      for (const runs of [{ "run-1": finished }, {}] as Record<string, Run>[]) {
        const restarted = composition({ receipts: [collected], runs, reconciled: assessReconciledReceipts([collected], () => false) });
        for (const id of ["reg-a", "reg-b"]) expect(restarted.options.registrationSettled(id), cleanup).toBe(true);
      }
      // An uncollected receipt whose local run is gone has an unknown owner: every registration is refused.
      const lost = composition({ receipts: [uncollected], reconciled: assessReconciledReceipts([uncollected], () => false) });
      for (const id of ["reg-a", "reg-b"]) expect(lost.options.registrationSettled(id), cleanup).toBe(false);
    }
  });

  it("reads the receipts at settlement, not at composition", () => {
    const c = composition({ runs: { "run-1": terminal } });
    expect(c.options.registrationSettled("reg-a")).toBe(true);
    c.state.receipts = [interrupted];
    expect(c.options.registrationSettled("reg-a")).toBe(false);
    c.state.receipts = [{ ...interrupted, cleanup: "confirmed" }];
    expect(c.options.registrationSettled("reg-a")).toBe(true);
  });

  it("recognizes an audited reconciliation only as the policy verified it, unchanged; an audit alone never settles", () => {
    const runs = { "run-1": terminal };
    // No evidence: the audit is present but nothing verified it.
    expect(composition({ receipts: [audited], runs }).options.registrationSettled("reg-a")).toBe(false);
    // The policy refused it, or threw.
    expect(composition({ receipts: [audited], runs, reconciled: assessReconciledReceipts([audited], () => false) }).options.registrationSettled("reg-a")).toBe(false);
    expect(composition({ receipts: [audited], runs, reconciled: assessReconciledReceipts([audited], () => { throw new Error("host"); }) }).options.registrationSettled("reg-a")).toBe(false);
    // Verified and unchanged: settled, and another registration is unaffected either way.
    const verified = assessReconciledReceipts([audited], receipt => receipt === audited);
    const c = composition({ receipts: [audited], runs, reconciled: verified });
    expect(c.options.registrationSettled("reg-a")).toBe(true);
    expect(c.options.registrationSettled("reg-b")).toBe(true);
    // Reports and ACKs collected after the assessment are not policy inputs: the reconciliation stays recognized.
    c.state.receipts = [{ ...audited, reportCount: 2, cleanup: "unknown" }];
    expect(c.options.registrationSettled("reg-a")).toBe(true);
    // A change to any policy input after the assessment is no longer recognized: the audit, the assignment, the local
    // run ID, the provenance, or the audit or the whole journal removed.
    c.state.receipts = [{ ...audited, recovery: { ...audited.recovery!, audit: { operationId: "op-2", principalId: "owner" } } } as unknown as WorkerReceiptSummary];
    expect(c.options.registrationSettled("reg-a")).toBe(false);
    c.state.receipts = [{ ...audited, assignment: { attemptId: "attempt-2" } } as unknown as WorkerReceiptSummary];
    expect(c.options.registrationSettled("reg-a")).toBe(false);
    c.state.receipts = [{ ...audited, assignment: { attemptId: "attempt-1", workerId: "worker-2" } } as unknown as WorkerReceiptSummary];
    expect(c.options.registrationSettled("reg-a")).toBe(false);
    c.state.receipts = [{ ...audited, recovery: { ...audited.recovery!, provenance: { attemptId: "attempt-1", boot: "boot-2" } } } as unknown as WorkerReceiptSummary];
    expect(c.options.registrationSettled("reg-a")).toBe(false);
    c.state.receipts = [{ ...audited, recovery: { provenance: audited.recovery!.provenance } }];
    expect(c.options.registrationSettled("reg-a")).toBe(false);
    c.state.receipts = [interrupted];
    expect(c.options.registrationSettled("reg-a")).toBe(false);
    // A changed local run ID names a run that cannot be read: the owner is unknown and every registration is refused.
    c.state.receipts = [{ ...audited, localRunId: "run-2" }];
    expect(c.options.registrationSettled("reg-a")).toBe(false);
    expect(c.options.registrationSettled("reg-b")).toBe(false);
    // The same content read again is recognized: the evidence compares content, not object identity.
    c.state.receipts = [JSON.parse(JSON.stringify(audited)) as WorkerReceiptSummary];
    expect(c.options.registrationSettled("reg-a")).toBe(true);
  });

  it("a running receipt verified before the runner stays settled through every later report and ACK of the session", () => {
    // The worker's constructor collects the outcome after the assessment, then ACKs advance the counters.
    const verified = assessReconciledReceipts([audited], receipt => !!receipt.recovery?.audit);
    const c = composition({ receipts: [audited], runs: { "run-1": terminal }, reconciled: verified });
    expect(c.options.registrationSettled("reg-a")).toBe(true);
    const later: Partial<WorkerReceiptSummary>[] = [
      { ...audited, lastPhase: "succeeded", cleanup: "confirmed", reportCount: 2, acknowledgedSequence: 1 },
      { ...audited, lastPhase: "succeeded", cleanup: "confirmed", reportCount: 2, acknowledgedSequence: 2 },
      { ...audited, lastPhase: "uncertain", cleanup: "unknown", reportCount: 2, acknowledgedSequence: 1 },
      { ...audited, lastPhase: "uncertain", cleanup: "unknown", reportCount: 2, acknowledgedSequence: 2 },
      { ...audited, cancellationRequested: true, acknowledgedSequence: 2 },
    ];
    for (const receipt of later) {
      c.state.receipts = [receipt];
      for (const id of ["reg-a", "reg-b"]) expect(c.options.registrationSettled(id), `${receipt.lastPhase} ${receipt.acknowledgedSequence} ${id}`).toBe(true);
      // Also once the local run is gone, as after a detach that removed it.
      c.state.runs = {};
      expect(c.options.registrationSettled("reg-a")).toBe(true);
      c.state.runs = { "run-1": terminal };
    }
    // The uncollected receipt without an audit, which the policy never confirms, still blocks its owner.
    const finished = { projectId: "reg-a", phase: "passed", telemetry: { finalizedAt: "2026-12-01T00:00:00.000Z", cleanup: "confirmed" } };
    const uncollected = { ...interrupted, cleanup: null, lastPhase: "running" } as unknown as WorkerReceiptSummary;
    const unaudited = composition({ receipts: [uncollected], runs: { "run-1": finished }, reconciled: assessReconciledReceipts([uncollected], receipt => !!receipt.recovery?.audit) });
    expect(unaudited.options.registrationSettled("reg-a")).toBe(false);
    expect(unaudited.options.registrationSettled("reg-b")).toBe(true);
  });

  it("a receipt store that cannot be read at settlement leaves the registration unsettled, and the composition needs the evidence", () => {
    const c = composition();
    c.store.remoteConnection.receipts = () => { throw new Error("worker_receipt_metadata_invalid"); };
    expect(() => c.options.registrationSettled("reg-a")).toThrow("worker_receipt_metadata_invalid");
    expect(() => createOfflineProjectMutations({ store: c.store, git: c.git as never, stateDirectory: c.root } as never))
      .toThrow("Offline project mutations need the pre-assessed reconciled receipts.");
  });

  it("holds are exclusive per ID, a stale release frees no later hold, and none is granted once settled", async () => {
    const c = composition();
    const first = await c.options.acquireRegistration("reg-a");
    expect(first).not.toBeNull();
    expect(await c.options.acquireRegistration("reg-a")).toBeNull();
    expect(await c.options.acquireRegistration("reg-b")).not.toBeNull();
    first!.release();
    const second = await c.options.acquireRegistration("reg-a");
    expect(second).not.toBeNull();
    first!.release();
    expect(await c.options.acquireRegistration("reg-a")).toBeNull();
    second!.release();
    await c.settle();
    expect(await c.options.acquireRegistration("reg-c")).toBeNull();
    expect(c.git.list).not.toHaveBeenCalled();
  });

  it("defers a detached registration's preview cleanup to settle, removes only its directory, and keeps it when the ID is present again", async () => {
    const c = composition();
    for (const id of ["reg-a", "reg-b"]) mkdirSync(join(c.root, "godot-web", id), { recursive: true });
    c.options.registrationDetached("reg-a", "/repository");
    expect(existsSync(join(c.root, "godot-web", "reg-a"))).toBe(true);
    const settled = c.settle();
    expect(c.settle()).toBe(settled);
    await settled;
    expect(existsSync(join(c.root, "godot-web", "reg-a"))).toBe(false);
    expect(existsSync(join(c.root, "godot-web", "reg-b"))).toBe(true);
    // After settle a late detach schedules nothing.
    c.options.registrationDetached("reg-b", "/repository");
    await c.settle();
    expect(existsSync(join(c.root, "godot-web", "reg-b"))).toBe(true);

    const present = composition({ present: true });
    mkdirSync(join(present.root, "godot-web", "reg-a"), { recursive: true });
    present.options.registrationDetached("reg-a", "/repository");
    await present.settle();
    expect(existsSync(join(present.root, "godot-web", "reg-a"))).toBe(true);
    expect(present.store.getProject).toHaveBeenCalledWith("reg-a");
  });
});

describe("project mutation command through the private socket (D3-3b)", () => {
  const runtimeOptions = (store: stores.SqliteStateStore) => ({ store, activeMode: "token", now: Date.now, logs: { controller: vi.fn() },
    projectReads: { placement: { statusSummary: () => ({ phase: "stopped" as const, worktreePath: null, startedAt: null }) }, git: { listTrees: async () => [], worktreeDirty: async () => false } },
    requestBudget: new AuthenticationRequestBudget(16, 4), provider: null,
    eligibility: { controllerEligible: () => true, providerSessionEligible: () => false }, listeners: { unix: () => true, api: () => true, worker: () => true, mcp: () => true } });
  const owner = (f: Fixture) => { const lock = locks.acquireControllerLock(f.paths.controllerLockPath); cleanup.push(() => lock.release()); };

  it("sends a keyed write once with the key as its header, prints the answer and its replay, and never opens the store", async () => {
    const f = fixture("token");
    owner(f);
    const store = new RealStore(f.paths.databasePath);
    cleanup.push(() => store.closeAfterDrain());
    const git = new SystemGitWorktreeReader(); cleanup.push(() => git.close());
    const projects = createOfflineProjectMutations({ store, git, stateDirectory: f.paths.stateDirectory, reconciled: assessReconciledReceipts([], () => false) });
    cleanup.push(() => projects.settle());
    const retention = await initializeOperationRetention({ store, now: Date.now, logs: { controller: vi.fn() } });
    const server = await listenAdminSocket(f.paths.adminSocketPath, vi.fn(), buildOperationsRuntime({ ...runtimeOptions(store), retention, projectMutations: projects.options }));
    cleanup.push(() => server.close());
    const seen = observe();
    await f.run({ operation: "project.create", input: { name: "Alpha" }, idempotencyKey: "k-1" });
    await f.run({ operation: "project.create", input: { name: "Alpha" }, idempotencyKey: "k-1" });
    const [created, replay] = [f.last(), f.last()];
    expect(replay).toEqual(created); expect(created).toMatchObject({ project: { name: "Alpha", status: "active", revision: 1 }, registration: null });
    await expect(f.run({ operation: "project.create", input: { name: "Other" }, idempotencyKey: "k-1" }))
      .rejects.toMatchObject({ error: { category: "conflict", reason: "idempotency_conflict", effect: "not_started" } });
    await f.run({ operation: "project.archive", input: { projectId: created.project.projectId, expectedRevision: 1 } });
    expect(f.last()).toEqual({ project: { ...created.project, status: "archived", revision: 2 } });
    expect(seen.opened).toEqual([]); expect(f.errors).toEqual([]);
    expect(await store.admission.run(() => (ownedFixtureDatabase(store).prepare("SELECT count(*) AS n FROM knowledge_projects").get() as { n: number }).n)).toBe(1);
  });

  it("a missing socket is not submitted; a wrong answer or a broken connection after submission is an unknown outcome, never resent or run offline", async () => {
    const f = fixture("token");
    owner(f);
    const seen = observe();
    const detach = { operation: "registration.detach" as const, input: { registrationId: "reg-a", expectedMappingVersion: 3 }, idempotencyKey: "k-2" };
    await expect(f.run(detach)).rejects.toMatchObject({ error: notStarted("unavailable", "admin_socket_missing") });
    /** The fake socket's next answer: a JSON reply, or a connection broken after the request. */
    type Reply = { status: number; body: unknown } | "destroy";
    let next: Reply = "destroy";
    const requests: Array<{ url?: string; body: unknown; key?: string | string[]; authorization?: string }> = [];
    const fake = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", chunk => chunks.push(chunk));
      request.on("end", () => {
        requests.push({ url: request.url, body: JSON.parse(Buffer.concat(chunks).toString("utf8")), key: request.headers["idempotency-key"], authorization: request.headers.authorization });
        if (next === "destroy") { response.socket?.destroy(); return; }
        response.writeHead(next.status, { "Content-Type": "application/json" }); response.end(JSON.stringify(next.body));
      });
    });
    await new Promise<void>(resolve => fake.listen(f.paths.adminSocketPath, resolve));
    cleanup.push(() => { fake.closeAllConnections(); return new Promise<void>(resolve => fake.close(() => resolve())); });
    const answers: ReadonlyArray<[name: string, reply: Reply]> = [
      ["a broken connection", "destroy"],
      ["another registration", { status: 200, body: { registrationId: "reg-b", projectId: "project-a", detached: true } }],
      ["an extra field", { status: 200, body: { registrationId: "reg-a", projectId: "project-a", detached: true, repositoryPath: "/private" } }],
      ["another operation's answer", { status: 200, body: { project: { projectId: "project-a", name: "A", status: "active", revision: 1 } } }],
    ];
    for (const [name, reply] of answers) {
      next = reply;
      await expect(f.run(detach), name).rejects.toMatchObject({ error: unknown });
    }
    next = { status: 409, body: { error: { category: "conflict", status: 409, reason: "mapping_version_conflict", retry: "none", effect: "not_started" } } };
    await expect(f.run(detach)).rejects.toMatchObject({ error: { category: "conflict", reason: "mapping_version_conflict", effect: "not_started" } });
    next = { status: 200, body: { registrationId: "reg-a", projectId: null, detached: true } };
    await f.run(detach);
    expect(f.last()).toEqual({ registrationId: "reg-a", projectId: null, detached: true });
    // One request per attempt, never resent: the input as sent, the key as its header, no credential.
    expect(requests).toEqual(Array.from({ length: answers.length + 2 }, () => ({ url: "/api/operations/registration.detach", body: detach.input, key: "k-2", authorization: undefined })));
    expect(seen.opened).toEqual([]); expect(f.lines).toEqual([]); expect(f.errors).toEqual([]);
  });
});
