import { randomUUID } from "node:crypto";
import type { SqliteStateStore } from "@/server/infrastructure/sqlite";
import { legacyAgentTokens, type LegacyAgentTokens } from "@/server/legacy-agent-token-fixture";
import { legacyKnowledgeAccess, type LegacyKnowledgeAccess } from "@/server/legacy-knowledge-access-fixture";
import { AuthenticationService } from "@/server/modules/authentication";
import { OPERATOR_PRINCIPAL_ID, type CredentialAuthenticatedPrincipal, type KnowledgePermission } from "@/server/modules/identity";
import { agentActor, installationActor } from "../../../../../tests/support/stored-state";

/**
 * Test-only accounts for the backup, restore and user-schedule tests at the
 * current schema, written through the writers a real installation uses:
 *
 * - the installation token of token mode (the default of a new database),
 *   generated once, and the author it records;
 * - agent and human accounts from the `account.create` store writer,
 *   attributed to the reserved local operator, with their roles from the role
 *   store writer;
 * - agent tokens and legacy Knowledge grants of an earlier release, recorded
 *   under the installation ({@link legacyAgentTokens}, {@link legacyKnowledgeAccess});
 * - account disable through the `account.disable` store writer, which revokes
 *   every active token of the account.
 *
 * Only for fresh disposable stores the test owns. Nothing here decides what an
 * actor may do.
 */
/** Synthetic stored audit author: the reserved operator with the offline provenance `local_lock`. It is a label in the written rows, not a live authorization. */
const OPERATOR = Object.freeze({ principalId: OPERATOR_PRINCIPAL_ID, authenticationMethod: "local_lock" });

export interface TokenModeInstallation {
  authentication: AuthenticationService;
  /** The installation token, issued once. */
  token: string;
  /** The author the installation token records (`installation_token`). */
  actor: CredentialAuthenticatedPrincipal;
  /** The legacy Knowledge grant rows, written by {@link actor} through the store writers. */
  legacy: LegacyKnowledgeAccess;
  /** Historical agent tokens, issued and revoked by {@link actor} through the store writers. */
  tokens: LegacyAgentTokens;
}

/** Generates the installation token of a fresh token-mode store. */
export function tokenModeInstallation(store: SqliteStateStore, clock?: () => string): TokenModeInstallation {
  const authentication = new AuthenticationService(store);
  const token = authentication.generateToken("fixture").token;
  const actor = installationActor(store);
  return {
    authentication, token, actor,
    legacy: legacyKnowledgeAccess(store, actor, clock),
    tokens: legacyAgentTokens(store, actor, clock),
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

/** A new agent token of an earlier release, recorded under the installation actor. */
export function issueAgent(store: SqliteStateStore, installation: CredentialAuthenticatedPrincipal, principalId: string,
  label = "fixture", clock?: () => string): IssuedAgent {
  const issued = legacyAgentTokens(store, installation, clock).issue({ principalId, label });
  return { token: issued.token, actor: agentActor(principalId, issued.credential.id) };
}

export interface ScopedAgent extends IssuedAgent { id: string }

/** An agent account with an optional Knowledge grant on one project and one token. */
export function scopedAgent(store: SqliteStateStore, installation: CredentialAuthenticatedPrincipal,
  input: { projectId?: string; permissions?: KnowledgePermission[]; label?: string; clock?: () => string } = {}): ScopedAgent {
  const id = createAgentAccount(store);
  if (input.projectId !== undefined) legacyKnowledgeAccess(store, installation, input.clock).grant(id, input.projectId, input.permissions ?? ["knowledge:read"]);
  return { id, ...issueAgent(store, installation, id, input.label, input.clock) };
}

/** Disables an account through the `account.disable` writer: status revoked and every active token revoked. */
export function disableAccount(store: SqliteStateStore, id: string, at: string = new Date().toISOString()) {
  return store.accountAdministration().disable(id, { protectLastAdmin: true, at, sessionLimit: 100, author: OPERATOR });
}
