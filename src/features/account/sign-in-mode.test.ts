import { describe, expect, it } from "vitest";
import { signInModeOf } from "./sign-in-mode";

describe("signInModeOf", () => {
  it.each([
    ["open", false, "installation"], ["token", false, "installation"],
    ["better-auth", true, "account"], ["better-auth", false, "unavailable"],
    ["legacy", false, "retired"],
  ])("reads mode %s with loginAvailable %s as %s", (mode, loginAvailable, expected) => {
    expect(signInModeOf({ mode, loginAvailable })).toBe(expected);
  });

  it.each([
    ["nothing", undefined], ["null", null], ["text", "token"], ["a list", ["token", false]], ["an empty object", {}],
    ["a mode alone", { mode: "token" }], ["a historical mode alone", { mode: "legacy" }],
    ["a flag that is no boolean", { mode: "open", loginAvailable: "false" }],
    ["an unknown mode", { mode: "kerberos", loginAvailable: false }], ["an unknown mode with a sign-in", { mode: "kerberos", loginAvailable: true }],
    ["another spelling", { mode: "Token", loginAvailable: false }], ["a mode in a list", { mode: ["token"], loginAvailable: false }],
    ["open mode with an account sign-in", { mode: "open", loginAvailable: true }], ["token mode with an account sign-in", { mode: "token", loginAvailable: true }],
    ["the historical mode with an account sign-in", { mode: "legacy", loginAvailable: true }],
  ])("opens no surface for %s", (_name, answer) => {
    expect(signInModeOf(answer)).toBe("unrecognized");
  });
});
