import { describe, expect, it } from "vitest";
import type { ProjectId } from "@/shared/contracts/operations";
import { OperationRegistry, type PhaseScope, type ReadOperation, type StreamOperation } from "./operation";
import { createWorld, P } from "./operations-fixture";
import { onProject } from "./requirements";
import { OperationRunner, type ReadReleaseOptions } from "./runner";
import { unhandledDuring } from "./runner-fixture";

/**
 * `OperationRunner.waitRelease` (D3-3c): a bounded one-event stream with
 * `wait.answer`, released as one response inside admission. The wait runs
 * through the stream core once; the answer is computed fresh after the event,
 * the timeout or the source's own end.
 */
const projectA = P("project-a");

interface WaitInput { projectId: string; cursor: number; timeoutMs: number }
interface Tick { revision: number; cursor: number }
interface WaitAnswer { changed: boolean; cursor: number; projectId: ProjectId | null }
type WaitOperation = StreamOperation<WaitInput, Tick, WaitAnswer>;
type WaitOptions = ReadReleaseOptions<WaitAnswer> & { stage?(value: WaitAnswer): Promise<void> };

const answer = (category: string, status: number, reason: string, retry = "none") => ({ category, status, reason, retry, effect: null });
const notFound = answer("not_found", 404, "resource_not_found");
const cancelled = answer("unavailable", 503, "request_cancelled", "retry");
const payloadChanged = answer("conflict", 409, "release_payload_changed");
const at = (cursor: number, timeoutMs = 10_000) => ({ projectId: projectA, cursor, timeoutMs });

async function drain<T>(events: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of events) items.push(item);
  return items;
}

function world() {
  const fixture = createWorld();
  fixture.resolver.addProject(projectA);
  const alice = fixture.human("alice");
  fixture.grants.grant({ accountId: alice.id, role: "reader", scope: { kind: "project", projectId: projectA } });
  return { fixture, alice, runner: new OperationRunner(fixture.runtime()) };
}

/**
 * `project.wait` in miniature, registered: a tick source that fires at once
 * and then every `interval` ms, a projection that releases a tick only once
 * the revision moved past the caller's cursor, and an answer that reads the
 * current revision. `end(n)` makes the source finish by itself at tick `n`.
 */
function waiting(fixture: ReturnType<typeof createWorld>, hooks: {
  interval?: number; maxWaiters?: number; onTick?: (n: number) => void; end?: (n: number) => boolean;
  answer?: (input: WaitInput, scope: PhaseScope) => unknown;
} = {}) {
  const state = { revision: 0, opens: 0, ticks: 0, disposals: 0, answers: 0, admittedOnTick: [] as boolean[], answerSaw: [] as { admitted: boolean; disposals: number }[] };
  const interval = hooks.interval ?? 1_000;
  const defaultAnswer = (input: WaitInput, scope: PhaseScope): WaitAnswer =>
    ({ changed: state.revision !== input.cursor, cursor: state.revision, projectId: scope.resources.project.projectId });
  const definition: WaitOperation = {
    id: "fixture.project_wait", kind: "stream",
    requirement: { require: onProject("project:read", "project") },
    parse: raw => {
      const { projectId, cursor, timeoutMs } = (raw ?? {}) as Partial<WaitInput>;
      if (typeof projectId !== "string" || typeof cursor !== "number") throw new Error("invalid wait input");
      return { projectId, cursor, timeoutMs: timeoutMs ?? 10_000 };
    },
    resources: input => ({ project: { kind: "project", id: input.projectId } }),
    open(input) {
      state.opens++;
      let fired = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const fire = (): IteratorResult<Tick> => {
        fired++;
        state.ticks++;
        state.admittedOnTick.push(fixture.admission.admitted);
        hooks.onTick?.(fired);
        if (hooks.end?.(fired)) return { done: true, value: undefined };
        return { done: false, value: { revision: state.revision, cursor: input.cursor } };
      };
      const iterator: AsyncIterator<Tick> = {
        next: () => fired === 0 ? Promise.resolve(fire()) : new Promise(resolve => { timer = setTimeout(() => resolve(fire()), interval); }),
        return: async () => { state.disposals++; clearTimeout(timer); return { done: true, value: undefined }; },
      };
      return { [Symbol.asyncIterator]: () => iterator };
    },
    publicKeys: ["changed", "cursor", "projectId"],
    projectEvent: tick => tick.revision !== tick.cursor ? { changed: true, cursor: tick.revision, projectId: projectA } : null,
    wait: {
      maxWaiters: hooks.maxWaiters ?? 4,
      timeoutMs: input => input.timeoutMs,
      answer: (input, scope) => {
        state.answers++;
        state.answerSaw.push({ admitted: fixture.admission.admitted, disposals: state.disposals });
        return (hooks.answer ?? defaultAnswer)(input, scope) as WaitAnswer;
      },
    },
  };
  return { operation: new OperationRegistry().register(definition), state };
}

type Kind = "commit" | "refuse" | "stage";

/** A release whose every write (and `stage`, when `staged` is given) is logged with whether it ran inside admission. */
function delivery(fixture: ReturnType<typeof createWorld>, extra: Partial<WaitOptions> = {}, staged?: (value: WaitAnswer) => unknown) {
  const log: { kind: Kind; value: unknown; admitted: boolean }[] = [];
  const record = (kind: Kind) => (value: unknown) => { log.push({ kind, value, admitted: fixture.admission.admitted }); };
  const options: WaitOptions = {
    eligible: () => true, connected: () => true, deadline: fixture.clock.now + 60_000, commit: record("commit"), refuse: record("refuse"),
    ...(staged ? { stage: async (value: WaitAnswer) => { record("stage")(value); await staged(value); } } : {}),
    ...extra,
  };
  return { log, options, kinds: () => log.map(entry => entry.kind) };
}

describe("waitRelease: answers", () => {
  it("answers a change at the first tick in a fresh phase; the source opens once and is disposed before the answer", async () => {
    const { fixture, alice, runner } = world();
    const { operation, state } = waiting(fixture);
    state.revision = 3;
    const d = delivery(fixture);
    expect(await runner.waitRelease(operation, alice.context, at(0), d.options)).toEqual({ status: "committed" });
    expect(d.log).toEqual([{ kind: "commit", value: { changed: true, cursor: 3, projectId: projectA }, admitted: true }]);
    expect(state).toMatchObject({ opens: 1, ticks: 1, disposals: 1, answers: 1, admittedOnTick: [false] });
    expect(state.answerSaw).toEqual([{ admitted: true, disposals: 1 }]);
  });

  it("releases nothing on unchanged ticks and wakes when the revision moves", async () => {
    const { fixture, alice, runner } = world();
    const { operation, state } = waiting(fixture, { interval: 5, onTick: n => { if (n === 3) state.revision = 1; } });
    const d = delivery(fixture);
    expect(await runner.waitRelease(operation, alice.context, at(0), d.options)).toEqual({ status: "committed" });
    expect(d.log).toEqual([{ kind: "commit", value: { changed: true, cursor: 1, projectId: projectA }, admitted: true }]);
    expect(state).toMatchObject({ opens: 1, ticks: 3, disposals: 1, answers: 1 });
    // No admission is held while the source is awaited.
    expect(state.admittedOnTick).toEqual([false, false, false]);
  });

  it("answers its timeout with the unchanged cursor after disposing the source", async () => {
    const { fixture, alice, runner } = world();
    const { operation, state } = waiting(fixture, { interval: 5 });
    const d = delivery(fixture);
    expect(await runner.waitRelease(operation, alice.context, at(0, 30), d.options)).toEqual({ status: "committed" });
    expect(d.log).toEqual([{ kind: "commit", value: { changed: false, cursor: 0, projectId: projectA }, admitted: true }]);
    expect(state.ticks).toBeGreaterThan(1);
    expect(state).toMatchObject({ opens: 1, disposals: 1, answers: 1, answerSaw: [{ admitted: true, disposals: 1 }] });
    expect(state.admittedOnTick.every(admitted => !admitted)).toBe(true);
  });

  it("answers a source that ends by itself without disposing it", async () => {
    const { fixture, alice, runner } = world();
    const { operation, state } = waiting(fixture, { interval: 5, end: n => n === 2 });
    const d = delivery(fixture);
    expect(await runner.waitRelease(operation, alice.context, at(0), d.options)).toEqual({ status: "committed" });
    expect(d.kinds()).toEqual(["commit"]);
    expect(state).toMatchObject({ opens: 1, ticks: 2, disposals: 0, answers: 1 });
  });

  it("stream() still delivers a wait's event and its timeout as before and never calls the answer", async () => {
    const { fixture, alice, runner } = world();
    const { operation, state } = waiting(fixture, { interval: 10_000 });
    state.revision = 1;
    const changed = await runner.stream(operation, alice.context, at(0));
    if (!changed.ok) throw new Error("not opened");
    expect(await drain(changed.events)).toEqual([{ event: { changed: true, cursor: 1, projectId: projectA } }]);
    const silent = await runner.stream(operation, alice.context, at(1, 20));
    if (!silent.ok) throw new Error("not opened");
    expect(await drain(silent.events)).toEqual([]);
    await silent.events.return!();
    expect(state).toMatchObject({ opens: 2, disposals: 2, answers: 0 });
  });
});

describe("waitRelease: cancellation, slots and cleanup", () => {
  it("abort is never a timeout: cancelled, nothing written, the source disposed and the slot freed", async () => {
    const { fixture, alice, runner } = world();
    const { operation, state } = waiting(fixture, { maxWaiters: 1 });
    const abort = new AbortController();
    const d = delivery(fixture, { signal: abort.signal });
    setTimeout(() => abort.abort(), 10);
    expect(await runner.waitRelease(operation, alice.context, at(0, 40), d.options)).toEqual({ status: "refused", error: cancelled });
    expect(d.log).toEqual([]);
    expect(state).toMatchObject({ opens: 1, disposals: 1, answers: 0 });
    state.revision = 1;
    const next = delivery(fixture);
    expect(await runner.waitRelease(operation, alice.context, at(0), next.options)).toEqual({ status: "committed" });
  });

  it("shares waiter slots with stream() and holds its own until it returns", async () => {
    const { fixture, alice, runner } = world();
    const { operation, state } = waiting(fixture, { maxWaiters: 1, interval: 10_000 });
    const open = await runner.stream(operation, alice.context, at(0));
    if (!open.ok) throw new Error("not opened");
    const busy = delivery(fixture);
    expect(await runner.waitRelease(operation, alice.context, at(0), busy.options)).toEqual({ status: "committed" });
    expect(busy.log).toEqual([{ kind: "refuse", value: answer("busy", 503, "too_many_waiters", "retry"), admitted: true }]);
    await open.events.return!();

    state.revision = 1;
    const during: unknown[] = [];
    const d = delivery(fixture, {}, async () => { during.push(await runner.stream(operation, alice.context, at(0))); });
    expect(await runner.waitRelease(operation, alice.context, at(0), d.options)).toEqual({ status: "committed" });
    expect(during).toEqual([{ ok: false, error: answer("busy", 503, "too_many_waiters", "retry") }]);
    const after = await runner.stream(operation, alice.context, at(1));
    expect(after.ok).toBe(true);
    if (after.ok) await after.events.return!();
  });
});

describe("waitRelease: authority and the release policy", () => {
  it("a denied opening is written in a fresh phase without opening the source", async () => {
    const { fixture, runner } = world();
    const stranger = fixture.human("stranger");
    const { operation, state } = waiting(fixture);
    const d = delivery(fixture);
    expect(await runner.waitRelease(operation, stranger.context, at(0), d.options)).toEqual({ status: "committed" });
    expect(d.log).toEqual([{ kind: "refuse", value: notFound, admitted: true }]);
    const returned = delivery(fixture, { refuse: undefined });
    expect(await runner.waitRelease(operation, stranger.context, at(0), returned.options)).toEqual({ status: "refused", error: notFound });
    expect(returned.log).toEqual([]);
    expect(state.opens).toBe(0);
  });

  it("revocation during silence is decided at the timeout: written once, no answer", async () => {
    for (const writes of [true, false]) {
      const { fixture, alice, runner } = world();
      const { operation, state } = waiting(fixture, { interval: 10_000 });
      const d = delivery(fixture, writes ? {} : { refuse: undefined });
      setTimeout(() => fixture.grants.revokeAll(alice.id), 5);
      const result = await runner.waitRelease(operation, alice.context, at(0, 30), d.options);
      if (writes) {
        expect(result).toEqual({ status: "committed" });
        expect(d.log).toEqual([{ kind: "refuse", value: notFound, admitted: true }]);
      } else {
        expect(result).toEqual({ status: "refused", error: notFound });
        expect(d.log).toEqual([]);
      }
      expect(state).toMatchObject({ opens: 1, disposals: 1, answers: 0 });
    }
  });

  it("a denial on a tick ends the wait and is written in one fresh phase; the source is never opened again", async () => {
    const { fixture, alice, runner } = world();
    const { operation, state } = waiting(fixture, { interval: 5, onTick: n => { if (n === 2) fixture.grants.revokeAll(alice.id); } });
    const d = delivery(fixture);
    expect(await runner.waitRelease(operation, alice.context, at(0), d.options)).toEqual({ status: "committed" });
    expect(d.log).toEqual([{ kind: "refuse", value: notFound, admitted: true }]);
    expect(state).toMatchObject({ opens: 1, ticks: 2, disposals: 1, answers: 0 });
  });

  it("checks the release policy at the opening, on every tick and in the final phase; its refusals are only returned", async () => {
    const notEligible = answer("unavailable", 503, "release_not_eligible");
    const timedOut = answer("unavailable", 503, "release_timed_out", "retry");

    const atOpen = world(), first = waiting(atOpen.fixture), closed = delivery(atOpen.fixture, { eligible: () => false });
    expect(await atOpen.runner.waitRelease(first.operation, atOpen.alice.context, at(0), closed.options)).toEqual({ status: "refused", error: notEligible });
    expect(closed.log).toEqual([]);
    expect(first.state.opens).toBe(0);

    const onTick = world();
    let eligible = true;
    const second = waiting(onTick.fixture, { interval: 5, onTick: n => { if (n === 2) eligible = false; } });
    const lost = delivery(onTick.fixture, { eligible: () => eligible });
    expect(await onTick.runner.waitRelease(second.operation, onTick.alice.context, at(0), lost.options)).toEqual({ status: "refused", error: notEligible });
    expect(lost.log).toEqual([]);
    expect(second.state).toMatchObject({ opens: 1, ticks: 2, disposals: 1, answers: 0 });

    const atEnd = world();
    let connected = true;
    const third = waiting(atEnd.fixture, { interval: 10_000 });
    const gone = delivery(atEnd.fixture, { connected: () => connected });
    setTimeout(() => { connected = false; }, 5);
    expect(await atEnd.runner.waitRelease(third.operation, atEnd.alice.context, at(0, 30), gone.options)).toEqual({ status: "refused", error: cancelled });
    expect(gone.log).toEqual([]);
    expect(third.state.answers).toBe(0);

    const late = world();
    const fourth = waiting(late.fixture, { interval: 10_000 });
    const expiring = delivery(late.fixture, { deadline: late.fixture.clock.now + 1_000 });
    setTimeout(() => { late.fixture.clock.now += 2_000; }, 5);
    expect(await late.runner.waitRelease(fourth.operation, late.alice.context, at(0, 30), expiring.options)).toEqual({ status: "refused", error: timedOut });
    expect(expiring.log).toEqual([]);
    expect(fourth.state.answers).toBe(0);
  });

  it("writes input, key and wait-bound refusals in a fresh admitted phase", async () => {
    const { fixture, alice, runner } = world();
    const { operation, state } = waiting(fixture);
    const cases: [unknown, Partial<WaitOptions>, ReturnType<typeof answer>][] = [
      [{ projectId: projectA }, {}, answer("invalid_request", 400, "invalid_input")],
      [at(0), { idempotencyKey: "k-1" }, answer("invalid_request", 400, "idempotency_not_supported")],
      [at(0, 0), {}, answer("invalid_request", 400, "invalid_wait_timeout")],
      [at(0, 20_001), {}, answer("invalid_request", 400, "invalid_wait_timeout")],
    ];
    for (const [raw, extra, expected] of cases) {
      const d = delivery(fixture, extra);
      expect(await runner.waitRelease(operation, alice.context, raw, d.options)).toEqual({ status: "committed" });
      expect(d.log).toEqual([{ kind: "refuse", value: expected, admitted: true }]);
    }
    expect(state.opens).toBe(0);
  });
});

describe("waitRelease: staged delivery (MCP)", () => {
  it("stages once outside admission, recomputes the answer and commits it in a final phase", async () => {
    const { fixture, alice, runner } = world();
    const { operation, state } = waiting(fixture);
    state.revision = 2;
    const d = delivery(fixture, {}, () => undefined);
    expect(await runner.waitRelease(operation, alice.context, at(0), d.options)).toEqual({ status: "committed" });
    const value = { changed: true, cursor: 2, projectId: projectA };
    expect(d.log).toEqual([{ kind: "stage", value, admitted: false }, { kind: "commit", value, admitted: true }]);
    expect(state).toMatchObject({ opens: 1, disposals: 1, answers: 2 });
  });

  it("a change while staging is release_payload_changed, written once instead of the staged answer", async () => {
    const { fixture, alice, runner } = world();
    const { operation, state } = waiting(fixture);
    state.revision = 2;
    const d = delivery(fixture, {}, () => { state.revision = 3; });
    expect(await runner.waitRelease(operation, alice.context, at(0), d.options)).toEqual({ status: "committed" });
    expect(d.kinds()).toEqual(["stage", "refuse"]);
    expect(d.log[1]).toEqual({ kind: "refuse", value: payloadChanged, admitted: true });
  });

  it("revocation while staging withholds the staged answer", async () => {
    for (const writes of [true, false]) {
      const { fixture, alice, runner } = world();
      const { operation, state } = waiting(fixture);
      state.revision = 1;
      const d = delivery(fixture, writes ? {} : { refuse: undefined }, () => { fixture.grants.revokeAll(alice.id); });
      const result = await runner.waitRelease(operation, alice.context, at(0), d.options);
      if (writes) {
        expect(result).toEqual({ status: "committed" });
        expect(d.kinds()).toEqual(["stage", "refuse"]);
        expect(d.log[1].value).toEqual(notFound);
      } else {
        expect(result).toEqual({ status: "refused", error: notFound });
        expect(d.kinds()).toEqual(["stage"]);
      }
      expect(state.opens).toBe(1);
    }
  });

  it("a denial before staging is written and nothing is staged", async () => {
    const { fixture, alice, runner } = world();
    const { operation } = waiting(fixture, { interval: 10_000 });
    const d = delivery(fixture, {}, () => undefined);
    setTimeout(() => fixture.grants.revokeAll(alice.id), 5);
    expect(await runner.waitRelease(operation, alice.context, at(0, 30), d.options)).toEqual({ status: "committed" });
    expect(d.log).toEqual([{ kind: "refuse", value: notFound, admitted: true }]);
  });

  it("abort while staging is cancelled and writes nothing", async () => {
    const { fixture, alice, runner } = world();
    const { operation, state } = waiting(fixture);
    state.revision = 1;
    const abort = new AbortController();
    const d = delivery(fixture, { signal: abort.signal }, () => abort.abort());
    expect(await runner.waitRelease(operation, alice.context, at(0), d.options)).toEqual({ status: "refused", error: cancelled });
    expect(d.kinds()).toEqual(["stage"]);
  });

  it("a failed stage is returned and nothing is written", async () => {
    const { fixture, alice, runner } = world();
    const { operation, state } = waiting(fixture);
    state.revision = 1;
    const d = delivery(fixture, {}, () => { throw new Error("stage /secret"); });
    const result = await runner.waitRelease(operation, alice.context, at(0), d.options);
    expect(result).toEqual({ status: "refused", error: answer("internal", 500, "unexpected_failure") });
    expect(d.kinds()).toEqual(["stage"]);
  });
});

describe("waitRelease: invalid calls and release errors", () => {
  it("refuses invalid options before taking a slot or opening the source", async () => {
    const { fixture, alice, runner } = world();
    const { operation, state } = waiting(fixture, { maxWaiters: 1 });
    const invalid: Record<string, unknown>[] = [
      { expectedCanonical: "{}" }, { refusal: { stage: async () => undefined, commit: () => undefined } }, { commit: undefined },
      { deadline: Number.NaN }, { eligible: "yes" }, { connected: undefined }, { stage: "no" }, { refuse: 1 },
    ];
    for (const extra of invalid) {
      const d = delivery(fixture, extra as Partial<WaitOptions>);
      expect(await runner.waitRelease(operation, alice.context, at(0), d.options), JSON.stringify(Object.keys(extra)))
        .toEqual({ status: "refused", error: answer("invalid_request", 400, "invalid_input") });
      expect(d.log).toEqual([]);
    }
    expect(state.opens).toBe(0);
    state.revision = 1;
    expect(await runner.waitRelease(operation, alice.context, at(0), delivery(fixture).options)).toEqual({ status: "committed" });
  });

  it("accepts only a bounded stream that defines an answer", async () => {
    const { fixture, alice, runner } = world();
    const { operation, state } = waiting(fixture);
    const read: ReadOperation<{ projectId: string }, object, object> = {
      id: "fixture.project_read", kind: "read", requirement: { require: onProject("project:read", "project") },
      parse: () => ({ projectId: projectA }), resources: input => ({ project: { kind: "project", id: input.projectId } }),
      read: () => ({}), publicKeys: [], project: () => ({}),
    };
    const unbounded = { ...operation, wait: undefined } as WaitOperation;
    const withoutAnswer = { ...operation, wait: { maxWaiters: 4, timeoutMs: () => 10 } } as WaitOperation;
    for (const candidate of [read, unbounded, withoutAnswer]) {
      const d = delivery(fixture);
      expect(await runner.waitRelease(candidate, alice.context, at(0), d.options)).toEqual({ status: "refused", error: answer("internal", 500, "invalid_operation") });
      expect(d.log).toEqual([]);
    }
    expect(state.opens).toBe(0);
  });

  it("writes an answer's failure once, and never follows a failed commit with another write", async () => {
    const results: [string, (input: WaitInput, scope: PhaseScope) => unknown, ReturnType<typeof answer>][] = [
      ["throws", () => { throw new Error("answer /secret"); }, answer("internal", 500, "unexpected_failure")],
      ["unlisted", (_input, scope) => ({ changed: true, cursor: 1, projectId: scope.resources.project.projectId, secret: "x" }), answer("internal", 500, "unlisted_public_field")],
      ["thenable", () => Promise.reject(new Error("late /secret")), answer("internal", 500, "answer_not_synchronous")],
    ];
    for (const [name, respond, expected] of results) {
      const { fixture, alice, runner } = world();
      const { operation, state } = waiting(fixture, { answer: respond });
      state.revision = 1;
      const d = delivery(fixture);
      const unhandled = await unhandledDuring(async () => {
        expect(await runner.waitRelease(operation, alice.context, at(0), d.options), name).toEqual({ status: "committed" });
      });
      expect(d.log, name).toEqual([{ kind: "refuse", value: expected, admitted: true }]);
      expect(JSON.stringify(d.log), name).not.toContain("secret");
      expect(unhandled, name).toEqual([]);
    }

    const { fixture, alice, runner } = world();
    const { operation, state } = waiting(fixture);
    state.revision = 1;
    let commits = 0;
    const d = delivery(fixture, { commit: () => { commits++; throw new Error("commit /secret"); } });
    expect(await runner.waitRelease(operation, alice.context, at(0), d.options))
      .toEqual({ status: "commit_failed", error: answer("internal", 500, "release_commit_failed") });
    expect(commits).toBe(1);
    expect(d.log).toEqual([]);
  });
});

describe("registration of a wait's answer", () => {
  it("accepts only a function, read once and kept in the frozen copy", () => {
    const { fixture } = world();
    const { operation } = waiting(fixture);
    expect(Object.isFrozen(operation.wait)).toBe(true);
    expect(typeof operation.wait?.answer).toBe("function");
    for (const bad of [1, "answer", {}, null]) {
      expect(() => new OperationRegistry().register({ ...operation, wait: { maxWaiters: 1, timeoutMs: () => 1, answer: bad } } as unknown as WaitOperation)).toThrow(TypeError);
    }
    const respond = () => ({ changed: false, cursor: 0, projectId: projectA });
    let reads = 0;
    const wait = { maxWaiters: 1, timeoutMs: () => 1, get answer() { reads++; return reads === 1 ? respond : 5; } };
    const copy = new OperationRegistry().register({ ...operation, wait } as unknown as WaitOperation);
    expect(copy.wait?.answer).toBe(respond);
    expect(reads).toBe(1);
  });
});
