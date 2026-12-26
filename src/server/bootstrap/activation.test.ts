import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { resolveAppPaths, type AppPaths } from "../paths";
import { createControllerBackup, restoreControllerBackup } from "../controller-backup";
import { AuthenticationService } from "../modules/authentication";
import { IdentityService, type CredentialAuthenticatedPrincipal, type CredentialAuthenticationRecord, type InstallationAuthority, type KnowledgePermission } from "../modules/identity";
import { leaseTokenHash } from "../modules/lifecycle";
import { legacyAgentTokens } from "../legacy-agent-token-fixture";
import { SqliteStateStore } from "../infrastructure/sqlite";
import { createFencedAt49, openStoreAt, openStoreAt49 } from "../infrastructure/sqlite/fixtures/released-schema";
import { upgradeFixture } from "../infrastructure/sqlite/fixtures/protected-security";
import { seedLegacyAgent, seedLegacyOwner } from "../infrastructure/sqlite/fixtures/legacy-identity";
import { ownedFixtureDatabase } from "../unmanaged-sqlite-fixture";
import { maintainSecurityFence } from "./security-maintenance";
import { applyUpgrade, inspectUpgrade } from "./upgrade-maintenance";

/*
 * The activation seen through the product, at the default (supported) target
 * and ceilings: a schema-49 backup restored into an existing and an empty
 * installation (restore, resume, inspect, apply), the authority reset as the
 * application's services see it, and the structure of an upgraded database
 * against a fresh one. Every test runs full maintenance cycles: explicit 30 s
 * timeouts, since the hosted runner is about twice as slow as a workstation.
 */
const CYCLE = 30_000;
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const installation = (name = "data"): AppPaths => { const root = mkdtempSync(join(tmpdir(), "activation-")); roots.push(root); return resolveAppPaths(join(root, name)); };
const raw = <T,>(paths: AppPaths, read: (database: Database.Database) => T): T => {
  const database = new Database(paths.databasePath, { readonly: true, fileMustExist: true });
  try { return read(database); } finally { database.close(); }
};
const version = (paths: AppPaths) => raw(paths, database => database.prepare("SELECT max(version) FROM schema_migrations").pluck().get() as number);
const marker = (paths: AppPaths) => raw(paths, database => database.prepare("SELECT state, plan_hash FROM upgrade_marker").get());
const code = (operation: () => unknown) => { try { operation(); } catch (error) { return (error as { code?: string }).code; } return "opened"; };
const open = (paths: AppPaths) => code(() => new SqliteStateStore(paths.databasePath).close());

describe("a schema-49 backup restored at the default ceilings", () => {
  it.each(["existing", "empty"])("is restored into an %s installation as 49, resumed to 62 pending, refused until the upgrade, then current", async destination => {
    const source = installation(), backup = join(source.dataDirectory, "..", "backup");
    const store = openStoreAt49(source.databasePath);
    try {
      store.addProject({ name: "Restored runtime", repositoryPath: "/code/restored", port: 3701, executable: "node", args: [] });
      await createControllerBackup(store, backup, { applicationVersion: "test", attachmentDirectory: source.knowledgeAttachmentDirectory });
    } finally { store.close(); }
    const target = installation();
    if (destination === "existing") new SqliteStateStore(target.databasePath).close();
    else mkdirSync(target.dataDirectory, { recursive: true, mode: 0o700 });
    // The real verified backup and the restore journal.
    restoreControllerBackup(backup, target.databasePath, target.knowledgeAttachmentDirectory);
    expect(version(target)).toBe(49);
    expect(open(target)).toBe("security_fence_recovery_required");
    const status = maintainSecurityFence(target, { action: "inspect" });
    expect(status).toMatchObject({ trusted: false, establishmentAllowed: false, schemaVersion: 49 });
    expect(maintainSecurityFence(target, { action: "resume", expect: status.preflight, mode: "token" })).toMatchObject({ trusted: true, quarantined: true, schemaVersion: 62 });
    expect(version(target)).toBe(62);
    expect(marker(target)).toEqual({ state: "pending", plan_hash: null });
    expect(open(target)).toBe("upgrade_required");
    const inspection = inspectUpgrade(target);
    expect(inspection).toMatchObject({ state: "upgrade_needed", schemaVersion: 62, target: 62, marker: "pending" });
    const result = await applyUpgrade(target, { expect: inspection.planHash! }, { directory: join(target.dataDirectory, "..", "maintenance"), applicationVersion: "test" });
    expect(result).toMatchObject({ state: "current", planHash: inspection.planHash, schemaVersion: 62 });
    expect(marker(target)).toEqual({ state: "complete", plan_hash: inspection.planHash });
    const restored = new SqliteStateStore(target.databasePath);
    try { expect(restored.listProjects().map(project => project.name)).toEqual(["Restored runtime"]); } finally { restored.close(); }
  }, CYCLE);
});

/**
 * Historical: the reset with a live owner, as an upgrade to 56 leaves it. From
 * step 57 the upgrade converts the owner to a human account, and recovering an
 * owner session no longer exists; that conversion and its reset are covered in
 * `owner-continuity-upgrade.test.ts`. Pinned at the last target with owners.
 *
 * The schema-49 image is explicit historical input. No product writer creates
 * an owner, an owner session, an agent below step 57, or a runtime delegation
 * any more (D3-1a), so those rows are the test-only legacy seed and the store's
 * own runtime writers, with the owner as their sponsor and author as the old
 * builds wrote them. Everything still issued through the identity service is
 * issued by the real token-mode installation actor, before and after.
 *
 * The agent's Knowledge grants, before the reset and after it, are legacy
 * rows too: the installation's grant administration was removed (D3-1b,
 * `role.grant` replaced it), so {@link legacyKnowledgeGrant} writes them
 * through the store's own writer with the removed method's checks and its
 * author, the real installation actor.
 */
const OWNER_TARGET = 56;
/**
 * Test-only: an agent's Knowledge grant as the removed installation
 * `setKnowledgeGrant` wrote it, on the store's own writer, with the same
 * refusals (an active agent and project, at least one permission, never
 * `knowledge:approve`; the type admits only known permissions), the same
 * sorted unique permission list and the same audit author, the authenticated
 * installation actor's principal. It proves nothing about how a grant is
 * issued today.
 */
function legacyKnowledgeGrant(store: SqliteStateStore, actor: CredentialAuthenticatedPrincipal, principalId: string, projectId: string, permissions: KnowledgePermission[]): void {
  expect(actor).toMatchObject({ principalKind: "installation", authenticationMethod: "installation_token" });
  expect(store.getPrincipal(principalId)).toMatchObject({ kind: "agent", status: "active" });
  expect(store.getKnowledgeProject(projectId)).toMatchObject({ status: "active" });
  expect(permissions.length).toBeGreaterThan(0);
  expect(permissions).not.toContain("knowledge:approve");
  store.saveKnowledgeProjectGrant({ principalId, projectId, permissions: [...new Set(permissions)].sort(), revokedAt: null }, actor.principalId);
}
/**
 * Test-only: the installation authority as a released (pre-D3-1c) build gave
 * it to the identity service, without the current `mode()`. The identity
 * service then checks every agent and worker token against the plain SHA-256
 * of the whole token, the only verifier those builds wrote, so the historical
 * tokens of the schema-49 image are proven against the verifier they were
 * stored with, not the token-mode sandbox verifier of today. It decides
 * nothing itself: the current installation actor and the credential policy
 * are the real authentication service's.
 */
function releasedAuthority(authentication: AuthenticationService): InstallationAuthority {
  return {
    isCurrentInstallationActor: actor => authentication.isCurrentInstallationActor(actor),
    permitsCredential: actor => authentication.permitsCredential(actor),
  };
}
/** A historical agent bearer in the stored `wts_<id>_<secret>` shape, with the plain verifier every released build wrote. */
function releasedAgentCredential(principalId: string, label: string, at: string): { token: string; record: CredentialAuthenticationRecord } {
  const id = randomUUID(), token = `wts_${id}_${randomBytes(32).toString("hex")}`;
  return { token, record: { id, principalId, kind: "agent_token", label, tokenPrefix: `wts_${id}`,
    verifierHash: createHash("sha256").update(token, "utf8").digest("hex"), status: "active", expiresAt: null, createdAt: at, revokedAt: null, lastUsedAt: null } };
}
describe("the authority reset as the product sees it, at the last schema with owners", () => {
  it("rejects every old credential, leaves old grants and scopes conferring nothing, releases claims, and keeps the installation token, policy, accounts, passwords and factors", async () => {
    const paths = installation(), store = openStoreAt49(paths.databasePath);
    let seeded: { installationToken: string; ownerToken: string; agentToken: string; scopedToken: string; workerToken: string; agentId: string; projectId: string; runtimeId: string; ownerId: string };
    try {
      const authentication = new AuthenticationService(store), installationToken = authentication.generateToken("local-cli").token;
      const installationActor = authentication.authenticateInstallation(installationToken)!;
      expect(installationActor).toMatchObject({ principalKind: "installation", authenticationMethod: "installation_token" });
      // The identity service as the released build composed it: every token it authenticates below has the plain verifier.
      const identity = new IdentityService(store, undefined, undefined, undefined, releasedAuthority(authentication), store);
      const owner = seedLegacyOwner(ownedFixtureDatabase(store)), ownerToken = owner.token;
      const project = identity.createKnowledgeProject({ name: "Kept knowledge" }, installationActor);
      const agent = { id: seedLegacyAgent(ownedFixtureDatabase(store), owner.principalId) };
      legacyKnowledgeGrant(store, installationActor, agent.id, project.id, ["knowledge:read"]);
      // A historical agent token, by the installation actor, as a released build stored it (`issueAgentToken`
      // was removed, D3-1c): the store's own writer, the active agent, and the plain verifier.
      const at = new Date().toISOString();
      identity.requireOwnerSession(installationActor);
      const old = releasedAgentCredential(agent.id, "old", at), agentToken = old.token;
      store.saveCredential(old.record, installationActor.principalId);
      const runtime = store.addProject({ name: "Kept runtime", repositoryPath: "/code/kept-runtime", port: 3702, executable: "node", args: [] });
      // The owner-sponsored delegation and its scoped credential, through the store's runtime writers.
      expect(store.saveRuntimeDelegation({ principalId: agent.id, projectId: runtime.id, sponsorId: owner.principalId, actions: ["projects:read"], revision: 1, expiresAt: null, updatedAt: at, revokedAt: null }, 0, owner.principalId)).toBe(true);
      const scoped = releasedAgentCredential(agent.id, "scoped", at), scopedId = scoped.record.id, scopedToken = scoped.token;
      store.issueScopedCredential(scoped.record, [{ credentialId: scopedId, projectId: runtime.id, actions: ["projects:read"], createdAt: at }], owner.principalId);
      // A worker's token as a released build stored it; nothing issues or accepts one any more (D3-12).
      const worker = { id: randomUUID() }, releasedWorker = releasedAgentCredential(worker.id, "worker", at), workerToken = releasedWorker.token;
      store.savePrincipal({ id: worker.id, kind: "worker", status: "active" }, installationActor.principalId);
      store.saveCredential({ ...releasedWorker.record, kind: "worker_token" }, installationActor.principalId);
      // Before the reset: the agent tokens authenticate and the grant confers access; the owner session and the worker token authenticate nothing.
      expect(identity.authenticateBearer(scopedToken)).toMatchObject({ principalId: agent.id, credentialId: scopedId });
      expect(() => identity.authorizeKnowledge(identity.authenticateBearer(agentToken), project.id, "knowledge:read")).not.toThrow();
      expect(() => identity.authenticateBearer(workerToken)).toThrow();
      expect(() => identity.authenticateBearer(ownerToken)).toThrow();
      store.acquireReservation({ projectId: runtime.id, worktreePath: "/code/kept-runtime", kind: "agent", owner: "agent:mcp:old", reason: "old claim",
        ttlSeconds: 600, maximumLifetimeSeconds: 1200, leaseTokenHash: leaseTokenHash("old-claim"), idempotencyKey: "old-claim" });
      // A provider account with a password and a TOTP factor, written on the store's own guarded handle.
      (store as unknown as { database: Database.Database }).database.exec(`
        INSERT INTO authentication_ba_user(id,name,email,emailVerified,createdAt,updatedAt,twoFactorEnabled) VALUES('subject','Owner','owner@fixture.invalid',0,'now','now',1);
        INSERT INTO authentication_ba_account(id,accountId,providerId,userId,password,createdAt,updatedAt) VALUES('account','subject','credential','subject','password-hash','now','now');
        INSERT INTO authentication_provider_subjects(provider_id,subject,principal_id,status,linked_at,revoked_at) VALUES('better-auth','subject','${owner.principalId}','active','2026-11-01T00:00:00.000Z',NULL);
        INSERT INTO authentication_account_policies VALUES('better-auth','subject',1,1,1,0,'2026-11-01T00:00:00.000Z');
        INSERT INTO authentication_ba_two_factor(id,secret,backupCodes,userId,verified) VALUES('factor','ciphertext','codes','subject',1);`);
      seeded = { installationToken, ownerToken, agentToken, scopedToken, workerToken, agentId: agent.id, projectId: project.id, runtimeId: runtime.id, ownerId: owner.principalId };
    } finally { store.close(); }
    const kept = () => raw(paths, database => Object.fromEntries(["authentication_ba_user", "authentication_ba_account", "authentication_ba_two_factor", "authentication_provider_subjects", "authentication_account_policies", "knowledge_history"]
      .map(table => [table, database.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all()])));
    const before = kept(), policy = raw(paths, database => database.prepare("SELECT value_json FROM controller_settings WHERE key='authentication'").pluck().get());
    expect(await upgradeFixture(paths.databasePath, { target: OWNER_TARGET })).toMatch(/^[0-9a-f]{64}$/);
    expect(kept()).toEqual(before);
    expect(raw(paths, database => database.prepare("SELECT value_json FROM controller_settings WHERE key='authentication'").pluck().get())).toBe(policy);
    // The six old grant tables: every row is revoked; claims are released.
    raw(paths, database => {
      for (const table of ["knowledge_project_grants", "knowledge_role_bindings", "runtime_delegations", "runtime_human_memberships", "remote_principal_project_grants", "remote_worker_project_grants"]) {
        expect(database.prepare(`SELECT count(*) FROM ${table} WHERE revoked_at IS NULL`).pluck().get(), table).toBe(0);
      }
      expect(database.prepare("SELECT count(*) FROM knowledge_project_grants").pluck().get()).toBe(1);
      expect(database.prepare("SELECT count(*) FROM runtime_credential_scopes").pluck().get()).toBe(1);
      expect(database.prepare("SELECT count(*) FROM reservations WHERE released_at IS NULL").pluck().get()).toBe(0);
      expect(database.prepare("SELECT count(*) FROM principal_credentials WHERE status='active'").pluck().get()).toBe(0);
      // The owner row is kept as it was; its session is revoked and nothing can recover a new one.
      expect(database.prepare("SELECT kind,status FROM remote_principals WHERE id=?").get(seeded.ownerId)).toEqual({ kind: "owner", status: "active" });
    });
    const store2 = openStoreAt(paths.databasePath, OWNER_TARGET);
    try {
      const authentication = new AuthenticationService(store2), identity = new IdentityService(store2, undefined, undefined, undefined, authentication, store2);
      // The reset, not a verifier change, refuses them: the released composition, which checks the plain verifier
      // they were stored with, refuses them too, and so does today's token-mode composition.
      const released = new IdentityService(store2, undefined, undefined, undefined, releasedAuthority(authentication), store2);
      for (const token of [seeded.ownerToken, seeded.agentToken, seeded.scopedToken, seeded.workerToken]) {
        expect(() => released.authenticateBearer(token)).toThrow();
        expect(() => identity.authenticateBearer(token)).toThrow();
      }
      // The installation token and the mode are kept.
      expect(authentication.verifyInstallationToken(seeded.installationToken)).toBe(true);
      expect(store2.getAuthenticationPolicy().mode).toBe("token");
      // The kept installation token, then a new agent credential without a new grant: still denied (the grant reset is separate from the token reset).
      const installationActor = authentication.authenticateInstallation(seeded.installationToken)!;
      expect(installationActor).toMatchObject({ principalKind: "installation", authenticationMethod: "installation_token" });
      const fresh = identity.authenticateBearer(legacyAgentTokens(store2, identity, installationActor).issue({ principalId: seeded.agentId, label: "new" }).token);
      expect(() => identity.authorizeKnowledge(fresh, seeded.projectId, "knowledge:read")).toThrow();
      expect(() => identity.authorizeRuntime(fresh, seeded.runtimeId, "projects:read")).toThrow();
      // An explicit new grant gives access again.
      legacyKnowledgeGrant(store2, installationActor, seeded.agentId, seeded.projectId, ["knowledge:read"]);
      expect(() => identity.authorizeKnowledge(fresh, seeded.projectId, "knowledge:read")).not.toThrow();
    } finally { store2.close(); }
  }, CYCLE);
});

describe("a fresh and an upgraded database", () => {
  it("have the same tables, indexes, triggers and migration checksums; only the marker's plan hash and the continuity record's origin tell them apart", async () => {
    const fresh = installation(), upgraded = installation();
    new SqliteStateStore(fresh.databasePath).close();
    createFencedAt49(upgraded.databasePath);
    const planHash = await upgradeFixture(upgraded.databasePath);
    const structure = (paths: AppPaths) => raw(paths, database => ({
      catalogue: database.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all(),
      migrations: database.prepare("SELECT version, name, checksum FROM schema_migrations ORDER BY version").all(),
    }));
    expect(structure(upgraded)).toEqual(structure(fresh));
    expect(marker(fresh)).toEqual({ state: "complete", plan_hash: null });
    expect(marker(upgraded)).toEqual({ state: "complete", plan_hash: planHash });
    // Neither had an owner: the fresh record has no plan, the upgrade's names its plan; neither has an identity or a member.
    const continuity = (paths: AppPaths) => raw(paths, database => ({ record: database.prepare("SELECT format,origin,owners,identity,plan_hash FROM owner_continuity").all(),
      members: database.prepare("SELECT count(*) FROM owner_continuity_members").pluck().get() }));
    expect(continuity(fresh)).toEqual({ record: [{ format: 1, origin: "fresh", owners: 0, identity: null, plan_hash: null }], members: 0 });
    expect(continuity(upgraded)).toEqual({ record: [{ format: 1, origin: "upgrade", owners: 0, identity: null, plan_hash: planHash }], members: 0 });
    for (const paths of [fresh, upgraded]) expect(open(paths)).toBe("opened");
  }, CYCLE);
});
