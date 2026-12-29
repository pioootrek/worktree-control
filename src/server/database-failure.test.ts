import { describe, expect, it, vi } from "vitest";
import { databaseFailure, databaseUnavailable } from "./database-admission";
import { SecurityFenceError, SecurityFenceSpaceError, type FenceDiagnostic } from "./infrastructure/sqlite/security-fence";

const cause = Object.assign(new Error("COMMIT failed at /private/state/control.sqlite"), { code: "SQLITE_IOERR" });
const pending = (diagnostic: FenceDiagnostic, committed?: true) => new SecurityFenceError("security_fence_pending", committed, diagnostic, cause);
const unavailable = { status: 503, code: "database_unavailable" };

describe("a security fence failure, by what is known of its COMMIT", () => {
  // As `SecurityFence.#finish` throws them: `committed` stays false, because no commit was proved either.
  it.each([
    ["after the prepared witness", pending({ phase: "commit", reason: "commit_unknown", commit: "unknown" })],
    ["with an unobserved end", pending({ phase: "commit", reason: "unobserved_end", commit: "unknown" })],
    ["for lack of space", new SecurityFenceSpaceError(undefined, { phase: "commit", reason: "commit_unknown", commit: "unknown" }, cause)],
  ])("does not call an unknown COMMIT retryable: %s", (_, error) => {
    expect(error.committed).toBe(false);
    expect(databaseFailure(error)).toStrictEqual({ ...unavailable, retryable: false });
  });

  // As `#prove` throws it when the checkpoint cannot be read after a COMMIT the owner observed.
  it("does not call a COMMIT retryable that only the diagnostic proves", () => {
    const error = pending({ phase: "confirm", reason: "unreadable", commit: "committed" });
    expect(error.committed).toBe(false);
    expect(databaseFailure(error)).toStrictEqual({ ...unavailable, retryable: false });
  });

  it.each([
    ["a COMMIT the error itself proves", pending({ phase: "confirm", reason: "publication", commit: "committed", republished: true }, true), false],
    ["a rollback before COMMIT", pending({ phase: "prepare", reason: "publication", commit: "not_committed" }), true],
    ["a proved rollback without its confirmation", pending({ phase: "confirm", reason: "publication", commit: "not_committed", republished: true }), true],
    // The latch refuses a later request before it opens a transaction, so that request has no COMMIT to be uncertain about.
    ["a later request at the latched fence", new SecurityFenceError("security_fence_pending"), true],
    ["a later request while space is missing", new SecurityFenceSpaceError(), true],
    ["no transaction, but a recovery is needed", new SecurityFenceError("security_fence_recovery_required", undefined, { phase: "admission", reason: "witness_changed", commit: "none" }, cause), false],
  ])("keeps the answer for %s", (_, error, retryable) => {
    expect(databaseFailure(error)).toStrictEqual({ ...unavailable, retryable });
  });

  // Nothing in the controller makes these. A fact that cannot be read is no proof that a repeat is safe.
  it.each<[string, () => PropertyDescriptor]>([
    ["null", () => ({ value: null })],
    ["text", () => ({ value: "none" })],
    ["a number", () => ({ value: 1 })],
    ["an empty object", () => ({ value: {} })],
    ["an unlisted commit state", () => ({ value: { commit: "NONE /private/state" } })],
    ["a list as commit state", () => ({ value: { commit: ["not_committed"] } })],
    ["an inherited commit state", () => ({ value: Object.create({ commit: "not_committed" }) as unknown })],
    ["a cycle", () => { const cycle: Record<string, unknown> = {}; cycle.commit = cycle; return { value: cycle }; }],
    ["a throwing commit state", () => ({ value: Object.defineProperty({}, "commit", { get: () => { throw new Error("/private/state"); } }) })],
    ["a throwing proxy", () => ({ value: new Proxy({}, { has: () => { throw new Error("/private/state"); } }) })],
    ["a throwing accessor", () => ({ get: () => { throw new Error("/private/state"); } })],
  ])("offers no retry on a malformed diagnostic: %s", (_, diagnostic) => {
    for (const error of [new SecurityFenceError("security_fence_pending"), Object.assign(new Error("fixture"), { code: "SQLITE_IOERR" })]) {
      Object.defineProperty(error, "diagnostic", { configurable: true, ...diagnostic() });
      expect(databaseFailure(error)).toStrictEqual({ ...unavailable, retryable: false });
    }
  });

  // Each proxy answers without throwing, so only its being a proxy tells that the answer is no proof.
  it.each([
    ["an error that hides its diagnostic", (error: SecurityFenceError) => new Proxy(error, { has: (target, key) => key !== "diagnostic" && key in target })],
    ["a diagnostic that claims a rollback", (error: SecurityFenceError) => Object.defineProperty(error, "diagnostic", {
      value: new Proxy({ ...error.diagnostic }, { getOwnPropertyDescriptor: () => ({ value: "not_committed", configurable: true, enumerable: true, writable: true }) }),
    })],
  ])("believes no proxy about an unknown COMMIT: %s", (_, disguise) => {
    const error = disguise(pending({ phase: "commit", reason: "commit_unknown", commit: "unknown" }));
    expect(databaseFailure(error)).toStrictEqual({ ...unavailable, retryable: false });
    expect(databaseUnavailable(error)).toBe(true);
  });

  it("never runs an accessor to learn about the COMMIT, and trusts nothing inherited", () => {
    const read = vi.fn(() => false), storage = () => Object.assign(new Error("fixture"), { code: "SQLITE_FULL" });
    const accessors = [
      Object.defineProperty(storage(), "committed", { get: read }),
      Object.defineProperty(storage(), "diagnostic", { get: read }),
      Object.assign(storage(), { diagnostic: Object.defineProperty({}, "commit", { get: read }) }),
    ];
    class Inherited extends Error { readonly code = "SQLITE_FULL"; }
    Object.defineProperty(Inherited.prototype, "diagnostic", { value: { commit: "not_committed" } });
    for (const error of [...accessors, new Inherited("fixture")]) expect(databaseFailure(error)).toStrictEqual({ ...unavailable, retryable: false });
    expect(read).not.toHaveBeenCalled();
    // Without either fact it stays the ordinary passing fault.
    expect(databaseFailure(storage())).toStrictEqual({ ...unavailable, retryable: true });
  });

  it("still reports an unknown COMMIT as a database that could not answer", () => {
    expect(databaseUnavailable(pending({ phase: "commit", reason: "commit_unknown", commit: "unknown" }))).toBe(true);
  });
});
