import { describe, expect, it } from "vitest";
import { copyBinding, copySession, sameBinding, sameSession, type CoordinationSessionRef } from "./coordination-binding";
import { credentialSession, localOperatorSession } from "./operations-fixture";

/**
 * Generations of a coordination session reference (authorization contract,
 * "Coordination authority"): the session generation starts at one, so it is a
 * positive safe integer on both binding branches. The credential generation
 * and the policy generation are non-negative: zero is valid when the verifier
 * or the policy answers it. These copies run without any store reader.
 */
const credential = (generation: number, credentialGeneration = 1) =>
  credentialSession("s-1", "agent_token", "c-1", { generation, credentialGeneration });
const operator = (generation: number, policyGeneration = 0) =>
  localOperatorSession("s-unix", { generation, policyGeneration });

describe("session generation", () => {
  it("accepts every positive safe session generation on both branches", () => {
    for (const generation of [1, 2, 7, Number.MAX_SAFE_INTEGER]) {
      for (const session of [credential(generation), operator(generation)]) {
        const copy = copySession(session);
        expect(copy).toEqual(session);
        expect(Object.isFrozen(copy)).toBe(true);
        expect(Object.isFrozen(copy!.binding)).toBe(true);
        expect(sameSession(session, copySession(session)!)).toBe(true);
      }
    }
  });

  it("refuses zero and every other non-positive or non-integer session generation on both branches", () => {
    for (const generation of [0, -0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, Number.POSITIVE_INFINITY, "1", null, undefined, 1n]) {
      for (const base of [credential(1), operator(1)]) {
        const forged = { id: base.id, generation, binding: base.binding } as unknown as CoordinationSessionRef;
        expect(copySession(forged)).toBeUndefined();
      }
    }
  });

  it("never matches a zero-generation reference, not even an identical one", () => {
    for (const forged of [credential(0), operator(0), credential(0, 0), operator(0, 0)]) {
      expect(copySession(forged)).toBeUndefined();
      expect(sameSession(forged, forged)).toBe(false);
      expect(sameSession(forged, { ...forged, binding: { ...forged.binding } })).toBe(false);
      expect(sameSession(forged, { ...forged, generation: 1 })).toBe(false);
      expect(sameSession({ ...forged, generation: 1 }, forged)).toBe(false);
      expect(sameSession(forged, null)).toBe(false);
      expect(sameSession(null, forged)).toBe(false);
    }
  });

  it("tells sessions with differing valid generations apart", () => {
    expect(sameSession(credential(1), credential(2))).toBe(false);
    expect(sameSession(operator(1), operator(Number.MAX_SAFE_INTEGER))).toBe(false);
    expect(sameSession(credential(3), credential(3))).toBe(true);
    expect(sameSession(operator(3), operator(3))).toBe(true);
  });
});

describe("credential and policy generations", () => {
  it("keeps zero valid for a credential generation and a policy generation", () => {
    for (const session of [credential(1, 0), operator(1, 0), credential(2, 0), operator(5, 0)]) {
      expect(copySession(session)).toEqual(session);
      expect(copyBinding(session.binding)).toEqual(session.binding);
      expect(sameBinding(session.binding, { ...session.binding })).toBe(true);
      expect(sameSession(session, { ...session, binding: { ...session.binding } })).toBe(true);
    }
  });

  it("still tells zero apart from another credential or policy generation", () => {
    expect(sameSession(credential(1, 0), credential(1, 1))).toBe(false);
    expect(sameSession(operator(1, 0), operator(1, 1))).toBe(false);
    expect(sameBinding(credential(1, 0).binding, credential(1, 1).binding)).toBe(false);
    expect(sameBinding(operator(1, 0).binding, operator(1, 1).binding)).toBe(false);
  });

  it("refuses negative and non-integer credential and policy generations", () => {
    for (const generation of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, "0", null]) {
      const bindings = [
        { ...credential(1).binding, generation },
        { ...operator(1).binding, policyGeneration: generation },
      ];
      for (const binding of bindings) {
        expect(copyBinding(binding)).toBeUndefined();
        expect(copySession({ id: "s-1", generation: 1, binding })).toBeUndefined();
        expect(sameBinding(binding as never, binding as never)).toBe(false);
      }
    }
  });
});
