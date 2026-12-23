import { describe, expect, it } from "vitest";

import type { SessionDescription } from "@/shared/contracts/operations";
import {
  accessFrom, accessOf, assignedTestProfile, FULL_ACCESS, invalidLiterals, nextValuesDraft, offered, ownIncrement, presetParts,
  presetsIn, settleValues, timeoutOverride, tlsApplies, UNKNOWN_ACCESS, validLiteral, valuesPatch, withoutServer,
  type RegistrationConfiguration,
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

  it("sets an edited empty field of a name without a literal to the empty string, never to unset", () => {
    // Typing and clearing a field is an edit to "": the contract keeps it apart from an unset literal.
    expect(valuesPatch({}, { NEW: "" }, ["NEW"])).toEqual({ NEW: "" });
    expect(valuesPatch({}, { NEW: "x" }, ["NEW"])).toEqual({ NEW: "x" });
  });

  it("leaves a name without a literal alone while it is not edited or is unset", () => {
    expect(valuesPatch({}, {}, ["NEW"])).toEqual({});
    expect(valuesPatch({}, { NEW: null }, ["NEW"])).toEqual({});
  });

  it("drops an edit that restores the literal read, and names outside the profile", () => {
    expect(valuesPatch({ URL: "http://a" }, { URL: "http://a", OTHER: "x" }, ["URL"])).toEqual({});
  });
});

describe("settleValues", () => {
  it("makes the literals sent the literals read and clears the draft that was submitted", () => {
    const state = { read: { A: "1", B: "2", E: "" }, edits: { A: "10", B: null, C: "" }, draft: "draft-a" };
    const { next, current } = settleValues(state, "draft-a", { A: "10", B: null, C: "" });
    expect(current).toBe(true);
    expect(next.read).toEqual({ A: "10", C: "", E: "" });
    expect(next.edits).toEqual({});
    expect(next.draft).not.toBe("draft-a");
    expect(state.read).toEqual({ A: "1", B: "2", E: "" });
  });

  it("keeps an edit made while the write was pending instead of overwriting it", () => {
    // Submitted A=10 and unset B; meanwhile the user typed A=11, undid B and edited D.
    const state = { read: { A: "1", B: "2" }, edits: { A: "11", D: "4" }, draft: "draft-b" };
    const { next, current } = settleValues(state, "draft-a", { A: "10", B: null });
    expect(current).toBe(false);
    expect(next.read).toEqual({ A: "10" });
    expect(next.edits).toEqual({ A: "11", D: "4" });
    // The later edit is still a change against what was saved; nothing already saved is resent.
    expect(valuesPatch(next.read, next.edits, ["A", "B", "D"])).toEqual({ A: "11", D: "4" });
  });

  it("drops a later edit that the write already saved", () => {
    const { next } = settleValues({ read: { A: "1" }, edits: { A: "10", B: "x" }, draft: "draft-b" }, "draft-a", { A: "10" });
    expect(next.edits).toEqual({ B: "x" });
  });

  it("settles a write without reading and keeps nothing it did not see", () => {
    const blind = settleValues({ read: null, edits: { A: "", B: null }, draft: "draft-a" }, "draft-a", { A: "", B: null });
    expect(blind.next.read).toBeNull();
    expect(blind.next.edits).toEqual({});
    const later = settleValues({ read: null, edits: { A: "y", B: null }, draft: "draft-b" }, "draft-a", { A: "", B: null });
    expect(later.next.edits).toEqual({ A: "y" });
  });
});

describe("ownIncrement", () => {
  it("accepts only the write's own increment of the revision shown", () => {
    expect(ownIncrement(3, 4)).toBe(true);
    // A jump hides a change made elsewhere (for example the active profile); a stale or repeated revision is no proof.
    expect(ownIncrement(3, 5)).toBe(false);
    expect(ownIncrement(3, 3)).toBe(false);
    expect(ownIncrement(3, 2)).toBe(false);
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
