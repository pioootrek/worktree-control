import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import type { AuthenticatedPrincipal, IdentityStore, KnowledgeProject } from "./contracts";
import { IdentityService } from "./identity-service";
import { isKnowledgeProjectId, KNOWLEDGE_PROJECT_ID_GRAMMAR } from "./project-id";

const NOW = "2026-12-20T10:00:00.000Z";
const INSTALLATION: AuthenticatedPrincipal = {
  principalId: "installation", principalKind: "installation", credentialId: "token-1", authenticationMethod: "installation_token",
};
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

describe("IdentityService.createKnowledgeProject and the grammar", () => {
  function service(id: () => string) {
    const projects = new Map<string, KnowledgeProject>();
    const save = vi.fn((project: KnowledgeProject) => { projects.set(project.id, project); });
    // Only what creation reads: the installation principal and the project rows.
    const store = {
      getPrincipal: (principalId: string) => principalId === "installation" ? { id: "installation", kind: "installation", status: "active" } : null,
      getKnowledgeProject: (projectId: string) => projects.get(projectId) ?? null,
      saveKnowledgeProject: save,
    } as unknown as IdentityStore;
    return { identity: new IdentityService(store, () => NOW, id, undefined, { isCurrentInstallationActor: () => true }), save, projects };
  }

  it("stores the generated random UUID unchanged, inside the grammar", () => {
    const { identity, save } = service(randomUUID);
    const project = identity.createKnowledgeProject({ name: "Generated" }, INSTALLATION);
    expect(isKnowledgeProjectId(project.id)).toBe(true);
    expect(save).toHaveBeenCalledWith({ id: project.id, name: "Generated", status: "active", revision: 1, createdAt: NOW, updatedAt: NOW }, "installation");
  });

  it.each(CONFORMING)("stores the generated ID %j exactly as generated", (id) => {
    const { identity, projects } = service(() => id);
    expect(identity.createKnowledgeProject({ name: "Generated" }, INSTALLATION).id).toBe(id);
    expect([...projects.keys()]).toEqual([id]);
  });

  it.each(NON_CONFORMING.filter((id): id is string => typeof id === "string").map((id) => [JSON.stringify(id), id]))(
    "refuses the generated ID %s before the store write and never renames it", (_label, id) => {
      const { identity, save } = service(() => id);
      expect(() => identity.createKnowledgeProject({ name: "Generated" }, INSTALLATION)).toThrow("outside the project ID grammar");
      expect(save).not.toHaveBeenCalled();
    });

  it("checks the name and the caller before it generates an ID", () => {
    const id = vi.fn(() => "generated");
    const { identity, save } = service(id);
    expect(() => identity.createKnowledgeProject({ name: " " }, INSTALLATION)).toThrow();
    expect(id).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });
});
