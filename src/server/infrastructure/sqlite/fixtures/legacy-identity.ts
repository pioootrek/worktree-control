import { createHash, randomBytes, randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import type {
  CredentialAuthenticatedPrincipal, IdentityStore, KnowledgePermission, KnowledgeProject,
  KnowledgeProjectGrant,
} from "../../../modules/identity";

/**
 * Test-only seed of the retired owner model for database images below schema
 * 57 (D3-1a). Step 57 retired owner principals and owner sessions, and the
 * product no longer has a writer, issuer or verifier for either. Historical
 * tests still need images as older builds left them: this seed writes the
 * rows the removed first-owner bootstrap wrote (the owner principal, its
 * active owner-session credential and its audit event), byte for byte in
 * their columns, on a connection the caller owns (`ownedFixtureDatabase` of a
 * store, or a raw fixture connection followed by a witness confirmation).
 *
 * It authenticates nothing: the returned token is only the historical bearer
 * value that matches the stored verifier, for tests that show the old
 * credential no longer works. {@link LEGACY_INSTALLATION_ACTOR} and
 * {@link legacyOwnerActor} are the authors the history rows of such an image
 * name; the writers that take them record them and decide nothing.
 *
 * It refuses a database at step 57 or above and one that already holds an
 * owner, as the removed bootstrap did.
 */

/** The last schema on which an owner principal or an owner session may be written. */
export const LEGACY_OWNER_CEILING = 56;
/** The label the removed bootstrap gave the first owner session. */
export const LEGACY_OWNER_SESSION_LABEL = "Local owner bootstrap";
/** The label the removed local recovery gave a new owner session. */
export const LEGACY_OWNER_RECOVERY_LABEL = "Local owner recovery";

export interface LegacyOwnerOptions {
  /** The owner's ID; a random UUID by default, as the bootstrap generated it. */
  readonly principalId?: string;
  /** The session credential's ID; a random UUID by default. */
  readonly credentialId?: string;
  /** Canonical instant of the credential; now by default. */
  readonly at?: string;
  /** The audit actor; `local-bootstrap`, as the bootstrap recorded it. */
  readonly actor?: string;
}
export interface LegacyOwnerSession { readonly principalId: string; readonly credentialId: string; readonly token: string }

function schemaVersion(database: Database.Database): number {
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get()) throw new Error("The legacy owner seed needs a versioned database.");
  return Number(database.prepare("SELECT max(version) FROM schema_migrations").pluck().get() ?? 0);
}
function ownersAllowed(database: Database.Database): void {
  const version = schemaVersion(database);
  if (version > LEGACY_OWNER_CEILING) throw new Error(`The legacy owner seed writes images below schema 57 only (found ${version}).`);
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='remote_principals'").get()) throw new Error("The legacy owner seed needs the principals table.");
}

/**
 * The first owner and its active owner session, with the bootstrap's audit
 * event, in one immediate transaction: what `bootstrapOwnerSession` wrote
 * before step 57.
 */
export function seedLegacyOwner(database: Database.Database, options: LegacyOwnerOptions = {}): LegacyOwnerSession {
  ownersAllowed(database);
  const principalId = options.principalId ?? randomUUID(), credentialId = options.credentialId ?? randomUUID();
  const session = sessionCredential(principalId, credentialId);
  database.transaction(() => {
    if (database.prepare("SELECT 1 FROM remote_principals WHERE kind='owner' LIMIT 1").get()) throw new Error("The legacy owner seed writes the first owner only.");
    database.prepare("INSERT INTO remote_principals(id,kind,status) VALUES(?,'owner','active')").run(principalId);
    insertSession(database, session, LEGACY_OWNER_SESSION_LABEL, options.at);
    database.prepare("INSERT INTO controller_audit_events(event_type,actor,details_json,created_at) VALUES('identity.owner_bootstrapped',?,?,?)")
      .run(options.actor ?? "local-bootstrap", JSON.stringify({ principalId, credentialId, tokenPrefix: session.tokenPrefix, expiresAt: null }), new Date().toISOString());
  }).immediate();
  return { principalId, credentialId, token: session.token };
}

/**
 * A new active owner session for the single active owner an image already
 * holds, with the credential writer's audit event: what the removed local
 * `recoverOwnerSession` wrote before step 57. It refuses an image without
 * exactly one owner, or whose owner is not active, as the recovery did.
 */
export function seedLegacyOwnerRecovery(database: Database.Database, options: Omit<LegacyOwnerOptions, "principalId"> = {}): LegacyOwnerSession {
  ownersAllowed(database);
  const credentialId = options.credentialId ?? randomUUID();
  let session: ReturnType<typeof sessionCredential> | undefined;
  database.transaction(() => {
    const owners = database.prepare("SELECT id,status FROM remote_principals WHERE kind='owner' ORDER BY rowid LIMIT 2").all() as Array<{ id: string; status: string }>;
    if (owners.length !== 1 || owners[0]!.status !== "active") throw new Error("The legacy owner recovery needs exactly one active owner.");
    session = sessionCredential(owners[0]!.id, credentialId);
    insertSession(database, session, LEGACY_OWNER_RECOVERY_LABEL, options.at);
    database.prepare("INSERT INTO controller_audit_events(event_type,actor,details_json,created_at) VALUES('identity.credential_issued',?,?,?)")
      .run(options.actor ?? "local-recovery", JSON.stringify({ credentialId, principalId: session.principalId, kind: "owner_session", label: LEGACY_OWNER_RECOVERY_LABEL,
        tokenPrefix: session.tokenPrefix, expiresAt: null }), new Date().toISOString());
  }).immediate();
  return { principalId: session!.principalId, credentialId, token: session!.token };
}

function sessionCredential(principalId: string, credentialId: string) {
  const token = `wts_${credentialId}_${randomBytes(32).toString("hex")}`;
  return { principalId, credentialId, token, tokenPrefix: `wts_${credentialId}` };
}
function insertSession(database: Database.Database, session: ReturnType<typeof sessionCredential>, label: string, at: string = new Date().toISOString()): void {
  database.prepare(`INSERT INTO principal_credentials(id,principal_id,kind,label,token_prefix,verifier_hash,status,expires_at,created_at,revoked_at,last_used_at)
    VALUES(?,?,'owner_session',?,?,?,'active',NULL,?,NULL,NULL)`)
    .run(session.credentialId, session.principalId, label, session.tokenPrefix, createHash("sha256").update(session.token, "utf8").digest("hex"), at);
}

/**
 * An agent principal with the audit event of the principal writer, as the
 * removed `createAgent` left it (any schema: agents are not retired).
 */
export function seedLegacyAgent(database: Database.Database, actor: string, principalId: string = randomUUID()): string {
  schemaVersion(database);
  database.transaction(() => {
    database.prepare("INSERT INTO remote_principals(id,kind,status) VALUES(?,'agent','active')").run(principalId);
    database.prepare("INSERT INTO controller_audit_events(event_type,actor,details_json,created_at) VALUES('identity.principal_saved',?,?,?)")
      .run(actor, JSON.stringify({ id: principalId, kind: "agent", status: "active" }), new Date().toISOString());
  }).immediate();
  return principalId;
}

/** The author of the rows an installation token of an earlier release wrote. */
export const LEGACY_INSTALLATION_ACTOR: CredentialAuthenticatedPrincipal = Object.freeze({
  principalId: "installation", principalKind: "installation", credentialId: "installation", authenticationMethod: "installation_token",
});
/** The actor an owner session authenticated as before step 57: kind `owner`, method `owner_session`. */
export function legacyOwnerActor(owner: Pick<LegacyOwnerSession, "principalId" | "credentialId">): CredentialAuthenticatedPrincipal {
  // Asserted through unknown: the current contract may no longer name the retired kind, which only these historical rows carry.
  return Object.freeze({ principalId: owner.principalId, principalKind: "owner", credentialId: owner.credentialId, authenticationMethod: "owner_session" }) as unknown as CredentialAuthenticatedPrincipal;
}

/**
 * A Knowledge project and the owner's grant on it, as the owner-session
 * administration wrote them before step 57: the store's own writers, with the
 * owner as the audit actor. The grant writer is the concrete store's own; the
 * `IdentityStore` port exposes none.
 */
export function seedLegacyOwnerKnowledge(store: Pick<IdentityStore, "saveKnowledgeProject"> & {
  saveKnowledgeProjectGrant(grant: KnowledgeProjectGrant, actor: string): void;
}, owner: string,
  input: { readonly name: string; readonly permissions: readonly KnowledgePermission[]; readonly at?: string; readonly id?: string }): KnowledgeProject {
  const at = input.at ?? new Date().toISOString();
  const project: KnowledgeProject = { id: input.id ?? randomUUID(), name: input.name, status: "active", revision: 1, createdAt: at, updatedAt: at };
  store.saveKnowledgeProject(project, owner);
  store.saveKnowledgeProjectGrant({ principalId: owner, projectId: project.id, permissions: [...input.permissions], revokedAt: null }, owner);
  return project;
}
