import type { RuntimeMembershipStore } from "./runtime-membership-service";
import { isKnowledgeProjectId } from "./project-id";
import { effectiveKnowledgePermissions, effectiveRuntimeActions, effectiveHumanRuntimeActions, isAuthorized, type AuthorizationSubject, type RuntimeAuthority } from "@/server/modules/authorization";
import type { AuthorizationAction, AuthorizationResource, SubjectKind } from "@/shared/contracts/authorization";
import type { RuntimeAccessEntry, RuntimeAction } from "@/shared/contracts/runtime-access";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

import type {
  AuthenticatedIdentity,
  AuthenticatedPrincipal,
  CredentialAuthenticatedPrincipal,
  ProviderSessionAuthority,
  ProviderSessionActor,
  CredentialAuthenticationRecord,
  IdentityStore,
  InstallationAuthority,
  KnowledgePermission,
  KnowledgeProject,
  Principal,
  PrincipalCredential,
  PrincipalKind,
  RuntimeAccessStore,
} from "./contracts";

export type IdentityErrorCode =
  | "invalid_credential"
  | "owner_authentication_required"
  | "principal_forbidden"
  | "knowledge_forbidden"
  | "invalid_request"
  | "runtime_forbidden";

export class IdentityError extends Error {
  constructor(readonly code: IdentityErrorCode, message: string) {
    super(message);
    this.name = "IdentityError";
  }
}

/**
 * A worker token request. Agent tokens are issued and revoked only by
 * `account.token_issue` and `account.token_revoke` (D3-1c, rows 11.8 and
 * 11.10); this service issues and revokes worker tokens alone, for the
 * remote-verification provisioning that stays until D3-12.
 */
export interface IssueWorkerTokenInput {
  principalId: string;
  label: string;
  expiresAt?: string;
}

export interface IssuedWorkerToken {
  credential: PrincipalCredential;
  token: string;
}

/** Identical for missing and unauthorized projects so denials do not reveal registration. */
export const RUNTIME_ACCESS_DENIED = "The project does not exist or this credential is not authorized for the requested action.";

export interface CreateKnowledgeProjectInput {
  name: string;
}

const TOKEN_PREFIX = "wts";
const DUMMY_HASH = Buffer.alloc(32);

function hashToken(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

/**
 * The domain of the synthetic agent verifier (OPEN-19). In token mode an agent
 * token authenticates only if its stored verifier is the SHA-256 of this
 * domain followed by the whole wire token. Only the fresh sandbox and the
 * test-only legacy agent writer store such a verifier; `account.token_issue`
 * stores the SHA-256 of the token alone, so an account token, which only
 * better-auth issues and revokes, never authenticates in token mode, where no
 * operation could revoke it. The wire format is the same `wts_` token.
 */
const SYNTHETIC_AGENT_DOMAIN = "wtc-sandbox-agent-v1\0";
/** Bounds the per-process record of agent credentials verified under the synthetic domain. */
const SYNTHETIC_AGENT_RECORD_LIMIT = 4096;

function syntheticAgentHash(token: string): Buffer {
  return createHash("sha256").update(`${SYNTHETIC_AGENT_DOMAIN}${token}`, "utf8").digest();
}

function parseToken(token: string): { id: string } | null {
  const match = /^wts_([0-9a-f-]{36})_([0-9a-f]{64})$/.exec(token);
  return match ? { id: match[1]! } : null;
}

function publicCredential(record: CredentialAuthenticationRecord): PrincipalCredential {
  return {
    id: record.id,
    principalId: record.principalId,
    kind: record.kind,
    label: record.label,
    tokenPrefix: record.tokenPrefix,
    status: record.status,
    expiresAt: record.expiresAt,
    createdAt: record.createdAt,
    revokedAt: record.revokedAt,
    lastUsedAt: record.lastUsedAt,
  };
}

/**
 * The only credential pairs that authenticate. A historical owner session
 * never matches, whatever its stored status, expiry or principal: owner
 * sessions were retired with the owner principal (D3-1a).
 */
function credentialMatchesPrincipal(
  credential: CredentialAuthenticationRecord,
  principalKind: AuthenticatedPrincipal["principalKind"],
): boolean {
  return (credential.kind === "agent_token" && principalKind === "agent")
    || (credential.kind === "worker_token" && principalKind === "worker");
}

export class IdentityService {
  constructor(
    private readonly store: IdentityStore,
    private readonly clock: () => string = () => new Date().toISOString(),
    private readonly id: () => string = randomUUID,
    private readonly secret: () => string = () => randomBytes(32).toString("hex"),
    private readonly installationAuthority?: InstallationAuthority,
    private readonly runtimeAccess?: RuntimeAccessStore,
    private readonly providerSessions?: ProviderSessionAuthority,
    private readonly runtimeMemberships?: RuntimeMembershipStore,
  ) {}

  /**
   * Agent credentials this service verified under the synthetic domain, each
   * with the stored verifier it matched. In token mode an agent actor passes a
   * current check only while its credential is recorded here with an unchanged
   * verifier, so a context retained by credential ID alone (a queued test
   * run, a pending vault request) authorizes nothing until the same token is
   * presented again in this process. The record lives only in memory: it
   * starts empty after every restart.
   */
  private readonly syntheticAgents = new Map<string, string>();

  /**
   * Whether agent tokens use the synthetic verifier: exactly when the
   * installation authority reports token mode, a controller's boot mode or
   * the persisted mode offline. No per-request value selects it.
   */
  private separatesAgentTokens(): boolean {
    return this.installationAuthority?.mode?.() === "token";
  }

  /**
   * The verifier `authenticateBearer` of this service expects for an agent
   * token: the synthetic one in token mode, the SHA-256 of the token
   * otherwise. Only the fresh sandbox and the test-only legacy agent writer
   * store it; `account.token_issue` never uses it.
   */
  syntheticAgentTokenVerifier(token: string): string {
    return (this.separatesAgentTokens() ? syntheticAgentHash(token) : hashToken(token)).toString("hex");
  }

  /**
   * Authenticates an agent or worker token. A worker token, and an agent token
   * outside token mode, matches the SHA-256 of the whole token. In token mode
   * an agent token matches only the synthetic verifier, with no second try
   * against the plain one: an account token is refused there before any usage
   * is recorded (OPEN-19).
   */
  authenticateBearer(token: string): CredentialAuthenticatedPrincipal {
    const separated = this.separatesAgentTokens();
    const parsed = parseToken(token);
    const record = parsed ? this.store.getCredentialForAuthentication(parsed.id) : null;
    const expected = record && /^[0-9a-f]{64}$/.test(record.verifierHash)
      ? Buffer.from(record.verifierHash, "hex")
      : DUMMY_HASH;
    const synthetic = separated && record?.kind === "agent_token";
    const supplied = synthetic ? syntheticAgentHash(token) : hashToken(token);
    const matches = timingSafeEqual(expected, supplied);
    const principal = record ? this.store.getPrincipal(record.principalId) : null;
    const now = this.clock();

    if (
      !matches
      || !record
      || record.status !== "active"
      || record.revokedAt !== null
      || (record.expiresAt !== null && record.expiresAt <= now)
      || !principal
      || principal.status !== "active"
      || (principal.kind !== "agent" && principal.kind !== "worker")
      || !credentialMatchesPrincipal(record, principal.kind)
    ) {
      throw new IdentityError("invalid_credential", "Nieprawidłowe lub nieaktywne poświadczenie.");
    }

    this.store.recordCredentialUsed(record.id, now);
    if (synthetic) this.recordSyntheticAgent(record);
    return {
      principalId: principal.id,
      principalKind: principal.kind,
      credentialId: record.id,
      authenticationMethod: record.kind,
    };
  }

  describeIdentity(actor: AuthenticatedPrincipal): AuthenticatedIdentity {
    this.requireCurrentAuthentication(actor);
    const principal = this.store.getPrincipal(actor.principalId)!;
    if (principal.kind === "installation") {
      return { principal, credential: null, knowledgeGrants: [], installationAuthority: true };
    }
    const credential = actor.authenticationMethod === "provider_session" ? null : this.store.getCredentialForAuthentication(actor.credentialId)!;
    return {
      principal,
      credential: credential ? publicCredential(credential) : null,
      ...(principal.kind === "agent" && this.runtimeAccess && credential ? { runtimeAccess: this.currentRuntimeAccess(actor, credential) } : {}),
      ...(actor.authenticationMethod === "provider_session" ? { runtimeAccess: this.humanRuntimeAccess(actor) } : {}),
      knowledgeGrants: this.store.listKnowledgeProjectGrants(actor.principalId)
        .filter((grant) => grant.revokedAt === null)
        .map(grant => ({ projectId: grant.projectId, permissions: effectiveKnowledgePermissions(this.subject(actor), grant.projectId, {
          ordinaryHuman: principal.kind === "human", grant, binding: this.store.getKnowledgeRoleBinding(actor.principalId, grant.projectId),
        }) }))
        .filter(grant => grant.permissions.length > 0),
    };
  }

  createWorker(actor: AuthenticatedPrincipal): Principal {
    this.requireOwnerSession(actor);
    const principal: Principal = { id: this.id(), kind: "worker", status: "active" };
    this.store.savePrincipal(principal, actor.principalId);
    return principal;
  }

  issueWorkerToken(input: IssueWorkerTokenInput, actor: AuthenticatedPrincipal): IssuedWorkerToken {
    this.requireOwnerSession(actor);
    const principal = this.store.getPrincipal(input.principalId);
    if (principal?.kind !== "worker" || principal.status !== "active") throw new IdentityError("principal_forbidden", "Active worker required.");
    if (!input.label.trim() || input.label.length > 120) throw new IdentityError("invalid_request", "Invalid token label.");
    const now = this.clock();
    const expiresAt = input.expiresAt === undefined ? null : new Date(input.expiresAt).toISOString();
    if (expiresAt && expiresAt <= now) throw new IdentityError("invalid_request", "Token expiry must be in the future.");
    const issued = this.createTokenRecord(principal.id, "worker_token", input.label.trim(), now, expiresAt);
    this.store.saveCredential(issued.record, actor.principalId);
    return { credential: publicCredential(issued.record), token: issued.token };
  }

  createKnowledgeProject(input: CreateKnowledgeProjectInput, actor: AuthenticatedPrincipal): KnowledgeProject {
    this.requireOwnerSession(actor);
    const name = input.name.trim();
    if (!name || name.length > 120) {
      throw new IdentityError("invalid_request", "Nazwa projektu wiedzy musi mieć od 1 do 120 znaków.");
    }
    const id = this.id();
    // A generated ID is stored exactly as generated: one outside the contract's grammar is a fault, never renamed.
    if (!isKnowledgeProjectId(id)) throw new Error("Generated Knowledge project ID is outside the project ID grammar.");
    const now = this.clock();
    const project: KnowledgeProject = {
      id, name, status: "active", revision: 1, createdAt: now, updatedAt: now,
    };
    this.store.saveKnowledgeProject(project, actor.principalId);
    return project;
  }

  /**
   * Revokes one active worker token and nothing else. The credential must be
   * a stored `worker_token` whose principal is a worker, and, when the caller
   * names the worker principal it provisioned, that same principal. Every
   * other credential, an agent token or a historical owner session among
   * them, is refused with the answer an unknown credential gets, before the
   * store's revocation runs: it stays exactly as it was. Agent tokens are
   * revoked by `account.token_revoke` only.
   */
  revokeWorkerToken(credentialId: string, actor: AuthenticatedPrincipal, workerPrincipalId?: string): void {
    this.requireOwnerSession(actor);
    const credential = this.store.getCredentialForAuthentication(credentialId);
    const principal = credential ? this.store.getPrincipal(credential.principalId) : null;
    if (!credential || credential.kind !== "worker_token"
      || !principal || principal.kind !== "worker" || principal.id !== credential.principalId
      || (workerPrincipalId !== undefined && credential.principalId !== workerPrincipalId)
      || !this.store.revokeCredential(credential.id, this.clock(), actor.principalId)) {
      throw new IdentityError("invalid_request", "Nie znaleziono tokenu workera.");
    }
  }

  authorizeKnowledge(
    actor: AuthenticatedPrincipal,
    projectId: string,
    permission: KnowledgePermission,
    options: { allowArchived?: boolean } = {},
  ): void {
    this.authorize(actor, permission, { kind: "knowledge-project", id: projectId }, options);
  }

  /** The application boundary re-reads authentication and authority on every operation. */
  authorize(actor: AuthenticatedPrincipal, action: AuthorizationAction, resource: AuthorizationResource, context: { allowArchived?: boolean } = {}): void {
    this.requireCurrentAuthentication(actor);
    if (resource.kind === "runtime-project") {
      if (!isAuthorized(this.subject(actor), action, resource, {
        project: null, grant: null, binding: null, runtime: this.runtimeAuthority(actor, resource.id),
        humanRuntime: actor.authenticationMethod === "provider_session" ? this.humanRuntimeAuthority(actor, resource.id) : undefined,
      })) throw new IdentityError("runtime_forbidden", RUNTIME_ACCESS_DENIED);
      return;
    }
    const knowledge = resource.kind === "knowledge-project";
    if (!isAuthorized(this.subject(actor), action, resource, {
      project: knowledge ? this.store.getKnowledgeProject(resource.id) : null,
      grant: knowledge ? this.store.getKnowledgeProjectGrant(actor.principalId, resource.id) : null,
      binding: knowledge ? this.store.getKnowledgeRoleBinding(actor.principalId, resource.id) : null,
      ordinaryHuman: this.store.getPrincipal(actor.principalId)?.kind === "human",
      installationAuthenticated: actor.principalKind === "installation" && this.installationAuthority?.isCurrentInstallationActor(actor) === true,
      allowArchived: context.allowArchived,
    })) throw new IdentityError("knowledge_forbidden", "Brak dostępu do projektu wiedzy.");
  }

  /** Linking, re-pointing and unlinking a runtime project: the current installation only. */
  authorizeKnowledgeRuntimeLink(actor: AuthenticatedPrincipal): void {
    this.requireCurrentAuthentication(actor);
    const installation = actor.principalKind === "installation" && this.installationAuthority?.isCurrentInstallationActor(actor) === true;
    if (!installation) throw new IdentityError("knowledge_forbidden", "Brak dostępu do projektu wiedzy.");
  }

  /** No current actor carries the retired owner-session evidence, so `humanSession` is always false. */
  private subject(actor: AuthenticatedPrincipal): AuthorizationSubject {
    return { id: actor.principalId, kind: subjectKind(actor.principalKind), humanSession: false };
  }

  /** Re-reads credential, agent, delegation, ceiling and sponsor; throws one safe denial for every failure. */
  authorizeRuntime(actor: AuthenticatedPrincipal, projectId: string, action: RuntimeAction): void {
    try {
      this.authorize(actor, action, { kind: "runtime-project", id: projectId });
    } catch (error) {
      if (error instanceof IdentityError) throw new IdentityError("runtime_forbidden", RUNTIME_ACCESS_DENIED);
      throw error;
    }
  }

  /** Current effective runtime scope of the authenticated credential. */
  runtimeAccessFor(actor: AuthenticatedPrincipal): RuntimeAccessEntry[] {
    this.requireCurrentAuthentication(actor);
    if (actor.authenticationMethod === "provider_session") return this.humanRuntimeAccess(actor);
    if (actor.principalKind !== "agent" || !this.runtimeAccess) return [];
    return this.currentRuntimeAccess(actor, this.store.getCredentialForAuthentication(actor.credentialId)!);
  }

  /** Exact opaque session plus current explicit aggregate; no stored machine credential. */
  resolveHumanRuntimeAuthority(actor: ProviderSessionActor, projectId: string, actions: readonly RuntimeAction[]): import("./contracts").HumanRuntimeAuthority {
    this.requireCurrentAuthentication(actor);
    if (actor.authenticationMethod !== "provider_session") throw new IdentityError("invalid_credential", "Invalid provider session.");
    for (const action of actions) this.authorizeRuntime(actor, projectId, action);
    const session = this.providerSessions?.resolveRuntimeSession?.(actor, this.clock());
    const membership = this.runtimeMemberships?.getRuntimeMembership(actor.principalId, projectId);
    if (!session || session.principalId !== actor.principalId || !membership
      || !effectiveHumanRuntimeActions(this.subject(actor), projectId, this.humanRuntimeAuthority(actor, projectId)).length) {
      throw new IdentityError("runtime_forbidden", RUNTIME_ACCESS_DENIED);
    }
    return Object.freeze({ ...session, membershipRevision: membership.revision, permissions: Object.freeze([...membership.permissions]) });
  }

  captureHumanVerificationAuthority(actor: ProviderSessionActor, projectId: string) {
    const authority = this.resolveHumanRuntimeAuthority(actor, projectId, ["tests:run"]);
    const reference = this.providerSessions?.captureRuntimeSession?.(actor, this.clock());
    if (!reference || reference.sessionKey !== authority.sessionKey) throw new IdentityError("runtime_forbidden", RUNTIME_ACCESS_DENIED);
    return { authority, reference };
  }

  validateHumanVerificationAuthority(authority: import("./contracts").HumanRuntimeAuthority,
    reference: import("./contracts").RetainedProviderSession, projectId: string): void {
    const principal = this.store.getPrincipal(authority.principalId);
    const membership = this.runtimeMemberships?.getRuntimeMembership(authority.principalId, projectId);
    if (!principal || principal.status !== "active" || principal.kind !== "human"
      || reference.principalId !== authority.principalId || reference.sessionKey !== authority.sessionKey
      || reference.evidenceKey !== authority.evidenceKey || reference.generation !== authority.generation || reference.deadline !== authority.deadline
      || !this.providerSessions?.validateRetainedRuntimeSession?.(reference, this.clock())
      || !membership || membership.revision !== authority.membershipRevision
      || JSON.stringify(membership.permissions) !== JSON.stringify(authority.permissions)
      || !effectiveHumanRuntimeActions({ id: principal.id, kind: "human", humanSession: false }, projectId, {
        providerSession: true, project: this.runtimeAccess?.hasRuntimeProject(projectId) ? { id: projectId } : null, membership,
      }).includes("tests:run")) throw new IdentityError("runtime_forbidden", RUNTIME_ACCESS_DENIED);
  }

  private humanRuntimeAuthority(actor: AuthenticatedPrincipal, projectId: string) {
    return {
      providerSession: actor.authenticationMethod === "provider_session",
      project: this.runtimeAccess?.hasRuntimeProject(projectId) ? { id: projectId } : null,
      membership: this.runtimeMemberships?.getRuntimeMembership(actor.principalId, projectId) ?? null,
    };
  }

  private humanRuntimeAccess(actor: ProviderSessionActor): RuntimeAccessEntry[] {
    if (!this.runtimeMemberships) return [];
    const result: RuntimeAccessEntry[] = [];
    let after: string | undefined;
    do {
      const page = this.runtimeMemberships.listRuntimeMemberships({ principalId: actor.principalId, limit: 20, after });
      for (const membership of page.items) {
        const projectId = membership.scope.id;
        const actions = effectiveHumanRuntimeActions(this.subject(actor), projectId, this.humanRuntimeAuthority(actor, projectId));
        if (actions.length) result.push({ projectId, actions, expiresAt: null });
      }
      after = page.nextAfter ?? undefined;
    } while (after !== undefined);
    return result;
  }

  private runtimeAuthority(actor: AuthenticatedPrincipal, projectId: string): RuntimeAuthority | undefined {
    const store = this.runtimeAccess;
    if (!store || actor.principalKind !== "agent") return undefined;
    const delegation = store.getRuntimeDelegation(actor.principalId, projectId);
    const sponsor = delegation ? this.store.getPrincipal(delegation.sponsorId) : null;
    return {
      now: this.clock(),
      credentialId: actor.credentialId,
      project: store.hasRuntimeProject(projectId) ? { id: projectId } : null,
      delegation,
      scope: store.getRuntimeCredentialScope(actor.credentialId, projectId),
      sponsor: sponsor ? { id: sponsor.id, kind: subjectKind(sponsor.kind), status: sponsor.status } : null,
    };
  }

  private currentRuntimeAccess(actor: AuthenticatedPrincipal, credential: CredentialAuthenticationRecord): RuntimeAccessEntry[] {
    const store = this.runtimeAccess;
    if (!store || actor.authenticationMethod === "provider_session") return [];
    return store.listRuntimeCredentialScopes(actor.credentialId).flatMap((scope) => {
      const authority = this.runtimeAuthority(actor, scope.projectId);
      const actions = authority ? effectiveRuntimeActions(this.subject(actor), scope.projectId, authority) : [];
      if (!actions.length) return [];
      return [{ projectId: scope.projectId, actions, expiresAt: earliest(credential.expiresAt, authority!.delegation!.expiresAt) }];
    });
  }

  /**
   * The legacy installation-level check: only the current installation
   * authority passes. It once also admitted an owner session; owner sessions
   * were retired (D3-1a) and nothing replaces them here. The name and error
   * code stay until its remaining callers move to the shared operations.
   */
  requireOwnerSession(actor: AuthenticatedPrincipal): void {
    this.requireCurrentAuthentication(actor);
    if (actor.principalKind !== "installation") {
      throw new IdentityError("owner_authentication_required", "Ta operacja wymaga uprawnień instalacji.");
    }
  }

  private requireCurrentAuthentication(actor: AuthenticatedPrincipal): void {
    if (actor.authenticationMethod === "provider_session") {
      const principal = this.store.getPrincipal(actor.principalId);
      if (actor.principalKind !== "human" || principal?.kind !== "human" || principal.status !== "active"
        || !this.providerSessions?.isCurrentProviderSession(actor, this.clock())) {
        throw new IdentityError("invalid_credential", "Nieprawidłowe lub nieaktywne poświadczenie.");
      }
      return;
    }
    if (this.installationAuthority?.permitsCredential?.(actor) === false) {
      throw new IdentityError("invalid_credential", "Nieprawidłowe lub nieaktywne poświadczenie.");
    }
    const principal = this.store.getPrincipal(actor.principalId);
    if (actor.principalKind === "installation") {
      if (
        principal?.kind !== "installation"
        || principal.status !== "active"
        || !this.installationAuthority?.isCurrentInstallationActor(actor)
      ) {
        throw new IdentityError("invalid_credential", "Nieprawidłowe lub nieaktywne poświadczenie.");
      }
      return;
    }
    const credential = this.store.getCredentialForAuthentication(actor.credentialId);
    const now = this.clock();
    if (
      !principal
      || principal.status !== "active"
      || principal.kind !== actor.principalKind
      || !credential
      || credential.principalId !== principal.id
      || credential.kind !== actor.authenticationMethod
      || !credentialMatchesPrincipal(credential, principal.kind)
      || credential.status !== "active"
      || credential.revokedAt !== null
      || (credential.expiresAt !== null && credential.expiresAt <= now)
      || (credential.kind === "agent_token" && this.separatesAgentTokens()
        && this.syntheticAgents.get(credential.id) !== credential.verifierHash)
    ) {
      throw new IdentityError("invalid_credential", "Nieprawidłowe lub nieaktywne poświadczenie.");
    }
  }

  /** Records a credential that has just matched the synthetic verifier, most recent last, within the bound. */
  private recordSyntheticAgent(record: CredentialAuthenticationRecord): void {
    this.syntheticAgents.delete(record.id);
    this.syntheticAgents.set(record.id, record.verifierHash);
    if (this.syntheticAgents.size > SYNTHETIC_AGENT_RECORD_LIMIT) {
      this.syntheticAgents.delete(this.syntheticAgents.keys().next().value!);
    }
  }

  private createTokenRecord(
    principalId: string,
    kind: CredentialAuthenticationRecord["kind"],
    label: string,
    createdAt: string,
    expiresAt: string | null,
  ): { record: CredentialAuthenticationRecord; token: string } {
    const credentialId = this.id();
    const secret = this.secret();
    if (!/^[0-9a-f]{64}$/.test(secret)) throw new Error("Generator tokenu nie zwrócił 256-bitowego sekretu.");
    const token = `${TOKEN_PREFIX}_${credentialId}_${secret}`;
    return {
      token,
      record: {
        id: credentialId,
        principalId,
        kind,
        label,
        tokenPrefix: `${TOKEN_PREFIX}_${credentialId}`,
        verifierHash: hashToken(token).toString("hex"),
        status: "active",
        expiresAt,
        createdAt,
        revokedAt: null,
        lastUsedAt: null,
      },
    };
  }
}

function subjectKind(kind: PrincipalKind): SubjectKind {
  // Stored `owner` principals keep their IDs and kind; policy treats them as humans.
  return kind === "owner" ? "human" : kind;
}

function earliest(left: string | null, right: string | null): string | null {
  if (left === null) return right;
  if (right === null) return left;
  return left < right ? left : right;
}
