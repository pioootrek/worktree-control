// test-tier: heavy (durable SQLite stores and reopen)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigurationRefusal } from "@/server/modules/environments";
import { ownedFixtureDatabase } from "@/server/unmanaged-sqlite-fixture";
import type { ConfigurationRequest } from "@/shared/contracts/configuration-operations";
import { SqliteStateStore } from "./sqlite-state-store";
import { addRegistration } from "../../../../tests/support/stored-state";

const secret = "PRIVATE-LITERAL-6127";
let store: SqliteStateStore;
let root: string;
afterEach(() => {
  store?.close();
  if (root) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  root = mkdtempSync(join(tmpdir(), "configuration-"));
  const path = join(root, "store.sqlite3");
  store = new SqliteStateStore(path);
  const { id: registrationId } = addRegistration(store, { name: "Synthetic", repositoryPath: "/code/demo",
    port: 3123, executable: "pnpm", args: ["dev"] });
  const db = () => ownedFixtureDatabase(store);
  const commit = vi.fn(() => { expect(db().inTransaction).toBe(false); });
  const write = (request: ConfigurationRequest) => store.writeConfiguration(request, "fixture", commit);
  const read = (request: ConfigurationRequest) => store.readConfiguration(request);
  const reopen = () => { store.close(); store = new SqliteStateStore(path); };
  return { registrationId, db, commit, write, read, reopen };
}

describe("configuration on the owned SQLite connection", () => {
  it("refuses a profile that would make the aggregate structure unreadable before commit", () => {
    const { registrationId, db, commit, write, read } = fixture();
    const variableNames = Array.from({ length: 100 }, (_, i) => "K" + String(i).padStart(127, "0"));
    const environment = Object.fromEntries(variableNames.map(key => [key, null]));
    const profiles = Array.from({ length: 81 }, (_, i) => ({ name: "dev" + i, environment }));
    db().prepare("UPDATE projects SET environment_profiles_json=? WHERE id=?")
      .run(JSON.stringify([{ name: "default", environment: {} }, ...profiles]), registrationId);
    expect(() => write({ operation: "profile.structure_save", input: { registrationId, name: "next", variableNames } }))
      .toThrow("configuration_limit");
    expect(commit).not.toHaveBeenCalled();
    expect(read({ operation: "config.read", input: { registrationId } })).toMatchObject({ revision: 0 });
    db().prepare("UPDATE projects SET environment_profiles_json=? WHERE id=?")
      .run(JSON.stringify([{ name: "default", environment: {} }, ...profiles, { name: "old1", environment }, { name: "old2", environment }]), registrationId);
    for (const name of ["old1", "old2"]) write({ operation: "profile.delete", input: { registrationId, name } });
    expect(read({ operation: "config.read", input: { registrationId } })).toMatchObject({ revision: 2 });
  });

  it("reads legacy assignments and lets operators remove them without creating new ones", () => {
    const { registrationId, db, commit, write, read } = fixture();
    db().prepare("UPDATE projects SET test_preset_profiles_json=? WHERE id=?")
      .run(JSON.stringify({ "custom-x": "unit", toJSON: "unit" }), registrationId);
    for (const operation of ["config.read", "test_profile.list"] as const) {
      expect(read({ operation, input: { registrationId } })).toMatchObject({ testPresetProfiles: { "custom-x": "unit" } });
    }
    const assign = (presetId: string, name: string | null) => write({ operation: "test_preset.assign_profile", input: { registrationId, presetId, name } });
    expect(() => assign("custom-x", "unit")).toThrow("invalid_configuration_input");
    expect(commit).not.toHaveBeenCalled();
    assign("custom-x", null);
    assign("toJSON", null);
    expect(store.getProject(registrationId)?.testPresetProfiles).toEqual({});
  });

  it("preserves literals for retained names, separates unset from empty through reopen and never copies a value into structure or audit", () => {
    const { registrationId, db, write, read, reopen } = fixture();
    const input = { registrationId };
    write({ operation: "config.environment_structure_set", input: { ...input, variableNames: ["DROP", "EMPTY", "KEEP"] } });
    expect(write({ operation: "config.environment_values_set", input: { ...input, values: { KEEP: secret, EMPTY: "", DROP: "old" } } }))
      .toEqual({ registrationId, revision: 2, name: "default", variableNames: ["DROP", "EMPTY", "KEEP"] });
    write({ operation: "profile.structure_save", input: { ...input, name: "default", variableNames: ["KEEP", "EMPTY", "NEW"] } });
    reopen();
    expect(read({ operation: "config.environment_values_read", input })).toEqual({ ...input, revision: 3, values: { KEEP: secret, EMPTY: "" } });
    expect(read({ operation: "profile.list", input })).toEqual({ ...input, revision: 3, selectedEnvironmentProfile: "default",
      environmentProfiles: [{ name: "default", variableNames: ["EMPTY", "KEEP", "NEW"] }] });
    expect(store.getProject(registrationId)?.environment).toEqual({ KEEP: secret, EMPTY: "" });
    expect(store.getProject(registrationId)?.environmentProfiles).toEqual([{ name: "default", environment: { KEEP: secret, EMPTY: "" } }]);
    expect(write({ operation: "profile.values_set", input: { ...input, name: "default", values: { EMPTY: null, NEW: "" } } }))
      .toEqual({ ...input, revision: 4, name: "default", variableNames: ["EMPTY", "NEW"] });
    reopen();
    expect(read({ operation: "profile.values_read", input: { ...input, name: "default" } }))
      .toEqual({ ...input, revision: 4, name: "default", values: { KEEP: secret, NEW: "" } });
    const config = read({ operation: "config.read", input });
    expect(config).toMatchObject({ ...input, revision: 4, variableNames: ["EMPTY", "KEEP", "NEW"], vaultEntries: [] });
    expect(JSON.stringify(config)).not.toContain(secret);
    const events = db().prepare("SELECT * FROM audit_events WHERE event_type <> 'project.created'").all();
    expect(events).toHaveLength(4);
    expect(JSON.stringify(events)).not.toContain(secret);
  });

  it("keeps test policy and assignments independent of values, and protects dependencies until detached", () => {
    const { registrationId, write, read, commit, reopen } = fixture();
    const dev = { registrationId, name: "dev" };
    const test = { registrationId, name: "ci" };
    const assignment = { ...test, presetId: "node:check" };
    const settings = { ...test, mode: "inherit-server-profile" as const, serverProfile: "dev", nodeEnv: "test" as const, requiredVariables: ["KEY"] };
    expect(() => write({ operation: "test_profile.structure_save", input: { ...settings, variableNames: [] } })).toThrow("profile_not_found");
    expect(() => write({ operation: "test_preset.assign_profile", input: assignment })).toThrow("profile_not_found");
    expect(commit).not.toHaveBeenCalled();
    write({ operation: "profile.structure_save", input: { ...dev, variableNames: [] } });
    write({ operation: "test_profile.structure_save", input: { ...settings, variableNames: ["KEY"] } });
    write({ operation: "test_preset.assign_profile", input: assignment });
    expect(write({ operation: "test_profile.values_set", input: { ...test, values: { KEY: secret } } }))
      .toEqual({ ...test, revision: 4, variableNames: ["KEY"] });
    write({ operation: "test_profile.structure_save", input: { ...settings, variableNames: ["KEY", "OPTIONAL"] } });
    reopen();
    const listing = read({ operation: "test_profile.list", input: { registrationId } });
    expect(listing).toMatchObject({ revision: 5, testPresetProfiles: { "node:check": "ci" },
      testEnvironmentProfiles: expect.arrayContaining([{ name: "ci", policy: { mode: settings.mode, serverProfile: "dev" },
        nodeEnv: "test", requiredVariables: ["KEY"], variableNames: ["KEY", "OPTIONAL"] }]) });
    expect(JSON.stringify(listing)).not.toContain(secret);
    expect(read({ operation: "test_profile.values_read", input: test })).toEqual({ ...test, revision: 5, values: { KEY: secret } });
    expect(store.getProject(registrationId)?.testEnvironmentProfiles.find(p => p.name === "ci")?.environment).toEqual({ KEY: secret });
    expect(() => write({ operation: "profile.delete", input: dev })).toThrow("profile_in_use");
    expect(() => write({ operation: "test_profile.delete", input: test })).toThrow("profile_in_use");
    expect(() => write({ operation: "test_profile.delete", input: { registrationId, name: "unit" } })).toThrow("built_in_profile");
    expect(commit).toHaveBeenCalledTimes(5);
    write({ operation: "test_preset.assign_profile", input: { ...assignment, name: null } });
    write({ operation: "test_profile.delete", input: test });
    write({ operation: "profile.delete", input: dev });
    expect(store.getProject(registrationId)?.testPresetProfiles).toEqual({});
  });

  it("rejects invalid patches, reserved names, stale revisions and missing profiles before commit", () => {
    const { registrationId, commit, write } = fixture();
    const input = { registrationId, name: "stage" };
    write({ operation: "profile.structure_save", input: { ...input, variableNames: ["TOKEN", "EMPTY"] } });
    write({ operation: "profile.values_set", input: { ...input, values: { TOKEN: secret } } });
    expect(store.getProject(registrationId)?.environment).toEqual({});
    expect(() => write({ operation: "profile.select", input: { ...input, expectedRevision: 1 } })).toThrow("revision_conflict");
    expect(() => write({ operation: "profile.values_set", input: { ...input, values: { TOKEN: "discard", UNKNOWN: secret } } })).toThrow("unknown_variable");
    expect(() => write({ operation: "profile.values_set", input: { registrationId, name: "absent", values: { TOKEN: secret } } })).toThrow("profile_not_found");
    expect(() => write({ operation: "config.environment_structure_set", input: { registrationId, variableNames: ["DYLD_TEST"] } })).toThrow(ConfigurationRefusal);
    expect(() => write({ operation: "profile.structure_save", input: { ...input, variableNames: [], expectedMappingVersion: 999 } })).toThrow("mapping_version_conflict");
    expect(commit).toHaveBeenCalledTimes(2);
    expect(write({ operation: "profile.select", input: { ...input, expectedRevision: 2 } })).toEqual({ ...input, revision: 3 });
    expect(write({ operation: "profile.select", input: { ...input, expectedRevision: 3 } })).toEqual({ ...input, revision: 3 });
    expect(() => write({ operation: "profile.delete", input })).toThrow("protected_profile");
    expect(commit).toHaveBeenCalledTimes(4);
    expect(store.getProject(registrationId)?.environment).toEqual({ TOKEN: secret });
  });

  it("enforces the override budget and CAS without blocking replacement or reset", () => {
    const { registrationId, commit, db, write } = fixture();
    const full = Object.fromEntries(Array.from({ length: 256 }, (_, i) => [`node:test-${i}`, 1000]));
    db().prepare("UPDATE projects SET test_preset_timeouts_json=? WHERE id=?").run(JSON.stringify(full), registrationId);
    const input = { registrationId, worktreePath: "/code/demo", expectedRevision: 0, presetId: "node:test", timeoutMs: 2000 };
    expect(() => write({ operation: "preset.timeout_set", input })).toThrow("override_limit");
    expect(commit).not.toHaveBeenCalled();
    const existing = { ...input, presetId: "node:test-0" };
    expect(write({ operation: "preset.timeout_set", input: existing })).toEqual({ registrationId, revision: 1 });
    expect(() => write({ operation: "preset.timeout_set", input: existing })).toThrow("revision_conflict");
    expect(write({ operation: "preset.timeout_set", input: { ...existing, expectedRevision: 1, timeoutMs: null } })).toEqual({ registrationId, revision: 2 });
    expect(write({ operation: "preset.timeout_set", input: { ...existing, expectedRevision: 2, timeoutMs: null } })).toEqual({ registrationId, revision: 2 });
    expect(store.getProject(registrationId)?.testPresetTimeouts).not.toHaveProperty("node:test-0");
    expect(commit).toHaveBeenCalledTimes(3);
  });

  it("stores the resolved launch only after a synchronous commit and rolls back on audit failure", () => {
    const { registrationId, commit, db, write } = fixture();
    const request = { operation: "config.tls_set" as const, input: { registrationId, mode: "generated" as const,
      keyPath: null, certPath: null, caPath: null } };
    const launch = { tlsMode: "generated" as const, tlsKeyPath: null, tlsCertPath: null, tlsCaPath: null,
      executable: "pnpm", args: ["dev", "--experimental-https"] };
    expect(() => write(request)).toThrow("invalid_tls_launch");
    expect(commit).not.toHaveBeenCalled();
    expect(() => store.writeConfiguration(request, "fixture", () => { throw new Error("denied"); }, launch)).toThrow("denied");
    expect(() => store.writeConfiguration(request, "fixture", async () => {}, launch)).toThrow("synchronous");
    expect(store.getProjectConfigurationRevision(registrationId)).toBe(0);
    db().exec("CREATE TRIGGER fail_config BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT,'audit failure'); END");
    expect(() => store.writeConfiguration(request, "fixture", commit, launch)).toThrow("audit failure");
    expect(store.getProjectConfigurationRevision(registrationId)).toBe(0);
    expect(store.getProject(registrationId)?.tlsMode).toBe("off");
    db().exec("DROP TRIGGER fail_config");
    expect(store.writeConfiguration(request, "fixture", commit, launch)).toEqual({ registrationId, revision: 1 });
    expect(store.getProject(registrationId)).toMatchObject(launch);
  });
});
