import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { resolveAppPaths, type AppPaths } from "../paths";
import { createControllerBackup, restoreControllerBackup } from "../controller-backup";
import { createControllerServer } from "../http-server";
import { AuthenticationService } from "../modules/authentication";
import type { CredentialAuthenticatedPrincipal, CredentialAuthenticationRecord, KnowledgePermission } from "../modules/identity";
import { leaseTokenHash } from "../modules/lifecycle";
import { SqliteStateStore } from "../infrastructure/sqlite";
import { createFencedAt49, openStoreAt, openStoreAt49 } from "../infrastructure/sqlite/fixtures/released-schema";
import { upgradeFixture } from "../infrastructure/sqlite/fixtures/protected-security";
import { seedLegacyAgent, seedLegacyOwner } from "../infrastructure/sqlite/fixtures/legacy-identity";
import { ownedFixtureDatabase } from "../unmanaged-sqlite-fixture";
import { AuthenticationRequestBudget } from "./authentication-request-budget";
import { createControllerOperationEligibility } from "./authentication-provider-lifetime";
import { buildOperationsRuntime } from "./operations-runtime";
import { maintainSecurityFence } from "./security-maintenance";
import { applyUpgrade, inspectUpgrade } from "./upgrade-maintenance";
import { addKnowledgeProject, addLegacyReservation, addRegistration, holdsInstallationToken, installationActor, knowledgeAuthority, runtimeAccess, storedCredentials } from "../../../tests/support/stored-state";

/*
 * The activation seen through the product, at the default (supported) target
 * and ceilings: a schema-49 backup restored into an existing and an empty
 * installation (restore, resume, inspect, apply), the rows the authority reset
 * leaves, the old tokens presented to the operation runner after it, and the
 * structure of an upgraded database against a fresh one. Every test runs full maintenance cycles: explicit 30 s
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
  it.each(["existing", "empty"])("is restored into an %s installation as 49, resumed to 64 pending, refused until the upgrade, then current", async destination => {
    const source = installation(), backup = join(source.dataDirectory, "..", "backup");
    const store = openStoreAt49(source.databasePath);
    try {
      addRegistration(store, { name: "Restored runtime", repositoryPath: "/code/restored", port: 3701, executable: "node", args: [] });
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
    expect(maintainSecurityFence(target, { action: "resume", expect: status.preflight, mode: "token" })).toMatchObject({ trusted: true, quarantined: true, schemaVersion: 64 });
    expect(version(target)).toBe(64);
    expect(marker(target)).toEqual({ state: "pending", plan_hash: null });
    expect(open(target)).toBe("upgrade_required");
    const inspection = inspectUpgrade(target);
    expect(inspection).toMatchObject({ state: "upgrade_needed", schemaVersion: 64, target: 64, marker: "pending" });
    const result = await applyUpgrade(target, { expect: inspection.planHash! }, { directory: join(target.dataDirectory, "..", "maintenance"), applicationVersion: "test" });
    expect(result).toMatchObject({ state: "current", planHash: inspection.planHash, schemaVersion: 64 });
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
 * any more (D3-1a), so those rows are the test-only legacy seed and the
 * writers of the test support, with the owner as their sponsor and author as
 * the old builds wrote them. The rows of the installation name the author a token-mode
 * installation records.
 *
 * The agent's Knowledge grants, before the reset and after it, are legacy
 * rows too: the installation's grant administration was removed (D3-1b,
 * `role.grant` replaced it), so {@link legacyKnowledgeGrant} writes them
 * with the removed method's checks and its author, the installation actor.
 *
 * These are the stored rows only. Nothing at this schema can be asked who a
 * caller is: the operation runner needs the current one, where the next suite
 * presents the old tokens to it.
 */
const OWNER_TARGET = 56;
/**
 * Test-only: an agent's Knowledge grant as the removed installation
 * `setKnowledgeGrant` wrote it, through the test support, with the same
 * refusals (an active agent and project, at least one permission, never
 * `knowledge:approve`; the type admits only known permissions), the same
 * sorted unique permission list and the same audit author, the installation
 * actor's principal. It proves nothing about how a grant is
 * issued today.
 */
function legacyKnowledgeGrant(store: SqliteStateStore, actor: CredentialAuthenticatedPrincipal, principalId: string, projectId: string, permissions: KnowledgePermission[]): void {
  expect(actor).toMatchObject({ principalKind: "installation", authenticationMethod: "installation_token" });
  expect(store.getPrincipal(principalId)).toMatchObject({ kind: "agent", status: "active" });
  expect(store.getKnowledgeProject(projectId)).toMatchObject({ status: "active" });
  expect(permissions.length).toBeGreaterThan(0);
  expect(permissions).not.toContain("knowledge:approve");
  knowledgeAuthority(store).saveKnowledgeProjectGrant({ principalId, projectId, permissions: [...new Set(permissions)].sort(), revokedAt: null }, actor.principalId);
}
/** A historical agent bearer in the stored `wts_<id>_<secret>` shape, with the plain verifier every released build wrote. */
function releasedAgentCredential(principalId: string, label: string, at: string): { token: string; record: CredentialAuthenticationRecord } {
  const id = randomUUID(), token = `wts_${id}_${randomBytes(32).toString("hex")}`;
  return { token, record: { id, principalId, kind: "agent_token", label, tokenPrefix: `wts_${id}`,
    verifierHash: createHash("sha256").update(token, "utf8").digest("hex"), status: "active", expiresAt: null, createdAt: at, revokedAt: null, lastUsedAt: null } };
}
describe("the rows the authority reset leaves, at the last schema with owners", () => {
  it("revokes every old credential and grant, keeps the old scopes, releases claims, and keeps the installation token, policy, accounts, passwords and factors", async () => {
    const paths = installation(), store = openStoreAt49(paths.databasePath);
    let seeded: { installationToken: string; agentId: string; projectId: string; ownerId: string };
    try {
      const authentication = new AuthenticationService(store), installationToken = authentication.generateToken("local-cli").token;
      const installer = installationActor(store);
      expect(installer).toMatchObject({ principalKind: "installation", authenticationMethod: "installation_token" });
      const owner = seedLegacyOwner(ownedFixtureDatabase(store));
      const project = addKnowledgeProject(store, "Kept knowledge", installer);
      const agent = { id: seedLegacyAgent(ownedFixtureDatabase(store), owner.principalId) };
      legacyKnowledgeGrant(store, installer, agent.id, project.id, ["knowledge:read"]);
      // A historical agent token, by the installation actor, as a released build stored it (`issueAgentToken`
      // was removed, D3-1c): the active agent and the plain verifier.
      const at = new Date().toISOString();
      const old = releasedAgentCredential(agent.id, "old", at);
      storedCredentials(store).saveCredential(old.record, installer.principalId);
      const runtime = addRegistration(store, { name: "Kept runtime", repositoryPath: "/code/kept-runtime", port: 3702, executable: "node", args: [] });
      // The owner-sponsored delegation and its scoped credential.
      expect(runtimeAccess(store).saveRuntimeDelegation({ principalId: agent.id, projectId: runtime.id, sponsorId: owner.principalId, actions: ["projects:read"], revision: 1, expiresAt: null, updatedAt: at, revokedAt: null }, 0, owner.principalId)).toBe(true);
      const scoped = releasedAgentCredential(agent.id, "scoped", at), scopedId = scoped.record.id;
      runtimeAccess(store).issueScopedCredential(scoped.record, [{ credentialId: scopedId, projectId: runtime.id, actions: ["projects:read"], createdAt: at }], owner.principalId);
      // A worker's token as a released build stored it; nothing issues or accepts one any more (D3-12).
      const worker = { id: randomUUID() }, releasedWorker = releasedAgentCredential(worker.id, "worker", at);
      store.savePrincipal({ id: worker.id, kind: "worker", status: "active" }, installer.principalId);
      storedCredentials(store).saveCredential({ ...releasedWorker.record, kind: "worker_token" }, installer.principalId);
      // Before the reset: every seeded credential and the grant are active.
      expect([old.record.id, scopedId, releasedWorker.record.id].map(id => storedCredentials(store).getCredentialForAuthentication(id)?.status)).toEqual(["active", "active", "active"]);
      expect(knowledgeAuthority(store).listKnowledgeProjectGrants(agent.id)).toMatchObject([{ projectId: project.id, revokedAt: null }]);
      addLegacyReservation(store, { projectId: runtime.id, worktreePath: "/code/kept-runtime", kind: "agent", owner: "agent:mcp:old", reason: "old claim",
        ttlSeconds: 600, maximumLifetimeSeconds: 1200, leaseTokenHash: leaseTokenHash("old-claim"), idempotencyKey: "old-claim" });
      // A provider account with a password and a TOTP factor, written on the store's own guarded handle.
      (store as unknown as { database: Database.Database }).database.exec(`
        INSERT INTO authentication_ba_user(id,name,email,emailVerified,createdAt,updatedAt,twoFactorEnabled) VALUES('subject','Owner','owner@fixture.invalid',0,'now','now',1);
        INSERT INTO authentication_ba_account(id,accountId,providerId,userId,password,createdAt,updatedAt) VALUES('account','subject','credential','subject','password-hash','now','now');
        INSERT INTO authentication_provider_subjects(provider_id,subject,principal_id,status,linked_at,revoked_at) VALUES('better-auth','subject','${owner.principalId}','active','2026-11-01T00:00:00.000Z',NULL);
        INSERT INTO authentication_account_policies VALUES('better-auth','subject',1,1,1,0,'2026-11-01T00:00:00.000Z');
        INSERT INTO authentication_ba_two_factor(id,secret,backupCodes,userId,verified) VALUES('factor','ciphertext','codes','subject',1);`);
      seeded = { installationToken, agentId: agent.id, projectId: project.id, ownerId: owner.principalId };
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
      // The installation token and the mode are kept.
      expect(holdsInstallationToken(store2, seeded.installationToken)).toBe(true);
      expect(store2.getAuthenticationPolicy().mode).toBe("token");
      // The grant reset is separate from the token reset: a new grant is a new active row.
      const installer = installationActor(store2);
      expect(installer).toMatchObject({ principalKind: "installation", authenticationMethod: "installation_token" });
      expect(knowledgeAuthority(store2).listKnowledgeProjectGrants(seeded.agentId).filter(grant => grant.revokedAt === null)).toEqual([]);
      legacyKnowledgeGrant(store2, installer, seeded.agentId, seeded.projectId, ["knowledge:read"]);
      expect(knowledgeAuthority(store2).listKnowledgeProjectGrants(seeded.agentId)).toMatchObject([{ projectId: seeded.projectId, revokedAt: null }]);
    } finally { store2.close(); }
  }, CYCLE);
});

describe("the operation runner after the upgrade", () => {
  it("refuses the owner, agent, scoped and worker token of the old release, and gives a new token of the same agent no project before a new grant", async () => {
    const paths = installation(), old = openStoreAt49(paths.databasePath), at = new Date().toISOString();
    let agentId: string, projectId: string, registrationId: string, tokens: Record<string, string>;
    try {
      new AuthenticationService(old).generateToken("local-cli");
      const installer = installationActor(old), owner = seedLegacyOwner(ownedFixtureDatabase(old)), workerId = randomUUID();
      agentId = seedLegacyAgent(ownedFixtureDatabase(old), owner.principalId);
      projectId = addKnowledgeProject(old, "Kept knowledge", installer).id;
      legacyKnowledgeGrant(old, installer, agentId, projectId, ["knowledge:read"]);
      registrationId = addRegistration(old, { name: "Kept runtime", repositoryPath: "/code/kept-runtime", port: 3702, executable: "node", args: [] }).id;
      const generic = releasedAgentCredential(agentId, "generic", at), scoped = releasedAgentCredential(agentId, "scoped", at), worker = releasedAgentCredential(workerId, "worker", at);
      storedCredentials(old).saveCredential(generic.record, installer.principalId);
      expect(runtimeAccess(old).saveRuntimeDelegation({ principalId: agentId, projectId: registrationId, sponsorId: owner.principalId, actions: ["projects:read"], revision: 1, expiresAt: null, updatedAt: at, revokedAt: null }, 0, owner.principalId)).toBe(true);
      runtimeAccess(old).issueScopedCredential(scoped.record, [{ credentialId: scoped.record.id, projectId: registrationId, actions: ["projects:read"], createdAt: at }], owner.principalId);
      old.savePrincipal({ id: workerId, kind: "worker", status: "active" }, installer.principalId);
      storedCredentials(old).saveCredential({ ...worker.record, kind: "worker_token" }, installer.principalId);
      tokens = { owner: owner.token, agent: generic.token, scoped: scoped.token, worker: worker.token };
      // Each is a live credential of its installation, so only the upgrade can be what ends it.
      for (const [name, token] of Object.entries(tokens)) {
        expect(storedCredentials(old).getCredentialForAuthentication(token.slice(4, 40)), name).toMatchObject({ status: "active", revokedAt: null, verifierHash: createHash("sha256").update(token, "utf8").digest("hex") });
      }
    } finally { old.close(); }
    expect(await upgradeFixture(paths.databasePath)).toMatch(/^[0-9a-f]{64}$/);

    const store = new SqliteStateStore(paths.databasePath);
    // Account mode is the one that takes agent tokens; the listener, the runner and the verifiers are the product's.
    const operations = buildOperationsRuntime({
      store, activeMode: "better-auth", now: Date.now, logs: { controller() {} }, provider: null, requestBudget: new AuthenticationRequestBudget(16, 4),
      eligibility: createControllerOperationEligibility({ maintenance: () => false, stopping: () => false, configurationRestartRequired: () => false, runtime: () => undefined }),
      projectReads: { placement: { statusSummary: () => ({ phase: "stopped", worktreePath: null, startedAt: null }) }, git: { listTrees: async () => [], worktreeDirty: async () => false } },
      listeners: { api: () => true },
    });
    const controller = createControllerServer({ webRoot: paths.dataDirectory, operations, authentication: { mode: () => "better-auth" } });
    try {
      await new Promise<void>((resolve, reject) => { controller.server.once("error", reject); controller.server.listen(0, "127.0.0.1", resolve); });
      const base = `http://127.0.0.1:${(controller.server.address() as AddressInfo).port}/api/operations`;
      const ask = async (token: string, operation: string, input: object = {}) => {
        const response = await fetch(`${base}/${operation}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(input) });
        const text = await response.text();
        expect(text, operation).not.toContain(token);
        return { status: response.status, body: JSON.parse(text) as unknown };
      };
      const refused = (status: number, reason: string) => ({ status, body: { error: { reason } } });
      for (const [name, token] of Object.entries(tokens)) for (const [operation, input] of [["session.describe", {}], ["project.list", {}], ["project.status", { projectId }]] as const) {
        expect(await ask(token, operation, input), `${name}: ${operation}`).toMatchObject(refused(401, "invalid_credential"));
      }

      const tokenId = randomUUID(), token = `wts_${tokenId}_${randomBytes(32).toString("hex")}`;
      store.accountAdministration().issueToken({ accountId: agentId, tokenId, label: "new", verifierHash: createHash("sha256").update(token, "utf8").digest("hex"),
        expiresAt: "2999-01-01T00:00:00.000Z", at: new Date().toISOString(), author: { principalId: "installation", authenticationMethod: "installation_token" } });
      expect(await ask(token, "session.describe")).toMatchObject({ status: 200, body: { actor: { kind: "agent" } } });
      // The registration's parent is a project the upgrade made. Neither the old grant nor the old delegation opens one.
      const database = ownedFixtureDatabase(store);
      const parentId = database.prepare("SELECT parent_project_id FROM projects WHERE id=?").pluck().get(registrationId) as string;
      expect(parentId).toEqual(expect.any(String));
      expect(await ask(token, "project.list")).toMatchObject({ status: 200, body: { items: [] } });
      for (const id of [projectId, parentId]) expect(await ask(token, "project.status", { projectId: id })).toMatchObject(refused(404, "resource_not_found"));
      // A new grant alone changes that, for its own project.
      database.prepare("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,'reader','project',?,?)").run(agentId, projectId, at);
      expect(await ask(token, "project.status", { projectId })).toMatchObject({ status: 200, body: { projectId } });
      expect(await ask(token, "project.status", { projectId: parentId })).toMatchObject(refused(404, "resource_not_found"));
    } finally { await controller.close(); store.close(); }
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
