import { describe, expect, it } from "vitest";

import type { AccountId, SessionDescription } from "@/features/projects/project-reads-client";
import type { KnowledgeCredential, KnowledgeIdentity } from "./knowledge-client";
import { approvalHint, credentialKey, exportHint, sameKnowledgeIdentity } from "./knowledge-hints";

function description(patch: Partial<SessionDescription> = {}): SessionDescription {
  return {
    actor: { kind: "human", accountId: "account-1" as AccountId }, mode: "better-auth", listener: "api", fullAuthority: false,
    installationPermissions: [],
    projects: [{ projectId: "p", permissions: ["knowledge:read", "knowledge:write", "knowledge:approve", "knowledge:export"] }],
    projectsTruncated: false, freshLogin: { state: "satisfied", validUntil: "2026-12-20T12:00:00.000Z" },
    ...patch,
  } as SessionDescription;
}
function identity(patch: Partial<SessionDescription> = {}): KnowledgeIdentity {
  const value = description(patch);
  return { principal: { id: value.actor.accountId ?? "installation", kind: value.actor.kind }, installationAuthority: value.fullAuthority, description: value };
}
const reader = [{ projectId: "p", permissions: ["knowledge:read"] }] as SessionDescription["projects"];

describe("knowledge view hints", () => {
  it("lets full authority approve and export without a project entry or a fresh login", () => {
    const full = identity({ actor: { kind: "installation", accountId: null }, mode: "token", fullAuthority: true, projects: [], freshLogin: { state: "exempt", validUntil: null } });
    expect(approvalHint(full, "p")).toBe("allowed");
    expect(exportHint(full, "p")).toBe(true);
  });

  it("enables approval for a human with the permission and a fresh login, and asks a stale login to sign in again", () => {
    expect(approvalHint(identity(), "p")).toBe("allowed");
    expect(approvalHint(identity({ freshLogin: { state: "stale", validUntil: null } }), "p")).toBe("relogin");
  });

  it("refuses approval to agents and to listed projects without approve and read", () => {
    expect(approvalHint(identity({ actor: { kind: "agent", accountId: "agent-1" as AccountId }, freshLogin: { state: "unavailable", validUntil: null } }), "p")).toBe("denied");
    expect(approvalHint(identity({ projects: reader }), "p")).toBe("denied");
    expect(approvalHint(identity({ projects: [{ projectId: "p", permissions: ["knowledge:approve"] }] as SessionDescription["projects"] }), "p")).toBe("denied");
    expect(approvalHint(identity({ projects: reader, freshLogin: { state: "stale", validUntil: null } }), "p")).toBe("denied");
    expect(approvalHint(identity(), "other")).toBe("denied");
    expect(exportHint(identity({ projects: reader }), "p")).toBe(false);
    expect(exportHint(identity(), "other")).toBe(false);
  });

  it("treats a project left out of a truncated description as unknown, not refused", () => {
    const truncated = identity({ projects: [], projectsTruncated: true });
    expect(approvalHint(truncated, "p")).toBe("allowed");
    expect(approvalHint(identity({ projects: [], projectsTruncated: true, freshLogin: { state: "stale", validUntil: null } }), "p")).toBe("relogin");
    expect(exportHint(truncated, "p")).toBe(true);
    // A project the truncated prefix does list is still read as listed.
    expect(exportHint(identity({ projects: reader, projectsTruncated: true }), "p")).toBe(false);
  });

  it("compares identities including grants, truncation and freshness", () => {
    const current = identity();
    expect(sameKnowledgeIdentity(null, current)).toBe(false);
    expect(sameKnowledgeIdentity(current, identity())).toBe(true);
    expect(sameKnowledgeIdentity(current, identity({ projects: reader }))).toBe(false);
    expect(sameKnowledgeIdentity(current, identity({ projectsTruncated: true }))).toBe(false);
    expect(sameKnowledgeIdentity(current, identity({ freshLogin: { state: "stale", validUntil: null } }))).toBe(false);
    expect(sameKnowledgeIdentity(current, identity({ freshLogin: { state: "satisfied", validUntil: "2026-12-20T13:00:00.000Z" } }))).toBe(false);
    expect(sameKnowledgeIdentity(current, identity({ installationPermissions: ["accounts:manage"] }))).toBe(false);
    expect(sameKnowledgeIdentity(current, { ...current, principal: { id: "account-2", kind: "human" } })).toBe(false);
  });

  it("keys a credential handle by identity and never by its contents", () => {
    const first = Object.freeze({ access: "installation" }) as KnowledgeCredential;
    const second = Object.freeze({ access: "installation" }) as KnowledgeCredential;
    expect(credentialKey(first)).toBe(credentialKey(first));
    expect(credentialKey(first)).not.toBe(credentialKey(second));
    expect(credentialKey(first)).toMatch(/^session-\d+$/);
  });
});
