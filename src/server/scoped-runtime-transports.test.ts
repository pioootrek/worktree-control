// test-tier: heavy (network listeners, durable SQLite stores)
import { unmanagedFixtureDatabase } from "./unmanaged-sqlite-fixture";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { RuntimeAction } from "@/shared/contracts/runtime-access";
import { IDENTITY_REMOVED, removedCommandRefusal } from "../cli/help";
import { createControllerServer } from "./http-server";
import { AuthenticationService } from "./modules/authentication";
import { resolveAppPaths } from "./paths";
import { syntheticRuntimeAuthority } from "./scoped-runtime-authority-fixture";
import { SqliteStateStore } from "./sqlite-store";
import { addRegistration, runtimeAccess, storedCredentials, storedKnowledgeProjects, watchCredentialUse } from "../../tests/support/stored-state";
import { UNKNOWN_API_PATH } from "@/shared/contracts/unknown-api-path";

const all: RuntimeAction[] = ["projects:read", "claims:manage", "runtime:control"];
const configurationActions: RuntimeAction[] = [...all, "profiles:select", "config:write"];
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

// Own loopback listeners and temporary SQLite. No installed service, real Git,
// managed process, or configuration from the host participates in this fixture.
// Runtime delegations and scoped credentials are synthetic rows sponsored by an
// active human account and written through the store writers: since D3-1a no
// caller can administer them, and since D3-1c no identity route, command or
// service method issues, rotates or revokes an agent token, which the HTTP
// and CLI tests below prove. The identity administration route and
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
  const authority = syntheticRuntimeAuthority(store);
  const projects = ["Alpha", "Beta"].map((name, index) => addRegistration(store, { name, repositoryPath: `/code/${name}`, port: 3620 + index,
    executable: "pnpm", args: ["run", "dev"],
  }));
  const agents = projects.map(() => authority.agent());
  const grant = (index: number, actions = all, expiresAt?: string, expectedRevision = 0) => authority.delegate({ principalId: agents[index].id, projectId: projects[index].id, actions, expiresAt, expectedRevision });
  for (const index of [0, 1]) grant(index);
  const issue = (index: number, actions = all, expiresAt?: string) => authority.issue({ principalId: agents[index].id, label: `client-${index}`, projects: [{ projectId: projects[index].id, actions }], expiresAt });
  const issued = [issue(0), issue(1)];
  const web = createControllerServer({ authentication, webRoot: directory });
  await new Promise<void>((resolve, reject) => { web.server.once("error", reject); web.server.listen(0, "127.0.0.1", resolve); });
  cleanups.push(() => web.close());
  const base = `http://127.0.0.1:${(web.server.address() as AddressInfo).port}`;
  /** The retired identity administration route (D3-3b): a terminal 404 for every caller, before authentication. */
  const admin = (body: unknown, token: string | null = installationToken) => fetch(`${base}/api/identity/admin`, {
    method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body),
  });
  return { paths, store, authority, installationToken, projects, agents, issued, issue, grant, admin, base };
}

describe("scoped runtime HTTP and CLI boundaries", () => {
  // The run lifecycle those routes carried is `test_run.*` on the operations surfaces: transports/test-runs-transports.test.ts.
  it("retires every project and test route even for a tests:run credential (D3-7)", async () => {
    const f = await fixture();
    for (const index of [0, 1]) f.grant(index, ["tests:run"], undefined, 1);
    const first = f.issue(0, ["tests:run"]);
    const projectId = f.projects[0].id, runId = randomUUID();
    // A terminal 404 before authentication: the same for the scoped agent, the installation and no credential.
    for (const token of [first.token, f.installationToken, null]) {
      const headers = { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json", Origin: f.base };
      for (const [method, path] of [["GET", "/api/projects"], ["GET", `/api/projects/${projectId}`], ["GET", `/api/projects/${projectId}/worktrees`], ["GET", `/api/projects/${projectId}/start`],
        ["GET", `/api/test-runs/${runId}`], ["GET", `/api/projects/${projectId}/test-runs`],
        ["GET", `/api/projects/${projectId}/test-metrics`], ["POST", `/api/projects/${projectId}/tests`], ["POST", `/api/test-runs/${runId}/cancel`],
        ["POST", "/api/runtime/tests"], ["POST", "/api/settings/test-queue"]] as const) {
        const response = await fetch(`${f.base}${path}`, { method, headers, ...(method === "POST" ? { body: "{}" } : {}) });
        expect(response.status, path).toBe(404);
        expect(await response.json(), path).toEqual(UNKNOWN_API_PATH);
      }
    }
    // The removed HTTP revoke-token (D3-1c, row 11.10) left with the whole route (D3-3b) and revokes nothing.
    expect((await f.admin({ action: "revoke-token", credentialId: first.credential.id })).status).toBe(404);
    expect(storedCredentials(f.store).getCredentialForAuthentication(first.credential.id)).toMatchObject({ status: "active", revokedAt: null });
  });

  it("answers the retired identity administration route with a terminal 404 for every action and caller, before authentication, recording no credential usage (D3-3b)", async () => {
    const f = await fixture();
    const target = { principalId: f.agents[0].id, projectId: f.projects[0].id };
    // A worker principal and its token, as an old release stored them: nothing issues or accepts one any more (D3-12).
    const worker = { id: randomUUID() }, workerCredentialId = randomUUID(), workerToken = `wts_${workerCredentialId}_${"a".repeat(64)}`;
    f.store.savePrincipal({ id: worker.id, kind: "worker", status: "active" }, "fixture");
    storedCredentials(f.store).saveCredential({ id: workerCredentialId, principalId: worker.id, kind: "worker_token", label: "worker", tokenPrefix: `wts_${workerCredentialId}`,
      verifierHash: createHash("sha256").update(workerToken).digest("hex"), status: "active", expiresAt: null, createdAt: new Date().toISOString(), revokedAt: null, lastUsedAt: null }, "fixture");
    const delegation = runtimeAccess(f.store).getRuntimeDelegation(target.principalId, target.projectId);
    const credentials = storedCredentials(f.store).listPrincipalCredentials(target.principalId);
    const workerCredentials = storedCredentials(f.store).listPrincipalCredentials(worker.id);
    const scopes = runtimeAccess(f.store).listRuntimeCredentialScopes(f.issued[0].credential.id);
    const knowledgeProjects = () => storedKnowledgeProjects(f.store).map(project => project.name).sort();
    const projects = knowledgeProjects();
    const used = watchCredentialUse(f.store);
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
        expect(JSON.parse(text), body.action).toEqual(UNKNOWN_API_PATH);
        expect(text).not.toContain("wts_");
      }
    }
    // The route answers before authentication: unlike the removed handler's refusals (the documented D3-1
    // exception of docs/auth-phase-p-delivery-plan.md), no lastUsedAt moves.
    expect(used()).toEqual([]);
    expect(knowledgeProjects()).toEqual(projects);
    expect(runtimeAccess(f.store).getRuntimeDelegation(target.principalId, target.projectId)).toEqual(delegation);
    expect(storedCredentials(f.store).listPrincipalCredentials(target.principalId)).toEqual(credentials);
    expect(storedCredentials(f.store).listPrincipalCredentials(worker.id)).toEqual(workerCredentials);
    expect(storedCredentials(f.store).getCredentialForAuthentication(f.issued[1].credential.id)).toMatchObject({ status: "active", revokedAt: null });
    expect(runtimeAccess(f.store).listRuntimeCredentialScopes(f.issued[0].credential.id)).toEqual(scopes);
  });

  it("refuses every removed identity command, the last action included, before any request or store, and keeps no CLI module for it (D3-3b)", async () => {
    const f = await fixture();
    const target = { principalId: f.agents[0].id, projectId: f.projects[0].id };
    const delegation = runtimeAccess(f.store).getRuntimeDelegation(target.principalId, target.projectId);
    const scopes = runtimeAccess(f.store).listRuntimeCredentialScopes(f.issued[0].credential.id);
    const credentials = storedCredentials(f.store).listPrincipalCredentials(target.principalId);
    const knowledgeProjects = () => storedKnowledgeProjects(f.store).map(project => project.name).sort();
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
    expect(runtimeAccess(f.store).getRuntimeDelegation(target.principalId, target.projectId)).toEqual(delegation);
    expect(runtimeAccess(f.store).listRuntimeCredentialScopes(f.issued[0].credential.id)).toEqual(scopes);
    expect(storedCredentials(f.store).listPrincipalCredentials(target.principalId)).toEqual(credentials);
    const db = unmanagedFixtureDatabase(f.paths.databasePath, { readonly: true });
    try {
      const persisted = JSON.stringify(db.prepare("SELECT * FROM principal_credentials").all()) + JSON.stringify(db.prepare("SELECT * FROM controller_audit_events").all());
      expect(persisted).not.toContain(f.issued[0].token);
      expect(persisted).not.toContain(f.installationToken);
    } finally { db.close(); }
  });
});
