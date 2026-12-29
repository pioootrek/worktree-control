import { describe, expect, it } from "vitest";
import { errorCategories, errorCategoryStatus } from "@/shared/contracts/operations";
import { ExclusiveConnectionError } from "@/server/infrastructure/sqlite/exclusive-connection";
import { SecurityFenceError, SecurityFenceSpaceError, type FenceDiagnostic } from "@/server/infrastructure/sqlite/security-fence";
import { classify, classifyBeforeCommit, OperationError, portFailure, publicError } from "./errors";
import { releaseError } from "./release";

describe("operation errors", () => {
  it("maps every category to its status", () => {
    expect(errorCategoryStatus).toEqual({
      unauthenticated: 401, forbidden: 403, login_stale: 403, not_found: 404, invalid_request: 400, conflict: 409, claim_held: 409,
      rate_limited: 429, busy: 503, unavailable: 503, internal: 500, payload_too_large: 413, gone: 410, outcome_unknown: 409,
    });
    expect(Object.keys(errorCategoryStatus).sort()).toEqual([...errorCategories].sort());
  });

  it("carries reason, retry disposition and effect state", () => {
    expect(new OperationError("busy", "admission_refused", { effect: "not_started" }).toPublic()).toEqual({
      category: "busy", status: 503, reason: "admission_refused", retry: "retry", effect: "not_started" });
    expect(new OperationError("login_stale", "fresh_login_required").toPublic()).toMatchObject({ retry: "reauthenticate", effect: null });
    expect(new OperationError("outcome_unknown", "x", { effect: "unknown" }).retry).toBe("inspect_first");
    expect(new OperationError("conflict", "x", { effect: "committed" }).retry).toBe("none");
  });

  it("refuses inconsistent outcomes", () => {
    for (const effect of ["committed", "unknown", "cleanup_unconfirmed"] as const) {
      expect(() => new OperationError("busy", "x", { effect })).toThrow(TypeError);
      expect(() => new OperationError("unavailable", "x", { effect, retry: "retry" })).toThrow(TypeError);
    }
    expect(() => new OperationError("outcome_unknown", "x", { effect: "committed" })).toThrow(TypeError);
    expect(() => new OperationError("outcome_unknown", "x")).toThrow(TypeError);
    expect(() => new OperationError("internal", "x", { effect: "unknown", retry: "none" })).toThrow(TypeError);
    expect(() => new OperationError("internal", "Localized message")).toThrow(TypeError);
  });

  it("never turns busy into a retryable error once the effect began", () => {
    const busy = new OperationError("busy", "admission_refused", { effect: "not_started" });
    expect(busy.withEffect("unknown").toPublic()).toMatchObject({ category: "outcome_unknown", retry: "inspect_first", effect: "unknown" });
    expect(busy.withEffect("committed").toPublic()).toMatchObject({ category: "unavailable", retry: "none", effect: "committed" });
    expect(busy.withEffect("cleanup_unconfirmed").toPublic()).toMatchObject({ category: "unavailable", retry: "inspect_first" });
    expect(new OperationError("internal", "x").withEffect("unknown").category).toBe("outcome_unknown");
    expect(new OperationError("forbidden", "x").withEffect("committed").toPublic()).toMatchObject({ category: "forbidden", retry: "none" });
  });

  it("releases unexpected faults without details", () => {
    expect(publicError(new Error("SQLITE_CORRUPT at /secret/path"))).toEqual({ category: "internal", status: 500, reason: "unexpected_failure", retry: "none", effect: null });
    expect(publicError("boom", "unknown")).toMatchObject({ category: "outcome_unknown", effect: "unknown" });
  });

  it("reports a storage that cannot be used as unavailable, by the code of the failure alone", () => {
    const fault = (code: string) => Object.assign(new Error("/secret/path"), { code });
    const passing = { category: "unavailable", status: 503, reason: "database_unavailable", retry: "retry", effect: null };
    // Nobody is told to repeat what only a recovery or a repair of the installation ends.
    const lasting = { ...passing, retry: "none" };
    for (const [error, unavailable] of [
      ...[new SecurityFenceError("security_fence_pending"), ...["SQLITE_FULL", "SQLITE_IOERR", "SQLITE_IOERR_WRITE", "SQLITE_CANTOPEN"].map(fault)].map(error => [error, passing] as const),
      ...[new SecurityFenceError("security_fence_recovery_required"), ...["SQLITE_READONLY", "SQLITE_READONLY_DBMOVED", "SQLITE_CORRUPT", "SQLITE_NOTADB"].map(fault)].map(error => [error, lasting] as const),
    ]) {
      expect(publicError(error)).toEqual(unavailable);
      expect(classifyBeforeCommit(error).toPublic()).toEqual({ ...unavailable, effect: "not_started" });
      // What began is never offered for a retry, and an unknown effect stays unknown.
      expect(publicError(error, "committed")).toEqual({ ...unavailable, retry: "none", effect: "committed" });
      expect(publicError(error, "unknown")).toMatchObject({ category: "outcome_unknown", retry: "inspect_first" });
      expect(portFailure(error, "read_failed")).toBe(error);
    }
    // The fence says itself that this one had committed.
    expect(publicError(new SecurityFenceError("security_fence_pending", true))).toEqual(lasting);
    // Faults of a statement, of its data or of another file are not the installation's storage.
    for (const code of ["SQLITE_CONSTRAINT_UNIQUE", "SQLITE_ERROR", "SQLITE_FULLER", "ENOENT", "security_fence_preflight_changed"]) {
      expect(publicError(fault(code)), code).toMatchObject({ category: "internal", reason: "unexpected_failure" });
      expect(portFailure(fault(code), "read_failed"), code).toMatchObject({ category: "internal", reason: "read_failed" });
    }
  });

  describe("a security fence failure, by what is known of its COMMIT", () => {
    const cause = Object.assign(new Error("COMMIT failed at /secret/path"), { code: "SQLITE_IOERR" });
    const pending = (diagnostic: FenceDiagnostic) => new SecurityFenceError("security_fence_pending", undefined, diagnostic, cause);
    const unknown = { phase: "commit", reason: "commit_unknown", commit: "unknown" } as const;
    const refused = { category: "unavailable", status: 503, reason: "database_unavailable" };
    /** Every way a failure is released while the runner observed no effect; the last is a port that classified it first. */
    const beforeEffect = (error: unknown) => [publicError(error), publicError(error, "not_started"), classifyBeforeCommit(error).toPublic(),
      classifyBeforeCommit(classify(error, null)).toPublic()];
    const released = (retry: "retry" | "none") => [null, "not_started", "not_started", "not_started"].map(effect => ({ ...refused, retry, effect }));

    // `committed` is false on each of them: the exact public shape also shows that no diagnostic or cause leaves.
    it.each([
      ["an unknown COMMIT", pending(unknown)],
      ["an unknown COMMIT for lack of space", new SecurityFenceSpaceError(undefined, unknown, cause)],
      ["a COMMIT that only the diagnostic proves", pending({ phase: "confirm", reason: "unreadable", commit: "committed" })],
      ["an unknown COMMIT whose diagnostic a proxy hides", new Proxy(pending(unknown), { has: (target, key) => key !== "diagnostic" && key in target })],
      ["an unknown COMMIT that a proxied diagnostic calls rolled back", Object.defineProperty(pending(unknown), "diagnostic", {
        value: new Proxy({ ...unknown }, { getOwnPropertyDescriptor: () => ({ value: "not_committed", configurable: true, enumerable: true, writable: true }) }),
      })],
    ])("offers no retry before an observed effect after %s", (_, error) => {
      expect(beforeEffect(error)).toEqual(released("none"));
    });

    it("offers no retry and releases nothing of a malformed diagnostic", () => {
      for (const diagnostic of [{ value: null }, { value: { commit: "/secret/path" } }, { value: { ...unknown, commit: "none ", detail: "/secret/path" } },
        { get: () => { throw new Error("/secret/path"); } }]) {
        const error = Object.defineProperty(new SecurityFenceError("security_fence_pending", undefined, undefined, cause), "diagnostic", { configurable: true, ...diagnostic });
        expect(beforeEffect(error)).toEqual(released("none"));
      }
    });

    it("still offers a retry before an observed effect after a proved rollback", () => {
      expect(beforeEffect(pending({ phase: "confirm", reason: "publication", commit: "not_committed", republished: true }))).toEqual(released("retry"));
    });

    it("lets the observed effect decide the answer to an unknown COMMIT", () => {
      const error = pending(unknown);
      expect(publicError(error, "committed")).toEqual({ ...refused, retry: "none", effect: "committed" });
      expect(publicError(error, "cleanup_unconfirmed")).toEqual({ ...refused, retry: "inspect_first", effect: "cleanup_unconfirmed" });
      expect(publicError(error, "unknown")).toEqual({ category: "outcome_unknown", status: 409, reason: "effect_interrupted", retry: "inspect_first", effect: "unknown" });
    });

    it("passes an unknown COMMIT through a port unchanged, so the runner can still settle the idempotency record it owes", () => {
      const error = pending(unknown);
      expect(portFailure(error, "write_failed")).toBe(error);
    });
  });

  it("lets the observed effect state win over a typed error", () => {
    const conflict = new OperationError("conflict", "port_in_use");
    expect(classify(conflict, "unknown").toPublic()).toEqual({ category: "outcome_unknown", status: 409, reason: "port_in_use", retry: "inspect_first", effect: "unknown" });
    expect(publicError(conflict, "unknown")).toEqual({ category: "outcome_unknown", status: 409, reason: "port_in_use", retry: "inspect_first", effect: "unknown" });
    expect(publicError(new OperationError("conflict", "x", { effect: "not_started" }), "unknown")).toMatchObject({ category: "outcome_unknown", effect: "unknown" });
    expect(publicError(new OperationError("internal", "x", { effect: "committed" }), "unknown")).toMatchObject({ category: "outcome_unknown", effect: "unknown" });
    expect(publicError(conflict, "committed")).toEqual({ category: "conflict", status: 409, reason: "port_in_use", retry: "none", effect: "committed" });
    expect(publicError(new OperationError("busy", "admission_refused", { effect: "not_started" }), "committed")).toMatchObject({ category: "unavailable", retry: "none", effect: "committed" });
    expect(publicError(new OperationError("rate_limited", "slow_down"), "cleanup_unconfirmed")).toMatchObject({ category: "rate_limited", retry: "inspect_first", effect: "cleanup_unconfirmed" });
    // A typed error's own effect counts only when the runner observed none.
    expect(publicError(new OperationError("internal", "x", { effect: "committed" }), "not_started")).toMatchObject({ effect: "committed", retry: "none" });
    expect(publicError(new OperationError("internal", "x", { effect: "committed" }), null)).toMatchObject({ effect: "committed" });
    expect(publicError(conflict, "not_started")).toMatchObject({ category: "conflict", effect: "not_started" });
  });

  it("never releases busy or a retry after an effect began, for typed and untyped failures", () => {
    const busy = new ExclusiveConnectionError("busy", "fixture");
    for (const effect of ["committed", "unknown", "cleanup_unconfirmed"] as const) {
      for (const error of [busy, new OperationError("busy", "admission_refused"), new OperationError("unavailable", "x", { retry: "retry" })]) {
        const released = publicError(error, effect);
        expect(released.category).not.toBe("busy");
        expect(released.retry).not.toBe("retry");
        expect(released.effect).toBe(effect);
      }
    }
    expect(publicError(busy, "not_started")).toMatchObject({ category: "busy", retry: "retry", effect: "not_started" });
    expect(publicError(busy, "unknown")).toMatchObject({ category: "outcome_unknown", reason: "effect_interrupted" });
  });
});

describe("normalization always runs (decision I)", () => {
  it("never releases a typed error carrying an unknown effect under its own category", () => {
    const typed = new OperationError("conflict", "port_in_use", { effect: "unknown" });
    const expected = { category: "outcome_unknown", status: 409, reason: "port_in_use", retry: "inspect_first", effect: "unknown" };
    expect(typed.toPublic()).toEqual(expected);
    expect(classify(typed, "unknown").toPublic()).toEqual(expected);
    expect(publicError(typed, "unknown")).toEqual(expected);
    expect(publicError(typed, null)).toEqual(expected);
    expect(publicError(typed, "not_started")).toEqual(expected);
    // A typed error mutated after construction is normalized from its fields, not trusted.
    const mutated = new OperationError("internal", "x", { effect: "unknown" });
    Object.defineProperty(mutated, "category", { value: "conflict" });
    expect(publicError(mutated, "unknown")).toMatchObject({ category: "outcome_unknown", effect: "unknown" });
  });

  it("returns a fresh error, never the thrown object", () => {
    const typed = new OperationError("forbidden", "x");
    expect(classify(typed, null)).not.toBe(typed);
  });
});

describe("total sanitization (decision S)", () => {
  class RogueError extends OperationError {
    override toPublic(): never { throw new Error("toPublic /secret"); }
    override withEffect(): never { throw new Error("withEffect /secret"); }
  }
  const hostile = new Proxy({}, { get: () => { throw new Error("get"); }, getPrototypeOf: () => { throw new Error("proto"); },
    getOwnPropertyDescriptor: () => { throw new Error("descriptor"); }, ownKeys: () => { throw new Error("keys"); }, has: () => { throw new Error("has"); } });
  const accessors = Object.defineProperties(new Error("x"), {
    name: { get: () => { throw new Error("name"); } }, code: { get: () => { throw new Error("code"); } },
  });
  const shape = (value: unknown) => Object.keys(value as object).sort();

  it("never calls a method of a thrown value and always returns a well-formed error", () => {
    expect(publicError(new RogueError("conflict", "rogue"), null)).toEqual({ category: "conflict", status: 409, reason: "rogue", retry: "none", effect: null });
    expect(publicError(new RogueError("conflict", "rogue", { effect: "not_started" }), "not_started")).toMatchObject({ category: "conflict", effect: "not_started" });
    for (const thrown of [hostile, accessors, Object.create(OperationError.prototype) as unknown, undefined, Symbol("s")]) {
      for (const effect of [null, "not_started", "unknown", "committed", "bogus"] as const) {
        const released = publicError(thrown, effect as never);
        expect(shape(released)).toEqual(["category", "effect", "reason", "retry", "status"]);
        expect(released.effect).toBe(effect === "bogus" ? null : effect);
      }
    }
  });

  it("releases errors totally, reading the effect only from a data property", () => {
    const getter = Object.defineProperty({ category: "conflict" }, "effect", { enumerable: true, get: () => { throw new Error("effect"); } });
    for (const value of [getter, hostile, null, 42, { effect: "unknown" }]) expect(shape(releaseError(value))).toEqual(["category", "effect", "reason", "retry", "status"]);
    expect(releaseError({ effect: "unknown" })).toEqual({ category: "outcome_unknown", status: 409, reason: "unexpected_failure", retry: "inspect_first", effect: "unknown" });
    // The outcome rules hold for released errors too.
    expect(releaseError({ category: "conflict", status: 409, reason: "x", retry: "inspect_first", effect: "unknown" })).toMatchObject({ category: "outcome_unknown" });
    expect(releaseError({ category: "busy", status: 503, reason: "x", retry: "retry", effect: "committed" })).toMatchObject({ category: "internal", effect: "committed" });
    expect(releaseError({ category: "outcome_unknown", status: 409, reason: "x", retry: "inspect_first", effect: null })).toMatchObject({ category: "internal", effect: null });
  });
});

describe("before the commit point (decision N)", () => {
  it("keeps a typed category with not_started and makes an untyped failure internal", () => {
    expect(classifyBeforeCommit(new OperationError("conflict", "port_in_use", { effect: "committed" })).toPublic()).toEqual({
      category: "conflict", status: 409, reason: "port_in_use", retry: "none", effect: "not_started" });
    expect(classifyBeforeCommit(new OperationError("busy", "worker_busy")).toPublic()).toMatchObject({ category: "busy", retry: "retry", effect: "not_started" });
    expect(classifyBeforeCommit(new OperationError("conflict", "x", { effect: "unknown" })).toPublic()).toMatchObject({ category: "internal", effect: "not_started" });
    expect(classifyBeforeCommit(new Error("boom")).toPublic()).toEqual({ category: "internal", status: 500, reason: "unexpected_failure", retry: "none", effect: "not_started" });
    expect(classifyBeforeCommit(hostileValue()).toPublic()).toMatchObject({ category: "internal", effect: "not_started" });
  });
});

function hostileValue(): unknown {
  return new Proxy({}, { getPrototypeOf: () => { throw new Error("proto"); } });
}
