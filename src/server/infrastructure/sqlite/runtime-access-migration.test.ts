import { ownedFixtureDatabase, unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { LEGACY_INSTALLATION_ACTOR, seedLegacyAgent } from "./fixtures/legacy-identity";
import { establishFixtureSecurity, resumeFixtureSecurity } from "./fixtures/protected-security";
import { createFencedDatabase, openStoreAt, openStoreAt49 } from "./fixtures/released-schema";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { createControllerBackup, restoreControllerBackup } from "@/server/controller-backup";
import { finishBackupHandoff } from "@/server/modules/backups";
import { leaseTokenHash } from "@/server/modules/lifecycle";
import { legacyAgentTokens } from "@/server/legacy-agent-token-fixture";
import { syntheticRuntimeAuthority } from "@/server/scoped-runtime-authority-fixture";
import type { RuntimeCredentialScope } from "./fixtures/runtime-access-queries";
import { SqliteStateStore } from "./sqlite-state-store";
import { initializeSchema } from "./migrations";
import { inspectSchema } from "./schema-inspection";
import { runtimeAccessChecksum, runtimeAccessMigration } from "./runtime-access-migration";
import { WITHOUT_AUTHENTICATION_PROVIDER_STORAGE, rewindProviderSessionHistory } from "./fixtures/schema-rewind";
import { addLegacyReservation, addRegistration, runtimeAccess, storedCredentials } from "../../../../tests/support/stored-state";

/** The fixture's schema, before step 61 closed the reservations a lease of an earlier release needs. The supported version refuses it as intermediate. */
const LEASE_SCHEMA = 60;
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "runtime-access-migration-")); roots.push(root);
  const path = join(root, "state.sqlite3");
  createFencedDatabase(path, LEASE_SCHEMA);
  const store = openStoreAt(path, LEASE_SCHEMA);
  // The administrator is the installation actor: owner sessions are retired from step 57 (D3-1a), and the agent is seeded as the retired writer left it.
  const owner = LEGACY_INSTALLATION_ACTOR;
  const project = addRegistration(store, { name: "Kept", repositoryPath: "/code/kept", port: 3501, executable: "pnpm", args: ["run", "dev"] });
  const agent = { id: seedLegacyAgent(ownedFixtureDatabase(store), owner.principalId) };
  const generic = legacyAgentTokens(store, owner).issue({ principalId: agent.id, label: "generic" }).credential.id;
  const lease = addLegacyReservation(store, {
    projectId: project.id, worktreePath: "/code/kept", kind: "agent", owner: "agent:mcp:legacy", reason: "legacy",
    ttlSeconds: 600, maximumLifetimeSeconds: 1200, leaseTokenHash: leaseTokenHash("legacy-secret"), idempotencyKey: "legacy",
  });
  return { path, store, project, agent, generic, lease };
}

/** Recreates the exact version-35 shape: no runtime tables and no lease binding columns. */
function downgradeTo35(path: string): void {
  const db = unmanagedFixtureDatabase(path);
  try {
    db.pragma("foreign_keys = OFF");
    db.transaction(() => {
      rewindProviderSessionHistory(db); db.exec(WITHOUT_AUTHENTICATION_PROVIDER_STORAGE + "DROP TABLE runtime_credential_scopes; DROP TABLE runtime_delegations; DELETE FROM schema_migrations WHERE version>=36");
      const table = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='reservations'").get() as { sql: string }).sql;
      const indexes = (db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='reservations' AND sql IS NOT NULL").all() as Array<{ sql: string }>).map(x => x.sql);
      const original = table.replace(/,\s*principal_id TEXT REFERENCES remote_principals\(id\),\s*credential_id TEXT REFERENCES principal_credentials\(id\),\s*request_fingerprint TEXT/, "");
      if (original === table) throw new Error("Unexpected reservations DDL.");
      const columns = (db.prepare("PRAGMA table_info(reservations)").all() as Array<{ name: string }>).map(x => x.name)
        .filter(name => name !== "principal_id" && name !== "credential_id" && name !== "request_fingerprint").join(", ");
      db.exec(`ALTER TABLE reservations RENAME TO reservations_v36; ${original};
        INSERT INTO reservations(${columns}) SELECT ${columns} FROM reservations_v36; DROP TABLE reservations_v36;`);
      for (const index of indexes) db.exec(index);
    })();
  } finally { db.close(); }
}

describe("runtime access migration 36", () => {
  it("upgrades 35 atomically, backfills no grants and keeps existing leases unbound", () => {
    const f = fixture(); f.store.close();
    downgradeTo35(f.path);
    let db = unmanagedFixtureDatabase(f.path);
    try {
      expect(inspectSchema(db).version).toBe(35);
      const before = db.prepare("SELECT id, owner, token_hash, released_at FROM reservations").all();
      expect(() => initializeSchema(db, false, () => { throw new Error("late failure"); })).toThrow("late failure");
      expect(inspectSchema(db).version).toBe(35);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'runtime_%'").all()).toEqual([]);
      db.close();establishFixtureSecurity(f.path);db=unmanagedFixtureDatabase(f.path);
      expect(inspectSchema(db).version).toBe(49);
      expect(db.prepare("SELECT id, owner, token_hash, released_at FROM reservations").all()).toEqual(before);
      expect(db.prepare("SELECT principal_id, credential_id, request_fingerprint FROM reservations").all())
        .toEqual([{ principal_id: null, credential_id: null, request_fingerprint: null }]);
      expect(db.prepare("SELECT count(*) n FROM runtime_delegations").get()).toEqual({ n: 0 });
      expect(db.prepare("SELECT count(*) n FROM runtime_credential_scopes").get()).toEqual({ n: 0 });
      expect(db.prepare("SELECT name, checksum FROM schema_migrations WHERE version=36").get())
        .toEqual({ name: runtimeAccessMigration.name, checksum: runtimeAccessChecksum });
    } finally { db.close(); }
    const reopened = openStoreAt49(f.path);
    try {
      expect(storedCredentials(reopened).getCredentialForAuthentication(f.generic)).toMatchObject({ principalId: f.agent.id, status: "active" });
      // The compatibility lease is still usable by its unbound session, never by a credential-bound caller.
      expect(reopened.authorizeReservation(f.project.id, "agent:mcp:legacy", leaseTokenHash("legacy-secret"))?.id).toBe(f.lease.id);
      expect(() => reopened.authorizeReservation(f.project.id, "agent:mcp:legacy", leaseTokenHash("legacy-secret"),
        { principalId: f.agent.id, credentialId: f.generic })).toThrow();
    } finally { reopened.close(); }
  });

  it("rejects tampered provenance and half-bound leases before writes", () => {
    const f = fixture(); f.store.close();
    const db = unmanagedFixtureDatabase(f.path);
    db.exec("UPDATE schema_migrations SET checksum='wrong' WHERE version=36"); db.close();
    const tampered = readFileSync(f.path);
    expect(() => openStoreAt(f.path, LEASE_SCHEMA)).toThrowError(expect.objectContaining({ code: "upgrade_history_unrecognized", nextStep: "none", committed: false }));
    expect(readFileSync(f.path)).toEqual(tampered);
    const repaired = unmanagedFixtureDatabase(f.path);
    repaired.prepare("UPDATE schema_migrations SET checksum=? WHERE version=36").run(runtimeAccessChecksum);
    repaired.close();
    // Positive control: with its checksum back the same file opens, so only the half-bound lease is refused below.
    openStoreAt(f.path, LEASE_SCHEMA).close();
    const halfBound = unmanagedFixtureDatabase(f.path);
    expect(halfBound.prepare("UPDATE reservations SET principal_id=?").run(f.agent.id).changes).toBe(1);
    halfBound.close();
    const malformed = readFileSync(f.path);
    expect(() => openStoreAt(f.path, LEASE_SCHEMA)).toThrow("SQLite application invariant failed (lease binding); startup stopped.");
    expect(readFileSync(f.path)).toEqual(malformed);
  });

  it("deletes delegations and scopes with the registration", () => {
    const root = mkdtempSync(join(tmpdir(), "runtime-access-removal-")); roots.push(root);
    const store = new SqliteStateStore(join(root, "state.sqlite3"));
    try {
      const project = addRegistration(store, { name: "Removed", repositoryPath: "/code/removed", port: 3502, executable: "node", args: [] });
      const authority = syntheticRuntimeAuthority(store), agent = authority.agent();
      authority.delegate({ principalId: agent.id, projectId: project.id, actions: ["projects:read"], expectedRevision: 0 });
      const issued = authority.issue({ principalId: agent.id, label: "scoped", projects: [{ projectId: project.id, actions: ["projects:read"] }] });
      expect(runtimeAccess(store).listRuntimeCredentialScopes(issued.credential.id)).toEqual(issued.scopes);
      store.removeProject(project.id, "test");
      expect(runtimeAccess(store).getRuntimeDelegation(agent.id, project.id)).toBeNull();
      expect(runtimeAccess(store).listRuntimeCredentialScopes(issued.credential.id)).toEqual([]);
    } finally { store.close(); }
  });

  it("restores scope rows without reviving the credentials a full restore revokes", async () => {
    // A current installation: a full backup is taken and restored at a released schema or the supported one, never at the fixture's 60.
    const root = mkdtempSync(join(tmpdir(), "runtime-access-restore-")); roots.push(root);
    const backup = join(root, "backup"), store = new SqliteStateStore(join(root, "state.sqlite3"));
    let agentId = "", projectId = "", scopedToken = "", sponsorId = "", scopes: RuntimeCredentialScope[] = [];
    try {
      // No product path issues a delegation or a scoped credential since D3-1a (the runtime administration refuses every
      // caller, the installation included) and no owner exists from step 57: these are synthetic rows written through the
      // store's compare-and-swap and scoped issuance writers, sponsored by an active human account.
      const authority = syntheticRuntimeAuthority(store);
      sponsorId = authority.sponsor.id; agentId = authority.agent().id;
      projectId = addRegistration(store, { name: "Kept", repositoryPath: "/code/kept", port: 3501, executable: "pnpm", args: ["run", "dev"] }).id;
      authority.delegate({ principalId: agentId, projectId, actions: ["projects:read"], expectedRevision: 0 });
      const issued = authority.issue({ principalId: agentId, label: "scoped", projects: [{ projectId, actions: ["projects:read"] }] });
      scopedToken = issued.token; scopes = issued.scopes;
      expect(scopes).toMatchObject([{ projectId, actions: ["projects:read"] }]);
      // Positive control: the credential is active before the backup, so its revocation below comes from the restore.
      expect(storedCredentials(store).getCredentialForAuthentication(issued.credential.id)).toMatchObject({ status: "active", revokedAt: null });
      await createControllerBackup(store, backup, { applicationVersion: "test", attachmentDirectory: join(root, "attachments") });
    } finally { store.close(); }
    const path = join(root, "restored.sqlite3");
    restoreControllerBackup(backup, path);
    await resumeFixtureSecurity(path);
    const restored = new SqliteStateStore(path);
    try {
      expect(()=>finishBackupHandoff(path, { authentication: restored.getAuthenticationPolicy() } as unknown as Parameters<typeof finishBackupHandoff>[1], restored)).toThrow(/security_fence/);
      expect(runtimeAccess(restored).getRuntimeDelegation(agentId, projectId)).toMatchObject({ sponsorId, actions: ["projects:read"] });
      const credentialId = scopedToken.split("_")[1]!;
      expect(storedCredentials(restored).getCredentialForAuthentication(credentialId)).toMatchObject({ status: "revoked", revokedAt: expect.any(String) });
      expect(runtimeAccess(restored).listRuntimeCredentialScopes(credentialId)).toEqual(scopes);
    } finally { restored.close(); }
  });
});
