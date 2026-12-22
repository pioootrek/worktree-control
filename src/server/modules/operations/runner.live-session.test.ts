import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { AccountId, ListenerKind } from "@/shared/contracts/operations";
import type { AuthenticationContext } from "./authentication-context";
import type { CoordinationSessionRef } from "./coordination-binding";
import { OperationRegistry, type AdmittedCommitScope, type IdleCommitScope, type MutationOperation, type ReadOperation } from "./operation";
import { A, createWorld, credentialSession, FIXTURE_FINGERPRINT_KEY, MemoryIdempotency, presented } from "./operations-fixture";
import { canonicalJson } from "./release";
import { frozenOperationRequirement, onProject, type OperationRequirement } from "./requirements";
import { OperationRunner, type OperationRuntime } from "./runner";
import { answer, projectA, recordingDelivery, REGISTRATION, type WriteInput, type WriteResult } from "./runner-fixture";

/**
 * D3-4 decisions L5 and L6: the sealed `liveSession` requirement flag and the
 * session-bound fingerprint, on test-local operation definitions.
 *
 * - Every decision point that prepares (first admission, the recheck between
 *   steps, a buffered release, the replay of a retained result) refuses a
 *   request without a coordination session as
 *   `unauthenticated`/`coordination_session_required`, after the authority
 *   revalidation and the release policy and before the grants, any
 *   resolution and any record lookup. `reads.grants`, the resolver's
 *   `resolveCalls` and the store's `calls` show nothing was read.
 * - A session that is no longer what the credential carries keeps the
 *   revalidation's own refusal.
 * - A keyed request of such an operation binds its fingerprint to the full
 *   session reference: another session of the same principal under the same
 *   key is `conflict`/`idempotency_conflict`, the same session replays.
 * - Later decision points are reached by giving a test-local requirement the
 *   flag between phases (`requirement.liveSession = true`): the runner reads
 *   it at every phase, so the check of that phase is what refuses.
 */

type Value = { value: number };
type Write = MutationOperation<WriteInput, WriteResult, Value>;
const REQUIRED = answer("unauthenticated", 401, "coordination_session_required", "reauthenticate", "not_started");
const keyed = (idempotencyKey = "k-1") => ({ idempotencyKey });

function setup() {
  const world = createWorld();
  world.resolver.addProject(projectA).put(REGISTRATION, projectA);
  const idempotency = new MemoryIdempotency();
  const reads = { grants: 0 };
  const base = world.runtime({ idempotency });
  const runtime: OperationRuntime = { ...base, grants: () => { reads.grants++; return base.grants(); } };
  const runner = new OperationRunner(runtime);
  const grant = (accountId: AccountId) => world.grants.grant({ accountId, role: "operator", scope: { kind: "project", projectId: projectA } });
  const api = (secret: string): AuthenticationContext => world.boundary("better-auth", "api").mint(presented({ providerSession: { secret }, browserHeaders: true }));
  const alice = world.human("alice");
  grant(alice.id);
  /** Another credential of alice's account with its own coordination session: the same principal, another session. */
  const aliceAgain = () => {
    const credentialId = "provider-alice-2";
    const session = credentialSession("session-alice-2", "provider_session", credentialId);
    world.verifier.register("cookie-alice-2", "provider_session", credentialId, { kind: "human", accountId: alice.id },
      { evidence: { authenticatedAt: world.clock.now - 1_000 }, session });
    return { session, context: api("cookie-alice-2") };
  };
  /** A human whose credential carries no coordination session. */
  const sessionless = (name: string) => {
    const id = A(name);
    world.grants.account(id, "human");
    grant(id);
    world.verifier.register(`cookie-${name}`, "provider_session", `provider-${name}`, { kind: "human", accountId: id },
      { evidence: { authenticatedAt: world.clock.now - 1_000 } });
    return { id, credentialId: `provider-${name}`, context: api(`cookie-${name}`) };
  };
  /** An installation token without a coordination session (token mode, API listener). */
  const bareInstallation = () => {
    world.verifier.register("wsi-bare", "installation_token", "installation-bare", { kind: "installation" });
    return world.boundary("token", "api").mint(presented({ bearers: [{ class: "installation_token", secret: "wsi-bare" }] }));
  };
  /** Grants reads, resolutions and store calls so far. */
  const marks = () => ({ grants: reads.grants, resolves: world.resolver.resolveCalls, store: idempotency.calls.length });
  return { world, idempotency, reads, runner, alice, aliceAgain, sessionless, bareInstallation, marks };
}

/** An admitted write with a declared commit point; `transitions` declares the registration slot and reports it unchanged. */
function write(requirement: OperationRequirement, options: { transitions?: boolean } = {}) {
  const log = { effects: 0 };
  const operation: Write = {
    id: "fixture.live_write", kind: "mutation", requirement,
    excludedListeners: ["worker", "offline"],
    parse: raw => {
      const n = (raw as { n?: unknown } | null)?.n;
      if (typeof n !== "number") throw new Error("n must be a number");
      return { n };
    },
    resources: () => ({ registration: { ...REGISTRATION } }),
    ...(options.transitions ? { transitions: ["registration"] } : {}),
    effect: { mode: "admitted", commitPoint: "declared", run: (value: WriteInput, scope: AdmittedCommitScope) => {
      log.effects++;
      scope.commit();
      if (options.transitions) scope.transition("registration", { kind: "unchanged" });
      return { n: value.n, projectId: scope.resources.registration.projectId };
    } },
    retain: true, publicKeys: ["value"],
    project: result => ({ value: result.n }),
  };
  return { operation, log };
}

const flagged = (): OperationRequirement => ({ require: onProject("runtime:control", "registration"), liveSession: true });
const plain = (): OperationRequirement => ({ require: onProject("runtime:control", "registration") });

describe("liveSession: the requirement grammar and the registry", () => {
  it("is a sealed flag: true is kept and frozen, absence (omitted or undefined) adds nothing, anything else is refused", () => {
    const require = onProject("runtime:control", "registration");
    const sealed = frozenOperationRequirement({ require, liveSession: true });
    expect(sealed).toEqual({ require, liveSession: true });
    expect(Object.isFrozen(sealed)).toBe(true);
    expect(Object.keys(frozenOperationRequirement({ require }))).toEqual(["require"]);
    // An explicit `undefined` is an absent flag, exactly like omission: no key, and no listener exclusion needed.
    const unset = frozenOperationRequirement({ require, liveSession: undefined });
    expect(Object.keys(unset)).toEqual(["require"]);
    expect(unset).toStrictEqual(frozenOperationRequirement({ require }));
    const { operation: unflagged } = write({ require, liveSession: undefined });
    expect(() => new OperationRegistry().register({ ...unflagged, excludedListeners: undefined })).not.toThrow();
    expect(frozenOperationRequirement({ require, agents: false, freshLogin: true, liveSession: true })).toEqual({ require, agents: false, freshLogin: true, liveSession: true });
    for (const value of [false, "true", 1, null, {}]) {
      expect(() => frozenOperationRequirement({ require, liveSession: value }), String(value)).toThrow(TypeError);
    }
  });

  it.each<[string, readonly ListenerKind[] | undefined]>([
    ["no exclusion", undefined], ["an empty exclusion", []], ["only the worker excluded", ["worker"]],
    ["only offline excluded", ["offline"]], ["MCP excluded", ["mcp"]], ["MCP and the worker excluded", ["mcp", "worker"]],
  ])("refuses to register a live-session operation with %s", (_name, excludedListeners) => {
    const { operation } = write(flagged());
    expect(() => new OperationRegistry().register({ ...operation, excludedListeners })).toThrow(TypeError);
    const read: ReadOperation<object, object, object> = {
      id: "fixture.live_read", kind: "read", requirement: flagged(), excludedListeners,
      parse: () => ({}), resources: () => ({ registration: { ...REGISTRATION } }), read: () => ({}), publicKeys: [], project: () => ({}),
    };
    expect(() => new OperationRegistry().register(read)).toThrow(TypeError);
  });

  it.each<[string, readonly ListenerKind[]]>([
    ["worker, offline", ["worker", "offline"]], ["offline, worker", ["offline", "worker"]], ["mcp, worker, offline", ["mcp", "worker", "offline"]],
  ])("registers a live-session operation that excludes the worker and offline listeners (%s)", (_name, excludedListeners) => {
    const registry = new OperationRegistry();
    const { operation } = write(flagged());
    const registered = registry.register({ ...operation, excludedListeners });
    expect(registered.requirement).toEqual({ require: onProject("runtime:control", "registration"), liveSession: true });
    expect(Object.isFrozen(registered.requirement)).toBe(true);
    expect(registry.availableOn(operation.id, "worker")).toBe(false);
    expect(registry.availableOn(operation.id, "offline")).toBe(false);
    expect(registry.availableOn(operation.id, "unix")).toBe(true);
  });

  it("leaves an operation without the flag registrable on every listener", () => {
    const registry = new OperationRegistry();
    const { operation } = write(plain());
    const registered = registry.register({ ...operation, excludedListeners: undefined });
    expect(Object.keys(registered.requirement)).toEqual(["require"]);
    expect(registry.idsOn("worker")).toEqual([operation.id]);
    expect(registry.idsOn("offline")).toEqual([operation.id]);
  });
});

describe("liveSession: first admission", () => {
  it.each<[string, (state: ReturnType<typeof setup>) => AuthenticationContext]>([
    ["a human without a session", state => state.sessionless("bob").context],
    ["the unix operator, which presents none (full authority is not exempt)", state => state.world.operator()],
    ["an installation token without a session", state => state.bareInstallation()],
  ])("refuses %s before the grants, any resolution or record lookup", async (_name, contextOf) => {
    const state = setup();
    const { runner, marks } = state;
    const context = contextOf(state);
    const { operation, log } = write(flagged());
    const before = marks();
    expect(await runner.run(operation, context, { n: 1 }, keyed())).toEqual({ ok: false, error: REQUIRED });
    expect(marks()).toEqual(before);
    expect(log.effects).toBe(0);
    expect(state.idempotency.entries.size).toBe(0);
  });

  it("refuses a read without a session the same way, with no effect state", async () => {
    const { runner, sessionless, marks } = setup();
    const read: ReadOperation<object, object, object> = {
      id: "fixture.live_read", kind: "read", requirement: flagged(),
      parse: () => ({}), resources: () => ({ registration: { ...REGISTRATION } }), read: () => ({}), publicKeys: [], project: () => ({}),
    };
    const before = marks();
    expect(await runner.run(read, sessionless("bob").context, {})).toEqual({ ok: false, error: { ...REQUIRED, effect: null } });
    expect(marks()).toEqual(before);
  });

  it("with transitions declared, refuses before the record lookup that precedes the resolution", async () => {
    const { runner, sessionless, marks, idempotency } = setup();
    const { operation } = write(flagged(), { transitions: true });
    const before = marks();
    expect(await runner.run(operation, sessionless("bob").context, { n: 1 }, keyed())).toEqual({ ok: false, error: REQUIRED });
    expect(marks()).toEqual(before);
    expect(idempotency.calls).toEqual([]);
  });

  it("keeps the precedence of an input refusal, found before any admission", async () => {
    const { runner, sessionless } = setup();
    const { operation } = write(flagged());
    expect(await runner.run(operation, sessionless("bob").context, { n: "one" }, keyed()))
      .toEqual({ ok: false, error: answer("invalid_request", 400, "invalid_input", "none", "not_started") });
  });

  it("follows the release policy: a request no longer eligible gets the policy's refusal, unwritten", async () => {
    const { world, runner, sessionless, marks } = setup();
    const { operation } = write(flagged());
    const { options, writes } = recordingDelivery<Value>(world, { ...keyed(), eligible: () => false });
    const before = marks();
    expect(await runner.mutationRelease(operation, sessionless("bob").context, { n: 1 }, options))
      .toEqual({ status: "refused", error: answer("unavailable", 503, "release_not_eligible", "none", "not_started") });
    expect(writes).toEqual([]);
    expect(marks()).toEqual(before);
  });

  it("a delivery writes the refusal inside the first admitted phase", async () => {
    const { world, runner, sessionless, marks } = setup();
    const { operation, log } = write(flagged());
    const { options, writes } = recordingDelivery<Value>(world, keyed());
    const before = marks();
    expect(await runner.mutationRelease(operation, sessionless("bob").context, { n: 1 }, options)).toEqual({ status: "committed" });
    expect(writes).toEqual([{ kind: "refuse", value: REQUIRED, admitted: true, admission: 1 }]);
    expect(marks()).toEqual(before);
    expect(log.effects).toBe(0);
  });

  it.each<[string, (state: ReturnType<typeof setup>) => void, string]>([
    ["the credential is revoked", ({ world, alice }) => world.verifier.revoke("provider_session", alice.credentialId), "credential_no_longer_valid"],
    ["the credential no longer carries the session", ({ world, alice }) => world.verifier.update("provider_session", alice.credentialId,
      current => ({ ...current, coordinationSession: null })), "coordination_session_changed"],
    ["the credential carries another session", ({ world, alice }) => world.verifier.update("provider_session", alice.credentialId,
      current => ({ ...current, coordinationSession: credentialSession("session-other", "provider_session", alice.credentialId) })), "coordination_session_changed"],
  ])("keeps the revalidation's own refusal when %s", async (_name, change, reason) => {
    const state = setup();
    const { runner, alice } = state;
    const { operation, log } = write(flagged());
    change(state);
    expect(await runner.run(operation, alice.context, { n: 1 }, keyed()))
      .toEqual({ ok: false, error: answer("unauthenticated", 401, reason, "reauthenticate", "not_started") });
    expect(log.effects).toBe(0);
  });

  it("runs for a caller with a live session", async () => {
    const { runner, alice, idempotency } = setup();
    const { operation, log } = write(flagged());
    expect(await runner.run(operation, alice.context, { n: 1 }, keyed())).toEqual({ ok: true, value: { value: 1 }, replayed: false });
    expect(log.effects).toBe(1);
    expect(idempotency.states()).toEqual(["completed"]);
  });

  it("leaves an operation without the flag unchanged, with and without a session", async () => {
    const { runner, alice, sessionless } = setup();
    const { operation, log } = write(plain());
    expect(await runner.run(operation, sessionless("bob").context, { n: 1 })).toEqual({ ok: true, value: { value: 1 }, replayed: false });
    expect(await runner.run(operation, alice.context, { n: 2 })).toEqual({ ok: true, value: { value: 2 }, replayed: false });
    expect(log.effects).toBe(2);
  });
});

describe("liveSession: later decision points", () => {
  it("the recheck between the steps of an idle effect refuses before the grants or any resolution; the first step stays committed", async () => {
    const { runner, sessionless, marks } = setup();
    const requirement = plain();
    const seen: { before: ReturnType<typeof marks> | null; steps: string[] } = { before: null, steps: [] };
    const operation: MutationOperation<WriteInput, WriteResult, Value> = {
      id: "fixture.live_steps", kind: "mutation", requirement,
      parse: raw => ({ n: Number((raw as WriteInput).n) }),
      resources: () => ({ registration: { ...REGISTRATION } }),
      effect: { mode: "idle", commitPoint: "declared", async run(value: WriteInput, scope: IdleCommitScope) {
        await scope.commit();
        seen.steps.push("first");
        requirement.liveSession = true;
        seen.before = marks();
        await scope.recheck();
        seen.steps.push("second");
        return { n: value.n, projectId: null };
      } },
      publicKeys: ["value"], project: result => ({ value: result.n }),
    };
    expect(await runner.run(operation, sessionless("bob").context, { n: 1 }))
      .toEqual({ ok: false, error: answer("unauthenticated", 401, "coordination_session_required", "none", "committed") });
    expect(seen.steps).toEqual(["first"]);
    // Neither the recheck nor the release after it read the grants or resolved anything.
    expect(marks()).toEqual(seen.before);
  });

  it("the final phase of a buffered release refuses after a committed effect, written once, before the grants or any resolution", async () => {
    const { world, runner, sessionless, marks, idempotency } = setup();
    const requirement = plain();
    const { operation, log } = write(requirement);
    const seen: { before: ReturnType<typeof marks> | null } = { before: null };
    const stage = async () => { requirement.liveSession = true; seen.before = marks(); };
    const { options, writes } = recordingDelivery<Value>(world, { ...keyed(), stage });
    expect(await runner.mutationRelease(operation, sessionless("bob").context, { n: 1 }, options)).toEqual({ status: "committed" });
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ kind: "refuse", admitted: true, value: answer("unauthenticated", 401, "coordination_session_required", "none", "committed") });
    expect(marks()).toEqual(seen.before);
    expect(log.effects).toBe(1);
    expect(idempotency.states()).toEqual(["completed"]);
  });

  it.each([false, true])("a replay of a retained result refuses before the record lookup (transitions: %s)", async transitions => {
    const { runner, sessionless, marks, idempotency } = setup();
    const bob = sessionless("bob");
    const requirement = plain();
    const { operation, log } = write(requirement, { transitions });
    expect(await runner.run(operation, bob.context, { n: 1 }, keyed())).toEqual({ ok: true, value: { value: 1 }, replayed: false });
    requirement.liveSession = true;
    idempotency.calls.length = 0;
    const before = marks();
    expect(await runner.run(operation, bob.context, { n: 1 }, keyed())).toEqual({ ok: false, error: REQUIRED });
    expect(idempotency.calls).toEqual([]);
    expect(marks()).toEqual(before);
    expect(log.effects).toBe(1);
    expect(idempotency.states()).toEqual(["completed"]);
  });

  it("the final phase of a buffered replay refuses before the grants or any resolution", async () => {
    const { world, runner, sessionless, marks } = setup();
    const bob = sessionless("bob");
    const requirement = plain();
    const { operation, log } = write(requirement);
    expect(await runner.run(operation, bob.context, { n: 1 }, keyed())).toEqual({ ok: true, value: { value: 1 }, replayed: false });
    const seen: { before: ReturnType<typeof marks> | null } = { before: null };
    const stage = async () => { requirement.liveSession = true; seen.before = marks(); };
    const { options, writes } = recordingDelivery<Value>(world, { ...keyed(), stage });
    expect(await runner.mutationRelease(operation, bob.context, { n: 1 }, options)).toEqual({ status: "committed" });
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ kind: "refuse", admitted: true, value: { category: "unauthenticated", reason: "coordination_session_required", effect: "not_started" } });
    expect(marks()).toEqual(seen.before);
    expect(log.effects).toBe(1);
  });
});

describe("liveSession: the session-bound fingerprint (decision L6)", () => {
  /**
   * The fingerprint the runner stores for a keyed live-session request,
   * computed independently from its definition: the keyed digest of the
   * input's keyed digest (operation ID and canonical input) and the
   * domain-tagged session reference.
   */
  const digest = (operationId: string, text: string) =>
    `hmac-sha256:v1:${createHmac("sha256", FIXTURE_FINGERPRINT_KEY).update(operationId, "utf8").update("\u0000", "utf8").update(text, "utf8").digest("hex")}`;
  const sessionPrint = (operationId: string, raw: unknown, session: CoordinationSessionRef) => digest(operationId,
    `${digest(operationId, canonicalJson(raw))}\u0000${canonicalJson(["live-session-v1", session.id, session.generation, { ...session.binding }])}`);
  type Pair = (state: ReturnType<typeof setup>) => {
    first: AuthenticationContext; second: AuthenticationContext; firstSession: CoordinationSessionRef; secondSession: CoordinationSessionRef;
  };
  const pairs: [string, Pair][] = [
    ["two sessions of one account", state => {
      const again = state.aliceAgain();
      return { first: state.alice.context, second: again.context, firstSession: state.alice.session, secondSession: again.session };
    }],
    ["two installation tokens, which share the installation principal", state => {
      const one = state.world.installation("api"), two = state.world.installation("api");
      return { first: one.context, second: two.context, firstSession: one.session, secondSession: two.session };
    }],
  ];
  const cases: [string, boolean, Pair][] = pairs.flatMap(([name, pair]) => [false, true].map((transitions): [string, boolean, Pair] => [name, transitions, pair]));

  it.each(cases)("%s under one key: the other session is an idempotency conflict, the same session replays (transitions: %s)", async (_name, transitions, pair) => {
    const state = setup();
    const { runner, idempotency } = state;
    const { first, second, firstSession, secondSession } = pair(state);
    const { operation, log } = write(flagged(), { transitions });
    expect(await runner.run(operation, first, { n: 1 }, keyed())).toEqual({ ok: true, value: { value: 1 }, replayed: false });
    const [[storeKey, stored]] = [...idempotency.entries];
    // The first reservation keeps the digest bound to the first session's reference, not the second's (same input,
    // principal and key), and the fingerprint field carries no session identifier in clear.
    expect(stored.fingerprint).toBe(sessionPrint(operation.id, { n: 1 }, firstSession));
    expect(stored.fingerprint).not.toBe(sessionPrint(operation.id, { n: 1 }, secondSession));
    expect(stored.fingerprint).toMatch(/^hmac-sha256:v1:[0-9a-f]{64}$/);
    for (const session of [firstSession, secondSession]) {
      expect(stored.fingerprint).not.toContain(session.id);
      if (session.binding.kind === "credential") expect(stored.fingerprint).not.toContain(session.binding.credentialId);
    }
    expect(await runner.run(operation, second, { n: 1 }, keyed()))
      .toEqual({ ok: false, error: answer("conflict", 409, "idempotency_conflict", "none", "not_started") });
    // The first session's record is untouched and still replays for it alone.
    expect(idempotency.entries.size).toBe(1);
    expect(idempotency.entries.get(storeKey)).toEqual(stored);
    expect(await runner.run(operation, first, { n: 1 }, keyed())).toEqual({ ok: true, value: { value: 1 }, replayed: true });
    expect(log.effects).toBe(1);
    // A fresh key from the second session runs normally; another input under a used key stays a conflict.
    expect(await runner.run(operation, second, { n: 1 }, keyed("k-2"))).toEqual({ ok: true, value: { value: 1 }, replayed: false });
    expect(await runner.run(operation, first, { n: 2 }, keyed()))
      .toEqual({ ok: false, error: answer("conflict", 409, "idempotency_conflict", "none", "not_started") });
    expect(log.effects).toBe(2);
  });

  it("keeps the key namespace: the flag binds the fingerprint, not the store key", async () => {
    const state = setup();
    const { runner, idempotency, alice } = state;
    const { operation } = write(flagged());
    expect(await runner.run(operation, alice.context, { n: 1 }, keyed())).toEqual({ ok: true, value: { value: 1 }, replayed: false });
    expect(await runner.run(operation, state.aliceAgain().context, { n: 1 }, keyed())).toMatchObject({ ok: false, error: { reason: "idempotency_conflict" } });
    expect([...idempotency.entries.keys()]).toEqual([JSON.stringify([operation.id, `account:${alice.id}`, "k-1"])]);
  });

  it("an operation without the flag keeps one fingerprint per principal: another session of the same account replays", async () => {
    const state = setup();
    const { runner } = state;
    const { operation, log } = write(plain());
    expect(await runner.run(operation, state.alice.context, { n: 1 }, keyed())).toEqual({ ok: true, value: { value: 1 }, replayed: false });
    expect(await runner.run(operation, state.aliceAgain().context, { n: 1 }, keyed())).toEqual({ ok: true, value: { value: 1 }, replayed: true });
    expect(log.effects).toBe(1);
  });

  it("the same input and key give different fingerprints with and without the flag, so neither record is adopted by the other", async () => {
    const state = setup();
    const { runner, idempotency, alice } = state;
    const requirement = plain();
    const { operation, log } = write(requirement);
    expect(await runner.run(operation, alice.context, { n: 1 }, keyed())).toEqual({ ok: true, value: { value: 1 }, replayed: false });
    requirement.liveSession = true;
    expect(await runner.run(operation, alice.context, { n: 1 }, keyed()))
      .toEqual({ ok: false, error: answer("conflict", 409, "idempotency_conflict", "none", "not_started") });
    expect(log.effects).toBe(1);
    expect(idempotency.states()).toEqual(["completed"]);
  });
});
