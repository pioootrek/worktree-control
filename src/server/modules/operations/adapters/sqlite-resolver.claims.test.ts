import { describe, expect, it } from "vitest";
import { CLAIM_INSTANT_MAX_MS, CLAIM_WORKTREE_PATH_MAX_LENGTH } from "@/shared/contracts/claims";
import { claimInstanceAddress, claimInstanceRef, claimSlotRef } from "../claim-address";
import { credentialSession } from "../operations-fixture";
import { resolveAll } from "../resolver";
import { CLAIM_INSTANCE_VERSION, SqliteResourceResolver, type ClaimSlotReader, type ProjectDirectoryReader } from "./sqlite-resolver";

/**
 * D3-4a, lead decisions L1 and L3 and amendment 1: the `project_claim` slot
 * and the `claim` instance in the SQLite resolver, over in-memory readers that
 * answer as the step-60 claim slot store's read side does. The store itself
 * is checked against the same answers by its own suite.
 */
const NOW = Date.parse("2026-11-13T12:00:00.000Z");
const PROJECT = "project-a";
const REG = "reg-a1", SIBLING = "reg-a2", LOOSE = "reg-loose";
const C1 = "0b6f3f8e-6c1a-4d2e-9f00-1a2b3c4d5e6f";
const C2 = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const ALICE = credentialSession("session-alice", "provider_session", "provider-alice");
const internal = (reason: string) => expect.objectContaining({ category: "internal", reason });

interface Claim { claimId: string; worktreePath: string; expiresAt: number; holder: unknown }
interface Row { revision: number; claim: Claim | null }

function world() {
  const registrations = new Map<string, string | null>([[REG, PROJECT], [SIBLING, PROJECT], [LOOSE, null]]);
  const calls = { registration: 0, readSlot: 0, readClaim: 0 };
  const directory: ProjectDirectoryReader = {
    registration(id) {
      calls.registration++;
      return registrations.has(id) ? { id, projectId: registrations.get(id) ?? null, incarnation: 1, mappingVersion: 4 } : null;
    },
    project: id => (id === PROJECT ? { id, status: "active" } : null),
    projects: () => [{ id: PROJECT, status: "active" }],
  };
  const rows = new Map<string, Row>();
  /** The store's read side: an instance at or after its expiry has already moved to the empty revision above it. */
  const reader: ClaimSlotReader = {
    readSlot(registrationId, now) {
      calls.readSlot++;
      const row = rows.get(registrationId);
      if (!row) return null;
      const live = row.claim && now < row.claim.expiresAt ? row.claim : null;
      if (row.claim && !live) return { registrationId, version: row.revision + 1, claim: null };
      return { registrationId, version: row.revision, claim: live ? { ...live, registrationId, version: row.revision } : null };
    },
    readClaim(claimId, now) {
      calls.readClaim++;
      for (const [registrationId, row] of rows) {
        if (row.claim?.claimId === claimId && now < row.claim.expiresAt) return { ...row.claim, registrationId, version: row.revision };
      }
      return null;
    },
  };
  const clock = { now: NOW };
  const resolver = new SqliteResourceResolver(directory, { reader, now: () => clock.now });
  const hold = (registrationId: string, claim: Partial<Claim> & { claimId: string }, revision = 1) =>
    rows.set(registrationId, { revision, claim: { worktreePath: "/repo/one", expiresAt: NOW + 60_000, holder: ALICE, ...claim } });
  return { registrations, directory, reader, rows, clock, resolver, calls, hold };
}

const slotOf = (registrationId: string) => claimSlotRef(registrationId);
const instanceOf = (registrationId: string, claimId: string) => claimInstanceRef(registrationId, claimId);

describe("claim references", () => {
  it("address the slot by registration and the instance by the exact pair", () => {
    expect(slotOf(REG)).toEqual({ kind: "project_claim", id: REG });
    const ref = instanceOf(REG, C1);
    expect(ref).toEqual({ kind: "claim", id: JSON.stringify([REG, C1]) });
    expect(claimInstanceAddress(ref.id)).toEqual({ registrationId: REG, claimId: C1 });
    for (const encoded of ["", C1, `[${JSON.stringify(REG)}, ${JSON.stringify(C1)}]`, JSON.stringify([REG]), JSON.stringify([REG, C1, "x"]),
      JSON.stringify([REG, C1.toUpperCase()]), JSON.stringify([" reg", C1]), JSON.stringify({ registrationId: REG, claimId: C1 }), "[\"reg-a1\",\"0b6f3f8e-6c1a-4d2e-9f00-1a2b3c4d5e6\\u0066\"]"]) {
      expect(claimInstanceAddress(encoded), encoded).toBeNull();
    }
    expect(() => claimSlotRef("bad id")).toThrow(TypeError);
    expect(() => claimInstanceRef(REG, "not-a-claim")).toThrow(TypeError);
  });
});

describe("SQLite resolver: claim slots and instances", () => {
  it("stays unsupported for both claim kinds without a claim reader, and refuses an invalid one at construction", () => {
    const { directory } = world();
    const plain = new SqliteResourceResolver(directory);
    expect(() => plain.resolve(slotOf(REG))).toThrowError(internal("resource_kind_unsupported"));
    expect(() => plain.resolve(instanceOf(REG, C1))).toThrowError(internal("resource_kind_unsupported"));
    for (const claims of [null, {}, { reader: {}, now: () => NOW }, { reader: { readSlot: () => null }, now: () => NOW }, { reader: { readSlot: () => null, readClaim: () => null } }]) {
      expect(() => new SqliteResourceResolver(directory, claims as never)).toThrow(TypeError);
    }
  });

  it("resolves the slot whenever the registration does: version 0 without a row, the holder of a live claim, null when empty", () => {
    const { resolver, hold, rows } = world();
    expect(resolver.resolve(slotOf(REG))).toEqual({ ref: slotOf(REG), projectId: PROJECT, version: 0, relation: { kind: "claim", holder: null } });
    hold(REG, { claimId: C1 }, 3);
    expect(resolver.resolve(slotOf(REG))).toEqual({ ref: slotOf(REG), projectId: PROJECT, version: 3, relation: { kind: "claim", holder: ALICE } });
    // A released slot keeps its row at the empty revision above.
    rows.set(REG, { revision: 4, claim: null });
    expect(resolver.resolve(slotOf(REG))).toEqual({ ref: slotOf(REG), projectId: PROJECT, version: 4, relation: { kind: "claim", holder: null } });
    // A sibling of the same parent has its own slot.
    expect(resolver.resolve(slotOf(SIBLING))).toMatchObject({ projectId: PROJECT, version: 0, relation: { kind: "claim", holder: null } });
  });

  it("resolves a parentless registration's slot and instance to no project, and a missing registration to null without reading claims", () => {
    const { resolver, hold, calls } = world();
    hold(LOOSE, { claimId: C1 });
    expect(resolver.resolve(slotOf(LOOSE))).toMatchObject({ projectId: null, version: 1 });
    expect(resolver.resolve(instanceOf(LOOSE, C1))).toMatchObject({ projectId: null, version: CLAIM_INSTANCE_VERSION });
    calls.readSlot = 0; calls.readClaim = 0;
    expect(resolver.resolve(slotOf("reg-missing"))).toBeNull();
    expect(resolver.resolve(instanceOf("reg-missing", C1))).toBeNull();
    expect(calls).toMatchObject({ readSlot: 0, readClaim: 0 });
  });

  it("evaluates expiry at its own clock: live strictly before expiresAt, the empty revision above from the exact instant on", () => {
    const { resolver, hold, clock } = world();
    hold(REG, { claimId: C1, expiresAt: NOW + 1000 }, 5);
    clock.now = NOW + 999;
    expect(resolver.resolve(slotOf(REG))).toMatchObject({ version: 5, relation: { holder: ALICE } });
    expect(resolver.resolve(instanceOf(REG, C1))).toEqual({ ref: instanceOf(REG, C1), projectId: PROJECT, version: CLAIM_INSTANCE_VERSION, relation: { kind: "claim", holder: ALICE } });
    clock.now = NOW + 1000;
    expect(resolver.resolve(slotOf(REG))).toEqual({ ref: slotOf(REG), projectId: PROJECT, version: 6, relation: { kind: "claim", holder: null } });
    expect(resolver.resolve(instanceOf(REG, C1))).toBeNull();
    // resolveAll then answers not_found for the instance: the claim no longer exists.
    expect(() => resolveAll(resolver, { slot: slotOf(REG), claim: instanceOf(REG, C1) })).toThrowError(expect.objectContaining({ category: "not_found", reason: "resource_not_found" }));
  });

  it("treats a claim the reader answers past its expiry, of another registration, or under another ID as no instance or as internal", () => {
    const { resolver, hold, reader } = world();
    hold(REG, { claimId: C1 });
    // The pair must match: the claim of REG addressed through its sibling is not that instance.
    expect(resolver.resolve(instanceOf(SIBLING, C1))).toBeNull();
    expect(resolver.resolve(instanceOf(REG, C2))).toBeNull();
    // A reader answering a claim already elapsed at the resolver's clock is not live.
    const stale = new SqliteResourceResolver(world().directory, { reader: { ...reader, readClaim: () => ({ claimId: C1, registrationId: REG, worktreePath: "/w", expiresAt: NOW, holder: ALICE, version: 1 }) }, now: () => NOW });
    expect(stale.resolve(instanceOf(REG, C1))).toBeNull();
    // An answer for another claim ID is a reader fault.
    const wrong = new SqliteResourceResolver(world().directory, { reader: { ...reader, readClaim: () => ({ claimId: C2, registrationId: REG, worktreePath: "/w", expiresAt: NOW + 1, holder: ALICE, version: 1 }) }, now: () => NOW });
    expect(() => wrong.resolve(instanceOf(REG, C1))).toThrowError(internal("invalid_stored_claim"));
  });

  it("refuses every malformed slot answer as internal, never as an empty slot", () => {
    const { directory } = world();
    const live = { claimId: C1, registrationId: REG, worktreePath: "/w", expiresAt: NOW + 1, holder: ALICE, version: 2 };
    const answers: ReadonlyArray<readonly [string, unknown, string]> = [
      ["another registration's slot", { registrationId: SIBLING, version: 2, claim: null }, "invalid_stored_claim_slot"],
      ["negative version", { registrationId: REG, version: -1, claim: null }, "invalid_stored_claim_slot"],
      ["fractional version", { registrationId: REG, version: 1.5, claim: null }, "invalid_stored_claim_slot"],
      ["missing claim field", { registrationId: REG, version: 2 }, "invalid_stored_claim"],
      ["not an object", "slot", "invalid_stored_claim_slot"],
      ["claim of another registration", { registrationId: REG, version: 2, claim: { ...live, registrationId: SIBLING } }, "invalid_stored_claim_slot"],
      ["claim at another version", { registrationId: REG, version: 3, claim: live }, "invalid_stored_claim_slot"],
      ["claim elapsed at the clock", { registrationId: REG, version: 2, claim: { ...live, expiresAt: NOW } }, "invalid_stored_claim_slot"],
      ["legacy holder shape", { registrationId: REG, version: 2, claim: { ...live, holder: { id: "s", generation: 1, credentialId: "c" } } }, "invalid_stored_claim"],
      ["null holder", { registrationId: REG, version: 2, claim: { ...live, holder: null } }, "invalid_stored_claim"],
      ["malformed claim ID", { registrationId: REG, version: 2, claim: { ...live, claimId: "x" } }, "invalid_stored_claim"],
      ["version zero with a claim", { registrationId: REG, version: 0, claim: { ...live, version: 0 } }, "invalid_stored_claim"],
    ];
    for (const [name, answer, reason] of answers) {
      const resolver = new SqliteResourceResolver(directory, { reader: { readSlot: () => answer as never, readClaim: () => null }, now: () => NOW });
      expect(() => resolver.resolve(slotOf(REG)), name).toThrowError(internal(reason));
    }
  });

  it("resolves a reader's claim only when the claim contract can express it, at the contract's exact boundaries", () => {
    const { directory } = world();
    const live = { claimId: C1, registrationId: REG, worktreePath: "/w", expiresAt: NOW + 1, holder: ALICE, version: 2 };
    const over = (claim: Record<string, unknown>, now = NOW) => {
      const reader: ClaimSlotReader = { readSlot: () => ({ registrationId: REG, version: 2, claim }), readClaim: () => claim as never };
      return new SqliteResourceResolver(directory, { reader, now: () => now });
    };
    // Accepted at each edge: the longest path, the latest receipt instant, the contract's ID grammar.
    for (const [name, claim, now] of [
      ["longest path", { ...live, worktreePath: `/${"a".repeat(CLAIM_WORKTREE_PATH_MAX_LENGTH - 1)}` }, NOW],
      ["root path", { ...live, worktreePath: "/" }, NOW],
      ["latest instant", { ...live, expiresAt: CLAIM_INSTANT_MAX_MS }, CLAIM_INSTANT_MAX_MS - 1],
    ] as const) {
      expect(over(claim, now).resolve(slotOf(REG))?.relation, name).toEqual({ kind: "claim", holder: ALICE });
      expect(over(claim, now).resolve(instanceOf(REG, C1))?.relation, name).toEqual({ kind: "claim", holder: ALICE });
    }
    // Refused one step past each edge, whatever the reader answers: internal, never an instance or an empty slot.
    for (const [name, claim, now] of [
      ["path one unit too long", { ...live, worktreePath: `/${"a".repeat(CLAIM_WORKTREE_PATH_MAX_LENGTH)}` }, NOW],
      ["relative path", { ...live, worktreePath: "w" }, NOW],
      ["path with a control character", { ...live, worktreePath: "/w\tx" }, NOW],
      ["path with a C1 control", { ...live, worktreePath: "/w\u0085" }, NOW],
      ["path with DEL", { ...live, worktreePath: "/w\u007f" }, NOW],
      ["path with a lone surrogate", { ...live, worktreePath: "/w\ud800" }, NOW],
      ["empty path", { ...live, worktreePath: "" }, NOW],
      ["expiry past the latest receipt instant", { ...live, expiresAt: CLAIM_INSTANT_MAX_MS + 1 }, NOW],
      ["expiry at the largest safe integer", { ...live, expiresAt: Number.MAX_SAFE_INTEGER }, NOW],
      ["expiry before the epoch", { ...live, expiresAt: -1 }, NOW],
      ["registration outside the grammar", { ...live, registrationId: "reg a1" }, NOW],
      ["registration not text", { ...live, registrationId: 7 }, NOW],
      ["uppercase claim ID", { ...live, claimId: C1.toUpperCase() }, NOW],
    ] as const) {
      expect(() => over(claim, now).resolve(slotOf(REG)), name).toThrowError(internal("invalid_stored_claim"));
      expect(() => over(claim, now).resolve(instanceOf(REG, C1)), name).toThrowError(internal("invalid_stored_claim"));
    }
  });

  it("refuses reader faults, a broken clock and a malformed instance reference as internal", () => {
    const { directory, reader } = world();
    const throwing = new SqliteResourceResolver(directory, { reader: { readSlot: () => { throw new Error("disk /secret"); }, readClaim: () => { throw new Error("disk"); } }, now: () => NOW });
    expect(() => throwing.resolve(slotOf(REG))).toThrowError(internal("claim_slot_read_failed"));
    expect(() => throwing.resolve(instanceOf(REG, C1))).toThrowError(internal("claim_read_failed"));
    const pending = new SqliteResourceResolver(directory, { reader: { readSlot: () => Promise.resolve(null) as never, readClaim: () => Promise.resolve(null) as never }, now: () => NOW });
    expect(() => pending.resolve(slotOf(REG))).toThrowError(internal("resolver_not_synchronous"));
    expect(() => pending.resolve(instanceOf(REG, C1))).toThrowError(internal("resolver_not_synchronous"));
    for (const now of [() => Number.NaN, () => -1, () => 1.5, () => CLAIM_INSTANT_MAX_MS + 1, () => Number.MAX_SAFE_INTEGER, () => { throw new Error("clock"); }]) {
      const broken = new SqliteResourceResolver(directory, { reader, now });
      expect(() => broken.resolve(slotOf(REG))).toThrowError(expect.objectContaining({ category: "internal" }));
    }
    const { resolver } = world();
    for (const id of [C1, REG, JSON.stringify([REG, "x"]), JSON.stringify(["bad id", C1])]) {
      expect(() => resolver.resolve({ kind: "claim", id }), id).toThrowError(internal("invalid_resource_reference"));
    }
  });

  it("reads the clock through the last instant of the claim time domain, and no further", () => {
    const { directory } = world();
    const claim = { claimId: C1, registrationId: REG, worktreePath: "/w", expiresAt: CLAIM_INSTANT_MAX_MS, holder: ALICE, version: 2 };
    const at = (now: number, answer: unknown) => new SqliteResourceResolver(directory, {
      reader: { readSlot: () => ({ registrationId: REG, version: answer === null ? 3 : 2, claim: answer }), readClaim: () => answer as never }, now: () => now,
    });
    // One millisecond before the last instant the claim expiring there is live; at it, it has elapsed; past it the clock is refused.
    expect(at(CLAIM_INSTANT_MAX_MS - 1, claim).resolve(instanceOf(REG, C1))?.relation).toEqual({ kind: "claim", holder: ALICE });
    expect(at(CLAIM_INSTANT_MAX_MS, null).resolve(slotOf(REG))).toMatchObject({ version: 3, relation: { holder: null } });
    expect(at(0, null).resolve(slotOf(REG))).toMatchObject({ version: 3 });
    for (const now of [CLAIM_INSTANT_MAX_MS + 1, -1]) {
      expect(() => at(now, null).resolve(slotOf(REG)), String(now)).toThrowError(internal("invalid_claim_clock"));
      expect(() => at(now, null).resolve(instanceOf(REG, C1)), String(now)).toThrowError(internal("invalid_claim_clock"));
    }
  });

  it("is a pure read: resolving writes nothing and asks only the reader's two lookups", () => {
    const { resolver, hold, rows, clock } = world();
    hold(REG, { claimId: C1, expiresAt: NOW + 10 }, 7);
    clock.now = NOW + 10;
    const before = JSON.stringify([...rows]);
    expect(resolver.resolve(slotOf(REG))).toMatchObject({ version: 8, relation: { holder: null } });
    expect(resolver.resolve(instanceOf(REG, C1))).toBeNull();
    // The elapsed row is not collected by a read: the next writer does that inside its own transaction.
    expect(JSON.stringify([...rows])).toBe(before);
  });
});
