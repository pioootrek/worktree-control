import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { SqliteStateStore } from "@/server/infrastructure/sqlite";
import { openStoreAt49 } from "@/server/infrastructure/sqlite/fixtures/released-schema";
import { upgradeFixture } from "@/server/infrastructure/sqlite/fixtures/protected-security";
import { ownedFixtureDatabase } from "@/server/unmanaged-sqlite-fixture";
import { OPERATOR_PRINCIPAL_ID, type CredentialAuthenticatedPrincipal, type KnowledgeProject } from "@/server/modules/identity";
import { humanAccounts, knowledgeAuthority, storedCredentials } from "../../../tests/support/stored-state";

/**
 * Synthetic schema-58 account seeds for the provider proofs (D3-1a). Test
 * only: they write rows through store or fixture writers, never through an
 * owner session or an owner row, and they grant nothing implicitly. A human comes from the account.create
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

/** The stored verifier of a bearer: the SHA-256 of the whole token. */
const verifierOf = (token: string) => createHash("sha256").update(token, "utf8").digest("hex");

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

export interface SeededToken { token: string; credential: { id: string }; actor: CredentialAuthenticatedPrincipal }
/** One active agent bearer in the product's `wts_<id>_<secret>` format, stored only as its verifier. */
export function seedToken(store: SqliteStateStore, principalId: string, label = "fixture", expiresAt: string | null = null): SeededToken {
  const id = randomUUID(), token = `wts_${id}_${randomBytes(32).toString("hex")}`;
  storedCredentials(store).saveCredential({ id, principalId, kind: "agent_token", label, tokenPrefix: `wts_${id}`, verifierHash: verifierOf(token),
    status: "active", expiresAt, createdAt: now(), revokedAt: null, lastUsedAt: null }, "fixture");
  return { token, credential: { id }, actor: { principalId, principalKind: "agent", credentialId: id, authenticationMethod: "agent_token" } };
}

/** Revokes one seeded machine credential. */
export function revokeSeededToken(store: SqliteStateStore, credentialId: string): void {
  if (!storedCredentials(store).revokeCredential(credentialId, now(), "fixture")) throw new Error("Seeded credential was not active.");
}

/** An agent with one active token: the machine caller of the legacy bearer proofs. */
export function seedAgentWithToken(store: SqliteStateStore, label = "fixture", expiresAt: string | null = null): SeededToken & { agentId: string } {
  const agentId = seedAgent(store);
  return { agentId, ...seedToken(store, agentId, label, expiresAt) };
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
  knowledgeAuthority(store).saveKnowledgeProjectGrant({ principalId, projectId, permissions: permissions as never, revokedAt: revoked ? now() : null }, "fixture");
}

/**
 * A human's Knowledge membership through the atomic human writer (grant and
 * role binding together), at the next revision. `revoke` tombstones both.
 */
export function seedHumanKnowledge(store: SqliteStateStore, principalId: string, projectId: string,
  permissions: Array<"knowledge:read" | "knowledge:write"> | "revoke", role: "reader" | "operator" = permissions !== "revoke" && permissions.includes("knowledge:write") ? "operator" : "reader") {
  const humans = humanAccounts(store), scope = { kind: "knowledge-project" as const, id: projectId };
  const current = humans.listHumanMemberships({ principalId, limit: 20 }).items.find(item => item.scope.id === projectId);
  const expectedRevision = current?.revision ?? 0;
  return permissions === "revoke"
    ? humans.saveHumanMembership({ principalId, scope, expectedRevision }, "fixture", now())
    : humans.saveHumanMembership({ principalId, scope, role, permissions, expectedRevision }, "fixture", now());
}

/** Tombstones an agent's legacy Knowledge grant, keeping its permissions as history. */
export function revokeAgentKnowledgeGrant(store: SqliteStateStore, principalId: string, projectId: string): void {
  const grant = knowledgeAuthority(store).getKnowledgeProjectGrant(principalId, projectId);
  if (!grant || grant.revokedAt !== null) throw new Error("Seeded grant was not active.");
  knowledgeAuthority(store).saveKnowledgeProjectGrant({ ...grant, revokedAt: now() }, "fixture");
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
