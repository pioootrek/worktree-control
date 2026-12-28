import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { isKnowledgeProjectId, KNOWLEDGE_PROJECT_ID_GRAMMAR } from "./project-id";

const CONFORMING = ["a", "9", "9-lives", "a.b_c:d-e", "x".repeat(160), "00000000-0000-4000-8000-000000000001", "k7a-worktree-switcher"];
/** Outside the grammar exactly as given; several would conform after trimming, which no creation path does. */
const NON_CONFORMING: unknown[] = ["", " a", "a ", "\ta", "a\n", "-a", ".a", "_a", ":a", "a/b", "a b", "a\\b", "ą", "a\u0000", "x".repeat(161),
  ` ${"x".repeat(160)}`, 7, null, undefined, {}];

describe("the Knowledge project ID grammar", () => {
  it("is the authorization contract's pattern, read from its source (the contract itself may not be imported here)", () => {
    const source = readFileSync(new URL("../../../shared/contracts/operations.ts", import.meta.url), "utf8");
    const declared = /const ID_PATTERN = \/(.+)\/;/.exec(source);
    expect(declared).not.toBeNull();
    expect(KNOWLEDGE_PROJECT_ID_GRAMMAR.source).toBe(declared![1]);
    expect(KNOWLEDGE_PROJECT_ID_GRAMMAR.flags).toBe("");
  });

  it.each(CONFORMING)("accepts %j", (id) => expect(isKnowledgeProjectId(id)).toBe(true));
  it.each(NON_CONFORMING.map((id) => [JSON.stringify(id) ?? String(id), id]))("refuses %s as given", (_label, id) => expect(isKnowledgeProjectId(id)).toBe(false));
});
