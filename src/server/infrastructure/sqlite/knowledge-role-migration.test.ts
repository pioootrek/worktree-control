import { ownedFixtureDatabase, unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { establishFixtureSecurity, resumeFixtureSecurity } from "./fixtures/protected-security";
import { createFencedDatabase, openStoreAt, openStoreAt49 } from "./fixtures/released-schema";
import { LEGACY_INSTALLATION_ACTOR, LEGACY_OWNER_CEILING, seedLegacyOwner, seedLegacyOwnerKnowledge, TRUSTED_INSTALLATION } from "./fixtures/legacy-identity";
import { legacyKnowledgeAccess } from "./fixtures/token-mode-identity";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { createControllerBackup, restoreControllerBackup } from "@/server/controller-backup";
import { IdentityService } from "@/server/modules/identity";
import { SqliteStateStore } from "./sqlite-state-store";
import { initializeSchema } from "./migrations";
import { inspectSchema } from "./schema-inspection";
import { knowledgeRoleChecksum, knowledgeRoleMigration } from "./knowledge-role-migration";
import { WITHOUT_AUTHENTICATION_PROVIDER_STORAGE, rewindProviderSessionHistory } from "./fixtures/schema-rewind";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
/**
 * A store holding an owner with a Knowledge grant, as an installation left it
 * before step 57 retired owners: built at step 56 with the test-only legacy
 * seed (no product writer creates an owner, or grants it Knowledge access,
 * any more). `current`: a store at the supported schema without an owner,
 * its project created by the installation actor, for tests that need none.
 */
function fixture(current = false) {
  const root = mkdtempSync(join(tmpdir(), "knowledge-roles-")); roots.push(root);
  const path = join(root, "state.sqlite3");
  if (current) {
    const store = new SqliteStateStore(path);
    const project = new IdentityService(store, undefined, undefined, undefined, TRUSTED_INSTALLATION).createKnowledgeProject({ name: "Kept" }, LEGACY_INSTALLATION_ACTOR);
    return { root, path, store, owner: "", token: "", project };
  }
  createFencedDatabase(path, LEGACY_OWNER_CEILING);
  const store = openStoreAt(path, LEGACY_OWNER_CEILING);
  const { principalId: owner, token } = seedLegacyOwner(ownedFixtureDatabase(store));
  const project = seedLegacyOwnerKnowledge(store, owner, { name: "Kept", permissions: ["knowledge:read", "knowledge:write", "knowledge:approve"] });
  return { root, path, store, owner, token, project };
}
describe("Knowledge role migration and persistence", () => {
  it("upgrades 34 atomically without widening grants or replacing owner IDs", () => {
    const f = fixture(); f.store.close();
    let db = unmanagedFixtureDatabase(f.path);
    try {
      rewindProviderSessionHistory(db); db.exec(WITHOUT_AUTHENTICATION_PROVIDER_STORAGE + "DROP TABLE knowledge_role_bindings; DELETE FROM schema_migrations WHERE version>=35");
      const before = db.prepare("SELECT * FROM knowledge_project_grants").all();
      expect(inspectSchema(db).version).toBe(34);
      expect(() => initializeSchema(db, false, () => { throw new Error("late failure"); })).toThrow("late failure");
      expect(inspectSchema(db).version).toBe(34);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name='knowledge_role_bindings'").get()).toBeUndefined();
      db.close();establishFixtureSecurity(f.path);db=unmanagedFixtureDatabase(f.path);
      expect(inspectSchema(db).version).toBe(49);
      expect(db.prepare("SELECT * FROM knowledge_project_grants").all()).toEqual(before);
      expect(db.prepare("SELECT * FROM knowledge_role_bindings").all()).toEqual([]);
      expect(db.prepare("SELECT id,kind FROM remote_principals WHERE id=?").get(f.owner)).toEqual({ id: f.owner, kind: "owner" });
      expect(db.prepare("SELECT name,checksum FROM schema_migrations WHERE version=35").get()).toEqual({ name: knowledgeRoleMigration.name, checksum: knowledgeRoleChecksum });
    } finally { db.close(); }
    // The owner's grant still reads as write access (owner sessions, which once exercised it, are retired at step 57).
    const reopened = openStoreAt49(f.path);
    try { expect(reopened.getKnowledgeProjectGrant(f.owner, f.project.id)).toMatchObject({ permissions: expect.arrayContaining(["knowledge:write"]), revokedAt: null }); }
    finally { reopened.close(); }
  });
  it("rejects tampered migration provenance before writes", () => {
    const f = fixture(true); f.store.close();
    const db = unmanagedFixtureDatabase(f.path);
    db.exec("UPDATE schema_migrations SET checksum='wrong' WHERE version=35"); db.close();
    const before = readFileSync(f.path);
    expect(() => new SqliteStateStore(f.path)).toThrow(/migration checksum/);
    expect(readFileSync(f.path)).toEqual(before);
  });
  it("persists CAS tombstones and audit through backup/restore without reviving legacy access", async () => {
    const f = fixture();
    const target = { principalId: f.owner, projectId: f.project.id };
    const backup = join(f.root, "backup");
    try {
      // The owner's role as the owner session wrote it; its revocation by the installation actor through the store writer (the
      // identity service's role administration was removed in D3-1b, and the legacy row stays the one the upgrade then resets).
      const reader = { ...target, role: "reader" as const, revision: 1, updatedAt: new Date().toISOString(), revokedAt: null };
      expect(f.store.saveKnowledgeRoleBinding(reader, 0, f.owner)).toBe(true);
      expect(f.store.saveKnowledgeRoleBinding({ ...reader, role: "manager", revision: 1 }, 0, f.owner)).toBe(false);
      const installation = legacyKnowledgeAccess(f.store, new IdentityService(f.store, undefined, undefined, undefined, TRUSTED_INSTALLATION), LEGACY_INSTALLATION_ACTOR);
      expect(() => installation.revokeRole(target.principalId, target.projectId, 0)).toThrow("Stale");
      expect(installation.revokeRole(target.principalId, target.projectId, 1)).toMatchObject({ role: "reader", revision: 2, revokedAt: expect.any(String) });
      await createControllerBackup(f.store, backup, { applicationVersion: "test", attachmentDirectory: join(f.root, "attachments") });
    } finally { f.store.close(); }
    const path = join(f.root, "restored.sqlite3");
    restoreControllerBackup(backup, path);
    await resumeFixtureSecurity(path);
    const restored = new SqliteStateStore(path);
    try {
      // The upgrade's authority reset keeps the revocation time and advances every binding's revision (3 -> 4).
      expect(restored.getKnowledgeRoleBinding(target.principalId, target.projectId)).toMatchObject({ role: "reader", revision: 4, revokedAt: expect.any(String) });
      const identity = new IdentityService(restored, undefined, undefined, undefined, TRUSTED_INSTALLATION);
      expect(()=>identity.authenticateBearer(f.token)).toThrow();
      // The former owner is a human account now; the reset revoked its grant and nothing revived it.
      // (Its recovery by owner authority, which an earlier version showed here, is retired with owner sessions: a human's
      // Knowledge access is a membership of the account families, not a legacy grant or role.)
      expect(restored.getPrincipal(target.principalId)).toMatchObject({ kind: "human", status: "active" });
      expect(restored.getKnowledgeProjectGrant(target.principalId, target.projectId)).toMatchObject({ revokedAt: expect.any(String) });
      expect(restored.getCredentialForAuthentication(f.token.split("_")[1]!)).toMatchObject({ kind: "owner_session", status: "revoked", revokedAt: expect.any(String) });
    } finally { restored.close(); }
    const db = unmanagedFixtureDatabase(path, { readonly: true });
    try {
      const audit = db.prepare("SELECT actor,details_json FROM controller_audit_events WHERE event_type='knowledge.role_saved'").all();
      // The reader role and its revocation; the refused compare-and-set writes none.
      expect(audit).toHaveLength(2);
      expect(JSON.stringify(audit)).not.toContain(f.token);
    } finally { db.close(); }
  });
});
