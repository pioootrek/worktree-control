import { describe, expect, it } from "vitest";
import { OperationError } from "./errors";
import type { AdmittedCommitScope, MutationOperation, PhaseScope } from "./operation";
import { allOf, onProject, sameProject } from "./requirements";
import { admittedWrite, answer, projectA, recordingDelivery, setup } from "./runner-fixture";

/**
 * D3-2c: `AdmittedCommitScope.recheckAttachment` of `knowledge.create_attachment`.
 * The handler doubles below run the shape of the upload: a check before the
 * commit point (after the object file), `commit()` outside any transaction,
 * then a check at the entry of the metadata transaction, whose throw rolls it
 * back. World changes are made synchronously inside the handler, so each
 * check meets a known state.
 */

const UPLOAD = "knowledge.create_attachment";
const RECORD = { kind: "knowledge_record" as const, id: "record-1" };
type Input = { n: number };
type Result = { value: { n: number } };
type Upload = MutationOperation<Input, Result, Result>;
type Step = (scope: AdmittedCommitScope, log: string[]) => void;

/** An admitted upload double with a declared commit point; `run` is the handler body. */
function upload(run: Step, id = UPLOAD) {
  const log: string[] = [];
  const operation: Upload = {
    id, kind: "mutation",
    requirement: { require: allOf(onProject("attachments:write", "project"), sameProject("project", "record")) },
    parse: raw => ({ n: Number((raw as { n?: unknown }).n) }),
    resources: () => ({ project: { kind: "project", id: projectA }, record: { ...RECORD } }),
    effect: { mode: "admitted", commitPoint: "declared", run: (value: Input, scope: AdmittedCommitScope) => { run(scope, log); return { value: { n: value.n } }; } },
    retain: true, publicKeys: ["value"], project: result => ({ value: result.value }),
  };
  return { operation, log };
}

/** The metadata transaction double: the entry check, the body, then the write; any throw rolls it back. */
function transaction(scope: AdmittedCommitScope, log: string[], body: () => void = () => undefined): void {
  log.push("begin");
  try {
    scope.recheckAttachment!();
    body();
    log.push("row");
  } catch (error) {
    log.push("rollback");
    throw error;
  }
}

/** The upload's order: object, check, commit, transaction with its own check. */
const ordered = (before: () => void = () => undefined, inside: () => void = () => undefined): Step => (scope, log) => {
  log.push("object");
  before();
  scope.recheckAttachment!();
  scope.commit();
  transaction(scope, log, inside);
};

/** Gives the caller back the operator grant on project A that `setup` made. */
function regrant(world: ReturnType<typeof setup>["world"], accountId: ReturnType<typeof setup>["alice"]["id"]): void {
  world.grants.grant({ accountId, role: "operator", scope: { kind: "project", projectId: projectA } });
}

function fixture() {
  const state = setup();
  state.world.resolver.put(RECORD, projectA);
  return state;
}

const keyed = (idempotencyKey = "k-1", signal?: AbortSignal) => ({ idempotencyKey, ...(signal ? { signal } : {}) });

describe("recheckAttachment: where it exists", () => {
  it("is given only to the upload's declared admitted effect", async () => {
    const { world, alice, runner } = fixture();
    const seen: Record<string, boolean> = {};
    const probe = (name: string): Step => (scope, log) => {
      seen[name] = typeof (scope as { recheckAttachment?: unknown }).recheckAttachment === "function";
      if (seen[name]) ordered()(scope, log); else scope.commit();
    };
    expect(await runner.run(upload(probe("upload")).operation, alice.context, { n: 1 })).toMatchObject({ ok: true });
    expect(await runner.run(upload(probe("look-alike"), "knowledge.create_memory").operation, alice.context, { n: 1 })).toMatchObject({ ok: true });
    const { operation } = admittedWrite(world, { before: () => undefined });
    const fixtureWrite: typeof operation = { ...operation, effect: { mode: "admitted", commitPoint: "declared", run: (value, scope: AdmittedCommitScope) => {
      seen.write = "recheckAttachment" in scope;
      scope.commit();
      return { n: value.n, projectId: scope.resources.registration.projectId };
    } } };
    expect(await runner.run(fixtureWrite, alice.context, { n: 1 })).toMatchObject({ ok: true });
    expect(seen).toEqual({ upload: true, "look-alike": false, write: false });
  });

  it.each([
    ["idle declared", { mode: "idle", commitPoint: "declared", run: async () => ({ value: { n: 1 } }) }],
    ["idle at entry", { mode: "idle", run: async () => ({ value: { n: 1 } }) }],
    ["admitted at entry", { mode: "admitted", run: () => ({ value: { n: 1 } }) }],
  ])("refuses an upload whose effect is %s before any reservation", async (_name, effect) => {
    const { alice, runner, idempotency } = fixture();
    const { operation } = upload(() => undefined);
    const broken = { ...operation, effect } as unknown as Upload;
    expect(await runner.run(broken, alice.context, { n: 1 }, keyed())).toEqual({ ok: false, error: answer("internal", 500, "invalid_operation", "none", "not_started") });
    expect(idempotency.calls).toEqual([]);
  });
});

describe("recheckAttachment: a success", () => {
  it("decides afresh before and after the commit point, inside the same admitted phase, and writes no record", async () => {
    const { world, alice, runner, idempotency } = fixture();
    const trace: { states: string[]; calls: number; resolves: number }[] = [];
    const checked = (scope: AdmittedCommitScope) => {
      const calls = idempotency.calls.length, resolves = world.resolver.resolveCalls;
      scope.recheckAttachment!();
      trace.push({ states: idempotency.states(), calls: idempotency.calls.length - calls, resolves: world.resolver.resolveCalls - resolves });
    };
    const { operation, log } = upload((scope, steps) => {
      steps.push("object");
      checked(scope);
      scope.commit();
      steps.push("begin");
      checked(scope);
      steps.push("row");
    });
    world.admission.events = [];
    expect(await runner.run(operation, alice.context, { n: 1 }, keyed())).toEqual({ ok: true, value: { value: { n: 1 } }, replayed: false });
    // Each check resolves both slots again and touches no record: reserved before the point, started after it.
    expect(trace).toEqual([{ states: ["reserved"], calls: 0, resolves: 2 }, { states: ["started"], calls: 0, resolves: 2 }]);
    expect(log).toEqual(["object", "begin", "row"]);
    // No extra admission for either check: admission, effect, completion, release.
    expect(world.admission.events.map(event => event.kind)).toEqual(["run", "run", "run", "run"]);
    expect(idempotency.states()).toEqual(["completed"]);
    // The upload's replay is unchanged: the retained result, the handler not run again.
    expect(await runner.run(operation, alice.context, { n: 1 }, keyed())).toEqual({ ok: true, value: { value: { n: 1 } }, replayed: true });
    expect(log).toEqual(["object", "begin", "row"]);
  });

  it("ignores the caller's departure past the commit point", async () => {
    const { alice, runner, idempotency } = fixture();
    const abort = new AbortController();
    // Aborted between the commit point and the transaction: its entry check still passes.
    const { operation, log } = upload((scope, steps) => {
      steps.push("object");
      scope.recheckAttachment!();
      scope.commit();
      abort.abort();
      transaction(scope, steps);
    });
    expect(await runner.run(operation, alice.context, { n: 1 }, keyed("k-1", abort.signal))).toEqual({ ok: true, value: { value: { n: 1 } }, replayed: false });
    expect(log).toEqual(["object", "begin", "row"]);
    expect(idempotency.states()).toEqual(["completed"]);
  });

  it("refuses a captured scope once the phase ended", async () => {
    const { alice, runner } = fixture();
    const kept: { scope: AdmittedCommitScope | null } = { scope: null };
    const { operation } = upload((scope, log) => { kept.scope = scope; ordered()(scope, log); });
    expect(await runner.run(operation, alice.context, { n: 1 })).toMatchObject({ ok: true });
    expect(() => kept.scope!.recheckAttachment!()).toThrow(expect.objectContaining({ category: "internal", reason: "phase_closed" }));
  });
});

describe("recheckAttachment: before the commit point", () => {
  const changes = {
    grants: answer("not_found", 404, "resource_not_found", "none", "not_started"),
    credential: answer("unauthenticated", 401, "credential_no_longer_valid", "reauthenticate", "not_started"),
    changed: answer("conflict", 409, "resource_changed", "none", "not_started"),
    aborted: answer("unavailable", 503, "request_cancelled", "retry", "not_started"),
  } as const;

  it.each(Object.keys(changes) as (keyof typeof changes)[])("refuses after %s, never crosses, and gives the reservation back", async change => {
    const { world, alice, runner, idempotency } = fixture();
    const abort = new AbortController();
    const { operation, log } = upload(ordered(() => {
      if (change === "grants") world.grants.revokeAll(alice.id);
      else if (change === "credential") world.verifier.revoke("provider_session", alice.credentialId);
      else if (change === "changed") world.resolver.setRelation(RECORD, null);
      else abort.abort();
    }));
    expect(await runner.run(operation, alice.context, { n: 1 }, keyed("k-1", abort.signal))).toEqual({ ok: false, error: changes[change] });
    expect(log).toEqual(["object"]);
    expect(idempotency.calls).toEqual(["get", "reserved", "release"]);
    expect(idempotency.states()).toEqual([]);
  });

  it("latches the refusal: later checks and commit() throw it, also after the world is restored", async () => {
    const { world, alice, runner, idempotency } = fixture();
    const thrown: unknown[] = [];
    const { operation } = upload(scope => {
      world.grants.revokeAll(alice.id);
      try { scope.recheckAttachment!(); } catch (error) { thrown.push(error); }
      // A fresh decision would pass again now; the refusal stands.
      regrant(world, alice.id);
      try { scope.recheckAttachment!(); } catch (error) { thrown.push(error); }
      try { scope.commit(); } catch (error) { thrown.push(error); }
      throw new OperationError("conflict", "row_exists");
    });
    // The handler's own later error never replaces the latched refusal.
    expect(await runner.run(operation, alice.context, { n: 1 }, keyed())).toEqual({ ok: false, error: answer("not_found", 404, "resource_not_found", "none", "not_started") });
    expect(thrown).toHaveLength(3);
    expect(thrown[1]).toBe(thrown[0]);
    expect(thrown[2]).toBe(thrown[0]);
    expect(idempotency.calls).toEqual(["get", "reserved", "release"]);
  });

  it("reports a swallowed refusal that settles as an unknown outcome with its reason", async () => {
    const { world, alice, runner, idempotency } = fixture();
    const { operation } = upload(scope => {
      world.grants.revokeAll(alice.id);
      try { scope.recheckAttachment!(); } catch { /* swallowed */ }
      // Restored, so the release phase itself would pass: the answer is the latched refusal.
      regrant(world, alice.id);
    });
    expect(await runner.run(operation, alice.context, { n: 1 }, keyed())).toEqual({ ok: false, error: answer("outcome_unknown", 409, "resource_not_found", "inspect_first", "unknown") });
    expect(idempotency.states()).toEqual(["unknown"]);
  });

  it("refuses commit() without a successful check before it, latched", async () => {
    const { alice, runner, idempotency } = fixture();
    const thrown: unknown[] = [];
    const { operation, log } = upload((scope, steps) => {
      try { scope.commit(); } catch (error) { thrown.push(error); }
      // A check after the refused commit is still a check before the point: the latched refusal answers it.
      try { scope.recheckAttachment!(); } catch (error) { thrown.push(error); }
      steps.push("went on");
      throw thrown[0];
    });
    expect(await runner.run(operation, alice.context, { n: 1 }, keyed())).toEqual({ ok: false, error: answer("internal", 500, "attachment_precheck_missing", "none", "not_started") });
    expect(thrown).toHaveLength(2);
    expect(thrown[1]).toBe(thrown[0]);
    expect(log).toEqual(["went on"]);
    expect(idempotency.calls).toEqual(["get", "reserved", "release"]);
  });

  it("writes a refusal of the operation in phase 3 and only returns one of the release policy", async () => {
    for (const cause of ["grants", "policy"] as const) {
      const { world, alice, runner, idempotency } = fixture();
      let eligible = true;
      const { operation, log } = upload(ordered(() => { if (cause === "grants") world.grants.revokeAll(alice.id); else eligible = false; }));
      const { options, writes } = recordingDelivery<Result>(world, { ...keyed(), eligible: () => eligible });
      const result = await runner.mutationRelease(operation, alice.context, { n: 1 }, options);
      if (cause === "grants") {
        expect(result).toEqual({ status: "committed" });
        expect(writes).toEqual([{ kind: "refuse", value: answer("not_found", 404, "resource_not_found", "none", "not_started"), admitted: true, admission: 2 }]);
      } else {
        expect(result).toEqual({ status: "refused", error: answer("unavailable", 503, "release_not_eligible", "none", "not_started") });
        expect(writes).toEqual([]);
      }
      expect(log).toEqual(["object"]);
      expect(idempotency.calls).toEqual(["get", "reserved", "release"]);
    }
  });
});

describe("recheckAttachment: after the commit point", () => {
  it("rolls the transaction back on a refusal and records an unknown outcome with its reason", async () => {
    const { world, alice, runner, idempotency } = fixture();
    const { operation, log } = upload(ordered(undefined, () => undefined));
    const refusing = upload((scope, steps) => {
      steps.push("object");
      scope.recheckAttachment!();
      scope.commit();
      world.grants.revokeAll(alice.id);
      // Restored after the rollback, so the release phase itself would pass: the answer is the refusal inside the transaction.
      try { transaction(scope, steps); } finally { regrant(world, alice.id); }
    });
    expect(await runner.run(refusing.operation, alice.context, { n: 1 }, keyed())).toEqual({ ok: false, error: answer("outcome_unknown", 409, "resource_not_found", "inspect_first", "unknown") });
    expect(refusing.log).toEqual(["object", "begin", "rollback"]);
    expect(idempotency.states()).toEqual(["unknown"]);
    // The upload's own retry keeps its replay semantics.
    expect(await runner.run(operation, alice.context, { n: 1 }, keyed())).toEqual({ ok: false, error: answer("outcome_unknown", 409, "previous_attempt_outcome_unknown", "inspect_first", "unknown") });
    expect(log).toEqual([]);
  });

  it("keeps a swallowed refusal as the unknown outcome, whatever the handler returns or throws next", async () => {
    for (const next of ["return", "throw"] as const) {
      const { world, alice, runner, idempotency } = fixture();
      const thrown: unknown[] = [];
      const { operation } = upload(scope => {
        scope.recheckAttachment!();
        scope.commit();
        world.grants.revokeAll(alice.id);
        try { scope.recheckAttachment!(); } catch (error) { thrown.push(error); }
        // Restored: a fresh check, and the release phase, would pass; the latched refusal answers both.
        regrant(world, alice.id);
        try { scope.recheckAttachment!(); } catch (error) { thrown.push(error); }
        if (next === "throw") throw new OperationError("conflict", "row_exists");
      });
      expect(await runner.run(operation, alice.context, { n: 1 }, keyed())).toEqual({ ok: false, error: answer("outcome_unknown", 409, "resource_not_found", "inspect_first", "unknown") });
      expect(thrown).toHaveLength(2);
      expect(thrown[1]).toBe(thrown[0]);
      expect(idempotency.states()).toEqual(["unknown"]);
    }
  });

  it("reports a handler that settles without the check after its commit as an unknown outcome", async () => {
    const { alice, runner, idempotency } = fixture();
    const { operation } = upload(scope => { scope.recheckAttachment!(); scope.commit(); });
    expect(await runner.run(operation, alice.context, { n: 1 }, keyed())).toEqual({ ok: false, error: answer("outcome_unknown", 409, "attachment_recheck_missing", "inspect_first", "unknown") });
    expect(idempotency.states()).toEqual(["unknown"]);
  });

  it("does not apply the release policy past the commit point", async () => {
    const { world, alice, runner, idempotency } = fixture();
    let eligible = true;
    // Eligibility lost between the commit point and the transaction: its entry check still passes.
    const { operation, log } = upload((scope, steps) => { scope.recheckAttachment!(); scope.commit(); eligible = false; transaction(scope, steps); });
    const { options, writes } = recordingDelivery<Result>(world, { ...keyed(), eligible: () => eligible });
    // The effect completed; only the final release meets the lost eligibility, which is returned, never written.
    expect(await runner.mutationRelease(operation, alice.context, { n: 1 }, options)).toEqual({ status: "refused", error: answer("unavailable", 503, "release_not_eligible", "none", "committed") });
    expect(writes).toEqual([]);
    expect(log).toEqual(["begin", "row"]);
    expect(idempotency.states()).toEqual(["completed"]);
  });
});

describe("recheckAttachment: the scope", () => {
  it("is not part of a read's phase scope", async () => {
    const { alice, runner } = fixture();
    let seen: unknown = "unset";
    const read = {
      id: UPLOAD, kind: "read" as const, requirement: { require: onProject("attachments:read", "project") },
      parse: () => ({}), resources: () => ({ project: { kind: "project" as const, id: projectA } }),
      read: (_input: object, scope: PhaseScope) => { seen = (scope as { recheckAttachment?: unknown }).recheckAttachment; return { ok: true }; },
      publicKeys: ["ok"] as const, project: (value: { ok: boolean }) => value,
    };
    expect(await runner.run(read, alice.context, {})).toMatchObject({ ok: true });
    expect(seen).toBeUndefined();
  });
});
