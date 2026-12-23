import { describe, expect, it } from "vitest";

import type { SessionDescription } from "@/shared/contracts/operations";
import {
  accessFrom, accessOf, assignedTestProfile, FULL_ACCESS, invalidLiterals, nextValuesDraft, offered, presetParts, presetsIn,
  timeoutOverride, tlsApplies, UNKNOWN_ACCESS, validLiteral, valuesPatch, withoutServer, type RegistrationConfiguration,
} from "./configuration-model";

const configuration = (extra: Partial<RegistrationConfiguration> = {}): RegistrationConfiguration => ({
  registrationId: "web", revision: 3, launchPreset: "node", executable: "pnpm", args: ["dev"], tlsMode: "off",
  tlsKeyPath: null, tlsCertPath: null, tlsCaPath: null, variableNames: ["API_URL"], selectedEnvironmentProfile: "default",
  environmentProfiles: [{ name: "default", variableNames: ["API_URL"] }], testEnvironmentProfiles: [],
  testPresetProfiles: {}, testPresetTimeouts: {}, vaultEntries: [], ...extra,
} as RegistrationConfiguration);

describe("valuesPatch", () => {
  it("never sends an untouched literal, an empty string included", () => {
    // Editing one variable must not unset another whose literal is the empty string.
    expect(valuesPatch({ EMPTY: "", URL: "http://a" }, { URL: "http://b" }, ["EMPTY", "URL"])).toEqual({ URL: "http://b" });
  });

  it("keeps the empty string and the unset literal apart", () => {
    expect(valuesPatch({ URL: "http://a" }, { URL: "" }, ["URL"])).toEqual({ URL: "" });
    expect(valuesPatch({ URL: "http://a" }, { URL: null }, ["URL"])).toEqual({ URL: null });
    expect(valuesPatch({ EMPTY: "" }, { EMPTY: null }, ["EMPTY"])).toEqual({ EMPTY: null });
  });

  it("leaves a name without a literal alone until something is typed", () => {
    expect(valuesPatch({}, { NEW: "" }, ["NEW"])).toEqual({});
    expect(valuesPatch({}, { NEW: null }, ["NEW"])).toEqual({});
    expect(valuesPatch({}, { NEW: "x" }, ["NEW"])).toEqual({ NEW: "x" });
  });

  it("drops an edit that restores the literal read, and names outside the profile", () => {
    expect(valuesPatch({ URL: "http://a" }, { URL: "http://a", OTHER: "x" }, ["URL"])).toEqual({});
  });
});

describe("literal validation", () => {
  it("follows the contract's literal grammar", () => {
    expect(validLiteral("")).toBe(true);
    expect(validLiteral("value")).toBe(true);
    expect(validLiteral(" padded")).toBe(false);
    expect(validLiteral("two\nlines")).toBe(false);
    expect(validLiteral("x".repeat(8193))).toBe(false);
    expect(invalidLiterals({ A: "ok", B: " bad", C: null })).toEqual(["B"]);
  });

  it("gives each values edit a new identity that carries no literal", () => {
    const first = nextValuesDraft();
    const second = nextValuesDraft();
    expect(first).not.toBe(second);
    expect(first).toMatch(/^draft-\d+$/);
  });
});

describe("access hints", () => {
  it("maps each permission to its own control", () => {
    expect(accessFrom(new Set(["secrets:read"]))).toEqual({
      read: "denied", write: "denied", valuesRead: "allowed", valuesWrite: "denied", select: "denied", discover: "denied",
    });
    expect(accessFrom(new Set(["config:read", "config:write", "profiles:select", "tests:read"]))).toEqual({
      read: "allowed", write: "allowed", valuesRead: "denied", valuesWrite: "denied", select: "allowed", discover: "allowed",
    });
    expect(accessFrom(null)).toBe(UNKNOWN_ACCESS);
  });

  it("reads session.describe without guessing past a truncated list", () => {
    const base = { fullAuthority: false, projectsTruncated: false, projects: [{ projectId: "alpha", permissions: ["config:read"] }] };
    expect(accessOf({ ...base, fullAuthority: true } as unknown as SessionDescription, "beta")).toBe(FULL_ACCESS);
    expect(accessOf(base as unknown as SessionDescription, "alpha").read).toBe("allowed");
    expect(accessOf(base as unknown as SessionDescription, "beta").read).toBe("denied");
    expect(accessOf({ ...base, projectsTruncated: true } as unknown as SessionDescription, "beta")).toBe(UNKNOWN_ACCESS);
    expect(offered("unknown")).toBe(true);
    expect(offered("allowed", "denied")).toBe(false);
  });
});

describe("structure helpers", () => {
  it("splits a preset ID into adapter and script", () => {
    expect(presetParts("node:test:unit")).toEqual({ adapter: "node", name: "test:unit" });
    expect(presetParts("legacy")).toEqual({ adapter: "", name: "legacy" });
  });

  it("reads overrides and assignments only as own keys", () => {
    const read = configuration({ testPresetTimeouts: { "node:test": 60_000 }, testPresetProfiles: { "node:test": "unit" } });
    expect(timeoutOverride(read, "node:test")).toBe(60_000);
    expect(timeoutOverride(read, "toString")).toBeNull();
    expect(assignedTestProfile(read, "node:test")).toBe("unit");
    expect(assignedTestProfile(null, "node:test")).toBeNull();
  });

  it("keeps the server controls while the preset is unknown", () => {
    expect(withoutServer({ configuration: null })).toBe(false);
    expect(withoutServer({ configuration: configuration({ launchPreset: "none" }) })).toBe(true);
    expect(tlsApplies("auto")).toBe(true);
    expect(tlsApplies("django")).toBe(false);
    expect(tlsApplies(null)).toBe(false);
  });

  it("finds a worktree's presets only in a discovery that covers it", () => {
    const discovery = { registrationId: "web", worktrees: [{ worktreePath: "/w/a", presets: [{ id: "node:test", timeoutMs: 1000, enqueueable: true }] }] };
    expect(presetsIn(discovery, "/w/a")?.presets).toHaveLength(1);
    expect(presetsIn(discovery, "/w/b")).toBeNull();
    expect(presetsIn(null, "/w/a")).toBeNull();
  });
});
