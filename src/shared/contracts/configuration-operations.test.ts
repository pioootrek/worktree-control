import { describe, expect, it } from "vitest";
import {
  configurationMutationIds, configurationOperationIds, configurationSchemas, isConfigurationOperationId,
  parseConfigurationInput, type ConfigurationInput, type ConfigurationOperationId,
} from "./configuration-operations";

const target = { registrationId: "reg-1" };
const named = { ...target, name: "dev" };
const names = { variableNames: ["APP_URL", "TOKEN"] };
const patch = { values: { APP_URL: "", TOKEN: null } };
const timeout = { ...target, worktreePath: "/repo/main", presetId: "node:test", timeoutMs: null, expectedRevision: 0 };
const inputs = {
  "config.read": target,
  "config.environment_values_read": target,
  "config.tls_set": { ...target, mode: "off", keyPath: null, certPath: null, caPath: null },
  "config.environment_structure_set": { ...target, ...names },
  "config.environment_values_set": { ...target, ...patch },
  "profile.list": target,
  "profile.values_read": named,
  "profile.structure_save": { ...named, ...names },
  "profile.values_set": { ...named, ...patch },
  "profile.delete": named,
  "profile.select": { ...named, expectedRevision: 0 },
  "preset.timeout_set": timeout,
  "test_profile.list": target,
  "test_profile.values_read": named,
  "test_profile.structure_save": {
    ...named, ...names, mode: "inherit-server-profile", serverProfile: "local", nodeEnv: "test", requiredVariables: ["PATH"],
  },
  "test_profile.values_set": { ...named, ...patch },
  "test_profile.delete": named,
  "test_preset.assign_profile": { ...target, presetId: "node:test", name: null },
  "test_preset.list": target,
} satisfies { [N in ConfigurationOperationId]: ConfigurationInput<N> };

function refused(id: ConfigurationOperationId, raw: unknown) {
  expect(() => parseConfigurationInput(id, raw), id).toThrowError(/^invalid_configuration_input$/);
}

describe("configuration inputs", () => {
  it("accepts exactly the catalogue and refuses authority, idempotency and legacy fields in every input", () => {
    expect(configurationOperationIds).toEqual(Object.keys(inputs));
    expect(configurationMutationIds).toEqual(configurationOperationIds.filter(id => !/(?:read|list)$/.test(id)));
    for (const id of configurationOperationIds) {
      expect(isConfigurationOperationId(id)).toBe(true);
      const parsed = parseConfigurationInput(id, inputs[id]);
      expect(parsed).toStrictEqual(inputs[id]);
      expect(parsed).not.toBe(inputs[id]);
      for (const field of ["projectId", "claimId", "reservationId", "owner", "session", "token", "force", "restart", "idempotencyKey"]) {
        refused(id, { ...inputs[id], [field]: "private" });
      }
      for (const registrationId of [undefined, "", "-reg", " x", "x ", "a/b", "a".repeat(161)]) {
        refused(id, { ...inputs[id], registrationId });
      }
    }
    for (const id of ["godot_web.configure", "test_run.enqueue", "constructor", "toString", "__proto__", null]) {
      expect(isConfigurationOperationId(id)).toBe(false);
      refused(id as ConfigurationOperationId, target);
    }
    expect(Object.isFrozen(configurationSchemas)).toBe(true);
  });

  it("accepts a positive observed mapping only on writes and requires CAS on select and timeout", () => {
    for (const id of configurationOperationIds) {
      const observed = { ...inputs[id], expectedMappingVersion: 1 };
      if (configurationMutationIds.some(mutation => mutation === id)) {
        expect(parseConfigurationInput(id, observed)).toEqual(observed);
        for (const expectedMappingVersion of [0, -1, 0.1, null, "1", Number.MAX_SAFE_INTEGER + 1]) {
          refused(id, { ...observed, expectedMappingVersion });
        }
      } else refused(id, observed);
    }
    for (const id of ["profile.select", "preset.timeout_set", "config.environment_structure_set",
      "config.environment_values_set", "profile.structure_save", "test_profile.structure_save"] as const) {
      for (const expectedRevision of [-1, Number.MAX_SAFE_INTEGER, "0", null, undefined, 0.5]) refused(id, { ...inputs[id], expectedRevision });
      expect(parseConfigurationInput(id, { ...inputs[id], expectedRevision: Number.MAX_SAFE_INTEGER - 1 }).expectedRevision)
        .toBe(Number.MAX_SAFE_INTEGER - 1);
    }
    refused("profile.select", named);
    for (const id of ["profile.values_set", "test_profile.values_set"] as const) {
      refused(id, { ...inputs[id], expectedRevision: 0 });
    }
    refused("preset.timeout_set", { ...target, worktreePath: "/repo", presetId: "node:test", timeoutMs: 1 });
  });

  it("takes an exact path for the timeout and optionally for preset discovery, and validates the preset, timeout and profile grammar", () => {
    refused("config.read", { ...target, worktreePath: "/repo" });
    for (const worktreePath of ["relative", "/bad\n", "/" + "a".repeat(2048), null]) {
      refused("preset.timeout_set", { ...timeout, worktreePath });
      refused("test_preset.list", { ...target, worktreePath });
    }
    expect(parseConfigurationInput("test_preset.list", { ...target, worktreePath: "/repo/main" })).toStrictEqual({ ...target, worktreePath: "/repo/main" });
    for (const presetId of [" node:test", "node:", "other:test", "node:run task", "node:" + "x".repeat(156)]) {
      refused("preset.timeout_set", { ...timeout, presetId });
      refused("test_preset.assign_profile", { ...target, presetId, name: "unit" });
    }
    for (const timeoutMs of [-1, 0, 0.5, 86_400_001]) refused("preset.timeout_set", { ...timeout, timeoutMs });
    expect(parseConfigurationInput("preset.timeout_set", { ...timeout, timeoutMs: 86_400_000 }).timeoutMs).toBe(86_400_000);
    for (const name of ["", " local", "../local", "x".repeat(41), null]) refused("profile.select", { ...target, name, expectedRevision: 1 });
  });

  it("separates structure from literals, preserving empty values and explicit unsets", () => {
    for (const id of ["config.environment_structure_set", "profile.structure_save", "test_profile.structure_save"] as const) {
      refused(id, { ...inputs[id], ...patch });
      for (const variableNames of [
        ["X", "X"], ["1X"], ["A".repeat(129)], ["PATH"], ["NODE_ENV"], ["DYLD_X"], ["__proto__"], ["toJSON"],
        Array.from({ length: 101 }, (_, i) => "K" + i),
      ]) refused(id, { ...inputs[id], variableNames });
      expect(parseConfigurationInput(id, { ...inputs[id], variableNames: [] }).variableNames).toEqual([]);
    }
    for (const id of ["config.environment_values_set", "profile.values_set", "test_profile.values_set"] as const) {
      for (const extra of [names, { mode: "clean" }, { environment: {} }, { requiredVariables: [] }, { nodeEnv: "test" }]) {
        refused(id, { ...inputs[id], ...extra });
      }
      for (const values of [{}, { PORT: null }, { "bad-name": "x" }, { X: 0 }, { X: "a\rb" }, { X: " a" }, { X: "a\0" },
        { X: "a\n" }, { X: "x".repeat(8193) }, { X: "\ud800" }, { X: undefined }]) refused(id, { ...inputs[id], values });
      const parsed = parseConfigurationInput(id, inputs[id]);
      expect(parsed.values).not.toBe(patch.values);
      expect(parsed.values).toStrictEqual({ APP_URL: "", TOKEN: null });
    }
  });

  it("accepts a full patch and refuses a 101st variable", () => {
    const values = Object.fromEntries(Array.from({ length: 100 }, (_, i) => ["_VAR" + i, "x".repeat(8192)]));
    const parsed = parseConfigurationInput("config.environment_values_set", { ...target, values });
    expect(Object.keys(parsed.values)).toHaveLength(100);
    refused("config.environment_values_set", { ...target, values: { ...values, EXTRA: null } });
  });

  it("checks the complete test policy and TLS mode before returning defaults", () => {
    expect(parseConfigurationInput("test_profile.structure_save", { ...named, ...names }))
      .toEqual({ ...named, ...names, mode: "clean", serverProfile: null, requiredVariables: [], nodeEnv: null });
    for (const fields of [{ mode: "clean", serverProfile: "dev" }, { mode: "inherit-server-profile" },
      { nodeEnv: "unknown" }, { requiredVariables: ["X", "X"] }]) {
      refused("test_profile.structure_save", { ...named, ...names, ...fields });
    }
    const custom = { ...target, mode: "custom", keyPath: "/key", certPath: "/cert" };
    expect(parseConfigurationInput("config.tls_set", custom)).toEqual({ ...custom, caPath: null });
    expect(parseConfigurationInput("config.tls_set", { ...target, mode: "off" })).toEqual(inputs["config.tls_set"]);
    for (const changes of [{ keyPath: null }, { certPath: "cert" }, { caPath: "/ca\n" }, { mode: "generated" }]) {
      refused("config.tls_set", { ...custom, ...changes });
    }
  });

  it("only copies own JSON data once, with bounded nesting and generic errors", () => {
    let calls = 0;
    const getter = Object.defineProperty({}, "TOKEN", { enumerable: true, get() { calls++; return "private"; } });
    const proxy = new Proxy({}, { ownKeys() { throw new Error("private"); } });
    for (const values of [getter, proxy, Object.create({ TOKEN: "x" }), { [Symbol()]: "x" }, JSON.parse('{"__proto__":"x"}'),
      Object.defineProperty({}, "TOKEN", { value: "private" })]) refused("profile.values_set", { ...named, values });
    expect(calls).toBe(0);
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    refused("config.read", cycle);
    for (const variableNames of [Array(1), Object.assign(["A"], { extra: true }), Array(513).fill("X")]) {
      refused("config.environment_structure_set", { ...target, variableNames });
    }
  });
});
