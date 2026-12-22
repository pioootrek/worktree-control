import { describe, expect, it } from "vitest";
import { CLAIM_INSTANT_MAX_MS } from "@/shared/contracts/claims";
import { claimInstanceRef, claimSlotRef } from "../claim-address";
import { credentialSession } from "../operations-fixture";
import { resolveAll, type ResolutionTime } from "../resolver";
import { SqliteResourceResolver, type ClaimSlotReader, type ProjectDirectoryReader } from "./sqlite-resolver";

/**
 * D3-5: the runner's phase time reaches the claim reads. A resolution given
 * `at` reads the claim slot and the claim instance at `at.now`, never at the
 * resolver's own clock, so a phase evaluates expiry at the one sample its
 * decision used; without `at` the resolver's clock still applies.
 */
const NOW = Date.parse("2026-11-13T12:00:00.000Z");
const PROJECT = "project-a", REG = "reg-a1";
const CLAIM = "0b6f3f8e-6c1a-4d2e-9f00-1a2b3c4d5e6f";
const ALICE = credentialSession("session-alice", "provider_session", "provider-alice");
const EXPIRES = NOW + 60_000;

function world() {
  const directory: ProjectDirectoryReader = {
    registration: id => (id === REG ? { id, projectId: PROJECT, incarnation: 1, mappingVersion: 4 } : null),
    project: id => (id === PROJECT ? { id, status: "active" } : null),
    projects: () => [{ id: PROJECT, status: "active" }],
  };
  const seen: { slot: number[]; claim: number[] } = { slot: [], claim: [] };
  const claim = { claimId: CLAIM, registrationId: REG, worktreePath: "/repo/one", expiresAt: EXPIRES, holder: ALICE, version: 3 };
  const reader: ClaimSlotReader = {
    readSlot(registrationId, now) {
      seen.slot.push(now);
      return now < EXPIRES ? { registrationId, version: 3, claim } : { registrationId, version: 4, claim: null };
    },
    readClaim(_claimId, now) {
      seen.claim.push(now);
      return now < EXPIRES ? claim : null;
    },
  };
  const clock = { now: NOW };
  const resolver = new SqliteResourceResolver(directory, { reader, now: () => clock.now });
  return { resolver, seen, clock };
}

const failure = (body: () => unknown): unknown => {
  try { body(); } catch (error) { return error; }
  throw new Error("expected a failure");
};

describe("SQLite resolver: the phase time of claim reads (D3-5)", () => {
  it("reads the slot and the instance at the given phase time, and at its own clock without one", () => {
    const { resolver, seen } = world();
    expect(resolver.resolve(claimSlotRef(REG))).toMatchObject({ version: 3, relation: { kind: "claim", holder: ALICE } });
    expect(resolver.resolve(claimSlotRef(REG), { now: EXPIRES })).toMatchObject({ version: 4, relation: { kind: "claim", holder: null } });
    expect(resolver.resolve(claimInstanceRef(REG, CLAIM), { now: EXPIRES - 1 })).toMatchObject({ projectId: PROJECT, relation: { holder: ALICE } });
    expect(resolver.resolve(claimInstanceRef(REG, CLAIM), { now: EXPIRES })).toBeNull();
    expect(seen).toEqual({ slot: [NOW, EXPIRES], claim: [EXPIRES - 1, EXPIRES] });
  });

  it("passes one phase time through resolveAll to every claim lookup of the resolution", () => {
    const { resolver, seen, clock } = world();
    clock.now = NOW + 1;
    const resolved = resolveAll(resolver, { slot: claimSlotRef(REG), claim: claimInstanceRef(REG, CLAIM) }, { now: NOW + 7 });
    expect(resolved.slot).toMatchObject({ version: 3 });
    expect(seen).toEqual({ slot: [NOW + 7], claim: [NOW + 7] });
    // Without a phase time, the resolver's clock.
    resolveAll(resolver, { slot: claimSlotRef(REG) });
    expect(seen.slot).toEqual([NOW + 7, NOW + 1]);
  });

  it("refuses a phase time outside the claim time domain, and resolveAll one that is not a number, as internal", () => {
    const { resolver, seen } = world();
    for (const now of [Number.NaN, -1, 1.5, CLAIM_INSTANT_MAX_MS + 1, Number.POSITIVE_INFINITY]) {
      expect(failure(() => resolver.resolve(claimSlotRef(REG), { now })), String(now)).toMatchObject({ category: "internal", reason: "invalid_claim_clock" });
    }
    for (const at of [{ now: "1" }, {}, null] as unknown as ResolutionTime[]) {
      expect(failure(() => resolveAll(resolver, { slot: claimSlotRef(REG) }, at)), JSON.stringify(at)).toMatchObject({ category: "internal", reason: "invalid_phase_time" });
    }
    expect(seen.slot).toEqual([]);
  });
});
