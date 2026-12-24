import { describe, expect, it } from "vitest";
import { lastTestChoice, rememberTestChoice } from "./test-choice";

describe("the remembered test choice", () => {
  it("belongs to one registration of one session", () => {
    const owner = {}, choice = { worktreePath: "/w", presetId: "node:test" };
    rememberTestChoice(owner, "web", choice);
    expect(lastTestChoice(owner, "web")).toEqual(choice);
    expect(lastTestChoice(owner, "api")).toBeNull();
    expect(lastTestChoice({}, "web")).toBeNull();
    expect(lastTestChoice(null, "web")).toBeNull();
  });
});
