import { describe, expect, it, vi } from "vitest";
import type { PublicOperationError } from "@/shared/contracts/operations";
import { OperationError } from "./errors";
import type { AdmittedCommitScope, Lease, MutationOperation, ProviderCommitScope } from "./operation";
import { A, credentialSession, presented } from "./operations-fixture";
import { allOf, claimHolderIfClaimed, onProject, sameProject } from "./requirements";
import type { MutationReleaseOptions } from "./runner";
import {
  answer, deferred, projectA, recordingDelivery, REGISTRATION, setup, tick, unhandledDuring,
} from "./runner-fixture";

/**
 * D3-4 decision L4: `claim.acquire` joins the acquiring mutations of
 * `mutationRelease`. Its preparation (`acquire`) checks the requested worktree
 * against the registration's discovered worktrees outside admission, as the
 * project mutations prepare (`runner.project-acquire.test.ts`). The definition
 * here is test-local: the slot is the registration's `project_claim`, the
 * requirement is `claims:manage` on the registration, the conditional holder
 * predicate on the slot and `same_project` over both, with `liveSession`;
 * the effect declares its commit point and reports the slot changed to the
 * caller's session. `log.events` is one ordered trace of the store
 * transitions, the wait, the effect, the runner's confirmation of the
 * reported slot (the first slot resolution after the report, with whether the
 * preparation was still held), the lease release and the one write.
 */

interface ClaimInput { worktreePath: string }
interface ClaimResult { registrationId: string; worktreePath: string }
type ClaimAcquire = MutationOperation<ClaimInput, ClaimResult, ClaimResult>;
type State = ReturnType<typeof setup>;
type World = State["world"];

const SLOT = { kind: "project_claim" as const, id: REGISTRATION.id };
/** The registration's discovered worktrees, as the preparation sees them. */
const WORKTREES: readonly string[] = Object.freeze(["/work/main", "/work/feature"]);
const MAIN = { worktreePath: "/work/main" };
const RESULT: ClaimResult = { registrationId: REGISTRATION.id, worktreePath: "/work/main" };
const keyed = (idempotencyKey = "k-1") => ({ idempotencyKey });
const runs = (world: World) => world.admission.events.filter(event => event.kind === "run").length;
const refuseWrite = (error: PublicOperationError, admission: number) => ({ kind: "refuse", value: error, admitted: true, admission });
const commitWrite = (value: ClaimResult, admission: number) => ({ kind: "commit", value, admitted: true, admission });
const notStarted = (category: string, status: number, reason: string, retry = "none") => answer(category, status, reason, retry, "not_started");
const CANCELLED = notStarted("unavailable", 503, "request_cancelled", "retry");

interface Hooks {
  /**
   * Awaited inside `acquire` after it started and before the worktree check;
   * a function receives the signal the runner passed to `acquire`.
   */
  wait?: Promise<unknown> | ((signal: AbortSignal | undefined) => Promise<unknown>);
  /** Runs inside `acquire` when it starts, before `wait`. */
  started?: () => void;
  /**
   * How a worktree outside the discovered set fails: `throw` rejects the
   * preparation (the default); `verdict` resolves a lease with a false
   * verdict that the effect refuses before its commit point, as the
   * registry's claim handler does.
   */
  listing?: "throw" | "verdict";
}

function claimAcquire(state: State, hooks: Hooks = {}, id = "claim.acquire") {
  const { world, idempotency } = state;
  world.resolver.put(SLOT, projectA, { kind: "claim", holder: null });
  const log = {
    acquires: 0, effects: 0, releases: 0, releasedInside: [] as boolean[], inputs: [] as object[], events: [] as string[],
    signals: [] as (AbortSignal | undefined)[], reported: false,
  };
  /** The preparation per input: the listed worktree, or `false` for a false verdict. */
  const prepared = new WeakMap<object, string | false>();
  const put = idempotency.put.bind(idempotency), giveBack = idempotency.release.bind(idempotency);
  idempotency.put = (storeKey, record) => { log.events.push(`put ${record.state}`); put(storeKey, record); };
  idempotency.release = (storeKey, attempt) => { log.events.push("give back"); giveBack(storeKey, attempt); };
  // The first slot resolution after the effect reported its transition is the runner's confirmation.
  const resolve = world.resolver.resolve.bind(world.resolver);
  world.resolver.resolve = ref => {
    if (log.reported && ref.kind === SLOT.kind && ref.id === SLOT.id) {
      log.reported = false;
      const last = log.inputs.at(-1);
      log.events.push(`confirm ${last !== undefined && prepared.has(last) ? "prepared" : "dropped"}`);
    }
    return resolve(ref);
  };
  const operation: ClaimAcquire = {
    id, kind: "mutation",
    requirement: {
      require: allOf(onProject("claims:manage", "registration"), claimHolderIfClaimed("slot"), sameProject("registration", "slot")),
      liveSession: true,
    },
    excludedListeners: ["worker", "offline"],
    parse: raw => {
      const worktreePath = (raw as { worktreePath?: unknown } | null)?.worktreePath;
      if (typeof worktreePath !== "string") throw new Error("worktreePath must be text");
      return { worktreePath };
    },
    resources: () => ({ registration: { ...REGISTRATION }, slot: { ...SLOT } }),
    transitions: ["slot"],
    async acquire(value: ClaimInput, signal: AbortSignal | undefined): Promise<Lease> {
      log.acquires++;
      log.inputs.push(value);
      log.signals.push(signal);
      log.events.push("acquire");
      hooks.started?.();
      await (typeof hooks.wait === "function" ? hooks.wait(signal) : hooks.wait);
      const listed = WORKTREES.includes(value.worktreePath);
      if (!listed && hooks.listing !== "verdict") throw new OperationError("conflict", "worktree_unavailable");
      prepared.set(value, listed ? value.worktreePath : false);
      return { release: () => {
        log.releases++;
        log.releasedInside.push(world.admission.admitted);
        log.events.push("release");
        prepared.delete(value);
      } };
    },
    effect: { mode: "admitted", commitPoint: "declared", run: (value: ClaimInput, scope: AdmittedCommitScope) => {
      log.effects++;
      log.events.push("effect");
      const relation = scope.resources.slot.relation;
      // A fresh request of the session that already holds the slot is refused before the commit point.
      if (relation?.kind === "claim" && relation.holder && scope.release.ownsSession(relation.holder)) throw new OperationError("conflict", "claim_already_held");
      const worktreePath = prepared.get(value);
      const holder = scope.authority.coordinationSession;
      if (worktreePath === undefined || !holder) throw new OperationError("internal", "preparation_missing");
      // A false verdict of the preparation reaches the handler, which refuses before its commit point.
      if (worktreePath === false) throw new OperationError("conflict", "worktree_unavailable");
      scope.commit();
      world.resolver.setRelation(SLOT, { kind: "claim", holder });
      scope.transition("slot", { kind: "changed", projectId: projectA, relation: { kind: "claim", holder } });
      log.reported = true;
      return { registrationId: REGISTRATION.id, worktreePath };
    } },
    retain: true, publicKeys: ["registrationId", "worktreePath"],
    project: result => ({ registrationId: result.registrationId, worktreePath: result.worktreePath }),
  };
  return { operation, log, prepared };
}

/** Recording release options whose writes also enter `log.events`. */
function delivery(world: World, log: { events: string[] }, extra: Partial<MutationReleaseOptions<ClaimResult>> = {}) {
  const recorded = recordingDelivery<ClaimResult>(world, extra);
  const { commit, refuse } = recorded.options;
  recorded.options.commit = value => { log.events.push("commit"); commit.call(recorded.options, value); };
  recorded.options.refuse = error => { log.events.push(`refuse ${error.reason}`); refuse.call(recorded.options, error); };
  return recorded;
}

/** The slot's current holder. */
const holderOf = (world: World) => {
  const relation = world.resolver.resolve(SLOT)?.relation;
  return relation?.kind === "claim" ? relation.holder : undefined;
};

/** Another credential of alice's account with its own coordination session. */
function aliceAgain(state: State) {
  const { world, alice } = state;
  const credentialId = "provider-alice-2";
  world.verifier.register("cookie-alice-2", "provider_session", credentialId, { kind: "human", accountId: alice.id },
    { evidence: { authenticatedAt: world.clock.now - 1_000 }, session: credentialSession("session-alice-2", "provider_session", credentialId) });
  return world.boundary("better-auth", "api").mint(presented({ providerSession: { secret: "cookie-alice-2" }, browserHeaders: true }));
}

describe("claim.acquire with acquire: a held lease", () => {
  it("prepares once outside admission after the reservation, confirms the slot while the lease is held, releases it before the record", async () => {
    const state = setup();
    const { world, alice, runner, idempotency } = state;
    const { operation, log, prepared } = claimAcquire(state);
    const { options, writes } = delivery(world, log, keyed());
    expect(await runner.mutationRelease(operation, alice.context, MAIN, options)).toEqual({ status: "committed" });
    // The slot is confirmed while the preparation is still held; the lease goes only after that, then the record.
    expect(log.events).toEqual(["put reserved", "acquire", "effect", "put started", "confirm prepared", "release", "put completed", "commit"]);
    expect(writes).toEqual([commitWrite(RESULT, 4)]);
    expect(runs(world)).toBe(4);
    expect(log).toMatchObject({ acquires: 1, effects: 1, releases: 1, releasedInside: [true] });
    expect(prepared.has(log.inputs[0])).toBe(false);
    expect(holderOf(world)).toEqual(alice.session);
    expect(idempotency.states()).toEqual(["completed"]);
  });

  it("holds no database admission while the preparation is pending", async () => {
    const state = setup();
    const { world, alice, runner } = state;
    const gate = deferred();
    const { operation, log } = claimAcquire(state, { wait: gate.promise });
    const { options, writes } = delivery(world, log, keyed());
    const pending = runner.mutationRelease(operation, alice.context, MAIN, options);
    for (let index = 0; index < 5; index++) await tick();
    expect(log.acquires).toBe(1);
    expect(world.admission.admitted).toBe(false);
    expect(await world.admission.run(() => world.admission.admitted)).toBe(true);
    gate.resolve();
    expect(await pending).toEqual({ status: "committed" });
    expect(writes).toEqual([commitWrite(RESULT, 5)]);
  });

  it("a worktree outside the discovered set is refused in phase 3 after its fresh decision; nothing is written", async () => {
    const state = setup();
    const { world, alice, runner, idempotency } = state;
    const { operation, log } = claimAcquire(state);
    const { options, writes } = delivery(world, log, keyed());
    expect(await runner.mutationRelease(operation, alice.context, { worktreePath: "/elsewhere" }, options)).toEqual({ status: "committed" });
    expect(log.events).toEqual(["put reserved", "acquire", "give back", "refuse worktree_unavailable"]);
    expect(writes).toEqual([refuseWrite(notStarted("conflict", 409, "worktree_unavailable"), 2)]);
    expect(log).toMatchObject({ acquires: 1, effects: 0 });
    expect(holderOf(world)).toBeNull();
    expect(idempotency.entries.size).toBe(0);
  });

  it("a false verdict of the preparation reaches the effect, which refuses before its commit point; the lease goes before the reservation", async () => {
    const state = setup();
    const { world, alice, runner, idempotency } = state;
    const { operation, log, prepared } = claimAcquire(state, { listing: "verdict" });
    const { options, writes } = delivery(world, log, keyed());
    expect(await runner.mutationRelease(operation, alice.context, { worktreePath: "/elsewhere" }, options)).toEqual({ status: "committed" });
    expect(log.events).toEqual(["put reserved", "acquire", "effect", "release", "give back", "refuse worktree_unavailable"]);
    expect(writes).toEqual([refuseWrite(notStarted("conflict", 409, "worktree_unavailable"), 2)]);
    expect(log).toMatchObject({ acquires: 1, effects: 1, releases: 1, releasedInside: [true] });
    expect(prepared.has(log.inputs[0])).toBe(false);
    expect(holderOf(world)).toBeNull();
    expect(idempotency.entries.size).toBe(0);
  });
});

describe("claim.acquire with acquire: a failed listing competing with a denial", () => {
  const revoke = ({ world, alice }: State) => world.grants.revokeAll(alice.id);
  const HIDDEN = notStarted("not_found", 404, "resource_not_found");

  it.each<[Hooks["listing"], string[], number]>([
    ["throw", ["put reserved", "acquire", "give back", "refuse resource_not_found"], 0],
    ["verdict", ["put reserved", "acquire", "release", "give back", "refuse resource_not_found"], 1],
  ])("mutationRelease (listing: %s): the failed preparation is latched, phase 3's fresh decision on lost grants answers", async (listing, events, releases) => {
    const state = setup();
    const { world, alice, runner, idempotency } = state;
    const { operation, log } = claimAcquire(state, { listing, started: () => revoke(state) });
    const { options, writes } = delivery(world, log, keyed());
    expect(await runner.mutationRelease(operation, alice.context, { worktreePath: "/elsewhere" }, options)).toEqual({ status: "committed" });
    // The worktree answer never reaches a caller who lost access: not even that the path is not discovered.
    expect(log.events).toEqual(events);
    expect(writes).toEqual([refuseWrite(HIDDEN, 2)]);
    expect(log).toMatchObject({ acquires: 1, effects: 0, releases });
    expect(holderOf(world)).toBeNull();
    expect(idempotency.entries.size).toBe(0);
  });

  it("run() without a delivery latches a rejected preparation too: phase 3's fresh decision on lost grants answers (D3-5)", async () => {
    const state = setup();
    const { world, alice, runner, idempotency } = state;
    const { operation, log } = claimAcquire(state, { started: () => revoke(state) });
    const before = runs(world);
    expect(await runner.run(operation, alice.context, { worktreePath: "/elsewhere" }, keyed())).toEqual({ ok: false, error: HIDDEN });
    expect(log.events).toEqual(["put reserved", "acquire", "give back"]);
    // Phase 1, phase 3 (whose decision refuses) and the reservation's give-back.
    expect(runs(world) - before).toBe(3);
    expect(log).toMatchObject({ acquires: 1, effects: 0, releases: 0 });
    expect(idempotency.entries.size).toBe(0);
  });

  it("run() without a delivery answers a rejected preparation with its own refusal once phase 3's fresh decision allows (D3-5)", async () => {
    const state = setup();
    const { world, alice, runner, idempotency } = state;
    const { operation, log } = claimAcquire(state);
    const before = runs(world);
    expect(await runner.run(operation, alice.context, { worktreePath: "/elsewhere" }, keyed()))
      .toEqual({ ok: false, error: notStarted("conflict", 409, "worktree_unavailable") });
    expect(log.events).toEqual(["put reserved", "acquire", "give back"]);
    expect(runs(world) - before).toBe(3);
    expect(log).toMatchObject({ acquires: 1, effects: 0, releases: 0 });
    expect(idempotency.entries.size).toBe(0);
  });

  it("run() without a delivery with a false verdict holds the lease into phase 3, whose fresh decision on lost grants answers", async () => {
    const state = setup();
    const { world, alice, runner, idempotency } = state;
    const { operation, log } = claimAcquire(state, { listing: "verdict", started: () => revoke(state) });
    expect(await runner.run(operation, alice.context, { worktreePath: "/elsewhere" }, keyed())).toEqual({ ok: false, error: HIDDEN });
    expect(log.events).toEqual(["put reserved", "acquire", "release", "give back"]);
    expect(log).toMatchObject({ acquires: 1, effects: 0, releases: 1 });
    expect(idempotency.entries.size).toBe(0);
  });
});

describe("claim.acquire with acquire: a decision lost while preparing", () => {
  it.each<[string, (state: State) => void, PublicOperationError]>([
    ["lost grants", ({ world, alice }) => world.grants.revokeAll(alice.id), notStarted("not_found", 404, "resource_not_found")],
    ["the session no longer carried by the credential", ({ world, alice }) => world.verifier.update("provider_session", alice.credentialId,
      current => ({ ...current, coordinationSession: null })), notStarted("unauthenticated", 401, "coordination_session_changed", "reauthenticate")],
    ["a revoked credential", ({ world, alice }) => world.verifier.revoke("provider_session", alice.credentialId),
      notStarted("unauthenticated", 401, "credential_no_longer_valid", "reauthenticate")],
    ["the slot taken by another session", ({ world }) => world.resolver.setRelation(SLOT, { kind: "claim", holder: world.human("bob").session }),
      notStarted("claim_held", 409, "claim_held_by_another_session")],
  ])("%s: the lease is released, the reservation goes back, then the refusal, all inside phase 3", async (_name, change, expected) => {
    const state = setup();
    const { world, alice, runner, idempotency } = state;
    const { operation, log, prepared } = claimAcquire(state, { started: () => change(state) });
    const { options, writes } = delivery(world, log, keyed());
    expect(await runner.mutationRelease(operation, alice.context, MAIN, options)).toEqual({ status: "committed" });
    expect(log.events).toEqual(["put reserved", "acquire", "release", "give back", `refuse ${expected.reason}`]);
    expect(writes).toEqual([refuseWrite(expected, 2)]);
    expect(log).toMatchObject({ effects: 0, releases: 1, releasedInside: [true] });
    expect(prepared.has(log.inputs[0])).toBe(false);
    // Nothing was written: the slot is as the change left it, never the caller's.
    expect(holderOf(world)).not.toEqual(alice.session);
    expect(idempotency.entries.size).toBe(0);
  });
});

describe("claim.acquire with acquire: cancellation", () => {
  it("an abort while the preparation ignores the signal returns at once; the late lease is released exactly once", async () => {
    const state = setup();
    const { world, alice, runner, idempotency } = state;
    const gate = deferred();
    const { operation, log, prepared } = claimAcquire(state, { wait: gate.promise });
    const controller = new AbortController();
    const { options, writes } = delivery(world, log, { ...keyed(), signal: controller.signal });
    const seen = await unhandledDuring(async () => {
      const pending = runner.mutationRelease(operation, alice.context, MAIN, options);
      for (let index = 0; index < 5; index++) await tick();
      controller.abort();
      expect(await pending).toEqual({ status: "refused", error: CANCELLED });
      expect(idempotency.entries.size).toBe(0);
      expect(log.releases).toBe(0);
      gate.resolve();
    });
    expect(seen).toEqual([]);
    expect(log.events).toEqual(["put reserved", "acquire", "give back", "release"]);
    expect(log).toMatchObject({ acquires: 1, effects: 0, releases: 1, releasedInside: [false] });
    expect(prepared.has(log.inputs[0])).toBe(false);
    expect(writes).toEqual([]);
    expect(holderOf(world)).toBeNull();
  });

  it("an abort answered by the preparation's own rejection, on the signal the runner passed it, is request_cancelled; a later admission completes", async () => {
    const state = setup();
    const { world, alice, runner, idempotency } = state;
    const controller = new AbortController();
    const heard = { rejected: 0 };
    // The preparation listens only to the signal it received through the runner, never to the caller's controller.
    const hooks: Hooks = {
      wait: received => new Promise((_resolve, reject) => received?.addEventListener("abort", () => {
        heard.rejected++;
        reject(new Error("aborted /secret"));
      }, { once: true })),
    };
    const { operation, log } = claimAcquire(state, hooks);
    const { options, writes } = delivery(world, log, { ...keyed(), signal: controller.signal });
    const seen = await unhandledDuring(async () => {
      const pending = runner.mutationRelease(operation, alice.context, MAIN, options);
      for (let index = 0; index < 5; index++) await tick();
      expect(log.signals).toHaveLength(1);
      expect(log.signals[0]?.aborted).toBe(false);
      controller.abort();
      expect(await pending).toEqual({ status: "refused", error: CANCELLED });
    });
    expect(seen).toEqual([]);
    expect(log.signals[0]).toBe(controller.signal);
    expect(heard.rejected).toBe(1);
    expect(writes).toEqual([]);
    expect(log).toMatchObject({ acquires: 1, effects: 0, releases: 0 });
    expect(idempotency.entries.size).toBe(0);
    expect(holderOf(world)).toBeNull();
    // Nothing of the cancelled call holds admission or the key: a follow-up under the same key commits.
    expect(world.admission.admitted).toBe(false);
    expect(await world.admission.run(() => world.admission.admitted)).toBe(true);
    hooks.wait = undefined;
    log.events.length = 0;
    const next = delivery(world, log, keyed());
    expect(await runner.mutationRelease(operation, alice.context, MAIN, next.options)).toEqual({ status: "committed" });
    expect(log.events).toEqual(["put reserved", "acquire", "effect", "put started", "confirm prepared", "release", "put completed", "commit"]);
    expect(next.writes).toHaveLength(1);
    expect(next.writes[0]).toMatchObject({ kind: "commit", value: RESULT });
    expect(holderOf(world)).toEqual(alice.session);
  });

  it("a caller gone right after its reservation never starts the preparation", async () => {
    const state = setup();
    const { world, alice, runner, idempotency } = state;
    const { operation, log } = claimAcquire(state);
    const controller = new AbortController();
    const put = idempotency.put.bind(idempotency);
    idempotency.put = (storeKey, record) => { put(storeKey, record); if (record.state === "reserved") controller.abort(); };
    const { options, writes } = delivery(world, log, { ...keyed(), signal: controller.signal });
    expect(await runner.mutationRelease(operation, alice.context, MAIN, options)).toEqual({ status: "refused", error: CANCELLED });
    expect(writes).toEqual([]);
    expect(log).toMatchObject({ acquires: 0, effects: 0 });
    expect(idempotency.entries.size).toBe(0);
  });
});

describe("claim.acquire with acquire: duplicate requests", () => {
  it.each([false, true])("the same session's replay of a completed record never prepares (buffered: %s)", async buffered => {
    const state = setup();
    const { world, alice, runner } = state;
    const { operation, log } = claimAcquire(state);
    expect(await runner.mutationRelease(operation, alice.context, MAIN, delivery(world, log, keyed()).options)).toEqual({ status: "committed" });
    world.admission.events = [];
    log.events.length = 0;
    const stage = vi.fn(async () => undefined);
    const { options, writes } = delivery(world, log, { ...keyed(), ...(buffered ? { stage } : {}) });
    expect(await runner.mutationRelease(operation, alice.context, MAIN, options)).toEqual({ status: "committed" });
    expect(writes).toEqual([commitWrite(RESULT, buffered ? 2 : 1)]);
    expect(stage).toHaveBeenCalledTimes(buffered ? 1 : 0);
    expect(log.events).toEqual(["commit"]);
    expect(log).toMatchObject({ acquires: 1, effects: 1, releases: 1 });
  });

  it("a concurrent call with the same key meets the reservation in phase 1 and never prepares", async () => {
    const state = setup();
    const { world, alice, runner } = state;
    const gate = deferred();
    const { operation, log } = claimAcquire(state, { wait: gate.promise });
    const first = runner.mutationRelease(operation, alice.context, MAIN, delivery(world, log, keyed()).options);
    for (let index = 0; index < 5; index++) await tick();
    const { options, writes } = delivery(world, log, keyed());
    expect(await runner.mutationRelease(operation, alice.context, MAIN, options)).toEqual({ status: "committed" });
    expect(writes).toEqual([refuseWrite(notStarted("conflict", 409, "request_in_progress"), 2)]);
    expect(log.acquires).toBe(1);
    gate.resolve();
    expect(await first).toEqual({ status: "committed" });
    expect(log).toMatchObject({ acquires: 1, effects: 1, releases: 1 });
  });

  it("another session of the same account under the same key is an idempotency conflict in phase 1, before any preparation", async () => {
    const state = setup();
    const { world, alice, runner, idempotency } = state;
    const { operation, log } = claimAcquire(state);
    expect(await runner.mutationRelease(operation, alice.context, MAIN, delivery(world, log, keyed()).options)).toEqual({ status: "committed" });
    const stored = structuredClone([...idempotency.entries]);
    world.admission.events = [];
    log.events.length = 0;
    const { options, writes } = delivery(world, log, keyed());
    expect(await runner.mutationRelease(operation, aliceAgain(state), MAIN, options)).toEqual({ status: "committed" });
    expect(writes).toEqual([refuseWrite(notStarted("conflict", 409, "idempotency_conflict"), 1)]);
    expect(log.events).toEqual(["refuse idempotency_conflict"]);
    expect(log.acquires).toBe(1);
    expect([...idempotency.entries]).toEqual(stored);
    expect(holderOf(world)).toEqual(alice.session);
  });

  it("a fresh request of the holding session under another key prepares, then is refused before the commit point as claim_already_held", async () => {
    const state = setup();
    const { world, alice, runner, idempotency } = state;
    const { operation, log } = claimAcquire(state);
    expect(await runner.mutationRelease(operation, alice.context, MAIN, delivery(world, log, keyed()).options)).toEqual({ status: "committed" });
    const held = world.resolver.resolve(SLOT);
    world.admission.events = [];
    log.events.length = 0;
    const { options, writes } = delivery(world, log, keyed("k-2"));
    expect(await runner.mutationRelease(operation, alice.context, { worktreePath: "/work/feature" }, options)).toEqual({ status: "committed" });
    expect(log.events).toEqual(["put reserved", "acquire", "effect", "release", "give back", "refuse claim_already_held"]);
    expect(writes).toEqual([refuseWrite(notStarted("conflict", 409, "claim_already_held"), 2)]);
    expect(world.resolver.resolve(SLOT)).toEqual(held);
    expect(idempotency.states()).toEqual(["completed"]);
  });

  it("another account's session meets the foreign holder in phase 1 and never prepares", async () => {
    const state = setup();
    const { world, alice, runner } = state;
    const bob = world.human("bob");
    world.grants.grant({ accountId: bob.id, role: "operator", scope: { kind: "project", projectId: projectA } });
    const { operation, log } = claimAcquire(state);
    expect(await runner.mutationRelease(operation, alice.context, MAIN, delivery(world, log, keyed()).options)).toEqual({ status: "committed" });
    world.admission.events = [];
    log.events.length = 0;
    const { options, writes } = delivery(world, log, keyed());
    expect(await runner.mutationRelease(operation, bob.context, MAIN, options)).toEqual({ status: "committed" });
    expect(writes).toEqual([refuseWrite(notStarted("claim_held", 409, "claim_held_by_another_session"), 1)]);
    expect(log.events).toEqual(["refuse claim_held_by_another_session"]);
    expect(log.acquires).toBe(1);
    expect(holderOf(world)).toEqual(alice.session);
  });
});

describe("claim.acquire with acquire: without a session", () => {
  it("is refused in phase 1 before the reservation, the preparation or any resolution", async () => {
    const state = setup();
    const { world, runner, idempotency } = state;
    const id = A("carol");
    world.grants.account(id, "human");
    world.grants.grant({ accountId: id, role: "operator", scope: { kind: "project", projectId: projectA } });
    world.verifier.register("cookie-carol", "provider_session", "provider-carol", { kind: "human", accountId: id },
      { evidence: { authenticatedAt: world.clock.now - 1_000 } });
    const context = world.boundary("better-auth", "api").mint(presented({ providerSession: { secret: "cookie-carol" }, browserHeaders: true }));
    const { operation, log } = claimAcquire(state);
    const resolves = world.resolver.resolveCalls;
    const { options, writes } = delivery(world, log, keyed());
    expect(await runner.mutationRelease(operation, context, MAIN, options)).toEqual({ status: "committed" });
    expect(writes).toEqual([refuseWrite(notStarted("unauthenticated", 401, "coordination_session_required", "reauthenticate"), 1)]);
    expect(idempotency.calls).toEqual([]);
    expect(world.resolver.resolveCalls).toBe(resolves);
    expect(log).toMatchObject({ acquires: 0, effects: 0 });
  });
});

describe("claim.acquire with acquire: the allowlist stays exact", () => {
  const invalidOperation = notStarted("internal", 500, "invalid_operation");
  const idle = { mode: "idle", run: async () => RESULT };
  const entry = { mode: "admitted", run: () => RESULT };
  const provider = { mode: "provider", commitPoint: "declared", run: async (_value: ClaimInput, scope: ProviderCommitScope) => { scope.commit(); return RESULT; } };

  it.each<[string, (operation: ClaimAcquire) => unknown]>([
    // D3-5: a release brings `acquire` only with its entry commit point, a lifecycle mutation only with an idle declared effect.
    ["claim.release with acquire and a declared commit point", operation => ({ ...operation, id: "claim.release" })],
    ["claim.force_release with acquire and a declared commit point", operation => ({ ...operation, id: "claim.force_release" })],
    ["claim.renew with acquire and an entry commit point", operation => ({ ...operation, id: "claim.renew", effect: entry })],
    ["runtime.start with acquire and an admitted effect", operation => ({ ...operation, id: "runtime.start" })],
    ["runtime.stop with acquire and an idle entry effect", operation => ({ ...operation, id: "runtime.stop", effect: idle })],
    ["a look-alike lifecycle ID with an idle declared effect", operation => ({ ...operation, id: "runtimes.start", effect: { ...idle, commitPoint: "declared" } })],
    ["a look-alike ID", operation => ({ ...operation, id: "claims.acquire" })],
    ["claim.acquire with an idle effect", operation => ({ ...operation, effect: idle })],
    ["claim.acquire with an admitted effect without a declared commit point", operation => ({ ...operation, effect: entry })],
    ["claim.acquire with a provider effect", operation => ({ ...operation, effect: provider })],
    ["claim.acquire with an acquire that is not a function", operation => ({ ...operation, acquire: "later" })],
  ])("%s is internal/invalid_operation before any reservation, parse or wait", async (_name, change) => {
    const state = setup();
    const { world, alice, runner, idempotency } = state;
    const { operation: base, log } = claimAcquire(state);
    const parse = vi.fn(base.parse);
    const operation = change({ ...base, parse }) as ClaimAcquire;
    const { options, writes } = delivery(world, log, keyed());
    expect(await runner.mutationRelease(operation, alice.context, MAIN, options)).toEqual({ status: "committed" });
    expect(writes).toEqual([refuseWrite(invalidOperation, 1)]);
    expect(idempotency.calls).toEqual([]);
    expect(parse).not.toHaveBeenCalled();
    expect(log).toMatchObject({ acquires: 0, effects: 0 });
  });
});
