import type { KnowledgeRoleBinding } from "@/shared/contracts/authorization";
import { createHash } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import type {
  CredentialAuthenticationRecord,
  AuthenticatedPrincipal,
  IdentityStore,
  InstallationAuthenticationMode,
  InstallationAuthority,
  KnowledgeProject,
  KnowledgeProjectGrant,
  KnowledgeProjectRuntimeLink,
  Principal,
  ProviderSessionActor,
  ProviderSessionAuthority,
  RuntimeAccessStore,
} from "./contracts";
import { IdentityError, IdentityService } from "./identity-service";

const NOW = "2026-09-13T12:00:00.000Z";
const OWNER_CREDENTIAL_ID = "00000000-0000-4000-8000-000000000001";
const AGENT_CREDENTIAL_ID = "00000000-0000-4000-8000-000000000002";
const OWNER_TOKEN = `wts_${OWNER_CREDENTIAL_ID}_${"a".repeat(64)}`;
const AGENT_TOKEN = `wts_${AGENT_CREDENTIAL_ID}_${"b".repeat(64)}`;

function hash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * `owner-1` and its `owner_session` row are historical data, exactly as an
 * older installation stored them: no writer here creates them, and the tests
 * prove that nothing authenticates them. The current installation authority
 * administers the remaining legacy identity actions.
 */
function fixture(installationAuthority: InstallationAuthority | null = { isCurrentInstallationActor: () => true },
  providerSessions?: ProviderSessionAuthority, runtimeAccess?: RuntimeAccessStore) {
  const principals = new Map<string, Principal>([
    ["owner-1", { id: "owner-1", kind: "owner", status: "active" }],
    ["agent-1", { id: "agent-1", kind: "agent", status: "active" }],
    ["installation", { id: "installation", kind: "installation", status: "active" }],
  ]);
  const credentials = new Map<string, CredentialAuthenticationRecord>([[OWNER_CREDENTIAL_ID, {
    id: OWNER_CREDENTIAL_ID,
    principalId: "owner-1",
    kind: "owner_session",
    label: "Owner session",
    tokenPrefix: "wts_owner",
    verifierHash: hash(OWNER_TOKEN),
    status: "active",
    expiresAt: null,
    createdAt: NOW,
    revokedAt: null,
    lastUsedAt: null,
  }]]);
  const projects = new Map<string, KnowledgeProject>([
    ["project-a", { id: "project-a", name: "A", status: "active", revision: 1, createdAt: NOW, updatedAt: NOW }],
    ["project-b", { id: "project-b", name: "B", status: "active", revision: 1, createdAt: NOW, updatedAt: NOW }],
  ]);
  const grants = new Map<string, KnowledgeProjectGrant>();
  const roles = new Map<string, KnowledgeRoleBinding>();
  const links = new Map<string, KnowledgeProjectRuntimeLink>();
  const store: IdentityStore = {
    getPrincipal: (id) => principals.get(id) ?? null,
    listPrincipals: (kind) => [...principals.values()].filter((principal) => !kind || principal.kind === kind),
    savePrincipal: (principal) => { principals.set(principal.id, principal); },
    getCredentialForAuthentication: (id) => credentials.get(id) ?? null,
    saveCredential: (credential) => { credentials.set(credential.id, credential); },
    listPrincipalCredentials: (principalId) => [...credentials.values()]
      .filter((credential) => credential.principalId === principalId)
      .map((credential) => ({
        id: credential.id,
        principalId: credential.principalId,
        kind: credential.kind,
        label: credential.label,
        tokenPrefix: credential.tokenPrefix,
        status: credential.status,
        expiresAt: credential.expiresAt,
        createdAt: credential.createdAt,
        revokedAt: credential.revokedAt,
        lastUsedAt: credential.lastUsedAt,
      })),
    revokeCredential: (id, revokedAt) => {
      const credential = credentials.get(id);
      if (!credential || credential.status === "revoked") return false;
      credentials.set(id, { ...credential, status: "revoked", revokedAt });
      return true;
    },
    recordCredentialUsed: (id, usedAt) => {
      credentials.set(id, { ...credentials.get(id)!, lastUsedAt: usedAt });
    },
    getKnowledgeProject: (id) => projects.get(id) ?? null,
    saveKnowledgeProject: (project) => { projects.set(project.id, project); },
    getKnowledgeProjectGrant: (principalId, projectId) => grants.get(`${principalId}:${projectId}`) ?? null,
    listKnowledgeProjectGrants: (principalId) => [...grants.values()].filter((grant) => grant.principalId === principalId),
    getKnowledgeRoleBinding: (principalId, projectId) => roles.get(`${principalId}:${projectId}`) ?? null,
    getKnowledgeProjectRuntimeLink: (projectId) => links.get(projectId) ?? null,
  };
  const service = new IdentityService(store, () => NOW, () => AGENT_CREDENTIAL_ID, () => "b".repeat(64),
    installationAuthority ?? undefined, runtimeAccess, providerSessions);
  return { service, store, principals, credentials, projects, grants, roles };
}

/**
 * Test-only setup: an active agent token of `agent-1`, written straight into
 * the fixture's credential map as an earlier release stored it. No service
 * method issues or revokes agent tokens any more (D3-1c): `account.token_issue`
 * and `account.token_revoke` do. The consumers below still read such rows.
 */
function seedAgentToken(credentials: Map<string, CredentialAuthenticationRecord>, label = "Codex", expiresAt: string | null = null) {
  credentials.set(AGENT_CREDENTIAL_ID, {
    id: AGENT_CREDENTIAL_ID, principalId: "agent-1", kind: "agent_token", label, tokenPrefix: `wts_${AGENT_CREDENTIAL_ID}`,
    verifierHash: hash(AGENT_TOKEN), status: "active", expiresAt, createdAt: NOW, revokedAt: null, lastUsedAt: null,
  });
  return { credential: { id: AGENT_CREDENTIAL_ID }, token: AGENT_TOKEN };
}

const INSTALLATION: AuthenticatedPrincipal = {
  principalId: "installation", principalKind: "installation", credentialId: "token-1", authenticationMethod: "installation_token",
};
/** The actor a caller could forge from the historical owner rows; it must never pass a current check. */
const FORGED_OWNER = {
  principalId: "owner-1", principalKind: "owner", credentialId: OWNER_CREDENTIAL_ID, authenticationMethod: "owner_session",
} as const satisfies AuthenticatedPrincipal;

/**
 * Test-only writers for the legacy Knowledge grant and role rows, which the
 * remaining Knowledge consumers still read. No service method writes them any
 * more (D3-1b): `role.grant` replaced the legacy administration.
 */
function seedGrant(grants: Map<string, KnowledgeProjectGrant>, principalId: string, projectId: string,
  permissions: KnowledgeProjectGrant["permissions"], revokedAt: string | null = null): void {
  grants.set(`${principalId}:${projectId}`, { principalId, projectId, permissions, revokedAt });
}
function seedRole(roles: Map<string, KnowledgeRoleBinding>, principalId: string, projectId: string,
  role: KnowledgeRoleBinding["role"], revision: number, revokedAt: string | null = null): void {
  roles.set(`${principalId}:${projectId}`, { principalId, projectId, role, revision, updatedAt: NOW, revokedAt });
}

/** The legacy grant, role and runtime delegation administration removed by D3-1b (rows 11.12 to 11.20). */
const REMOVED_ROLE_ADMINISTRATION = [
  "setKnowledgeGrant", "listKnowledgeGrants", "revokeKnowledgeGrant",
  "setKnowledgeRole", "listKnowledgeRoles", "revokeKnowledgeRole",
  "setRuntimeDelegation", "revokeRuntimeDelegation", "listRuntimeAccess",
];
/** The agent token and runtime credential administration removed by D3-1c (rows 11.8, 11.10, 11.21 and 11.22). */
const REMOVED_TOKEN_ADMINISTRATION = ["issueAgentToken", "revokeCredential", "issueRuntimeCredential", "rotateRuntimeCredential"];

function expectCode(operation: () => unknown, code: IdentityError["code"]): void {
  expect(operation).toThrowError(expect.objectContaining<Partial<IdentityError>>({ code }));
}

describe("IdentityService", () => {
  it("has no owner bootstrap, recovery, renewal, old agent administration, legacy grant and role administration or agent token administration left", () => {
    const { service } = fixture();
    for (const removed of [
      "bootstrapOwnerSession", "recoverOwnerSession", "renewOwnerSession", "createFirstOwnerPrincipal", "ownerPrincipalStatus",
      "createAgent", "listAgents", "revokeAgent", "listAgentCredentials",
      ...REMOVED_ROLE_ADMINISTRATION, ...REMOVED_TOKEN_ADMINISTRATION,
    ]) expect(removed in service, removed).toBe(false);
  });

  it("never authenticates a historical owner session, whatever its stored state, and records no use", () => {
    const { service, principals, credentials } = fixture();
    expectCode(() => service.authenticateBearer(OWNER_TOKEN), "invalid_credential");
    // The same credential after the owner row was converted to a human account: still refused.
    principals.set("owner-1", { id: "owner-1", kind: "human", status: "active" });
    expectCode(() => service.authenticateBearer(OWNER_TOKEN), "invalid_credential");
    credentials.set(OWNER_CREDENTIAL_ID, { ...credentials.get(OWNER_CREDENTIAL_ID)!, expiresAt: "2099-01-01T00:00:00.000Z" });
    expectCode(() => service.authenticateBearer(OWNER_TOKEN), "invalid_credential");
    expect(credentials.get(OWNER_CREDENTIAL_ID)).toMatchObject({ kind: "owner_session", status: "active", lastUsedAt: null });
  });

  it("refuses a forged owner actor on every current check before any effect", () => {
    const { service, credentials, grants, projects } = fixture();
    grants.set("owner-1:project-a", { principalId: "owner-1", projectId: "project-a", permissions: ["knowledge:read"], revokedAt: null });
    const before = { credentials: credentials.size, grants: grants.size, projects: projects.size };
    expectCode(() => service.describeIdentity(FORGED_OWNER), "invalid_credential");
    expectCode(() => service.authorizeKnowledge(FORGED_OWNER, "project-a", "knowledge:read"), "invalid_credential");
    expectCode(() => service.authorizeKnowledgeRuntimeLink(FORGED_OWNER), "invalid_credential");
    expectCode(() => service.requireOwnerSession(FORGED_OWNER), "invalid_credential");
    expectCode(() => service.createKnowledgeProject({ name: "forged" }, FORGED_OWNER), "invalid_credential");
    expectCode(() => service.createWorker(FORGED_OWNER), "invalid_credential");
    expectCode(() => service.revokeWorkerToken(OWNER_CREDENTIAL_ID, FORGED_OWNER), "invalid_credential");
    expect({ credentials: credentials.size, grants: grants.size, projects: projects.size }).toEqual(before);
  });

  it("refuses a provider session that names an owner, keeping a current human as the positive control", () => {
    const current = vi.fn(() => true);
    const { service, principals } = fixture(undefined, { isCurrentProviderSession: current });
    principals.set("human-1", { id: "human-1", kind: "human", status: "active" });
    const human = { principalId: "human-1", principalKind: "human", credentialId: null, authenticationMethod: "provider_session" } as unknown as ProviderSessionActor;
    expect(service.describeIdentity(human)).toMatchObject({ principal: { id: "human-1", kind: "human" }, credential: null });
    // The historical owner row, as an owner or as a human-labelled actor: refused before the provider is asked.
    current.mockClear();
    for (const principalKind of ["owner", "human"]) {
      const owner = { principalId: "owner-1", principalKind, credentialId: null, authenticationMethod: "provider_session" } as unknown as ProviderSessionActor;
      expectCode(() => service.describeIdentity(owner), "invalid_credential");
    }
    expect(current).not.toHaveBeenCalled();
    principals.set("human-1", { id: "human-1", kind: "human", status: "revoked" });
    expectCode(() => service.describeIdentity(human), "invalid_credential");
  });

  it("restricts a current actor immediately by its stored role and rejects forged actors", () => {
    const { service, credentials, grants, roles } = fixture();
    seedGrant(grants, "agent-1", "project-a", ["knowledge:read", "knowledge:write"]);
    const issued = seedAgentToken(credentials, "test");
    const agent = service.authenticateBearer(issued.token);
    // Positive control: the grant alone allows both permissions.
    service.authorizeKnowledge(agent, "project-a", "knowledge:write");
    seedRole(roles, agent.principalId, "project-a", "reader", 1);
    expect(service.describeIdentity(agent).knowledgeGrants).toEqual([{ projectId: "project-a", permissions: ["knowledge:read"] }]);
    service.authorizeKnowledge(agent, "project-a", "knowledge:read");
    expectCode(() => service.authorizeKnowledge(agent, "project-a", "knowledge:write"), "knowledge_forbidden");
    expectCode(() => service.authorizeKnowledge({ ...agent, principalId: "owner-1", principalKind: "owner" }, "project-a", "knowledge:read"), "invalid_credential");
    // A revoked binding is a tombstone: it denies rather than falling back to the grant.
    seedRole(roles, agent.principalId, "project-a", "reader", 2, NOW);
    expect(service.describeIdentity(agent).knowledgeGrants).toEqual([]);
    expectCode(() => service.authorizeKnowledge(agent, "project-a", "knowledge:read"), "knowledge_forbidden");
    seedRole(roles, agent.principalId, "project-a", "reader", 3);
    service.authorizeKnowledge(agent, "project-a", "knowledge:read");
    credentials.set(issued.credential.id, { ...credentials.get(issued.credential.id)!, expiresAt: NOW });
    expectCode(() => service.authorizeKnowledge(agent, "project-a", "knowledge:read"), "invalid_credential");
  });

  it("authenticates an agent bearer and gives malformed or unknown values one error", () => {
    const { service, credentials } = fixture();
    const issued = seedAgentToken(credentials);
    expect(service.authenticateBearer(issued.token)).toEqual({
      principalId: "agent-1",
      principalKind: "agent",
      credentialId: AGENT_CREDENTIAL_ID,
      authenticationMethod: "agent_token",
    });
    expect(credentials.get(AGENT_CREDENTIAL_ID)?.lastUsedAt).toBe(NOW);
    expectCode(() => service.authenticateBearer(`${issued.token}0`), "invalid_credential");
    expectCode(() => service.authenticateBearer("not-a-token"), "invalid_credential");
    // A credential relabelled as an owner session stops authenticating.
    credentials.set(AGENT_CREDENTIAL_ID, { ...credentials.get(AGENT_CREDENTIAL_ID)!, kind: "owner_session" });
    expectCode(() => service.authenticateBearer(issued.token), "invalid_credential");
  });

  it("issues a 256-bit worker token once and persists only its verifier", () => {
    const { service, credentials } = fixture();
    const worker = service.createWorker(INSTALLATION);
    const issued = service.issueWorkerToken({ principalId: worker.id, label: "worker", expiresAt: "2027-01-01T00:00:00Z" }, INSTALLATION);
    expect(issued.token).toBe(`wts_${AGENT_CREDENTIAL_ID}_${"b".repeat(64)}`);
    expect(issued.credential).not.toHaveProperty("verifierHash");
    expect(issued.credential.expiresAt).toBe("2027-01-01T00:00:00.000Z");
    expect(credentials.get(AGENT_CREDENTIAL_ID)).toMatchObject({
      principalId: worker.id,
      kind: "worker_token",
      tokenPrefix: `wts_${AGENT_CREDENTIAL_ID}`,
      verifierHash: hash(issued.token),
    });
    expect(JSON.stringify(credentials.get(AGENT_CREDENTIAL_ID))).not.toContain("b".repeat(8));
    // Only to a worker: an agent or a historical owner receives no token from this issuer.
    for (const principalId of ["agent-1", "owner-1"]) {
      expectCode(() => service.issueWorkerToken({ principalId, label: "x" }, INSTALLATION), "principal_forbidden");
    }
  });

  it("rechecks credential and grant revocation for every knowledge operation", () => {
    const { service, credentials, grants } = fixture();
    const issued = seedAgentToken(credentials);
    grants.set("agent-1:project-a", {
      principalId: "agent-1", projectId: "project-a", permissions: ["knowledge:read"], revokedAt: null,
    });
    const agent = service.authenticateBearer(issued.token);
    expect(() => service.authorizeKnowledge(agent, "project-a", "knowledge:read")).not.toThrow();
    expectCode(() => service.authorizeKnowledge(agent, "project-b", "knowledge:read"), "knowledge_forbidden");
    expectCode(() => service.authorizeKnowledge(agent, "project-a", "knowledge:write"), "knowledge_forbidden");
    grants.set(`agent-1:project-a`, { ...grants.get(`agent-1:project-a`)!, revokedAt: NOW });
    expectCode(() => service.authorizeKnowledge(agent, "project-a", "knowledge:read"), "knowledge_forbidden");
    grants.set(`agent-1:project-a`, { ...grants.get(`agent-1:project-a`)!, revokedAt: null });
    credentials.set(AGENT_CREDENTIAL_ID, { ...credentials.get(AGENT_CREDENTIAL_ID)!, status: "revoked", revokedAt: NOW });
    expectCode(() => service.authorizeKnowledge(agent, "project-a", "knowledge:read"), "invalid_credential");
  });

  it("allows archived reads but denies writes unless the caller explicitly handles archived state", () => {
    const { service, credentials, projects, grants } = fixture();
    const agent = service.authenticateBearer(seedAgentToken(credentials).token);
    grants.set("agent-1:project-a", {
      principalId: "agent-1", projectId: "project-a", permissions: ["knowledge:read", "knowledge:write"], revokedAt: null,
    });
    projects.set("project-a", { ...projects.get("project-a")!, status: "archived" });

    expect(() => service.authorizeKnowledge(agent, "project-a", "knowledge:read")).not.toThrow();
    expectCode(() => service.authorizeKnowledge(agent, "project-a", "knowledge:write"), "knowledge_forbidden");
    expect(() => service.authorizeKnowledge(agent, "project-a", "knowledge:write", { allowArchived: true })).not.toThrow();
  });

  it("describes only the current credential and active grants of its principal", () => {
    const { service, credentials, grants } = fixture();
    const issued = seedAgentToken(credentials);
    grants.set("agent-1:project-a", {
      principalId: "agent-1", projectId: "project-a", permissions: ["knowledge:read"], revokedAt: null,
    });
    grants.set("agent-1:project-b", {
      principalId: "agent-1", projectId: "project-b", permissions: ["knowledge:write"], revokedAt: NOW,
    });
    grants.set("owner-1:project-a", {
      principalId: "owner-1", projectId: "project-a", permissions: ["knowledge:write"], revokedAt: null,
    });

    expect(service.describeIdentity(service.authenticateBearer(issued.token))).toEqual({
      principal: { id: "agent-1", kind: "agent", status: "active" },
      credential: expect.objectContaining({ id: AGENT_CREDENTIAL_ID, kind: "agent_token" }),
      knowledgeGrants: [{ projectId: "project-a", permissions: ["knowledge:read"] }],
    });
  });

  it("does not treat a human-looking agent label as owner approval", () => {
    const { service, credentials, grants } = fixture();
    const issued = seedAgentToken(credentials, "human:owner");
    grants.set("agent-1:project-a", {
      principalId: "agent-1", projectId: "project-a", permissions: ["knowledge:approve"], revokedAt: null,
    });
    const agent = service.authenticateBearer(issued.token);
    expectCode(() => service.authorizeKnowledge(agent, "project-a", "knowledge:approve"), "knowledge_forbidden");
  });

  it("lets only the installation create projects, writes no grant, and has no agent token administration", () => {
    const { service, credentials, grants, roles } = fixture();
    const project = service.createKnowledgeProject({ name: "Shared knowledge" }, INSTALLATION);
    seedGrant(grants, "agent-1", project.id, ["knowledge:read", "knowledge:write"]);
    const before = { grants: [...grants.entries()], roles: [...roles.entries()] };

    const issued = seedAgentToken(credentials);
    const agentActor = service.authenticateBearer(issued.token);
    service.authorizeKnowledge(agentActor, project.id, "knowledge:write");
    expectCode(() => service.createKnowledgeProject({ name: "agent" }, agentActor), "owner_authentication_required");
    for (const removed of [...REMOVED_ROLE_ADMINISTRATION, ...REMOVED_TOKEN_ADMINISTRATION]) expect(removed in service, removed).toBe(false);
    expect({ grants: [...grants.entries()], roles: [...roles.entries()] }).toEqual(before);
  });

  it("revokes only a known worker token of the named worker, refusing every other credential untouched before the store write", () => {
    const { service, store, credentials, principals } = fixture();
    const revoke = vi.spyOn(store, "revokeCredential");
    seedAgentToken(credentials);
    const agent = service.authenticateBearer(AGENT_TOKEN);
    for (const id of ["worker-1", "worker-2"]) principals.set(id, { id, kind: "worker", status: "active" });
    const workerToken = (id: string, principalId: string): CredentialAuthenticationRecord => ({
      ...credentials.get(AGENT_CREDENTIAL_ID)!, id, principalId, kind: "worker_token", label: "worker", tokenPrefix: `wts_${id}`, lastUsedAt: null,
    });
    credentials.set("worker-token-1", workerToken("worker-token-1", "worker-1"));
    credentials.set("worker-token-2", workerToken("worker-token-2", "worker-2"));
    // A worker-token row whose principal is an agent is not a known worker token.
    credentials.set("mislabelled", workerToken("mislabelled", "agent-1"));
    const before = new Map(credentials);

    // The agent token, the historical owner session, an unknown, a mislabelled row and another worker's token.
    for (const [credentialId, workerPrincipalId] of [
      [AGENT_CREDENTIAL_ID, undefined], [AGENT_CREDENTIAL_ID, "agent-1"], [OWNER_CREDENTIAL_ID, undefined], [OWNER_CREDENTIAL_ID, "owner-1"],
      ["missing", undefined], ["mislabelled", undefined], ["mislabelled", "agent-1"], ["worker-token-1", "worker-2"],
    ] as const) {
      expectCode(() => service.revokeWorkerToken(credentialId, INSTALLATION, workerPrincipalId), "invalid_request");
    }
    // Without installation authority nothing is looked up or revoked, even a real worker token.
    expectCode(() => service.revokeWorkerToken("worker-token-1", agent), "owner_authentication_required");
    expect(revoke).not.toHaveBeenCalled();
    expect(credentials).toEqual(before);
    expect(service.authenticateBearer(AGENT_TOKEN)).toMatchObject({ principalId: "agent-1", authenticationMethod: "agent_token" });

    // Positive controls: with and without the expected worker principal.
    service.revokeWorkerToken("worker-token-1", INSTALLATION, "worker-1");
    service.revokeWorkerToken("worker-token-2", INSTALLATION);
    expect(revoke.mock.calls).toEqual([["worker-token-1", NOW, "installation"], ["worker-token-2", NOW, "installation"]]);
    expect(credentials.get("worker-token-1")).toMatchObject({ status: "revoked", revokedAt: NOW });
    expect(credentials.get("worker-token-2")).toMatchObject({ status: "revoked", revokedAt: NOW });
    expect(credentials.get(OWNER_CREDENTIAL_ID)).toEqual(before.get(OWNER_CREDENTIAL_ID));
    expect(credentials.get(AGENT_CREDENTIAL_ID)).toMatchObject({ kind: "agent_token", status: "active", revokedAt: null });
    // A revoked worker token is no longer known as an active one.
    expectCode(() => service.revokeWorkerToken("worker-token-1", INSTALLATION, "worker-1"), "invalid_request");
  });

  it("gives the current installation authority installation-level access and nothing that needed an owner session", () => {
    let current = true;
    const { service, projects } = fixture({ isCurrentInstallationActor: () => current });
    const project = service.createKnowledgeProject({ name: "Installation project" }, INSTALLATION);
    expect(service.issueWorkerToken({ principalId: service.createWorker(INSTALLATION).id, label: "worker" }, INSTALLATION).token).toMatch(/^wts_/);
    expect(() => service.requireOwnerSession(INSTALLATION)).not.toThrow();
    expect(() => service.authorizeKnowledge(INSTALLATION, project.id, "knowledge:approve")).not.toThrow();
    expectCode(() => service.authorizeKnowledge(INSTALLATION, "missing", "knowledge:read"), "knowledge_forbidden");
    projects.set(project.id, { ...projects.get(project.id)!, status: "archived" });
    expectCode(() => service.authorizeKnowledge(INSTALLATION, project.id, "knowledge:write"), "knowledge_forbidden");
    expect(service.describeIdentity(INSTALLATION)).toEqual({
      principal: { id: "installation", kind: "installation", status: "active" },
      credential: null,
      knowledgeGrants: [],
      installationAuthority: true,
    });

    current = false;
    expectCode(() => service.requireOwnerSession(INSTALLATION), "invalid_credential");
    expectCode(() => service.authorizeKnowledge(INSTALLATION, project.id, "knowledge:read"), "invalid_credential");
  });

  it("has no runtime credential or delegation administration, and describes a scoped agent by reading runtime rows only", () => {
    const reads: string[] = [];
    const readOnly = new Proxy({} as RuntimeAccessStore, { get: (_target, name) => {
      if (!["hasRuntimeProject", "getRuntimeDelegation", "getRuntimeCredentialScope", "listRuntimeCredentialScopes"].includes(String(name))) {
        return () => { throw new Error(`runtime store write: ${String(name)}`); };
      }
      return () => { reads.push(String(name)); return String(name) === "listRuntimeCredentialScopes" ? [] : null; };
    } });
    const { service, credentials } = fixture(undefined, undefined, readOnly);
    const agent = service.authenticateBearer(seedAgentToken(credentials).token);
    for (const removed of ["issueRuntimeCredential", "rotateRuntimeCredential", "setRuntimeDelegation", "revokeRuntimeDelegation", "listRuntimeAccess"]) {
      expect(removed in service, removed).toBe(false);
    }
    expect(service.describeIdentity(agent).runtimeAccess).toEqual([]);
    expect(reads).toEqual(["listRuntimeCredentialScopes"]);
  });

  it("lets only the current installation change a runtime link", () => {
    let current = true;
    const { service, credentials } = fixture({ isCurrentInstallationActor: () => current });
    for (const authenticationMethod of ["installation_token", "none"] as const) {
      const installation: AuthenticatedPrincipal = { principalId: "installation", principalKind: "installation", credentialId: "installation", authenticationMethod };
      expect(() => service.authorizeKnowledgeRuntimeLink(installation)).not.toThrow();
    }
    const agent = service.authenticateBearer(seedAgentToken(credentials).token);
    expectCode(() => service.authorizeKnowledgeRuntimeLink(agent), "knowledge_forbidden");
    expectCode(() => service.authorizeKnowledgeRuntimeLink(FORGED_OWNER), "invalid_credential");

    current = false;
    expectCode(() => service.authorizeKnowledgeRuntimeLink({
      principalId: "installation", principalKind: "installation", credentialId: "installation", authenticationMethod: "installation_token",
    }), "invalid_credential");
  });

  it("refuses a worker a runtime link", () => {
    const { service } = fixture();
    const worker = service.createWorker(INSTALLATION);
    const actor = service.authenticateBearer(service.issueWorkerToken({ principalId: worker.id, label: "worker" }, INSTALLATION).token);
    expectCode(() => service.authorizeKnowledgeRuntimeLink(actor), "knowledge_forbidden");
  });

  it("rejects an installation actor when no installation authority is wired", () => {
    const { service } = fixture(null);
    expectCode(() => service.createKnowledgeProject({ name: "unwired" }, INSTALLATION), "invalid_credential");
    expectCode(() => service.revokeWorkerToken(AGENT_CREDENTIAL_ID, INSTALLATION), "invalid_credential");
  });
});

/**
 * An installation authority that reports a mode, as the authentication service
 * does: its controller boot mode or, offline, the persisted one. The mode is
 * the only input that selects the agent verifier.
 */
function modeAuthority(mode: InstallationAuthenticationMode): InstallationAuthority {
  return { isCurrentInstallationActor: () => true, mode: () => mode };
}
/** The token-mode synthetic verifier, computed here independently of the service: SHA-256 of the domain, one NUL, then the token. */
function syntheticHash(token: string): string {
  return createHash("sha256").update(`wtc-sandbox-agent-v1\u0000${token}`, "utf8").digest("hex");
}
function withVerifier(credentials: Map<string, CredentialAuthenticationRecord>, verifierHash: string, expiresAt: string | null = "2999-01-01T00:00:00.000Z") {
  seedAgentToken(credentials, "Codex", expiresAt);
  credentials.set(AGENT_CREDENTIAL_ID, { ...credentials.get(AGENT_CREDENTIAL_ID)!, verifierHash });
  return AGENT_TOKEN;
}

describe("agent token verifiers by installation mode (OPEN-19)", () => {
  it("refuses in token mode an unexpired agent token stored with the account verifier, before recording any use, with no plain fallback", () => {
    const { service, credentials, grants } = fixture(modeAuthority("token"));
    seedGrant(grants, "agent-1", "project-a", ["knowledge:read"]);
    // Exactly the verifier account.token_issue stores: SHA-256 of the whole token.
    const token = withVerifier(credentials, hash(AGENT_TOKEN));
    expectCode(() => service.authenticateBearer(token), "invalid_credential");
    expect(credentials.get(AGENT_CREDENTIAL_ID)).toMatchObject({ status: "active", revokedAt: null, lastUsedAt: null });
    // The synthetic verifier of a different token never makes this one match.
    credentials.set(AGENT_CREDENTIAL_ID, { ...credentials.get(AGENT_CREDENTIAL_ID)!, verifierHash: syntheticHash(`${token}0`) });
    expectCode(() => service.authenticateBearer(token), "invalid_credential");
    expect(credentials.get(AGENT_CREDENTIAL_ID)?.lastUsedAt).toBeNull();
  });

  it("accepts in token mode the synthetic agent verifier and a worker token with the plain one", () => {
    const { service, credentials, grants } = fixture(modeAuthority("token"));
    seedGrant(grants, "agent-1", "project-a", ["knowledge:read"]);
    const agent = service.authenticateBearer(withVerifier(credentials, syntheticHash(AGENT_TOKEN)));
    expect(agent).toEqual({ principalId: "agent-1", principalKind: "agent", credentialId: AGENT_CREDENTIAL_ID, authenticationMethod: "agent_token" });
    expect(credentials.get(AGENT_CREDENTIAL_ID)?.lastUsedAt).toBe(NOW);
    expect(() => service.authorizeKnowledge(agent, "project-a", "knowledge:read")).not.toThrow();
    // Workers keep the verifier every release wrote, in token mode too.
    const worker = service.createWorker(INSTALLATION);
    credentials.delete(AGENT_CREDENTIAL_ID);
    const issued = service.issueWorkerToken({ principalId: worker.id, label: "worker" }, INSTALLATION);
    expect(credentials.get(issued.credential.id)?.verifierHash).toBe(hash(issued.token));
    expect(service.authenticateBearer(issued.token)).toMatchObject({ principalId: worker.id, principalKind: "worker", authenticationMethod: "worker_token" });
  });

  it.each(["better-auth", "legacy", null] as const)("keeps the account verifier valid and refuses the synthetic one under %s", mode => {
    const account = fixture(mode ? modeAuthority(mode) : undefined);
    expect(account.service.authenticateBearer(withVerifier(account.credentials, hash(AGENT_TOKEN))))
      .toMatchObject({ principalId: "agent-1", credentialId: AGENT_CREDENTIAL_ID, authenticationMethod: "agent_token" });
    const synthetic = fixture(mode ? modeAuthority(mode) : undefined);
    expectCode(() => synthetic.service.authenticateBearer(withVerifier(synthetic.credentials, syntheticHash(AGENT_TOKEN))), "invalid_credential");
    expect(synthetic.credentials.get(AGENT_CREDENTIAL_ID)?.lastUsedAt).toBeNull();
  });

  it("reads the mode from the authority on every call and from nothing the caller sends", () => {
    let mode: InstallationAuthenticationMode = "better-auth";
    const { service, credentials } = fixture({ isCurrentInstallationActor: () => true, mode: () => mode });
    const token = withVerifier(credentials, hash(AGENT_TOKEN));
    expect(service.syntheticAgentTokenVerifier(token)).toBe(hash(token));
    const actor = service.authenticateBearer(token);
    expect(() => service.describeIdentity(actor)).not.toThrow();
    // The offline authority reports the persisted mode; once it reports token mode the same credential is refused.
    mode = "token";
    expect(service.syntheticAgentTokenVerifier(token)).toBe(syntheticHash(token));
    expectCode(() => service.authenticateBearer(token), "invalid_credential");
    expectCode(() => service.describeIdentity(actor), "invalid_credential");
    // A label naming the sandbox selects nothing.
    credentials.set(AGENT_CREDENTIAL_ID, { ...credentials.get(AGENT_CREDENTIAL_ID)!, label: "sandbox" });
    expectCode(() => service.authenticateBearer(token), "invalid_credential");
  });

  it("lets no context retained by credential ID survive a restart into token mode", () => {
    // Before the restart: better-auth, where the account token authenticates and a run is queued for it.
    const before = fixture(modeAuthority("better-auth"));
    seedGrant(before.grants, "agent-1", "project-a", ["knowledge:read"]);
    const token = withVerifier(before.credentials, hash(AGENT_TOKEN));
    const retained = before.service.authenticateBearer(token);
    expect(() => before.service.authorizeKnowledge(retained, "project-a", "knowledge:read")).not.toThrow();
    // After the restart: a new service over the same rows, booted in token mode. The retained actor and one
    // rebuilt from stored IDs (a queued test run, a pending vault request) confer nothing.
    const after = new IdentityService(before.store, () => NOW, undefined, undefined, modeAuthority("token"));
    const rebuilt = { principalId: "agent-1", principalKind: "agent", credentialId: AGENT_CREDENTIAL_ID, authenticationMethod: "agent_token" } as const;
    for (const actor of [retained, rebuilt]) {
      expectCode(() => after.describeIdentity(actor), "invalid_credential");
      expectCode(() => after.authorizeKnowledge(actor, "project-a", "knowledge:read"), "invalid_credential");
      expectCode(() => after.runtimeAccessFor(actor), "invalid_credential");
    }
    expectCode(() => after.authenticateBearer(token), "invalid_credential");
  });

  it("revalidates a synthetic agent only while this process verified its unchanged verifier", () => {
    const first = fixture(modeAuthority("token"));
    seedGrant(first.grants, "agent-1", "project-a", ["knowledge:read"]);
    const token = withVerifier(first.credentials, syntheticHash(AGENT_TOKEN));
    const actor = first.service.authenticateBearer(token);
    expect(() => first.service.authorizeKnowledge(actor, "project-a", "knowledge:read")).not.toThrow();
    // A restarted service has verified nothing yet: the retained actor is refused until the token is presented again.
    const restarted = new IdentityService(first.store, () => NOW, undefined, undefined, modeAuthority("token"));
    expectCode(() => restarted.authorizeKnowledge(actor, "project-a", "knowledge:read"), "invalid_credential");
    expect(restarted.authenticateBearer(token)).toEqual(actor);
    expect(() => restarted.authorizeKnowledge(actor, "project-a", "knowledge:read")).not.toThrow();
    // A changed stored verifier under the same credential ID ends the recorded authority at once.
    first.credentials.set(AGENT_CREDENTIAL_ID, { ...first.credentials.get(AGENT_CREDENTIAL_ID)!, verifierHash: hash(AGENT_TOKEN) });
    expectCode(() => restarted.authorizeKnowledge(actor, "project-a", "knowledge:read"), "invalid_credential");
  });

  it("forgets only the oldest synthetic verification past 4096 credentials, refusing it until its token is presented again", () => {
    const { service, credentials, grants } = fixture(modeAuthority("token"));
    seedGrant(grants, "agent-1", "project-a", ["knowledge:read"]);
    // The bound, restated here independently of the service. Credentials are generated deterministically in the fixture's map.
    const LIMIT = 4096;
    const tokens = Array.from({ length: LIMIT + 1 }, (_, n) => {
      const id = `00000000-0000-4000-8000-${(0x10000 + n).toString(16).padStart(12, "0")}`;
      const token = `wts_${id}_${"c".repeat(64)}`;
      credentials.set(id, {
        id, principalId: "agent-1", kind: "agent_token", label: "Codex", tokenPrefix: `wts_${id}`, verifierHash: syntheticHash(token),
        status: "active", expiresAt: null, createdAt: NOW, revokedAt: null, lastUsedAt: null,
      });
      return token;
    });
    const read = (actor: AuthenticatedPrincipal) => service.authorizeKnowledge(actor, "project-a", "knowledge:read");
    const [oldest, second] = tokens.slice(0, LIMIT).map(token => service.authenticateBearer(token));
    // At the bound every verified credential is still recorded.
    expect(() => read(oldest)).not.toThrow();
    const stored = { ...credentials.get(oldest.credentialId)! };
    const newest = service.authenticateBearer(tokens[LIMIT]);
    // One past the bound only the oldest is forgotten: refused on every current check while its stored row stays unchanged.
    expectCode(() => read(oldest), "invalid_credential");
    expectCode(() => service.describeIdentity(oldest), "invalid_credential");
    expect(credentials.get(oldest.credentialId)).toEqual(stored);
    expect(() => read(second)).not.toThrow();
    expect(() => read(newest)).not.toThrow();
    // Presenting the same token again admits it within the bound, which now forgets the next oldest instead.
    expect(service.authenticateBearer(tokens[0])).toEqual(oldest);
    expect(() => read(oldest)).not.toThrow();
    expectCode(() => read(second), "invalid_credential");
  });

  it("gives an account agent no installation right on a bare identity service without an authority", () => {
    // Only the identity service composed with no installation authority, where the historical verifier applies. This is not
    // the production inspection composition, whose read-only store no longer returns agent tokens.
    const { service, credentials } = fixture(null);
    const actor = service.authenticateBearer(withVerifier(credentials, hash(AGENT_TOKEN)));
    expectCode(() => service.requireOwnerSession(actor), "owner_authentication_required");
    expectCode(() => service.createWorker(actor), "owner_authentication_required");
    expectCode(() => service.authorizeKnowledgeRuntimeLink(actor), "knowledge_forbidden");
  });
});
