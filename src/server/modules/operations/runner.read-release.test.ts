import { describe, expect, it, vi } from "vitest";
import { FRESH_LOGIN_WINDOW_MS } from "@/shared/contracts/operations";
import type { AuthenticationContext } from "./authentication-context";
import { OperationError } from "./errors";
import type { PhaseScope, QueryOperation, ReadOperation } from "./operation";
import { admissionRefusal, P } from "./operations-fixture";
import { canonicalJson, MAX_RELEASE_DEPTH, MAX_RELEASE_NODES } from "./release";
import { authenticated, onProject } from "./requirements";
import { OperationRunner, type ReadReleaseOptions, type RunOptions } from "./runner";
import { fakeStart, fakeStream, gatedAdmission, projectA, projectB, REGISTRATION, setup } from "./runner-fixture";
import { sessionDescribe } from "./session-describe";

type Value = { value: number; nested: { a: number; b: number } };
type Read = ReadOperation<object, Value, Value>;
const options = <P>(commit: (value: P) => void, extra: Partial<ReadReleaseOptions<P>> = {}): ReadReleaseOptions<P> => ({
  eligible: () => true, connected: () => true, deadline: Number.MAX_SAFE_INTEGER, commit, ...extra,
});
const publicError = (category: string, status: number, reason: string, retry = "none") => ({ category, status, reason, retry, effect: null });
function fixture() {
  const state = setup();
  const operation: Read = {
    id: "fixture.read_release", kind: "read", requirement: { require: authenticated() },
    parse: () => ({}), resources: () => ({}), read: () => ({ value: 1, nested: { a: 2, b: 3 } }),
    project: value => value, publicKeys: ["value", "nested"],
  };
  return { ...state, operation };
}

describe("read-release inside admission", () => {
  it("commits exactly the normal path's released value, synchronously inside admission", async () => {
    const { world, runner, alice, operation } = fixture();
    const earlier = await runner.run(operation, alice.context, {});
    if (!earlier.ok) throw new Error("fixture read failed");
    const original = world.admission.run.bind(world.admission);
    world.admission.run = (callback, opts) => original(() => {
      const result = callback();
      expect(result).not.toBeInstanceOf(Promise);
      return result;
    }, opts);
    const commit = vi.fn(value => {
      expect(world.admission.admitted).toBe(true);
      expect(value).toEqual(earlier.value);
      expect(value).not.toBe(earlier.value);
    });
    expect(await runner.readRelease(operation, alice.context, {}, options(commit))).toEqual({ status: "committed" });
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("calls captured methods with the options object as receiver (reassigned: %s)", async reassign => {
    const { world, alice, operation } = fixture();
    class Release implements ReadReleaseOptions<Value> {
      deadline = Number.MAX_SAFE_INTEGER;
      calls = { eligible: 0, connected: 0, commit: 0 };
      values: Value[] = [];
      eligible() { this.calls.eligible++; return true; }
      connected() { this.calls.connected++; return true; }
      commit(value: Value) { this.calls.commit++; this.values.push(value); }
    }
    const release = new Release();
    const gated = gatedAdmission(world);
    const releasing = new OperationRunner({ ...world.runtime(), admission: gated.admission });
    const pending = releasing.readRelease(operation, alice.context, {}, release);
    expect(release.calls).toEqual({ eligible: 0, connected: 0, commit: 0 });
    const replacements = { eligible: vi.fn(() => false), connected: vi.fn(() => false), commit: vi.fn() };
    if (reassign) Object.assign(release, replacements);
    gated.open();
    expect(await pending).toEqual({ status: "committed" });
    expect(release.calls).toEqual({ eligible: 1, connected: 1, commit: 1 });
    expect(release.values).toEqual([{ value: 1, nested: { a: 2, b: 3 } }]);
    for (const replacement of Object.values(replacements)) expect(replacement).not.toHaveBeenCalled();
  });

  it.each(["read", "project"] as const)("refuses when the deadline is reached during %s", async step => {
    for (const validated of [false, true]) {
      const { world, runner, alice, operation } = fixture();
      const deadline = world.clock.now + 10;
      if (step === "read") {
        const read = operation.read;
        operation.read = (input, phase) => { const value = read(input, phase); world.clock.now = deadline; return value; };
      } else {
        const project = operation.project;
        operation.project = (value, release) => { const projected = project(value, release); world.clock.now = deadline; return projected; };
      }
      const commit = vi.fn();
      expect(await runner.readRelease(operation, alice.context, {}, options(commit, {
        deadline, ...(validated ? { expectedCanonical: canonicalJson({ value: 1, nested: { a: 2, b: 3 } }) } : {}),
      }))).toEqual({ status: "refused", error: publicError("unavailable", 503, "release_timed_out", "retry") });
      expect(commit).not.toHaveBeenCalled();
    }
  });

  it.each<[string, () => unknown]>([
    ["NaN", () => NaN], ["infinity", () => Infinity], ["negative infinity", () => -Infinity],
    ["promise", () => Promise.reject(new Error("late secret"))],
    ["thenable", () => ({ then(_resolve: unknown, reject: (error: unknown) => void) { reject(new Error("late secret")); } })],
  ])("refuses a %s clock answer immediately before commit", async (_name, answer) => {
    const { world, alice, operation } = fixture();
    const now = vi.fn(() => answer() as number).mockImplementationOnce(() => world.clock.now);
    const releasing = new OperationRunner({ ...world.runtime(), now });
    const commit = vi.fn();
    expect(await releasing.readRelease(operation, alice.context, {}, options(commit)))
      .toEqual({ status: "refused", error: publicError("unavailable", 503, "release_timed_out", "retry") });
    expect(now).toHaveBeenCalledTimes(2);
    expect(commit).not.toHaveBeenCalled();
  });

  it("stays committed when the deadline is reached only after commit returns", async () => {
    const { world, runner, alice, operation } = fixture();
    const deadline = world.clock.now + 10;
    const original = world.admission.run.bind(world.admission);
    const commit = vi.fn(() => { expect(world.clock.now).toBeLessThan(deadline); });
    world.admission.run = (callback, opts) => original(() => {
      const result = callback();
      expect(commit).toHaveBeenCalledTimes(1);
      world.clock.now = deadline;
      return result;
    }, opts);
    expect(await runner.readRelease(operation, alice.context, {}, options(commit, { deadline }))).toEqual({ status: "committed" });
    expect(commit).toHaveBeenCalledTimes(1);
    expect(world.clock.now).toBe(deadline);
  });

  it("reruns session.describe after a grant is removed; direct release drops the project, buffered release refuses", async () => {
    for (const validated of [false, true]) {
      const { world, runner, alice } = setup();
      const earlier = await runner.run(sessionDescribe, alice.context, {});
      if (!earlier.ok) throw new Error("fixture read failed");
      expect(earlier.value.projects.map(p => p.projectId)).toEqual([projectA]);
      const gated = gatedAdmission(world);
      const releasing = new OperationRunner({ ...world.runtime(), admission: gated.admission });
      const commit = vi.fn();
      const pending = releasing.readRelease(sessionDescribe, alice.context, {}, options(commit,
        validated ? { expectedCanonical: canonicalJson(earlier.value) } : {}));
      world.grants.revokeAll(alice.id);
      gated.open();
      expect(await pending).toEqual(validated
        ? { status: "refused", error: publicError("conflict", 409, "release_payload_changed") }
        : { status: "committed" });
      if (validated) expect(commit).not.toHaveBeenCalled();
      else {
        expect(commit).toHaveBeenCalledTimes(1);
        expect(commit.mock.calls[0][0].projects).toEqual([]);
        expect(commit.mock.calls[0][0]).not.toEqual(earlier.value);
      }
    }
  });

  it.each(["credential", "generation", "eligibility", "deadline", "connection", "abort"] as const)(
    "refuses %s changed after an earlier read and before release admission", async change => {
      const { world, runner, alice, operation } = fixture();
      const earlier = await runner.run(operation, alice.context, {});
      if (!earlier.ok) throw new Error("fixture read failed");
      const gated = gatedAdmission(world);
      const releasing = new OperationRunner({ ...world.runtime(), admission: gated.admission });
      const commit = vi.fn();
      const controller = new AbortController();
      let eligible = true, connected = true;
      const deadline = world.clock.now + 10;
      const pending = releasing.readRelease(operation, alice.context, {}, options(commit, {
        eligible: () => eligible, connected: () => connected, deadline, signal: controller.signal,
        expectedCanonical: canonicalJson(earlier.value),
      }));
      if (change === "credential") world.verifier.revoke("provider_session", alice.credentialId);
      if (change === "generation") world.verifier.update("provider_session", alice.credentialId,
        current => ({ ...current, identity: { ...current.identity, generation: current.identity.generation + 1 } }));
      if (change === "eligibility") eligible = false;
      if (change === "deadline") world.clock.now = deadline;
      if (change === "connection") connected = false;
      if (change === "abort") controller.abort();
      gated.open();
      const expected = change === "credential" || change === "generation"
        ? publicError("unauthenticated", 401, "credential_no_longer_valid", "reauthenticate")
        : change === "eligibility" ? publicError("unavailable", 503, "release_not_eligible")
          : change === "deadline" ? publicError("unavailable", 503, "release_timed_out", "retry")
            : publicError("unavailable", 503, "request_cancelled", "retry");
      expect(await pending).toEqual({ status: "refused", error: expected });
      expect(commit).not.toHaveBeenCalled();
    });

  it("validates equal data regardless of object key order, but refuses changed or added fields", async () => {
    const { runner, alice, operation } = fixture();
    const earlier = await runner.run(operation, alice.context, {});
    if (!earlier.ok) throw new Error("fixture read failed");
    const cases: [unknown, boolean][] = [
      [earlier.value, true],
      [{ nested: { b: 3, a: 2 }, value: 1 }, true],
      [{ value: 2, nested: { a: 2, b: 3 } }, false],
      [{ ...earlier.value, added: true }, false],
    ];
    for (const [payload, equal] of cases) {
      const commit = vi.fn();
      expect(await runner.readRelease(operation, alice.context, {}, options(commit, { expectedCanonical: canonicalJson(payload) })))
        .toEqual(equal ? { status: "committed" } : { status: "refused", error: publicError("conflict", 409, "release_payload_changed") });
      expect(commit).toHaveBeenCalledTimes(equal ? 1 : 0);
    }
    // The option is canonical text, not arbitrary JSON. Noncanonical input is a mismatch.
    const commit = vi.fn();
    expect(await runner.readRelease(operation, alice.context, {}, options(commit, { expectedCanonical: JSON.stringify(earlier.value) })))
      .toEqual({ status: "refused", error: publicError("conflict", 409, "release_payload_changed") });
    expect(commit).not.toHaveBeenCalled();
  });

  const noAnswers: [string, () => unknown][] = [
    ["false", () => false], ["number", () => 1], ["undefined", () => undefined],
    ["throw", () => { throw new OperationError("forbidden", "private_detail"); }],
    ["promise", () => Promise.reject(new Error("late secret"))],
    ["thenable", () => ({ then(_resolve: unknown, reject: (error: unknown) => void) { reject(new Error("late secret")); } })],
  ];
  for (const field of ["eligible", "connected"] as const) {
    it.each(noAnswers)(`${field}: %s gives no synchronous true`, async (_name, predicate) => {
      const { runner, alice, operation } = fixture();
      const commit = vi.fn();
      operation.read = vi.fn(operation.read);
      expect(await runner.readRelease(operation, alice.context, {}, options(commit, { [field]: predicate as () => boolean })))
        .toEqual({ status: "refused", error: field === "eligible"
          ? publicError("unavailable", 503, "release_not_eligible") : publicError("unavailable", 503, "request_cancelled", "retry") });
      expect(commit).not.toHaveBeenCalled();
      expect(operation.read).not.toHaveBeenCalled();
    });
  }

  it.each(["throw", "promise", "thenable", "throwing_then"] as const)("commit %s fails once without retry or re-read", async kind => {
    const { runner, alice, operation } = fixture();
    operation.read = vi.fn(operation.read);
    const commit = vi.fn(() => {
      if (kind === "throw") throw new OperationError("forbidden", "secret_reason");
      if (kind === "promise") return Promise.reject(new Error("late secret"));
      if (kind === "throwing_then") return Object.defineProperty({}, "then", { get() { throw new Error("secret"); } });
      return { then(_resolve: unknown, reject: (error: unknown) => void) { reject(new Error("secret")); } };
    });
    expect(await runner.readRelease(operation, alice.context, {}, options(commit)))
      .toEqual({ status: "commit_failed", error: publicError("internal", 500, "release_commit_failed") });
    expect(commit).toHaveBeenCalledTimes(1);
    expect(operation.read).toHaveBeenCalledTimes(1);
  });

  it("a synchronous void callback may return another ordinary value; only thenables fail decision W", async () => {
    const { runner, alice, operation } = fixture();
    expect(await runner.readRelease(operation, alice.context, {}, options(() => 17))).toEqual({ status: "committed" });
  });

  it("closes the read scope before commit and permits an inherited nested admission as elsewhere", async () => {
    const { runner, alice, operation } = fixture();
    let scope!: PhaseScope;
    const read = operation.read;
    operation.read = (input, phase) => { scope = phase; return read(input, phase); };
    let nested: ReturnType<typeof runner.run> | undefined;
    const commit = vi.fn(() => {
      expect(() => scope.authorizePrincipal({ kind: "account", accountId: alice.id }, { require: authenticated() }))
        .toThrow("phase_closed");
      nested = runner.run(sessionDescribe, alice.context, {});
    });
    expect(await runner.readRelease(operation, alice.context, {}, options(commit))).toEqual({ status: "committed" });
    expect(await nested).toMatchObject({ ok: true });
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it("requires both predicates and a finite explicit deadline", async () => {
    const { runner, alice, operation } = fixture();
    for (const extra of [{ eligible: undefined }, { connected: undefined }, { deadline: undefined }, { deadline: NaN }, { deadline: Infinity }]) {
      const commit = vi.fn();
      expect(await runner.readRelease(operation, alice.context, {}, options(commit, extra as Partial<ReadReleaseOptions<Value>>)))
        .toEqual({ status: "refused", error: publicError("invalid_request", 400, "invalid_input") });
      expect(commit).not.toHaveBeenCalled();
    }
  });

  it("refuses mutation, query and stream shapes before any operation work", async () => {
    const { runner, world, alice, operation } = fixture();
    const mutation = fakeStart(world);
    const stream = fakeStream(world, () => undefined);
    const query: QueryOperation<object, Value, Value> = { ...operation, kind: "query", plan: () => ({}), work: vi.fn(async () => operation.read({}, {} as PhaseScope)) };
    const commit = vi.fn();
    for (const wrong of [mutation.operation, query, stream.operation]) {
      expect(await runner.readRelease(wrong as typeof query, alice.context, {}, options(commit)))
        .toEqual({ status: "refused", error: publicError("internal", 500, "invalid_operation") });
    }
    expect(mutation.log.attempts).toBe(0);
    expect(stream.state.opens).toBe(0);
    expect(query.work).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
  });
});

/** One table drives both normal reads and read-release, including failure order and strict release checks. */
type Fixture = ReturnType<typeof fixture>;
type Refusal = { name: string; change(f: Fixture): void; raw?: unknown; options?: RunOptions; reason: string };
const late = () => Promise.reject(new Error("private late failure")) as never;
const refusals: Refusal[] = [
  { name: "unminted context", change: f => { f.alice.context = {} as AuthenticationContext; }, reason: "unrecognized_context" },
  { name: "revoked credential", change: f => f.world.verifier.revoke("provider_session", f.alice.credentialId), reason: "credential_no_longer_valid" },
  { name: "closed listener", change: f => { f.world.listenerOpen.value = false; }, reason: "listener_closed" },
  { name: "excluded listener before parse", change: f => { f.operation.excludedListeners = ["api"]; f.operation.parse = () => { throw new Error("must not run"); }; }, reason: "operation_not_registered" },
  { name: "invalid request", change: f => { f.operation.parse = () => { throw new Error("secret"); }; }, reason: "invalid_input" },
  { name: "parse thenable", change: f => { f.operation.parse = late; }, reason: "parse_not_synchronous" },
  { name: "resource callback thenable", change: f => { f.operation.resources = late; }, reason: "resources_not_synchronous" },
  { name: "missing resource", change: f => { f.operation.resources = () => ({ registration: { kind: "registration", id: "missing" } }); }, reason: "resource_not_found" },
  { name: "hidden resource", change: f => { f.world.grants.revokeAll(f.alice.id); f.operation.resources = () => ({ registration: REGISTRATION }); f.operation.requirement = { require: onProject("runtime:control", "registration") }; }, reason: "resource_not_found" },
  { name: "visible forbidden resource", change: f => { f.operation.resources = () => ({ registration: REGISTRATION }); f.operation.requirement = { require: onProject("config:write", "registration") }; }, reason: "permission_denied" },
  { name: "stale login", change: f => { f.operation.requirement = { require: authenticated(), freshLogin: true }; f.world.clock.now += FRESH_LOGIN_WINDOW_MS; }, reason: "fresh_login_required" },
  { name: "idempotency not supported", change: () => undefined, options: { idempotencyKey: "k" }, reason: "idempotency_not_supported" },
  { name: "admission busy", change: f => { f.world.admission.onAdmit = () => { throw admissionRefusal("busy"); }; }, reason: "admission_refused" },
  { name: "admission unavailable", change: f => { f.world.admission.onAdmit = () => { throw admissionRefusal("closed"); }; }, reason: "database_unavailable" },
  { name: "aborted admission", change: () => undefined, options: { signal: AbortSignal.abort() }, reason: "request_cancelled" },
  { name: "clock throws", change: f => { f.runner = new OperationRunner({ ...f.world.runtime(), now: () => { throw new Error("secret"); } }); }, reason: "unexpected_failure" },
  { name: "grants thenable", change: f => { f.runner = new OperationRunner({ ...f.world.runtime(), grants: late }); }, reason: "runtime_not_synchronous" },
  { name: "read throws", change: f => { f.operation.read = () => { throw new OperationError("gone", "fixture_gone"); }; }, reason: "fixture_gone" },
  { name: "read thenable", change: f => { f.operation.read = late; }, reason: "read_not_synchronous" },
  { name: "project throws", change: f => { f.operation.project = () => { throw new Error("secret"); }; }, reason: "unexpected_failure" },
  { name: "project thenable", change: f => { f.operation.project = late; }, reason: "projection_not_synchronous" },
  { name: "unlisted key", change: f => { f.operation.project = result => ({ ...result, secret: true }); }, reason: "unlisted_public_field" },
  { name: "accessor", change: f => { f.operation.project = () => ({ get value(): number { throw new Error("never read"); }, nested: { a: 2, b: 3 } }); }, reason: "invalid_projection" },
  { name: "toJSON", change: f => { f.operation.project = result => ({ ...result, toJSON: () => ({}) }); }, reason: "invalid_projection" },
  { name: "depth limit", change: f => { let nested: unknown = null; for (let n = 0; n <= MAX_RELEASE_DEPTH; n++) nested = { nested }; f.operation.project = () => ({ value: 1, nested }) as Value; }, reason: "invalid_projection" },
  { name: "node limit", change: f => { f.operation.project = () => ({ value: 1, nested: Array(MAX_RELEASE_NODES).fill(null) }) as unknown as Value; }, reason: "invalid_projection" },
];

describe("read refusal parity", () => {
  it.each(refusals)("$name", async row => {
    const f = fixture();
    row.change(f);
    const normal = await f.runner.run(f.operation, f.alice.context, row.raw ?? {}, row.options);
    expect(normal).toMatchObject({ ok: false, error: { reason: row.reason } });
    if (normal.ok) throw new Error("expected refusal");
    const commit = vi.fn();
    expect(await f.runner.readRelease(f.operation, f.alice.context, row.raw ?? {}, options(commit, row.options)))
      .toEqual({ status: "refused", error: normal.error });
    expect(commit).not.toHaveBeenCalled();
  });
});

describe("staged refusal delivery (D2a)", () => {
  type ProjectRead = ReadOperation<{ projectId: string }, Value, Value>;
  function projectRead() {
    const f = fixture();
    const read: ProjectRead = {
      id: "fixture.project_read", kind: "read", requirement: { require: onProject("project:read", "project") },
      parse: raw => {
        const projectId = (raw as { projectId?: unknown } | null)?.projectId;
        if (typeof projectId !== "string") throw new OperationError("invalid_request", "invalid_project_id");
        return { projectId };
      },
      resources: input => ({ project: { kind: "project", id: input.projectId } }),
      read: () => ({ value: 1, nested: { a: 2, b: 3 } }), project: value => value, publicKeys: ["value", "nested"],
    };
    const bob = f.world.human("bob");
    return { ...f, read, bob };
  }
  const delivery = (world: ReturnType<typeof setup>["world"], during: () => void = () => undefined) => {
    const log = { staged: [] as unknown[], committed: [] as unknown[], admittedStage: [] as boolean[], admittedCommit: [] as boolean[] };
    return { log, refusal: {
      async stage(error: unknown) { log.admittedStage.push(world.admission.admitted); log.staged.push(error); during(); },
      commit(error: unknown) { log.admittedCommit.push(world.admission.admitted); log.committed.push(error); },
    } };
  };

  it("stages a refusal outside admission and commits it inside a fresh phase that reproduces it", async () => {
    const f = projectRead(), { log, refusal } = delivery(f.world), commit = vi.fn();
    expect(await f.runner.readRelease(f.read, f.bob.context, { projectId: "project-a" }, options(commit, { refusal }))).toEqual({ status: "committed" });
    expect(log).toEqual({ staged: [publicError("not_found", 404, "resource_not_found")], committed: [publicError("not_found", 404, "resource_not_found")],
      admittedStage: [false], admittedCommit: [true] });
    expect(commit).not.toHaveBeenCalled();
  });

  it.each([
    ["rejected promise", () => Promise.reject(new Error("private"))],
    ["rejecting thenable", (): unknown => ({ then(_resolve: unknown, reject: (err: Error) => void): void { reject(new Error("private")); } })],
    ["throwing then getter", (): unknown => ({ get then(): never { throw new Error("private"); } })],
  ] as const)("rejects a refusal commit returning a %s without retrying", async (_name, result) => {
    const f = projectRead();
    const { log, refusal } = delivery(f.world);
    const commit = vi.fn(() => result());
    const success = vi.fn();
    const released = await f.runner.readRelease(f.read, f.bob.context, { projectId: "project-a" },
      options(success, { refusal: { stage: refusal.stage, commit } }));
    expect(released).toEqual({ status: "commit_failed", error: publicError("internal", 500, "release_commit_failed") });
    expect(log.staged).toEqual([publicError("not_found", 404, "resource_not_found")]);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(success).not.toHaveBeenCalled();
  });

  it("commits the same refusal when only unrelated authority changed while staging", async () => {
    const f = projectRead();
    const { log, refusal } = delivery(f.world, () => { f.world.grants.grant({ accountId: f.bob.id, role: "reader", scope: { kind: "project", projectId: P("project-b") } }); });
    expect(await f.runner.readRelease(f.read, f.bob.context, { projectId: "project-a" }, options(vi.fn(), { refusal }))).toEqual({ status: "committed" });
    expect(log.committed).toEqual([publicError("not_found", 404, "resource_not_found")]);
  });

  it("commits nothing when the fresh phase answers differently: a success is a payload change, another refusal is returned", async () => {
    const granted = projectRead();
    const allowed = delivery(granted.world, () => { granted.world.grants.grant({ accountId: granted.bob.id, role: "reader", scope: { kind: "project", projectId: projectA } }); });
    expect(await granted.runner.readRelease(granted.read, granted.bob.context, { projectId: "project-a" }, options(vi.fn(), { refusal: allowed.refusal })))
      .toEqual({ status: "refused", error: publicError("conflict", 409, "release_payload_changed") });
    expect(allowed.log.committed).toEqual([]);

    const visible = projectRead();
    const other = delivery(visible.world, () => { visible.world.grants.grant({ accountId: visible.bob.id, role: "secrets", scope: { kind: "project", projectId: projectA } }); });
    expect(await visible.runner.readRelease(visible.read, visible.bob.context, { projectId: "project-a" }, options(vi.fn(), { refusal: other.refusal })))
      .toEqual({ status: "refused", error: publicError("forbidden", 403, "permission_denied") });
    expect(other.log.committed).toEqual([]);
  });

  it("stages an input refusal after the authority checks, and never stages a release-policy refusal", async () => {
    const f = projectRead(), input = delivery(f.world);
    expect(await f.runner.readRelease(f.read, f.bob.context, {}, options(vi.fn(), { refusal: input.refusal }))).toEqual({ status: "committed" });
    expect(input.log.committed).toEqual([publicError("invalid_request", 400, "invalid_project_id")]);
    for (const extra of [{ eligible: () => false }, { connected: () => false }, { deadline: f.world.clock.now - 1 }]) {
      const policy = delivery(f.world);
      const result = await f.runner.readRelease(f.read, f.bob.context, { projectId: "project-a" }, options(vi.fn(), { ...extra, refusal: policy.refusal }));
      expect(result.status, JSON.stringify(Object.keys(extra))).toBe("refused");
      expect(policy.log.staged).toEqual([]);
    }
  });

  it("refuses a malformed delivery or one combined with expectedCanonical before any phase", async () => {
    const f = projectRead(), { refusal } = delivery(f.world);
    for (const extra of [{ refusal: { stage: async () => undefined } }, { refusal, expectedCanonical: "{}" }]) {
      expect(await f.runner.readRelease(f.read, f.alice.context, { projectId: "project-a" }, options(vi.fn(), extra as never)))
        .toEqual({ status: "refused", error: publicError("invalid_request", 400, "invalid_input") });
    }
  });

  it("reports a failing stage as its own refusal and commits nothing", async () => {
    const f = projectRead(), committed = vi.fn();
    const refusal = { stage: async () => { throw new OperationError("payload_too_large", "response_too_large"); }, commit: committed };
    expect(await f.runner.readRelease(f.read, f.bob.context, { projectId: "project-a" }, options(vi.fn(), { refusal })))
      .toMatchObject({ status: "refused", error: { reason: "response_too_large" } });
    expect(committed).not.toHaveBeenCalled();
  });
});

describe("direct refusal delivery (D3-1e)", () => {
  type ProjectRead = ReadOperation<{ projectId: string }, Value, Value>;
  const project = { projectId: "project-a" };
  const notFound = publicError("not_found", 404, "resource_not_found");
  function projectFixture() {
    const f = fixture();
    const reads = { count: 0 };
    const read: ProjectRead = {
      id: "fixture.project_read_direct", kind: "read", requirement: { require: onProject("project:read", "project") },
      parse: raw => {
        const projectId = (raw as { projectId?: unknown } | null)?.projectId;
        if (typeof projectId !== "string") throw new OperationError("invalid_request", "invalid_project_id");
        return { projectId };
      },
      resources: input => ({ project: { kind: "project", id: input.projectId } }),
      read: () => { reads.count++; return { value: 1, nested: { a: 2, b: 3 } }; }, project: value => value, publicKeys: ["value", "nested"],
    };
    return { ...f, read, reads, bob: f.world.human("bob") };
  }
  type Kind = "stage" | "staged" | "refuse" | "commit";
  /** Every callback of one call, in order, with whether it ran inside admission. */
  function writes(world: Fixture["world"]) {
    const log: { kind: Kind; value: unknown; admitted: boolean }[] = [];
    const record = (kind: Kind) => (value: unknown) => { log.push({ kind, value, admitted: world.admission.admitted }); };
    const kinds = () => log.map(entry => entry.kind);
    // Typed for the released value, so each call's options infer `Value`.
    const commit: (value: Value) => void = record("commit");
    return {
      log, kinds, commit, refuse: record("refuse"),
      refusal: (during: () => void = () => undefined) => ({ async stage(error: unknown) { record("stage")(error); during(); }, commit: record("staged") }),
    };
  }

  it("writes a refusal of the admitted read in that phase, once, without a second read or admission", async () => {
    const hidden = projectFixture(), w = writes(hidden.world);
    expect(await hidden.runner.readRelease(hidden.read, hidden.bob.context, project, options(w.commit, { refuse: w.refuse }))).toEqual({ status: "committed" });
    expect(w.log).toEqual([{ kind: "refuse", value: notFound, admitted: true }]);
    expect(hidden.world.admission.events).toHaveLength(1);

    const failing = projectFixture(), other = writes(failing.world);
    failing.read.read = () => { failing.reads.count++; throw new OperationError("gone", "fixture_gone"); };
    const normal = await failing.runner.run(failing.read, failing.alice.context, project);
    if (normal.ok) throw new Error("expected refusal");
    failing.reads.count = 0;
    const before = failing.world.admission.events.length;
    expect(await failing.runner.readRelease(failing.read, failing.alice.context, project, options(other.commit, { refuse: other.refuse })))
      .toEqual({ status: "committed" });
    expect(other.log).toEqual([{ kind: "refuse", value: normal.error, admitted: true }]);
    expect(failing.reads.count).toBe(1);
    expect(failing.world.admission.events.length - before).toBe(1);
  });

  // A refused admission, an aborted request and a broken clock (no fresh policy answer) are only returned.
  const returnedOnly = new Set(["admission busy", "admission unavailable", "aborted admission"]);
  it.each(refusals)("direct parity: $name", async row => {
    const f = fixture();
    row.change(f);
    const normal = await f.runner.run(f.operation, f.alice.context, row.raw ?? {}, row.options);
    if (normal.ok) throw new Error("expected refusal");
    const w = writes(f.world);
    const result = await f.runner.readRelease(f.operation, f.alice.context, row.raw ?? {}, options(w.commit, { ...row.options, refuse: w.refuse }));
    if (returnedOnly.has(row.name)) {
      expect(result).toEqual({ status: "refused", error: normal.error });
      expect(w.log).toEqual([]);
    } else if (row.name === "clock throws") {
      expect(result).toEqual({ status: "refused", error: publicError("unavailable", 503, "release_timed_out", "retry") });
      expect(w.log).toEqual([]);
    } else {
      expect(result).toEqual({ status: "committed" });
      expect(w.log).toEqual([{ kind: "refuse", value: normal.error, admitted: true }]);
    }
  });

  it("writes an input refusal only after fresh authority, listener and policy checks, and their own refusal instead", async () => {
    const f = projectFixture(), w = writes(f.world);
    expect(await f.runner.readRelease(f.read, f.bob.context, {}, options(w.commit, { refuse: w.refuse }))).toEqual({ status: "committed" });
    expect(w.log).toEqual([{ kind: "refuse", value: publicError("invalid_request", 400, "invalid_project_id"), admitted: true }]);

    const revoked = projectFixture(), fresh = writes(revoked.world);
    const gated = gatedAdmission(revoked.world);
    const releasing = new OperationRunner({ ...revoked.world.runtime(), admission: gated.admission });
    const pending = releasing.readRelease(revoked.read, revoked.bob.context, {}, options(fresh.commit, { refuse: fresh.refuse }));
    revoked.world.verifier.revoke("provider_session", revoked.bob.credentialId);
    gated.open();
    expect(await pending).toEqual({ status: "committed" });
    expect(fresh.log).toEqual([{ kind: "refuse", value: publicError("unauthenticated", 401, "credential_no_longer_valid", "reauthenticate"), admitted: true }]);
    expect(revoked.reads.count).toBe(0);

    for (const extra of [{ eligible: () => false }, { connected: () => false }, { deadline: f.world.clock.now }]) {
      const policy = writes(f.world);
      const result = await f.runner.readRelease(f.read, f.bob.context, {}, options(policy.commit, { ...extra, refuse: policy.refuse }));
      expect(result.status).toBe("refused");
      expect(policy.log).toEqual([]);
    }
  });

  it.each([
    ["release_not_eligible", "none"], ["release_timed_out", "retry"], ["request_cancelled", "retry"],
  ] as const)("tells the operation's own %s from the release policy's by origin, never by reason", async (reason, retry) => {
    const own = () => new OperationError("unavailable", reason, retry === "retry" ? { retry } : {});
    const policy = (f: ReturnType<typeof projectFixture>): Partial<ReadReleaseOptions<Value>> => reason === "release_not_eligible"
      ? { eligible: () => false } : reason === "release_timed_out" ? { deadline: f.world.clock.now } : { connected: () => false };

    // The release policy's own refusal: returned, never staged or written, by either delivery.
    const refusedByPolicy = projectFixture(), quiet = writes(refusedByPolicy.world);
    const returned = await refusedByPolicy.runner.readRelease(refusedByPolicy.read, refusedByPolicy.alice.context, project,
      options(quiet.commit, { ...policy(refusedByPolicy), refuse: quiet.refuse, refusal: quiet.refusal() }));
    expect(returned).toEqual({ status: "refused", error: publicError("unavailable", 503, reason, retry) });
    expect(quiet.log).toEqual([]);

    // The same public error thrown by the read: written directly, and staged then committed when buffered.
    const direct = projectFixture(), written = writes(direct.world);
    direct.read.read = () => { throw own(); };
    expect(await direct.runner.readRelease(direct.read, direct.alice.context, project, options(written.commit, { refuse: written.refuse })))
      .toEqual({ status: "committed" });
    expect(written.log).toEqual([{ kind: "refuse", value: returned.status === "refused" ? returned.error : null, admitted: true }]);

    const buffered = projectFixture(), staged = writes(buffered.world);
    buffered.read.read = () => { throw own(); };
    expect(await buffered.runner.readRelease(buffered.read, buffered.alice.context, project,
      options(staged.commit, { refuse: staged.refuse, refusal: staged.refusal() }))).toEqual({ status: "committed" });
    expect(staged.kinds()).toEqual(["stage", "staged"]);
  });

  it("commits nothing when the fresh phase answers with the policy's identical refusal", async () => {
    const f = projectFixture(), w = writes(f.world);
    let eligible = true;
    f.read.read = () => { throw new OperationError("unavailable", "release_not_eligible"); };
    expect(await f.runner.readRelease(f.read, f.alice.context, project, options(w.commit, {
      eligible: () => eligible, refuse: w.refuse, refusal: w.refusal(() => { eligible = false; }),
    }))).toEqual({ status: "refused", error: publicError("unavailable", 503, "release_not_eligible") });
    expect(w.kinds()).toEqual(["stage"]);
  });

  describe("staged refusal with a direct write for every other fresh answer", () => {
    const run = async (f: ReturnType<typeof projectFixture>, who: "alice" | "bob", during: () => void) => {
      const w = writes(f.world);
      const result = await f.runner.readRelease(f.read, f[who].context, project, options(w.commit, { refuse: w.refuse, refusal: w.refusal(during) }));
      return { result, w };
    };

    it("commits the staged refusal when the fresh one is identical", async () => {
      const f = projectFixture();
      const { result, w } = await run(f, "bob", () => { f.world.grants.grant({ accountId: f.bob.id, role: "reader", scope: { kind: "project", projectId: projectB } }); });
      expect(result).toEqual({ status: "committed" });
      expect(w.log).toEqual([{ kind: "stage", value: notFound, admitted: false }, { kind: "staged", value: notFound, admitted: true }]);
    });

    it("writes a changed denial, never the staged one", async () => {
      const f = projectFixture();
      const { result, w } = await run(f, "bob", () => { f.world.grants.grant({ accountId: f.bob.id, role: "secrets", scope: { kind: "project", projectId: projectA } }); });
      expect(result).toEqual({ status: "committed" });
      expect(w.log).toEqual([{ kind: "stage", value: notFound, admitted: false }, { kind: "refuse", value: publicError("forbidden", 403, "permission_denied"), admitted: true }]);
    });

    it("writes the fresh denial of a stale role", async () => {
      const f = projectFixture();
      f.read.requirement = { require: onProject("config:write", "project") };
      const { result, w } = await run(f, "alice", () => { f.world.grants.revokeAll(f.alice.id); });
      expect(result).toEqual({ status: "committed" });
      expect(w.log).toEqual([{ kind: "stage", value: publicError("forbidden", 403, "permission_denied"), admitted: false }, { kind: "refuse", value: notFound, admitted: true }]);
    });

    it("writes release_payload_changed when the read would now succeed, and never reads past the fresh phase", async () => {
      const f = projectFixture();
      const { result, w } = await run(f, "bob", () => { f.world.grants.grant({ accountId: f.bob.id, role: "reader", scope: { kind: "project", projectId: projectA } }); });
      expect(result).toEqual({ status: "committed" });
      expect(w.kinds()).toEqual(["stage", "refuse"]);
      expect(w.log[1]).toEqual({ kind: "refuse", value: publicError("conflict", 409, "release_payload_changed"), admitted: true });
      expect(f.reads.count).toBe(1);
    });

    it.each(["eligibility", "connection", "deadline", "abort"] as const)(
      "writes no changed denial raised before the policy once %s is lost", async change => {
        const f = projectFixture(), w = writes(f.world), controller = new AbortController();
        f.read.requirement = { require: onProject("config:write", "project") };
        let eligible = true, connected = true;
        const deadline = f.world.clock.now + 10;
        const result = await f.runner.readRelease(f.read, f.alice.context, project, options(w.commit, {
          eligible: () => eligible, connected: () => connected, deadline, signal: controller.signal, refuse: w.refuse,
          refusal: w.refusal(() => {
            // A revoked credential refuses in `live`, before the release policy is reached.
            f.world.verifier.revoke("provider_session", f.alice.credentialId);
            if (change === "eligibility") eligible = false;
            if (change === "connection") connected = false;
            if (change === "deadline") f.world.clock.now = deadline;
            if (change === "abort") controller.abort();
          }),
        }));
        expect(result).toEqual({ status: "refused", error: change === "eligibility" ? publicError("unavailable", 503, "release_not_eligible")
          : change === "deadline" ? publicError("unavailable", 503, "release_timed_out", "retry") : publicError("unavailable", 503, "request_cancelled", "retry") });
        expect(w.kinds()).toEqual(["stage"]);
      });

    it.each(["throw", "promise", "thenable"] as const)("a %s from refuse is commit_failed, with no second write", async kind => {
      const f = projectFixture(), w = writes(f.world);
      const refuse = vi.fn((error: unknown) => {
        w.refuse(error);
        if (kind === "throw") throw new Error("partial write");
        if (kind === "promise") return Promise.reject(new Error("late"));
        return { then(_resolve: unknown, reject: (error: unknown) => void) { reject(new Error("late")); } };
      });
      f.read.requirement = { require: onProject("config:write", "project") };
      const result = await f.runner.readRelease(f.read, f.alice.context, project, options(w.commit, {
        refuse: refuse as never, refusal: w.refusal(() => { f.world.grants.revokeAll(f.alice.id); }),
      }));
      expect(result).toEqual({ status: "commit_failed", error: publicError("internal", 500, "release_commit_failed") });
      expect(refuse).toHaveBeenCalledTimes(1);
      expect(w.kinds()).toEqual(["stage", "refuse"]);
    });

    it("returns a failed stage and a cancellation while staging, writing nothing", async () => {
      const f = projectFixture(), w = writes(f.world);
      const failing = { stage: async () => { throw new OperationError("payload_too_large", "response_too_large"); }, commit: w.refusal().commit };
      expect(await f.runner.readRelease(f.read, f.bob.context, project, options(w.commit, { refuse: w.refuse, refusal: failing })))
        .toMatchObject({ status: "refused", error: { reason: "response_too_large" } });
      expect(w.log).toEqual([]);
      const controller = new AbortController(), cancelledRun = writes(f.world);
      expect(await f.runner.readRelease(f.read, f.bob.context, project, options(cancelledRun.commit, {
        signal: controller.signal, refuse: cancelledRun.refuse, refusal: cancelledRun.refusal(() => controller.abort()),
      }))).toEqual({ status: "refused", error: publicError("unavailable", 503, "request_cancelled", "retry") });
      expect(cancelledRun.kinds()).toEqual(["stage"]);
    });

    it("never stages a refused admission and returns a refused re-admission", async () => {
      const f = projectFixture(), w = writes(f.world);
      f.world.admission.onAdmit = () => { throw admissionRefusal("busy"); };
      expect(await f.runner.readRelease(f.read, f.bob.context, project, options(w.commit, { refuse: w.refuse, refusal: w.refusal() })))
        .toMatchObject({ status: "refused", error: { reason: "admission_refused" } });
      expect(w.log).toEqual([]);

      const nested = projectFixture(), inside = writes(nested.world);
      nested.world.admission.onAdmit = event => { if (event.kind === "readmit") throw admissionRefusal("busy"); };
      const result = await nested.world.admission.run(() => nested.runner.readRelease(nested.read, nested.bob.context, project,
        options(inside.commit, { refuse: inside.refuse, refusal: inside.refusal() })));
      expect(result).toMatchObject({ status: "refused", error: { reason: "admission_refused" } });
      expect(inside.kinds()).toEqual(["stage"]);
    });
  });

  it("writes a fresh denial of a validated buffered payload, or its change, instead of returning it", async () => {
    const f = projectFixture();
    const earlier = await f.runner.run(f.read, f.alice.context, project);
    if (!earlier.ok) throw new Error("fixture read failed");
    const expectedCanonical = canonicalJson(earlier.value);

    const gated = gatedAdmission(f.world), denied = writes(f.world);
    const releasing = new OperationRunner({ ...f.world.runtime(), admission: gated.admission });
    const pending = releasing.readRelease(f.read, f.alice.context, project, options(denied.commit, { expectedCanonical, refuse: denied.refuse }));
    f.world.grants.revokeAll(f.alice.id);
    gated.open();
    expect(await pending).toEqual({ status: "committed" });
    expect(denied.log).toEqual([{ kind: "refuse", value: notFound, admitted: true }]);

    const changed = projectFixture(), payload = writes(changed.world);
    changed.read.read = () => ({ value: 2, nested: { a: 2, b: 3 } });
    expect(await changed.runner.readRelease(changed.read, changed.alice.context, project, options(payload.commit, { expectedCanonical, refuse: payload.refuse })))
      .toEqual({ status: "committed" });
    expect(payload.log).toEqual([{ kind: "refuse", value: publicError("conflict", 409, "release_payload_changed"), admitted: true }]);
  });

  it.each(["eligibility", "connection", "deadline", "abort"] as const)("writes no direct denial raised before the policy once %s is lost", async change => {
    const f = projectFixture(), w = writes(f.world), controller = new AbortController();
    let eligible = true, connected = true;
    const deadline = f.world.clock.now + 10;
    const gated = gatedAdmission(f.world);
    const releasing = new OperationRunner({ ...f.world.runtime(), admission: gated.admission });
    const pending = releasing.readRelease(f.read, f.alice.context, project, options(w.commit, {
      eligible: () => eligible, connected: () => connected, deadline, signal: controller.signal, refuse: w.refuse,
    }));
    f.world.verifier.revoke("provider_session", f.alice.credentialId);
    if (change === "eligibility") eligible = false;
    if (change === "connection") connected = false;
    if (change === "deadline") f.world.clock.now = deadline;
    gated.open();
    // Aborted once the phase is admitted: the read is refused by its credential, then the guard sees the abort.
    if (change === "abort") f.world.admission.onAdmit = () => controller.abort();
    const result = await pending;
    expect(result.status).toBe("refused");
    expect(result).toMatchObject({ error: { reason: change === "eligibility" ? "release_not_eligible" : change === "deadline" ? "release_timed_out" : "request_cancelled" } });
    expect(w.log).toEqual([]);
    expect(f.reads.count).toBe(0);
  });

  it.each(["throw", "promise", "thenable"] as const)("a direct refuse %s is commit_failed and never retried or followed by another write", async kind => {
    const f = projectFixture(), w = writes(f.world);
    const refuse = vi.fn((error: unknown) => {
      w.refuse(error);
      if (kind === "throw") throw new OperationError("forbidden", "secret_reason");
      if (kind === "promise") return Promise.reject(new Error("late"));
      return { then(_resolve: unknown, reject: (error: unknown) => void) { reject(new Error("late")); } };
    });
    expect(await f.runner.readRelease(f.read, f.bob.context, project, options(w.commit, { refuse: refuse as never })))
      .toEqual({ status: "commit_failed", error: publicError("internal", 500, "release_commit_failed") });
    expect(refuse).toHaveBeenCalledTimes(1);
    expect(w.kinds()).toEqual(["refuse"]);
  });

  it("returns a refused admission of the fresh phase for an input refusal, writing nothing", async () => {
    const f = projectFixture(), w = writes(f.world);
    f.world.admission.onAdmit = () => { throw admissionRefusal("closed"); };
    expect(await f.runner.readRelease(f.read, f.bob.context, {}, options(w.commit, { refuse: w.refuse })))
      .toMatchObject({ status: "refused", error: { reason: "database_unavailable" } });
    expect(w.log).toEqual([]);
  });

  it("calls refuse with the options object as receiver and refuses a malformed refuse before any phase", async () => {
    const f = projectFixture();
    const receivers: unknown[] = [];
    const release = options<Value>(vi.fn(), { refuse(this: unknown) { receivers.push(this); } });
    expect(await f.runner.readRelease(f.read, f.bob.context, project, release)).toEqual({ status: "committed" });
    expect(receivers).toHaveLength(1);
    expect(receivers[0]).toBe(release);
    const before = f.world.admission.events.length;
    for (const refuse of [17, "write", {}]) {
      const commit = vi.fn();
      expect(await f.runner.readRelease(f.read, f.bob.context, project, options(commit, { refuse: refuse as never })))
        .toEqual({ status: "refused", error: publicError("invalid_request", 400, "invalid_input") });
      expect(commit).not.toHaveBeenCalled();
    }
    const refuse = vi.fn();
    expect(await f.runner.readRelease(f.read, f.bob.context, project, options(vi.fn(), { refuse, eligible: undefined } as never)))
      .toEqual({ status: "refused", error: publicError("invalid_request", 400, "invalid_input") });
    expect(refuse).not.toHaveBeenCalled();
    expect(f.world.admission.events.length).toBe(before);
  });

  describe("a caller who already left (review #14)", () => {
    const cancelled = publicError("unavailable", 503, "request_cancelled", "retry");
    type Mode = "direct" | "buffered" | "both";
    const modes: readonly Mode[] = ["direct", "buffered", "both"];
    const hooks = (w: ReturnType<typeof writes>, mode: Mode): Partial<ReadReleaseOptions<Value>> =>
      mode === "direct" ? { refuse: w.refuse } : mode === "buffered" ? { refusal: w.refusal() } : { refuse: w.refuse, refusal: w.refusal() };
    /** Refusals found before any admitted phase, and a request that would succeed. */
    const inputs: [string, unknown, RunOptions, string][] = [
      ["an invalid project ID", {}, {}, "invalid_project_id"],
      ["an idempotency key", project, { idempotencyKey: "k" }, "idempotency_not_supported"],
      ["a valid request", project, {}, "request_cancelled"],
    ];

    for (const mode of modes) {
      it.each(inputs)(`${mode}: an already aborted request with %s is request_cancelled, with no phase, read, stage or write`, async (_name, raw, extra) => {
        const f = projectFixture(), w = writes(f.world);
        const before = f.world.admission.events.length;
        expect(await f.runner.readRelease(f.read, f.alice.context, raw, options(w.commit, { ...extra, ...hooks(w, mode), signal: AbortSignal.abort() })))
          .toEqual({ status: "refused", error: cancelled });
        expect(w.log).toEqual([]);
        expect(f.reads.count).toBe(0);
        expect(f.world.admission.events.length).toBe(before);
      });
    }

    it.each(inputs)("without either delivery, an already aborted request with %s returns what run returns, writing nothing", async (_name, raw, extra, reason) => {
      const f = projectFixture(), commit = vi.fn(), signal = AbortSignal.abort();
      const normal = await f.runner.run(f.read, f.alice.context, raw, { ...extra, signal });
      expect(normal).toMatchObject({ ok: false, error: { reason } });
      if (normal.ok) throw new Error("expected refusal");
      expect(await f.runner.readRelease(f.read, f.alice.context, raw, options(commit, { ...extra, signal })))
        .toEqual({ status: "refused", error: normal.error });
      expect(commit).not.toHaveBeenCalled();
      expect(f.reads.count).toBe(0);
    });

    it("still refuses malformed delivery options of an already aborted request as invalid_input", async () => {
      const f = projectFixture(), signal = AbortSignal.abort(), staged = vi.fn();
      const refusal = { stage: async () => undefined, commit: staged };
      const before = f.world.admission.events.length;
      for (const extra of [{ refuse: 17 }, { refusal: { stage: async () => undefined } }, { refusal, expectedCanonical: "{}" }, { deadline: NaN }]) {
        const commit = vi.fn(), refuse = vi.fn();
        expect(await f.runner.readRelease(f.read, f.alice.context, {}, options(commit, { refuse, ...extra, signal } as never)), JSON.stringify(Object.keys(extra)))
          .toEqual({ status: "refused", error: publicError("invalid_request", 400, "invalid_input") });
        expect(commit).not.toHaveBeenCalled();
        expect(refuse).not.toHaveBeenCalled();
      }
      expect(staged).not.toHaveBeenCalled();
      expect(f.reads.count).toBe(0);
      expect(f.world.admission.events.length).toBe(before);
    });

    it.each(modes)("%s: keeps the release policy's own refusal when the policy answers an aborted request first", async mode => {
      for (const reason of ["release_not_eligible", "release_timed_out"] as const) {
        const f = projectFixture(), w = writes(f.world);
        const policy = reason === "release_not_eligible" ? { eligible: () => false } : { deadline: f.world.clock.now };
        // Inside a caller's admission the phase still runs, and its release policy answers before the abort.
        const result = await f.world.admission.run(() => f.runner.readRelease(f.read, f.alice.context, project,
          options(w.commit, { ...policy, ...hooks(w, mode), signal: AbortSignal.abort() })));
        expect(result, reason).toEqual({ status: "refused", error: reason === "release_timed_out"
          ? publicError("unavailable", 503, reason, "retry") : publicError("unavailable", 503, reason) });
        expect(w.log).toEqual([]);
        expect(f.reads.count).toBe(0);
      }
    });

    it.each(modes)("%s: the read's refusal for a caller who left during the read is request_cancelled, never staged or written", async mode => {
      for (const leave of [false, true]) {
        const f = projectFixture(), w = writes(f.world), controller = new AbortController();
        f.read.read = () => { f.reads.count++; if (leave) controller.abort(); throw new OperationError("gone", "fixture_gone"); };
        const before = f.world.admission.events.length;
        const result = await f.runner.readRelease(f.read, f.alice.context, project, options(w.commit, { ...hooks(w, mode), signal: controller.signal }));
        if (!leave) {
          // Control: the same refusal is delivered while the caller is still there.
          expect(result).toEqual({ status: "committed" });
          expect(w.kinds()).toEqual(mode === "direct" ? ["refuse"] : ["stage", "staged"]);
          continue;
        }
        expect(result).toEqual({ status: "refused", error: cancelled });
        expect(w.log).toEqual([]);
        expect(f.reads.count).toBe(1);
        expect(f.world.admission.events.length - before).toBe(1);
      }
    });
  });

  describe("a listener closed at revalidation: authority first", () => {
    const closed = publicError("unauthenticated", 401, "listener_closed", "reauthenticate");
    const ineligible = publicError("unavailable", 503, "release_not_eligible");
    /** Maintenance or shutdown: the listener boundary closes, and with `lose` the release policy's eligibility goes with it. */
    const maintenance = (f: ReturnType<typeof projectFixture>, flags: { eligible: boolean }, lose: boolean) => {
      f.world.listenerOpen.value = false;
      if (lose) flags.eligible = false;
    };

    it.each([true, false])("direct: the read's closed listener is returned when eligibility went with it, written otherwise (lost: %s)", async lose => {
      for (const raw of [project, {}]) {
        // A parsed read refuses in its own phase; an input refusal (`{}`) gets one fresh phase whose revalidation answers first.
        const f = projectFixture(), w = writes(f.world), flags = { eligible: true };
        maintenance(f, flags, lose);
        const result = await f.runner.readRelease(f.read, f.alice.context, raw, options(w.commit, { eligible: () => flags.eligible, refuse: w.refuse }));
        if (lose) {
          expect(result, JSON.stringify(raw)).toEqual({ status: "refused", error: closed });
          expect(w.log).toEqual([]);
        } else {
          expect(result, JSON.stringify(raw)).toEqual({ status: "committed" });
          expect(w.log).toEqual([{ kind: "refuse", value: closed, admitted: true }]);
        }
        expect(f.reads.count).toBe(0);
      }
    });

    it.each([true, false])("a validated buffered payload: the closed listener is returned when eligibility went with it, written otherwise (lost: %s)", async lose => {
      const f = projectFixture();
      const earlier = await f.runner.run(f.read, f.alice.context, project);
      if (!earlier.ok) throw new Error("fixture read failed");
      const w = writes(f.world), flags = { eligible: true };
      maintenance(f, flags, lose);
      const result = await f.runner.readRelease(f.read, f.alice.context, project,
        options(w.commit, { eligible: () => flags.eligible, expectedCanonical: canonicalJson(earlier.value), refuse: w.refuse }));
      expect(result).toEqual(lose ? { status: "refused", error: closed } : { status: "committed" });
      expect(w.log).toEqual(lose ? [] : [{ kind: "refuse", value: closed, admitted: true }]);
      expect(f.reads.count).toBe(1);
    });

    it.each([
      ["both", true], ["both", false], ["buffered", true], ["buffered", false],
    ] as const)("%s: a staged denial that the fresh phase answers with the closed listener commits nothing staged (lost: %s)", async (mode, lose) => {
      const f = projectFixture(), w = writes(f.world), flags = { eligible: true };
      const result = await f.runner.readRelease(f.read, f.bob.context, project, options(w.commit, {
        eligible: () => flags.eligible, ...(mode === "both" ? { refuse: w.refuse } : {}), refusal: w.refusal(() => maintenance(f, flags, lose)),
      }));
      if (mode === "both" && !lose) {
        expect(result).toEqual({ status: "committed" });
        expect(w.log).toEqual([{ kind: "stage", value: notFound, admitted: false }, { kind: "refuse", value: closed, admitted: true }]);
      } else {
        expect(result).toEqual({ status: "refused", error: closed });
        expect(w.kinds()).toEqual(["stage"]);
      }
      expect(f.reads.count).toBe(0);
    });

    it.each([true, false])("buffered: a staged closed listener reproduced while eligibility went with it is returned, never committed (lost: %s)", async lose => {
      const f = projectFixture(), w = writes(f.world), flags = { eligible: true };
      f.world.listenerOpen.value = false;
      const result = await f.runner.readRelease(f.read, f.alice.context, project, options(w.commit, {
        eligible: () => flags.eligible, refuse: w.refuse, refusal: w.refusal(() => { if (lose) flags.eligible = false; }),
      }));
      if (lose) {
        expect(result).toEqual({ status: "refused", error: closed });
        expect(w.log).toEqual([{ kind: "stage", value: closed, admitted: false }]);
      } else {
        expect(result).toEqual({ status: "committed" });
        expect(w.log).toEqual([{ kind: "stage", value: closed, admitted: false }, { kind: "staged", value: closed, admitted: true }]);
      }
    });

    it.each([
      ["direct", true], ["direct", false], ["buffered", true], ["buffered", false],
    ] as const)("%s: the read's own identical listener_closed is the operation's, so lost eligibility answers with the policy (lost: %s)", async (mode, lose) => {
      const f = projectFixture(), w = writes(f.world), flags = { eligible: true };
      // Eligibility goes inside the read that the delivery's last policy check follows: the first read when direct,
      // the reproducing read when buffered. The listener stays open: only the operation says `listener_closed`.
      f.read.read = () => {
        f.reads.count++;
        if (lose && f.reads.count === (mode === "direct" ? 1 : 2)) flags.eligible = false;
        throw new OperationError("unauthenticated", "listener_closed");
      };
      const result = await f.runner.readRelease(f.read, f.alice.context, project, options(w.commit, {
        eligible: () => flags.eligible, refuse: w.refuse, ...(mode === "buffered" ? { refusal: w.refusal() } : {}),
      }));
      if (lose) {
        expect(result).toEqual({ status: "refused", error: ineligible });
        expect(w.kinds()).toEqual(mode === "direct" ? [] : ["stage"]);
      } else {
        expect(result).toEqual({ status: "committed" });
        expect(w.log).toEqual(mode === "direct" ? [{ kind: "refuse", value: closed, admitted: true }]
          : [{ kind: "stage", value: closed, admitted: false }, { kind: "staged", value: closed, admitted: true }]);
      }
      expect(f.reads.count).toBe(mode === "direct" ? 1 : 2);
    });

    it.each(["connection", "deadline"] as const)("keeps the policy's answer when the closed listener came with a lost %s, not eligibility", async change => {
      const f = projectFixture(), w = writes(f.world);
      f.world.listenerOpen.value = false;
      const result = await f.runner.readRelease(f.read, f.alice.context, project, options(w.commit, {
        ...(change === "connection" ? { connected: () => false } : { deadline: f.world.clock.now }), refuse: w.refuse,
      }));
      expect(result).toEqual({ status: "refused", error: change === "connection"
        ? publicError("unavailable", 503, "request_cancelled", "retry") : publicError("unavailable", 503, "release_timed_out", "retry") });
      expect(w.log).toEqual([]);
    });
  });
});
