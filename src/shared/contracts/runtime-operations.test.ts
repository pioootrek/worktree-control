import { describe, expect, it } from "vitest";
import {
  isRuntimeOperationId, isRuntimeRegistrationId, parseRuntimeInput, runtimeActionOf, runtimeMutationIds, runtimeOperationIds, runtimeSchemas,
  RUNTIME_INPUT_MAX_KEYS, RUNTIME_INPUT_MAX_TEXT_UNITS, RUNTIME_INVALID_INPUT, RUNTIME_METRICS_CURSOR_MAX_LENGTH, RUNTIME_METRICS_DEFAULT_LIMIT,
  type RuntimeOperationId,
} from "./runtime-operations";

const REG = "reg-a1", PATH = "/repo/a/.worktrees/one";
const refused = (id: string, raw: unknown) => {
  try { parseRuntimeInput(id as RuntimeOperationId, raw); } catch (error) {
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(RUNTIME_INVALID_INPUT);
    return true;
  }
  return false;
};

describe("runtime operation inputs (D3-5)", () => {
  it("lists the six operations and five mutations in catalogue order, each with its schema and action", () => {
    expect(runtimeOperationIds).toEqual(["runtime.start", "runtime.restart", "runtime.stop", "runtime.switch", "runtime.force_stop", "runtime.metrics"]);
    expect(runtimeMutationIds).toEqual(runtimeOperationIds.filter(id => id !== "runtime.metrics"));
    expect(Object.keys(runtimeSchemas)).toEqual([...runtimeOperationIds]);
    expect(Object.isFrozen(runtimeOperationIds) && Object.isFrozen(runtimeMutationIds) && Object.isFrozen(runtimeSchemas) && Object.isFrozen(runtimeActionOf)).toBe(true);
    expect(runtimeActionOf).toEqual({ "runtime.start": "start", "runtime.restart": "restart", "runtime.stop": "stop", "runtime.switch": "switch", "runtime.force_stop": "force_stop" });
    for (const id of runtimeOperationIds) expect(isRuntimeOperationId(id)).toBe(true);
    for (const name of ["runtime.launch", "claim.acquire", "toString", "__proto__", 1, null]) expect(isRuntimeOperationId(name)).toBe(false);
  });

  it("parses each operation's exact fields into fresh plain data, with the metrics defaults", () => {
    expect(parseRuntimeInput("runtime.start", { registrationId: REG, worktreePath: PATH })).toEqual({ registrationId: REG, worktreePath: PATH });
    expect(parseRuntimeInput("runtime.switch", { registrationId: REG, worktreePath: PATH, expectedMappingVersion: 3 }))
      .toEqual({ registrationId: REG, worktreePath: PATH, expectedMappingVersion: 3 });
    for (const id of ["runtime.restart", "runtime.stop", "runtime.force_stop"] as const) {
      expect(parseRuntimeInput(id, { registrationId: REG }), id).toEqual({ registrationId: REG });
      expect(Object.keys(parseRuntimeInput(id, { registrationId: REG })), id).toEqual(["registrationId"]);
    }
    expect(parseRuntimeInput("runtime.metrics", {})).toEqual({ limit: RUNTIME_METRICS_DEFAULT_LIMIT, cursor: null });
    expect(parseRuntimeInput("runtime.metrics", { limit: 1, cursor: "next" })).toEqual({ limit: 1, cursor: "next" });
    const raw = { registrationId: REG };
    const parsed = parseRuntimeInput("runtime.stop", raw);
    expect(parsed).not.toBe(raw);
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
  });

  it("refuses every field a claim, an owner or the legacy surface would carry, and each operation's foreign fields", () => {
    for (const field of ["projectId", "operation", "reservationId", "claimId", "owner", "force", "start", "responseMode", "token", "holder", "session"]) {
      for (const id of runtimeMutationIds) expect(refused(id, { registrationId: REG, ...(id === "runtime.start" || id === "runtime.switch" ? { worktreePath: PATH } : {}), [field]: "x" }), `${id} ${field}`).toBe(true);
    }
    // Start and switch need a worktree; restart, stop and force stop take none; metrics takes no registration.
    for (const id of ["runtime.start", "runtime.switch"]) expect(refused(id, { registrationId: REG }), id).toBe(true);
    for (const id of ["runtime.restart", "runtime.stop", "runtime.force_stop"]) expect(refused(id, { registrationId: REG, worktreePath: PATH }), id).toBe(true);
    expect(refused("runtime.metrics", { registrationId: REG })).toBe(true);
    expect(refused("runtime.launch", { registrationId: REG })).toBe(true);
  });

  it("refuses an invalid registration, worktree, mapping version, limit or cursor exactly, untrimmed", () => {
    for (const registrationId of ["", " reg-a1", "reg-a1 ", "-reg", "reg/a", "r".repeat(161), 1, null]) {
      expect(refused("runtime.stop", { registrationId }), String(registrationId)).toBe(true);
      expect(isRuntimeRegistrationId(registrationId)).toBe(false);
    }
    expect(isRuntimeRegistrationId("r".repeat(160))).toBe(true);
    for (const worktreePath of ["", "relative/path", ` ${PATH}`, `${PATH}\n`, 1, null]) expect(refused("runtime.start", { registrationId: REG, worktreePath }), String(worktreePath)).toBe(true);
    for (const expectedMappingVersion of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "3", null]) {
      expect(refused("runtime.restart", { registrationId: REG, expectedMappingVersion }), String(expectedMappingVersion)).toBe(true);
    }
    for (const limit of [0, 101, 1.5, "10", null]) expect(refused("runtime.metrics", { limit }), String(limit)).toBe(true);
    for (const cursor of ["", "x".repeat(RUNTIME_METRICS_CURSOR_MAX_LENGTH + 1), "a\u0000b", 1]) expect(refused("runtime.metrics", { cursor }), JSON.stringify(cursor)).toBe(true);
    expect(parseRuntimeInput("runtime.metrics", { cursor: "x".repeat(RUNTIME_METRICS_CURSOR_MAX_LENGTH) }).cursor).toHaveLength(RUNTIME_METRICS_CURSOR_MAX_LENGTH);
  });

  it("copies only one flat plain object of own enumerable data properties within the raw bounds", () => {
    for (const raw of [null, "reg-a1", [REG], new Map([["registrationId", REG]]), Object.create({ registrationId: REG })]) expect(refused("runtime.stop", raw)).toBe(true);
    const accessor = Object.defineProperty({}, "registrationId", { get: () => REG, enumerable: true });
    const hidden = Object.defineProperty({}, "registrationId", { value: REG, enumerable: false });
    const symbol = { registrationId: REG, [Symbol("x")]: 1 };
    const nested = { registrationId: REG, expectedMappingVersion: { valueOf: () => 3 } };
    const proto = JSON.parse(`{"registrationId":"${REG}","__proto__":{}}`) as unknown;
    for (const raw of [accessor, hidden, symbol, nested, proto]) expect(refused("runtime.stop", raw)).toBe(true);
    // A null-prototype object is accepted.
    expect(parseRuntimeInput("runtime.stop", Object.assign(Object.create(null) as object, { registrationId: REG }))).toEqual({ registrationId: REG });
    // Bounds: keys and text, ill-formed text and non-finite numbers.
    const many = Object.fromEntries(Array.from({ length: RUNTIME_INPUT_MAX_KEYS + 1 }, (_, index) => [`k${index}`, 1]));
    expect(refused("runtime.stop", { ...many, registrationId: REG })).toBe(true);
    expect(refused("runtime.metrics", { cursor: "x".repeat(RUNTIME_INPUT_MAX_TEXT_UNITS) })).toBe(true);
    expect(refused("runtime.start", { registrationId: REG, worktreePath: `${PATH}\uD800` })).toBe(true);
    expect(refused("runtime.restart", { registrationId: REG, expectedMappingVersion: Number.NaN })).toBe(true);
  });
});
