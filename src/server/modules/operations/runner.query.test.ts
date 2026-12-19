import { describe, expect, it, vi } from "vitest";
import type { ProjectId } from "@/shared/contracts/operations";
import { OperationError } from "./errors";
import { OperationRegistry, type QueryOperation, type StreamOperation } from "./operation";
import { admissionRefusal, createWorld, P } from "./operations-fixture";
import { onProject } from "./requirements";
import { OperationRunner, type RunOptions, type StreamItem } from "./runner";
import { collect, deferred, gatedAdmission, tick, unhandledDuring } from "./runner-fixture";

/**
 * Kind `query` and bounded one-event waits (`29cf8fa5` delta 1, review
 * `ce8aa214` F1): asynchronous work runs outside admission between an
 * admitted authorization and a fresh decision before release.
 */
const projectA = P("project-a");
const projectB = P("project-b");
const REG = { kind: "registration" as const, id: "reg-1" };

function world() {
  const fixture = createWorld();
  fixture.resolver.addProject(projectA).addProject(projectB).put(REG, projectA);
  const alice = fixture.human("alice");
  fixture.grants.grant({ accountId: alice.id, role: "reader", scope: { kind: "project", projectId: projectA } });
  return { world: fixture, alice };
}

interface Worktrees { projectId: ProjectId | null; paths: string[]; secretToken: string }
type WorktreeQuery = QueryOperation<{ registrationId: string }, Worktrees, { projectId: ProjectId | null; paths: string[] }, { projectId: ProjectId | null }>;

/** `project.worktrees`: discovery runs outside admission. */
function worktrees(fixture: ReturnType<typeof createWorld>, work: (signal: AbortSignal) => Promise<void> = async () => undefined) {
  const log = { plans: 0, works: 0, admittedDuringWork: [] as boolean[], signals: [] as AbortSignal[], projected: 0 };
  const operation: WorktreeQuery = {
    id: "fixture.project_worktrees", kind: "query",
    requirement: { require: onProject("project:read", "registration") },
    parse: raw => ({ registrationId: String((raw as { registrationId: string }).registrationId) }),
    resources: input => ({ registration: { kind: "registration", id: input.registrationId } }),
    plan(_input, scope) { log.plans++; return { projectId: scope.resources.registration.projectId }; },
    async work(plan, signal) {
      log.works++;
      log.signals.push(signal);
      log.admittedDuringWork.push(fixture.admission.admitted);
      await work(signal);
      return { projectId: plan.projectId, paths: ["/w/main"], secretToken: "discovery-secret" };
    },
    publicKeys: ["projectId", "paths"],
    project: result => { log.projected++; return { projectId: result.projectId, paths: result.paths }; },
  };
  return { operation, log };
}

const notFound = { category: "not_found", status: 404, reason: "resource_not_found", retry: "none", effect: null };

describe("query", () => {
  it("authorizes, works outside admission, decides again and releases", async () => {
    const { world: fixture, alice } = world();
    const { operation, log } = worktrees(fixture);
    const result = await new OperationRunner(fixture.runtime()).run(operation, alice.context, { registrationId: REG.id });
    expect(result).toEqual({ ok: true, value: { projectId: projectA, paths: ["/w/main"] }, replayed: false });
    expect(log).toMatchObject({ plans: 1, works: 1, admittedDuringWork: [false], projected: 1 });
    expect(fixture.admission.events.filter(event => event.kind === "run")).toHaveLength(2);
  });

  it("revocation during the asynchronous work releases nothing", async () => {
    for (const revoke of ["grants", "credential"] as const) {
      const { world: fixture, alice } = world();
      const { operation, log } = worktrees(fixture, async () => {
        if (revoke === "grants") fixture.grants.revokeAll(alice.id); else fixture.verifier.revoke("provider_session", alice.credentialId);
      });
      const result = await new OperationRunner(fixture.runtime()).run(operation, alice.context, { registrationId: REG.id });
      expect(result).toEqual({ ok: false, error: revoke === "grants" ? notFound
        : { category: "unauthenticated", status: 401, reason: "credential_no_longer_valid", retry: "reauthenticate", effect: null } });
      expect(log.projected).toBe(0);
      expect(JSON.stringify(result)).not.toContain("w/main");
    }
  });

  it("a resource moved during the work is resource_changed, even when still authorized", async () => {
    const { world: fixture, alice } = world();
    fixture.grants.grant({ accountId: alice.id, role: "reader", scope: { kind: "project", projectId: projectB } });
    const { operation, log } = worktrees(fixture, async () => { fixture.resolver.move(REG, projectB); });
    expect(await new OperationRunner(fixture.runtime()).run(operation, alice.context, { registrationId: REG.id }))
      .toEqual({ ok: false, error: { category: "conflict", status: 409, reason: "resource_changed", retry: "none", effect: null } });
    expect(log.projected).toBe(0);
  });

  it("a failure of the work is released only after the fresh decision", async () => {
    const { world: fixture, alice } = world();
    const { operation } = worktrees(fixture, async () => {
      fixture.grants.revokeAll(alice.id);
      throw new OperationError("unavailable", "discovery_failed");
    });
    expect(await new OperationRunner(fixture.runtime()).run(operation, alice.context, { registrationId: REG.id })).toEqual({ ok: false, error: notFound });
    const { world: other, alice: caller } = world();
    const failing = worktrees(other, async () => { throw new OperationError("unavailable", "discovery_failed"); });
    expect(await new OperationRunner(other.runtime()).run(failing.operation, caller.context, { registrationId: REG.id }))
      .toEqual({ ok: false, error: { category: "unavailable", status: 503, reason: "discovery_failed", retry: "none", effect: null } });
  });

  it("caller cancellation aborts the work, ignores its late result and releases nothing", async () => {
    const { world: fixture, alice } = world();
    const gate = deferred();
    const { operation, log } = worktrees(fixture, async () => { await gate.promise; throw new Error("late /secret"); });
    const controller = new AbortController();
    let result: unknown;
    const unhandled = await unhandledDuring(async () => {
      const pending = new OperationRunner(fixture.runtime()).run(operation, alice.context, { registrationId: REG.id }, { signal: controller.signal });
      await tick();
      controller.abort();
      result = await pending;
      gate.resolve();
    });
    expect(unhandled).toEqual([]);
    expect(result).toEqual({ ok: false, error: { category: "unavailable", status: 503, reason: "request_cancelled", retry: "retry", effect: null } });
    expect(log.signals[0].aborted).toBe(true);
    expect(log.projected).toBe(0);
  });

  it("is bounded: the work is aborted at its deadline", async () => {
    const { world: fixture, alice } = world();
    const { operation, log } = worktrees(fixture, signal => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted /secret")), { once: true });
    }));
    const timedOut = { ok: false, error: { category: "unavailable", status: 503, reason: "query_timed_out", retry: "retry", effect: null } };
    // The runtime's deadline bounds every query; an operation's own timeout can only shorten it.
    expect(await new OperationRunner(fixture.runtime({ queryDeadlineMs: 20 })).run(operation, alice.context, { registrationId: REG.id })).toEqual(timedOut);
    expect(await new OperationRunner(fixture.runtime()).run({ ...operation, timeoutMs: 20 }, alice.context, { registrationId: REG.id })).toEqual(timedOut);
    expect(await new OperationRunner(fixture.runtime({ queryDeadlineMs: 20 })).run({ ...operation, timeoutMs: 60_000 }, alice.context, { registrationId: REG.id }))
      .toEqual(timedOut);
    expect(log.works).toBe(3);
    expect(log.signals.every(signal => signal.aborted)).toBe(true);
    expect(log.projected).toBe(0);
  });

  it("masks a missing and an invisible resource identically and takes no idempotency key", async () => {
    const { world: fixture, alice } = world();
    fixture.resolver.put({ kind: "registration", id: "reg-b" }, projectB);
    const { operation, log } = worktrees(fixture);
    const runner = new OperationRunner(fixture.runtime());
    const missing = await runner.run(operation, alice.context, { registrationId: "reg-missing" });
    expect(missing).toEqual({ ok: false, error: notFound });
    expect(await runner.run(operation, alice.context, { registrationId: "reg-b" })).toEqual(missing);
    expect(log.works).toBe(0);
    expect(await runner.run(operation, alice.context, { registrationId: REG.id }, { idempotencyKey: "k-1" }))
      .toMatchObject({ ok: false, error: { category: "invalid_request", reason: "idempotency_not_supported" } });
  });

  it("registers only with plan and work and a valid timeout", () => {
    const { world: fixture } = world();
    const { operation } = worktrees(fixture);
    expect(new OperationRegistry().register(operation).kind).toBe("query");
    for (const broken of [{ ...operation, work: undefined }, { ...operation, plan: undefined }, { ...operation, timeoutMs: 0 }]) {
      expect(() => new OperationRegistry().register(broken as unknown as WorktreeQuery)).toThrow(TypeError);
    }
  });
});

interface Status { projectId: ProjectId; seq: number }
type WaitOperation = StreamOperation<{ projectId: string; timeoutMs?: number }, Status, Status>;

/** `project.wait`: a source that could yield many events. */
function wait(fixture: ReturnType<typeof createWorld>, options: { maxWaiters?: number; events?: number; beforeEvent?: () => Promise<void> } = {}) {
  const state = { disposed: 0, produced: 0 };
  const operation: WaitOperation = {
    id: "fixture.project_wait", kind: "stream",
    requirement: { require: onProject("project:read", "project") },
    parse: raw => ({ projectId: String((raw as { projectId: string }).projectId), timeoutMs: (raw as { timeoutMs?: number }).timeoutMs }),
    resources: input => ({ project: { kind: "project", id: input.projectId } }),
    open: () => (async function* generate() {
      try {
        for (let seq = 1; seq <= (options.events ?? 5); seq++) {
          if (options.beforeEvent) await options.beforeEvent(); else await Promise.resolve();
          state.produced++;
          yield { projectId: projectA, seq };
        }
        await new Promise(() => undefined);
      } finally { state.disposed++; }
    })(),
    publicKeys: ["projectId", "seq"],
    projectEvent: event => ({ projectId: event.projectId, seq: event.seq }),
    wait: { maxWaiters: options.maxWaiters ?? 4, timeoutMs: input => input.timeoutMs ?? 10_000 },
  };
  return { operation, state };
}

describe("query refusal delivery (D2a)", () => {
  const release = (fixture: ReturnType<typeof createWorld>, extra: object = {}) => {
    const log = { staged: [] as unknown[], committed: [] as unknown[], values: [] as unknown[], during: undefined as (() => void) | undefined };
    return { log, options: { eligible: () => true, connected: () => true, deadline: fixture.clock.now + 60_000, commit: (value: unknown) => { log.values.push(value); },
      refusal: { async stage(error: unknown) { log.staged.push(error); log.during?.(); }, commit(error: unknown) { log.committed.push(error); } }, ...extra } };
  };

  it("stages the refusal of step 3 and commits it in a fresh phase; the work runs once", async () => {
    const { world: fixture, alice } = world();
    const { operation, log: work } = worktrees(fixture, async () => { fixture.grants.revokeAll(alice.id); });
    const { log, options } = release(fixture);
    expect(await new OperationRunner(fixture.runtime()).queryRelease(operation, alice.context, { registrationId: REG.id }, options)).toEqual({ status: "committed" });
    expect(log).toMatchObject({ staged: [notFound], committed: [notFound], values: [] });
    expect(work).toMatchObject({ works: 1, projected: 0 });
  });

  it("stages a refusal of step 1 and a failure of the work, reproduced by the same step", async () => {
    const { world: fixture } = world();
    const stranger = fixture.human("stranger");
    const denied = worktrees(fixture), first = release(fixture);
    expect(await new OperationRunner(fixture.runtime()).queryRelease(denied.operation, stranger.context, { registrationId: REG.id }, first.options)).toEqual({ status: "committed" });
    expect(first.log.committed).toEqual([notFound]);
    expect(denied.log.works).toBe(0);

    const { world: other, alice } = world();
    const timedOut = { category: "unavailable", status: 503, reason: "query_timed_out", retry: "retry", effect: null };
    const slow = worktrees(other, signal => new Promise((_resolve, reject) => { signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }); }));
    const second = release(other);
    expect(await new OperationRunner(other.runtime({ queryDeadlineMs: 20 })).queryRelease(slow.operation, alice.context, { registrationId: REG.id }, second.options)).toEqual({ status: "committed" });
    expect(second.log.committed).toEqual([timedOut]);
    expect(slow.log.works).toBe(1);
  });

  it("reports a rejected refusal commit once without running the denied query", async () => {
    const { world: fixture } = world();
    const stranger = fixture.human("stranger");
    const { operation, log: work } = worktrees(fixture);
    const { log, options } = release(fixture);
    const commit = vi.fn(async () => { throw new Error("private"); });
    const result = await new OperationRunner(fixture.runtime()).queryRelease(operation, stranger.context,
      { registrationId: REG.id }, { ...options, refusal: { ...options.refusal, commit } });
    expect(result).toEqual({ status: "commit_failed", error: { category: "internal", status: 500, reason: "release_commit_failed", retry: "none", effect: null } });
    expect(commit).toHaveBeenCalledTimes(1);
    expect(log).toMatchObject({ staged: [notFound], values: [] });
    expect(work.works).toBe(0);
  });

  it("returns the fresh answer and commits nothing when authority changes while the refusal is staged", async () => {
    const { world: fixture } = world();
    const stranger = fixture.human("stranger");
    const { operation } = worktrees(fixture), { log, options } = release(fixture);
    log.during = () => { fixture.grants.grant({ accountId: stranger.id, role: "reader", scope: { kind: "project", projectId: projectA } }); };
    expect(await new OperationRunner(fixture.runtime()).queryRelease(operation, stranger.context, { registrationId: REG.id }, options))
      .toEqual({ status: "refused", error: { category: "conflict", status: 409, reason: "release_payload_changed", retry: "none", effect: null } });
    expect(log.committed).toEqual([]);
  });

  it("never stages a refusal once a value was staged", async () => {
    const { world: fixture, alice } = world();
    const { operation } = worktrees(fixture);
    const { log, options } = release(fixture, { stage: async () => { fixture.grants.revokeAll(alice.id); } });
    expect(await new OperationRunner(fixture.runtime()).queryRelease(operation, alice.context, { registrationId: REG.id }, options)).toEqual({ status: "refused", error: notFound });
    expect(log).toMatchObject({ staged: [], committed: [], values: [] });
  });
});

describe("waits: bounded one-event streams", () => {
  it("delivers at most one event and disposes the source", async () => {
    const { world: fixture, alice } = world();
    const { operation, state } = wait(fixture);
    const opened = await new OperationRunner(fixture.runtime()).stream(operation, alice.context, { projectId: projectA });
    if (!opened.ok) throw new Error("not opened");
    expect(await collect(opened.events as AsyncIterable<StreamItem<{ seq: number }>>)).toEqual([{ event: { projectId: projectA, seq: 1 } }]);
    await opened.events.return!();
    expect(state.produced).toBe(1);
    expect(state.disposed).toBe(1);
  });

  it("ends with done and no event at its timeout, and disposes the source", async () => {
    const { world: fixture, alice } = world();
    const { operation, state } = wait(fixture, { beforeEvent: () => new Promise(() => undefined) });
    const opened = await new OperationRunner(fixture.runtime()).stream(operation, alice.context, { projectId: projectA, timeoutMs: 20 });
    if (!opened.ok) throw new Error("not opened");
    expect(await collect(opened.events as AsyncIterable<StreamItem<{ seq: number }>>)).toEqual([]);
    await opened.events.return!();
    expect(state.produced).toBe(0);
  });

  it("limits waiters per operation and frees a slot whenever a wait ends", async () => {
    const { world: fixture, alice } = world();
    const { operation } = wait(fixture, { maxWaiters: 1, beforeEvent: () => new Promise(() => undefined) });
    const runner = new OperationRunner(fixture.runtime());
    const first = await runner.stream(operation, alice.context, { projectId: projectA });
    expect(first.ok).toBe(true);
    expect(await runner.stream(operation, alice.context, { projectId: projectA }))
      .toEqual({ ok: false, error: { category: "busy", status: 503, reason: "too_many_waiters", retry: "retry", effect: null } });
    if (first.ok) await first.events.return!();
    const third = await runner.stream(operation, alice.context, { projectId: projectA });
    expect(third.ok).toBe(true);
    if (third.ok) await third.events.return!();
    // A refused opening (here: not found) holds no slot either.
    expect(await runner.stream(operation, alice.context, { projectId: "project-missing" })).toMatchObject({ ok: false, error: { category: "not_found" } });
    const fourth = await runner.stream(operation, alice.context, { projectId: projectA });
    expect(fourth.ok).toBe(true);
    if (fourth.ok) await fourth.events.return!();
  });

  it("rejects a timeout outside 1 to 20 seconds", async () => {
    const { world: fixture, alice } = world();
    const { operation } = wait(fixture);
    for (const timeoutMs of [0, 20_001, 1.5]) {
      expect(await new OperationRunner(fixture.runtime()).stream(operation, alice.context, { projectId: projectA, timeoutMs }))
        .toEqual({ ok: false, error: { category: "invalid_request", status: 400, reason: "invalid_wait_timeout", retry: "none", effect: null } });
    }
  });

  it("revocation while waiting releases no event", async () => {
    const { world: fixture, alice } = world();
    const { operation, state } = wait(fixture, { beforeEvent: async () => { fixture.grants.revokeAll(alice.id); } });
    const opened = await new OperationRunner(fixture.runtime()).stream(operation, alice.context, { projectId: projectA });
    if (!opened.ok) throw new Error("not opened");
    expect(await collect(opened.events as AsyncIterable<StreamItem<{ seq: number }>>)).toEqual([{ error: notFound }]);
    expect(state.disposed).toBe(1);
  });

  it("registers only with valid wait bounds", () => {
    const { world: fixture } = world();
    const { operation } = wait(fixture);
    for (const bad of [{ maxWaiters: 0, timeoutMs: () => 1 }, { maxWaiters: 1 }, { maxWaiters: 1.5, timeoutMs: () => 1 }]) {
      expect(() => new OperationRegistry().register({ ...operation, wait: bad } as unknown as WaitOperation)).toThrow(TypeError);
    }
  });
});

describe("direct query refusal delivery (D3-1e)", () => {
  type Kind = "stage" | "staged" | "refuse" | "commit" | "value";
  /** A release whose every callback is logged in order, with whether it ran inside admission. */
  const delivery = (fixture: ReturnType<typeof createWorld>, extra: object = {}) => {
    const log: { kind: Kind; value: unknown; admitted: boolean }[] = [];
    const record = (kind: Kind) => (value: unknown) => { log.push({ kind, value, admitted: fixture.admission.admitted }); };
    const hooks = { during: undefined as (() => void) | undefined };
    const refusal = { async stage(error: unknown) { record("stage")(error); hooks.during?.(); }, commit: record("staged") };
    const options = { eligible: () => true, connected: () => true, deadline: fixture.clock.now + 60_000, commit: record("commit"), refuse: record("refuse"), ...extra };
    return { log, options, refusal, hooks, record, kinds: () => log.map(entry => entry.kind) };
  };
  const runs = (fixture: ReturnType<typeof createWorld>) => fixture.admission.events.filter(event => event.kind === "run").length;
  const answer = (category: string, status: number, reason: string, retry = "none") => ({ category, status, reason, retry, effect: null });
  const unauthenticated = answer("unauthenticated", 401, "credential_no_longer_valid", "reauthenticate");
  const payloadChanged = answer("conflict", 409, "release_payload_changed");
  const timedOut = answer("unavailable", 503, "query_timed_out", "retry");
  const untilAborted = (signal: AbortSignal) => new Promise<void>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("aborted /secret")), { once: true });
  });

  it("writes a refusal of step 3 in that phase; the work runs once and no third phase follows", async () => {
    const { world: fixture, alice } = world();
    const { operation, log: work } = worktrees(fixture, async () => { fixture.grants.revokeAll(alice.id); });
    const d = delivery(fixture);
    expect(await new OperationRunner(fixture.runtime()).queryRelease(operation, alice.context, { registrationId: REG.id }, d.options)).toEqual({ status: "committed" });
    expect(d.log).toEqual([{ kind: "refuse", value: notFound, admitted: true }]);
    expect(work).toMatchObject({ plans: 1, works: 1, projected: 0 });
    expect(runs(fixture)).toBe(2);
  });

  it("writes a refusal of step 1 in that phase without planning or working", async () => {
    const { world: fixture } = world();
    const stranger = fixture.human("stranger");
    const { operation, log: work } = worktrees(fixture), d = delivery(fixture);
    expect(await new OperationRunner(fixture.runtime()).queryRelease(operation, stranger.context, { registrationId: REG.id }, d.options)).toEqual({ status: "committed" });
    expect(d.log).toEqual([{ kind: "refuse", value: notFound, admitted: true }]);
    expect(work).toMatchObject({ plans: 0, works: 0 });
    expect(runs(fixture)).toBe(1);
  });

  it("writes a timed-out work after a fresh decision on the same resolution, or that decision's denial instead", async () => {
    const { world: fixture, alice } = world();
    const slow = worktrees(fixture, untilAborted), d = delivery(fixture);
    expect(await new OperationRunner(fixture.runtime({ queryDeadlineMs: 20 })).queryRelease(slow.operation, alice.context, { registrationId: REG.id }, d.options))
      .toEqual({ status: "committed" });
    expect(d.log).toEqual([{ kind: "refuse", value: timedOut, admitted: true }]);
    expect(slow.log.works).toBe(1);

    const { world: other, alice: caller } = world();
    const revoked = worktrees(other, signal => { other.grants.revokeAll(caller.id); return untilAborted(signal); }), fresh = delivery(other);
    expect(await new OperationRunner(other.runtime({ queryDeadlineMs: 20 })).queryRelease(revoked.operation, caller.context, { registrationId: REG.id }, fresh.options))
      .toEqual({ status: "committed" });
    expect(fresh.log).toEqual([{ kind: "refuse", value: notFound, admitted: true }]);
    expect(revoked.log).toMatchObject({ works: 1, projected: 0 });
  });

  it("writes an input refusal after fresh authority checks, and their own refusal instead", async () => {
    const { world: fixture, alice } = world();
    const { operation, log: work } = worktrees(fixture), d = delivery(fixture, { idempotencyKey: "k-1" });
    expect(await new OperationRunner(fixture.runtime()).queryRelease(operation, alice.context, { registrationId: REG.id }, d.options)).toEqual({ status: "committed" });
    expect(d.log).toEqual([{ kind: "refuse", value: answer("invalid_request", 400, "idempotency_not_supported"), admitted: true }]);

    const gated = gatedAdmission(fixture), fresh = delivery(fixture);
    const broken = { ...operation, parse: () => { throw new OperationError("invalid_request", "invalid_registration"); } };
    const pending = new OperationRunner({ ...fixture.runtime(), admission: gated.admission }).queryRelease(broken, alice.context, {}, fresh.options);
    fixture.verifier.revoke("provider_session", alice.credentialId);
    gated.open();
    expect(await pending).toEqual({ status: "committed" });
    expect(fresh.log).toEqual([{ kind: "refuse", value: unauthenticated, admitted: true }]);
    expect(work.works).toBe(0);
  });

  it("writes a denial of the final phase after a staged success, and a changed payload, never the staged value", async () => {
    const { world: fixture, alice } = world();
    const { operation, log: work } = worktrees(fixture);
    const denied = delivery(fixture);
    const options = { ...denied.options, async stage(value: unknown) { denied.record("value")(value); fixture.grants.revokeAll(alice.id); } };
    expect(await new OperationRunner(fixture.runtime()).queryRelease(operation, alice.context, { registrationId: REG.id }, options)).toEqual({ status: "committed" });
    expect(denied.log).toEqual([
      { kind: "value", value: { projectId: projectA, paths: ["/w/main"] }, admitted: false },
      { kind: "refuse", value: notFound, admitted: true },
    ]);
    expect(work.works).toBe(1);

    const { world: other, alice: caller } = world();
    let suffix = "first";
    const base = worktrees(other);
    const changing: WorktreeQuery = { ...base.operation, project: result => ({ projectId: result.projectId, paths: [...result.paths, suffix] }) };
    const changed = delivery(other);
    const stageChanging = { ...changed.options, async stage(value: unknown) { changed.record("value")(value); suffix = "second"; } };
    expect(await new OperationRunner(other.runtime()).queryRelease(changing, caller.context, { registrationId: REG.id }, stageChanging)).toEqual({ status: "committed" });
    expect(changed.kinds()).toEqual(["value", "refuse"]);
    expect(changed.log[1]).toEqual({ kind: "refuse", value: payloadChanged, admitted: true });
    expect(base.log.works).toBe(1);
  });

  describe("staged refusal with a direct write for every other fresh answer (MCP)", () => {
    const staged = (change: (fixture: ReturnType<typeof createWorld>, alice: ReturnType<typeof world>["alice"]) => void) => {
      const { world: fixture, alice } = world();
      const { operation, log: work } = worktrees(fixture, async () => { fixture.grants.revokeAll(alice.id); });
      const d = delivery(fixture);
      d.hooks.during = () => change(fixture, alice);
      return { run: () => new OperationRunner(fixture.runtime()).queryRelease(operation, alice.context, { registrationId: REG.id }, { ...d.options, refusal: d.refusal }), d, work };
    };

    it("commits a reproduced refusal through the staged delivery", async () => {
      const { run, d, work } = staged(() => undefined);
      expect(await run()).toEqual({ status: "committed" });
      expect(d.log).toEqual([{ kind: "stage", value: notFound, admitted: false }, { kind: "staged", value: notFound, admitted: true }]);
      expect(work.works).toBe(1);
    });

    it("writes a changed denial directly and commits nothing staged", async () => {
      const { run, d, work } = staged((fixture, alice) => fixture.verifier.revoke("provider_session", alice.credentialId));
      expect(await run()).toEqual({ status: "committed" });
      expect(d.log).toEqual([{ kind: "stage", value: notFound, admitted: false }, { kind: "refuse", value: unauthenticated, admitted: true }]);
      expect(work.works).toBe(1);
    });

    it("writes release_payload_changed when the query would now succeed", async () => {
      const { run, d, work } = staged((fixture, alice) => fixture.grants.grant({ accountId: alice.id, role: "reader", scope: { kind: "project", projectId: projectA } }));
      expect(await run()).toEqual({ status: "committed" });
      expect(d.kinds()).toEqual(["stage", "refuse"]);
      expect(d.log[1].value).toEqual(payloadChanged);
      expect(work).toMatchObject({ works: 1, projected: 1 });
    });
  });

  it("tells the work's own release-policy reasons from the policy's by origin", async () => {
    for (const [reason, retry] of [["release_not_eligible", "none"], ["release_timed_out", "retry"], ["request_cancelled", "retry"]] as const) {
      const own = () => new OperationError("unavailable", reason, retry === "retry" ? { retry } : {});
      const { world: fixture, alice } = world();
      const failing = worktrees(fixture, async () => { throw own(); }), direct = delivery(fixture);
      expect(await new OperationRunner(fixture.runtime()).queryRelease(failing.operation, alice.context, { registrationId: REG.id }, direct.options), reason)
        .toEqual({ status: "committed" });
      expect(direct.log).toEqual([{ kind: "refuse", value: answer("unavailable", 503, reason, retry), admitted: true }]);

      const buffered = delivery(fixture);
      expect(await new OperationRunner(fixture.runtime()).queryRelease(failing.operation, alice.context, { registrationId: REG.id },
        { ...buffered.options, refusal: buffered.refusal }), reason).toEqual({ status: "committed" });
      expect(buffered.kinds()).toEqual(["stage", "staged"]);
      expect(failing.log.works).toBe(2);
    }
    // The policy's own refusals with the same public fields: returned, never staged or written, the work run once each.
    const policies: [string, (fixture: ReturnType<typeof createWorld>, flags: { eligible: boolean; connected: boolean }, deadline: number) => void][] = [
      ["release_not_eligible", (_fixture, flags) => { flags.eligible = false; }],
      ["release_timed_out", (fixture, _flags, deadline) => { fixture.clock.now = deadline; }],
      ["request_cancelled", (_fixture, flags) => { flags.connected = false; }],
    ];
    for (const [reason, change] of policies) {
      const { world: fixture, alice } = world();
      const flags = { eligible: true, connected: true };
      const deadline = fixture.clock.now + 60_000;
      const { operation, log: work } = worktrees(fixture, async () => change(fixture, flags, deadline));
      const d = delivery(fixture, { eligible: () => flags.eligible, connected: () => flags.connected, deadline });
      const result = await new OperationRunner(fixture.runtime()).queryRelease(operation, alice.context, { registrationId: REG.id }, { ...d.options, refusal: d.refusal });
      expect(result, reason).toMatchObject({ status: "refused", error: { category: "unavailable", reason } });
      expect(d.log).toEqual([]);
      expect(work.works).toBe(1);
    }
  });

  it("returns a refused admission of step 3 and a refused re-admission after the work, writing nothing", async () => {
    const { world: fixture, alice } = world();
    const { operation, log: work } = worktrees(fixture), d = delivery(fixture);
    let admissions = 0;
    fixture.admission.onAdmit = event => { if (event.kind === "run" && ++admissions === 2) throw admissionRefusal("busy"); };
    expect(await new OperationRunner(fixture.runtime()).queryRelease(operation, alice.context, { registrationId: REG.id }, { ...d.options, refusal: d.refusal }))
      .toMatchObject({ status: "refused", error: { reason: "admission_refused" } });
    expect(d.log).toEqual([]);
    expect(work.works).toBe(1);

    const { world: other, alice: caller } = world();
    const nested = worktrees(other), inside = delivery(other);
    other.admission.onAdmit = event => { if (event.kind === "readmit") throw admissionRefusal("busy"); };
    const runner = new OperationRunner(other.runtime());
    expect(await other.admission.run(() => runner.queryRelease(nested.operation, caller.context, { registrationId: REG.id }, inside.options)))
      .toMatchObject({ status: "refused", error: { reason: "admission_refused" } });
    expect(inside.log).toEqual([]);
    expect(nested.log.works).toBe(1);
  });

  it("returns a cancellation or a deadline during the work, writing nothing", async () => {
    const { world: fixture, alice } = world();
    const controller = new AbortController();
    const cancelledWork = worktrees(fixture, untilAborted), d = delivery(fixture, { signal: controller.signal });
    const pending = new OperationRunner(fixture.runtime()).queryRelease(cancelledWork.operation, alice.context, { registrationId: REG.id }, d.options);
    await tick();
    controller.abort();
    expect(await pending).toEqual({ status: "refused", error: answer("unavailable", 503, "request_cancelled", "retry") });
    expect(d.log).toEqual([]);

    const late = delivery(fixture);
    const expiring = worktrees(fixture, async () => { fixture.clock.now = late.options.deadline; });
    expect(await new OperationRunner(fixture.runtime()).queryRelease(expiring.operation, alice.context, { registrationId: REG.id }, late.options))
      .toEqual({ status: "refused", error: answer("unavailable", 503, "release_timed_out", "retry") });
    expect(late.log).toEqual([]);
    expect(expiring.log.works).toBe(1);
  });

  it("a throwing refuse is commit_failed, attempted once, with no other write", async () => {
    const { world: fixture, alice } = world();
    const { operation, log: work } = worktrees(fixture, async () => { fixture.grants.revokeAll(alice.id); });
    const d = delivery(fixture);
    const refuse = vi.fn((error: unknown) => { d.record("refuse")(error); throw new Error("partial write"); });
    expect(await new OperationRunner(fixture.runtime()).queryRelease(operation, alice.context, { registrationId: REG.id }, { ...d.options, refuse }))
      .toEqual({ status: "commit_failed", error: answer("internal", 500, "release_commit_failed") });
    expect(refuse).toHaveBeenCalledTimes(1);
    expect(d.kinds()).toEqual(["refuse"]);
    expect(work.works).toBe(1);
  });

  it("refuses a malformed refuse before any phase", async () => {
    const { world: fixture, alice } = world();
    const { operation, log: work } = worktrees(fixture), d = delivery(fixture, { refuse: "write" });
    expect(await new OperationRunner(fixture.runtime()).queryRelease(operation, alice.context, { registrationId: REG.id }, d.options as never))
      .toEqual({ status: "refused", error: answer("invalid_request", 400, "invalid_input") });
    expect(fixture.admission.events).toEqual([]);
    expect(work.plans).toBe(0);
  });

  describe("a caller who already left (review #14)", () => {
    const cancelled = answer("unavailable", 503, "request_cancelled", "retry");
    /** Direct `refuse`, a staged `refusal`, both, and `refuse` with a staged success. */
    type Mode = "direct" | "buffered" | "both" | "stage";
    const modes: readonly Mode[] = ["direct", "buffered", "both", "stage"];
    const released = (fixture: ReturnType<typeof createWorld>, mode: Mode, extra: object = {}) => {
      const d = delivery(fixture, extra);
      const options = mode === "buffered" ? { ...d.options, refuse: undefined, refusal: d.refusal }
        : mode === "both" ? { ...d.options, refusal: d.refusal }
          : mode === "stage" ? { ...d.options, async stage(value: unknown) { d.record("value")(value); } } : d.options;
      return { ...d, options };
    };
    const broken = (operation: WorktreeQuery): WorktreeQuery => ({ ...operation, parse: () => { throw new OperationError("invalid_request", "invalid_registration"); } });
    /** Refusals found before any admitted phase, and a request that would succeed. */
    const inputs: [string, (operation: WorktreeQuery) => WorktreeQuery, RunOptions, string][] = [
      ["an invalid registration", broken, {}, "invalid_registration"],
      ["an idempotency key", operation => operation, { idempotencyKey: "k-1" }, "idempotency_not_supported"],
      ["a valid request", operation => operation, {}, "request_cancelled"],
    ];

    for (const mode of modes) {
      it.each(inputs)(`${mode}: an already aborted request with %s is request_cancelled, with no phase, plan, discovery, stage or write`, async (_name, shape, extra) => {
        const { world: fixture, alice } = world();
        const { operation, log: work } = worktrees(fixture), d = released(fixture, mode, { ...extra, signal: AbortSignal.abort() });
        expect(await new OperationRunner(fixture.runtime()).queryRelease(shape(operation), alice.context, { registrationId: REG.id }, d.options))
          .toEqual({ status: "refused", error: cancelled });
        expect(d.log).toEqual([]);
        expect(work).toMatchObject({ plans: 0, works: 0, projected: 0 });
        expect(fixture.admission.events).toEqual([]);
      });
    }

    it.each(inputs)("without either delivery, an already aborted request with %s returns what run returns, writing nothing", async (_name, shape, extra, reason) => {
      const { world: fixture, alice } = world();
      const { operation, log: work } = worktrees(fixture), runner = new OperationRunner(fixture.runtime()), signal = AbortSignal.abort();
      const normal = await runner.run(shape(operation), alice.context, { registrationId: REG.id }, { ...extra, signal });
      expect(normal).toMatchObject({ ok: false, error: { reason } });
      if (normal.ok) throw new Error("expected refusal");
      const commit = vi.fn();
      expect(await runner.queryRelease(shape(operation), alice.context, { registrationId: REG.id },
        { eligible: () => true, connected: () => true, deadline: fixture.clock.now + 60_000, commit, ...extra, signal }))
        .toEqual({ status: "refused", error: normal.error });
      expect(commit).not.toHaveBeenCalled();
      expect(work).toMatchObject({ plans: 0, works: 0 });
    });

    it("still refuses malformed delivery options of an already aborted request as invalid_input", async () => {
      const { world: fixture, alice } = world();
      const { operation, log: work } = worktrees(fixture), signal = AbortSignal.abort();
      for (const extra of [{ refuse: "write" }, { stage: "write" }, { expectedCanonical: "{}" }, { refusal: { stage: async () => undefined } }, { deadline: NaN }]) {
        const d = delivery(fixture, { ...extra, signal });
        expect(await new OperationRunner(fixture.runtime()).queryRelease(operation, alice.context, { registrationId: REG.id }, d.options as never), JSON.stringify(Object.keys(extra)))
          .toEqual({ status: "refused", error: answer("invalid_request", 400, "invalid_input") });
        expect(d.log).toEqual([]);
      }
      expect(work).toMatchObject({ plans: 0, works: 0 });
      expect(fixture.admission.events).toEqual([]);
    });

    it.each(modes)("%s: keeps the release policy's own refusal when the policy answers an aborted request first", async mode => {
      for (const reason of ["release_not_eligible", "release_timed_out"] as const) {
        const { world: fixture, alice } = world();
        const { operation, log: work } = worktrees(fixture);
        const policy = reason === "release_not_eligible" ? { eligible: () => false } : { deadline: fixture.clock.now };
        const d = released(fixture, mode, { ...policy, signal: AbortSignal.abort() });
        const runner = new OperationRunner(fixture.runtime());
        // Inside a caller's admission step 1 still runs, and its release policy answers before the abort.
        expect(await fixture.admission.run(() => runner.queryRelease(operation, alice.context, { registrationId: REG.id }, d.options)), reason)
          .toEqual({ status: "refused", error: reason === "release_timed_out" ? answer("unavailable", 503, reason, "retry") : answer("unavailable", 503, reason) });
        expect(d.log).toEqual([]);
        expect(work).toMatchObject({ plans: 0, works: 0 });
      }
    });

    it.each(modes)("%s: a refusal of step 1 for a caller who left during plan is request_cancelled, never staged or written", async mode => {
      for (const leave of [false, true]) {
        const { world: fixture, alice } = world();
        const controller = new AbortController();
        const { operation, log: work } = worktrees(fixture);
        const refusing: WorktreeQuery = { ...operation, plan: () => { work.plans++; if (leave) controller.abort(); throw new OperationError("conflict", "plan_refused"); } };
        const d = released(fixture, mode, { signal: controller.signal });
        const result = await new OperationRunner(fixture.runtime()).queryRelease(refusing, alice.context, { registrationId: REG.id }, d.options);
        if (!leave) {
          // Control: the same refusal is delivered while the caller is still there.
          expect(result).toEqual({ status: "committed" });
          expect(d.kinds()).toEqual(mode === "direct" || mode === "stage" ? ["refuse"] : ["stage", "staged"]);
          continue;
        }
        expect(result).toEqual({ status: "refused", error: cancelled });
        expect(d.log).toEqual([]);
        expect(work).toMatchObject({ plans: 1, works: 0, projected: 0 });
        expect(runs(fixture)).toBe(1);
      }
    });

    it("prepares no staged success once the caller left during the first fresh decision of step 3", async () => {
      for (const leave of [false, true]) {
        const { world: fixture, alice } = world();
        const controller = new AbortController();
        const { operation, log: work } = worktrees(fixture);
        const leaving: WorktreeQuery = { ...operation, project: (result, release) => { if (leave) controller.abort(); return operation.project(result, release); } };
        const d = released(fixture, "stage", { signal: controller.signal });
        const result = await new OperationRunner(fixture.runtime()).queryRelease(leaving, alice.context, { registrationId: REG.id }, d.options);
        if (!leave) {
          expect(result).toEqual({ status: "committed" });
          expect(d.kinds()).toEqual(["value", "commit"]);
          continue;
        }
        expect(result).toEqual({ status: "refused", error: cancelled });
        expect(d.log).toEqual([]);
        expect(work).toMatchObject({ works: 1, projected: 1 });
      }
    });
  });

  describe("a listener closed at revalidation: authority first", () => {
    const closed = answer("unauthenticated", 401, "listener_closed", "reauthenticate");
    const ineligible = answer("unavailable", 503, "release_not_eligible");
    /** Direct `refuse`, `refuse` with a staged success, and a staged `refusal` with `refuse`. */
    type Mode = "direct" | "stage" | "both";
    const released = (fixture: ReturnType<typeof createWorld>, mode: Mode, flags: { eligible: boolean }) => {
      const d = delivery(fixture, { eligible: () => flags.eligible });
      const options = mode === "both" ? { ...d.options, refusal: d.refusal }
        : mode === "stage" ? { ...d.options, async stage(value: unknown) { d.record("value")(value); d.hooks.during?.(); } } : d.options;
      return { ...d, options };
    };
    /** Maintenance or shutdown: the listener boundary closes, and with `lose` the release policy's eligibility goes with it. */
    const maintenance = (fixture: ReturnType<typeof createWorld>, flags: { eligible: boolean }, lose: boolean) => {
      fixture.listenerOpen.value = false;
      if (lose) flags.eligible = false;
    };
    const cases = (["direct", "stage", "both"] as const).flatMap(mode => [true, false].map(lose => [mode, lose] as const));

    it.each(cases)("%s: a closed listener found by step 3 is returned when eligibility went with it (lost: %s)", async (mode, lose) => {
      const { world: fixture, alice } = world();
      const flags = { eligible: true };
      const { operation, log: work } = worktrees(fixture, async () => maintenance(fixture, flags, lose));
      const d = released(fixture, mode, flags);
      const result = await new OperationRunner(fixture.runtime()).queryRelease(operation, alice.context, { registrationId: REG.id }, d.options);
      if (mode === "both") {
        // Staged, then reproduced by the same step: committed only while eligible.
        expect(result).toEqual(lose ? { status: "refused", error: closed } : { status: "committed" });
        expect(d.log).toEqual(lose ? [{ kind: "stage", value: closed, admitted: false }]
          : [{ kind: "stage", value: closed, admitted: false }, { kind: "staged", value: closed, admitted: true }]);
      } else {
        expect(result).toEqual(lose ? { status: "refused", error: closed } : { status: "committed" });
        expect(d.log).toEqual(lose ? [] : [{ kind: "refuse", value: closed, admitted: true }]);
      }
      expect(work).toMatchObject({ works: 1, projected: 0 });
    });

    it.each([true, false])("a closed listener found by the final phase after a staged success is returned when eligibility went with it (lost: %s)", async lose => {
      const { world: fixture, alice } = world();
      const flags = { eligible: true };
      const { operation, log: work } = worktrees(fixture);
      const d = released(fixture, "stage", flags);
      d.hooks.during = () => maintenance(fixture, flags, lose);
      const result = await new OperationRunner(fixture.runtime()).queryRelease(operation, alice.context, { registrationId: REG.id }, d.options);
      expect(result).toEqual(lose ? { status: "refused", error: closed } : { status: "committed" });
      expect(d.kinds()).toEqual(lose ? ["value"] : ["value", "refuse"]);
      if (!lose) expect(d.log[1]).toEqual({ kind: "refuse", value: closed, admitted: true });
      expect(work).toMatchObject({ works: 1, projected: 1 });
    });

    const origins = (["listener", "operation"] as const).flatMap(origin =>
      (["direct", "both"] as const).flatMap(mode => [true, false].map(lose => [origin, mode, lose] as const)));
    it.each(origins)("step 1 refused by the %s's listener_closed (%s, lost: %s): only the listener's survives lost eligibility", async (origin, mode, lose) => {
      const { world: fixture, alice } = world();
      const flags = { eligible: true };
      const base = worktrees(fixture);
      const work = base.log;
      // The operation's own identical error: eligibility goes inside the plan that the delivery's last policy check
      // follows (the first plan when direct, the reproducing plan when staged), and the listener stays open.
      const operation: WorktreeQuery = origin === "listener" ? base.operation : {
        ...base.operation,
        plan: () => {
          work.plans++;
          if (lose && work.plans === (mode === "direct" ? 1 : 2)) flags.eligible = false;
          throw new OperationError("unauthenticated", "listener_closed");
        },
      };
      if (origin === "listener") maintenance(fixture, flags, lose);
      const d = released(fixture, mode, flags);
      const result = await new OperationRunner(fixture.runtime()).queryRelease(operation, alice.context, { registrationId: REG.id }, d.options);
      if (lose) {
        expect(result).toEqual({ status: "refused", error: origin === "listener" ? closed : ineligible });
        expect(d.log).toEqual(mode === "direct" ? [] : [{ kind: "stage", value: closed, admitted: false }]);
      } else {
        expect(result).toEqual({ status: "committed" });
        expect(d.log).toEqual(mode === "direct" ? [{ kind: "refuse", value: closed, admitted: true }]
          : [{ kind: "stage", value: closed, admitted: false }, { kind: "staged", value: closed, admitted: true }]);
      }
      expect(work).toMatchObject({ plans: origin === "listener" ? 0 : mode === "direct" ? 1 : 2, works: 0 });
    });
  });
});
