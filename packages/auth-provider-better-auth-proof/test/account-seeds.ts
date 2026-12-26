import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { SqliteStateStore } from "@/server/infrastructure/sqlite";
import { openStoreAt49 } from "@/server/infrastructure/sqlite/fixtures/released-schema";
import { upgradeFixture } from "@/server/infrastructure/sqlite/fixtures/protected-security";
import { ownedFixtureDatabase } from "@/server/unmanaged-sqlite-fixture";
import { OPERATOR_PRINCIPAL_ID, type CredentialAuthenticatedPrincipal, type IdentityService, type KnowledgeProject } from "@/server/modules/identity";
import type { RuntimeAction } from "@/shared/contracts/runtime-access";

/**
 * Synthetic schema-58 account seeds for the provider proofs (D3-1a). Test
 * only: they write rows through the store's own writers, never through an
 * owner session, an owner row or an identity-service administration method,
 * and they grant nothing implicitly. A human comes from the account.create
 * writer, attributed to the reserved local operator; machine credentials are
 * synthetic rows in the product's token format. Call them inside an admitted
 * core phase when the store requires admission.
 */
/**
 * The stored audit author of the seeds: the reserved operator with the exact
 * provenance `local_lock` an offline operation records while holding the
 * database lock. A synthetic stored label only; it authorizes nothing.
 */
export const SEED_AUTHOR = Object.freeze({ principalId: OPERATOR_PRINCIPAL_ID, authenticationMethod: "local_lock" });
const now = () => new Date().toISOString();

/**
 * The identity service a seeded agent token will be presented to. By default a
 * seed stores the plain SHA-256 of the whole token, as earlier releases did,
 * which an identity service without a mode, or in legacy or better-auth mode,
 * checks. A seed whose token a token-mode identity service will authenticate
 * names that service explicitly: the seed then stores the verifier it expects
 * for an agent token (`syntheticAgentTokenVerifier`), because token mode
 * refuses the plain verifier an account token carries (OPEN-19). The seed never
 * picks the verifier itself, worker tokens always keep the plain one, and a
 * verified actor still counts only on the service that verified its token.
 */
export type SeedVerifier = Pick<IdentityService, "syntheticAgentTokenVerifier">;
function verifierOf(token: string, kind: "agent_token" | "worker_token", identity?: SeedVerifier): string {
  return kind === "agent_token" && identity ? identity.syntheticAgentTokenVerifier(token) : createHash("sha256").update(token, "utf8").digest("hex");
}

/** An active human account with no credential, grant, enrollment or role. */
export function seedHuman(store: SqliteStateStore, id: string = randomUUID()): string {
  store.accountAdministration().create(id, "human", now(), SEED_AUTHOR);
  return id;
}

/** An active agent account with no credential or grant. */
export function seedAgent(store: SqliteStateStore, id: string = randomUUID()): string {
  store.accountAdministration().create(id, "agent", now(), SEED_AUTHOR);
  return id;
}

/** An active worker principal. Workers are not accounts. */
export function seedWorker(store: SqliteStateStore, id: string = randomUUID()): string {
  store.savePrincipal({ id, kind: "worker", status: "active" }, "fixture");
  return id;
}

export interface SeededToken { token: string; credential: { id: string }; actor: CredentialAuthenticatedPrincipal }
/** One active agent or worker bearer in the product's `wts_<id>_<secret>` format, stored only as its verifier (see `SeedVerifier`). */
export function seedToken(store: SqliteStateStore, principalId: string, kind: "agent_token" | "worker_token", label = "fixture", expiresAt: string | null = null, identity?: SeedVerifier): SeededToken {
  const id = randomUUID(), token = `wts_${id}_${randomBytes(32).toString("hex")}`;
  store.saveCredential({ id, principalId, kind, label, tokenPrefix: `wts_${id}`, verifierHash: verifierOf(token, kind, identity),
    status: "active", expiresAt, createdAt: now(), revokedAt: null, lastUsedAt: null }, "fixture");
  return { token, credential: { id }, actor: { principalId, principalKind: kind === "agent_token" ? "agent" : "worker", credentialId: id, authenticationMethod: kind } };
}

/** Revokes one seeded machine credential. */
export function revokeSeededToken(store: SqliteStateStore, credentialId: string): void {
  if (!store.revokeCredential(credentialId, now(), "fixture")) throw new Error("Seeded credential was not active.");
}

/** An agent with one active token: the machine caller of the legacy bearer proofs. */
export function seedAgentWithToken(store: SqliteStateStore, label = "fixture", expiresAt: string | null = null, identity?: SeedVerifier): SeededToken & { agentId: string } {
  const agentId = seedAgent(store);
  return { agentId, ...seedToken(store, agentId, "agent_token", label, expiresAt, identity) };
}

export function seedKnowledgeProject(store: SqliteStateStore, name: string): KnowledgeProject {
  const at = now(), project: KnowledgeProject = { id: randomUUID(), name, status: "active", revision: 1, createdAt: at, updatedAt: at };
  store.saveKnowledgeProject(project, "fixture");
  return project;
}

/**
 * Grants (or revokes) one project role through the store's role writer, the
 * transaction behind `role.grant` and `role.revoke`, at the project's current
 * role revision, authored by the seed author. It re-checks every
 * precondition and audits; a refused one throws and writes nothing.
 */
export function seedProjectRole(store: SqliteStateStore, accountId: string, projectId: string, role: "reader" | "operator" | "maintainer" | "secrets" | "executor", grant = true) {
  const roles = store.roleAdministration();
  const { revision } = roles.facts(accountId, projectId, role);
  return roles.change({ accountId, projectId, role, grant, expectedRevision: revision, protectLastAdmin: false, at: now(), author: SEED_AUTHOR });
}

/** An agent's legacy Knowledge grant (agents keep the stored grant model until their cut). */
export function seedAgentKnowledgeGrant(store: SqliteStateStore, principalId: string, projectId: string, permissions: string[], revoked = false): void {
  store.saveKnowledgeProjectGrant({ principalId, projectId, permissions: permissions as never, revokedAt: revoked ? now() : null }, "fixture");
}

/**
 * A human's Knowledge membership through the atomic human writer (grant and
 * role binding together), at the next revision. `revoke` tombstones both.
 */
export function seedHumanKnowledge(store: SqliteStateStore, principalId: string, projectId: string,
  permissions: Array<"knowledge:read" | "knowledge:write"> | "revoke", role: "reader" | "operator" = permissions !== "revoke" && permissions.includes("knowledge:write") ? "operator" : "reader") {
  const humans = store.humanAccounts(), scope = { kind: "knowledge-project" as const, id: projectId };
  const current = humans.listHumanMemberships({ principalId, limit: 20 }).items.find(item => item.scope.id === projectId);
  const expectedRevision = current?.revision ?? 0;
  return permissions === "revoke"
    ? humans.saveHumanMembership({ principalId, scope, expectedRevision }, "fixture", now())
    : humans.saveHumanMembership({ principalId, scope, role, permissions, expectedRevision }, "fixture", now());
}

/** Tombstones an agent's legacy Knowledge grant, keeping its permissions as history. */
export function revokeAgentKnowledgeGrant(store: SqliteStateStore, principalId: string, projectId: string): void {
  const grant = store.getKnowledgeProjectGrant(principalId, projectId);
  if (!grant || grant.revokedAt !== null) throw new Error("Seeded grant was not active.");
  store.saveKnowledgeProjectGrant({ ...grant, revokedAt: now() }, "fixture");
}

/**
 * A synthetic runtime delegation at `expectedRevision + 1` through the CAS
 * writer, sponsored by `sponsorId`. Runtime delegation administration is
 * refused to every caller since D3-1a (no owner session can sponsor), so no
 * live issuer exists; authorization still reads stored rows and accepts an
 * active human sponsor (`effectiveRuntimeActions`), which keeps these proofs
 * of scoped runtime behaviour meaningful. The explicit upgrade revokes every
 * delegation of a real installation; these rows exist only on fresh fixtures.
 */
export function seedRuntimeDelegation(store: SqliteStateStore, principalId: string, projectId: string, actions: RuntimeAction[], sponsorId: string, expectedRevision = 0, expiresAt: string | null = null): void {
  if (!store.saveRuntimeDelegation({ principalId, projectId, sponsorId, actions, revision: expectedRevision + 1, expiresAt, updatedAt: now(), revokedAt: null }, expectedRevision, "fixture")) {
    throw new Error("Stale seeded delegation revision.");
  }
}

/** One scoped runtime credential (ceiling rows with it) in the product's token format, through the scoped issuance writer (verifier: `SeedVerifier`). */
export function seedScopedCredential(store: SqliteStateStore, agentId: string, scopes: Array<{ projectId: string; actions: RuntimeAction[] }>, label = "fixture", expiresAt: string | null = null,
  identity?: SeedVerifier): SeededToken {
  const at = now(), id = randomUUID(), token = `wts_${id}_${randomBytes(32).toString("hex")}`;
  store.issueScopedCredential({ id, principalId: agentId, kind: "agent_token", label, tokenPrefix: `wts_${id}`, verifierHash: verifierOf(token, "agent_token", identity),
    status: "active", expiresAt, createdAt: at, revokedAt: null, lastUsedAt: null }, scopes.map(scope => ({ credentialId: id, ...scope, createdAt: at })), "fixture");
  return { token, credential: { id }, actor: { principalId: agentId, principalKind: "agent", credentialId: id, authenticationMethod: "agent_token" } };
}

/**
 * An agent with a synthetic runtime delegation and one scoped runtime
 * credential on one project. The delegation names `sponsorId`; while that is
 * an active human account the credential authorizes the intersection of its
 * ceiling and the delegation, as stored scoped credentials always did. A
 * sponsor that is not an active human (disabled, an agent, a worker) yields
 * no runtime action.
 */
export function seedScopedRuntimeAgent(store: SqliteStateStore, projectId: string, actions: RuntimeAction[], sponsorId: string, label = "fixture", expiresAt: string | null = null,
  identity?: SeedVerifier): SeededToken & { agentId: string } {
  const agentId = seedAgent(store);
  seedRuntimeDelegation(store, agentId, projectId, actions, sponsorId);
  return { agentId, ...seedScopedCredential(store, agentId, [{ projectId, actions }], label, expiresAt, identity) };
}

/**
 * Disables an account through the account.disable writer (status revoked,
 * every active credential revoked, provider sessions removed), as the
 * trusted operator would; the last-admin guard is not applied.
 */
export function disableSeededAccount(store: SqliteStateStore, id: string) {
  return store.accountAdministration().disable(id, { protectLastAdmin: false, at: now(), sessionLimit: 100_000, author: SEED_AUTHOR });
}

/**
 * A released installation with exactly one active owner and its usable owner
 * session, written as raw rows on a fenced schema-49 database (the shape every
 * released version stored), then the real explicit upgrade (`upgrade inspect`
 * and `apply --expect`). The upgrade converts the owner into a human account
 * with the same ID, grants it installation `admin` (one active owner) and
 * revokes the owner session. No admin grant is written here: the upgrade under
 * test writes it. The database must not exist yet.
 */
export async function upgradedFormerOwner(databasePath: string, principalId: string = randomUUID()): Promise<{ principalId: string; ownerSession: string }> {
  const released = openStoreAt49(databasePath);
  const id = randomUUID(), ownerSession = `wts_${id}_${randomBytes(32).toString("hex")}`;
  try {
    const db = ownedFixtureDatabase(released);
    db.transaction(() => {
      db.prepare("INSERT INTO remote_principals(id,kind,status) VALUES(?,'owner','active')").run(principalId);
      db.prepare(`INSERT INTO principal_credentials(id,principal_id,kind,label,token_prefix,verifier_hash,status,expires_at,created_at,revoked_at,last_used_at)
        VALUES(?,?,'owner_session','Local owner bootstrap',?,?,'active',NULL,?,NULL,NULL)`)
        .run(id, principalId, `wts_${id}`, createHash("sha256").update(ownerSession, "utf8").digest("hex"), now());
    }).immediate();
    if (released.schemaVersion() !== 49) throw new Error("The former-owner fixture must start at the released schema 49.");
  } finally { released.close(); }
  await upgradeFixture(databasePath);
  return { principalId, ownerSession };
}
