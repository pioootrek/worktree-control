import { describe, expect, it } from "vitest";
import { configurationOperationIds, type ConfigurationOperationId } from "./configuration-operations";
import { decodeConfigurationResult, type ConfigurationResult } from "./configuration-results";

const registrationId = "reg-2";
const receipt = { registrationId, revision: 0 };
const namedReceipt = { ...receipt, name: "dev" };
const changed = { ...namedReceipt, variableNames: ["APP_TOKEN"] };
const values = { APP_TOKEN: "synthetic" };
const profile = { name: "dev", variableNames: ["APP_TOKEN"] };
const testProfile = {
  ...profile, policy: { mode: "clean" as const, serverProfile: null }, nodeEnv: null, requiredVariables: ["PATH"],
};
const profiles = { ...receipt, selectedEnvironmentProfile: "dev", environmentProfiles: [profile] };
const testProfiles = { ...receipt, testEnvironmentProfiles: [testProfile], testPresetProfiles: { "node:test": "dev" } };
const config = {
  ...profiles, ...testProfiles, launchPreset: "node" as const, executable: "pnpm", args: ["dev"],
  tlsMode: "off" as const, tlsKeyPath: null, tlsCertPath: null, tlsCaPath: null, variableNames: profile.variableNames,
  testPresetTimeouts: { "node:test": 500 }, vaultEntries: [{ name: "local", revision: 1 }],
};
const preset = { id: "node:test", timeoutMs: 500, enqueueable: false };
const tree = { worktreePath: "/repo/main", presets: [preset] };
const results = {
  "config.read": config,
  "config.environment_values_read": { ...receipt, values },
  "config.tls_set": receipt,
  "config.environment_structure_set": receipt,
  "config.environment_values_set": changed,
  "profile.list": profiles,
  "profile.values_read": { ...namedReceipt, values },
  "profile.structure_save": namedReceipt,
  "profile.values_set": changed,
  "profile.delete": namedReceipt,
  "profile.select": namedReceipt,
  "preset.timeout_set": receipt,
  "test_profile.list": testProfiles,
  "test_profile.values_read": { ...namedReceipt, values },
  "test_profile.structure_save": namedReceipt,
  "test_profile.values_set": changed,
  "test_profile.delete": namedReceipt,
  "test_preset.assign_profile": receipt,
  "test_preset.list": { registrationId, worktrees: [tree] },
} satisfies { [N in ConfigurationOperationId]: ConfigurationResult<N> };

function refused(id: ConfigurationOperationId, raw: unknown) {
  expect(() => decodeConfigurationResult(id, raw), id).toThrowError(/^malformed_result$/);
}

describe("configuration release DTOs", () => {
  it("checks a closed result for each operation, with literal values confined to value reads", () => {
    for (const id of configurationOperationIds) {
      const result = results[id];
      const decoded = decodeConfigurationResult(id, result);
      expect(decoded, id).toStrictEqual(result);
      expect(decoded).not.toBe(result);
      refused(id, { ...result, registrationId: " invalid" });
      for (const extra of [{ holder: "session" }, { environment: values }, { restartRequired: true }, { claimId: null }]) {
        refused(id, { ...result, ...extra });
      }
      if (!id.endsWith("values_read")) refused(id, { ...result, values });
      else {
        refused(id, { ...result, values: { APP_TOKEN: null } });
        refused(id, { ...result, values: { APP_TOKEN: { literal: "synthetic" } } });
        refused(id, { ...result, variableNames: profile.variableNames });
      }
    }
    refused("constructor" as ConfigurationOperationId, receipt);
    expect(decodeConfigurationResult("profile.values_read", results["profile.values_read"]).values).not.toBe(values);
  });

  it("can describe old profile names and requirements that exceed current input restrictions", () => {
    const old = { ...testProfile, variableNames: ["toJSON", "constructor"], requiredVariables: Array.from({ length: 257 }, (_, i) => "K" + i) };
    const stored = { ...config, testEnvironmentProfiles: [old] };
    expect(decodeConfigurationResult("config.read", stored)).toEqual(stored);
    refused("test_profile.values_set", { ...changed, variableNames: old.variableNames });
  });

  it("requires changed names on every secret-bearing receipt, even for an empty change set", () => {
    for (const id of ["config.environment_values_set", "profile.values_set", "test_profile.values_set"] as const) {
      refused(id, namedReceipt);
      refused(id, { ...changed, revision: -1 });
      refused(id, { ...changed, variableNames: ["X", "X"] });
      refused(id, { ...changed, variableNames: ["KEY=synthetic"] });
      expect(decodeConfigurationResult(id, { ...changed, variableNames: [] }).variableNames).toEqual([]);
    }
    refused("profile.select", { ...namedReceipt, variableNames: [] });
  });

  it("rejects extra fields in structure, policy and Vault entries, and inconsistent wire fields", () => {
    for (const extra of [
      { environmentProfiles: [{ ...profile, values }] },
      { testEnvironmentProfiles: [{ ...testProfile, environment: values }] },
      { testEnvironmentProfiles: [{ ...testProfile, policy: { ...testProfile.policy, values } }] },
      { testEnvironmentProfiles: [{ ...testProfile, policy: { ...testProfile.policy, serverProfile: "dev" } }] },
      { vaultEntries: [{ name: "local", revision: 1, dotenv: "synthetic" }] },
      { testPresetTimeouts: { "node:test": 0 } }, { testPresetProfiles: { "node:test": "bad name" } },
      { tlsMode: "custom" }, { presets: [preset] },
    ]) refused("config.read", { ...config, ...extra });
    refused("profile.list", { ...profiles, environmentProfiles: [{ ...profile, values }] });
    refused("test_profile.list", { ...testProfiles, testEnvironmentProfiles: [{ ...testProfile, values }] });
    expect(decodeConfigurationResult("config.read", { ...config, vaultEntries: null }).vaultEntries).toBeNull();
    const copied = decodeConfigurationResult("config.read", config);
    expect(copied.environmentProfiles[0].variableNames).not.toBe(profile.variableNames);
    expect(copied.testEnvironmentProfiles[0].policy).not.toBe(testProfile.policy);
  });

  it("keeps discovery advisory and bounded across worktrees, including UTF-8 bytes", () => {
    const discovery = (worktrees: unknown[]) => ({ registrationId, worktrees });
    for (const extra of [{ command: "pnpm" }, { args: [] }, { profile: "dev" }, { values }, { enqueueable: 1 }]) {
      refused("test_preset.list", discovery([{ ...tree, presets: [{ ...preset, ...extra }] }]));
    }
    refused("test_preset.list", discovery([{ ...tree, presets: [{ id: "node:test", timeoutMs: 1 }] }]));
    refused("test_preset.list", discovery([{ ...tree, worktreePath: "relative" }]));
    const worktrees = Array.from({ length: 64 }, (_, i) => ({
      worktreePath: "/repo/" + i, presets: Array.from({ length: 4 }, (_, j) => ({ ...preset, id: "node:test" + j, enqueueable: true })),
    }));
    expect(decodeConfigurationResult("test_preset.list", discovery(worktrees)).worktrees).toHaveLength(64);
    refused("test_preset.list", discovery([...worktrees, { ...tree, presets: [] }]));
    worktrees[0].presets.push(preset);
    refused("test_preset.list", discovery(worktrees));
    const large = discovery(Array.from({ length: 32 }, (_, i) => ({ worktreePath: "/" + i + "界".repeat(900), presets: [] })));
    expect(JSON.stringify(large).length).toBeLessThan(64 * 1024);
    refused("test_preset.list", large);
  });

  it("refuses exotic nested data without invoking accessors or forwarding private exception messages", () => {
    let calls = 0;
    const accessor = Object.defineProperty({}, "APP_TOKEN", { enumerable: true, get() { calls++; return "synthetic"; } });
    const proxy = new Proxy({}, { ownKeys() { throw new Error("synthetic"); } });
    for (const data of [accessor, proxy, Object.create(values), Object.defineProperty({}, "hidden", { value: "private" }),
      { [Symbol("private")]: "x" }, JSON.parse('{"__proto__":"x"}')]) {
      refused("profile.values_read", { ...namedReceipt, values: data });
    }
    expect(calls).toBe(0);
    refused("config.read", { ...config, args: Array(1) });
    refused("config.read", { ...config, executable: "x".repeat(1024 * 1024) });
  });
});
