import { describe, expect, it } from "vitest";

import { addressOf, viewAt, VIEW_IDS } from "./view-address";

const viewOf = (href: string) => viewAt(new URL(href).search).view;

describe("the address of a view", () => {
  it("names every view but Worktrees, whose address carries no parameter", () => {
    for (const id of VIEW_IDS) expect(viewOf(addressOf(id, "http://localhost:4000/"))).toBe(id === "worktrees" ? null : id);
    expect(addressOf("worktrees", "http://localhost:4000/?view=tests")).toBe("http://localhost:4000/");
  });

  it("leaves the choice to the session without a known name", () => {
    expect(viewAt("")).toEqual({ view: null, rolesProject: null });
    expect(viewAt("?view=nothing").view).toBeNull();
  });

  it("keeps the Knowledge record only for Knowledge, and other parameters always", () => {
    const record = "http://localhost:4000/?view=knowledge&knowledgeProject=p&knowledgeTab=tasks&record=r&knowledgeEditor=new&other=1";
    expect(addressOf("knowledge", record)).toBe(record);
    expect(addressOf("tests", record)).toBe("http://localhost:4000/?view=tests&other=1");
  });

  it("carries the project of the Roles view, and drops it with the view", () => {
    const roles = addressOf("roles", "http://localhost:4000/", "p-1");
    expect(viewAt(new URL(roles).search)).toEqual({ view: "roles", rolesProject: "p-1" });
    expect(addressOf("accounts", roles)).toBe("http://localhost:4000/?view=accounts");
    expect(addressOf("roles", roles)).toBe("http://localhost:4000/?view=roles");
  });
});
