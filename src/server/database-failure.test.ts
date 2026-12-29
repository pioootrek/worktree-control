import { describe, expect, it } from "vitest";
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

  it("still reports an unknown COMMIT as a database that could not answer", () => {
    expect(databaseUnavailable(pending({ phase: "commit", reason: "commit_unknown", commit: "unknown" }))).toBe(true);
  });
});
