import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectId } from "@/shared/contracts/operations";
import { SqliteStateStore } from "@/server/infrastructure/sqlite/sqlite-state-store";
import type { IdleCommitScope, MutationOperation, PhaseScope, QueryOperation } from "./operation";
import { createWorld, MemoryIdempotency, P } from "./operations-fixture";
import { onProject } from "./requirements";
import { sessionDescribe } from "./session-describe";
import { OperationRunner, type MutationReleaseOptions, type RunResult } from "./runner";
import { admittedWrite, answer, setup } from "./runner-fixture";

/**
 * The runner on the real connection gate (`SqliteStateStore.admission` over a
 * temporary database), not on the admission double. Test-only: production
 * code still never imports this module.
 */
const roots: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function gate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  return { open, opened };
}

describe("operation runner on the real admission gate", () => {
  it("releases a lease exactly once when re-admission after the acquire is refused", async () => {
    const root = mkdtempSync(join(tmpdir(), "operations-runner-")); roots.push(root);
    const store = new SqliteStateStore(join(root, "state.sqlite3"), undefined, { admissionTimeoutMs: 50 });
    cleanups.push(() => store.close());
    const storage = store.authenticationProviderStorage();
    const world = createWorld();
    const projectA = P("project-a");
    world.resolver.addProject(projectA).put({ kind: "registration", id: "reg-1" }, projectA);
    const alice = world.human("alice");
    world.grants.grant({ accountId: alice.id, role: "operator", scope: { kind: "project", projectId: projectA } });
    const runner = new OperationRunner({ ...world.runtime(), admission: store.admission });

    const providerEntered = gate(), providerRelease = gate();
    let providerDone: Promise<unknown> = Promise.resolve();
    cleanups.push(async () => { providerRelease.open(); await providerDone.catch(() => undefined); });
    const log = { held: false, releases: 0, effects: 0 };
    const operation: MutationOperation<{ registrationId: string }, { projectId: ProjectId | null }, { projectId: ProjectId | null }> = {
      id: "fixture.real_gate_start",
      kind: "mutation",
      requirement: { require: onProject("runtime:control", "registration") },
      parse: raw => ({ registrationId: String((raw as { registrationId: string }).registrationId) }),
      resources: input => ({ registration: { kind: "registration", id: input.registrationId } }),
      async acquire() {
        // While the caller is suspended, a provider takes the connection and keeps it,
        // so the caller's re-admission after this acquire times out.
        providerDone = storage.borrow(async () => { providerEntered.open(); await providerRelease.opened; });
        await providerEntered.opened;
        log.held = true;
        return { release: () => { log.held = false; log.releases++; } };
      },
      effect: { mode: "idle", async run(_input: { registrationId: string }, scope: PhaseScope) { log.effects++; return { projectId: scope.resources.registration.projectId }; } },
      publicKeys: ["projectId"],
      project: result => result,
    };

    // The caller already holds admission, so the wait for the lock suspends it and must re-admit it.
    const result = await store.admission.run(() => runner.run(operation, alice.context, { registrationId: "reg-1" }));
    expect(result).toEqual({ ok: false, error: { category: "busy", status: 503, reason: "admission_refused", retry: "retry", effect: "not_started" } });
    expect(log).toEqual({ held: false, releases: 1, effects: 0 });
  });

  it("suspends an inherited admission during query work, so a provider borrow completes while the work waits", async () => {
    const root = mkdtempSync(join(tmpdir(), "operations-runner-")); roots.push(root);
    const store = new SqliteStateStore(join(root, "state.sqlite3"), undefined, { admissionTimeoutMs: 500 });
    cleanups.push(() => store.close());
    const storage = store.authenticationProviderStorage();
    const world = createWorld();
    const projectA = P("project-a");
    world.resolver.addProject(projectA).put({ kind: "registration", id: "reg-1" }, projectA);
    const alice = world.human("alice");
    world.grants.grant({ accountId: alice.id, role: "reader", scope: { kind: "project", projectId: projectA } });
    const runner = new OperationRunner({ ...world.runtime(), admission: store.admission, queryDeadlineMs: 2_000 });
    const log = { borrowed: false, phases: [] as string[] };
    type Input = { registrationId: string };
    const operation: QueryOperation<Input, { projectId: ProjectId | null; borrowed: boolean }, { projectId: ProjectId | null; borrowed: boolean }, { projectId: ProjectId | null }> = {
      id: "fixture.real_gate_query",
      kind: "query",
      requirement: { require: onProject("project:read", "registration") },
      parse: raw => ({ registrationId: String((raw as Input).registrationId) }),
      resources: input => ({ registration: { kind: "registration", id: input.registrationId } }),
      plan: (_input, scope) => { log.phases.push("plan"); return { projectId: scope.resources.registration.projectId }; },
      async work(plan) {
        // The pending work waits on a provider borrow, which needs the connection the caller was admitted on.
        await storage.borrow(async () => { log.borrowed = true; });
        log.phases.push("work");
        return { projectId: plan.projectId, borrowed: log.borrowed };
      },
      publicKeys: ["projectId", "borrowed"],
      project: result => { log.phases.push("project"); return result; },
    };

    // The caller already holds admission, which `run` joins; the work must not keep it.
    const result = await store.admission.run(() => runner.run(operation, alice.context, { registrationId: "reg-1" }));
    expect(result).toEqual({ ok: true, value: { projectId: projectA, borrowed: true }, replayed: false });
    expect(log).toEqual({ borrowed: true, phases: ["plan", "work", "project"] });

    // The fresh decision after re-admission still applies: revoked during the work, nothing is released.
    const revoking: typeof operation = { ...operation, async work(plan) {
      await storage.borrow(async () => { world.grants.revokeAll(alice.id); });
      return { projectId: plan.projectId, borrowed: true };
    } };
    expect(await store.admission.run(() => runner.run(revoking, alice.context, { registrationId: "reg-1" })))
      .toEqual({ ok: false, error: { category: "not_found", status: 404, reason: "resource_not_found", retry: "none", effect: null } });
  });

  it("takes a fresh admission for a declared commit inside the idle effect, and refuses it after revocation", async () => {
    const root = mkdtempSync(join(tmpdir(), "operations-runner-")); roots.push(root);
    const store = new SqliteStateStore(join(root, "state.sqlite3"), undefined, { admissionTimeoutMs: 500 });
    cleanups.push(() => store.close());
    const world = createWorld();
    const projectA = P("project-a");
    world.resolver.addProject(projectA).put({ kind: "registration", id: "reg-1" }, projectA);
    const alice = world.human("alice");
    world.grants.grant({ accountId: alice.id, role: "operator", scope: { kind: "project", projectId: projectA } });
    const idempotency = new MemoryIdempotency();
    const runner = new OperationRunner({ ...world.runtime({ idempotency }), admission: store.admission });
    const log = { effects: 0, states: [] as string[][] };
    const preflight: { revoke: boolean } = { revoke: false };
    const operation: MutationOperation<{ registrationId: string }, { projectId: ProjectId | null }, { projectId: ProjectId | null }> = {
      id: "fixture.real_gate_commit",
      kind: "mutation",
      requirement: { require: onProject("runtime:control", "registration") },
      parse: raw => ({ registrationId: String((raw as { registrationId: string }).registrationId) }),
      resources: input => ({ registration: { kind: "registration", id: input.registrationId } }),
      effect: { mode: "idle", commitPoint: "declared", async run(_input: { registrationId: string }, scope: IdleCommitScope) {
        await new Promise(resolve => setTimeout(resolve, 5));
        if (preflight.revoke) world.grants.revokeAll(alice.id);
        log.states.push(idempotency.states());
        await scope.commit();
        log.states.push(idempotency.states());
        log.effects++;
        return { projectId: scope.resources.registration.projectId };
      } },
      retain: true,
      publicKeys: ["projectId"],
      project: result => result,
    };
    expect(await runner.run(operation, alice.context, { registrationId: "reg-1" }, { idempotencyKey: "k-1" })).toEqual({ ok: true, value: { projectId: projectA }, replayed: false });
    expect(log).toEqual({ effects: 1, states: [["reserved"], ["started"]] });
    preflight.revoke = true;
    expect(await runner.run(operation, alice.context, { registrationId: "reg-1" }, { idempotencyKey: "k-2" })).toEqual({ ok: false, error: {
      category: "not_found", status: 404, reason: "resource_not_found", retry: "none", effect: "not_started" } });
    expect(log.effects).toBe(1);
    expect(idempotency.states()).toEqual(["completed"]);
  });

  it("never lets a retry admitted right after the completion read completed when that write lands and throws (decision Z)", async () => {
    const root = mkdtempSync(join(tmpdir(), "operations-runner-")); roots.push(root);
    const store = new SqliteStateStore(join(root, "state.sqlite3"), undefined, { admissionTimeoutMs: 500 });
    cleanups.push(() => store.close());
    const world = createWorld();
    const projectA = P("project-a");
    world.resolver.addProject(projectA).put({ kind: "registration", id: "reg-1" }, projectA);
    const alice = world.human("alice");
    world.grants.grant({ accountId: alice.id, role: "operator", scope: { kind: "project", projectId: projectA } });
    const idempotency = new MemoryIdempotency();
    idempotency.failAfterWrite.add("completed");
    const runner = new OperationRunner({ ...world.runtime({ idempotency }), admission: store.admission });
    const log = { effects: 0, read: [] as string[] };
    type Input = { registrationId: string };
    const operation: MutationOperation<Input, { projectId: ProjectId | null }, { projectId: ProjectId | null }> = {
      id: "fixture.real_gate_final_write",
      kind: "mutation",
      requirement: { require: onProject("runtime:control", "registration") },
      parse: raw => ({ registrationId: String((raw as Input).registrationId) }),
      resources: input => ({ registration: { kind: "registration", id: input.registrationId } }),
      effect: { mode: "admitted", run: (_input: Input, scope: PhaseScope) => { log.effects++; return { projectId: scope.resources.registration.projectId }; } },
      retain: true,
      publicKeys: ["projectId"],
      project: result => result,
    };
    const run = () => runner.run(operation, alice.context, { registrationId: "reg-1" }, { idempotencyKey: "k-1" });
    const get = idempotency.get.bind(idempotency), put = idempotency.put.bind(idempotency);
    idempotency.get = key => { const record = get(key); log.read.push(record?.state ?? "none"); return record; };
    const pending: { started: boolean; retry?: Promise<RunResult<{ projectId: ProjectId | null }>> } = { started: false };
    idempotency.put = (key, record) => {
      if (record.state === "completed" && !pending.started) {
        pending.started = true;
        // The identical retry is admitted, outside the original's admitted operation, as soon as the completion callback returns.
        queueMicrotask(() => { pending.retry = store.admission.outside(() => run()); });
      }
      put(key, record);
    };
    expect(await run()).toEqual({ ok: false, error: {
      category: "unavailable", status: 503, reason: "finalization_unconfirmed", retry: "inspect_first", effect: "cleanup_unconfirmed" } });
    expect(pending.retry).toBeDefined();
    expect(await pending.retry!).toEqual({ ok: false, error: {
      category: "outcome_unknown", status: 409, reason: "previous_attempt_outcome_unknown", retry: "inspect_first", effect: "unknown" } });
    expect(log.read).toEqual(["none", "unknown"]);
    expect(log.effects).toBe(1);
    expect(idempotency.states()).toEqual(["unknown"]);
  });

  it("runs read-release checks, fresh read and commit in strict admission without an asynchronous gap", async () => {
    const root = mkdtempSync(join(tmpdir(), "operations-read-release-")); roots.push(root);
    const store = new SqliteStateStore(join(root, "state.sqlite3"), undefined, { admission: "strict" });
    cleanups.push(() => store.close());
    // Negative control: the same read used below is forbidden outside admission.
    expect(() => store.listProjects()).toThrow();
    const world = createWorld();
    const alice = world.human("alice");
    const projectA = P("project-a");
    world.resolver.addProject(projectA);
    world.grants.grant({ accountId: alice.id, role: "reader", scope: { kind: "project", projectId: projectA } });
    const phases: string[] = [];
    const admitted = (name: string) => { store.listProjects(); phases.push(name); };
    const current = world.verifier.current.bind(world.verifier);
    world.verifier.current = identity => { admitted("authority"); return current(identity); };
    const list = world.resolver.listProjects.bind(world.resolver);
    world.resolver.listProjects = () => { admitted("read"); return list(); };
    let microtaskRan = false;
    const admission = store.admission;
    const runner = new OperationRunner({ ...world.runtime(),
      admission: { ...admission, run: (callback, options) => admission.run(() => {
        queueMicrotask(() => { microtaskRan = true; });
        const result = callback();
        // The entire admitted callback, including commit, returns ordinary data.
        expect(result).not.toBeInstanceOf(Promise);
        return result;
      }, options) },
      grants: () => { admitted("grants"); return world.grants; },
      now: () => { admitted("clock"); return world.clock.now; },
    });
    let committed = 0;
    expect(await runner.readRelease(sessionDescribe, alice.context, {}, {
      eligible: () => { admitted("eligible"); return true; },
      connected: () => { admitted("connected"); return true; }, deadline: world.clock.now + 100,
      commit: value => {
        admitted("commit");
        expect(microtaskRan).toBe(false);
        expect(value.projects.map(p => p.projectId)).toEqual([projectA]);
        committed++;
      },
    })).toEqual({ status: "committed" });
    expect(committed).toBe(1);
    expect(microtaskRan).toBe(true);
    // The clock is read twice: on entering the phase and again immediately before the commit.
    expect(phases).toEqual(["authority", "clock", "eligible", "connected", "grants", "read", "clock", "commit"]);
    expect(() => store.listProjects()).toThrow();
  });

  it("gives the same contention refusal as run while a provider holds real admission", async () => {
    const root = mkdtempSync(join(tmpdir(), "operations-read-release-")); roots.push(root);
    const store = new SqliteStateStore(join(root, "state.sqlite3"), undefined, { admission: "strict", admissionTimeoutMs: 20 });
    cleanups.push(() => store.close());
    const world = createWorld();
    const alice = world.human("alice");
    const runner = new OperationRunner({ ...world.runtime(), admission: store.admission });
    const entered = gate(), release = gate();
    const borrowing = store.authenticationProviderStorage().borrow(async () => { entered.open(); await release.opened; });
    cleanups.push(async () => { release.open(); await borrowing; });
    await entered.opened;
    const normal = await runner.run(sessionDescribe, alice.context, {});
    expect(normal).toEqual({ ok: false, error: { category: "busy", status: 503, reason: "admission_refused", retry: "retry", effect: null } });
    let commits = 0;
    const result = await runner.readRelease(sessionDescribe, alice.context, {}, {
      eligible: () => true, connected: () => true, deadline: world.clock.now + 100, commit: () => { commits++; },
    });
    if (normal.ok) throw new Error("expected admission refusal");
    expect(result).toEqual({ status: "refused", error: normal.error });
    expect(commits).toBe(0);
  });

});

describe("buffered mutation release from inside admission on the real gate (amendment C7)", () => {
  type Value = { value: number };
  /** Strict admission: SQL outside an admitted operation is refused, so `sql()` shows whether the caller is still admitted. */
  function buffered(admissionTimeoutMs: number) {
    const root = mkdtempSync(join(tmpdir(), "operations-c7-")); roots.push(root);
    const store = new SqliteStateStore(join(root, "state.sqlite3"), undefined, { admission: "strict", admissionTimeoutMs });
    cleanups.push(() => store.close());
    const { world, alice, idempotency } = setup();
    const runner = new OperationRunner({ ...world.runtime({ idempotency }), admission: store.admission });
    const writes: { kind: "commit" | "refuse"; value: unknown }[] = [];
    const delivery = (extra: Partial<MutationReleaseOptions<Value>>): MutationReleaseOptions<Value> => ({
      eligible: () => true, connected: () => true, deadline: world.clock.now + 60_000,
      commit(value: Value) { writes.push({ kind: "commit", value }); },
      refuse(error) { writes.push({ kind: "refuse", value: error }); },
      ...extra,
    });
    const sql = (): string => { try { store.listProjects(); return "admitted"; } catch (error) { return (error as { code?: string }).code ?? "other"; } };
    return { store, storage: store.authenticationProviderStorage(), world, alice, idempotency, runner, writes, delivery, sql };
  }
  const cancelledCommitted = answer("unavailable", 503, "request_cancelled", "none", "committed");

  it.each(["aborted", "control"] as const)("re-admission behind a provider after stage: %s", async mode => {
    // The gate's timeout is far beyond the test's: a refusal that waited for it could not settle while the provider holds.
    const f = buffered(60_000);
    const { operation, counts } = admittedWrite(f.world);
    const controller = new AbortController();
    const entered = gate(), release = gate();
    let provider: Promise<void> = Promise.resolve();
    cleanups.push(async () => { release.open(); await provider.catch(() => undefined); });
    const stage = vi.fn(async () => {
      // While the caller is suspended, a provider takes the connection and keeps it.
      provider = f.storage.borrow(async () => { entered.open(); await release.opened; });
      await entered.opened;
    });
    const call = f.store.admission.run(async () => {
      const result = await f.runner.mutationRelease(operation, f.alice.context, { n: 1 }, f.delivery({ idempotencyKey: "k-1", stage, signal: controller.signal }));
      return { result, after: f.sql() };
    });
    // Barrier: the stage settled and the caller's re-admission is queued behind the provider.
    await vi.waitFor(() => expect(f.store.admissionSnapshot()).toMatchObject({ providerActive: true, queuedCore: 1, coreActive: 0 }));
    if (mode === "aborted") {
      controller.abort();
      // Settles while the provider still holds the connection: refused at the abort, its ticket withdrawn.
      expect(await call).toEqual({ result: { status: "refused", error: cancelledCommitted }, after: "unadmitted" });
      expect(f.store.admissionSnapshot()).toMatchObject({ providerActive: true, queuedCore: 0, coreActive: 0 });
      expect(f.writes).toEqual([]);
      release.open(); await provider;
    } else {
      release.open(); await provider;
      expect(await call).toEqual({ result: { status: "committed" }, after: "admitted" });
      expect(f.writes).toEqual([{ kind: "commit", value: { value: 1 } }]);
    }
    expect(stage).toHaveBeenCalledTimes(1);
    expect(counts.runs).toBe(1);
    // The completion ran before staging: the known outcome is retained either way.
    expect(f.idempotency.states()).toEqual(["completed"]);
    expect(f.store.admissionSnapshot()).toMatchObject({ coreActive: 0, queuedCore: 0, queuedProviders: 0, providerActive: false });
    // The retained record answers a later call with the same key: one replay, no second effect.
    f.writes.length = 0;
    expect(await f.runner.mutationRelease(operation, f.alice.context, { n: 1 }, f.delivery({ idempotencyKey: "k-1" }))).toEqual({ status: "committed" });
    expect(f.writes).toEqual([{ kind: "commit", value: { value: 1 } }]);
    expect(counts.runs).toBe(1);
  });

  it("an abort inside stage, with no contention, refuses re-admission instead of taking the immediate path", async () => {
    const f = buffered(60_000);
    const { operation, counts } = admittedWrite(f.world);
    const controller = new AbortController();
    const stage = vi.fn(async () => { controller.abort(); });
    const observed = await f.store.admission.run(async () => {
      const result = await f.runner.mutationRelease(operation, f.alice.context, { n: 1 }, f.delivery({ idempotencyKey: "k-1", stage, signal: controller.signal }));
      // A provider is admitted while this operation still runs, so it holds no admission (an admitted caller would time it out).
      const provider = await f.store.admission.outside(() => f.storage.borrow(async () => "provider", { admissionTimeoutMs: 200 }));
      return { result, after: f.sql(), provider };
    });
    expect(observed).toEqual({ result: { status: "refused", error: cancelledCommitted }, after: "unadmitted", provider: "provider" });
    expect(stage).toHaveBeenCalledTimes(1);
    expect(f.writes).toEqual([]);
    expect(counts.runs).toBe(1);
    expect(f.idempotency.states()).toEqual(["completed"]);
  });

  it("a signal aborted after the decision to stage: stage never runs and the caller keeps its admission", async () => {
    const f = buffered(60_000);
    const controller = new AbortController();
    // The step 5 projection runs after that phase's release check passed; the abort lands between it and staging.
    const { operation, counts } = admittedWrite(f.world, { project: result => { controller.abort(); return { value: result.n }; } });
    const stage = vi.fn(async () => undefined);
    const observed = await f.store.admission.run(async () => {
      const result = await f.runner.mutationRelease(operation, f.alice.context, { n: 1 }, f.delivery({ idempotencyKey: "k-1", stage, signal: controller.signal }));
      return { result, after: f.sql(), active: f.store.admissionSnapshot().coreActive };
    });
    expect(observed).toEqual({ result: { status: "refused", error: cancelledCommitted }, after: "admitted", active: 1 });
    expect(stage).not.toHaveBeenCalled();
    expect(f.writes).toEqual([]);
    expect(counts).toMatchObject({ runs: 1, projections: 1 });
    expect(f.idempotency.states()).toEqual(["completed"]);
  });
});
