// test-tier: heavy (network listeners, durable SQLite stores)
import { configurationFixture } from "@/server/configuration-fixture";
import { unmanagedFixtureDatabase } from "./unmanaged-sqlite-fixture";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { RuntimeSnapshot, Worktree } from "@/shared/contracts";
import type { RuntimeAction } from "@/shared/contracts/runtime-access";
import { IDENTITY_REMOVED, removedCommandRefusal } from "../cli/help";
import { ControlService } from "./control-service";
import type { GitWorktreeReader } from "./git-worktrees";
import { createControllerServer } from "./http-server";
import { AuthenticationService } from "./modules/authentication";
import { IdentityService } from "./modules/identity";
import { legacyAgentTokens } from "./legacy-agent-token-fixture";
import { RuntimeAccessDenied, ScopedRuntimeError } from "./modules/runtime";
import { resolveAppPaths } from "./paths";
import type { ProcessManager } from "./process-manager";
import { syntheticRuntimeAuthority } from "./scoped-runtime-authority-fixture";
import { SqliteStateStore } from "./sqlite-store";

const all: RuntimeAction[] = ["projects:read", "claims:manage", "runtime:control"];
const configurationActions: RuntimeAction[] = [...all, "profiles:select", "config:write"];
const SENTINEL = "PRIVATE-ENV-LOG-ERROR-DETAIL";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  try { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); }
  finally { vi.useRealTimers(); }
});

// Own loopback listeners and temporary SQLite. No installed service, real Git,
// managed process, or configuration from the host participates in this fixture.
// Runtime delegations and scoped credentials are synthetic rows sponsored by an
// active human account and written through the store writers: since D3-1a no
// caller can administer them, and since D3-1c no identity route, command or
// service method issues, rotates or revokes an agent token, which the HTTP
// and CLI tests below prove. A revocation in this historical token mode goes
// through the test-only legacy writer as the current installation actor, as
// the removed `revoke-token` action did. The identity administration route and
// command were retired with their last action, create-knowledge-project
// (D3-3b): `project.create` replaces it on the operations surface.
async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "scoped-runtime-transports-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const paths = resolveAppPaths(join(directory, "data"), join(directory, "state"));
  const store = new SqliteStateStore(paths.databasePath);
  cleanups.push(() => store.close());
  const authentication = new AuthenticationService(store);
  const installationToken = authentication.generateToken("test").token;
  authentication.setMode("token", "test");
  const identity = new IdentityService(store, undefined, undefined, undefined, authentication, store);
  const installation = authentication.authenticateInstallation(installationToken)!;
  // Token mode: both writers store the verifier this identity service expects for an agent token.
  const authority = syntheticRuntimeAuthority(store, undefined, identity);
  const agentTokens = legacyAgentTokens(store, identity, installation);
  const projects = ["Alpha", "Beta"].map((name, index) => store.addProject({ name, repositoryPath: `/code/${name}`, port: 3620 + index,
    executable: "pnpm", args: ["run", "dev"],
  }));
  for (const project of projects) {
    const config = configurationFixture(store, project.id);
    config.profile("default", { PRIVATE_API_KEY: SENTINEL });
    config.profile("staging", { PRIVATE_STAGE_KEY: SENTINEL });
  }
  const agents = projects.map(() => authority.agent());
  const grant = (index: number, actions = all, expiresAt?: string, expectedRevision = 0) => authority.delegate({ principalId: agents[index].id, projectId: projects[index].id, actions, expiresAt, expectedRevision });
  for (const index of [0, 1]) grant(index);
  const issue = (index: number, actions = all, expiresAt?: string) => authority.issue({ principalId: agents[index].id, label: `client-${index}`, projects: [{ projectId: projects[index].id, actions }], expiresAt });
  const issued = [issue(0), issue(1)];
  const web = createControllerServer({ identity, authentication, webRoot: directory, host: "127.0.0.1", port: 0, accessToken: "pairing" });
  await new Promise<void>((resolve, reject) => { web.server.once("error", reject); web.server.listen(0, "127.0.0.1", resolve); });
  cleanups.push(() => web.close());
  const base = `http://127.0.0.1:${(web.server.address() as AddressInfo).port}`;
  /** The retired identity administration route (D3-3b): a terminal 404 for every caller, before authentication. */
  const admin = (body: unknown, token: string | null = installationToken) => fetch(`${base}/api/identity/admin`, {
    method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body),
  });
  const expectSecretFree = (output: string) => {
    for (const secret of [SENTINEL, "PRIVATE_API_KEY", "PRIVATE_STAGE_KEY", "agent:mcp:", ...issued.map(entry => entry.token)]) expect(output).not.toContain(secret);
  };
  // No surface answers a scoped token's project view any more: the scoped status view left with the scoped runtime
  // service (D3-4/D3-5) and the /mcp listener's sessions with that address. `status` asks the current authority
  // itself: current delegation, credential ceiling, expiry and sponsor decide it. It answers the project and its
  // current actions, or the fixed scoped refusal, the same for a foreign and a missing project. An inactive
  // credential throws in authentication, as `authenticated` does.
  const authenticated = (token: string) => identity.authenticateBearer(token);
  const status = async (token: string, projectId: string) => {
    const actor = authenticated(token);
    try {
      identity.authorizeRuntime(actor, projectId, "projects:read");
      const actions = identity.runtimeAccessFor(actor).find(entry => entry.projectId === projectId)?.actions ?? [];
      const output = JSON.stringify({ id: projectId, actions });
      expectSecretFree(output);
      return { error: false, output, value: JSON.parse(output) };
    } catch (error) {
      if (!(error instanceof RuntimeAccessDenied || error instanceof ScopedRuntimeError || (error instanceof Error && (error as { code?: unknown }).code === "runtime_forbidden"))) throw error;
      return { error: true, output: "project_access_denied: The project is not accessible.", value: undefined };
    }
  };
  return { paths, store, identity, authority, agentTokens, installationToken, projects, agents, issued, issue, grant, admin, status, authenticated, base };
}

describe("scoped runtime HTTP and CLI boundaries", () => {
  // The run lifecycle those routes carried is `test_run.*` on the operations surfaces: transports/test-runs-transports.test.ts.
  it("retires every test route even for a tests:run credential (D3-7)", async () => {
    const f = await fixture();
    for (const index of [0, 1]) f.grant(index, ["tests:run"], undefined, 1);
    const first = f.issue(0, ["tests:run"]);
    const projectId = f.projects[0].id, runId = randomUUID();
    // A terminal 404 before authentication: the same for the scoped agent, the installation and no credential.
    for (const token of [first.token, f.installationToken, null]) {
      const headers = { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json", Origin: f.base };
      for (const [method, path] of [["GET", `/api/projects/${projectId}`], ["GET", `/api/test-runs/${runId}`], ["GET", `/api/projects/${projectId}/test-runs`],
        ["GET", `/api/projects/${projectId}/test-metrics`], ["POST", `/api/projects/${projectId}/tests`], ["POST", `/api/test-runs/${runId}/cancel`],
        ["POST", "/api/runtime/tests"], ["POST", "/api/settings/test-queue"]] as const) {
        const response = await fetch(`${f.base}${path}`, { method, headers, ...(method === "POST" ? { body: "{}" } : {}) });
        expect(response.status, path).toBe(404);
        expect(await response.json(), path).toEqual({ code: "not_found" });
      }
    }
    // The removed HTTP revoke-token (D3-1c, row 11.10) left with the whole route (D3-3b) and revokes nothing.
    expect((await f.admin({ action: "revoke-token", credentialId: first.credential.id })).status).toBe(404);
    expect(f.authenticated(first.token)).toMatchObject({ credentialId: first.credential.id });
    f.agentTokens.revoke(first.credential.id);
    expect(() => f.authenticated(first.token)).toThrow();
  });

  it("bounds two credentials to their own projects and answers no retired read", async () => {
    const f = await fixture();
    const describeIdentity = vi.spyOn(f.identity, "describeIdentity");
    for (const index of [0, 1]) {
      const { token } = f.issued[index], project = f.projects[index], foreign = f.projects[1 - index];
      const own = await f.status(token, project.id);
      expect(own.value).toEqual({ id: project.id, actions: all });
      for (const forbidden of [foreign.id, foreign.name, SENTINEL, "PRIVATE_API_KEY", "pnpm", "environment", "logs", "capacity", "tls", token]) expect(own.output).not.toContain(forbidden);
      // Foreign and missing projects are indistinguishable.
      const denied = await f.status(token, foreign.id), missing = await f.status(token, randomUUID());
      expect(denied).toEqual(missing);
      expect(denied.output).toMatch(/^project_access_denied:/);
      for (const path of [`/api/projects/${project.id}/worktrees`, `/api/projects/${project.id}/start`]) {
        const response = await fetch(`${f.base}${path}`, { headers: { Authorization: `Bearer ${token}` } });
        expect(response.status).toBe(401);
        expect(await response.text()).not.toContain(project.id);
      }
      // The collection path left with project creation (D3-3b): a terminal 404 that names no project.
      const retired = await fetch(`${f.base}/api/projects`, { headers: { Authorization: `Bearer ${token}` } });
      expect(retired.status).toBe(404);
      expect(await retired.json()).toEqual({ code: "not_found" });
      // After every refusal the stored scope still authorizes exactly as before.
      expect((await f.status(token, project.id)).value.actions).toEqual(all);
    }
    expect(describeIdentity).not.toHaveBeenCalled();
  });

  it("lets current authority decide the scoped view while a credential outlives a revoked delegation", async () => {
    const f = await fixture();
    const { token } = f.issued[0], projectId = f.projects[0].id, foreignId = f.projects[1].id;
    expect((await f.status(token, projectId)).value).toEqual({ id: projectId, actions: all });
    f.authority.revokeDelegation({ principalId: f.agents[0].id, projectId, expectedRevision: 1 });
    // Refused at once, while the credential itself still authenticates.
    expect((await f.status(token, projectId)).output).toMatch(/^project_access_denied:/);
    expect(f.authenticated(token)).toMatchObject({ credentialId: f.issued[0].credential.id });
    // The other credential keeps its own project.
    expect((await f.status(f.issued[1].token, foreignId)).value).toMatchObject({ id: foreignId, actions: all });
  });

  it("answers the retired identity administration route with a terminal 404 for every action and caller, before authentication, recording no credential usage (D3-3b)", async () => {
    const f = await fixture();
    const target = { principalId: f.agents[0].id, projectId: f.projects[0].id };
    // A worker principal and its token, as an old release stored them: nothing issues or accepts one any more (D3-12).
    const worker = { id: randomUUID() }, workerCredentialId = randomUUID(), workerToken = `wts_${workerCredentialId}_${"a".repeat(64)}`;
    f.store.savePrincipal({ id: worker.id, kind: "worker", status: "active" }, "fixture");
    f.store.saveCredential({ id: workerCredentialId, principalId: worker.id, kind: "worker_token", label: "worker", tokenPrefix: `wts_${workerCredentialId}`,
      verifierHash: createHash("sha256").update(workerToken).digest("hex"), status: "active", expiresAt: null, createdAt: new Date().toISOString(), revokedAt: null, lastUsedAt: null }, "fixture");
    const delegation = f.store.getRuntimeDelegation(target.principalId, target.projectId);
    const credentials = f.store.listPrincipalCredentials(target.principalId);
    const workerCredentials = f.store.listPrincipalCredentials(worker.id);
    const scopes = f.store.listRuntimeCredentialScopes(f.issued[0].credential.id);
    const knowledgeProjects = () => f.store.listKnowledgeProjects(null, 100, 0).items.map(project => project.name).sort();
    const projects = knowledgeProjects();
    // Observe the bearer check and the only usage writer without replacing them.
    const authenticateBearer = vi.spyOn(f.identity, "authenticateBearer");
    const usage = vi.spyOn(f.store, "recordCredentialUsed");
    // The delegation actions (D3-1b, rows 11.18 to 11.20), the scoped credential issue and rotation
    // (D3-1c, rows 11.21 and 11.22), the agent token issue and revocation (D3-1c, rows 11.8 and
    // 11.10) and the last action of the route, create-knowledge-project (D3-3b).
    const bodies = [
      { action: "set-runtime-delegation", ...target, actions: configurationActions, expectedRevision: 1 },
      { action: "set-runtime-delegation", ...target, actions: all, expectedRevision: 1, expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
      { action: "set-runtime-delegation", ...target, actions: all, expectedRevision: 1, expiresAt: null },
      { action: "revoke-runtime-delegation", ...target, expectedRevision: 1 },
      { action: "list-runtime-access", principalId: target.principalId },
      { action: "issue-runtime-credential", principalId: target.principalId, label: "http", projects: [{ projectId: target.projectId, actions: all }] },
      { action: "issue-runtime-credential", principalId: target.principalId, label: "http", projects: [{ projectId: target.projectId, actions: configurationActions }], sponsorId: f.authority.sponsor.id },
      { action: "rotate-runtime-credential", credentialId: f.issued[0].credential.id },
      { action: "rotate-runtime-credential", credentialId: f.issued[0].credential.id, projects: [{ projectId: target.projectId, actions: configurationActions }] },
      { action: "issue-agent-token", principalId: target.principalId, label: "http" },
      { action: "revoke-token", credentialId: f.issued[0].credential.id },
      { action: "revoke-token", credentialId: f.issued[1].credential.id },
      // The last retained action, retired with the route (D3-3b): project.create replaces it.
      { action: "create-knowledge-project", name: "Retained" },
    ];
    for (const body of bodies) {
      // Installation authority, the scoped agent itself, a worker and no credential at all: one answer.
      for (const token of [f.installationToken, f.issued[0].token, workerToken, null]) {
        const response = await f.admin(body, token);
        expect(response.status, `${body.action} ${token === null ? "anonymous" : "authenticated"}`).toBe(404);
        const text = await response.text();
        expect(JSON.parse(text), body.action).toEqual({ code: "not_found" });
        expect(text).not.toContain("wts_");
      }
    }
    // The route answers before authentication: unlike the removed handler's refusals (the documented D3-1
    // exception of docs/auth-phase-p-delivery-plan.md), no bearer check runs and no lastUsedAt moves.
    // Counts only: a failure message must not print the bearer arguments.
    expect(authenticateBearer.mock.calls.length).toBe(0);
    expect(usage.mock.calls.length).toBe(0);
    authenticateBearer.mockRestore();
    usage.mockRestore();
    expect(knowledgeProjects()).toEqual(projects);
    expect(f.store.getRuntimeDelegation(target.principalId, target.projectId)).toEqual(delegation);
    expect(f.store.listPrincipalCredentials(target.principalId)).toEqual(credentials);
    expect(f.store.listPrincipalCredentials(worker.id)).toEqual(workerCredentials);
    expect(f.store.getCredentialForAuthentication(f.issued[1].credential.id)).toMatchObject({ status: "active", revokedAt: null });
    expect(f.store.listRuntimeCredentialScopes(f.issued[0].credential.id)).toEqual(scopes);
    // The stored scope still authorizes: the refusals changed nothing.
    expect((await f.status(f.issued[0].token, target.projectId)).value).toMatchObject({ id: target.projectId, actions: all });
  });

  it("refuses every removed identity command, the last action included, before any request or store, and keeps no CLI module for it (D3-3b)", async () => {
    const f = await fixture();
    const target = { principalId: f.agents[0].id, projectId: f.projects[0].id };
    const delegation = f.store.getRuntimeDelegation(target.principalId, target.projectId);
    const scopes = f.store.listRuntimeCredentialScopes(f.issued[0].credential.id);
    const credentials = f.store.listPrincipalCredentials(target.principalId);
    const knowledgeProjects = () => f.store.listKnowledgeProjects(null, 100, 0).items.map(project => project.name).sort();
    const projects = knowledgeProjects();
    const fetches = vi.spyOn(globalThis, "fetch");
    try {
      // The delegation commands (D3-1b), the scoped credential issue and rotation (D3-1c, rows 11.21 and
      // 11.22), the agent token issue and revocation (D3-1c, rows 11.8 and 11.10) and the last command,
      // create-knowledge-project (D3-3b, replaced by projects create). The CLI entry refuses the whole
      // `identity` command with this answer before any path, handoff check, lock, store or request.
      const removed = [
        ["list-runtime-access", "--principal-id", target.principalId],
        ["set-runtime-delegation", "--principal-id", target.principalId, "--project-id", target.projectId, "--actions", "projects:read", "--expected-revision", "1", "--expires-at", "none"],
        ["revoke-runtime-delegation", "--principal-id", target.principalId, "--project-id", target.projectId, "--expected-revision", "1"],
        ["issue-runtime-credential", "--principal-id", target.principalId, "--label", "online", "--projects-json", JSON.stringify([{ projectId: target.projectId, actions: configurationActions }])],
        ["rotate-runtime-credential", "--credential-id", f.issued[0].credential.id],
        ["issue-agent-token", "--principal-id", target.principalId, "--label", "online"],
        ["revoke-token", "--credential-id", f.issued[0].credential.id],
        ["create-knowledge-project", "--name", "Online"],
        [],
      ];
      for (const command of removed) expect(removedCommandRefusal(["identity", ...command]), command[0] ?? "identity").toBe(IDENTITY_REMOVED);
      expect(IDENTITY_REMOVED).toContain("projects create");
      expect(existsSync(join(process.cwd(), "src/cli/identity-management.ts"))).toBe(false);
      expect(fetches).not.toHaveBeenCalled();
    } finally { fetches.mockRestore(); }
    expect(knowledgeProjects()).toEqual(projects);
    expect(f.store.getRuntimeDelegation(target.principalId, target.projectId)).toEqual(delegation);
    expect(f.store.listRuntimeCredentialScopes(f.issued[0].credential.id)).toEqual(scopes);
    expect(f.store.listPrincipalCredentials(target.principalId)).toEqual(credentials);
    const db = unmanagedFixtureDatabase(f.paths.databasePath, { readonly: true });
    try {
      const persisted = JSON.stringify(db.prepare("SELECT * FROM principal_credentials").all()) + JSON.stringify(db.prepare("SELECT * FROM controller_audit_events").all());
      expect(persisted).not.toContain(f.issued[0].token);
      expect(persisted).not.toContain(f.installationToken);
    } finally { db.close(); }
  });

  it("refuses a rotated credential at once and gives its replacement the current scope only", async () => {
    const f = await fixture(), projectId = f.projects[0].id;
    const rotated = f.authority.rotate({ credentialId: f.issued[0].credential.id, projects: [{ projectId, actions: ["projects:read", "claims:manage"] }] });
    expect(() => f.authenticated(f.issued[0].token)).toThrow();
    expect((await f.status(rotated.token, projectId)).value).toEqual({ id: projectId, actions: ["projects:read", "claims:manage"] });
    // The removed HTTP revoke-token (D3-1c, row 11.10) left with the whole route (D3-3b): the replacement keeps working.
    expect((await f.admin({ action: "revoke-token", credentialId: rotated.credential.id })).status).toBe(404);
    expect((await f.status(rotated.token, projectId)).error).toBe(false);
    f.agentTokens.revoke(rotated.credential.id);
    expect(() => f.authenticated(rotated.token)).toThrow();
  });

  it("applies credential/delegation expiry and sponsor disablement while sponsorship needs no sponsor session", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = await fixture(), advance = (ms: number) => { vi.setSystemTime(Date.now() + ms); };
    const expiring = f.issue(0, all, new Date(Date.now() + 60_000).toISOString()).token;
    f.grant(0, all, new Date(Date.now() + 60_000).toISOString(), 1);
    advance(61_000);
    expect(() => f.authenticated(expiring)).toThrow();
    expect((await f.status(f.issued[0].token, f.projects[0].id)).output).toMatch(/^project_access_denied:/);
    // The second delegation has no expiry and the agent credential is durable.
    advance(240_000);
    expect((await f.status(f.issued[1].token, f.projects[1].id)).value).toEqual({ id: f.projects[1].id, actions: all });
    // The sponsor is an account, not a session: it holds no credential at all.
    expect(f.store.listPrincipalCredentials(f.authority.sponsor.id)).toEqual([]);
    f.authority.disableSponsor();
    expect((await f.status(f.issued[1].token, f.projects[1].id)).output).toMatch(/^project_access_denied:/);
  });
});
