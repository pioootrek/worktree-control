import { describe, expect, it, vi } from "vitest";
import type { ProjectId, PublicOperationError } from "@/shared/contracts/operations";
import { OperationError } from "./errors";
import { OperationRegistry, type MutationOperation, type ProviderCommitScope } from "./operation";
import { admissionRefusal, createWorld, MemoryIdempotency, type AdmissionEvent } from "./operations-fixture";
import { onProject } from "./requirements";
import { OperationRunner, type IdempotencyKey, type IdempotencyRecord, type MutationReleaseOptions, type OperationRuntime, type ProviderDecisionPhase } from "./runner";
import { answer, deferred, projectA, projectB, REGISTRATION, tick, unhandledDuring } from "./runner-fixture";

/**
 * D3-1d: the `provider` effect. Its handler runs outside admission and writes
 * through a provider operation that holds the connection borrow; its
 * `commit()` and `recheck()` decide on that borrow through the runtime's
 * `providerDecision` seam. `FakeBorrow` and `seam` model the bootstrap wiring
 * over the SQLite gate: the seam refuses unless the borrow is active and its
 * transaction state fits the phase, then runs `decide` synchronously once.
 * Core admission while the borrow is held would wait on the real gate; the
 * fixture counts and refuses it, and every test asserts it never happened.
 */

type Input = { n: number };
type Result = { n: number; projectId: ProjectId | null };
type Value = { value: number };
type ProviderWrite = MutationOperation<Input, Result, Value>;
type World = ReturnType<typeof createWorld>;

/** The connection borrow of one provider operation: outside core admission, with its own transaction state. */
class FakeBorrow {
  active = false;
  inTransaction = false;
  admissionsWhileBorrowed = 0;
  async run<T>(world: World, body: () => Promise<T>): Promise<T> {
    if (world.admission.admitted) throw new Error("A provider borrows outside core admission.");
    this.active = true;
    try { return await body(); } finally { this.active = false; this.inTransaction = false; }
  }
  transaction<T>(body: () => T): T {
    this.inTransaction = true;
    try { return body(); } finally { this.inTransaction = false; }
  }
}

/** The bootstrap wiring of `providerDecision`, as #09 composes it over `storage.operationActive()` and the borrow's transaction state. */
function seamFor(borrow: FakeBorrow, decisions: ProviderDecisionPhase[]) {
  return (phase: ProviderDecisionPhase, decide: () => void): void => {
    if (!borrow.active) throw new OperationError("internal", "provider_borrow_required");
    if (phase === "commit" ? borrow.inTransaction : !borrow.inTransaction) throw new OperationError("internal", "provider_transaction_state");
    decisions.push(phase);
    decide();
  };
}

function arrange() {
  const world = createWorld();
  world.resolver.addProject(projectA).addProject(projectB).put(REGISTRATION, projectA);
  const alice = world.human("alice");
  const grantA = () => world.grants.grant({ accountId: alice.id, role: "operator", scope: { kind: "project", projectId: projectA } });
  grantA();
  const idempotency = new MemoryIdempotency();
  const borrow = new FakeBorrow();
  const decisions: ProviderDecisionPhase[] = [];
  const seam = seamFor(borrow, decisions);
  const readmissions: { refuse: boolean } = { refuse: false };
  world.admission.onAdmit = (event: AdmissionEvent) => {
    if (borrow.active) { borrow.admissionsWhileBorrowed++; throw admissionRefusal("closed"); }
    if (readmissions.refuse && event.kind === "readmit") throw admissionRefusal("closed");
  };
  /** Where each record write happened: on the borrow, inside admission or outside both; inside a provider transaction or not. */
  const placed: string[] = [];
  const put = idempotency.put.bind(idempotency);
  idempotency.put = (key: IdempotencyKey, record: IdempotencyRecord) => {
    placed.push(`${record.state}:${borrow.active ? "borrow" : world.admission.admitted ? "admitted" : "outside"}${borrow.inTransaction ? ":transaction" : ""}`);
    put(key, record);
  };
  /** A runner whose `providerDecision` is exactly `providerDecision` (`undefined`: absent). */
  const make = (providerDecision: unknown) => new OperationRunner({ ...world.runtime({ idempotency }), providerDecision } as OperationRuntime);
  return { world, alice, grantA, idempotency, borrow, decisions, seam, readmissions, placed, make, runner: make(seam) };
}

interface Hooks {
  /** Outside admission and the borrow, after phase 3: provider work such as hashing. */
  before?: () => Promise<void> | void;
  /** The provider's handling of a refused `commit()`. Default: rethrow. */
  onCommitError?: (error: unknown) => void;
  /** On the borrow, after `commit()`, before the transaction. */
  between?: () => void;
  /** The provider's handling of a refused `recheck()`. Default: rethrow. */
  onRecheckError?: (error: unknown) => void;
  skipRecheck?: boolean;
  recheckFirst?: boolean;
  /** Inside the transaction, after the write. */
  afterWrite?: () => void;
  keep?: (scope: ProviderCommitScope) => void;
}

const rethrow = (error: unknown): void => { throw error; };

/** A provider write: async work, then on the borrow `commit()`, a transaction whose entry calls `recheck()`, the write. */
function providerWrite(world: World, borrow: FakeBorrow, hooks: Hooks = {}) {
  const log = { runs: 0, inside: 0, writes: [] as number[], finalizes: 0 };
  const operation: ProviderWrite = {
    id: "fixture.provider_write", kind: "mutation",
    requirement: { require: onProject("runtime:control", "registration") },
    parse: raw => {
      const n = (raw as { n?: unknown } | null)?.n;
      if (typeof n !== "number") throw new Error("n must be a number");
      return { n };
    },
    resources: () => ({ registration: { ...REGISTRATION } }),
    effect: { mode: "provider", commitPoint: "declared", run: async (value: Input, scope: ProviderCommitScope) => {
      log.runs++;
      if (world.admission.admitted) log.inside++;
      hooks.keep?.(scope);
      await hooks.before?.();
      return borrow.run(world, async () => {
        await Promise.resolve();
        if (hooks.recheckFirst) scope.recheck();
        try { scope.commit(); } catch (error) { (hooks.onCommitError ?? rethrow)(error); }
        hooks.between?.();
        return borrow.transaction(() => {
          if (!hooks.skipRecheck) {
            try { scope.recheck(); } catch (error) { (hooks.onRecheckError ?? rethrow)(error); }
          }
          log.writes.push(value.n);
          hooks.afterWrite?.();
          return { n: value.n, projectId: scope.resources.registration.projectId };
        });
      });
    } },
    finalize: () => { log.finalizes++; },
    retain: true, publicKeys: ["value"],
    project: result => ({ value: result.n }),
  };
  return { operation, log };
}

/** Release options with a mutable policy; each write records where it happened and how many records existed at that moment. */
function delivery(world: World, idempotency: MemoryIdempotency, extra: Partial<MutationReleaseOptions<Value>> = {}) {
  const policy = { eligible: true, connected: true };
  const writes: { kind: "commit" | "refuse"; value: unknown; admitted: boolean; last: string | undefined; records: number }[] = [];
  const record = (kind: "commit" | "refuse", value: unknown) => {
    writes.push({ kind, value, admitted: world.admission.admitted, last: world.admission.events.at(-1)?.kind, records: idempotency.entries.size });
  };
  const options: MutationReleaseOptions<Value> = {
    eligible: () => policy.eligible, connected: () => policy.connected, deadline: Number.MAX_SAFE_INTEGER, idempotencyKey: "k-1",
    commit(value: Value) { record("commit", value); },
    refuse(error: PublicOperationError) { record("refuse", error); },
    ...extra,
  };
  return { options, writes, policy };
}

const keyed = { idempotencyKey: "k-1" };
const hidden = answer("not_found", 404, "resource_not_found", "none", "not_started");
const moved = answer("conflict", 409, "resource_changed", "none", "not_started");
const stale = answer("unauthenticated", 401, "credential_no_longer_valid", "reauthenticate", "not_started");
const unknownWith = (reason: string) => answer("outcome_unknown", 409, reason, "inspect_first", "unknown");
const kinds = (world: World) => world.admission.events.map(event => `${event.kind}${event.reserved ? ":reserved" : ""}`);

describe("provider effect: definitions and the decision seam", () => {
  it("the registry accepts a declared provider effect and refuses one without that commit point or with acquire", () => {
    const { world, borrow } = arrange();
    const { operation } = providerWrite(world, borrow);
    const run = (operation.effect as { run: unknown }).run;
    const registry = new OperationRegistry();
    expect(() => registry.register({ ...operation, id: "fixture.provider_entry", effect: { mode: "provider", commitPoint: "entry", run } } as unknown as ProviderWrite))
      .toThrow("A provider effect declares its commit point.");
    expect(() => registry.register({ ...operation, id: "fixture.provider_absent", effect: { mode: "provider", run } } as unknown as ProviderWrite))
      .toThrow("A provider effect declares its commit point.");
    expect(() => registry.register({ ...operation, id: "fixture.provider_acquire", acquire: async () => ({ release: () => undefined }) }))
      .toThrow("A provider effect takes no acquire.");
    expect(() => registry.register({ ...operation, id: "fixture.provider_other", effect: { mode: "borrowed", commitPoint: "declared", run } } as unknown as ProviderWrite))
      .toThrow("Unknown effect mode.");
    expect(registry.register(operation).effect.mode).toBe("provider");
  });

  const invalid = answer("internal", 500, "invalid_operation", "none", "not_started");
  it.each<[string, (operation: ProviderWrite) => ProviderWrite]>([
    ["an entry commit point", operation => ({ ...operation, effect: { ...operation.effect, commitPoint: "entry" } } as unknown as ProviderWrite)],
    ["no commit point", operation => ({ ...operation, effect: { mode: "provider", run: (operation.effect as { run: unknown }).run } } as unknown as ProviderWrite)],
    ["an acquire", operation => ({ ...operation, acquire: async () => ({ release: () => undefined }) })],
  ])("the runner refuses %s as invalid_operation before any reservation, decision or handler, in run and mutationRelease", async (_name, change) => {
    const { world, alice, runner, idempotency, borrow, decisions } = arrange();
    const { operation, log } = providerWrite(world, borrow);
    const broken = change(operation);
    expect(await runner.run(broken, alice.context, { n: 1 }, keyed)).toEqual({ ok: false, error: invalid });
    const { options, writes } = delivery(world, idempotency);
    expect(await runner.mutationRelease(broken, alice.context, { n: 1 }, options)).toEqual({ status: "committed" });
    expect(writes).toEqual([{ kind: "refuse", value: invalid, admitted: true, last: "run", records: 0 }]);
    expect(idempotency.calls).toEqual([]);
    expect(decisions).toEqual([]);
    expect(log.runs).toBe(0);
  });

  const unavailable = answer("internal", 500, "provider_decision_unavailable", "none", "not_started");
  it.each<[string, unknown]>([["absent", undefined], ["not a function", "yes"], ["an object", { commit() { /* no */ } }]])(
    "a runtime whose providerDecision is %s refuses before any reservation, in run and mutationRelease", async (_name, seam) => {
      const { world, alice, make, idempotency, borrow } = arrange();
      const runner = make(seam);
      const { operation, log } = providerWrite(world, borrow);
      expect(await runner.run(operation, alice.context, { n: 1 }, keyed)).toEqual({ ok: false, error: unavailable });
      const { options, writes } = delivery(world, idempotency);
      expect(await runner.mutationRelease(operation, alice.context, { n: 1 }, options)).toEqual({ status: "committed" });
      expect(writes).toEqual([{ kind: "refuse", value: unavailable, admitted: true, last: "run", records: 0 }]);
      expect(idempotency.calls).toEqual([]);
      expect(log.runs).toBe(0);
    });

  it("an ordinary idle effect stays refused by mutationRelease", async () => {
    const { world, alice, runner, idempotency, borrow } = arrange();
    const { operation } = providerWrite(world, borrow);
    const idle = { ...operation, effect: { mode: "idle", commitPoint: "declared", run: async () => ({ n: 1, projectId: null }) } } as unknown as ProviderWrite;
    const { options, writes } = delivery(world, idempotency);
    expect(await runner.mutationRelease(idle, alice.context, { n: 1 }, options)).toEqual({ status: "committed" });
    expect(writes.map(write => (write.value as PublicOperationError).reason)).toEqual(["invalid_operation"]);
    expect(idempotency.calls).toEqual([]);
  });

  it.each<[string, (holder: { later?: () => void }) => (phase: ProviderDecisionPhase, decide: () => void) => unknown]>([
    ["returns without deciding", () => () => undefined],
    ["keeps decide for later", holder => (_phase, decide) => { holder.later = decide; }],
  ])("a seam that %s fails closed before the commit point; a late decide never runs", async (_name, build) => {
    const { world, alice, make, idempotency, borrow, placed } = arrange();
    const holder: { later?: () => void } = {};
    const runner = make(build(holder));
    const { operation, log } = providerWrite(world, borrow);
    expect(await runner.run(operation, alice.context, { n: 1 }, keyed))
      .toEqual({ ok: false, error: answer("internal", 500, "provider_decision_not_invoked", "none", "not_started") });
    if (holder.later) expect(holder.later).toThrow("provider_decision_reentered");
    expect(placed).toEqual(["reserved:admitted"]);
    expect(idempotency.calls).toEqual(["get", "reserved", "release"]);
    expect(log.writes).toEqual([]);
    expect(borrow.admissionsWhileBorrowed).toBe(0);
  });

  it.each<[string, (phase: ProviderDecisionPhase, decide: () => void) => unknown]>([
    ["decides twice", (_phase, decide) => { decide(); decide(); }],
    ["throws after deciding", (_phase, decide) => { decide(); throw new Error("wiring failed /secret"); }],
    ["returns a thenable after deciding", (_phase, decide) => { decide(); return Promise.reject(new Error("late /secret")); }],
  ])("a seam that %s past the crossing refuses the write; the outcome is unknown", async (_name, seam) => {
    const { world, alice, make, idempotency, borrow } = arrange();
    const runner = make(seam);
    const { operation, log } = providerWrite(world, borrow);
    const unhandled = await unhandledDuring(async () => {
      expect(await runner.run(operation, alice.context, { n: 1 }, keyed)).toEqual({ ok: false, error: unknownWith("provider_decision_failed") });
    });
    expect(unhandled).toEqual([]);
    expect(idempotency.calls).toEqual(["get", "reserved", "started", "unknown"]);
    expect(log).toMatchObject({ runs: 1, writes: [], finalizes: 1 });
  });

  it("a seam that masks the denial cannot turn it into a crossing: the denial is the answer", async () => {
    const { world, alice, make, idempotency, borrow, grantA } = arrange();
    const runner = make((_phase: ProviderDecisionPhase, decide: () => void) => { try { decide(); } catch { /* masked */ } });
    const { operation, log } = providerWrite(world, borrow, {
      before: () => { world.grants.revokeAll(alice.id); },
      // Access is back by the re-admission, so the answer is the denial of the commit itself.
      onCommitError: error => { grantA(); throw error; },
    });
    expect(await runner.run(operation, alice.context, { n: 1 }, keyed)).toEqual({ ok: false, error: hidden });
    expect(idempotency.calls).toEqual(["get", "reserved", "release"]);
    expect(log.writes).toEqual([]);
  });

  it("a commit called off the borrow gets the seam's own refusal and never crosses", async () => {
    const { world, alice, runner, idempotency, borrow, decisions } = arrange();
    let kept: ProviderCommitScope | undefined;
    const { operation, log } = providerWrite(world, borrow, { keep: scope => { kept = scope; }, before: () => { kept!.commit(); } });
    expect(await runner.run(operation, alice.context, { n: 1 }, keyed))
      .toEqual({ ok: false, error: answer("internal", 500, "provider_borrow_required", "none", "not_started") });
    expect(decisions).toEqual([]);
    expect(idempotency.calls).toEqual(["get", "reserved", "release"]);
    expect(log.writes).toEqual([]);
  });
});

describe("provider effect: a success", () => {
  it("run: the handler runs outside admission; started is written on the borrow outside a transaction; a retry replays", async () => {
    const { world, alice, runner, idempotency, borrow, decisions, placed } = arrange();
    const { operation, log } = providerWrite(world, borrow);
    expect(await runner.run(operation, alice.context, { n: 1 }, keyed)).toEqual({ ok: true, value: { value: 1 }, replayed: false });
    expect(decisions).toEqual(["commit", "recheck"]);
    expect(placed).toEqual(["reserved:admitted", "started:borrow", "completed:admitted"]);
    expect(kinds(world)).toEqual(["run", "run", "readmit:reserved", "run:reserved", "run:reserved"]);
    expect(log).toMatchObject({ runs: 1, inside: 0, writes: [1], finalizes: 1 });
    expect(await runner.run(operation, alice.context, { n: 1 }, keyed)).toEqual({ ok: true, value: { value: 1 }, replayed: true });
    expect(log.runs).toBe(1);
    expect(decisions).toEqual(["commit", "recheck"]);
    expect(borrow.admissionsWhileBorrowed).toBe(0);
  });

  it("mutationRelease direct: committed once in step 5; the replay is committed once in phase 1", async () => {
    const { world, alice, runner, idempotency, borrow } = arrange();
    const { operation, log } = providerWrite(world, borrow);
    const first = delivery(world, idempotency);
    expect(await runner.mutationRelease(operation, alice.context, { n: 1 }, first.options)).toEqual({ status: "committed" });
    expect(first.writes).toEqual([{ kind: "commit", value: { value: 1 }, admitted: true, last: "run", records: 1 }]);
    expect(kinds(world)).toEqual(["run", "run", "readmit:reserved", "run:reserved", "run:reserved"]);
    world.admission.events = [];
    const again = delivery(world, idempotency);
    expect(await runner.mutationRelease(operation, alice.context, { n: 1 }, again.options)).toEqual({ status: "committed" });
    expect(again.writes).toEqual([{ kind: "commit", value: { value: 1 }, admitted: true, last: "run", records: 1 }]);
    expect(kinds(world)).toEqual(["run"]);
    expect(log.runs).toBe(1);
  });

  it("mutationRelease buffered: staged once outside admission, committed once in the final reserved phase", async () => {
    const { world, alice, runner, idempotency, borrow } = arrange();
    const { operation, log } = providerWrite(world, borrow);
    const staged: boolean[] = [];
    const { options, writes } = delivery(world, idempotency, { stage: vi.fn(async () => { staged.push(world.admission.admitted); }) });
    expect(await runner.mutationRelease(operation, alice.context, { n: 1 }, options)).toEqual({ status: "committed" });
    expect(staged).toEqual([false]);
    expect(writes).toEqual([{ kind: "commit", value: { value: 1 }, admitted: true, last: "run", records: 1 }]);
    expect(kinds(world)).toEqual(["run", "run", "readmit:reserved", "run:reserved", "run:reserved", "run:reserved"]);
    expect(log.runs).toBe(1);
  });
});

describe("provider effect: the fresh decision at commit()", () => {
  const changes: [string, (f: ReturnType<typeof arrange>) => void, PublicOperationError][] = [
    ["access revoked", f => { f.world.grants.revokeAll(f.alice.id); }, hidden],
    ["the resource moved", f => {
      f.world.grants.grant({ accountId: f.alice.id, role: "operator", scope: { kind: "project", projectId: projectB } });
      f.world.resolver.move(REGISTRATION, projectB);
    }, moved],
    ["the credential revoked", f => { f.world.verifier.revoke("provider_session", f.alice.credentialId); }, stale],
  ];

  it.each(changes)("run: %s after phase 3 refuses the commit; nothing crosses, the reservation is released", async (_name, change, expected) => {
    const f = arrange();
    const { operation, log } = providerWrite(f.world, f.borrow, { before: () => change(f) });
    expect(await f.runner.run(operation, f.alice.context, { n: 1 }, keyed)).toEqual({ ok: false, error: expected });
    expect(f.decisions).toEqual(["commit"]);
    expect(f.idempotency.calls).toEqual(["get", "reserved", "release"]);
    expect(log).toMatchObject({ writes: [], finalizes: 0 });
  });

  it.each(changes)("mutationRelease: %s is written once, in the reserved re-admission, after the reservation was given back", async (_name, change, expected) => {
    const f = arrange();
    const { operation } = providerWrite(f.world, f.borrow, { before: () => change(f) });
    const { options, writes } = delivery(f.world, f.idempotency);
    expect(await f.runner.mutationRelease(operation, f.alice.context, { n: 1 }, options)).toEqual({ status: "committed" });
    expect(writes).toEqual([{ kind: "refuse", value: expected, admitted: true, last: "readmit", records: 0 }]);
    expect(f.idempotency.calls).toEqual(["get", "reserved", "release"]);
  });

  it.each<[string, (f: ReturnType<typeof arrange>, policy: { eligible: boolean; connected: boolean }) => void, PublicOperationError]>([
    ["ineligible", (_f, policy) => { policy.eligible = false; }, answer("unavailable", 503, "release_not_eligible", "none", "not_started")],
    ["disconnected", (_f, policy) => { policy.connected = false; }, answer("unavailable", 503, "request_cancelled", "retry", "not_started")],
    ["past the deadline", f => { f.world.clock.now += 1_000; }, answer("unavailable", 503, "release_timed_out", "retry", "not_started")],
  ])("mutationRelease: a caller %s by commit() is refused there by a fresh policy, returned without a write", async (_name, change, expected) => {
    const f = arrange();
    const holder: { policy?: { eligible: boolean; connected: boolean } } = {};
    const { operation, log } = providerWrite(f.world, f.borrow, { before: () => change(f, holder.policy!) });
    const { options, writes, policy } = delivery(f.world, f.idempotency, { deadline: f.world.clock.now + 500 });
    holder.policy = policy;
    expect(await f.runner.mutationRelease(operation, f.alice.context, { n: 1 }, options)).toEqual({ status: "refused", error: expected });
    expect(writes).toEqual([]);
    expect(f.decisions).toEqual(["commit"]);
    expect(f.idempotency.calls).toEqual(["get", "reserved", "release"]);
    expect(log.writes).toEqual([]);
  });

  it("mutationRelease: a policy refusal latched at commit() stays unwritten when the policy passes again at the re-admission", async () => {
    const f = arrange();
    const holder: { policy?: { eligible: boolean; connected: boolean } } = {};
    const { operation } = providerWrite(f.world, f.borrow, {
      before: () => { holder.policy!.eligible = false; },
      onCommitError: error => { holder.policy!.eligible = true; throw error; },
    });
    const { options, writes, policy } = delivery(f.world, f.idempotency);
    holder.policy = policy;
    expect(await f.runner.mutationRelease(operation, f.alice.context, { n: 1 }, options))
      .toEqual({ status: "refused", error: answer("unavailable", 503, "release_not_eligible", "none", "not_started") });
    expect(writes).toEqual([]);
    expect(f.idempotency.entries.size).toBe(0);
  });

  it("run: a cancellation before commit() refuses it; the retry runs fresh", async () => {
    const f = arrange();
    const controller = new AbortController();
    const { operation, log } = providerWrite(f.world, f.borrow, { before: () => { if (log.runs === 1) controller.abort(); } });
    expect(await f.runner.run(operation, f.alice.context, { n: 1 }, { ...keyed, signal: controller.signal }))
      .toEqual({ ok: false, error: answer("unavailable", 503, "request_cancelled", "retry", "not_started") });
    expect(f.idempotency.entries.size).toBe(0);
    expect(await f.runner.run(operation, f.alice.context, { n: 1 }, keyed)).toEqual({ ok: true, value: { value: 1 }, replayed: false });
    expect(log).toMatchObject({ runs: 2, writes: [1] });
  });
});

describe("provider effect: a refused commit is latched", () => {
  it("masked: the provider replaces the denial with its own failure; the typed denial is the answer", async () => {
    const f = arrange();
    const { operation, log } = providerWrite(f.world, f.borrow, {
      before: () => { f.world.grants.revokeAll(f.alice.id); },
      onCommitError: () => { f.grantA(); throw new Error("provider hook failed /secret"); },
    });
    expect(await f.runner.run(operation, f.alice.context, { n: 1 }, keyed)).toEqual({ ok: false, error: hidden });
    expect(f.idempotency.calls).toEqual(["get", "reserved", "release"]);
    expect(log.writes).toEqual([]);
  });

  it("retried: a second commit() rethrows the latched denial without a new decision, although access is back", async () => {
    const f = arrange();
    let kept: ProviderCommitScope | undefined;
    const { operation, log } = providerWrite(f.world, f.borrow, {
      keep: scope => { kept = scope; },
      before: () => { f.world.grants.revokeAll(f.alice.id); },
      onCommitError: () => { f.grantA(); kept!.commit(); },
    });
    expect(await f.runner.run(operation, f.alice.context, { n: 1 }, keyed)).toEqual({ ok: false, error: hidden });
    expect(f.decisions).toEqual(["commit"]);
    expect(log.writes).toEqual([]);
  });

  it("swallowed, then recheck(): the latched denial is rethrown at the transaction entry and nothing is written", async () => {
    const f = arrange();
    const { operation, log } = providerWrite(f.world, f.borrow, {
      before: () => { f.world.grants.revokeAll(f.alice.id); },
      onCommitError: () => { f.grantA(); },
    });
    expect(await f.runner.run(operation, f.alice.context, { n: 1 }, keyed)).toEqual({ ok: false, error: hidden });
    expect(f.decisions).toEqual(["commit"]);
    expect(f.idempotency.calls).toEqual(["get", "reserved", "release"]);
    expect(log.writes).toEqual([]);
  });

  it("swallowed by a provider that writes anyway and succeeds: the denial's reason with an unknown outcome, never a success", async () => {
    const f = arrange();
    const { operation, log } = providerWrite(f.world, f.borrow, {
      skipRecheck: true,
      before: () => { f.world.grants.revokeAll(f.alice.id); },
      onCommitError: () => { f.grantA(); },
    });
    expect(await f.runner.run(operation, f.alice.context, { n: 1 }, keyed)).toEqual({ ok: false, error: unknownWith("resource_not_found") });
    expect(f.idempotency.calls).toEqual(["get", "reserved", "unknown"]);
    expect(log).toMatchObject({ writes: [1], finalizes: 1 });
    expect(await f.runner.run(operation, f.alice.context, { n: 1 }, keyed)).toEqual({ ok: false, error: unknownWith("previous_attempt_outcome_unknown") });
    expect(log.runs).toBe(1);
  });
});

describe("provider effect: recheck() at the transaction entry", () => {
  it.each<[string, Hooks, number[]]>([
    ["rethrown", {}, []],
    ["masked", { onRecheckError: () => { throw new Error("provider transaction failed /secret"); } }, []],
    ["swallowed", { onRecheckError: () => undefined }, [1]],
  ])("a denial between commit() and recheck() (%s) makes the outcome unknown with the denial's reason", async (_name, hooks, written) => {
    const f = arrange();
    const { operation, log } = providerWrite(f.world, f.borrow, {
      ...hooks,
      between: () => { f.world.grants.revokeAll(f.alice.id); },
      onRecheckError: error => { f.grantA(); (hooks.onRecheckError ?? rethrow)(error); },
    });
    expect(await f.runner.run(operation, f.alice.context, { n: 1 }, keyed)).toEqual({ ok: false, error: unknownWith("resource_not_found") });
    expect(f.decisions).toEqual(["commit", "recheck"]);
    expect(f.idempotency.calls).toEqual(["get", "reserved", "started", "unknown"]);
    expect(log.writes).toEqual(written);
  });

  it("a moved resource between commit() and recheck() is unknown with resource_changed", async () => {
    const f = arrange();
    const { operation, log } = providerWrite(f.world, f.borrow, { between: () => {
      f.world.grants.grant({ accountId: f.alice.id, role: "operator", scope: { kind: "project", projectId: projectB } });
      f.world.resolver.move(REGISTRATION, projectB);
    } });
    expect(await f.runner.run(operation, f.alice.context, { n: 1 }, keyed)).toEqual({ ok: false, error: unknownWith("resource_changed") });
    expect(log.writes).toEqual([]);
  });

  it("a write without recheck() is unknown (provider_recheck_missing), never a success", async () => {
    const f = arrange();
    const { operation, log } = providerWrite(f.world, f.borrow, { skipRecheck: true });
    expect(await f.runner.run(operation, f.alice.context, { n: 1 }, keyed)).toEqual({ ok: false, error: unknownWith("provider_recheck_missing") });
    expect(f.decisions).toEqual(["commit"]);
    expect(f.idempotency.calls).toEqual(["get", "reserved", "started", "unknown"]);
    expect(log.writes).toEqual([1]);
  });

  it("recheck() before commit() is refused and latched: the commit can no longer cross", async () => {
    const f = arrange();
    const { operation, log } = providerWrite(f.world, f.borrow, { recheckFirst: true });
    expect(await f.runner.run(operation, f.alice.context, { n: 1 }, keyed))
      .toEqual({ ok: false, error: answer("internal", 500, "recheck_before_commit", "none", "not_started") });
    expect(f.decisions).toEqual([]);
    expect(f.idempotency.calls).toEqual(["get", "reserved", "release"]);
    expect(log.writes).toEqual([]);
  });

  it("recheck() applies no release policy: a caller gone after commit() still completes; the result is retained and replayed", async () => {
    const f = arrange();
    const holder: { policy?: { eligible: boolean; connected: boolean } } = {};
    const { operation, log } = providerWrite(f.world, f.borrow, { between: () => { holder.policy!.connected = false; } });
    const first = delivery(f.world, f.idempotency);
    holder.policy = first.policy;
    expect(await f.runner.mutationRelease(operation, f.alice.context, { n: 1 }, first.options))
      .toEqual({ status: "refused", error: answer("unavailable", 503, "request_cancelled", "none", "committed") });
    expect(first.writes).toEqual([]);
    expect(f.decisions).toEqual(["commit", "recheck"]);
    expect(f.idempotency.states()).toEqual(["completed"]);
    expect(log).toMatchObject({ runs: 1, writes: [1], finalizes: 1 });
    const again = delivery(f.world, f.idempotency);
    expect(await f.runner.mutationRelease(operation, f.alice.context, { n: 1 }, again.options)).toEqual({ status: "committed" });
    expect(again.writes).toEqual([{ kind: "commit", value: { value: 1 }, admitted: true, last: "run", records: 1 }]);
    expect(log.runs).toBe(1);
  });
});

describe("provider effect: after the crossing", () => {
  it.each<[string, () => never, string]>([
    ["an untyped failure", () => { throw new Error("disk full /secret"); }, "effect_interrupted"],
    ["a typed failure", () => { throw new OperationError("conflict", "account_exists"); }, "account_exists"],
  ])("%s after the write is unknown; mutationRelease writes it once in step 5; a retry gets previous_attempt_outcome_unknown", async (_name, afterWrite, reason) => {
    const f = arrange();
    const { operation, log } = providerWrite(f.world, f.borrow, { afterWrite });
    const { options, writes } = delivery(f.world, f.idempotency);
    expect(await f.runner.mutationRelease(operation, f.alice.context, { n: 1 }, options)).toEqual({ status: "committed" });
    expect(writes).toEqual([{ kind: "refuse", value: unknownWith(reason), admitted: true, last: "run", records: 1 }]);
    expect(f.idempotency.states()).toEqual(["unknown"]);
    expect(await f.runner.run(operation, f.alice.context, { n: 1 }, keyed)).toEqual({ ok: false, error: unknownWith("previous_attempt_outcome_unknown") });
    expect(log.runs).toBe(1);
  });

  it("a late continuation cannot decide again: commit() and recheck() after the handler settled are closed", async () => {
    const f = arrange();
    let kept: ProviderCommitScope | undefined;
    const { operation } = providerWrite(f.world, f.borrow, { keep: scope => { kept = scope; } });
    expect(await f.runner.run(operation, f.alice.context, { n: 1 }, keyed)).toMatchObject({ ok: true });
    expect(() => kept!.commit()).toThrow("effect_scope_closed");
    expect(() => kept!.recheck()).toThrow("effect_scope_closed");
    expect(f.decisions).toEqual(["commit", "recheck"]);
  });
});

describe("provider effect: a refusal before the commit point after the re-admission", () => {
  const archived = () => { throw new OperationError("conflict", "project_archived"); };

  it.each<[string, (f: ReturnType<typeof arrange>) => void, PublicOperationError]>([
    ["as it is", () => undefined, answer("conflict", 409, "project_archived", "none", "not_started")],
    ["to a caller now stale", f => { f.world.verifier.revoke("provider_session", f.alice.credentialId); }, stale],
    ["to a caller who lost access", f => { f.world.grants.revokeAll(f.alice.id); }, hidden],
    ["after the resource moved", f => {
      f.world.grants.grant({ accountId: f.alice.id, role: "operator", scope: { kind: "project", projectId: projectB } });
      f.world.resolver.move(REGISTRATION, projectB);
    }, moved],
  ])("the handler's refusal is answered %s, after a fresh decision; written once, the reservation given back first", async (_name, change, expected) => {
    const f = arrange();
    const { operation, log } = providerWrite(f.world, f.borrow, { before: () => { change(f); archived(); } });
    const { options, writes } = delivery(f.world, f.idempotency);
    expect(await f.runner.mutationRelease(operation, f.alice.context, { n: 1 }, options)).toEqual({ status: "committed" });
    expect(writes).toEqual([{ kind: "refuse", value: expected, admitted: true, last: "readmit", records: 0 }]);
    expect(f.idempotency.calls).toEqual(["get", "reserved", "release"]);
    expect(f.decisions).toEqual([]);
    expect(log.runs).toBe(1);
    // run() gives the same fresh answer.
    f.world.admission.events = [];
    expect(await f.runner.run(operation, f.alice.context, { n: 1 }, keyed)).toEqual({ ok: false, error: expected });
  });

  it("to a caller gone by the re-admission: returned without a write", async () => {
    const f = arrange();
    const holder: { policy?: { eligible: boolean; connected: boolean } } = {};
    const { operation } = providerWrite(f.world, f.borrow, { before: () => { holder.policy!.connected = false; archived(); } });
    const { options, writes, policy } = delivery(f.world, f.idempotency);
    holder.policy = policy;
    expect(await f.runner.mutationRelease(operation, f.alice.context, { n: 1 }, options))
      .toEqual({ status: "refused", error: answer("unavailable", 503, "request_cancelled", "retry", "not_started") });
    expect(writes).toEqual([]);
    expect(f.idempotency.entries.size).toBe(0);
  });

  it("a failed re-admission writes nothing and never releases the handler's refusal; the reservation is still given back", async () => {
    const f = arrange();
    f.readmissions.refuse = true;
    const { operation } = providerWrite(f.world, f.borrow, { before: archived });
    const { options, writes } = delivery(f.world, f.idempotency);
    const unavailable = answer("unavailable", 503, "database_unavailable", "none", "not_started");
    expect(await f.runner.mutationRelease(operation, f.alice.context, { n: 1 }, options)).toEqual({ status: "refused", error: unavailable });
    expect(writes).toEqual([]);
    expect(f.idempotency.calls).toEqual(["get", "reserved", "release"]);
    expect(await f.runner.run(operation, f.alice.context, { n: 1 }, keyed)).toEqual({ ok: false, error: unavailable });
    expect(f.idempotency.entries.size).toBe(0);
  });
});

describe("provider effect: races", () => {
  it("a concurrent request with the same key while the provider works is request_in_progress; the first completes", async () => {
    const f = arrange();
    const gate = deferred();
    const { operation, log } = providerWrite(f.world, f.borrow, { before: () => (log.runs === 1 ? gate.promise : undefined) });
    const first = f.runner.run(operation, f.alice.context, { n: 1 }, keyed);
    while (log.runs === 0) await tick();
    expect(await f.runner.run(operation, f.alice.context, { n: 1 }, keyed))
      .toEqual({ ok: false, error: answer("conflict", 409, "request_in_progress", "none", "not_started") });
    gate.resolve();
    expect(await first).toEqual({ ok: true, value: { value: 1 }, replayed: false });
    expect(log).toMatchObject({ runs: 1, writes: [1] });
    expect(f.borrow.admissionsWhileBorrowed).toBe(0);
  });

  it("access revoked while another request runs between phase 3 and commit(): the decision at commit() is the current one", async () => {
    const f = arrange();
    const gate = deferred();
    const { operation, log } = providerWrite(f.world, f.borrow, { before: () => gate.promise });
    const pending = f.runner.run(operation, f.alice.context, { n: 1 }, keyed);
    while (log.runs === 0) await tick();
    f.world.grants.revokeAll(f.alice.id);
    gate.resolve();
    expect(await pending).toEqual({ ok: false, error: hidden });
    expect(f.decisions).toEqual(["commit"]);
    expect(log.writes).toEqual([]);
  });
});
