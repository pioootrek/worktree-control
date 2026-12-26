import { randomUUID } from "node:crypto";
import type { SqliteStateStore } from "@/server/infrastructure/sqlite";
import { legacyAgentTokens, type LegacyAgentTokens } from "@/server/legacy-agent-token-fixture";
import { legacyKnowledgeAccess, type LegacyKnowledgeAccess } from "@/server/legacy-knowledge-access-fixture";
import { AuthenticationService } from "@/server/modules/authentication";
import { IdentityService, OPERATOR_PRINCIPAL_ID, type CredentialAuthenticatedPrincipal, type KnowledgePermission } from "@/server/modules/identity";

/**
 * Test-only actors for the backup, restore and user-schedule tests at the
 * current schema (D3-1a). Owner sessions are retired and no product writer
 * creates them, so these tests use the authority a fresh installation really
 * has, through real writers only:
 *
 * - the installation actor of token mode (the default of a new database), from
 *   its installation token, generated once and authenticated by the
 *   authentication service;
 * - agent accounts from the `account.create` store writer, attributed to the
 *   reserved local operator as the account operation records it, with
 *   historical agent tokens issued by the installation actor through the
 *   store's credential writer ({@link legacyAgentTokens}: the identity
 *   service's agent token administration was removed in D3-1c) and legacy
 *   Knowledge grants written by the same actor through the store writer
 *   ({@link legacyKnowledgeAccess}: the grant administration was removed in
 *   D3-1b). Both writers ask the identity service on every call whether the
 *   actor is the current installation actor, so an actor from before a
 *   restore or a token rotation writes nothing;
 * - human accounts, which own the export schedules of D3-10, and their project
 *   roles through the `account.create` and role store writers;
 * - account disable through the `account.disable` store writer, which revokes
 *   every active token of the account.
 *
 * Only for fresh disposable stores the test owns. Nothing here writes rows
 * directly, widens a permission or authenticates anything the product would
 * refuse.
 */
/** Synthetic stored audit author: the reserved operator with the offline provenance `local_lock`. It is a label in the written rows, not a live authorization. */
const OPERATOR = Object.freeze({ principalId: OPERATOR_PRINCIPAL_ID, authenticationMethod: "local_lock" });

export interface TokenModeInstallation {
  authentication: AuthenticationService;
  identity: IdentityService;
  /** The installation token, issued once. */
  token: string;
  /** The current installation actor (`installation_token`). */
  actor: CredentialAuthenticatedPrincipal;
  /** The legacy Knowledge grant rows, written by {@link actor} through the store writers. */
  legacy: LegacyKnowledgeAccess;
  /** Historical agent tokens, issued and revoked by {@link actor} through the store writers, on the identity's clock. */
  tokens: LegacyAgentTokens;
}

/** Generates the installation token of a fresh token-mode store and authenticates it. */
export function tokenModeInstallation(store: SqliteStateStore, clock?: () => string): TokenModeInstallation {
  const authentication = new AuthenticationService(store);
  const token = authentication.generateToken("fixture").token;
  const actor = authentication.authenticateInstallation(token);
  if (!actor) throw new Error("The fixture database is not in token mode.");
  const identity = new IdentityService(store, clock, undefined, undefined, authentication);
  return {
    authentication, identity, token, actor,
    legacy: legacyKnowledgeAccess(store, identity, actor, clock),
    tokens: legacyAgentTokens(store, identity, actor, clock),
  };
}

/** A new active agent account through the `account.create` writer; it holds no grant and no token. */
export function createAgentAccount(store: SqliteStateStore, id: string = randomUUID(), at: string = new Date().toISOString()): string {
  store.accountAdministration().create(id, "agent", at, OPERATOR);
  return id;
}

/** A new active human account through the `account.create` writer; it holds no role. */
export function createHumanAccount(store: SqliteStateStore, id: string): string {
  store.accountAdministration().create(id, "human", new Date().toISOString(), OPERATOR);
  return id;
}

/** Grants or revokes one project role through the role writer, at the project's current revision. */
export function changeRole(store: SqliteStateStore, accountId: string, projectId: string, role: "reader" | "operator" | "maintainer", grant = true): void {
  const roles = store.roleAdministration();
  roles.change({ accountId, projectId, role, grant, protectLastAdmin: true, at: new Date().toISOString(), author: OPERATOR, expectedRevision: roles.facts(accountId, projectId, role).revision });
}

/**
 * Grants or revokes the installation role `admin`, the only one that holds `backups:manage`. The last-admin protection
 * belongs to the role operation and is not asked here, so a test can take the permission from its only administrator.
 */
export function changeAdmin(store: SqliteStateStore, accountId: string, grant = true): void {
  const roles = store.roleAdministration();
  roles.change({ accountId, projectId: null, role: "admin", grant, protectLastAdmin: false, at: new Date().toISOString(), author: OPERATOR, expectedRevision: roles.facts(accountId, null, "admin").revision });
}

/** A new active human account that holds `admin`. */
export function createAdminAccount(store: SqliteStateStore, id: string): string {
  createHumanAccount(store, id); changeAdmin(store, id);
  return id;
}

export interface IssuedAgent { token: string; actor: CredentialAuthenticatedPrincipal }

/**
 * A new historical agent token issued by the installation actor through the
 * test-only writer and authenticated as a bearer by the identity service.
 * Give `clock` when the identity service was built with one, so the token's
 * creation time and expiry check use the same time as its authentication.
 */
export function issueAgent(store: SqliteStateStore, identity: IdentityService, installation: CredentialAuthenticatedPrincipal, principalId: string,
  label = "fixture", clock?: () => string): IssuedAgent {
  const issued = legacyAgentTokens(store, identity, installation, clock).issue({ principalId, label });
  return { token: issued.token, actor: identity.authenticateBearer(issued.token) };
}

export interface ScopedAgent extends IssuedAgent { id: string }

/** An agent account with an optional Knowledge grant on one project and one token. */
export function scopedAgent(store: SqliteStateStore, identity: IdentityService, installation: CredentialAuthenticatedPrincipal,
  input: { projectId?: string; permissions?: KnowledgePermission[]; label?: string; clock?: () => string } = {}): ScopedAgent {
  const id = createAgentAccount(store);
  if (input.projectId !== undefined) legacyKnowledgeAccess(store, identity, installation, input.clock).grant(id, input.projectId, input.permissions ?? ["knowledge:read"]);
  return { id, ...issueAgent(store, identity, installation, id, input.label, input.clock) };
}

/** Disables an account through the `account.disable` writer: status revoked and every active token revoked. */
export function disableAccount(store: SqliteStateStore, id: string, at: string = new Date().toISOString()) {
  return store.accountAdministration().disable(id, { protectLastAdmin: true, at, sessionLimit: 100, author: OPERATOR });
}
