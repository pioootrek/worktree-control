import type { RuntimeMembershipStore } from "./runtime-membership-service";
import { effectiveKnowledgePermissions, effectiveRuntimeActions, effectiveHumanRuntimeActions, isAuthorized, type AuthorizationSubject, type RuntimeAuthority } from "@/server/modules/authorization";
import type { AuthorizationAction, AuthorizationResource, SubjectKind } from "@/shared/contracts/authorization";
import {
  issueRuntimeCredentialSchema, rotateRuntimeCredentialSchema, runtimeActions,
  type RuntimeAccessEntry, type RuntimeAction, type RuntimeCredentialScope,
} from "@/shared/contracts/runtime-access";
import type { ZodType } from "zod";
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
  /** No longer produced since the legacy role writers were removed (D3-1b); still mapped by the HTTP route. */
  | "role_revision_conflict"
  | "runtime_forbidden"
  /** No longer produced since the runtime delegation writers were removed (D3-1b); still mapped by the HTTP route. */
  | "runtime_revision_conflict";

export class IdentityError extends Error {
  constructor(readonly code: IdentityErrorCode, message: string) {
    super(message);
    this.name = "IdentityError";
  }
}

export interface IssueAgentTokenInput {
  principalId: string;
  label: string;
  expiresAt?: string;
}

export interface IssuedAgentToken {
  credential: PrincipalCredential;
  token: string;
}

export interface IssuedRuntimeCredential extends IssuedAgentToken {
  scopes: RuntimeCredentialScope[];
}

export interface RotatedRuntimeCredential extends IssuedRuntimeCredential {
  /** Revoked in the same transaction. Its credential-bound vault grants are not copied. */
  replacedCredentialId: string;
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

function parseToken(token: string): { id: string; hash: Buffer } | null {
  const match = /^wts_([0-9a-f-]{36})_([0-9a-f]{64})$/.exec(token);
  return match ? { id: match[1]!, hash: hashToken(token) } : null;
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

  authenticateBearer(token: string): CredentialAuthenticatedPrincipal {
    const parsed = parseToken(token);
    const record = parsed ? this.store.getCredentialForAuthentication(parsed.id) : null;
    const expected = record && /^[0-9a-f]{64}$/.test(record.verifierHash)
      ? Buffer.from(record.verifierHash, "hex")
      : DUMMY_HASH;
    const supplied = parsed?.hash ?? hashToken(token);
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

  issueAgentToken(input: IssueAgentTokenInput, actor: AuthenticatedPrincipal): IssuedAgentToken {
    this.requireOwnerSession(actor);
    const principal = this.store.getPrincipal(input.principalId);
    if (!principal || principal.kind !== "agent" || principal.status !== "active") {
      throw new IdentityError("principal_forbidden", "Token można wydać wyłącznie aktywnemu agentowi.");
    }
    const label = input.label.trim();
    if (!label || label.length > 120) {
      throw new IdentityError("invalid_request", "Etykieta tokenu musi mieć od 1 do 120 znaków.");
    }
    const now = this.clock();
    const expiresAtTimestamp = input.expiresAt === undefined ? null : Date.parse(input.expiresAt);
    if (expiresAtTimestamp !== null && !Number.isFinite(expiresAtTimestamp)) {
      throw new IdentityError("invalid_request", "Nieprawidłowa data wygaśnięcia.");
    }
    const expiresAt = expiresAtTimestamp === null ? null : new Date(expiresAtTimestamp).toISOString();
    if (expiresAt !== null && expiresAt <= now) {
      throw new IdentityError("invalid_request", "Data wygaśnięcia musi być w przyszłości.");
    }

    const issued = this.createTokenRecord(principal.id, "agent_token", label, now, expiresAt);
    this.store.saveCredential(issued.record, actor.principalId);
    return { credential: publicCredential(issued.record), token: issued.token };
  }

  createWorker(actor: AuthenticatedPrincipal): Principal {
    this.requireOwnerSession(actor);
    const principal: Principal = { id: this.id(), kind: "worker", status: "active" };
    this.store.savePrincipal(principal, actor.principalId);
    return principal;
  }

  issueWorkerToken(input: IssueAgentTokenInput, actor: AuthenticatedPrincipal): IssuedAgentToken {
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
    const now = this.clock();
    const project: KnowledgeProject = {
      id: this.id(), name, status: "active", revision: 1, createdAt: now, updatedAt: now,
    };
    this.store.saveKnowledgeProject(project, actor.principalId);
    return project;
  }

  revokeCredential(credentialId: string, actor: AuthenticatedPrincipal): void {
    this.requireOwnerSession(actor);
    if (!this.store.revokeCredential(credentialId, this.clock(), actor.principalId)) {
      throw new IdentityError("invalid_request", "Nie znaleziono poświadczenia.");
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

  issueRuntimeCredential(value: unknown, actor: AuthenticatedPrincipal): IssuedRuntimeCredential {
    const store = this.requireRuntimeAdministration(actor);
    const input = parseRuntimeInput(issueRuntimeCredentialSchema, value, "Invalid runtime credential request.");
    const principal = this.store.getPrincipal(input.principalId);
    if (principal?.kind !== "agent" || principal.status !== "active") {
      throw new IdentityError("principal_forbidden", "A runtime credential can be issued only to an active agent.");
    }
    const label = input.label.trim();
    if (!label) throw new IdentityError("invalid_request", "Credential label must contain 1 to 120 characters.");
    const now = this.clock();
    const expiresAt = futureTimestamp(input.expiresAt, now);
    const requested = uniqueScopes(input.projects);
    for (const scope of requested) {
      const delegation = store.getRuntimeDelegation(principal.id, scope.projectId);
      const sponsor = delegation ? this.store.getPrincipal(delegation.sponsorId) : null;
      if (!store.hasRuntimeProject(scope.projectId) || !delegation || delegation.revokedAt !== null
        || (delegation.expiresAt !== null && delegation.expiresAt <= now)
        || sponsor?.kind !== "owner" || sponsor.status !== "active"
        || scope.actions.some(action => !delegation.actions.includes(action))) {
        throw new IdentityError("invalid_request", `Project ${scope.projectId} has no active delegation covering the requested actions.`);
      }
    }
    const issued = this.createTokenRecord(principal.id, "agent_token", label, now, expiresAt);
    const scopes = requested.map(scope => ({ credentialId: issued.record.id, projectId: scope.projectId, actions: scope.actions, createdAt: now }));
    store.issueScopedCredential(issued.record, scopes, actor.principalId);
    return { credential: publicCredential(issued.record), token: issued.token, scopes };
  }

  rotateRuntimeCredential(value: unknown, actor: AuthenticatedPrincipal): RotatedRuntimeCredential {
    const store = this.requireRuntimeAdministration(actor);
    const input = parseRuntimeInput(rotateRuntimeCredentialSchema, value, "Invalid runtime credential rotation.");
    const now = this.clock();
    const replaced = this.store.getCredentialForAuthentication(input.credentialId);
    const principal = replaced ? this.store.getPrincipal(replaced.principalId) : null;
    const previous = replaced ? store.listRuntimeCredentialScopes(replaced.id) : [];
    if (!replaced || replaced.kind !== "agent_token" || replaced.status !== "active" || replaced.revokedAt !== null
      || (replaced.expiresAt !== null && replaced.expiresAt <= now)
      || principal?.kind !== "agent" || principal.status !== "active" || !previous.length) {
      throw new IdentityError("invalid_request", "An active scoped runtime credential of an active agent is required.");
    }
    const expiresAt = input.expiresAt === undefined ? replaced.expiresAt : futureTimestamp(input.expiresAt, now);
    if (replaced.expiresAt !== null && (expiresAt === null || expiresAt > replaced.expiresAt)) {
      throw new IdentityError("invalid_request", "Rotation cannot extend the replaced credential's expiry.");
    }
    const narrowed = input.projects ? uniqueScopes(input.projects) : previous.map(({ projectId, actions }) => ({ projectId, actions }));
    for (const scope of narrowed) {
      const prior = previous.find(entry => entry.projectId === scope.projectId);
      if (!prior || scope.actions.some(action => !prior.actions.includes(action))) {
        throw new IdentityError("invalid_request", "Rotation can only keep or narrow the replaced credential's scope.");
      }
    }
    const label = input.label?.trim() ?? replaced.label;
    if (!label) throw new IdentityError("invalid_request", "Credential label must contain 1 to 120 characters.");
    const issued = this.createTokenRecord(principal.id, "agent_token", label, now, expiresAt);
    const scopes = narrowed.map(scope => ({ credentialId: issued.record.id, projectId: scope.projectId, actions: scope.actions, createdAt: now }));
    if (!store.rotateScopedCredential(replaced.id, now, issued.record, scopes, actor.principalId)) {
      throw new IdentityError("invalid_request", "An active scoped runtime credential of an active agent is required.");
    }
    return { credential: publicCredential(issued.record), token: issued.token, scopes, replacedCredentialId: replaced.id };
  }

  /**
   * Runtime delegation needed a current owner session as its sponsor. Owner
   * sessions were retired (D3-1a) and installation authority cannot sponsor
   * agents, so no actor can administer runtime delegations or scoped runtime
   * credentials any more: every caller is refused after authentication, and
   * nothing substitutes another sponsor. The delegation actions were removed
   * (D3-1b, rows 11.18 to 11.20); the credential issue and rotation (rows
   * 11.21 and 11.22) stay refused here until D3-1c removes them.
   */
  private requireRuntimeAdministration(actor: AuthenticatedPrincipal): RuntimeAccessStore {
    this.requireCurrentAuthentication(actor);
    throw new IdentityError("owner_authentication_required", "Runtime delegation required an owner session, which no longer exists; the installation token cannot sponsor agents.");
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
    ) {
      throw new IdentityError("invalid_credential", "Nieprawidłowe lub nieaktywne poświadczenie.");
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

function canonicalActions(actions: readonly RuntimeAction[]): RuntimeAction[] {
  return runtimeActions.filter(action => actions.includes(action));
}

function uniqueScopes(scopes: Array<{ projectId: string; actions: RuntimeAction[] }>): Array<{ projectId: string; actions: RuntimeAction[] }> {
  if (new Set(scopes.map(scope => scope.projectId)).size !== scopes.length) {
    throw new IdentityError("invalid_request", "Each project may appear only once in a credential scope.");
  }
  return scopes.map(scope => ({ projectId: scope.projectId, actions: canonicalActions(scope.actions) }));
}

function earliest(left: string | null, right: string | null): string | null {
  if (left === null) return right;
  if (right === null) return left;
  return left < right ? left : right;
}

function futureTimestamp(value: string | undefined, now: string): string | null {
  if (value === undefined) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new IdentityError("invalid_request", "Invalid expiry timestamp.");
  const normalized = new Date(parsed).toISOString();
  if (normalized <= now) throw new IdentityError("invalid_request", "Expiry must be in the future.");
  return normalized;
}

function parseRuntimeInput<T>(schema: ZodType<T>, value: unknown, message: string): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  // Unsupported grants are refused explicitly rather than stored for a later slice.
  if (parsed.error.issues.some(issue => issue.path.includes("actions"))) {
    throw new IdentityError("invalid_request", `Unsupported runtime action. Supported actions: ${runtimeActions.join(", ")}.`);
  }
  throw new IdentityError("invalid_request", message);
}
