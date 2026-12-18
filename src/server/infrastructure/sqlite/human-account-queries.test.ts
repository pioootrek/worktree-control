import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { HumanAccountService, IdentityService, OPERATOR_PRINCIPAL_ID } from "@/server/modules/identity";
import { INSTALLATION_PRINCIPAL_ID } from "@/server/modules/authentication";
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
const INSTALLATION = { principalId: INSTALLATION_PRINCIPAL_ID, principalKind: "installation" as const, credentialId: "fixture", authenticationMethod: "installation_token" as const };
function fixture(path = ":memory:") {
  const db = unmanagedFixtureDatabase(path); initializeSchema(db); db.pragma("foreign_keys = ON");
  const queries = new IdentityQueries(db);
  // Only to call the legacy grant mutators and prove they stay closed for a human.
  const identity = new IdentityService(queries, () => NOW, undefined, undefined, { isCurrentInstallationActor: actor => actor === INSTALLATION });
  const humans = new HumanAccountService(new HumanAccountQueries(db), "local-cli", () => NOW);
  const human = { id: randomUUID(), kind: "human" as const, status: "active" as const };
  new AccountAdministrationQueries(db).create(human.id, "human", NOW, OPERATOR);
  const project = { id: randomUUID(), name: "Knowledge", status: "active" as const, revision: 1, createdAt: NOW, updatedAt: NOW };
  queries.saveKnowledgeProject(project, "fixture");
  const input = { principalId: human.id, scope: { kind: "knowledge-project" as const, id: project.id }, role: "operator" as const,
    permissions: ["knowledge:read", "knowledge:write"], expectedRevision: 0 };
  return { db, queries, identity, actor: INSTALLATION, humans, human, project, input };
}
describe("ordinary human account aggregate", () => {
  it("creates no implicit authority, refuses owner rows and has no account writer of its own (D3-1a)", () => {
    const f = fixture();
    try {
      expect(f.queries.getPrincipal(f.human.id)).toEqual(f.human);
      expect(f.queries.listPrincipalCredentials(f.human.id)).toEqual([]);
      expect(f.queries.listKnowledgeProjectGrants(f.human.id)).toEqual([]);
      expect(f.db.prepare("SELECT count(*) n FROM account_grants WHERE account_id=?").get(f.human.id)).toEqual({ n: 0 });
      expect(f.db.prepare("SELECT count(*) n FROM authentication_provider_subjects WHERE principal_id=?").get(f.human.id)).toEqual({ n: 0 });
      expect(() => f.queries.savePrincipal({ id: "retired-owner", kind: "owner", status: "active" }, "legacy")).toThrow();
      expect(f.db.prepare("SELECT count(*) n FROM remote_principals WHERE kind='owner'").get()).toEqual({ n: 0 });
      const store = new HumanAccountQueries(f.db) as unknown as Record<string, unknown>;
      for (const retired of ["listHumanPrincipals", "disableHumanPrincipal", "removeDisabledHumanSession"]) expect(store[retired]).toBeUndefined();
      const service = f.humans as unknown as Record<string, unknown>;
      for (const retired of ["create", "list", "disable", "reclaimDisabledSession"]) expect(service[retired]).toBeUndefined();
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
      const revoke = { principalId: f.human.id, scope: f.input.scope, expectedRevision: 3 };
      expect(f.humans.revoke(revoke)).toMatchObject({ revision: 4, revokedAt: NOW, grant: { revokedAt: NOW }, effectivePermissions: [] });
      expect(() => f.humans.revoke(revoke)).toThrow();
      expect(() => f.humans.set({ ...f.input, expectedRevision: 3 })).toThrow();
      expect(f.humans.set({ ...f.input, expectedRevision: 4 })).toMatchObject({ revision: 5, revokedAt: null, grant: { revokedAt: null } });
      expect(f.humans.memberships({ principalId: f.human.id })).toMatchObject({ items: [{ revision: 5 }], nextAfter: null });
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
  it("closes every legacy grant/role mutator and rejects supplementary/forged/other-namespace inputs", () => {
    const f = fixture();
    try {
      f.humans.set(f.input);
      const target = { principalId: f.human.id, projectId: f.project.id, expectedRevision: 1 };
      for (const operation of [
        () => f.identity.setKnowledgeGrant({ ...target, permissions: ["knowledge:read"] }, f.actor),
        () => f.identity.revokeKnowledgeGrant(f.human.id, f.project.id, f.actor),
        () => f.identity.setKnowledgeRole({ ...target, role: "reader" }, f.actor),
        () => f.identity.revokeKnowledgeRole(target, f.actor),
        () => f.queries.saveKnowledgeProjectGrant({ ...target, permissions: [], revokedAt: null }, "legacy"),
        () => f.queries.saveKnowledgeRoleBinding({ ...target, role: "reader", revision: 2, updatedAt: NOW, revokedAt: null }, 1, "legacy"),
      ]) expect(operation).toThrow();
      for (const extra of [{ actor: "local-cli" }, { role: "manager" }, { permissions: ["knowledge:export"] },
        { permissions: ["attachments:read"] }, { permissions: ["knowledge:approve"] }, { scope: { kind: "runtime-project", id: f.project.id } }]) {
        expect(() => f.humans.set({ ...f.input, expectedRevision: 1, ...extra })).toThrowError(expect.objectContaining({ code: "invalid_input" }));
      }
      expect(f.humans.memberships({ principalId: f.human.id }).items[0].revision).toBe(1);
    } finally { f.db.close(); }
  });
});
