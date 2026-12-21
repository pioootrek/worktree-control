import { describe, expect, it, vi } from "vitest";
import type { PublicOperationError } from "@/shared/contracts/operations";
import { OperationError } from "./errors";
import type { AdmittedCommitScope, Lease, MutationOperation, ProviderCommitScope } from "./operation";
import { admissionRefusal } from "./operations-fixture";
import { onProject } from "./requirements";
import type { MutationReleaseOptions } from "./runner";
import {
  answer, deferred, projectB, recordingDelivery, REGISTRATION, setup, tick, unhandledDuring, type WriteInput, type WriteResult,
} from "./runner-fixture";

/**
 * D3-3a: `mutationRelease` with `acquire` before an admitted effect with a
 * declared commit point, for the four project mutations only. The fixture
 * operation keeps per-attempt preparation in a WeakMap keyed by the parsed
 * input, as the consumer definitions do, and deletes it when its lease is
 * released. `log.events` is one ordered trace of the store transitions
 * (`put <state>`, `give back`), the wait, the effect, finalization, the lease
 * release and the one write, so every ordering claim is read off a single
 * sequence. "Admission n" is the fixture admission's count of fresh
 * admissions at the moment of a write.
 */

type Value = { value: number };
type ProjectWrite = MutationOperation<WriteInput, WriteResult, Value>;
const keyed = (idempotencyKey = "k-1") => ({ idempotencyKey });
type World = ReturnType<typeof setup>["world"];
const runs = (world: World) => world.admission.events.filter(event => event.kind === "run").length;
const refuseWrite = (error: PublicOperationError, admission: number) => ({ kind: "refuse", value: error, admitted: true, admission });
const commitWrite = (value: Value, admission: number) => ({ kind: "commit", value, admitted: true, admission });
const notStarted = (category: string, status: number, reason: string, retry = "none") => answer(category, status, reason, retry, "not_started");
const CANCELLED = notStarted("unavailable", 503, "request_cancelled", "retry");

interface Hooks {
  /** Awaited inside `acquire` after it started and before it returns. */
  wait?: Promise<unknown>;
  /** Runs inside `acquire` when it starts, before `wait`. */
  started?: () => void;
  /** Thrown by `acquire` after `wait`. */
  reject?: unknown;
  /** Resolved by `acquire` instead of the fixture's lease (the lease is still prepared and counted). */
  resolve?: (lease: Lease) => unknown;
  /** Runs inside the lease release, after it was counted. */
  release?: () => void;
  /** Runs in the effect before `commit()`. */
  before?: () => void;
  /** The effect deletes the registration and reports it removed (`registration.detach`). */
  removes?: boolean;
}

/** A project mutation with `acquire` and an admitted effect that declares its commit point. */
function projectWrite(state: ReturnType<typeof setup>, hooks: Hooks = {}, id = "registration.attach") {
  const { world, idempotency } = state;
  const log = {
    acquires: 0, acquiredInside: 0, inputs: [] as object[], signals: [] as (AbortSignal | undefined)[], effects: 0,
    effectInputs: [] as object[], effectSaw: [] as (string | undefined)[], releases: 0, releasedInside: [] as boolean[],
    resolvesAt: { finalize: -1, release: -1 }, events: [] as string[],
  };
  const prepared = new WeakMap<object, string>();
  const put = idempotency.put.bind(idempotency), giveBack = idempotency.release.bind(idempotency);
  idempotency.put = (storeKey, record) => { log.events.push(`put ${record.state}`); put(storeKey, record); };
  idempotency.release = (storeKey, attempt) => { log.events.push("give back"); giveBack(storeKey, attempt); };
  const operation: ProjectWrite = {
    id, kind: "mutation",
    requirement: { require: onProject("runtime:control", "registration") },
    parse: raw => {
      const n = (raw as { n?: unknown } | null)?.n;
      if (typeof n !== "number") throw new Error("n must be a number");
      return { n };
    },
    resources: () => ({ registration: { ...REGISTRATION } }),
    ...(hooks.removes ? { transitions: ["registration"] } : {}),
    async acquire(value: WriteInput, signal: AbortSignal | undefined): Promise<Lease> {
      log.acquires++;
      if (world.admission.admitted) log.acquiredInside++;
      log.inputs.push(value);
      log.signals.push(signal);
      log.events.push("acquire");
      hooks.started?.();
      await hooks.wait;
      if (hooks.reject !== undefined) throw hooks.reject;
      prepared.set(value, `prepared ${value.n}`);
      const lease: Lease = { release: () => {
        log.releases++;
        log.releasedInside.push(world.admission.admitted);
        log.resolvesAt.release = world.resolver.resolveCalls;
        log.events.push("release");
        prepared.delete(value);
        hooks.release?.();
      } };
      return (hooks.resolve ? hooks.resolve(lease) : lease) as Lease;
    },
    effect: { mode: "admitted", commitPoint: "declared", run: (value: WriteInput, scope: AdmittedCommitScope) => {
      log.effects++;
      log.effectInputs.push(value);
      log.effectSaw.push(prepared.get(value));
      log.events.push("effect");
      hooks.before?.();
      scope.commit();
      if (hooks.removes) {
        world.resolver.delete(REGISTRATION);
        scope.transition("registration", { kind: "removed" });
      }
      return { n: value.n, projectId: scope.resources.registration.projectId };
    } },
    finalize: () => { log.resolvesAt.finalize = world.resolver.resolveCalls; log.events.push(`finalize ${log.releases === 0 ? "held" : "released"}`); },
    retain: true, publicKeys: ["value"],
    project: result => ({ value: result.n }),
  };
  return { operation, log, prepared };
}

/** Recording release options whose writes also enter `log.events`. */
function delivery(world: World, log: { events: string[] }, extra: Partial<MutationReleaseOptions<Value>> = {}) {
  const recorded = recordingDelivery<Value>(world, extra);
  const { commit, refuse } = recorded.options;
  recorded.options.commit = value => { log.events.push("commit"); commit.call(recorded.options, value); };
  recorded.options.refuse = error => { log.events.push(`refuse ${error.reason}`); refuse.call(recorded.options, error); };
  return recorded;
}

describe("mutationRelease with acquire: a held lease", () => {
  it("acquires once outside admission after the reservation, holds the lease through effect and finalization, releases it before the record", async () => {
    const state = setup();
    const { world, alice, runner, idempotency } = state;
    const seen: { calls: string[]; admitted: boolean } = { calls: [], admitted: true };
    const { operation, log, prepared } = projectWrite(state, { started: () => { seen.calls = [...idempotency.calls]; seen.admitted = world.admission.admitted; } });
    const controller = new AbortController();
    const { options, writes } = delivery(world, log, { ...keyed(), signal: controller.signal });
    expect(await runner.mutationRelease(operation, alice.context, { n: 1 }, options)).toEqual({ status: "committed" });
    expect(log.events).toEqual(["put reserved", "acquire", "effect", "put started", "finalize held", "release", "put completed", "commit"]);
    // Phase 1, phase 3, the completion of step 4, step 5; the wait itself took no admission.
    expect(writes).toEqual([commitWrite({ value: 1 }, 4)]);
    expect(runs(world)).toBe(4);
    expect(seen).toEqual({ calls: ["get", "reserved"], admitted: false });
    expect(log).toMatchObject({ acquires: 1, acquiredInside: 0, effects: 1, releases: 1, releasedInside: [true], effectSaw: ["prepared 1"] });
    expect(log.signals).toEqual([controller.signal]);
    // The effect received the very input `acquire` prepared for; its preparation was dropped with the lease.
    expect(log.effectInputs[0]).toBe(log.inputs[0]);
    expect(prepared.has(log.inputs[0])).toBe(false);
    expect(idempotency.states()).toEqual(["completed"]);
  });

  it("keys each attempt by its own freshly parsed input", async () => {
    const state = setup();
    const { world, alice, runner } = state;
    const { operation, log } = projectWrite(state);
    for (const idempotencyKey of ["k-1", "k-2"]) {
      const { options } = delivery(world, log, keyed(idempotencyKey));
      expect(await runner.mutationRelease(operation, alice.context, { n: 1 }, options)).toEqual({ status: "committed" });
    }
    expect(log.acquires).toBe(2);
    expect(log.inputs[0]).not.toBe(log.inputs[1]);
    expect(log.effectInputs).toEqual([log.inputs[0], log.inputs[1]]);
    expect(log.effectInputs[1]).toBe(log.inputs[1]);
    expect(log.effectSaw).toEqual(["prepared 1", "prepared 1"]);
  });

  it("holds no database admission while the wait is pending", async () => {
    const state = setup();
    const { world, alice, runner } = state;
    const gate = deferred();
    const { operation, log } = projectWrite(state, { wait: gate.promise });
    const { options, writes } = delivery(world, log, keyed());
    const pending = runner.mutationRelease(operation, alice.context, { n: 1 }, options);
    for (let index = 0; index < 5; index++) await tick();
    expect(log.acquires).toBe(1);
    expect(world.admission.admitted).toBe(false);
    expect(runs(world)).toBe(1);
    // Another caller is admitted while this one waits.
    expect(await world.admission.run(() => world.admission.admitted)).toBe(true);
    gate.resolve();
    expect(await pending).toEqual({ status: "committed" });
    expect(writes).toEqual([commitWrite({ value: 1 }, 5)]);
    expect(log.effects).toBe(1);
  });

  it("registration.detach: confirms its removal while the lease is held, then replays without acquiring", async () => {
    const state = setup();
    const { world, alice, runner, idempotency } = state;
    const { operation, log } = projectWrite(state, { removes: true }, "registration.detach");
    const first = delivery(world, log, keyed());
    expect(await runner.mutationRelease(operation, alice.context, { n: 1 }, first.options)).toEqual({ status: "committed" });
    expect(first.writes).toEqual([commitWrite({ value: 1 }, 4)]);
    expect(world.resolver.resolve(REGISTRATION)).toBeNull();
    // The resolver was consulted between finalization and the lease release: the confirmation of the transition.
    expect(log.resolvesAt.release).toBeGreaterThan(log.resolvesAt.finalize);
    expect(idempotency.states()).toEqual(["completed"]);
    world.admission.events = [];
    log.events.length = 0;
    const again = delivery(world, log, keyed());
    expect(await runner.mutationRelease(operation, alice.context, { n: 1 }, again.options)).toEqual({ status: "committed" });
    expect(again.writes).toEqual([commitWrite({ value: 1 }, 1)]);
    expect(log.events).toEqual(["commit"]);
    expect(log).toMatchObject({ acquires: 1, effects: 1, releases: 1 });
  });
});

describe("mutationRelease with acquire: replay", () => {
  it.each([false, true])("a replay of a completed record never acquires (buffered: %s)", async buffered => {
    const state = setup();
    const { world, alice, runner } = state;
    const { operation, log } = projectWrite(state);
    expect(await runner.mutationRelease(operation, alice.context, { n: 1 }, delivery(world, log, keyed()).options)).toEqual({ status: "committed" });
    world.admission.events = [];
    log.events.length = 0;
    const stage = vi.fn(async () => undefined);
    const { options, writes } = delivery(world, log, { ...keyed(), ...(buffered ? { stage } : {}) });
    expect(await runner.mutationRelease(operation, alice.context, { n: 1 }, options)).toEqual({ status: "committed" });
    expect(writes).toEqual([commitWrite({ value: 1 }, buffered ? 2 : 1)]);
    expect(stage).toHaveBeenCalledTimes(buffered ? 1 : 0);
    expect(log.events).toEqual(["commit"]);
    expect(log).toMatchObject({ acquires: 1, effects: 1, releases: 1 });
  });

  it("a concurrent call with the same key meets the reservation in phase 1 and never acquires", async () => {
    const state = setup();
    const { world, alice, runner } = state;
    const gate = deferred();
    const { operation, log } = projectWrite(state, { wait: gate.promise });
    const first = runner.mutationRelease(operation, alice.context, { n: 1 }, delivery(world, log, keyed()).options);
    for (let index = 0; index < 5; index++) await tick();
    const { options, writes } = delivery(world, log, keyed());
    expect(await runner.mutationRelease(operation, alice.context, { n: 1 }, options)).toEqual({ status: "committed" });
    expect(writes).toEqual([refuseWrite(notStarted("conflict", 409, "request_in_progress"), 2)]);
    expect(log.acquires).toBe(1);
    gate.resolve();
    expect(await first).toEqual({ status: "committed" });
    expect(log).toMatchObject({ acquires: 1, effects: 1, releases: 1 });
  });
});

describe("mutationRelease with acquire: a failed wait", () => {
  it.each<[string, Hooks, PublicOperationError]>([
    ["an untyped rejection", { reject: new Error("git discovery failed /secret") }, notStarted("internal", 500, "unexpected_failure")],
    ["a typed rejection", { reject: new OperationError("conflict", "port_unavailable") }, notStarted("conflict", 409, "port_unavailable")],
    ["a value that is not a lease", { resolve: () => ({ release: "later" }) }, notStarted("internal", 500, "invalid_lease")],
    ["a lease whose release cannot be read", {
      resolve: () => Object.defineProperty({}, "release", { get() { throw new Error("getter /secret"); } }),
    }, notStarted("internal", 500, "invalid_lease")],
  ])("%s is latched and refused in phase 3 after its fresh decision; the reservation goes back first; the effect never runs", async (_name, hooks, expected) => {
    const state = setup();
    const { world, alice, runner, idempotency } = state;
    const { operation, log } = projectWrite(state, hooks);
    const { options, writes } = delivery(world, log, keyed());
    expect(await runner.mutationRelease(operation, alice.context, { n: 1 }, options)).toEqual({ status: "committed" });
    expect(log.events).toEqual(["put reserved", "acquire", "give back", `refuse ${expected.reason}`]);
    expect(writes).toEqual([refuseWrite(expected, 2)]);
    expect(JSON.stringify(writes)).not.toContain("secret");
    expect(runs(world)).toBe(2);
    expect(log).toMatchObject({ acquires: 1, effects: 0 });
    expect(idempotency.entries.size).toBe(0);
  });

  it.each<[string, (state: ReturnType<typeof setup>) => void, PublicOperationError]>([
    ["lost grants", ({ world, alice }) => world.grants.revokeAll(alice.id), notStarted("not_found", 404, "resource_not_found")],
    ["a revoked credential", ({ world, alice }) => world.verifier.revoke("provider_session", alice.credentialId),
      notStarted("unauthenticated", 401, "credential_no_longer_valid", "reauthenticate")],
    ["a moved registration", ({ world, alice }) => {
      world.grants.grant({ accountId: alice.id, role: "operator", scope: { kind: "project", projectId: projectB } });
      world.resolver.move(REGISTRATION, projectB);
    }, notStarted("conflict", 409, "resource_changed")],
  ])("with %s during a failed wait, the fresh answer is written instead of the latched failure", async (_name, change, expected) => {
    const state = setup();
    const { world, alice, runner, idempotency } = state;
    const { operation, log } = projectWrite(state, { started: () => change(state), reject: new OperationError("conflict", "port_unavailable") });
    const { options, writes } = delivery(world, log, keyed());
    expect(await runner.mutationRelease(operation, alice.context, { n: 1 }, options)).toEqual({ status: "committed" });
    expect(writes).toEqual([refuseWrite(expected, 2)]);
    expect(log.events).toEqual(["put reserved", "acquire", "give back", `refuse ${expected.reason}`]);
    expect(log.effects).toBe(0);
    expect(idempotency.entries.size).toBe(0);
  });

  it("an immediate keyed retry after a refused wait runs fresh and acquires again", async () => {
    const state = setup();
    const { world, alice, runner, idempotency } = state;
    const hooks: Hooks = { reject: new OperationError("conflict", "port_unavailable") };
    const { operation, log } = projectWrite(state, hooks);
    expect(await runner.mutationRelease(operation, alice.context, { n: 1 }, delivery(world, log, keyed()).options)).toEqual({ status: "committed" });
    hooks.reject = undefined;
    world.admission.events = [];
    const { options, writes } = delivery(world, log, keyed());
    expect(await runner.mutationRelease(operation, alice.context, { n: 1 }, options)).toEqual({ status: "committed" });
    expect(writes).toEqual([commitWrite({ value: 1 }, 4)]);
    expect(log).toMatchObject({ acquires: 2, effects: 1, releases: 1 });
    expect(idempotency.states()).toEqual(["completed"]);
  });

  it("an unconfirmed give-back leaves the refusal standing and is not repeated; the retry meets the record and never acquires", async () => {
    const state = setup();
    const { world, alice, runner, idempotency } = state;
    const { operation, log } = projectWrite(state, { reject: new OperationError("conflict", "port_unavailable") });
    idempotency.failOn.add("release");
    const { options, writes } = delivery(world, log, keyed());
    expect(await runner.mutationRelease(operation, alice.context, { n: 1 }, options)).toEqual({ status: "committed" });
    expect(writes).toEqual([refuseWrite(notStarted("conflict", 409, "port_unavailable"), 2)]);
    expect(idempotency.calls).toEqual(["get", "reserved", "release"]);
    expect(idempotency.states()).toEqual(["reserved"]);
    const retry = delivery(world, log, keyed());
    expect(await runner.mutationRelease(operation, alice.context, { n: 1 }, retry.options)).toEqual({ status: "committed" });
    expect(retry.writes).toHaveLength(1);
    expect(retry.writes[0]).toMatchObject({ kind: "refuse", value: { reason: "request_in_progress" } });
    expect(log.acquires).toBe(1);
  });
});

describe("mutationRelease with acquire: fresh checks after a successful wait", () => {
  it.each<[string, (state: ReturnType<typeof setup>) => void, PublicOperationError]>([
    ["lost grants", ({ world, alice }) => world.grants.revokeAll(alice.id), notStarted("not_found", 404, "resource_not_found")],
    ["a moved registration", ({ world, alice }) => {
      world.grants.grant({ accountId: alice.id, role: "operator", scope: { kind: "project", projectId: projectB } });
      world.resolver.move(REGISTRATION, projectB);
    }, notStarted("conflict", 409, "resource_changed")],
  ])("%s during the wait: lease released, reservation back, then the refusal, all inside phase 3", async (_name, change, expected) => {
    const state = setup();
    const { world, alice, runner, idempotency } = state;
    const { operation, log, prepared } = projectWrite(state, { started: () => change(state) });
    const { options, writes } = delivery(world, log, keyed());
    expect(await runner.mutationRelease(operation, alice.context, { n: 1 }, options)).toEqual({ status: "committed" });
    expect(log.events).toEqual(["put reserved", "acquire", "release", "give back", `refuse ${expected.reason}`]);
    expect(writes).toEqual([refuseWrite(expected, 2)]);
    expect(log).toMatchObject({ effects: 0, releases: 1, releasedInside: [true] });
    expect(prepared.has(log.inputs[0])).toBe(false);
    expect(idempotency.entries.size).toBe(0);
  });

  it("a typed refusal of the effect before its commit point releases the lease, then the reservation, then refuses", async () => {
    const state = setup();
    const { world, alice, runner, idempotency } = state;
    const { operation, log } = projectWrite(state, { before: () => { throw new OperationError("conflict", "port_in_use"); } });
    const { options, writes } = delivery(world, log, keyed());
    expect(await runner.mutationRelease(operation, alice.context, { n: 1 }, options)).toEqual({ status: "committed" });
    expect(log.events).toEqual(["put reserved", "acquire", "effect", "release", "give back", "refuse port_in_use"]);
    expect(writes).toEqual([refuseWrite(notStarted("conflict", 409, "port_in_use"), 2)]);
    expect(log.releases).toBe(1);
    expect(idempotency.entries.size).toBe(0);
  });

  it.each<[string, (state: ReturnType<typeof setup>, policy: { eligible: boolean; connected: boolean }) => void, PublicOperationError]>([
    ["the deadline passed", ({ world }) => { world.clock.now += 1_000; }, notStarted("unavailable", 503, "release_timed_out", "retry")],
    ["the connection closed", (_state, policy) => { policy.connected = false; }, CANCELLED],
    ["the caller became ineligible", (_state, policy) => { policy.eligible = false; }, notStarted("unavailable", 503, "release_not_eligible")],
  ])("%s during the wait, with or without a failed acquire: the policy refusal is returned unwritten; lease and reservation released", async (_name, change, expected) => {
    for (const fails of [false, true]) {
      const state = setup();
      const { world, alice, runner, idempotency } = state;
      const policy = { eligible: true, connected: true };
      const { operation, log } = projectWrite(state, {
        started: () => change(state, policy), ...(fails ? { reject: new OperationError("conflict", "port_unavailable") } : {}),
      });
      const { options, writes } = delivery(world, log, {
        ...keyed(), deadline: world.clock.now + 100, eligible: () => policy.eligible, connected: () => policy.connected,
      });
      expect(await runner.mutationRelease(operation, alice.context, { n: 1 }, options), `fails: ${fails}`).toEqual({ status: "refused", error: expected });
      expect(writes).toEqual([]);
      expect(log.events).toEqual(["put reserved", "acquire", ...(fails ? [] : ["release"]), "give back"]);
      expect(log).toMatchObject({ effects: 0, releases: fails ? 0 : 1 });
      expect(idempotency.entries.size).toBe(0);
    }
  });

  it("a refused re-admission after the wait writes nothing, returns the refusal and releases the lease and the reservation once", async () => {
    for (const fails of [false, true]) {
      const state = setup();
      const { world, alice, runner, idempotency } = state;
      const { operation, log } = projectWrite(state, fails ? { reject: new OperationError("conflict", "port_unavailable") } : {});
      let fresh = 0;
      world.admission.onAdmit = event => { if (event.kind === "run" && ++fresh === 2) throw admissionRefusal("busy"); };
      const { options, writes } = delivery(world, log, keyed());
      const result = await runner.mutationRelease(operation, alice.context, { n: 1 }, options);
      expect(result, `fails: ${fails}`).toMatchObject({ status: "refused", error: { category: "busy", reason: "admission_refused", effect: "not_started" } });
      expect(JSON.stringify(result)).not.toContain("port_unavailable");
      expect(writes).toEqual([]);
      expect(log.events).toEqual(["put reserved", "acquire", ...(fails ? [] : ["release"]), "give back"]);
      expect(log).toMatchObject({ effects: 0, releases: fails ? 0 : 1, releasedInside: fails ? [] : [false] });
      expect(idempotency.entries.size).toBe(0);
    }
  });
});

describe("mutationRelease with acquire: cancellation", () => {
  it("an abort while acquire ignores the signal returns at once; the late lease is released exactly once", async () => {
    const state = setup();
    const { world, alice, runner, idempotency } = state;
    const gate = deferred();
    const { operation, log, prepared } = projectWrite(state, { wait: gate.promise });
    const controller = new AbortController();
    const { options, writes } = delivery(world, log, { ...keyed(), signal: controller.signal });
    const seen = await unhandledDuring(async () => {
      const pending = runner.mutationRelease(operation, alice.context, { n: 1 }, options);
      for (let index = 0; index < 5; index++) await tick();
      controller.abort();
      expect(await pending).toEqual({ status: "refused", error: CANCELLED });
      // Answered before the wait ended, with the reservation already given back.
      expect(idempotency.entries.size).toBe(0);
      expect(log.releases).toBe(0);
      gate.resolve();
    });
    expect(seen).toEqual([]);
    expect(log.events).toEqual(["put reserved", "acquire", "give back", "release"]);
    expect(log).toMatchObject({ acquires: 1, effects: 0, releases: 1, releasedInside: [false] });
    expect(prepared.has(log.inputs[0])).toBe(false);
    expect(writes).toEqual([]);
  });

  it("an abort answered by acquire's own rejection is request_cancelled, without an unhandled rejection", async () => {
    const state = setup();
    const { world, alice, runner, idempotency } = state;
    const controller = new AbortController();
    const aborted = new Promise((_resolve, reject) => controller.signal.addEventListener("abort", () => reject(new Error("aborted /secret")), { once: true }));
    const { operation, log } = projectWrite(state, { wait: aborted });
    const { options, writes } = delivery(world, log, { ...keyed(), signal: controller.signal });
    const seen = await unhandledDuring(async () => {
      const pending = runner.mutationRelease(operation, alice.context, { n: 1 }, options);
      for (let index = 0; index < 5; index++) await tick();
      controller.abort();
      expect(await pending).toEqual({ status: "refused", error: CANCELLED });
    });
    expect(seen).toEqual([]);
    expect(writes).toEqual([]);
    expect(log).toMatchObject({ acquires: 1, effects: 0, releases: 0 });
    expect(idempotency.entries.size).toBe(0);
  });

  it("a caller gone right after its reservation never starts the wait", async () => {
    const state = setup();
    const { world, alice, runner, idempotency } = state;
    const { operation, log } = projectWrite(state);
    const controller = new AbortController();
    const put = idempotency.put.bind(idempotency);
    idempotency.put = (storeKey, record) => { put(storeKey, record); if (record.state === "reserved") controller.abort(); };
    const { options, writes } = delivery(world, log, { ...keyed(), signal: controller.signal });
    expect(await runner.mutationRelease(operation, alice.context, { n: 1 }, options)).toEqual({ status: "refused", error: CANCELLED });
    expect(writes).toEqual([]);
    expect(log).toMatchObject({ acquires: 0, effects: 0 });
    expect(idempotency.entries.size).toBe(0);
  });
});

describe("mutationRelease with acquire: a lease release that fails", () => {
  it.each<[string, Hooks["resolve"]]>([
    ["throws", lease => ({ release: () => { lease.release(); throw new Error("unlock failed /secret"); } })],
    ["returns a promise", lease => ({ release: (async () => { lease.release(); await Promise.resolve(); throw new Error("async unlock failed /secret"); }) as unknown as () => void })],
  ])("after a committed effect, a release that %s is cleanup_unconfirmed and records unknown, called once", async (_name, resolve) => {
    const state = setup();
    const { world, alice, runner, idempotency } = state;
    const { operation, log } = projectWrite(state, { resolve });
    const { options, writes } = delivery(world, log, keyed());
    const seen = await unhandledDuring(async () => {
      expect(await runner.mutationRelease(operation, alice.context, { n: 1 }, options)).toEqual({ status: "committed" });
    });
    expect(seen).toEqual([]);
    expect(writes).toEqual([refuseWrite(answer("unavailable", 503, "finalization_unconfirmed", "inspect_first", "cleanup_unconfirmed"), 4)]);
    expect(JSON.stringify(writes)).not.toContain("secret");
    expect(log).toMatchObject({ effects: 1, releases: 1 });
    expect(idempotency.states()).toEqual(["unknown"]);
  });

  it("before the effect, a release that throws leaves the fresh refusal standing; it is never repeated", async () => {
    const state = setup();
    const { world, alice, runner, idempotency } = state;
    const { operation, log } = projectWrite(state, {
      started: () => world.grants.revokeAll(state.alice.id), release: () => { throw new Error("unlock failed /secret"); },
    });
    const { options, writes } = delivery(world, log, keyed());
    expect(await runner.mutationRelease(operation, alice.context, { n: 1 }, options)).toEqual({ status: "committed" });
    expect(writes).toEqual([refuseWrite(notStarted("not_found", 404, "resource_not_found"), 2)]);
    expect(log.events).toEqual(["put reserved", "acquire", "release", "give back", "refuse resource_not_found"]);
    expect(log.releases).toBe(1);
    expect(idempotency.entries.size).toBe(0);
  });
});

describe("mutationRelease with acquire: the buffered shape", () => {
  it("stages after the lease was released and commits in the final phase", async () => {
    const state = setup();
    const { world, alice, runner } = state;
    const { operation, log } = projectWrite(state);
    const stage = vi.fn(async () => { log.events.push(`stage ${world.admission.admitted ? "inside" : "outside"}`); });
    const { options, writes } = delivery(world, log, { ...keyed(), stage });
    expect(await runner.mutationRelease(operation, alice.context, { n: 1 }, options)).toEqual({ status: "committed" });
    expect(log.events).toEqual(["put reserved", "acquire", "effect", "put started", "finalize held", "release", "put completed", "stage outside", "commit"]);
    expect(writes).toEqual([commitWrite({ value: 1 }, 5)]);
  });

  it("a caller who loses access during staging gets the final phase's fresh refusal, written once", async () => {
    const state = setup();
    const { world, alice, runner, idempotency } = state;
    const { operation, log } = projectWrite(state);
    const stage = vi.fn(async () => { world.grants.revokeAll(alice.id); });
    const { options, writes } = delivery(world, log, { ...keyed(), stage });
    expect(await runner.mutationRelease(operation, alice.context, { n: 1 }, options)).toEqual({ status: "committed" });
    expect(writes).toEqual([refuseWrite(answer("not_found", 404, "resource_not_found", "none", "committed"), 5)]);
    expect(stage).toHaveBeenCalledTimes(1);
    expect(log).toMatchObject({ acquires: 1, effects: 1, releases: 1 });
    expect(idempotency.states()).toEqual(["completed"]);
  });

  it("a failed wait is refused in phase 3 and never staged", async () => {
    const state = setup();
    const { world, alice, runner } = state;
    const { operation, log } = projectWrite(state, { reject: new OperationError("conflict", "port_unavailable") });
    const stage = vi.fn(async () => undefined);
    const { options, writes } = delivery(world, log, { ...keyed(), stage });
    expect(await runner.mutationRelease(operation, alice.context, { n: 1 }, options)).toEqual({ status: "committed" });
    expect(writes).toEqual([refuseWrite(notStarted("conflict", 409, "port_unavailable"), 2)]);
    expect(stage).not.toHaveBeenCalled();
  });
});

describe("mutationRelease with acquire: unsupported combinations stay invalid", () => {
  const invalidOperation = notStarted("internal", 500, "invalid_operation");
  const idle = { mode: "idle", run: async (value: WriteInput) => ({ n: value.n, projectId: null }) };
  const idleDeclared = { mode: "idle", commitPoint: "declared", run: async (value: WriteInput) => ({ n: value.n, projectId: null }) };
  const entry = { mode: "admitted", run: (value: WriteInput) => ({ n: value.n, projectId: null }) };
  const provider = { mode: "provider", commitPoint: "declared", run: async (value: WriteInput, scope: ProviderCommitScope) => { scope.commit(); return { n: value.n, projectId: null }; } };

  it.each<[string, (operation: ProjectWrite) => unknown]>([
    ["acquire on another mutation", operation => ({ ...operation, id: "project.archive" })],
    ["acquire on a fixture mutation", operation => ({ ...operation, id: "fixture.admitted_write" })],
    ["acquire on the attachment upload", operation => ({ ...operation, id: "knowledge.create_attachment" })],
    ["acquire with an idle effect", operation => ({ ...operation, effect: idle })],
    ["acquire with an idle declared effect", operation => ({ ...operation, effect: idleDeclared })],
    ["acquire with an admitted effect without a declared commit point", operation => ({ ...operation, effect: entry })],
    ["acquire with a provider effect", operation => ({ ...operation, effect: provider })],
    ["an acquire that is not a function", operation => ({ ...operation, acquire: "later" })],
    ["an idle effect without acquire", operation => ({ ...operation, acquire: undefined, effect: idle })],
  ])("%s is internal/invalid_operation before any reservation, parse or wait", async (_name, change) => {
    const state = setup();
    const { world, alice, runner, idempotency } = state;
    const { operation: base, log } = projectWrite(state);
    const parse = vi.fn(base.parse);
    const operation = change({ ...base, parse }) as ProjectWrite;
    const { options, writes } = delivery(world, log, keyed());
    expect(await runner.mutationRelease(operation, alice.context, { n: 1 }, options)).toEqual({ status: "committed" });
    expect(writes).toEqual([refuseWrite(invalidOperation, 1)]);
    expect(idempotency.calls).toEqual([]);
    expect(parse).not.toHaveBeenCalled();
    expect(log).toMatchObject({ acquires: 0, effects: 0 });
  });

  it.each(["project.create", "registration.attach", "registration.move", "registration.detach"])("%s is accepted with acquire", async id => {
    const state = setup();
    const { world, alice, runner } = state;
    const { operation, log } = projectWrite(state, {}, id);
    const { options, writes } = delivery(world, log, keyed());
    expect(await runner.mutationRelease(operation, alice.context, { n: 1 }, options)).toEqual({ status: "committed" });
    expect(writes).toEqual([commitWrite({ value: 1 }, 4)]);
    expect(log).toMatchObject({ acquires: 1, effects: 1, releases: 1 });
  });

  it("run() keeps its own wait for any mutation with acquire", async () => {
    const state = setup();
    const { alice, runner } = state;
    const { operation, log } = projectWrite(state, {}, "fixture.admitted_write");
    expect(await runner.run(operation, alice.context, { n: 1 }, keyed())).toEqual({ ok: true, value: { value: 1 }, replayed: false });
    expect(log).toMatchObject({ acquires: 1, effects: 1, releases: 1 });
  });
});
