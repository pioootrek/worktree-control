import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import * as identityModule from "@/server/modules/identity";
import { OPERATOR_PRINCIPAL_ID } from "@/server/modules/identity";
import { humanKnowledgeSetSchema, type HumanKnowledgeRevoke, type HumanKnowledgeSet } from "@/shared/contracts/human-accounts";
import { AccountAdministrationQueries } from "./account-administration-queries";
import { HumanAccountQueries } from "./human-account-queries";
import { IdentityQueries } from "./identity-queries";
import { initializeSchema } from "./migrations";

const NOW = "2026-11-02T12:00:00.000Z";
/**
 * Synthetic schema-57 seeds: the human comes from the account.create writer, never an owner session.
 * The stored author is the reserved operator with the offline provenance `local_lock`; a label, not a live authorization.
 */
const OPERATOR = { principalId: OPERATOR_PRINCIPAL_ID, authenticationMethod: "local_lock" };
/**
 * Test-only writers over the retained store port. The local-operator facade
 * and its provider knowledge-access actions are retired (D3-1b); no
 * production path writes these legacy memberships.
 */
function writers(store: HumanAccountQueries) {
  return {
    set: (input: HumanKnowledgeSet) => store.saveHumanMembership(input, "local-cli", NOW),
    revoke: (input: HumanKnowledgeRevoke) => store.saveHumanMembership(input, "local-cli", NOW),
    memberships: (principalId: string) => store.listHumanMemberships({ principalId, limit: 20 }),
  };
}
function fixture(path = ":memory:") {
  const db = unmanagedFixtureDatabase(path); initializeSchema(db); db.pragma("foreign_keys = ON");
  const queries = new IdentityQueries(db);
  const store = new HumanAccountQueries(db), humans = writers(store);
  const human = { id: randomUUID(), kind: "human" as const, status: "active" as const };
  new AccountAdministrationQueries(db).create(human.id, "human", NOW, OPERATOR);
  const project = { id: randomUUID(), name: "Knowledge", status: "active" as const, revision: 1, createdAt: NOW, updatedAt: NOW };
  queries.saveKnowledgeProject(project, "fixture");
  const input: HumanKnowledgeSet = { principalId: human.id, scope: { kind: "knowledge-project", id: project.id }, role: "operator",
    permissions: ["knowledge:read", "knowledge:write"], expectedRevision: 0 };
  return { db, queries, store, humans, human, project, input };
}
describe("ordinary human account aggregate", () => {
  it("creates no implicit authority, refuses owner rows and has no account or administration writer of its own (D3-1a, D3-1b)", () => {
    const f = fixture();
    try {
      expect(f.queries.getPrincipal(f.human.id)).toEqual(f.human);
      expect(f.queries.listPrincipalCredentials(f.human.id)).toEqual([]);
      expect(f.queries.listKnowledgeProjectGrants(f.human.id)).toEqual([]);
      expect(f.db.prepare("SELECT count(*) n FROM account_grants WHERE account_id=?").get(f.human.id)).toEqual({ n: 0 });
      expect(f.db.prepare("SELECT count(*) n FROM authentication_provider_subjects WHERE principal_id=?").get(f.human.id)).toEqual({ n: 0 });
      expect(() => f.queries.savePrincipal({ id: "retired-owner", kind: "owner", status: "active" }, "legacy")).toThrow();
      expect(f.db.prepare("SELECT count(*) n FROM remote_principals WHERE kind='owner'").get()).toEqual({ n: 0 });
      const store = f.store as unknown as Record<string, unknown>;
      for (const retired of ["listHumanPrincipals", "disableHumanPrincipal", "removeDisabledHumanSession"]) expect(store[retired]).toBeUndefined();
      // The local-operator membership facades are removed; only the store ports remain.
      const exports = identityModule as unknown as Record<string, unknown>;
      for (const retired of ["HumanAccountService", "RuntimeMembershipService"]) expect(exports[retired]).toBeUndefined();
      expect(exports.HumanAccountError).toBeTypeOf("function");
      f.db.prepare("UPDATE remote_principals SET status='revoked' WHERE id=?").run(f.human.id);
      expect(() => f.humans.set(f.input)).toThrowError(expect.objectContaining({ code: "principal_unavailable" }));
      expect(() => f.queries.savePrincipal({ ...f.human, status: "active" }, "legacy")).toThrow();
    } finally { f.db.close(); }
  });

  it("uses one revision for permission and role changes, tombstones both rows, and restores only explicitly", () => {
    const f = fixture();
    try {
      expect(f.humans.set(f.input)).toMatchObject({ revision: 1, effectivePermissions: ["knowledge:read", "knowledge:write"] });
      expect(f.humans.set({ ...f.input, role: "reader", expectedRevision: 1 })).toMatchObject({ revision: 2, effectivePermissions: ["knowledge:read"] });
      expect(f.humans.set({ ...f.input, permissions: ["knowledge:read"], expectedRevision: 2 })).toMatchObject({ revision: 3, effectivePermissions: ["knowledge:read"] });
      expect(() => f.humans.set({ ...f.input, expectedRevision: 2 })).toThrowError(expect.objectContaining({ code: "membership_revision_conflict" }));
      const revoke: HumanKnowledgeRevoke = { principalId: f.human.id, scope: f.input.scope, expectedRevision: 3 };
      expect(f.humans.revoke(revoke)).toMatchObject({ revision: 4, revokedAt: NOW, grant: { revokedAt: NOW }, effectivePermissions: [] });
      expect(() => f.humans.revoke(revoke)).toThrow();
      expect(() => f.humans.set({ ...f.input, expectedRevision: 3 })).toThrow();
      expect(f.humans.set({ ...f.input, expectedRevision: 4 })).toMatchObject({ revision: 5, revokedAt: null, grant: { revokedAt: null } });
      expect(f.humans.memberships(f.human.id)).toMatchObject({ items: [{ revision: 5 }], nextAfter: null });
      expect(f.db.prepare("SELECT count(*) n FROM controller_audit_events WHERE event_type='knowledge.human_membership_saved'").get()).toEqual({ n: 5 });
    } finally { f.db.close(); }
  });
  it("rolls back grant, binding and audit on a failure after the grant write", () => {
    const f = fixture();
    try {
      f.humans.set(f.input);
      const before = ["knowledge_project_grants", "knowledge_role_bindings", "controller_audit_events"].map(t => f.db.prepare(`SELECT * FROM ${t}`).all());
      f.db.exec("CREATE TRIGGER fail_membership BEFORE UPDATE ON knowledge_role_bindings BEGIN SELECT RAISE(ABORT,'injected after grant'); END;");
      expect(() => f.humans.set({ ...f.input, permissions: ["knowledge:read"], expectedRevision: 1 })).toThrow("injected after grant");
      expect(["knowledge_project_grants", "knowledge_role_bindings", "controller_audit_events"].map(t => f.db.prepare(`SELECT * FROM ${t}`).all())).toEqual(before);
    } finally { f.db.close(); }
  });
  it("closes the legacy grant/role store writers and keeps the contract refusing supplementary/forged/other-namespace inputs", () => {
    const f = fixture();
    try {
      f.humans.set(f.input);
      const target = { principalId: f.human.id, projectId: f.project.id, expectedRevision: 1 };
      const before = ["knowledge_project_grants", "knowledge_role_bindings", "controller_audit_events"].map(t => f.db.prepare(`SELECT * FROM ${t}`).all());
      for (const operation of [
        () => f.queries.saveKnowledgeProjectGrant({ ...target, permissions: [], revokedAt: null }, "legacy"),
        () => f.queries.saveKnowledgeProjectGrant({ ...target, permissions: ["knowledge:read"], revokedAt: NOW }, "legacy"),
        () => f.queries.saveKnowledgeRoleBinding({ ...target, role: "reader", revision: 2, updatedAt: NOW, revokedAt: null }, 1, "legacy"),
        () => f.queries.saveKnowledgeRoleBinding({ ...target, role: "operator", revision: 2, updatedAt: NOW, revokedAt: NOW }, 1, "legacy"),
      ]) expect(operation).toThrow();
      expect(["knowledge_project_grants", "knowledge_role_bindings", "controller_audit_events"].map(t => f.db.prepare(`SELECT * FROM ${t}`).all())).toEqual(before);
      // The input contract the retired facade enforced; the store trusts parsed input.
      expect(humanKnowledgeSetSchema.safeParse({ ...f.input, expectedRevision: 1 }).success).toBe(true);
      for (const extra of [{ actor: "local-cli" }, { role: "manager" }, { permissions: ["knowledge:export"] },
        { permissions: ["attachments:read"] }, { permissions: ["knowledge:approve"] }, { scope: { kind: "runtime-project", id: f.project.id } }]) {
        expect(humanKnowledgeSetSchema.safeParse({ ...f.input, expectedRevision: 1, ...extra }).success).toBe(false);
      }
      expect(f.humans.memberships(f.human.id).items[0].revision).toBe(1);
    } finally { f.db.close(); }
  });
});
