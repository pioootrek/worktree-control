import type { KnowledgeRoleBinding } from "@/shared/contracts/authorization";
import { createHash } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import type {
  CredentialAuthenticationRecord,
  AuthenticatedPrincipal,
  IdentityStore,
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
    saveKnowledgeProjectGrant: (grant) => { grants.set(`${grant.principalId}:${grant.projectId}`, grant); },
    getKnowledgeRoleBinding: (principalId, projectId) => roles.get(`${principalId}:${projectId}`) ?? null,
    listKnowledgeRoleBindings: principalId => [...roles.values()].filter(binding => binding.principalId === principalId),
    saveKnowledgeRoleBinding: (binding, expectedRevision) => {
      const key = `${binding.principalId}:${binding.projectId}`;
      if ((roles.get(key)?.revision ?? 0) !== expectedRevision) return false;
      roles.set(key, binding);
      return true;
    },
    getKnowledgeProjectRuntimeLink: (projectId) => links.get(projectId) ?? null,
  };
  const service = new IdentityService(store, () => NOW, () => AGENT_CREDENTIAL_ID, () => "b".repeat(64),
    installationAuthority ?? undefined, runtimeAccess, providerSessions);
  return { service, principals, credentials, projects, grants, roles };
}

const INSTALLATION: AuthenticatedPrincipal = {
  principalId: "installation", principalKind: "installation", credentialId: "token-1", authenticationMethod: "installation_token",
};
/** The actor a caller could forge from the historical owner rows; it must never pass a current check. */
const FORGED_OWNER = {
  principalId: "owner-1", principalKind: "owner", credentialId: OWNER_CREDENTIAL_ID, authenticationMethod: "owner_session",
} as const satisfies AuthenticatedPrincipal;

function expectCode(operation: () => unknown, code: IdentityError["code"]): void {
  expect(operation).toThrowError(expect.objectContaining<Partial<IdentityError>>({ code }));
}

describe("IdentityService", () => {
  it("has no owner bootstrap, recovery, renewal or old agent administration left", () => {
    const { service } = fixture();
    for (const removed of [
      "bootstrapOwnerSession", "recoverOwnerSession", "renewOwnerSession", "createFirstOwnerPrincipal", "ownerPrincipalStatus",
      "createAgent", "listAgents", "revokeAgent", "listAgentCredentials",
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
    expectCode(() => service.issueAgentToken({ principalId: "agent-1", label: "forged" }, FORGED_OWNER), "invalid_credential");
    expectCode(() => service.createKnowledgeProject({ name: "forged" }, FORGED_OWNER), "invalid_credential");
    expectCode(() => service.createWorker(FORGED_OWNER), "invalid_credential");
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

  it("restricts a current actor immediately, rejects forged actors and stale or injected role changes", () => {
    const { service, credentials } = fixture();
    service.setKnowledgeGrant({ principalId: "agent-1", projectId: "project-a", permissions: ["knowledge:read", "knowledge:write"] }, INSTALLATION);
    const issued = service.issueAgentToken({ principalId: "agent-1", label: "test" }, INSTALLATION);
    const agent = service.authenticateBearer(issued.token);
    const input = { principalId: agent.principalId, projectId: "project-a", role: "reader", expectedRevision: 0 };
    expectCode(() => service.setKnowledgeRole(input, agent), "owner_authentication_required");
    expectCode(() => service.setKnowledgeRole({ ...input, role: "manager" }, INSTALLATION), "invalid_request");
    for (const field of ["permissions", "actor", "revokedAt", "revision"]) {
      expectCode(() => service.setKnowledgeRole({ ...input, [field]: "injected" }, INSTALLATION), "invalid_request");
    }
    service.setKnowledgeRole(input, INSTALLATION);
    expectCode(() => service.setKnowledgeRole(input, INSTALLATION), "role_revision_conflict");
    expect(service.describeIdentity(agent).knowledgeGrants).toEqual([{ projectId: "project-a", permissions: ["knowledge:read"] }]);
    service.authorizeKnowledge(agent, "project-a", "knowledge:read");
    expectCode(() => service.authorizeKnowledge(agent, "project-a", "knowledge:write"), "knowledge_forbidden");
    expectCode(() => service.authorizeKnowledge({ ...agent, principalId: "owner-1", principalKind: "owner" }, "project-a", "knowledge:read"), "invalid_credential");
    service.revokeKnowledgeRole({ principalId: agent.principalId, projectId: "project-a", expectedRevision: 1 }, INSTALLATION);
    expect(service.describeIdentity(agent).knowledgeGrants).toEqual([]);
    expectCode(() => service.authorizeKnowledge(agent, "project-a", "knowledge:read"), "knowledge_forbidden");
    service.setKnowledgeRole({ ...input, expectedRevision: 2 }, INSTALLATION);
    credentials.set(issued.credential.id, { ...credentials.get(issued.credential.id)!, expiresAt: NOW });
    expectCode(() => service.authorizeKnowledge(agent, "project-a", "knowledge:read"), "invalid_credential");
  });

  it("authenticates an agent bearer and gives malformed or unknown values one error", () => {
    const { service, credentials } = fixture();
    const issued = service.issueAgentToken({ principalId: "agent-1", label: "Codex" }, INSTALLATION);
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

  it("issues a 256-bit agent token once and persists only its verifier", () => {
    const { service, credentials } = fixture();
    const issued = service.issueAgentToken({ principalId: "agent-1", label: "Codex" }, INSTALLATION);
    expect(issued.token).toBe(`wts_${AGENT_CREDENTIAL_ID}_${"b".repeat(64)}`);
    expect(issued.credential).not.toHaveProperty("verifierHash");
    expect(credentials.get(AGENT_CREDENTIAL_ID)).toMatchObject({
      principalId: "agent-1",
      kind: "agent_token",
      tokenPrefix: `wts_${AGENT_CREDENTIAL_ID}`,
      verifierHash: hash(issued.token),
    });
    expect(JSON.stringify(credentials.get(AGENT_CREDENTIAL_ID))).not.toContain("b".repeat(8));
  });

  it("accepts and normalizes an RFC3339 expiry without fractional seconds", () => {
    const { service } = fixture();
    const issued = service.issueAgentToken({
      principalId: "agent-1", label: "Codex", expiresAt: "2027-01-01T00:00:00Z",
    }, INSTALLATION);
    expect(issued.credential.expiresAt).toBe("2027-01-01T00:00:00.000Z");
  });

  it("rechecks credential and grant revocation for every knowledge operation", () => {
    const { service, credentials, grants } = fixture();
    const issued = service.issueAgentToken({ principalId: "agent-1", label: "Codex" }, INSTALLATION);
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
    const { service, projects, grants } = fixture();
    const agent = service.authenticateBearer(service.issueAgentToken({ principalId: "agent-1", label: "Codex" }, INSTALLATION).token);
    grants.set("agent-1:project-a", {
      principalId: "agent-1", projectId: "project-a", permissions: ["knowledge:read", "knowledge:write"], revokedAt: null,
    });
    projects.set("project-a", { ...projects.get("project-a")!, status: "archived" });

    expect(() => service.authorizeKnowledge(agent, "project-a", "knowledge:read")).not.toThrow();
    expectCode(() => service.authorizeKnowledge(agent, "project-a", "knowledge:write"), "knowledge_forbidden");
    expect(() => service.authorizeKnowledge(agent, "project-a", "knowledge:write", { allowArchived: true })).not.toThrow();
  });

  it("describes only the current credential and active grants of its principal", () => {
    const { service, grants } = fixture();
    const issued = service.issueAgentToken({ principalId: "agent-1", label: "Codex" }, INSTALLATION);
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
    const { service, grants } = fixture();
    const issued = service.issueAgentToken({ principalId: "agent-1", label: "human:owner" }, INSTALLATION);
    grants.set("agent-1:project-a", {
      principalId: "agent-1", projectId: "project-a", permissions: ["knowledge:approve"], revokedAt: null,
    });
    const agent = service.authenticateBearer(issued.token);
    expectCode(() => service.authorizeKnowledge(agent, "project-a", "knowledge:approve"), "knowledge_forbidden");
  });

  it("lets only the installation manage credentials and grants, and grants nothing to a former owner", () => {
    const { service, grants, principals } = fixture();
    const project = service.createKnowledgeProject({ name: "Shared knowledge" }, INSTALLATION);
    const grant = service.setKnowledgeGrant({
      principalId: "agent-1",
      projectId: project.id,
      permissions: ["knowledge:write", "knowledge:read", "knowledge:read"],
    }, INSTALLATION);
    expect(grant.permissions).toEqual(["knowledge:read", "knowledge:write"]);
    expect(service.listKnowledgeGrants("agent-1", INSTALLATION)).toEqual([grant]);

    const issued = service.issueAgentToken({ principalId: "agent-1", label: "Codex" }, INSTALLATION);
    const agentActor = service.authenticateBearer(issued.token);
    expectCode(() => service.issueAgentToken({ principalId: "agent-1", label: "self" }, agentActor), "owner_authentication_required");
    expectCode(() => service.createKnowledgeProject({ name: "agent" }, agentActor), "owner_authentication_required");
    expectCode(() => service.setKnowledgeGrant({
      principalId: "agent-1", projectId: project.id, permissions: ["knowledge:approve"],
    }, INSTALLATION), "invalid_request");
    expectCode(() => service.setKnowledgeGrant({
      principalId: "agent-1", projectId: project.id, permissions: ["runtime:start" as never],
    }, INSTALLATION), "invalid_request");
    // A historical owner row, before or after conversion, receives no grant, approval or token.
    for (const kind of ["owner", "human"] as const) {
      principals.set("owner-1", { id: "owner-1", kind, status: "active" });
      expectCode(() => service.setKnowledgeGrant({
        principalId: "owner-1", projectId: project.id, permissions: ["knowledge:read"],
      }, INSTALLATION), "invalid_request");
      expectCode(() => service.issueAgentToken({ principalId: "owner-1", label: "owner" }, INSTALLATION), "principal_forbidden");
    }
    expect(grants.has(`owner-1:${project.id}`)).toBe(false);
    service.revokeCredential(issued.credential.id, INSTALLATION);
    expectCode(() => service.authenticateBearer(issued.token), "invalid_credential");
    expect(service.revokeKnowledgeGrant("agent-1", project.id, INSTALLATION).revokedAt).toBe(NOW);
    expect(grants.get(`agent-1:${project.id}`)?.revokedAt).toBe(NOW);
  });

  it("gives the current installation authority installation-level access and nothing that needed an owner session", () => {
    let current = true;
    const { service, projects } = fixture({ isCurrentInstallationActor: () => current });
    const project = service.createKnowledgeProject({ name: "Installation project" }, INSTALLATION);
    expect(service.issueAgentToken({ principalId: "agent-1", label: "worker" }, INSTALLATION).token).toMatch(/^wts_/);
    expect(() => service.requireOwnerSession(INSTALLATION)).not.toThrow();
    expect(() => service.authorizeKnowledge(INSTALLATION, project.id, "knowledge:approve")).not.toThrow();
    expectCode(() => service.authorizeKnowledge(INSTALLATION, "missing", "knowledge:read"), "knowledge_forbidden");
    projects.set(project.id, { ...projects.get(project.id)!, status: "archived" });
    expectCode(() => service.authorizeKnowledge(INSTALLATION, project.id, "knowledge:write"), "knowledge_forbidden");
    expectCode(() => service.setKnowledgeGrant({
      principalId: "installation", projectId: project.id, permissions: ["knowledge:read"],
    }, INSTALLATION), "invalid_request");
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

  it("refuses runtime delegation administration to every actor without reading or writing delegations", () => {
    const untouched = new Proxy({} as RuntimeAccessStore, { get: (_target, name) => () => { throw new Error(`runtime store touched: ${String(name)}`); } });
    const { service } = fixture(undefined, undefined, untouched);
    const agent = service.authenticateBearer(service.issueAgentToken({ principalId: "agent-1", label: "agent" }, INSTALLATION).token);
    const delegation = { principalId: "agent-1", projectId: "runtime-1", actions: ["runtime:read"], expectedRevision: 0 };
    for (const actor of [INSTALLATION, agent]) {
      expectCode(() => service.setRuntimeDelegation(delegation, actor), "owner_authentication_required");
      expectCode(() => service.revokeRuntimeDelegation({ ...delegation, actions: undefined }, actor), "owner_authentication_required");
      expectCode(() => service.listRuntimeAccess({ principalId: "agent-1" }, actor), "owner_authentication_required");
      expectCode(() => service.issueRuntimeCredential({ principalId: "agent-1", label: "x", projects: [] }, actor), "owner_authentication_required");
      expectCode(() => service.rotateRuntimeCredential({ credentialId: AGENT_CREDENTIAL_ID }, actor), "owner_authentication_required");
    }
    expectCode(() => service.setRuntimeDelegation(delegation, FORGED_OWNER), "invalid_credential");
  });

  it("lets only the current installation change a runtime link", () => {
    let current = true;
    const { service } = fixture({ isCurrentInstallationActor: () => current });
    for (const authenticationMethod of ["installation_token", "none"] as const) {
      const installation: AuthenticatedPrincipal = { principalId: "installation", principalKind: "installation", credentialId: "installation", authenticationMethod };
      expect(() => service.authorizeKnowledgeRuntimeLink(installation)).not.toThrow();
    }
    const agent = service.authenticateBearer(service.issueAgentToken({ principalId: "agent-1", label: "agent" }, INSTALLATION).token);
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
    expectCode(() => service.issueAgentToken({ principalId: "agent-1", label: "agent" }, INSTALLATION), "invalid_credential");
  });
});
