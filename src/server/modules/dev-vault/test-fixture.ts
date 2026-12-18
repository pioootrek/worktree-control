import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStateStore } from "@/server/infrastructure/sqlite";
import { legacyAgentTokens } from "@/server/legacy-agent-token-fixture";
import { AuthenticationService } from "../authentication";
import {
  IdentityService, OPERATOR_PRINCIPAL_ID, type AuthenticatedIdentity, type AuthenticatedPrincipal, type CredentialAuthenticatedPrincipal,
} from "../identity";
import { DevVaultService } from "./dev-vault-service";
import { Ed25519DevVaultOwnerVerifier, devOwnerSigningMessage } from "./owner-proof";
import type { DevVaultCommand } from "@/shared/contracts/dev-vault";

/** Synthetic, fixture-only DEV values. No real credential, key or secret is used anywhere in this fixture. */
export const FAKE_DOTENV = "FAKE_DEV_KEY_NAME=FAKE_DEV_ONLY_VALUE_987654321";

/**
 * The reserved local operator as the account.create writer's stored author, with the provenance
 * `local_lock` an offline operation records. A synthetic label in the written rows, not a live authorization.
 */
const ACCOUNT_AUTHOR = Object.freeze({ principalId: OPERATOR_PRINCIPAL_ID, authenticationMethod: "local_lock" });

/** The identity port the Vault service consults (and nothing else). */
export type VaultIdentity = Pick<IdentityService, "describeIdentity">;

/**
 * Test-only stand-in for the retired owner-session check (D3-1a), given only
 * to the {@link DevVaultService} under test, never to an authenticator,
 * transport or store.
 *
 * Owner sessions no longer authenticate: no real principal can reach the
 * Vault's owner path (import, update, approve, reject, revoke, list, audit,
 * inspection, signed reads), and the product composition denies it (see
 * `productVault`). The Vault's own controls on that path (Ed25519 proof
 * binding and freshness, restore fences, replay receipts, revocation, AAD,
 * byte caps) must still be proven, so this port answers for exactly one
 * synthetic historical session: an actor equal to `owner` in principal,
 * credential, kind (`owner`) and method (`owner_session`), while `current()`
 * holds. It writes nothing and grants nothing else: every other actor,
 * including a forged owner with another credential, goes to the real
 * identity service unchanged, which refuses every owner.
 */
export function retiredOwnerAuthority(identity: VaultIdentity, owner: CredentialAuthenticatedPrincipal, current: () => boolean): VaultIdentity {
  const exact = (actor: AuthenticatedPrincipal) => actor.principalKind === "owner" && actor.authenticationMethod === "owner_session"
    && actor.principalId === owner.principalId && actor.credentialId === owner.credentialId;
  return {
    describeIdentity(actor: AuthenticatedPrincipal): AuthenticatedIdentity {
      if (!exact(actor)) return identity.describeIdentity(actor);
      if (!current()) throw new Error("The retired owner stand-in session was revoked.");
      return { principal: { id: owner.principalId, kind: "owner", status: "active" }, credential: null, knowledgeGrants: [] };
    },
  };
}

/**
 * A fresh, disposable controller database at the current schema in token mode
 * (the default of a new installation), with two registered fake projects, one
 * imported fake DEV profile and these actors:
 *
 * - `installation`: the installation actor of the token generated once here,
 *   authenticated again on every reopen. It issues and revokes historical
 *   agent tokens through the test-only writer ({@link legacyAgentTokens}: the
 *   identity service's agent token administration was removed in D3-1c), on
 *   the fixture clock. The writer is built on each call from the current
 *   store, identity service and installation actor, and asks the identity
 *   service whether that actor is current, so no actor of a closed
 *   connection writes a credential.
 * - `first` and `second`: agent accounts from the account.create writer
 *   (author: the reserved local operator) with one historical agent token
 *   each, which the identity service authenticates unchanged. Their `actor`
 *   is the value the first connection authenticated. In token mode a
 *   restarted identity service authorizes a retained agent actor only after
 *   its token is presented again (OPEN-19), so after `reopen()` a test calls
 *   `authenticate` with the original token before relying on that actor.
 * - `human`: an active human account with no credential, grant or enrollment.
 * - `owner`: a synthetic historical owner session that exists only as an
 *   actor value. No owner row or owner-session credential is stored. `vault`
 *   accepts it through {@link retiredOwnerAuthority}; `productVault` is the
 *   service as the controller composes it (the real identity service) and
 *   refuses it.
 */
export function vaultFixture() {
  const root = mkdtempSync(join(tmpdir(), "dev-vault-"));
  const path = join(root, "state.sqlite3");
  let now = "2026-10-27T12:00:00.000Z";
  let fence: string | null = null;
  let ownerCurrent = true;
  let store = new SqliteStateStore(path);
  let authentication = new AuthenticationService(store);
  const installationToken = authentication.generateToken("fixture").token;
  const owner: CredentialAuthenticatedPrincipal = Object.freeze({
    principalId: randomUUID(), principalKind: "owner", credentialId: randomUUID(), authenticationMethod: "owner_session",
  });
  const key = randomBytes(32);
  const pair = generateKeyPairSync("ed25519");
  const verifier = new Ed25519DevVaultOwnerVerifier(() => pair.publicKey);
  function connect() {
    const identity = new IdentityService(store, () => now, undefined, undefined, authentication);
    const installation = authentication.authenticateInstallation(installationToken);
    if (!installation) throw new Error("The Vault fixture database is not in token mode.");
    const vaultOf = (port: VaultIdentity) => new DevVaultService(store.devVault, { key: () => key }, port, verifier, () => now, undefined, () => fence);
    return { identity, installation, vault: vaultOf(retiredOwnerAuthority(identity, owner, () => ownerCurrent)), productVault: vaultOf(identity) };
  }
  let connection = connect();
  const project = store.addProject({ name: "Fake DEV fixture", repositoryPath: root, port: 3987, executable: "node", args: ["dev"] });
  const otherProject = store.addProject({ name: "Other fake DEV fixture", repositoryPath: join(root, "other"), port: 3988, executable: "node", args: ["dev"] });
  /** An active account from the account.create writer: no credential, grant, mapping or enrollment. */
  function account(kind: "human" | "agent", id: string = randomUUID()): string {
    store.accountAdministration().create(id, kind, now, ACCOUNT_AUTHOR);
    return id;
  }
  /** The test-only historical agent token writer of the current connection, by its installation actor, on the fixture clock. */
  function agentTokens() { return legacyAgentTokens(store, connection.identity, connection.installation, () => now); }
  /** A historical agent token issued by the installation actor; a fresh credential of the same principal is a different requester. */
  function issueToken(principalId: string, label = "Fake fixture token") {
    const token = agentTokens().issue({ principalId, label }).token;
    return { principalId, token, actor: connection.identity.authenticateBearer(token) };
  }
  function agent() { return issueToken(account("agent")); }
  const first = agent(), second = agent(), human = account("human");
  function command(input: Record<string, unknown>): DevVaultCommand {
    return { projectId: project.id, operationId: randomUUID(), environment: "DEV", ...input } as DevVaultCommand;
  }
  /** An Ed25519 proof from the fixture's synthetic owner key, bound to `command`, the given principal and credential, and `issuedAt`. */
  function proof(command: DevVaultCommand, actor: Pick<AuthenticatedPrincipal, "principalId" | "credentialId"> = owner, issuedAt = now) {
    return { issuedAt, signature: sign(null, devOwnerSigningMessage(command, actor, issuedAt), pair.privateKey).toString("base64") };
  }
  function execute(input: Record<string, unknown>, actor: AuthenticatedPrincipal = owner): unknown {
    const cmd = "operationId" in input ? input as DevVaultCommand : command(input);
    return connection.vault.execute({ command: cmd, ...(actor === owner ? { proof: proof(cmd) } : {}) }, actor).result;
  }
  const importedResult = execute({ operation: "import", dotenv: FAKE_DOTENV }) as { profileId: string; revision: number };
  const imported = { profileId: importedResult.profileId, revision: importedResult.revision };
  function request(permission: "read" | "write" | "use", input: Record<string, unknown> = {}, actor: AuthenticatedPrincipal = first.actor) {
    return execute({ operation: "request", ...imported, permission, ...input }, actor) as { id: string; revision: number };
  }
  function approve(request: { id: string; revision: number }, lifetime: "once" | "15-minutes" | "until-revoked" = "once") {
    return execute({ operation: "approve", requestId: request.id, revision: request.revision, lifetime }) as { id: string };
  }
  return { root, path, project, otherProject, owner, installationToken, first, second, human, key, pair, verifier, command, proof, execute, imported, request, approve,
    account, issueToken, agent,
    get store() { return store; }, get authentication() { return authentication; }, get identity() { return connection.identity; },
    get installation() { return connection.installation; }, get vault() { return connection.vault; },
    /** The Vault as the controller composes it: the real identity service, which refuses every owner. */
    get productVault() { return connection.productVault; },
    get now() { return now; },
    /**
     * Presents an agent's original token to the current connection's identity service, as a client of a
     * restarted controller does, and returns the actor it authenticates. It throws for a revoked, expired or
     * disabled credential: it never makes a credential current that the identity service refuses.
     */
    authenticate(agent: { token: string }) { return connection.identity.authenticateBearer(agent.token); },
    /** Revokes one historical agent token by the installation actor through the test-only writer, on the fixture clock. */
    revokeCredential(credentialId: string) { agentTokens().revoke(credentialId); },
    /** Disables an account through the account.disable writer (status, credentials and sessions), as the trusted operator would. */
    disableAccount(id: string) { return store.accountAdministration().disable(id, { protectLastAdmin: true, at: now, sessionLimit: 100, author: ACCOUNT_AUTHOR }); },
    /** Ends the synthetic historical owner session for the stand-in, as its revocation once did. */
    revokeOwner() { ownerCurrent = false; },
    advance(ms: number) { now = new Date(Date.parse(now) + ms).toISOString(); },
    restoreFence() { fence = now; },
    reopen() {
      store.close(); store = new SqliteStateStore(path); authentication = new AuthenticationService(store);
      connection = connect();
    },
    close() { store.close(); rmSync(root, { recursive: true, force: true }); },
  };
}
