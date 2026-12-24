import { describe, expect, it } from "vitest";

import { ALL_PROJECTS } from "@/features/dashboard/project-navigation";
import { addressOf, viewAt, VIEW_IDS, withProject } from "./view-address";

const viewOf = (href: string) => viewAt(new URL(href).search).view;

describe("the address of a view", () => {
  it("names every view but Worktrees, whose address carries no parameter", () => {
    for (const id of VIEW_IDS) expect(viewOf(addressOf(id, "http://localhost:4000/"))).toBe(id === "worktrees" ? null : id);
    expect(addressOf("worktrees", "http://localhost:4000/?view=tests")).toBe("http://localhost:4000/");
  });

  it("leaves the choice to the session without a known name", () => {
    expect(viewAt("")).toEqual({ view: null, project: null, rolesProject: null });
    expect(viewAt("?view=nothing").view).toBeNull();
  });

  it("keeps the Knowledge record only for Knowledge, and other parameters always", () => {
    const record = "http://localhost:4000/?view=knowledge&knowledgeProject=p&knowledgeTab=tasks&record=r&knowledgeEditor=new&other=1";
    expect(addressOf("knowledge", record)).toBe(record);
    expect(addressOf("tests", record)).toBe("http://localhost:4000/?view=tests&other=1");
    expect(addressOf("knowledge", "http://localhost:4000/", { knowledgeTab: "memory" })).toBe("http://localhost:4000/?view=knowledge&knowledgeTab=memory");
  });

  it("carries the project of the Roles view, and drops it with the view", () => {
    const roles = addressOf("roles", "http://localhost:4000/", { rolesProject: "p-1" });
    expect(viewAt(new URL(roles).search)).toEqual({ view: "roles", project: null, rolesProject: "p-1" });
    expect(addressOf("accounts", roles)).toBe("http://localhost:4000/?view=accounts");
    expect(addressOf("roles", roles)).toBe("http://localhost:4000/?view=roles");
  });

  it("carries the registration on screen, and drops it for a view that has none", () => {
    const tests = addressOf("tests", "http://localhost:4000/", { project: "web.1" });
    expect(viewAt(new URL(tests).search)).toEqual({ view: "tests", project: "web.1", rolesProject: null });
    expect(addressOf("logs", tests, { project: "api" })).toBe("http://localhost:4000/?view=logs&project=api");
    expect(addressOf("system", tests)).toBe("http://localhost:4000/?view=system");
    expect(addressOf("worktrees", tests, { project: "api" })).toBe("http://localhost:4000/?project=api");
  });

  it("writes every project as an asterisk, which no registration ID can be", () => {
    const all = addressOf("tests", "http://localhost:4000/", { project: ALL_PROJECTS });
    expect(all).toBe("http://localhost:4000/?view=tests&project=*");
    expect(viewAt(new URL(all).search).project).toBe(ALL_PROJECTS);
  });

  it("names or forgets the project alone", () => {
    const record = "http://localhost:4000/?view=knowledge&knowledgeProject=p&record=r#part";
    expect(withProject(record, null)).toBe(record);
    expect(withProject("http://localhost:4000/?view=logs", "web")).toBe("http://localhost:4000/?view=logs&project=web");
    expect(withProject("http://localhost:4000/?view=logs&project=web", null)).toBe("http://localhost:4000/?view=logs");
  });
});
