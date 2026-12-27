import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthenticationRequestBudget } from "@/server/bootstrap/authentication-request-budget";
import { activateCoordinationSessions } from "@/server/bootstrap/coordination-activation";
import { initializeOperationRetention } from "@/server/bootstrap/operation-retention";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { ControlService } from "@/server/control-service";
import { SystemGitWorktreeReader } from "@/server/git-worktrees";
import { ProcessManager } from "@/server/process-manager";
import { createOperationsMcp } from "@/server/transports/operations-mcp";
import { AuthenticationService } from "@/server/modules/authentication";
import type { ProofFaultInjection } from "../src/index";
import { cleanupStrictRoots, closeStrictProof, gate, pauseProvisioning, sleep, strictProof, type StrictProof } from "./strict-fixture";
import { exchange } from "./server-request";

afterEach(cleanupStrictRoots);
const MINUTE = 60_000;
const REGISTRATION = "admission-registration";
const WORKTREE = "/code/admission";

/** Yields to I/O until `condition` holds; never a timer, so fake timers stay where a test put them. */
async function until(condition: () => boolean, what: string) {
  for (let turn = 0; turn < 20_000; turn += 1) {
    if (condition()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

/**
 * The mounted operations composition (`buildOperationsRuntime` with the
 * controller's lifecycle adapter, and the `/mcp/operations` adapter with its
 * automatic claim renewal) on the strict proof's own store, which the real
 * Better Auth provider shares: a held provider transaction holds the one
 * connection every admitted phase of these operations needs. Token mode with
 * a real installation token; one registration. Only Git discovery, the spawn
 * and the port probe are doubles, and with `timers` the controller clock and
 * `setTimeout` move together under `advance`.
 */
async function mounted(f: StrictProof, timers: boolean) {
  let time = Date.now();
  const start = time, now = () => time, iso = () => new Date(now()).toISOString();
  const token = await f.run(() => {
    const auth = new AuthenticationService(f.store, iso);
    const issued = auth.generateToken("fixture");
    auth.setMode("token", "fixture");
    f.store.saveKnowledgeProject({ id: "admission-project", name: "Admission", status: "active", revision: 1, createdAt: iso(), updatedAt: iso() }, "fixture");
    f.store.projectCreationWriter().attach("admission-project", {
      id: REGISTRATION, name: "admission", repositoryPath: WORKTREE, selectedWorktreePath: WORKTREE, port: 3896,
      launchPreset: "node", godotWeb: null, executable: "node", args: ["server.js"],
    }, "fixture", iso());
    return issued.token;
  });
  await activateCoordinationSessions(f.store, "token", now);
  const logs = { controller: vi.fn() };
  const retention = await initializeOperationRetention({ store: f.store, now, logs });
  if (!retention) throw new Error("Operation retention is unavailable.");
  const git = new SystemGitWorktreeReader();
  vi.spyOn(git, "listTrees").mockResolvedValue([{ path: WORKTREE, head: "a".repeat(40), shortHead: "aaaaaaa", branch: "main", detached: false, locked: false, prunable: false }]);
  const processes = new ProcessManager();
  const idle = processes.snapshot(REGISTRATION);
  let snapshot = idle;
  vi.spyOn(processes, "snapshot").mockImplementation(() => snapshot);
  vi.spyOn(processes, "statusSummary").mockImplementation(() => ({
    phase: snapshot.phase, worktreePath: snapshot.worktreePath, startedAt: snapshot.startedAt, failureCode: null, ownsProcess: snapshot.pid !== null,
  }));
  const hooks: { readiness?: () => Promise<void> } = {};
  // The real last decision (`beforeSpawn`), then readiness without admission, as the process manager waits for health.
  const spawn = vi.spyOn(processes, "start").mockImplementation(async (_project, worktreePath, beforeSpawn) => {
    beforeSpawn!();
    snapshot = { ...idle, phase: "running", pid: 4343, worktreePath, startedAt: iso() };
    await f.store.admission.idle(async () => { await hooks.readiness?.(); });
  });
  vi.spyOn(processes, "stop").mockImplementation(async () => { snapshot = idle; });
  const service = new ControlService(f.store, git, processes, undefined, {
    resolve: () => ({ preset: "node", executable: "node", args: ["server.js"], portMethod: "environment", tls: { mode: "off", keyPath: null, certPath: null, caPath: null } }),
  });
  const changed = vi.fn();
  const built = buildOperationsRuntime({
    store: f.store, activeMode: "token", now, logs, retention, provider: null,
    listeners: { api: () => true, mcp: () => true, worker: () => true, unix: () => true },
    eligibility: { controllerEligible: () => true, providerSessionEligible: () => false },
    requestBudget: new AuthenticationRequestBudget(16, 4), projectReads: { placement: processes, git },
    runtimeLifecycle: { service, git, processes, changed, portInUse: async () => false },
  });
  if (!built.supported) throw new Error("expected token mode");
  /** Each `claim.renew` release the adapter's timer sent to the runner: its answer and the delivery callbacks it reached. */
  const renewalCalls: { result: Promise<unknown>; commit: unknown; refuse: unknown }[] = [];
  const release = built.runner.mutationRelease;
  vi.spyOn(built.runner, "mutationRelease").mockImplementation((operation, context, raw, options) => {
    if (operation.id !== "claim.renew") return release.call(built.runner, operation, context, raw, options);
    // The runner captures the callbacks once, at the call, with this options object as receiver: wrap them on it first.
    const commit = vi.fn(options.commit), refuse = vi.fn(options.refuse);
    Object.assign(options, { commit, refuse });
    const result = release.call(built.runner, operation, context, raw, options);
    renewalCalls.push({ result, commit, refuse });
    return result;
  });
  const adapter = createOperationsMcp({ runtime: built });
  if (timers) vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let id = 0;
  const send = (bearer: string, handle: string | undefined, method: string, params: object = {}) =>
    exchange(adapter, bearer, handle, { jsonrpc: "2.0", id: ++id, method, params });
  const open = async (bearer = token) => {
    const opened = await send(bearer, undefined, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "strict-proof", version: "1" } });
    expect(opened.status).toBe(200);
    if (!opened.handle) throw new Error("no session");
    return opened.handle;
  };
  const call = (handle: string, name: string, args: object, bearer = token) => send(bearer, handle, "tools/call", { name, arguments: args });
  const renewals = () => [...renewalCalls];
  /** The registration's claim slot as the store holds it at `at` (by default the controller's now). */
  const slot = (at = now()) => f.run(() => f.store.claimSlots().readSlot(REGISTRATION, at));
  const rotate = () => f.run(() => new AuthenticationService(f.store, iso).rotateToken("fixture").token);
  const advance = async (ms: number) => { time += ms; await vi.advanceTimersByTimeAsync(ms); };
  const close = async () => {
    vi.useRealTimers();
    adapter.stop(); await adapter.drain();
    await service.shutdown();
  };
  return { start, token, open, call, renewals, slot, rotate, advance, setTime: (at: number) => { time = at; }, hooks, spawn, changed, phase: () => snapshot.phase, close };
}

/**
 * The provider admission proofs of the joint cutover (D3-4/D3-5) that replace
 * the retired legacy `/mcp` claim renewal and `start_project` readiness
 * proofs: a held real Better Auth transaction queues a mounted claim's
 * automatic MCP renewal, and a runtime start's readiness re-admission, behind
 * it. Each admitted phase decides afresh, so a change committed or a time
 * passed while the phase waited is what it sees.
 */
describe("strict mounted operations admission behind a held provider transaction", () => {
  it.each(["renew", "revoke", "activity window", "expiry"] as const)("an automatic MCP claim renewal queued behind the provider: %s", async mode => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults), m = await mounted(f, true);
    let hold: ReturnType<typeof pauseProvisioning> | undefined;
    try {
      const handle = await m.open();
      const acquired = await m.call(handle, "claim_acquire", { registrationId: REGISTRATION, worktreePath: WORKTREE, reason: "provider admission", idempotencyKey: "acquire" });
      expect(acquired.body?.result?.structuredContent).toMatchObject({ registrationId: REGISTRATION, worktreePath: WORKTREE, claimId: expect.any(String) });
      const claimId = acquired.body!.result!.structuredContent!.claimId as string;
      expect(m.changed).toHaveBeenCalledOnce();
      // The default 30-minute claim renews at a third of its TTL: stop one second before.
      await m.advance(10 * MINUTE - 1_000);
      expect(m.renewals()).toHaveLength(0);
      const observedAt = m.start + 10 * MINUTE;
      const before = await m.slot(observedAt);
      expect(before?.claim).toMatchObject({ claimId, expiresAt: m.start + 30 * MINUTE });

      // A real provider transaction holds the connection after its first write: every admitted phase now queues.
      hold = pauseProvisioning(f, faults, "rollback");
      await hold.paused;
      let rotated: Promise<string> | undefined;
      if (mode === "revoke") {
        // The installation credential's rotation is queued first, so it commits before the renewal is admitted.
        rotated = m.rotate();
        await until(() => f.store.admissionSnapshot().queuedCore === 1, "the queued rotation");
      }
      await m.advance(1_000);
      expect(m.renewals()).toHaveLength(1);
      await until(() => f.store.admissionSnapshot().queuedCore === (mode === "revoke" ? 2 : 1), "the queued renewal");
      // Only the controller clock moves while the renewal waits; the provider's borrow and admission deadlines stay real.
      if (mode === "activity window") m.setTime(m.start + 15 * MINUTE + 2);
      if (mode === "expiry") m.setTime(m.start + 31 * MINUTE);
      hold.resume();
      expect(await hold.pending).toBe("provider_failed");
      hold = undefined;
      if (rotated) expect(await rotated).not.toBe(m.token);
      const renewal = m.renewals()[0]!;
      const outcome = await renewal.result;
      if (mode === "renew") {
        expect(outcome).toEqual({ status: "committed" });
        expect(renewal.commit).toHaveBeenCalledOnce();
        expect(renewal.refuse).not.toHaveBeenCalled();
        expect((await m.slot(observedAt))?.claim).toMatchObject({ claimId, expiresAt: observedAt + 30 * MINUTE });
        expect(m.changed).toHaveBeenCalledTimes(2);
        return;
      }
      // The renewal decided after the change: refused, and nothing written. The slot is the one acquired.
      expect(renewal.commit).not.toHaveBeenCalled();
      if (mode === "revoke") {
        // The admitted phase revalidated the rotated credential and wrote that refusal: `committed` is the delivered refusal.
        expect(outcome).toEqual({ status: "committed" });
        expect(renewal.refuse).toHaveBeenCalledOnce();
        expect(renewal.refuse).toHaveBeenCalledWith(expect.objectContaining({ category: "unauthenticated", reason: "credential_no_longer_valid", effect: "not_started" }));
      } else {
        // The release policy's deadline refused it before any delivery: returned, no callback reached.
        expect(outcome).toEqual({ status: "refused", error: expect.objectContaining({ category: "unavailable", reason: "release_timed_out", retry: "retry" }) });
        expect(renewal.refuse).not.toHaveBeenCalled();
      }
      expect(await m.slot(observedAt)).toEqual(before);
      expect(m.changed).toHaveBeenCalledOnce();
      // No later timer revives it: the scheduler dropped the claim with the refusal.
      await m.advance(20 * MINUTE);
      expect(m.renewals()).toHaveLength(1);
      expect(m.changed).toHaveBeenCalledOnce();
      if (mode === "expiry") expect((await m.slot())?.claim ?? null).toBeNull();
    } finally {
      hold?.resume(); await hold?.pending;
      await m.close(); await closeStrictProof(f);
    }
  });

  it("rechecks installation authority at a runtime start's readiness re-admission behind the provider and never spawns again", async () => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults), m = await mounted(f, false);
    const spawned = gate(), ready = gate();
    m.hooks.readiness = async () => { spawned.open(); await ready.opened; };
    let hold: ReturnType<typeof pauseProvisioning> | undefined;
    let pending: ReturnType<typeof m.call> | undefined;
    try {
      const handle = await m.open();
      const input = { registrationId: REGISTRATION, worktreePath: WORKTREE, idempotencyKey: "start-once" };
      pending = m.call(handle, "runtime_start", input);
      await spawned.opened;
      expect(m.spawn).toHaveBeenCalledOnce();
      hold = pauseProvisioning(f, faults, "rollback");
      await hold.paused;
      // The rotation queues first; readiness ends, and its re-admission queues behind both.
      const rotated = m.rotate();
      await until(() => f.store.admissionSnapshot().queuedCore === 1, "the queued rotation");
      ready.open();
      await until(() => f.store.admissionSnapshot().queuedCore === 2, "the readiness re-admission");
      expect(m.spawn).toHaveBeenCalledOnce();
      hold.resume();
      expect(await hold.pending).toBe("provider_failed");
      hold = undefined;
      const replacement = await rotated;
      const answer = await pending;
      pending = undefined;
      // The release after readiness decided on the rotated credential: no receipt reaches the caller.
      expect(answer.body?.result?.structuredContent?.outcome).toBeUndefined();
      expect(answer.body?.result?.isError === true || answer.body?.error !== undefined).toBe(true);
      expect(m.phase()).toBe("running");
      // The old token opens nothing any more, and the same key from the replacement credential spawns nothing again.
      expect((await m.call(handle, "runtime_start", input)).status).not.toBe(200);
      const fresh = await m.open(replacement);
      await m.call(fresh, "runtime_start", input, replacement);
      expect(m.spawn).toHaveBeenCalledOnce();
    } finally {
      ready.open(); hold?.resume(); await hold?.pending; await pending;
      await m.close(); await closeStrictProof(f);
    }
  });
});
