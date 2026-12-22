import { describe, expect, it } from "vitest";
import { ClaimResultError, claimResultKeys, claimResultOf, parseClaimResult, type ClaimResultFault } from "./claim-results";
import { CLAIM_INSTANT_MAX_MS, CLAIM_INVALID_INPUT, CLAIM_WORKTREE_PATH_MAX_LENGTH, parseClaimInput, type ClaimOperationId } from "./claims";

const R = "reg-1";
const C = "0b6f3f8e-6c1a-4d2e-9f00-1a2b3c4d5e6f";
const OTHER_CLAIM = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const PATH = "/home/user/repo/.worktrees/feature";
const EXPIRES = "2026-11-13T12:30:00.000Z";

const inputs = {
  "claim.acquire": () => parseClaimInput("claim.acquire", { registrationId: R, worktreePath: PATH, reason: "review" }),
  "claim.renew": () => parseClaimInput("claim.renew", { registrationId: R, claimId: C }),
  "claim.release": () => parseClaimInput("claim.release", { registrationId: R, claimId: C }),
  "claim.force_release": () => parseClaimInput("claim.force_release", { registrationId: R, claimId: C }),
};
const held = (extra: Record<string, unknown> = {}) => ({ registrationId: R, claimId: C, worktreePath: PATH, expiresAt: EXPIRES, ...extra });
const released = (extra: Record<string, unknown> = {}) => ({ registrationId: R, claimId: C, released: true, ...extra });
const valid = (name: ClaimOperationId) => (name === "claim.acquire" || name === "claim.renew" ? held() : released());

function fault(run: () => unknown): ClaimResultFault | null {
  try {
    run();
    return null;
  } catch (error) {
    expect(error).toBeInstanceOf(ClaimResultError);
    // Nothing of the value reaches the error.
    expect((error as Error).message).toBe((error as ClaimResultError).reason);
    return (error as ClaimResultError).reason;
  }
}

describe("claim result decoders", () => {
  it("release exactly the L7 keys: never a holder, session, reason or token", () => {
    expect(claimResultKeys).toEqual({
      "claim.acquire": ["registrationId", "claimId", "worktreePath", "expiresAt"],
      "claim.renew": ["registrationId", "claimId", "worktreePath", "expiresAt"],
      "claim.release": ["registrationId", "claimId", "released"],
      "claim.force_release": ["registrationId", "claimId", "released"],
    });
    for (const name of Object.keys(inputs) as ClaimOperationId[]) {
      expect(claimResultOf(name, valid(name))).toEqual(valid(name));
      expect(parseClaimResult(name, inputs[name](), valid(name))).toEqual(valid(name));
      for (const field of ["holder", "session", "reason", "token", "owner", "version", "revision", "worktreePath", "expiresAt", "released"]) {
        if (Object.prototype.hasOwnProperty.call(valid(name), field)) continue;
        expect(fault(() => claimResultOf(name, { ...valid(name), [field]: null })), `${name}.${field}`).toBe("malformed_result");
      }
    }
  });

  it("decodes an expiry exactly within the claim time domain: from the epoch to the contract's latest instant", () => {
    const latest = new Date(CLAIM_INSTANT_MAX_MS).toISOString();
    expect(claimResultOf("claim.renew", held({ expiresAt: latest })).expiresAt).toBe(latest);
    expect(claimResultOf("claim.acquire", held({ expiresAt: new Date(0).toISOString() })).expiresAt).toBe("1970-01-01T00:00:00.000Z");
    // One step outside at each end. One millisecond before the epoch is canonical 24-character text, so only the domain check refuses it.
    const beforeEpoch = new Date(-1).toISOString();
    expect(beforeEpoch).toBe("1969-12-31T23:59:59.999Z");
    for (const expiresAt of [beforeEpoch, new Date(CLAIM_INSTANT_MAX_MS + 1).toISOString()]) {
      expect(fault(() => claimResultOf("claim.renew", held({ expiresAt }))), expiresAt).toBe("malformed_result");
      expect(fault(() => claimResultOf("claim.acquire", held({ expiresAt }))), expiresAt).toBe("malformed_result");
    }
  });

  it("decodes a worktree path exactly by the contract's path rule, the same boundary values as the predicate's", () => {
    for (const worktreePath of ["/", `/${"a".repeat(CLAIM_WORKTREE_PATH_MAX_LENGTH - 1)}`, "/with space /é"]) {
      expect(claimResultOf("claim.acquire", held({ worktreePath })).worktreePath, worktreePath).toBe(worktreePath);
    }
    for (const worktreePath of ["", `/${"a".repeat(CLAIM_WORKTREE_PATH_MAX_LENGTH)}`, "relative", "/tab\there", "/del\u007f", "/c1\u009f", "/lone\udc00", 1, null]) {
      expect(fault(() => claimResultOf("claim.renew", held({ worktreePath }))), JSON.stringify(worktreePath)).toBe("malformed_result");
    }
  });

  it("refuses malformed shapes and values", () => {
    for (const value of [null, "x", [], [held()], { ...held(), [Symbol("s")]: 1 }, Object.create({ ...held() }) as object]) {
      expect(fault(() => claimResultOf("claim.acquire", value))).toBe("malformed_result");
    }
    const missing = Object.fromEntries(Object.entries(held()).filter(([key]) => key !== "expiresAt"));
    expect(fault(() => claimResultOf("claim.acquire", missing))).toBe("malformed_result");
    for (const expiresAt of ["2026-11-13T12:30:00Z", "2026-11-13T12:30:00.000+00:00", "not a time", Date.parse(EXPIRES), null]) {
      expect(fault(() => claimResultOf("claim.renew", held({ expiresAt }))), String(expiresAt)).toBe("malformed_result");
    }
    for (const claimId of [C.toUpperCase(), "x", null]) expect(fault(() => claimResultOf("claim.release", released({ claimId })))).toBe("malformed_result");
    for (const registrationId of ["", " reg", null]) expect(fault(() => claimResultOf("claim.release", released({ registrationId })))).toBe("malformed_result");
    for (const worktreePath of ["", "relative", "/a\nb", null]) expect(fault(() => claimResultOf("claim.acquire", held({ worktreePath })))).toBe("malformed_result");
    for (const flag of [false, "true", 1, null]) expect(fault(() => claimResultOf("claim.force_release", released({ released: flag })))).toBe("malformed_result");
    const getter = { registrationId: R, claimId: C, get released() { return true; } };
    expect(fault(() => claimResultOf("claim.release", getter))).toBe("malformed_result");
    expect(fault(() => claimResultOf("claim.steal" as ClaimOperationId, released()))).toBe("malformed_result");
  });

  it("requires agreement with the request", () => {
    expect(fault(() => parseClaimResult("claim.acquire", inputs["claim.acquire"](), held({ registrationId: "reg-2" })))).toBe("mismatched_result");
    expect(fault(() => parseClaimResult("claim.acquire", inputs["claim.acquire"](), held({ worktreePath: "/elsewhere" })))).toBe("mismatched_result");
    // An acquisition issues a new claim ID: any well-formed one agrees.
    expect(fault(() => parseClaimResult("claim.acquire", inputs["claim.acquire"](), held({ claimId: OTHER_CLAIM })))).toBeNull();
    // A renewal keeps the claim's own worktree, which its input does not name.
    expect(fault(() => parseClaimResult("claim.renew", inputs["claim.renew"](), held({ worktreePath: "/elsewhere" })))).toBeNull();
    for (const name of ["claim.renew", "claim.release", "claim.force_release"] as const) {
      expect(fault(() => parseClaimResult(name, inputs[name](), { ...valid(name), claimId: OTHER_CLAIM }))).toBe("mismatched_result");
      expect(fault(() => parseClaimResult(name, inputs[name](), { ...valid(name), registrationId: "reg-2" }))).toBe("mismatched_result");
    }
  });

  it("refuses an input the caller could never have sent, before the value is looked at", () => {
    expect(() => parseClaimResult("claim.release", { registrationId: R, claimId: C, force: true } as never, released()))
      .toThrow(expect.objectContaining({ message: CLAIM_INVALID_INPUT }));
  });

  it("returns a fresh copy", () => {
    const value = held();
    const copy = claimResultOf("claim.acquire", value);
    expect(copy).not.toBe(value);
    value.expiresAt = "2027-01-01T00:00:00.000Z";
    expect(copy.expiresAt).toBe(EXPIRES);
  });
});
