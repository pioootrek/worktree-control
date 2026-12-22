import { describe, expect, it } from "vitest";
import {
  CLAIM_INPUT_MAX_KEYS, CLAIM_INPUT_MAX_TEXT_UNITS, CLAIM_INSTANT_MAX_MS, CLAIM_INVALID_INPUT, CLAIM_REASON_MAX_LENGTH, CLAIM_TTL_DEFAULT_SECONDS, CLAIM_WORKTREE_PATH_MAX_LENGTH,
  claimOperationIds, claimSchemas, isClaimId, isClaimInstant, isClaimWorktreePath, parseClaimInput,
  type ClaimOperationId,
} from "./claims";

const R = "reg-1";
const C = "0b6f3f8e-6c1a-4d2e-9f00-1a2b3c4d5e6f";
const PATH = "/home/user/repo/.worktrees/feature";

/** One valid input per operation. */
const samples = (): Record<ClaimOperationId, Record<string, unknown>> => ({
  "claim.acquire": { registrationId: R, worktreePath: PATH },
  "claim.renew": { registrationId: R, claimId: C },
  "claim.release": { registrationId: R, claimId: C },
  "claim.force_release": { registrationId: R, claimId: C },
});

function refused(name: string, raw: unknown): boolean {
  try {
    parseClaimInput(name as ClaimOperationId, raw);
    return false;
  } catch (error) {
    // Every refusal is the same plain Error: no validator detail, no input.
    expect(Object.getPrototypeOf(error)).toBe(Error.prototype);
    expect((error as Error).message).toBe(CLAIM_INVALID_INPUT);
    return true;
  }
}
const accepted = (name: ClaimOperationId, raw: unknown) => !refused(name, raw);
const input = (name: ClaimOperationId, raw: unknown) => parseClaimInput(name, raw) as Record<string, unknown>;

describe("claim input contract", () => {
  it("lists exactly the four operations, in the catalogue's row order", () => {
    expect(claimOperationIds).toEqual(["claim.acquire", "claim.renew", "claim.release", "claim.force_release"]);
    expect(Object.keys(claimSchemas)).toEqual([...claimOperationIds]);
    expect(Object.isFrozen(claimOperationIds) && Object.isFrozen(claimSchemas)).toBe(true);
    expect(refused("claim.steal", samples()["claim.release"])).toBe(true);
    expect(refused("__proto__", {})).toBe(true);
  });

  it("accepts each minimal input and applies the default TTL", () => {
    expect(input("claim.acquire", samples()["claim.acquire"])).toEqual({ registrationId: R, worktreePath: PATH, ttlSeconds: CLAIM_TTL_DEFAULT_SECONDS });
    expect(input("claim.renew", samples()["claim.renew"])).toEqual({ registrationId: R, claimId: C, ttlSeconds: 1800 });
    expect(input("claim.release", samples()["claim.release"])).toEqual({ registrationId: R, claimId: C });
    expect(input("claim.force_release", samples()["claim.force_release"])).toEqual({ registrationId: R, claimId: C });
    expect(input("claim.acquire", { registrationId: R, worktreePath: PATH, reason: "  review  ", ttlSeconds: 60, expectedMappingVersion: 3 }))
      .toEqual({ registrationId: R, worktreePath: PATH, reason: "review", ttlSeconds: 60, expectedMappingVersion: 3 });
  });

  it("bounds the TTL to whole seconds from 30 to 1800", () => {
    for (const name of ["claim.acquire", "claim.renew"] as const) {
      const at = (ttlSeconds: unknown) => ({ ...samples()[name], ttlSeconds });
      expect(input(name, at(30)).ttlSeconds).toBe(30);
      expect(input(name, at(1800)).ttlSeconds).toBe(1800);
      for (const ttl of [29, 1801, 0, -30, 30.5, 1799.999, Number.NaN, Number.POSITIVE_INFINITY, "60", null, true]) expect(refused(name, at(ttl)), `${name} ${String(ttl)}`).toBe(true);
    }
    // The releases take no TTL at all.
    expect(refused("claim.release", { ...samples()["claim.release"], ttlSeconds: 60 })).toBe(true);
    expect(refused("claim.force_release", { ...samples()["claim.force_release"], ttlSeconds: 60 })).toBe(true);
  });

  it("refuses every legacy or caller-chosen holder, session, start or force field", () => {
    for (const name of claimOperationIds) {
      for (const field of ["owner", "start", "responseMode", "force", "token", "reservationId", "holder", "session", "sessionId", "idempotencyKey", "expiresAt"]) {
        for (const value of ["x", true, 1, null]) expect(refused(name, { ...samples()[name], [field]: value }), `${name}.${field}`).toBe(true);
      }
    }
    // Acquire alone takes a worktree, a reason and a mapping version; the others name a claim.
    expect(refused("claim.acquire", { ...samples()["claim.acquire"], claimId: C })).toBe(true);
    expect(refused("claim.renew", { ...samples()["claim.renew"], worktreePath: PATH })).toBe(true);
    expect(refused("claim.renew", { ...samples()["claim.renew"], reason: "more" })).toBe(true);
    expect(refused("claim.release", { ...samples()["claim.release"], expectedMappingVersion: 1 })).toBe(true);
  });

  it("requires the exact registration ID and, after acquisition, the pair with an issued claim ID", () => {
    for (const name of claimOperationIds) {
      const rest = Object.fromEntries(Object.entries(samples()[name]).filter(([key]) => key !== "registrationId"));
      expect(refused(name, rest)).toBe(true);
      for (const id of ["", " reg-1", "reg-1 ", "-reg", "r".repeat(161), "reg/1", 7, null]) expect(refused(name, { ...samples()[name], registrationId: id }), `${name} ${String(id)}`).toBe(true);
      expect(accepted(name, { ...samples()[name], registrationId: "r".repeat(160) })).toBe(true);
    }
    for (const name of ["claim.renew", "claim.release", "claim.force_release"] as const) {
      expect(refused(name, { registrationId: R })).toBe(true);
      for (const id of ["", C.toUpperCase(), ` ${C}`, "0b6f3f8e-6c1a-1d2e-9f00-1a2b3c4d5e6f", "0b6f3f8e6c1a4d2e9f001a2b3c4d5e6f", "not-a-uuid", 1]) {
        expect(refused(name, { registrationId: R, claimId: id }), `${name} ${String(id)}`).toBe(true);
      }
    }
    expect(isClaimId(C)).toBe(true);
  });

  it("bounds the worktree path and keeps it exact", () => {
    const at = (worktreePath: unknown) => ({ registrationId: R, worktreePath });
    expect(input("claim.acquire", at("/")).worktreePath).toBe("/");
    expect(input("claim.acquire", at(`/${"a".repeat(CLAIM_WORKTREE_PATH_MAX_LENGTH - 1)}`)).worktreePath).toHaveLength(2048);
    expect(input("claim.acquire", at("/with space /é")).worktreePath).toBe("/with space /é");
    for (const path of ["", `/${"a".repeat(CLAIM_WORKTREE_PATH_MAX_LENGTH)}`, "relative/path", " /leading", "/line\nfeed", "/nul\u0000", "/del\u007f", "/c1\u0085", "/lone\ud800", 1, null]) {
      expect(refused("claim.acquire", at(path)), JSON.stringify(path)).toBe(true);
    }
    expect(refused("claim.acquire", { registrationId: R })).toBe(true);
  });

  // Predicate tests: the shared predicates alone. Each consumer runs the same boundary values in its own test (the result decoder
  // in claim-results.test.ts, the resolver in sqlite-resolver.claims.test.ts, the handler in claims.test.ts), so removing a
  // check from a consumer fails there.
  it("predicate isClaimWorktreePath: the path rule at its boundaries", () => {
    for (const path of ["/", `/${"a".repeat(CLAIM_WORKTREE_PATH_MAX_LENGTH - 1)}`, "/with space /é"]) expect(isClaimWorktreePath(path), path).toBe(true);
    for (const path of ["", `/${"a".repeat(CLAIM_WORKTREE_PATH_MAX_LENGTH)}`, "relative", "/tab\there", "/del\u007f", "/c1\u009f", "/lone\udc00", 1, null]) {
      expect(isClaimWorktreePath(path), JSON.stringify(path)).toBe(false);
    }
  });

  it("predicate isClaimInstant: the claim time domain at its boundaries", () => {
    expect(new Date(CLAIM_INSTANT_MAX_MS).toISOString()).toBe("9999-12-31T23:59:59.999Z");
    expect(new Date(CLAIM_INSTANT_MAX_MS + 1).toISOString()).toHaveLength(27);
    for (const value of [0, 1, CLAIM_INSTANT_MAX_MS]) expect(isClaimInstant(value), String(value)).toBe(true);
    for (const value of [-1, CLAIM_INSTANT_MAX_MS + 1, Number.MAX_SAFE_INTEGER, 1.5, Number.NaN, "1", null]) expect(isClaimInstant(value), String(value)).toBe(false);
  });

  it("trims and bounds the optional reason", () => {
    const at = (reason: unknown) => ({ ...samples()["claim.acquire"], reason });
    expect(input("claim.acquire", at("r".repeat(CLAIM_REASON_MAX_LENGTH))).reason).toHaveLength(240);
    expect(input("claim.acquire", at(`  ${"r".repeat(CLAIM_REASON_MAX_LENGTH)}  `)).reason).toHaveLength(240);
    for (const reason of ["", "   ", "r".repeat(CLAIM_REASON_MAX_LENGTH + 1), "two\nlines", "tab\there", null, 1]) expect(refused("claim.acquire", at(reason)), JSON.stringify(reason)).toBe(true);
  });

  it("takes the expected mapping version as a positive safe integer", () => {
    const at = (expectedMappingVersion: unknown) => ({ ...samples()["claim.acquire"], expectedMappingVersion });
    expect(input("claim.acquire", at(Number.MAX_SAFE_INTEGER)).expectedMappingVersion).toBe(Number.MAX_SAFE_INTEGER);
    for (const version of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1", null]) expect(refused("claim.acquire", at(version)), String(version)).toBe(true);
  });

  it("copies the raw input once, flat and bounded, before any schema sees it", () => {
    for (const raw of [null, undefined, "x", 1, [], [samples()["claim.release"]], new Date(0)]) expect(refused("claim.release", raw)).toBe(true);
    // Nested values, accessors, symbols, inherited and non-enumerable fields are refused.
    expect(refused("claim.release", { ...samples()["claim.release"], extra: { nested: true } })).toBe(true);
    const getter = { registrationId: R, get claimId() { return C; } };
    expect(refused("claim.release", getter)).toBe(true);
    expect(refused("claim.release", { ...samples()["claim.release"], [Symbol("s")]: 1 })).toBe(true);
    const inherited = Object.create({ claimId: C }) as Record<string, unknown>;
    inherited.registrationId = R;
    expect(refused("claim.release", inherited)).toBe(true);
    const hidden = { registrationId: R };
    Object.defineProperty(hidden, "claimId", { value: C, enumerable: false });
    expect(refused("claim.release", hidden)).toBe(true);
    expect(refused("claim.release", JSON.parse(`{"registrationId":"${R}","claimId":"${C}","__proto__":{}}`))).toBe(true);
    class Shaped { registrationId = R; claimId = C; }
    expect(refused("claim.release", new Shaped())).toBe(true);
    // A null-prototype record is plain data.
    expect(accepted("claim.release", Object.assign(Object.create(null) as object, samples()["claim.release"]))).toBe(true);
    // Key and text budgets.
    const many: Record<string, unknown> = { ...samples()["claim.acquire"] };
    for (let index = Object.keys(many).length; index <= CLAIM_INPUT_MAX_KEYS; index++) many[`k${index}`] = 1;
    expect(refused("claim.acquire", many)).toBe(true);
    expect(refused("claim.acquire", { ...samples()["claim.acquire"], reason: "r".repeat(CLAIM_INPUT_MAX_TEXT_UNITS) })).toBe(true);
  });

  it("returns fresh plain JSON data that a later change to the raw input cannot reach", () => {
    const raw = { ...samples()["claim.acquire"], reason: "review" };
    const parsed = input("claim.acquire", raw);
    raw.reason = "changed";
    expect(parsed.reason).toBe("review");
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
    expect(Object.keys(parsed)).not.toContain("expectedMappingVersion");
    // Parsing a parsed input again is the identity: the CLI and the decoder re-parse what they sent.
    expect(input("claim.acquire", parsed)).toEqual(parsed);
  });
});
