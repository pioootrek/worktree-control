import { describe, expect, it } from "vitest";

import { addressOf, viewAt, VIEW_IDS } from "./view-address";

describe("the address of a view", () => {
  it("names every view, and the first one without a parameter", () => {
    for (const id of VIEW_IDS) expect(viewAt(new URL(addressOf(id, "http://localhost:4000/")).search)).toBe(id);
    expect(addressOf("worktrees", "http://localhost:4000/?view=tests")).toBe("http://localhost:4000/");
  });

  it("opens the first view for an unknown name", () => {
    expect(viewAt("")).toBe("worktrees");
    expect(viewAt("?view=nothing")).toBe("worktrees");
  });

  it("keeps the Knowledge record only for Knowledge, and other parameters always", () => {
    const record = "http://localhost:4000/?view=knowledge&knowledgeProject=p&knowledgeTab=tasks&record=r&knowledgeEditor=new&other=1";
    expect(addressOf("knowledge", record)).toBe(record);
    expect(addressOf("tests", record)).toBe("http://localhost:4000/?view=tests&other=1");
  });
});
