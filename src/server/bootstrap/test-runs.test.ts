// test-tier: heavy (durable SQLite stores, child processes)
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TestSourceObservation, Worktree } from "@/shared/contracts";
import { accountId, projectId, registrationId as registrationBrand } from "@/shared/contracts/operations";
import type { TestRunResult } from "@/shared/contracts/test-run-results";
import { ControlService } from "../control-service";
import { SystemGitWorktreeReader } from "../git-worktrees";
import { nullLogWriter } from "../log-writer";
import { LifecycleHoldRefused } from "../modules/lifecycle";
import { OperationError, type CoordinationSessionRef, type TestRunIdentity } from "../modules/operations";
import { TestQueueError } from "../modules/verification";
import { resolveAppPaths } from "../paths";
import { ProcessManager } from "../process-manager";
import { SqliteStateStore } from "../sqlite-store";
import type { TestCommand } from "../test-command";
import { TestJobManager } from "../test-job-manager";
import { ownedFixtureDatabase } from "../unmanaged-sqlite-fixture";
import { AuthenticationRequestBudget } from "./authentication-request-budget";
import { activateCoordinationSessions } from "./coordination-activation";
import { initializeOperationRetention } from "./operation-retention";
import { buildOperationsRuntime, type OperationsRuntimeOptions } from "./operations-runtime";
import { testRunPorts } from "./test-runs";

/**
 * D3-7: the test-run ports over one strict controller store, the real queue
 * and the real lifecycle, both called directly (`prepare` with a synthetic
 * identity) and through the composed runtime with real coordination sessions
 * and claims. Git answers are stubs; the queued command is a short Node child
 * process that leaves a marker file, so a test can tell a refused dispatch
 * from a run that started.
 */
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

// The verification history accepts UUID registrations only.
const registrationId = "11111111-1111-4111-8111-111111111111";
const PRESET = "node:test";
const presented = { bearers: [], providerSession: null, legacySecret: false, browserHeaders: false };
const preset = { id: PRESET, name: "test", adapter: "node" as const, timeoutMs: 10_000 };
const refusal = (category: string, reason: string, effect: string | null = "not_started") => ({ ok: false, error: { category, reason, effect } });

const observation = (): TestSourceObservation => ({
  observedAt: "2026-12-22T12:00:00.000Z", head: "a".repeat(40), branch: "main", dirty: false, statusDigest: "b".repeat(64), statusEntries: 0,
  complete: true, errorCode: null,
});

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "bootstrap-test-runs-"));
  const main = join(root, "main"), other = join(root, "other");
  for (const directory of [main, other]) mkdirSync(directory);
  const paths = resolveAppPaths(join(root, "data"), join(root, "state"));
  const store = new SqliteStateStore(paths.databasePath, undefined, { admission: "strict" });
  cleanup.push(async () => { await store.closeAfterDrain(); rmSync(root, { recursive: true, force: true }); });
  const clock = { now: Date.parse("2026-12-22T12:00:00.000Z") };
  const now = () => clock.now;
  const logs = { ...nullLogWriter, controller: vi.fn() };
  const time = new Date(now()).toISOString();
  await store.admission.run(() => {
    store.saveAuthenticationPolicy({ ...store.getAuthenticationPolicy(), mode: "open" }, "fixture", "fixture");
    store.saveKnowledgeProject({ id: "project-a", name: "A", status: "active", revision: 1, createdAt: time, updatedAt: time }, "fixture");
    store.projectCreationWriter().attach("project-a", {
      id: registrationId, name: "A", repositoryPath: main, selectedWorktreePath: main, port: 4100,
      launchPreset: "node", godotWeb: null, executable: "node", args: ["server.js"],
    }, "fixture", time);
  });
  await activateCoordinationSessions(store, "open", now);
  const retention = await initializeOperationRetention({ store, now, logs });

  const git = new SystemGitWorktreeReader();
  const tree = (path: string, prunable = false): Worktree => ({
    path, head: "a".repeat(40), shortHead: "aaaaaaa", branch: "main", detached: false, locked: false, prunable, dirty: false,
  });
  const list = vi.spyOn(git, "list").mockImplementation(async () => [tree(main), tree(other)]);
  vi.spyOn(git, "listTrees").mockImplementation(async () => [tree(main), tree(other)]);
  const observe = vi.spyOn(git, "observe").mockImplementation(async () => observation());

  const jobs = await store.admission.run(() => new TestJobManager(store, logs));
  /** Holds a run between its first requester check and the one immediately before the spawn. */
  const gate = { open: () => undefined as void, reached: 0 };
  let held: Promise<void> | null = null;
  const hold = () => { held = new Promise<void>(resolve => { gate.open = () => resolve(); }); };
  jobs.configureSourceObserver(async (_run, stage) => {
    if (stage === "preflight" && held) { gate.reached++; await held; }
    return observation();
  });
  cleanup.push(async () => { gate.open(); await jobs.shutdown(); });

  const marker = join(root, "started");
  const commands = {
    discover: vi.fn(() => [preset]),
    resolve: vi.fn((worktreePath: string): TestCommand => ({
      preset, executable: process.execPath, args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "")`], cwd: worktreePath,
    })),
  };
  const processes = new ProcessManager();
  const service = new ControlService(store, git, processes);
  const ports = testRunPorts(store, { jobs, service, git, logs, commands: commands as never });
  const options: OperationsRuntimeOptions = {
    store, activeMode: "open", now, logs, retention,
    listeners: { api: () => true, mcp: () => true, worker: () => true, unix: () => true },
    eligibility: { controllerEligible: () => true, providerSessionEligible: () => false },
    provider: null, requestBudget: new AuthenticationRequestBudget(16, 4),
    projectReads: { placement: processes, git, waitPool: service.statusWaitPool() },
    runtimeLifecycle: { service, git, processes, changed: () => undefined, portInUse: async () => false }, testRuns: ports,
  };
  const built = buildOperationsRuntime(options);
  if (!built.supported) throw new Error("expected supported runtime");
  const runtime = built;
  type Presentation = Parameters<typeof runtime.mint>[4];

  /** One mint per request, released before the answer is used: a queued run must not depend on the request's own hold. */
  async function call(id: string, input: object, presentation?: Presentation, key?: string): Promise<Record<string, unknown>> {
    const operation = runtime.registry.get(id);
    if (!operation || operation.kind === "stream") throw new Error(`unexpected operation ${id}`);
    const minted = await runtime.mint("api", presented, null, {}, presentation);
    if (!minted.ok) return { ok: false, error: minted.error };
    try {
      return await runtime.runner.run(operation, minted.context, input, { idempotencyKey: key }) as unknown as Record<string, unknown>;
    } finally { minted.coordination?.release(); }
  }
  async function open() {
    const answer = await call("coordination.open", {}, { kind: "open" }) as { value: { secret: string } };
    return { kind: "active" as const, secret: answer.value.secret };
  }
  const value = async <T>(answer: Promise<Record<string, unknown>>) => {
    const result = await answer;
    if (!result.ok) throw new Error(JSON.stringify(result));
    return result.value as T;
  };
  const input = { registrationId, worktreePath: main, presetId: PRESET };
  const enqueue = (session: Presentation, extra: object = {}, key?: string) =>
    value<TestRunResult<"test_run.enqueue">>(call("test_run.enqueue", { ...input, ...extra }, session, key));
  const slot = () => store.admission.run(() => store.claimSlots().readSlot(registrationId, now())!);
  const acquire = async (session: Presentation, worktreePath = main) => {
    await value(call("claim.acquire", { registrationId, worktreePath }, session));
    return (await slot()).claim!;
  };
  const stored = (runId: string) => store.admission.run(() => store.getTestRun(runId)!);
  const finished = (runId: string) => vi.waitFor(async () => {
    const run = await stored(runId);
    expect(run.telemetry?.finalizedAt).toBeTruthy();
    return run;
  }, { timeout: 10_000, interval: 25 });
  const started = () => existsSync(marker);

  /** A synthetic installation identity at the registration's current mapping and slot. */
  async function identity(change: Partial<TestRunIdentity> = {}): Promise<TestRunIdentity> {
    const { version } = await slot();
    const mappingVersion = await store.admission.run(() => store.projectDirectoryReader().registration(registrationBrand(registrationId))!.mappingVersion as number);
    const session: CoordinationSessionRef = { id: randomUUID(), generation: 1,
      binding: { kind: "credential", path: "installation_token", credentialId: "00000000-0000-4000-8000-000000000001", generation: 1 } };
    return {
      principal: { kind: "installation" }, credential: { credentialId: "00000000-0000-4000-8000-000000000001", generation: 1 }, session,
      projectId: projectId("project-a"), now: now(), mappingVersion, slotVersion: version, fullAuthority: true, idempotencyKey: undefined, origin: null,
      recheck: () => ({ now: now() }), ...change,
    };
  }
  const reasonOf = (error: unknown) => {
    if (!(error instanceof OperationError)) throw error;
    return { category: error.category, reason: error.reason };
  };
  /** Prepares and enqueues through the ports. A refusal must leave the commit uncalled, no run and no lifecycle hold. */
  async function direct(extra: Partial<typeof input> & { reservationId?: string; args?: string[] } = {}, change: Partial<TestRunIdentity> = {}, signal?: AbortSignal) {
    const caller = await identity(change), commit = vi.fn();
    try {
      const preparation = await ports.prepare({ ...input, ...extra }, signal);
      try {
        return { run: await store.admission.run(() => preparation.enqueue(caller, commit)) };
      } finally { preparation.release(); }
    } catch (error) {
      const refused = reasonOf(error);
      expect(commit, refused.reason).not.toHaveBeenCalled();
      expect(await store.admission.run(() => store.listTestRuns())).toEqual([]);
      const lease = await service.holdRegistration(registrationId, AbortSignal.timeout(1_000));
      lease.release();
      return refused;
    }
  }
  const archive = () => store.admission.run(() => {
    const parent = store.getKnowledgeProject("project-a")!;
    store.saveKnowledgeProject({ ...parent, revision: parent.revision + 1, status: "archived" }, "fixture");
  });
  return { store, clock, logs, main, other, tree, list, observe, jobs, gate, hold, commands, service, ports, call, open, value, input, enqueue, slot, acquire,
    stored, finished, started, identity, direct, reasonOf, archive };
}

describe("a worktree whose cache is being deleted", () => {
  it("refuses a run there, and accepts one in another worktree", async () => {
    const f = await fixture();
    vi.spyOn(f.service, "worktreeUnderMaintenance").mockImplementation(path => path === f.main);
    expect(await f.direct()).toEqual({ category: "conflict", reason: "worktree_busy" });
    expect(await f.direct({ worktreePath: f.other })).toHaveProperty("run");
  });
});

describe("reservation rules at the enqueue commit", () => {
  const conflict = (reason: string) => ({ category: "conflict", reason });
  const held = { category: "claim_held", reason: "claim_held_by_another_session" };

  it("refuses another session's claim, with or without its reservation ID", async () => {
    const f = await fixture();
    const claim = await f.acquire(await f.open());
    expect(await f.direct()).toEqual(held);
    expect(await f.direct({ reservationId: claim.claimId })).toEqual(held);
  });

  it("lets the holder enqueue only with its own reservation ID and on the claimed worktree", async () => {
    const f = await fixture();
    const claim = await f.acquire(await f.open());
    const holder = { session: claim.holder as CoordinationSessionRef };
    expect(await f.direct({}, holder)).toEqual(conflict("reservation_mismatch"));
    expect(await f.direct({ reservationId: randomUUID() }, holder)).toEqual(conflict("reservation_mismatch"));
    expect(await f.direct({ reservationId: claim.claimId, worktreePath: f.other }, holder)).toEqual(conflict("claim_worktree_mismatch"));
    expect(await f.direct({ reservationId: claim.claimId }, holder)).toMatchObject({ run: { registrationId, phase: "queued" } });
  });

  it("refuses a reservation ID on an unclaimed registration", async () => {
    const f = await fixture();
    expect(await f.direct({ reservationId: randomUUID() })).toEqual(conflict("reservation_mismatch"));
  });

  it("refuses an unreleased legacy reservation as a foreign claim", async () => {
    const f = await fixture();
    // The schema's triggers keep such a row out since the claim cutover, so the slot port reports one.
    const claimSlots = f.store.claimSlots.bind(f.store);
    vi.spyOn(f.store, "claimSlots").mockImplementation(() => {
      const slots = claimSlots();
      return { ...slots, readSlot: (id, at) => ({ ...slots.readSlot(id, at)!, legacyOccupied: true }) };
    });
    expect(await f.direct()).toEqual(held);
  });

  it("refuses a slot version other than the authorized one, although the slot is empty", async () => {
    const f = await fixture();
    const session = await f.open(), claim = await f.acquire(session);
    await f.value(f.call("claim.release", { registrationId, claimId: claim.claimId }, session));
    expect((await f.slot()).claim).toBeNull();
    expect(await f.direct({}, { slotVersion: 0 })).toEqual(conflict("resource_changed"));
    expect(await f.direct()).toHaveProperty("run");
  });

  it("refuses an archived parent project", async () => {
    const f = await fixture();
    await f.archive();
    expect(await f.direct()).toEqual(conflict("project_archived"));
  });
});

describe("preparation", () => {
  const unavailable = (reason: string) => ({ category: "unavailable", reason });

  it("refuses an unknown, a missing and a prunable worktree", async () => {
    const f = await fixture();
    const missing = { category: "conflict", reason: "worktree_unavailable" };
    expect(await f.direct({ worktreePath: "/unknown" })).toEqual(missing);
    f.list.mockResolvedValue([f.tree(f.other)]);
    expect(await f.direct()).toEqual(missing);
    f.list.mockResolvedValue([f.tree(f.main, true), f.tree(f.other)]);
    expect(await f.direct()).toEqual(missing);
    expect(f.observe).not.toHaveBeenCalled();
  });

  it("answers a failed Git read with a fixed reason and a cancelled one as retryable, without Git's text", async () => {
    const f = await fixture();
    f.list.mockRejectedValueOnce(new Error("fatal: /private/path"));
    expect(await f.direct()).toEqual(unavailable("worktree_discovery_failed"));
    f.observe.mockRejectedValueOnce(new Error("fatal: /private/path"));
    expect(await f.direct()).toEqual(unavailable("source_observation_failed"));
    const abort = new AbortController();
    f.observe.mockImplementationOnce(async () => { abort.abort(); throw new Error("aborted"); });
    expect(await f.direct({}, {}, abort.signal)).toEqual(unavailable("request_cancelled"));
  });

  it("maps a refused lifecycle hold and takes nothing", async () => {
    const f = await fixture();
    const holdRegistration = vi.spyOn(f.service, "holdRegistration");
    for (const [kind, reason] of [["closing", "controller_closing"], ["cancelled", "request_cancelled"]] as const) {
      holdRegistration.mockRejectedValueOnce(new LifecycleHoldRefused(kind));
      await expect(f.ports.prepare(f.input, undefined)).rejects.toMatchObject(unavailable(reason));
    }
    expect(f.list).not.toHaveBeenCalled();
  });

  it("holds the registration from preparation until its release", async () => {
    const f = await fixture();
    const preparation = await f.ports.prepare(f.input, undefined);
    await expect(f.service.holdRegistration(registrationId, AbortSignal.timeout(50))).rejects.toBeInstanceOf(LifecycleHoldRefused);
    preparation.release();
    (await f.service.holdRegistration(registrationId, AbortSignal.timeout(1_000))).release();
  });
});

describe("command and environment", () => {
  it("refuses an undiscovered preset, an unreadable manifest and refused arguments with fixed reasons", async () => {
    const f = await fixture();
    expect(await f.direct({ presetId: "node:missing" })).toEqual({ category: "not_found", reason: "preset_not_found" });
    f.commands.discover.mockImplementationOnce(() => { throw new Error("private manifest"); });
    expect(await f.direct()).toEqual({ category: "unavailable", reason: "preset_discovery_unavailable" });
    f.commands.resolve.mockImplementationOnce(() => { throw new Error("private argument"); });
    expect(await f.direct({ args: ["--watch"] })).toEqual({ category: "invalid_request", reason: "invalid_test_command" });
    expect(f.commands.resolve).toHaveBeenCalledExactlyOnceWith(f.main, PRESET, ["--watch"]);
  });

  it("requires full authority for a profile that is not clean", async () => {
    const f = await fixture();
    const profile = { registrationId, name: "integration" };
    await f.value(f.call("test_profile.structure_save", { ...profile, variableNames: [], mode: "inherit-server-profile", serverProfile: "default" }));
    await f.value(f.call("test_preset.assign_profile", { ...profile, presetId: PRESET }));
    const account = { kind: "account" as const, accountId: accountId("alice") };
    const session: CoordinationSessionRef = { id: randomUUID(), generation: 1, binding: { kind: "credential", path: "agent_token", credentialId: "agent-alice", generation: 1 } };
    const caller = { principal: account, credential: { credentialId: "agent-alice", generation: 1 }, session, fullAuthority: false };
    expect(await f.direct({}, caller)).toEqual({ category: "forbidden", reason: "test_environment_forbidden" });
    await f.value(f.call("test_profile.structure_save", { ...profile, variableNames: ["TOKEN"], requiredVariables: ["TOKEN"], mode: "inherit-server-profile", serverProfile: "default" }));
    expect(await f.direct()).toEqual({ category: "conflict", reason: "test_environment_unavailable" });
    await f.value(f.call("test_profile.structure_save", { ...profile, variableNames: [], requiredVariables: [], mode: "inherit-server-profile", serverProfile: "default" }));
    expect(await f.direct()).toHaveProperty("run");
  });

  it("lets an account run a clean profile", async () => {
    const f = await fixture();
    const session: CoordinationSessionRef = { id: randomUUID(), generation: 1, binding: { kind: "credential", path: "agent_token", credentialId: "agent-alice", generation: 1 } };
    expect(await f.direct({}, { principal: { kind: "account", accountId: accountId("alice") }, session, fullAuthority: false })).toHaveProperty("run");
  });
});

describe("queue refusals", () => {
  it("maps every queue code and hides nothing behind it", async () => {
    const f = await fixture();
    const enqueue = vi.spyOn(f.jobs, "enqueue");
    for (const [code, expected] of [
      ["run_not_found", { category: "not_found", reason: "resource_not_found" }],
      ["not_originating_session", { category: "forbidden", reason: "not_originating_session" }],
      ["queue_full", { category: "busy", reason: "queue_full" }],
      ["queue_unavailable", { category: "unavailable", reason: "test_queue_blocked" }],
      ["path_unavailable", { category: "conflict", reason: "worktree_unavailable" }],
      ["authorization_unavailable", { category: "unavailable", reason: "authorization_unavailable" }],
      ["intent_conflict", { category: "conflict", reason: "intent_conflict" }],
      ["run_terminal", { category: "conflict", reason: "run_terminal" }],
    ] as const) {
      enqueue.mockImplementationOnce(() => { throw new TestQueueError(code); });
      expect(await f.direct(), code).toEqual(expected);
    }
  });

  it("refuses a blocked queue as unavailable before the commit, without its internal reason", async () => {
    const f = await fixture();
    f.jobs.blockAdmission("remote_execution_cleanup_unconfirmed");
    expect(await f.direct()).toEqual({ category: "unavailable", reason: "test_queue_blocked" });
    expect(await f.call("test_run.enqueue", f.input, await f.open(), "blocked")).toMatchObject(refusal("unavailable", "test_queue_blocked"));
    // The queue says that it takes nothing, without the reason, although slots are free.
    const queue = await f.value<TestRunResult<"test_queue.read">>(f.call("test_queue.read", {}));
    expect(queue).toEqual({ limit: queue.limit, shortRunSlot: false, running: 0, shortRunning: 0, queued: 0, available: queue.limit, admissionAvailable: false });
  });
});

describe("origin and intent", () => {
  it("stores the origin with the run and answers an exact lookup from it", async () => {
    const f = await fixture();
    f.hold();
    const session = await f.open(), claim = await f.acquire(session);
    const run = await f.enqueue(session, { reservationId: claim.claimId, args: ["--bail"] }, "key-1");
    const mappingVersion = (await f.identity()).mappingVersion;
    const binding = claim.holder.binding;
    if (binding.kind !== "credential") throw new Error("expected a credential session");
    const principal = { kind: "installation" };
    expect(await f.store.admission.run(() => f.store.getTestRunOrigin(run.runId))).toEqual({
      registrationId, mappingVersion, projectId: "project-a", reservationId: claim.claimId, session: claim.holder, principal, args: ["--bail"],
      intent: { principal, credentialId: binding.credentialId, credentialGeneration: binding.generation, projectId: "project-a", worktree: f.main, preset: PRESET,
        key: "key-1", digest: expect.stringMatching(/^[0-9a-f]{64}$/), digestVersion: 1 },
    });
    expect(f.logs.controller).toHaveBeenCalledWith("test_run.queued", { runId: run.runId, registrationId, presetId: PRESET, actor: "installation" });

    const lookup = { ...f.input, originalKey: "key-1", args: ["--bail"] };
    // Without a session: the credential proves the intent, not the coordination session.
    expect(await f.call("test_run.lookup_intent", lookup)).toMatchObject({ ok: true, value: { outcome: "found", status: { runId: run.runId, releaseSafe: false } } });
    for (const change of [{ originalKey: "key-2" }, { args: ["--other"] }, { worktreePath: f.other }, { presetId: "node:other" }]) {
      expect(await f.call("test_run.lookup_intent", { ...lookup, ...change }), JSON.stringify(change)).toMatchObject(refusal("not_found", "resource_not_found", null));
    }
  });

  it("answers unavailable when the run's evidence is gone and ambiguous for two stored matches, never as safe to release", async () => {
    const f = await fixture();
    f.hold();
    const run = await f.enqueue(await f.open(), {}, "key-1");
    const lookup = { ...f.input, originalKey: "key-1" };
    const evidence = vi.spyOn(f.jobs, "administrativeEvidence").mockReturnValue(null);
    expect(await f.call("test_run.lookup_intent", lookup)).toMatchObject({ ok: true, value: { outcome: "unavailable", releaseSafe: false } });
    evidence.mockRestore();
    // The store's unique index prevents this; the adapter must still not pick one.
    const find = f.store.findTestRunIntents.bind(f.store);
    vi.spyOn(f.store, "findTestRunIntents").mockImplementation((...key) => find(...key).flatMap(row => [row, { ...row, runId: randomUUID() }]));
    const ambiguous = await f.call("test_run.lookup_intent", lookup);
    expect(ambiguous).toMatchObject({ ok: true, value: { outcome: "ambiguous", releaseSafe: false } });
    expect(JSON.stringify(ambiguous)).not.toContain(run.runId);
  });

  it("does not enqueue the same credential and key twice once the receipt is gone", async () => {
    const f = await fixture();
    f.hold();
    const session = await f.open(), run = await f.enqueue(session, {}, "key-1");
    await f.store.admission.run(() => ownedFixtureDatabase(f.store).prepare("DELETE FROM operation_idempotency").run());
    expect(await f.call("test_run.enqueue", f.input, session, "key-1")).toMatchObject(refusal("conflict", "intent_conflict"));
    expect((await f.store.admission.run(() => f.store.listTestRuns())).map(({ id }) => id)).toEqual([run.runId]);
  });
});

describe("dispatch through the real queue", () => {
  /** Accepts a run and holds it after its first requester check, before the check immediately preceding the spawn. */
  async function accepted(claimed: boolean) {
    const f = await fixture();
    f.hold();
    const session = await f.open();
    const claim = claimed ? await f.acquire(session) : null;
    const { runId } = await f.enqueue(session, claim ? { reservationId: claim.claimId } : {});
    await vi.waitFor(() => expect(f.gate.reached).toBe(1), { timeout: 5_000 });
    const release = async () => { f.gate.open(); return f.finished(runId); };
    const close = () => f.value(f.call("coordination.close", {}, { kind: "close", secret: session.secret }));
    return { f, session, claim, runId, release, close };
  }
  /** The run ended without a process: it never started and left no marker. */
  const refused = (f: Awaited<ReturnType<typeof fixture>>, run: Awaited<ReturnType<Awaited<ReturnType<typeof accepted>>["release"]>>) => {
    expect(run).toMatchObject({ phase: "failed", startedAt: null, exitCode: null });
    expect(f.started()).toBe(false);
  };

  it("starts an unclaimed run after its coordination session closed", async () => {
    const { f, session, runId, release, close } = await accepted(false);
    await close();
    // Closing the session ends its authority to cancel, not the accepted work.
    expect(await f.call("test_run.cancel", { runId }, session)).toMatchObject({ ok: false, error: { category: "unauthenticated" } });
    expect(await release()).toMatchObject({ phase: "passed", exitCode: 0 });
    expect(f.started()).toBe(true);
  });

  it("starts an unclaimed run after another session acquired and released the claim in between", async () => {
    const { f, release } = await accepted(false);
    const stranger = await f.open(), claim = await f.acquire(stranger);
    await f.value(f.call("claim.release", { registrationId, claimId: claim.claimId }, stranger));
    expect((await f.slot()).version).toBeGreaterThan(0);
    expect(await release()).toMatchObject({ phase: "passed" });
  });

  it("does not start an unclaimed run under another session's live claim", async () => {
    const { f, release } = await accepted(false);
    await f.acquire(await f.open());
    refused(f, await release());
  });

  it("does not start an unclaimed run under a claim its own session acquired later", async () => {
    const { f, session, release } = await accepted(false);
    await f.acquire(session);
    refused(f, await release());
  });

  it("does not start a run whose parent project was archived while it was queued", async () => {
    const { f, release } = await accepted(false);
    await f.archive();
    refused(f, await release());
  });

  it("starts a claimed run under its live, renewed claim", async () => {
    const { f, session, claim, release } = await accepted(true);
    f.clock.now += 60_000;
    await f.value(f.call("claim.renew", { registrationId, claimId: claim!.claimId }, session));
    expect((await f.slot()).claim!.expiresAt).toBeGreaterThan(claim!.expiresAt);
    expect(await release()).toMatchObject({ phase: "passed" });
  });

  it("does not start a claimed run after its session closed", async () => {
    const { f, release, close } = await accepted(true);
    await close();
    refused(f, await release());
  });

  it("does not start a claimed run after its claim was released, or released and acquired again", async () => {
    for (const again of [false, true]) {
      const { f, session, claim, release } = await accepted(true);
      await f.value(f.call("claim.release", { registrationId, claimId: claim!.claimId }, session));
      if (again) await f.acquire(session);
      refused(f, await release());
    }
  });
});

describe("cancel, stop and reads", () => {
  it("cancels a queued run from its originating session only, and refuses a finished one", async () => {
    const f = await fixture();
    f.hold();
    const session = await f.open(), { runId } = await f.enqueue(session);
    const at = Date.parse((await f.stored(runId)).queuedAt);
    const range = { registrationId, from: new Date(at - 60_000).toISOString(), to: new Date(at + 60_000).toISOString() };
    const active = async () => (await f.value<TestRunResult<"test_run.history_list">>(f.call("test_run.history_list", { ...range, active: true }))).items.map(item => item.summary.runId);
    expect(await active()).toEqual([runId]);
    expect(await f.call("test_run.cancel", { runId }, await f.open())).toMatchObject(refusal("forbidden", "not_originating_session"));
    expect(await f.call("test_run.cancel", { runId }, session, "cancel-1")).toMatchObject({ ok: true, value: { runId, phase: "cancelled" } });
    expect(f.logs.controller).toHaveBeenCalledWith("test_run.cancelled", { runId, registrationId });
    f.gate.open();
    expect(await f.finished(runId)).toMatchObject({ phase: "cancelled", startedAt: null });
    // Its source attribution stays `pending`; the phase alone says that it is no longer active.
    expect(await active()).toEqual([]);
    expect(await f.call("test_run.cancel", { runId }, session, "cancel-2")).toMatchObject(refusal("conflict", "run_terminal"));
    expect(f.started()).toBe(false);
  });

  it("takes over a run once per request ID, records the reason and shows the audit to runtime:administer", async () => {
    const f = await fixture();
    f.hold();
    const { runId } = await f.enqueue(await f.open());
    const stop = { runId, reason: "stuck run", waitMs: 0 };
    const stopped = await f.call("test_run.admin_stop", stop, undefined, "takeover-1");
    expect(stopped).toMatchObject({ ok: true, value: { requestId: "takeover-1", runId, registrationId, action: "cancel" } });
    expect(await f.call("test_run.admin_stop", stop, undefined, "takeover-1")).toEqual({ ...stopped, replayed: true });
    f.gate.open();
    await f.finished(runId);
    const inspected = await f.value<TestRunResult<"test_run.admin_inspect">>(f.call("test_run.admin_inspect", { runId }));
    expect(inspected).toMatchObject({ found: true, registrationId, run: { runId, phase: "cancelled", requesterKind: "installation" } });
    expect(inspected.audit?.map(({ event }) => event).sort()).toEqual(["test_run.admin_stop_requested", "test_run.admin_stop_result"]);
    expect(inspected.audit?.every(({ requestId, reason }) => requestId === "takeover-1" && reason === "stuck run")).toBe(true);
    const hidden = await f.store.admission.run(() => f.ports.read({ operation: "test_run.admin_inspect", input: { runId } }, { holder: false, config: false, logs: false, audit: false }));
    expect(hidden).not.toHaveProperty("audit");
    expect(hidden).not.toHaveProperty("run.command");
  });

  it("answers every read for a finished run, and refuses a cursor it did not issue", async () => {
    const f = await fixture();
    const session = await f.open(), first = await f.enqueue(session);
    await f.finished(first.runId);
    const second = await f.enqueue(session);
    await f.finished(second.runId);
    const { runId } = first;
    expect(await f.value(f.call("test_run.read", { runId, compact: true }))).toMatchObject({ view: "compact", phase: "passed", releaseSafe: true });
    expect(await f.value(f.call("test_run.logs", { runId }))).toHaveProperty("lines");
    expect(await f.value(f.call("test_run.summary", { runId }))).toMatchObject({ summary: { runId, registrationId } });
    expect(await f.value(f.call("test_run.compare", { leftRunId: runId, rightRunId: second.runId }))).toMatchObject({ left: { summary: { runId } }, right: { summary: { runId: second.runId } } });
    // The slot is given back shortly after the final record is stored.
    await vi.waitFor(async () => expect(await f.value(f.call("test_queue.read", {}))).toMatchObject({ running: 0, queued: 0 }), { timeout: 5_000 });
    // The queue stamps runs with the real clock, so the window is taken around it.
    const at = Date.parse((await f.stored(runId)).queuedAt);
    const range = { registrationId, from: new Date(at - 60_000).toISOString(), to: new Date(at + 60_000).toISOString() };
    const page = await f.value<TestRunResult<"test_run.history_list">>(f.call("test_run.history_list", { ...range, limit: 1 }));
    expect(page.items.map(item => item.summary.runId)).toEqual([second.runId]);
    const next = await f.value<TestRunResult<"test_run.history_list">>(f.call("test_run.history_list", { ...range, limit: 1, cursor: page.nextCursor }));
    expect(next.items.map(item => item.summary.runId)).toEqual([runId]);
    expect(await f.value(f.call("test_run.metrics", range))).toMatchObject({ selection: { matched: 2 } });
    const invalid = refusal("invalid_request", "invalid_history_cursor", null);
    expect(await f.call("test_run.history_list", { ...range, cursor: "never.issued" })).toMatchObject(invalid);
    // A cursor is bound to its own filter.
    expect(await f.call("test_run.history_list", { ...range, presetId: PRESET, cursor: page.nextCursor })).toMatchObject(invalid);
  });

  it("answers an unknown run as not found on every read and command", async () => {
    const f = await fixture(), runId = randomUUID(), session = await f.open();
    for (const id of ["test_run.read", "test_run.logs", "test_run.summary", "test_run.admin_inspect"]) {
      expect(await f.call(id, { runId }), id).toMatchObject(refusal("not_found", "resource_not_found", null));
    }
    expect(await f.call("test_run.cancel", { runId }, session)).toMatchObject(refusal("not_found", "resource_not_found"));
    expect(await f.call("test_run.admin_stop", { runId, reason: "stuck run" })).toMatchObject(refusal("not_found", "resource_not_found"));
  });

  it("sets the limit and the short-run slot through the queue and logs them", async () => {
    const f = await fixture();
    expect(await f.value(f.call("test_queue.set", { limit: 3 }))).toEqual({ limit: 3, shortRunSlot: false, running: 0, shortRunning: 0, queued: 0, available: 3, admissionAvailable: true });
    expect(await f.store.admission.run(() => f.jobs.status().limit)).toBe(3);
    expect(f.logs.controller).toHaveBeenCalledWith("test_queue.updated", { limit: 3, shortRunSlot: false });
    const stored = () => f.store.admission.run(() => f.store.getTestQueueSettings());
    expect(await f.value(f.call("test_queue.set", { limit: 2, shortRunSlot: true }))).toMatchObject({ limit: 2, shortRunSlot: true });
    expect(await stored()).toEqual({ limit: 2, shortRunSlot: true });
    // A client that knows only the limit keeps the slot.
    expect(await f.value(f.call("test_queue.set", { limit: 1 }))).toMatchObject({ limit: 1, shortRunSlot: true });
    expect(await stored()).toEqual({ limit: 1, shortRunSlot: true });
    expect(await f.value(f.call("test_queue.read", {}))).toMatchObject({ limit: 1, shortRunSlot: true });
    expect(f.logs.controller).toHaveBeenLastCalledWith("test_queue.updated", { limit: 1, shortRunSlot: true });
    expect(await f.value(f.call("test_queue.set", { limit: 1, shortRunSlot: false }))).toMatchObject({ shortRunSlot: false });
    expect(await stored()).toEqual({ limit: 1 });
  });
});
