import { describe, expect, it } from "vitest";
import type { ProjectId, PublicOperationError } from "@/shared/contracts/operations";
import type { StreamOperation } from "./operation";
import { anyProject } from "./requirements";
import { OperationRunner, type StreamReleaseOptions } from "./runner";
import { deferred, fakeStart, gatedAdmission, heldAdmission, projectA, projectB, setup, tick, unhandledDuring } from "./runner-fixture";

/**
 * `OperationRunner.streamRelease` (D3-8b): every event of a long-lived stream
 * is decided and written in one admitted phase, and every end disposes the
 * source once.
 */
interface Event { seq: number; projectId: ProjectId }
interface Frame { seq: number }
type Options = StreamReleaseOptions<Frame>;

const turns = async () => { for (let index = 0; index < 5; index++) await tick(); };

/** A source the test pushes into. `state.returns` counts its disposals. */
function pushed() {
  const queue: Event[] = [];
  const state = { opens: 0, returns: 0, ended: false };
  let reader: ((result: IteratorResult<Event>) => void) | null = null;
  const settle = (result: IteratorResult<Event>) => { const waiting = reader; reader = null; waiting?.(result); };
  const done: IteratorResult<Event> = { done: true, value: undefined };
  const iterator: AsyncIterator<Event> = {
    next: () => {
      const value = queue.shift();
      if (value) return Promise.resolve({ done: false, value });
      return state.ended ? Promise.resolve(done) : new Promise(resolve => { reader = resolve; });
    },
    return: () => { state.returns++; state.ended = true; settle(done); return Promise.resolve(done); },
  };
  const operation: StreamOperation<object, Event, Frame> = {
    id: "fixture.long_events", kind: "stream",
    requirement: { require: anyProject("project:read") },
    parse: raw => { if (Object.keys(raw as object).length > 0) throw new Error("no input"); return {}; },
    resources: () => ({}),
    open: () => { state.opens++; return { [Symbol.asyncIterator]: () => iterator }; },
    publicKeys: ["seq"],
    projectEvent: (event, release) => release.can("project:read", event.projectId) ? { seq: event.seq } : null,
  };
  return {
    operation, state,
    push(seq: number, projectId: ProjectId = projectA) { if (reader) settle({ done: false, value: { seq, projectId } }); else queue.push({ seq, projectId }); },
    finish() { state.ended = true; settle(done); },
  };
}

function world() {
  const { world: fixture, alice } = setup();
  const source = pushed();
  const abort = new AbortController();
  const written: { frame: Frame; admitted: boolean }[] = [];
  const refused: { error: PublicOperationError; admitted: boolean }[] = [];
  const start = (extra: Partial<Options> = {}, raw: unknown = {}, runner = new OperationRunner(fixture.runtime())) => runner.streamRelease<Frame>(source.operation, alice.context, raw, {
    eligible: () => true, connected: () => true, deadline: fixture.clock.now + 10_000, signal: abort.signal,
    commit: frame => { written.push({ frame, admitted: fixture.admission.admitted }); return true; },
    refuse: error => { refused.push({ error, admitted: fixture.admission.admitted }); },
    ...extra,
  });
  const revoke = () => { fixture.verifier.revoke("provider_session", alice.credentialId); };
  return { fixture, alice, source, abort, written, refused, start, revoke, seqs: () => written.map(entry => entry.frame.seq) };
}

describe("streamRelease: events", () => {
  it("writes each event inside the admitted phase that decided it and holds no admission while it waits", async () => {
    const { fixture, source, written, start } = world();
    const result = start();
    source.push(1);
    await turns();
    expect(fixture.admission.admitted).toBe(false);
    source.push(2, projectB);
    source.push(3);
    await turns();
    // Event 2 belongs to a project the caller cannot read: withheld, not refused.
    expect(written).toEqual([{ frame: { seq: 1 }, admitted: true }, { frame: { seq: 3 }, admitted: true }]);
    source.finish();
    expect(await result).toEqual({ status: "ended", error: null });
    expect(source.state.opens).toBe(1);
  });

  it("applies the deadline to the opening only", async () => {
    const { fixture, source, seqs, start } = world();
    const result = start();
    source.push(1);
    await turns();
    fixture.clock.now += 60 * 60_000;
    source.push(2);
    await turns();
    expect(seqs()).toEqual([1, 2]);
    source.finish();
    await result;

    const late = world();
    const refusal = late.start();
    await turns();
    late.fixture.clock.now += 10_000;
    late.source.push(1);
    expect(await refusal).toMatchObject({ status: "refused", error: { reason: "release_timed_out" } });
    expect([late.written, late.refused, late.source.state.returns]).toEqual([[], [], 1]);
  });
});

describe("streamRelease: a revocation against an event", () => {
  it("writes nothing more once the credential is revoked, and ends in silence", async () => {
    const { source, seqs, refused, start, revoke } = world();
    const result = start();
    source.push(1);
    await turns();
    revoke();
    source.push(2);
    source.push(3);
    expect(await result).toMatchObject({ status: "ended", error: { category: "unauthenticated", reason: "credential_no_longer_valid" } });
    expect([seqs(), refused, source.state.returns]).toEqual([[1], [], 1]);
  });

  it("a revocation committed while the event waits for admission wins; one after the write does not undo it", async () => {
    const before = world();
    const first = before.start();
    before.source.push(1);
    await turns();
    // The event is already taken from the source; the revocation commits just before its phase.
    before.fixture.admission.onAdmit = () => { before.revoke(); };
    before.source.push(2);
    expect(await first).toMatchObject({ status: "ended", error: { reason: "credential_no_longer_valid" } });
    expect(before.seqs()).toEqual([1]);

    const after = world();
    const second = after.start({ commit: frame => { after.written.push({ frame, admitted: true }); if (frame.seq === 2) after.revoke(); return true; } });
    after.source.push(1);
    after.source.push(2);
    after.source.push(3);
    expect(await second).toMatchObject({ status: "ended", error: { reason: "credential_no_longer_valid" } });
    expect(after.seqs()).toEqual([1, 2]);
  });

  it("ends when the last grant is gone, also for an event that would be withheld", async () => {
    const { fixture, alice, source, seqs, start } = world();
    const result = start();
    source.push(1);
    await turns();
    fixture.grants.revokeAll(alice.id);
    source.push(2, projectB);
    expect(await result).toMatchObject({ status: "ended", error: { category: "forbidden", reason: "permission_denied" } });
    expect([seqs(), source.state.returns]).toEqual([[1], 1]);
  });

  it("ends when the release policy no longer allows it", async () => {
    const { source, seqs, start } = world();
    let eligible = true;
    const result = start({ eligible: () => eligible });
    source.push(1);
    await turns();
    eligible = false;
    source.push(2);
    expect(await result).toMatchObject({ status: "ended", error: { reason: "release_not_eligible" } });
    expect([seqs(), source.state.returns]).toEqual([[1], 1]);
  });
});

describe("streamRelease: refusals before the first event", () => {
  it("writes the refusal inside a fresh admitted phase and never opens the source again", async () => {
    const { source, written, refused, start, revoke } = world();
    const result = start();
    await turns();
    revoke();
    source.push(1);
    expect(await result).toEqual({ status: "committed" });
    expect(refused).toMatchObject([{ error: { reason: "credential_no_longer_valid" }, admitted: true }]);
    expect([written, source.state.opens, source.state.returns]).toEqual([[], 1, 1]);
  });

  it("refuses input and a source that ends at once", async () => {
    const input = world();
    expect(await input.start({}, { projectId: "project-a" })).toEqual({ status: "committed" });
    expect(input.refused).toMatchObject([{ error: { category: "invalid_request" }, admitted: true }]);
    expect(input.source.state.opens).toBe(0);

    const closed = world();
    closed.source.finish();
    expect(await closed.start()).toEqual({ status: "committed" });
    expect(closed.refused).toMatchObject([{ error: { category: "unavailable", reason: "stream_closed", retry: "retry" } }]);
  });

  it("returns the refusal of the release policy for the transport", async () => {
    const { refused, source, start } = world();
    expect(await start({ eligible: () => false })).toMatchObject({ status: "refused", error: { reason: "release_not_eligible" } });
    expect([refused, source.state.opens]).toEqual([[], 0]);
  });

  it("takes only a stream without a wait and complete options", async () => {
    const { fixture, alice, source, start } = world();
    const runner = new OperationRunner(fixture.runtime());
    const options: Options = { eligible: () => true, connected: () => true, deadline: fixture.clock.now + 1, commit: () => true };
    const invalid = { status: "refused", error: { category: "internal", reason: "invalid_operation" } };
    expect(await runner.streamRelease(fakeStart(fixture).operation, alice.context, {}, options)).toMatchObject(invalid);
    expect(await runner.streamRelease({ ...source.operation, wait: { maxWaiters: 1, timeoutMs: () => 1 } }, alice.context, {}, options)).toMatchObject(invalid);
    expect(await start({ deadline: Number.NaN })).toMatchObject({ status: "refused", error: { category: "invalid_request", reason: "invalid_input" } });
    expect(source.state.opens).toBe(0);
  });
});

describe("streamRelease: ends", () => {
  it("ends after the event a slow caller did not take at once", async () => {
    const { source, written, start } = world();
    const result = start({ commit: frame => { written.push({ frame, admitted: true }); return frame.seq !== 2; } });
    for (const seq of [1, 2, 3]) source.push(seq);
    expect(await result).toEqual({ status: "ended", error: null });
    expect([written.map(entry => entry.frame.seq), source.state.returns]).toEqual([[1, 2], 1]);
  });

  it("answers commit_failed for a write that throws or returns a promise, and writes nothing after it", async () => {
    for (const fault of [() => { throw new Error("socket /secret"); }, () => Promise.reject(new Error("late /secret"))]) {
      const { source, refused, start } = world();
      let calls = 0;
      const unhandled = await unhandledDuring(async () => {
        const result = start({ commit: () => { calls++; return fault() as unknown as boolean; } });
        source.push(1);
        source.push(2);
        expect(await result).toMatchObject({ status: "commit_failed", error: { reason: "release_commit_failed" } });
      });
      expect([calls, refused, source.state.returns, unhandled]).toEqual([1, [], 1, []]);
    }
  });

  it("abort: before the opening, while it waits for admission, before the first event and while open", async () => {
    const before = world();
    before.abort.abort();
    expect(await before.start()).toMatchObject({ status: "refused" });
    expect(before.source.state.opens).toBe(0);

    const queued = world();
    const { admission } = gatedAdmission(queued.fixture);
    const waiting = queued.start({}, {}, new OperationRunner({ ...queued.fixture.runtime(), admission }));
    await turns();
    queued.abort.abort();
    expect(await waiting).toMatchObject({ status: "refused", error: { reason: "request_cancelled" } });
    expect([queued.source.state.opens, queued.refused]).toEqual([0, []]);

    const opening = world();
    const opened = opening.start();
    await turns();
    opening.abort.abort();
    expect(await opened).toMatchObject({ status: "refused", error: { reason: "request_cancelled" } });
    expect([opening.source.state.returns, opening.written, opening.refused]).toEqual([1, [], []]);

    const open = world();
    const result = open.start();
    open.source.push(1);
    await turns();
    open.abort.abort();
    open.source.push(2);
    expect(await result).toEqual({ status: "ended", error: null });
    expect([open.seqs(), open.source.state.returns]).toEqual([[1], 1]);
  });

  it("leaves no unhandled rejection when the source fails while the caller leaves", async () => {
    const { source, abort, start } = world();
    let fail!: (error: Error) => void;
    source.operation.open = () => ({ [Symbol.asyncIterator]: () => ({
      next: () => new Promise<IteratorResult<Event>>((_, reject) => { fail = reject; }),
      return: () => Promise.reject(new Error("dispose /secret")),
    }) });
    expect(await unhandledDuring(async () => {
      const result = start();
      await turns();
      abort.abort();
      fail(new Error("source /secret"));
      expect(await result).toMatchObject({ status: "refused", error: { reason: "request_cancelled" } });
    })).toEqual([]);
  });
});

describe("streamRelease: many streams of one runner", () => {
  /** `count` open streams, each past its first event. `hold()` makes admissions wait until its answer is called. */
  async function crowd(count: number) {
    const { world: fixture, alice } = setup();
    const gate = { waiting: 0, held: null as Promise<void> | null };
    const admission = heldAdmission(fixture.admission, options => {
      if (!gate.held) return undefined;
      gate.waiting++;
      // Like the real gate: an aborted wait leaves the queue at once.
      const left = new Promise<void>(resolve => { options?.signal?.addEventListener("abort", () => { resolve(); }, { once: true }); });
      return Promise.race([gate.held, left]).finally(() => { gate.waiting--; });
    });
    const runner = new OperationRunner({ ...fixture.runtime(), admission });
    const written: [stream: number, seq: number][] = [];
    const streams = Array.from({ length: count }, (_, index) => {
      const source = pushed(), abort = new AbortController();
      const policy = { eligible: true, flowing: true };
      const result = runner.streamRelease<Frame>(source.operation, alice.context, {}, {
        eligible: () => policy.eligible, connected: () => true, deadline: fixture.clock.now + 10_000, signal: abort.signal,
        commit: frame => { written.push([index, frame.seq]); return policy.flowing; },
      });
      source.push(1);
      return { source, abort, policy, result };
    });
    await turns();
    expect(written.splice(0)).toHaveLength(count);
    const hold = () => {
      const { promise, resolve } = deferred();
      gate.held = promise;
      return () => { gate.held = null; resolve(); };
    };
    const pushAll = (seq: number) => { for (const { source } of streams) source.push(seq); };
    const finish = async () => {
      for (const { source } of streams) source.finish();
      await Promise.all(streams.map(({ result }) => result));
    };
    return { gate, streams, written, hold, pushAll, finish };
  }

  it("asks for one event's admission at a time and serves the streams in the order they came", async () => {
    const { gate, written, hold, pushAll, finish } = await crowd(6);
    const open = hold();
    pushAll(2);
    await turns();
    expect([gate.waiting, written]).toEqual([1, []]);
    open();
    await turns();
    expect(written).toEqual([0, 1, 2, 3, 4, 5].map(stream => [stream, 2]));
    await finish();
  });

  it("ends a stream that leaves while it waits, for its turn or for admission, at once and passes the turn on", async () => {
    const { gate, streams, written, hold, pushAll, finish } = await crowd(4);
    const open = hold();
    pushAll(2);
    await turns();
    streams[2].abort.abort();
    expect(await streams[2].result).toEqual({ status: "ended", error: null });
    streams[0].abort.abort();
    expect(await streams[0].result).toEqual({ status: "ended", error: null });
    await turns();
    // Stream 1 has taken over the only place in the queue.
    expect([gate.waiting, written, streams[2].source.state.returns, streams[0].source.state.returns]).toEqual([1, [], 1, 1]);
    open();
    await turns();
    expect(written).toEqual([[1, 2], [3, 2]]);
    await finish();
  });

  it("is not held up by a stream that is refused or does not take its frame", async () => {
    const { streams, written, pushAll, finish } = await crowd(3);
    streams[0].policy.eligible = false;
    streams[1].policy.flowing = false;
    pushAll(2);
    expect(await streams[0].result).toMatchObject({ status: "ended", error: { reason: "release_not_eligible" } });
    expect(await streams[1].result).toEqual({ status: "ended", error: null });
    pushAll(3);
    await turns();
    expect(written).toEqual([[1, 2], [2, 2], [2, 3]]);
    await finish();
  });
});
