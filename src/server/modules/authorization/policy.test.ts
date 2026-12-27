import { describe, expect, it } from "vitest";
import { knowledgePermissions, type KnowledgeRole, type SubjectKind } from "@/shared/contracts/authorization";
import { effectiveKnowledgePermissions } from "./policy";

const subject = { id: "actor", kind: "human" as const, humanSession: true };
const grant = { principalId: "actor", projectId: "p", permissions: [...knowledgePermissions], revokedAt: null };
const binding = { principalId: "actor", projectId: "p", role: "reader" as const, revision: 1, revokedAt: null, updatedAt: "now" };
describe("stored Knowledge memberships", () => {
  it.each<[KnowledgeRole, SubjectKind, string[]]>([
    ["reader", "human", ["knowledge:read", "knowledge:export", "attachments:read"]],
    ["operator", "agent", knowledgePermissions.filter(p => p !== "knowledge:approve")],
    ["manager", "human", [...knowledgePermissions]],
    ["manager", "agent", []],
    ["reader", "worker", []],
  ])("restricts %s for %s", (role, kind, permissions) => {
    expect(effectiveKnowledgePermissions({ ...subject, kind }, "p", { grant, binding: { ...binding, role } })).toEqual(permissions);
  });
  it("never manufactures supplementary permissions or falls back after revocation", () => {
    const read = { ...grant, permissions: ["knowledge:read" as const] };
    expect(effectiveKnowledgePermissions(subject, "p", { grant: read, binding: { ...binding, role: "manager" } })).toEqual(["knowledge:read"]);
    expect(effectiveKnowledgePermissions(subject, "p", { grant, binding: { ...binding, revokedAt: "now" } })).toEqual([]);
    expect(effectiveKnowledgePermissions(subject, "p", { grant: { ...grant, revokedAt: "now" }, binding })).toEqual([]);
    expect(effectiveKnowledgePermissions(subject, "other", { grant, binding })).toEqual([]);
    expect(effectiveKnowledgePermissions({ ...subject, id: "other" }, "p", { grant, binding })).toEqual([]);
    expect(effectiveKnowledgePermissions({ ...subject, humanSession: false }, "p", { grant, binding: null })).not.toContain("knowledge:approve");
  });
});
