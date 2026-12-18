import { createHash, randomBytes, randomUUID } from "node:crypto";

import { runtimeActions, type RuntimeAction, type RuntimeCredentialScope, type RuntimeDelegation } from "@/shared/contracts/runtime-access";
import { OPERATOR_PRINCIPAL_ID, type IdentityService, type PrincipalCredential } from "./modules/identity";
import type { SqliteStateStore } from "./sqlite-store";

/**
 * Test-only synthetic scoped runtime authority (D3-1a).
 *
 * Runtime delegation and scoped credential administration needed an owner
 * session as sponsor; D3-1a retired owner sessions, and every caller of those
 * operations is now refused (c07403c9). Live issuance is therefore
 * unavailable, but rows written before the cut, or by a later family, are
 * still read by the real runtime authorization: `effectiveRuntimeActions`
 * accepts a delegation whose stored sponsor is an active principal of subject
 * kind `human`. This fixture writes exactly such rows so the scoped tests keep
 * proving credential reading, admission, compare-and-swap, revocation and
 * ongoing scoped behaviour against real SQLite. It proves nothing about how
 * the rows could be issued in production.
 *
 * Every write goes through a store writer, never through raw SQL, an owner row
 * or an identity-service administration method: the sponsor and the agents
 * come from the `account.create` writer attributed to the reserved local
 * operator, delegations from the CAS writer `saveRuntimeDelegation`, scoped
 * credentials and rotations from `issueScopedCredential` and
 * `rotateScopedCredential`, revocations from `revokeCredential` and the
 * `account.disable` writer. The sponsor holds no grant, credential,
 * enrollment or provider session. The writers mirror the old service's
 * preconditions (CAS revision, canonical action order, coverage by an active
 * human-sponsored delegation, rotation narrowing) so a fixture cannot make a
 * state the old issuance would have refused. Explicit upgrade revokes every
 * such delegation and credential on a real installation; this fixture is
 * used only on fresh temporary stores.
 */
/** Synthetic stored audit author: the reserved operator with the offline provenance `local_lock`. It is a label in the written rows, not a live authorization. */
const AUTHOR = Object.freeze({ principalId: OPERATOR_PRINCIPAL_ID, authenticationMethod: "local_lock" });
const FIXTURE_ACTOR = "scoped-runtime-fixture";

export interface SyntheticScopedCredential {
  token: string;
  credential: PrincipalCredential;
  scopes: RuntimeCredentialScope[];
}
export interface SyntheticRotatedCredential extends SyntheticScopedCredential { replacedCredentialId: string }
export interface SyntheticDelegationInput {
  principalId: string;
  projectId: string;
  actions: readonly RuntimeAction[];
  expectedRevision: number;
  /** Omitted keeps the current expiry, `null` clears it, as the retired writer did. */
  expiresAt?: string | null;
  /** Defaults to the fixture's synthetic human sponsor. */
  sponsorId?: string;
}
export interface SyntheticIssueInput {
  principalId: string;
  label: string;
  expiresAt?: string;
  projects: Array<{ projectId: string; actions: readonly RuntimeAction[] }>;
}
export interface SyntheticRotateInput {
  credentialId: string;
  label?: string;
  expiresAt?: string | null;
  projects?: Array<{ projectId: string; actions: readonly RuntimeAction[] }>;
}

const canonical = (actions: readonly RuntimeAction[]): RuntimeAction[] => runtimeActions.filter(action => actions.includes(action));

function future(value: string, now: string): string {
  const normalized = new Date(Date.parse(value)).toISOString();
  if (normalized <= now) throw new Error("Synthetic expiry must be in the future.");
  return normalized;
}

function uniqueScopes(projects: SyntheticIssueInput["projects"]): Array<{ projectId: string; actions: RuntimeAction[] }> {
  if (new Set(projects.map(scope => scope.projectId)).size !== projects.length) throw new Error("Each project may appear only once in a credential scope.");
  return projects.map(scope => ({ projectId: scope.projectId, actions: canonical(scope.actions) }));
}

/**
 * Synthetic sponsor, agents and scoped runtime rows on one fresh test store.
 *
 * A scoped credential's verifier is, by default, the plain SHA-256 of the whole
 * token, as earlier releases stored it; that is what an identity service
 * without a mode, or in legacy or better-auth mode, checks. A test whose
 * identity service runs in token mode passes that service as `identity`: the
 * fixture then stores the verifier it expects for an agent token
 * (`syntheticAgentTokenVerifier`, the domain-separated synthetic verifier),
 * because token mode refuses the plain verifier an account token carries
 * (OPEN-19). The test never picks the verifier itself.
 */
export function syntheticRuntimeAuthority(store: SqliteStateStore, clock: () => string = () => new Date().toISOString(),
  identity?: Pick<IdentityService, "syntheticAgentTokenVerifier">) {
  const verifierOf = (token: string) => identity ? identity.syntheticAgentTokenVerifier(token) : createHash("sha256").update(token, "utf8").digest("hex");
  const accounts = store.accountAdministration();
  const createAccount = (kind: "human" | "agent", id: string = randomUUID()) => {
    accounts.create(id, kind, clock(), AUTHOR);
    return { id, kind, status: "active" as const };
  };
  const sponsor = createAccount("human");

  const tokenRecord = (principalId: string, label: string, expiresAt: string | null, now: string) => {
    const id = randomUUID(), token = `wts_${id}_${randomBytes(32).toString("hex")}`;
    return { token, record: { id, principalId, kind: "agent_token" as const, label, tokenPrefix: `wts_${id}`,
      verifierHash: verifierOf(token), status: "active" as const,
      expiresAt, createdAt: now, revokedAt: null, lastUsedAt: null } };
  };
  const publicCredential = (record: ReturnType<typeof tokenRecord>["record"]): PrincipalCredential => ({
    id: record.id, principalId: record.principalId, kind: record.kind, label: record.label, tokenPrefix: record.tokenPrefix,
    status: record.status, expiresAt: record.expiresAt, createdAt: record.createdAt, revokedAt: record.revokedAt, lastUsedAt: record.lastUsedAt,
  });

  const delegate = (input: SyntheticDelegationInput): RuntimeDelegation => {
    const now = clock(), current = store.getRuntimeDelegation(input.principalId, input.projectId);
    const agent = store.getPrincipal(input.principalId);
    if (agent?.kind !== "agent" || agent.status !== "active") throw new Error("Synthetic delegation requires an active agent.");
    if (!store.hasRuntimeProject(input.projectId)) throw new Error("Synthetic delegation requires a registered project.");
    const delegation: RuntimeDelegation = {
      principalId: input.principalId, projectId: input.projectId, sponsorId: input.sponsorId ?? sponsor.id,
      actions: canonical(input.actions), revision: input.expectedRevision + 1,
      expiresAt: input.expiresAt === undefined ? current?.expiresAt ?? null : input.expiresAt === null ? null : future(input.expiresAt, now),
      updatedAt: now, revokedAt: null,
    };
    if (!store.saveRuntimeDelegation(delegation, input.expectedRevision, FIXTURE_ACTOR)) throw new Error("Stale synthetic delegation revision.");
    return delegation;
  };

  const revokeDelegation = (input: { principalId: string; projectId: string; expectedRevision: number }): RuntimeDelegation => {
    const current = store.getRuntimeDelegation(input.principalId, input.projectId);
    if (!current || current.revokedAt !== null || current.revision !== input.expectedRevision) throw new Error("Stale synthetic delegation revision.");
    const now = clock(), tombstone: RuntimeDelegation = { ...current, revision: current.revision + 1, updatedAt: now, revokedAt: now };
    if (!store.saveRuntimeDelegation(tombstone, input.expectedRevision, FIXTURE_ACTOR)) throw new Error("Stale synthetic delegation revision.");
    return tombstone;
  };

  /**
   * `requireDelegation: false` is only for policy negatives: it writes a
   * ceiling that no current human-sponsored delegation covers, which the old
   * issuer refused, so a test can show the policy still denies it.
   */
  const issue = (input: SyntheticIssueInput, options: { requireDelegation?: boolean } = {}): SyntheticScopedCredential => {
    const now = clock(), agent = store.getPrincipal(input.principalId);
    if (agent?.kind !== "agent" || agent.status !== "active") throw new Error("Synthetic credential requires an active agent.");
    const requested = uniqueScopes(input.projects);
    if (options.requireDelegation !== false) for (const scope of requested) {
      const delegation = store.getRuntimeDelegation(agent.id, scope.projectId);
      const sponsoring = delegation ? store.getPrincipal(delegation.sponsorId) : null;
      if (!store.hasRuntimeProject(scope.projectId) || !delegation || delegation.revokedAt !== null
        || (delegation.expiresAt !== null && delegation.expiresAt <= now)
        || sponsoring?.kind !== "human" || sponsoring.status !== "active"
        || scope.actions.some(action => !delegation.actions.includes(action))) {
        throw new Error(`Project ${scope.projectId} has no active human-sponsored delegation covering the requested actions.`);
      }
    }
    const issued = tokenRecord(agent.id, input.label, input.expiresAt === undefined ? null : future(input.expiresAt, now), now);
    const scopes = requested.map(scope => ({ credentialId: issued.record.id, projectId: scope.projectId, actions: scope.actions, createdAt: now }));
    store.issueScopedCredential(issued.record, scopes, FIXTURE_ACTOR);
    return { token: issued.token, credential: publicCredential(issued.record), scopes };
  };

  const rotate = (input: SyntheticRotateInput): SyntheticRotatedCredential => {
    const now = clock(), replaced = store.getCredentialForAuthentication(input.credentialId);
    const agent = replaced ? store.getPrincipal(replaced.principalId) : null;
    const previous = replaced ? store.listRuntimeCredentialScopes(replaced.id) : [];
    if (!replaced || replaced.kind !== "agent_token" || replaced.status !== "active" || replaced.revokedAt !== null
      || (replaced.expiresAt !== null && replaced.expiresAt <= now)
      || agent?.kind !== "agent" || agent.status !== "active" || !previous.length) {
      throw new Error("An active scoped runtime credential of an active agent is required.");
    }
    const expiresAt = input.expiresAt === undefined ? replaced.expiresAt : input.expiresAt === null ? null : future(input.expiresAt, now);
    if (replaced.expiresAt !== null && (expiresAt === null || expiresAt > replaced.expiresAt)) throw new Error("Rotation cannot extend the replaced credential's expiry.");
    const narrowed = input.projects ? uniqueScopes(input.projects) : previous.map(({ projectId, actions }) => ({ projectId, actions }));
    for (const scope of narrowed) {
      const prior = previous.find(entry => entry.projectId === scope.projectId);
      if (!prior || scope.actions.some(action => !prior.actions.includes(action))) throw new Error("Rotation can only keep or narrow the replaced credential's scope.");
    }
    const issued = tokenRecord(agent.id, input.label ?? replaced.label, expiresAt, now);
    const scopes = narrowed.map(scope => ({ credentialId: issued.record.id, projectId: scope.projectId, actions: scope.actions, createdAt: now }));
    if (!store.rotateScopedCredential(replaced.id, now, issued.record, scopes, FIXTURE_ACTOR)) {
      throw new Error("An active scoped runtime credential of an active agent is required.");
    }
    return { token: issued.token, credential: publicCredential(issued.record), scopes, replacedCredentialId: replaced.id };
  };

  /** Revokes one stored credential through the store writer, as an administrator's revocation would. */
  const revokeCredential = (credentialId: string): void => {
    if (!store.revokeCredential(credentialId, clock(), FIXTURE_ACTOR)) throw new Error("Synthetic credential was not active.");
  };
  /** Disables an account through the `account.disable` writer: status revoked, active credentials revoked, sessions removed. */
  const disable = (id: string) => accounts.disable(id, { protectLastAdmin: false, at: clock(), sessionLimit: 100_000, author: AUTHOR });

  return {
    /** The synthetic human sponsor: an active account with no grant, credential, enrollment or session. */
    sponsor,
    /** An active agent account with no credential, delegation or grant. */
    agent: () => createAccount("agent"),
    /** Another active human account with no grant, credential, enrollment or session. */
    human: () => createAccount("human"),
    delegate, revokeDelegation, issue, rotate, revokeCredential,
    /** An unsaved active agent-token record and its bearer, for direct store-writer tests. */
    credentialRecord: (principalId: string, label = "fixture", expiresAt: string | null = null) => tokenRecord(principalId, label, expiresAt, clock()),
    disableSponsor: () => disable(sponsor.id),
    disableAccount: disable,
  };
}
export type SyntheticRuntimeAuthority = ReturnType<typeof syntheticRuntimeAuthority>;
