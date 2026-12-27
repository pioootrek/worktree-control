import { createHash, randomBytes, randomUUID } from "node:crypto";

import { runtimeActions, type RuntimeAction } from "@/shared/contracts/runtime-access";
import type { RuntimeCredentialScope, RuntimeDelegation } from "./infrastructure/sqlite/fixtures/runtime-access-queries";
import { OPERATOR_PRINCIPAL_ID, type PrincipalCredential } from "./modules/identity";
import type { SqliteStateStore } from "./sqlite-store";
import { runtimeAccess } from "../../tests/support/stored-state";

/**
 * Test-only scoped runtime rows of an earlier release: delegations and scoped
 * agent credentials. Nothing issues them any more and no caller is decided
 * by them; the explicit upgrade reads and revokes them, and the store keeps
 * them as history. The tests of that history need such rows in real SQLite.
 *
 * Every write goes through a writer with its own transaction and audit event,
 * never through raw SQL here: the sponsor and the agents come from the
 * `account.create` writer attributed to the reserved local operator,
 * delegations and scoped credentials from the fixture class
 * `RuntimeAccessQueries`, which keeps the earlier release's statements. The
 * preconditions here (CAS revision, canonical action order, coverage by an
 * active human-sponsored delegation) are the released issuer's, so a fixture
 * cannot make a state it would have refused. Used only on fresh temporary
 * stores.
 */
/** Synthetic stored audit author: the reserved operator with the offline provenance `local_lock`. It is a label in the written rows, not a live authorization. */
const AUTHOR = Object.freeze({ principalId: OPERATOR_PRINCIPAL_ID, authenticationMethod: "local_lock" });
const FIXTURE_ACTOR = "scoped-runtime-fixture";

export interface SyntheticScopedCredential {
  token: string;
  credential: PrincipalCredential;
  scopes: RuntimeCredentialScope[];
}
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
 * Synthetic sponsor, agents and scoped runtime rows on one fresh test store. A
 * credential's verifier is the SHA-256 of the whole token.
 */
export function syntheticRuntimeAuthority(store: SqliteStateStore, clock: () => string = () => new Date().toISOString()) {
  const accounts = store.accountAdministration();
  const createAccount = (kind: "human" | "agent", id: string = randomUUID()) => {
    accounts.create(id, kind, clock(), AUTHOR);
    return { id, kind, status: "active" as const };
  };
  const sponsor = createAccount("human");

  const tokenRecord = (principalId: string, label: string, expiresAt: string | null, now: string) => {
    const id = randomUUID(), token = `wts_${id}_${randomBytes(32).toString("hex")}`;
    return { token, record: { id, principalId, kind: "agent_token" as const, label, tokenPrefix: `wts_${id}`,
      verifierHash: createHash("sha256").update(token, "utf8").digest("hex"), status: "active" as const,
      expiresAt, createdAt: now, revokedAt: null, lastUsedAt: null } };
  };
  const publicCredential = (record: ReturnType<typeof tokenRecord>["record"]): PrincipalCredential => ({
    id: record.id, principalId: record.principalId, kind: record.kind, label: record.label, tokenPrefix: record.tokenPrefix,
    status: record.status, expiresAt: record.expiresAt, createdAt: record.createdAt, revokedAt: record.revokedAt, lastUsedAt: record.lastUsedAt,
  });

  const delegate = (input: SyntheticDelegationInput): RuntimeDelegation => {
    const now = clock(), current = runtimeAccess(store).getRuntimeDelegation(input.principalId, input.projectId);
    const agent = store.getPrincipal(input.principalId);
    if (agent?.kind !== "agent" || agent.status !== "active") throw new Error("Synthetic delegation requires an active agent.");
    if (!store.hasRuntimeProject(input.projectId)) throw new Error("Synthetic delegation requires a registered project.");
    const delegation: RuntimeDelegation = {
      principalId: input.principalId, projectId: input.projectId, sponsorId: input.sponsorId ?? sponsor.id,
      actions: canonical(input.actions), revision: input.expectedRevision + 1,
      expiresAt: input.expiresAt === undefined ? current?.expiresAt ?? null : input.expiresAt === null ? null : future(input.expiresAt, now),
      updatedAt: now, revokedAt: null,
    };
    if (!runtimeAccess(store).saveRuntimeDelegation(delegation, input.expectedRevision, FIXTURE_ACTOR)) throw new Error("Stale synthetic delegation revision.");
    return delegation;
  };

  const issue = (input: SyntheticIssueInput): SyntheticScopedCredential => {
    const now = clock(), agent = store.getPrincipal(input.principalId);
    if (agent?.kind !== "agent" || agent.status !== "active") throw new Error("Synthetic credential requires an active agent.");
    const requested = uniqueScopes(input.projects);
    for (const scope of requested) {
      const delegation = runtimeAccess(store).getRuntimeDelegation(agent.id, scope.projectId);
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
    runtimeAccess(store).issueScopedCredential(issued.record, scopes, FIXTURE_ACTOR);
    return { token: issued.token, credential: publicCredential(issued.record), scopes };
  };

  return {
    /** The synthetic human sponsor: an active account with no grant, credential, enrollment or session. */
    sponsor,
    /** An active agent account with no credential, delegation or grant. */
    agent: () => createAccount("agent"),
    delegate, issue,
  };
}
export type SyntheticRuntimeAuthority = ReturnType<typeof syntheticRuntimeAuthority>;
