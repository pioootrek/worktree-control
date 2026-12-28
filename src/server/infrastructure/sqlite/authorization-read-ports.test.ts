import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OPERATOR_PRINCIPAL_ID, type CredentialAuthenticationRecord } from "@/server/modules/identity";
import { resolveAppPaths } from "@/server/paths";
import { ownedFixtureDatabase, unmanagedFixtureDatabase } from "@/server/unmanaged-sqlite-fixture";
import { ExclusiveConnectionError } from "./exclusive-connection";
import { SUPPORTED_SCHEMA_VERSION } from "./migration-registry";
import { ACCOUNT_GRANTS_READ_LIMIT } from "./account-grants-queries";
import { seedLegacyOwner } from "./fixtures/legacy-identity";
import { upgradeFixture } from "./fixtures/protected-security";
import { openStoreAt49 } from "./fixtures/released-schema";
import { PROJECT_LIST_LIMIT } from "./project-directory-queries";
import { SqliteStateStore } from "./sqlite-state-store";
import { addRegistration, humanAccounts, storedCredentials } from "../../../../tests/support/stored-state";

const AT = "2026-11-18T00:00:00.000Z";
/** The trusted operator as the account.disable writer's stored author, with the provenance `local_lock` that `account disable` records offline. A synthetic label, not a live authorization. */
const OPERATOR = Object.freeze({ principalId: OPERATOR_PRINCIPAL_ID, authenticationMethod: "local_lock" });
/** Product variables that would otherwise choose directories or credentials from the caller's environment. */
const PRODUCT_VARIABLES = ["DATA_DIR", "STATE_DIR", "TOKEN", "OWNER_TOKEN", "KNOWLEDGE_TOKEN"]
  .flatMap(name => [`WORKTREE_CONTROL_${name}`, `WORKTREE_SWITCHER_${name}`]);
const roots: string[] = [];
const stores: SqliteStateStore[] = [];
beforeEach(() => { for (const name of PRODUCT_VARIABLES) vi.stubEnv(name, undefined); });
afterEach(() => {
  for (const store of stores.splice(0)) { try { store.close(); } catch { /* already closed */ } }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

/** Synthetic data and state directories of their own; nothing comes from the environment. */
function syntheticPaths(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix)); roots.push(root);
  return resolveAppPaths(join(root, "data"), join(root, "data", "state"), { environment: {}, homeDirectory: root });
}

function fixture() {
  const path = syntheticPaths("authorization-read-ports-").databasePath;
  const store = new SqliteStateStore(path, undefined, { admission: "strict" }); stores.push(store);
  const database = ownedFixtureDatabase(store);
  const machine = store.machineCredentialReader(), grants = store.accountGrantsReader(), directory = store.projectDirectoryReader();
  const project = (id: string, status: "active" | "archived" = "active") =>
    store.saveKnowledgeProject({ id, name: id, status, revision: (store.getKnowledgeProject(id)?.revision ?? 0) + 1, createdAt: AT, updatedAt: AT }, "fixture");
  // No product grant writer exists yet. Like C4, write fixture rows through
  // the store's sole guarded handle, retaining all fence and table triggers.
  const grant = (account: string, role: string, projectId: string | null) => database.prepare(
    "INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,?,?,?,?)",
  ).run(account, role, projectId === null ? "installation" : "project", projectId, AT);
  // Machine credentials only: owner principals and owner sessions are historical at schema 57 and
  // have no writer (D3-1a); their stored rows are read below from a real explicit conversion.
  const credential = (kind: "agent_token" | "worker_token" = "agent_token", expiresAt: string | null = null) => {
    const id = randomUUID(), principalId = randomUUID();
    store.savePrincipal({ id: principalId, kind: kind === "worker_token" ? "worker" : "agent", status: "active" }, "fixture");
    const row: CredentialAuthenticationRecord = { id, principalId, kind, label: "fixture", tokenPrefix: "fixture",
      verifierHash: createHash("sha256").update(randomUUID()).digest("hex"), status: "active", expiresAt, createdAt: AT, revokedAt: null, lastUsedAt: AT };
    storedCredentials(store).saveCredential(row, "fixture");
    return row;
  };
  /** account.disable's writer as the trusted operator runs it: status revoked, active credentials revoked, grants kept. */
  const disable = (id: string) => store.accountAdministration().disable(id, { protectLastAdmin: false, at: AT, sessionLimit: 100, author: OPERATOR });
  return { store, path, database, machine, grants, directory, project, grant, credential, disable };
}

/**
 * A released schema-49 installation with exactly one active owner and its
 * active owner session (the test-only legacy seed of what the removed
 * bootstrap wrote), then the real explicit upgrade (`upgrade inspect` and
 * `apply --expect`), which converts the owner into a human with the same ID,
 * grants it installation admin and revokes the session. No grant or
 * credential is written here. Returns the upgraded store under strict admission.
 */
async function convertedOwner() {
  const path = syntheticPaths("authorization-read-ports-owner-").databasePath;
  const released = openStoreAt49(path);
  let owner!: ReturnType<typeof seedLegacyOwner>;
  try {
    owner = seedLegacyOwner(ownedFixtureDatabase(released), { at: AT });
    if (released.schemaVersion() !== 49) throw new Error("The conversion fixture must start at the released schema 49.");
  } finally { released.close(); }
  await upgradeFixture(path);
  const store = new SqliteStateStore(path, undefined, { admission: "strict" }); stores.push(store);
  return { store, owner, machine: store.machineCredentialReader(), grants: store.accountGrantsReader() };
}

describe("store authorization read ports under strict admission", () => {
  it("reuses the installation policy read and sees the next committed token and generation", async () => {
    const { store } = fixture();
    await store.admission.run(() => {
      expect(store.schemaVersion()).toBe(SUPPORTED_SCHEMA_VERSION);
      const first = store.getAuthenticationPolicy();
      expect(first.token).toBeNull();
      const token = { id: randomUUID(), prefix: "fixture", verifierHash: createHash("sha256").update(randomUUID()).digest("hex"), createdAt: AT };
      store.saveAuthenticationPolicy({ mode: "token", token, generation: first.generation + 1 }, "fixture.policy", "fixture");
      const second = store.getAuthenticationPolicy();
      expect(second.token?.id).toBe(token.id);
      expect(second.token?.verifierHash === token.verifierHash).toBe(true);
      expect(second.generation).toBe(first.generation + 1);
      store.saveAuthenticationPolicy({ mode: "open", token: null, generation: second.generation + 1 }, "fixture.policy", "fixture");
      expect(store.getAuthenticationPolicy()).toEqual({ mode: "open", token: null, generation: second.generation + 1 });
    });
  });

  it.each(["agent_token", "worker_token"] as const)("returns only the stored facts of a committed %s and its principal", async kind => {
    const f = fixture();
    let id!: string;
    await f.store.admission.run(() => {
      const row = f.credential(kind); id = row.id;
      const read = f.machine.credential(id)!;
      expect(Object.keys(read).sort()).toEqual(["id", "principalId", "kind", "verifierHash", "status", "expiresAt", "createdAt", "revokedAt", "principal"].sort());
      expect(read.verifierHash === row.verifierHash).toBe(true);
      const { verifierHash: _hash, ...facts } = read; void _hash;
      expect(facts).toEqual({ id, principalId: row.principalId, kind, status: "active", expiresAt: null, createdAt: AT, revokedAt: null,
        principal: { id: row.principalId, kind: kind === "worker_token" ? "worker" : "agent", status: "active" } });
    });
    // An independent read-only fixture connection observes the committed row.
    const committed = unmanagedFixtureDatabase(f.path, { readonly: true });
    try { expect(committed.prepare("SELECT id FROM principal_credentials WHERE id=?").get(id)).toEqual({ id }); }
    finally { committed.close(); }
  });

  it("reports revocation, expiry and principal revocation without filtering or retaining a stale answer", async () => {
    const f = fixture();
    await f.store.admission.run(() => {
      const active = f.credential(), expired = f.credential("agent_token", "2020-01-01T00:00:00.000Z");
      expect(f.machine.credential(active.id)?.status).toBe("active");
      storedCredentials(f.store).revokeCredential(active.id, AT, "fixture");
      expect(f.machine.credential(active.id)?.status).toBe("revoked");
      expect(f.machine.credential(active.id)?.revokedAt).toBe(AT);
      expect(f.machine.credential(expired.id)?.expiresAt).toBe(expired.expiresAt);
      f.store.savePrincipal({ id: expired.principalId, kind: "agent", status: "revoked" }, "fixture");
      expect(f.machine.credential(expired.id)?.principal.status).toBe("revoked");
      expect(f.machine.credential(randomUUID())).toBeNull();
      for (const id of ["", "malformed", "' OR 1=1 --", null, undefined, 42, {}, [], Symbol("id")]) {
        expect(f.machine.credential(id as string)).toBeNull();
      }
    });
  });

  it("returns account kinds, revoked facts, empty and ordered grants, then observes deletion and principal changes", async () => {
    const f = fixture();
    await f.store.admission.run(() => {
      f.project("project-a"); f.project("project-b", "archived");
      for (const kind of ["agent", "worker"] as const) f.store.savePrincipal({ id: kind, kind, status: "active" }, "fixture");
      for (const id of ["admin", "human"]) humanAccounts(f.store).createHumanPrincipal({ id, kind: "human", status: "active" }, "fixture");
      f.grant("admin", "admin", null); f.grant("human", "reader", "project-b"); f.grant("human", "operator", "project-a");
      // The current installation admin is a human account; no owner principal can be written at this schema.
      expect(f.grants.accountGrants("admin")).toEqual({ kind: "human", status: "active", grants: [{ role: "admin", scopeKind: "installation", projectId: null }] });
      expect(f.grants.accountGrants("human")).toEqual({ kind: "human", status: "active", grants: [
        { role: "reader", scopeKind: "project", projectId: "project-b" }, { role: "operator", scopeKind: "project", projectId: "project-a" },
      ] });
      for (const kind of ["agent", "worker", "installation"]) expect(f.grants.accountGrants(kind)).toEqual({ kind, status: "active", grants: [] });
      expect(f.grants.accountGrants("missing")).toBeNull(); expect(f.grants.accountGrants("project-a")).toBeNull();
      f.database.prepare("DELETE FROM account_grants WHERE account_id='human' AND role='reader'").run();
      expect(f.grants.accountGrants("human")?.grants.map(row => row.role)).toEqual(["operator"]);
      // Disabled through the account.disable writer: the reader reports the status and keeps every stored grant.
      expect(f.disable("admin")).toMatchObject({ kind: "human", changed: true });
      expect(f.grants.accountGrants("admin")).toEqual({ kind: "human", status: "revoked", grants: [{ role: "admin", scopeKind: "installation", projectId: null }] });
      expect(f.disable("human")).toMatchObject({ kind: "human", changed: true });
      expect(f.grants.accountGrants("human")).toEqual({ kind: "human", status: "revoked", grants: [{ role: "operator", scopeKind: "project", projectId: "project-a" }] });
      f.store.savePrincipal({ id: "agent", kind: "agent", status: "revoked" }, "fixture");
      expect(f.grants.accountGrants("agent")).toEqual({ kind: "agent", status: "revoked", grants: [] });
    });
  });

  it("reads a converted former owner's historical owner session as revoked, and its admin grant through a later disable", async () => {
    const { store, owner, machine, grants } = await convertedOwner();
    await store.admission.run(() => {
      expect(store.schemaVersion()).toBe(SUPPORTED_SCHEMA_VERSION);
      // The upgrade, not this fixture, turned the owner into a human with the same ID and granted installation admin.
      expect(grants.accountGrants(owner.principalId)).toEqual({ kind: "human", status: "active", grants: [{ role: "admin", scopeKind: "installation", projectId: null }] });
      const session = machine.credential(owner.credentialId)!;
      expect(session.verifierHash).toMatch(/^[0-9a-f]{64}$/);
      const { verifierHash: _hash, revokedAt, ...facts } = session; void _hash;
      expect(facts).toEqual({ id: owner.credentialId, principalId: owner.principalId, kind: "owner_session", status: "revoked", expiresAt: null, createdAt: AT,
        principal: { id: owner.principalId, kind: "human", status: "active" } });
      expect(typeof revokedAt).toBe("string"); expect(new Date(revokedAt!).toISOString()).toBe(revokedAt);
      // Disabling the account keeps the historical row as it is (it was already revoked) and every stored grant.
      expect(store.accountAdministration().disable(owner.principalId, { protectLastAdmin: false, at: AT, sessionLimit: 100, author: OPERATOR }))
        .toMatchObject({ kind: "human", changed: true, revokedTokens: 0 });
      expect(machine.credential(owner.credentialId)).toMatchObject({ kind: "owner_session", status: "revoked", revokedAt, principal: { kind: "human", status: "revoked" } });
      expect(grants.accountGrants(owner.principalId)).toEqual({ kind: "human", status: "revoked", grants: [{ role: "admin", scopeKind: "installation", projectId: null }] });
      expect(store.getPrincipal(owner.principalId)).toEqual({ id: owner.principalId, kind: "human", status: "revoked" });
    });
  });

  it("keeps directory namespaces separate, includes archived projects and observes store writes on the next call", async () => {
    const f = fixture();
    await f.store.admission.run(() => {
      f.project("project-b", "archived"); f.project("project-a");
      const registration = addRegistration(f.store, { name: "Registration", repositoryPath: "/fixture/repo", port: 5432, executable: "node", args: [] });
      const row = f.directory.registration(registration.id)!;
      expect(row.id).toBe(registration.id); expect(row.projectId).toBeNull();
      expect(row.incarnation).toBeGreaterThan(0); expect(row.mappingVersion).toBeGreaterThanOrEqual(row.incarnation);
      // Parent changes use the guarded handle as in C4's mapping-act fixtures.
      f.database.transaction(() => {
        f.database.prepare("UPDATE project_mapping_clock SET value=value+1 WHERE singleton=1").run();
        f.database.prepare("UPDATE projects SET parent_project_id='project-a',mapping_version=(SELECT value FROM project_mapping_clock WHERE singleton=1) WHERE id=?").run(registration.id);
      })();
      const changed = f.directory.registration(registration.id)!;
      expect(changed.projectId).toBe("project-a"); expect(changed.incarnation).toBe(row.incarnation);
      expect(changed.mappingVersion).toBeGreaterThan(row.mappingVersion);
      expect(f.directory.project(registration.id)).toBeNull(); expect(f.directory.registration("project-a")).toBeNull();
      expect(f.directory.project("missing")).toBeNull(); expect(f.directory.registration("missing")).toBeNull();
      expect(f.directory.projects()).toEqual([{ id: "project-a", status: "active" }, { id: "project-b", status: "archived" }]);
      f.project("project-a", "archived");
      expect(f.directory.project("project-a")).toEqual({ id: "project-a", status: "archived" });
      f.store.removeProject(registration.id, "fixture");
      expect(f.directory.registration(registration.id)).toBeNull();
    });
  });

  it("preserves the C4 readers' fail-closed listing and grant bounds", async () => {
    const f = fixture();
    await f.store.admission.run(() => {
      f.store.savePrincipal({ id: "agent", kind: "agent", status: "active" }, "fixture");
      f.database.transaction(() => {
        f.database.prepare(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<?)
          INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at)
          SELECT 'bulk-'||n,'bulk','active',1,?,? FROM ids`).run(PROJECT_LIST_LIMIT, AT, AT);
        f.database.prepare(`INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at)
          SELECT 'agent',role,'project',id,? FROM knowledge_projects CROSS JOIN
          (SELECT 'reader' AS role UNION ALL SELECT 'operator' UNION ALL SELECT 'maintainer' UNION ALL SELECT 'secrets' UNION ALL SELECT 'executor')`).run(AT);
        f.grant("agent", "admin", null);
      })();
      expect(f.directory.projects()).toHaveLength(PROJECT_LIST_LIMIT);
      expect(f.grants.accountGrants("agent")?.grants).toHaveLength(ACCOUNT_GRANTS_READ_LIMIT);
      f.project("overflow"); f.grant("agent", "reader", "overflow");
      expect(() => f.directory.projects()).toThrow("Project listing exceeds its limit.");
      expect(() => f.grants.accountGrants("agent")).toThrow("Account grants exceed their read limit.");
    });
  });

  it("requires the same core admission as existing reads, including retained readers after a phase ends", async () => {
    const f = fixture();
    const reads = [() => f.store.getAuthenticationPolicy(), () => f.machine.credential("0".repeat(36)), () => f.machine.credential("malformed"),
      () => f.grants.accountGrants("installation"), () => f.directory.project("p"), () => f.directory.registration("r"), () => f.directory.projects()];
    const refused = () => { for (const read of reads) expect(read).toThrowError(expect.objectContaining({ code: "unadmitted" })); };
    refused();
    await f.store.admission.run(() => { for (const read of reads) expect(read).not.toThrow(); });
    refused();
    // Pin the refusal class as well as its code, as the existing store tests do.
    expect(reads[0]).toThrow(ExclusiveConnectionError);
  });

  it("changes neither the fence epoch, SQLite total changes, nor credential usage across any port calls", async () => {
    const f = fixture();
    await f.store.admission.run(() => {
      const row = f.credential(); f.project("project-a"); f.grant(row.principalId, "reader", "project-a");
      const epoch = () => f.database.prepare("SELECT epoch FROM security_checkpoint WHERE singleton=1").pluck().get();
      const changes = () => f.database.prepare("SELECT total_changes()").pluck().get();
      const beforeEpoch = epoch(), beforeChanges = changes();
      for (let index = 0; index < 3; index++) {
        f.store.getAuthenticationPolicy(); f.machine.credential(row.id); f.machine.credential(randomUUID()); f.machine.credential("malformed");
        f.grants.accountGrants(row.principalId); f.grants.accountGrants("missing");
        f.directory.registration("missing"); f.directory.project("project-a"); f.directory.projects();
      }
      expect(epoch() === beforeEpoch).toBe(true); expect(changes() === beforeChanges).toBe(true);
      expect(f.database.prepare("SELECT last_used_at FROM principal_credentials WHERE id=?").pluck().get(row.id)).toBe(AT);
    });
  });
});
