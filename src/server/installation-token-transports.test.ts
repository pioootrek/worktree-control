import { unmanagedFixtureDatabase } from "./unmanaged-sqlite-fixture";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import { AuthenticationRequestBudget } from "./bootstrap/authentication-request-budget";
import { buildOperationsRuntime, createControllerOperationEligibility } from "./bootstrap/operations-runtime";
import { SqliteStateStore } from "./sqlite-store";
import { AuthenticationService } from "./modules/authentication";
import { IdentityService } from "./modules/identity";
import { AgentTokenVerifier } from "./modules/operations";
import { createControllerServer } from "./http-server";
import { authenticationAdminHandler } from "./authentication-admin";
import type { AppPaths } from "./paths";
import { runKnowledgeCommand } from "../cli/knowledge-management";
import { IDENTITY_REMOVED, removedCommandRefusal } from "../cli/help";
import { writeServiceAccess } from "../cli/service-access";
import { scopedAgent } from "./infrastructure/sqlite/fixtures/token-mode-identity";
import { knowledgeContentNames } from "@/shared/contracts/knowledge-content";

const cleanups: Array<() => void | Promise<void>> = [];
/** The legacy claim and runtime routes, retired with the joint cutover (D3-4/D3-5): `/api/operations/claim.*`, `runtime.*` and `runtime.metrics` replace them. */
const RETIRED_CLAIM_RUNTIME_PATHS = ["/api/runtime/mutate", "/api/metrics", "/api/projects/registration/operation", "/api/projects/registration/reservation"] as const;
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** Who the listener takes the caller for, from the operation that decides nothing else: the actor's kind, or the refusal's exact reason. */
const describeSession = async (base: string, headers: Record<string, string> = {}) => {
  const response = await fetch(`${base}/api/operations/session.describe`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: "{}" });
  const body = await response.json() as { actor?: { kind: string }; error?: { reason: string } };
  return [response.status, body.actor?.kind ?? body.error?.reason];
};
const INSTALLATION = [200, "installation"];
const refused = (reason: string) => [401, reason];
/** The operations of a controller on this store in its start mode, with no provider, Git or managed server. */
const operationsOf = (store: SqliteStateStore, authentication: AuthenticationService) => buildOperationsRuntime({
  store, activeMode: authentication.mode(), now: Date.now, logs: { controller() {} }, provider: null, requestBudget: new AuthenticationRequestBudget(16, 4),
  eligibility: createControllerOperationEligibility({ maintenance: () => false, stopping: () => false, configurationRestartRequired: () => false, runtime: () => undefined }),
  projectReads: { placement: { statusSummary: () => ({ phase: "stopped", worktreePath: null, startedAt: null }) }, git: { listTrees: async () => [], worktreeDirty: async () => false } },
  listeners: { api: () => true },
});

async function setup(mode: "token" | "open" = "token") {
  const directory = mkdtempSync(join(tmpdir(), "installation-token-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, "index.html"), "<title>Dashboard</title>");
  const databasePath = join(directory, "state.sqlite3");
  const store = new SqliteStateStore(databasePath);
  cleanups.push(() => store.close());
  const configuration = new AuthenticationService(store);
  const installationToken = configuration.generateToken("test").token;
  // The Knowledge project and a read-only scoped agent are seeded in token mode (the default of a fresh
  // installation) by its installation token, before the mode under test is selected. No transport under
  // test creates them: the project's write path is `project.create` on the operations surface.
  const setupActor = configuration.authenticateInstallation(installationToken)!;
  const setupIdentity = new IdentityService(store, undefined, undefined, undefined, configuration);
  const project = setupIdentity.createKnowledgeProject({ name: "Shared" }, setupActor);
  const agent = scopedAgent(store, { identity: setupIdentity, installation: setupActor }, { id: "reader-agent", projectId: project.id, permissions: ["knowledge:read", "attachments:read"], label: "reader" });
  const { token: agentToken, credential: agentCredential } = agent;
  configuration.setMode(mode, "test");
  const authentication = new AuthenticationService(store);
  const identity = new IdentityService(store, undefined, undefined, undefined, authentication);

  const web = createControllerServer({ authentication, operations: operationsOf(store, authentication), webRoot: directory,
  });
  await new Promise<void>((resolve) => web.server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => web.close());
  const base = `http://127.0.0.1:${(web.server.address() as AddressInfo).port}`;
  /** The retired envelope (D3-3b) with a body its old handler accepted, so only the route decides the answer. */
  const knowledgeCall = (token: string | null, operation: string, input: unknown) => fetch(`${base}/api/knowledge`, {
    method: "POST",
    headers: { ...(token === null ? {} : { Authorization: `Bearer ${token}` }), "Content-Type": "application/json" },
    body: JSON.stringify({ operation, input }),
  });
  /** The retired identity administration route (D3-3b), likewise. */
  const admin = (token: string | null, body: unknown) => fetch(`${base}/api/identity/admin`, {
    method: "POST", headers: { ...(token === null ? {} : { Authorization: `Bearer ${token}` }), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  // A running controller the CLI could discover; the database path must never be opened offline.
  const cliPaths = { serviceAccessPath: join(directory, "access.json"), databasePath: join(directory, "never-open.sqlite3"), controllerLockPath: join(directory, "never-lock") } as AppPaths;
  writeServiceAccess(cliPaths.serviceAccessPath, { pid: process.pid, startedAt: new Date().toISOString(), version: "test", dashboardEndpoint: base, mcpEndpoint: null, accessUrl: base, logDirectory: directory });
  /** `knowledge <args>` of the operator CLI: the local import command, which reads no credential. */
  const cli = async (args: string[]) => {
    const output: string[] = [];
    await runKnowledgeCommand(args, cliPaths, { write: (line) => output.push(line) });
    return output;
  };
  /** Input the retired lifecycle writes once accepted: the current revision under a fresh key. */
  let probes = 0;
  const lifecycle = () => ({ projectId: project.id, expectedRevision: store.getKnowledgeProject(project.id)!.revision, idempotencyKey: `retired-${++probes}` });
  /** History of project lifecycle writes only, not of the seeded project creation. */
  const lifecycleHistory = () => {
    const database = unmanagedFixtureDatabase(databasePath, { readonly: true });
    try {
      return database.prepare("SELECT operation, principal_id, authentication_method FROM knowledge_history WHERE record_kind = 'project' AND operation IN ('archived', 'updated', 'linked', 'unlinked') ORDER BY id").all();
    } finally { database.close(); }
  };
  const knowledgeProjects = () => store.listKnowledgeProjects(null, 100, 0).items;
  return { store, web, databasePath, directory, authentication, identity, project, agent, agentToken, agentCredential, installationToken, base, knowledgeCall, admin, cli, cliPaths, lifecycle, lifecycleHistory, knowledgeProjects };
}

/**
 * The project lifecycle writes, the last names of both legacy Knowledge surfaces, retired with them (D3-3b):
 * `project.archive`, `project.restore`, `registration.attach` and `registration.move` replace them.
 */
const RETIRED_LIFECYCLE = ["archive_project", "restore_project", "link_runtime"] as const;
/**
 * Every Knowledge name the legacy routes once served: thread creation, the two project reads and the 26
 * content operations (D3-2b), the five attachment operations (D3-2c, declared here by hand) and the
 * lifecycle writes (D3-3b).
 */
const RETIRED_KNOWLEDGE = ["create_thread", "project", "projects", ...knowledgeContentNames,
  "attachments", "attachment_policy", "check_attachment_batch", "attachment", "create_attachment", ...RETIRED_LIFECYCLE] as const;
/** Every identity administration action the route or command once served; the last one was create-knowledge-project. */
const retiredAdministration = (f: Awaited<ReturnType<typeof setup>>) => [
  { action: "list-knowledge-grants", principalId: f.agent.id },
  { action: "grant-knowledge", principalId: f.agent.id, projectId: f.project.id, permissions: ["knowledge:read", "knowledge:write"] },
  { action: "revoke-knowledge-grant", principalId: f.agent.id, projectId: f.project.id },
  { action: "set-knowledge-role", principalId: f.agent.id, projectId: f.project.id, role: "reader", expectedRevision: 0 },
  { action: "issue-agent-token", principalId: f.agent.id, label: "escalation" },
  { action: "revoke-token", credentialId: f.agentCredential.id },
  { action: "issue-runtime-credential", principalId: f.agent.id, label: "escalation", projects: [{ projectId: f.project.id, actions: ["projects:read"] }] },
  { action: "rotate-runtime-credential", credentialId: f.agentCredential.id },
  { action: "create-knowledge-project", name: "Retained" },
];

describe("installation token mode across transports", () => {
  it("accepts only the installation token on the API and rejects legacy secrets with the exact reason", async () => {
    const f = await setup();
    // The path that once bootstrapped an owner from the pairing token.
    const bootstrap = await fetch(`${f.base}/api/identity/bootstrap`, { method: "POST", headers: { "X-Worktree-Control-Token": "pairing", "Content-Type": "application/json" }, body: "{}" });
    expect([bootstrap.status, await bootstrap.json()]).toEqual([404, { code: "not_found" }]);
    const probe = (headers: Record<string, string>) => describeSession(f.base, headers);
    const other = `${f.installationToken.slice(0, -1)}${f.installationToken.endsWith("0") ? "1" : "0"}`;

    // Both header names, the pre-rename one included, and the bearer carry the same token.
    for (const headers of [{ "X-Worktree-Control-Token": f.installationToken }, { "X-Worktree-Switcher-Token": f.installationToken }, { Authorization: `Bearer ${f.installationToken}` }]) {
      expect(await probe(headers), Object.keys(headers)[0]).toEqual(INSTALLATION);
    }
    for (const header of ["X-Worktree-Control-Token", "X-Worktree-Switcher-Token"]) {
      expect(await probe({ [header]: "pairing" }), header).toEqual(refused("legacy_credential"));
      expect(await probe({ [header]: other }), header).toEqual(refused("invalid_credential"));
      expect(await probe({ [header]: f.agentToken }), header).toEqual(refused("credential_not_accepted_here"));
    }
    expect(await probe({ Authorization: `Bearer ${other}` })).toEqual(refused("invalid_credential"));
    expect(await probe({ Authorization: `Bearer ${f.agentToken}` })).toEqual(refused("credential_not_accepted_here"));
    expect(await probe({ Authorization: "Bearer pairing" })).toEqual(refused("unrecognized_credential"));
    expect(await probe({})).toEqual(refused("credential_required"));
    // Two product headers are two credentials: neither wins, whichever is right.
    expect(await probe({ "X-Worktree-Control-Token": "pairing", "X-Worktree-Switcher-Token": f.installationToken })).toEqual(refused("mixed_credentials"));
    expect(await probe({ "X-Worktree-Control-Token": f.installationToken, "X-Worktree-Switcher-Token": "pairing" })).toEqual(refused("mixed_credentials"));
  });

  it("answers the retired Knowledge envelope and identity administration with a terminal 404 for the installation authority too, before authentication and with no effect (D3-3b)", async () => {
    const f = await setup();
    expect(RETIRED_KNOWLEDGE).toHaveLength(37);
    expect(new Set(RETIRED_KNOWLEDGE).size).toBe(37);
    const before = f.store.getKnowledgeProject(f.project.id);
    const projects = f.knowledgeProjects();
    const grants = f.store.listKnowledgeProjectGrants(f.agent.id);
    expect(grants).toEqual([expect.objectContaining({ projectId: f.project.id })]);
    expect([...grants[0]!.permissions].sort()).toEqual(["attachments:read", "knowledge:read"]);
    const credentials = f.store.listPrincipalCredentials(f.agent.id);
    expect(credentials).toEqual([expect.objectContaining({ id: f.agentCredential.id, kind: "agent_token", status: "active" })]);
    // Observe the bearer check and the only usage writer without replacing them.
    const authenticateBearer = vi.spyOn(f.identity, "authenticateBearer");
    const usage = vi.spyOn(f.store, "recordCredentialUsed");
    const describeIdentity = vi.spyOn(f.identity, "describeIdentity");
    // Every Knowledge name, the lifecycle writes with the current revision: one answer for the installation, the reader and no credential.
    for (const operation of RETIRED_KNOWLEDGE) for (const token of [f.installationToken, f.agentToken, null]) {
      const input = (RETIRED_LIFECYCLE as readonly string[]).includes(operation) ? { ...f.lifecycle(), runtimeProjectId: null } : { projectId: f.project.id };
      const retired = await f.knowledgeCall(token, operation, input);
      expect(retired.status, operation).toBe(404);
      expect(await retired.json(), operation).toEqual({ code: "not_found" });
    }
    // The legacy grant and role administration (D3-1b), the agent token and runtime credential administration
    // (D3-1c, rows 11.8, 11.10, 11.21 and 11.22) and the last action, create-knowledge-project (D3-3b, replaced by
    // project.create): the route is gone for every caller, the anonymous one included, before any read or write.
    for (const body of retiredAdministration(f)) for (const token of [f.installationToken, f.agentToken, null]) {
      const response = await f.admin(token, body);
      expect(response.status, body.action).toBe(404);
      const text = await response.text();
      expect(JSON.parse(text), body.action).toEqual({ code: "not_found" });
      expect(text).not.toContain("wts_");
    }
    // `GET /api/identity` and `POST /api/runtime/read` were retired earlier (D3-1e, rows 11.1 and 1.1), the legacy
    // claim and runtime routes with the joint cutover (D3-4/D3-5): the same terminal 404 for this authority, with no describe call.
    for (const path of ["/api/identity", "/api/runtime/read", ...RETIRED_CLAIM_RUNTIME_PATHS]) for (const method of ["GET", "POST"]) {
      const retired = await fetch(`${f.base}${path}`, { method, headers: { Authorization: `Bearer ${f.installationToken}`, "X-Worktree-Control-Token": f.installationToken } });
      expect(retired.status, `${method} ${path}`).toBe(404);
      expect(await retired.json(), `${method} ${path}`).toEqual({ code: "not_found" });
    }
    expect(authenticateBearer).not.toHaveBeenCalled();
    expect(usage).not.toHaveBeenCalled();
    expect(describeIdentity).not.toHaveBeenCalled();
    for (const spy of [authenticateBearer, usage, describeIdentity]) spy.mockRestore();
    expect(f.store.getKnowledgeProject(f.project.id)).toEqual(before);
    expect(f.knowledgeProjects()).toEqual(projects);
    expect(f.store.listKnowledgeProjectGrants(f.agent.id)).toEqual(grants);
    expect(f.store.listKnowledgeRoleBindings(f.agent.id)).toEqual([]);
    expect(f.store.listPrincipalCredentials(f.agent.id)).toEqual(credentials);
    expect(f.store.listRuntimeCredentialScopes(f.agentCredential.id)).toEqual([]);
    expect(f.lifecycleHistory()).toEqual([]);
    // Positive control: the same token still signs in on this listener.
    expect(await describeSession(f.base, { Authorization: `Bearer ${f.installationToken}` })).toEqual(INSTALLATION);
  });

  it("refuses an unexpired account token over HTTP in token mode before any use, while the better-auth verifier still accepts it (OPEN-19)", async () => {
    const f = await setup();
    // An agent holding a token exactly as account.token_issue stores it: the `wts_` wire format, the plain SHA-256
    // of the whole token, the same store writer, active and unexpired, with a read grant on the project.
    const accountAgent = randomUUID(), tokenId = randomUUID(), accountToken = `wts_${tokenId}_${randomBytes(32).toString("hex")}`;
    f.store.savePrincipal({ id: accountAgent, kind: "agent", status: "active" }, "fixture");
    f.store.saveKnowledgeProjectGrant({ principalId: accountAgent, projectId: f.project.id, permissions: ["knowledge:read"], revokedAt: null }, "fixture");
    f.store.accountAdministration().issueToken({
      accountId: accountAgent, tokenId, label: "account", verifierHash: createHash("sha256").update(accountToken, "utf8").digest("hex"),
      expiresAt: "2999-01-01T00:00:00.000Z", at: new Date().toISOString(), author: { principalId: "installation", authenticationMethod: "installation_token" },
    });
    // In token mode the API is the installation's alone; the retired Knowledge and identity routes answer before authentication.
    expect(await describeSession(f.base, { Authorization: `Bearer ${accountToken}` })).toEqual(refused("credential_not_accepted_here"));
    const retired = await f.knowledgeCall(accountToken, "archive_project", f.lifecycle());
    expect(retired.status).toBe(404);
    expect(await retired.json()).toEqual({ code: "not_found" });
    expect((await f.admin(accountToken, { action: "create-knowledge-project", name: "Account" })).status).toBe(404);
    // Refused before usage: the credential is untouched, still active and never marked used.
    expect(f.store.getCredentialForAuthentication(tokenId)).toMatchObject({ status: "active", revokedAt: null, lastUsedAt: null });
    // Positive control in the same token-mode controller: the installation signs in.
    expect(await describeSession(f.base, { Authorization: `Bearer ${f.installationToken}` })).toEqual(INSTALLATION);
    // The same rows under the shared better-auth agent verifier: the account token is valid, the synthetic one is not.
    const betterAuth = new AgentTokenVerifier({ reader: f.store.machineCredentialReader(), now: () => Date.now() });
    expect(betterAuth.verify("agent_token", accountToken)).toMatchObject({ identity: { path: "agent_token", credentialId: tokenId } });
    expect(betterAuth.verify("agent_token", f.agentToken)).toBeNull();
  });

  it("invalidates the previous installation token immediately after rotation", async () => {
    const f = await setup();
    const actor = f.authentication.authenticateInstallation(f.installationToken)!;
    const rotated = f.authentication.rotateToken("test").token;

    expect(await describeSession(f.base, { "X-Worktree-Control-Token": f.installationToken })).toEqual(refused("invalid_credential"));
    expect(await describeSession(f.base, { "X-Worktree-Control-Token": rotated })).toEqual(INSTALLATION);
    // A holder of the earlier actor is rechecked and loses knowledge access at once.
    expect(() => f.identity.authorizeKnowledge(actor, f.project.id, "knowledge:read")).toThrow("Nieprawidłowe lub nieaktywne poświadczenie.");
  });

  it("requires no credentials in open mode, serves the anonymous installation authority on the API and keeps the retired routes closed", async () => {
    const f = await setup("open");
    expect(await describeSession(f.base)).toEqual(INSTALLATION);
    // Open mode takes no credential, a valid one included: a client that sends one is misconfigured.
    for (const secret of [f.installationToken, f.agentToken]) expect(await describeSession(f.base, { Authorization: `Bearer ${secret}` })).toEqual(refused("credential_in_open_mode"));
    for (const header of ["X-Worktree-Control-Token", "X-Worktree-Switcher-Token"]) {
      expect(await describeSession(f.base, { [header]: f.installationToken }), header).toEqual(refused("credential_in_open_mode"));
      expect(await describeSession(f.base, { [header]: "pairing" }), header).toEqual(refused("legacy_credential"));
    }
    expect(await (await fetch(`${f.base}/api/auth/status`)).json()).toMatchObject({ mode: "open" });
    // Grants were never a boundary for anonymous callers, and the retired Knowledge envelope and identity
    // administration are no fallback for them either: the same terminal 404, with or without an ignored credential.
    const before = f.store.getKnowledgeProject(f.project.id);
    const projects = f.knowledgeProjects();
    for (const token of [null, f.agentToken]) {
      for (const operation of RETIRED_LIFECYCLE) {
        const retired = await f.knowledgeCall(token, operation, { ...f.lifecycle(), runtimeProjectId: null });
        expect(retired.status, operation).toBe(404);
        expect(await retired.json(), operation).toEqual({ code: "not_found" });
      }
      expect((await f.knowledgeCall(token, "create_task", {
        projectId: f.project.id, title: "Anonymous task", description: "Open mode", idempotencyKey: "open-task",
      })).status).toBe(404);
      expect((await f.admin(token, { action: "create-knowledge-project", name: "Anonymous" })).status).toBe(404);
    }
    expect(f.store.getKnowledgeProject(f.project.id)).toEqual(before);
    expect(f.knowledgeProjects()).toEqual(projects);
    // Owner bootstrap was removed (D3-1a): open mode serves no such endpoint, and never issues an owner session.
    const bootstrap = await fetch(`${f.base}/api/identity/bootstrap`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    expect([bootstrap.status, await bootstrap.json()]).toEqual([404, { code: "not_found" }]);
    // Open mode once described the anonymous installation on `GET /api/identity`. Both retired routes
    // are now the same terminal 404 for an anonymous caller and for any ignored credential.
    const describeIdentity = vi.spyOn(f.identity, "describeIdentity");
    const retiredHeaders: Record<string, string>[] = [{}, { Authorization: `Bearer ${f.agentToken}` }];
    for (const path of ["/api/identity", "/api/runtime/read", ...RETIRED_CLAIM_RUNTIME_PATHS]) for (const headers of retiredHeaders) {
      const retired = await fetch(`${f.base}${path}`, { headers });
      expect(retired.status, path).toBe(404);
      expect(await retired.json(), path).toEqual({ code: "not_found" });
    }
    expect(describeIdentity).not.toHaveBeenCalled();
    describeIdentity.mockRestore();

    expect(f.lifecycleHistory()).toEqual([]);

    const anonymous = f.authentication.anonymousInstallation()!;
    f.authentication.setMode("token", "test");
    // The running controller keeps its start mode until it restarts.
    expect(await describeSession(f.base)).toEqual(INSTALLATION);
    await f.web.close(); f.store.close();
    const nextStore = new SqliteStateStore(f.databasePath);
    cleanups.push(() => nextStore.close());
    const nextAuth = new AuthenticationService(nextStore);
    const nextIdentity = new IdentityService(nextStore, undefined, undefined, undefined, nextAuth);
    expect(nextAuth.anonymousInstallation()).toBeNull();
    expect(() => nextIdentity.authorizeKnowledge(anonymous, f.project.id, "knowledge:read")).toThrow("Nieprawidłowe lub nieaktywne poświadczenie.");
    const nextWeb = createControllerServer({ authentication: nextAuth, operations: operationsOf(nextStore, nextAuth),
      webRoot: "." });
    await new Promise<void>(resolve => nextWeb.server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => nextWeb.close());
    expect(await describeSession(`http://127.0.0.1:${(nextWeb.server.address() as AddressInfo).port}`)).toEqual(refused("credential_required"));
  });

  it.each(["open", "token"] as const)("refuses the retired Knowledge lifecycle and identity CLI commands against a %s-mode controller before any credential, request or store (D3-3b)", async mode => {
    const f = await setup(mode);
    const before = f.store.getKnowledgeProject(f.project.id);
    const projects = f.knowledgeProjects();
    const fetches = vi.spyOn(globalThis, "fetch");
    try {
      // Each lifecycle name names its replacement on the operations command; the input is one the old route accepted.
      const replacements: Record<(typeof RETIRED_LIFECYCLE)[number], string> = {
        archive_project: "knowledge archive_project was removed. Use: projects archive",
        restore_project: "knowledge restore_project was removed. Use: projects restore",
        link_runtime: "knowledge link_runtime was removed. Use: projects attach",
      };
      for (const operation of RETIRED_LIFECYCLE) {
        await expect(f.cli([operation, "--json", JSON.stringify({ ...f.lifecycle(), runtimeProjectId: null })]), operation).rejects.toThrow(replacements[operation]);
        await expect(f.cli([operation]), operation).rejects.toThrow(replacements[operation]);
      }
      // The identity command left with its last action (D3-3b); the token and runtime credential commands (D3-1c)
      // and the grant commands (D3-1b) went before it. The CLI entry refuses the whole command with this answer.
      for (const command of [
        ["create-knowledge-project", "--name", "Open CLI"],
        ["grant-knowledge", "--principal-id", f.agent.id, "--project-id", f.project.id, "--permissions", "knowledge:read"],
        ["list-knowledge-grants", "--principal-id", f.agent.id],
        ["issue-agent-token", "--principal-id", f.agent.id, "--label", "cli"],
        ["revoke-token", "--credential-id", f.agentCredential.id],
        ["issue-runtime-credential", "--principal-id", f.agent.id, "--label", "cli", "--projects-json", JSON.stringify([{ projectId: f.project.id, actions: ["projects:read"] }])],
        ["rotate-runtime-credential", "--credential-id", f.agentCredential.id],
      ]) expect(removedCommandRefusal(["identity", ...command]), command[0]).toBe(IDENTITY_REMOVED);
      expect(fetches).not.toHaveBeenCalled();
    } finally { fetches.mockRestore(); }
    expect(existsSync(f.cliPaths.databasePath)).toBe(false);
    expect(f.store.getKnowledgeProject(f.project.id)).toEqual(before);
    expect(f.knowledgeProjects()).toEqual(projects);
    expect(f.store.listKnowledgeProjectGrants(f.agent.id)).toEqual([expect.objectContaining({ projectId: f.project.id })]);
    expect(f.store.listPrincipalCredentials(f.agent.id)).toEqual([expect.objectContaining({ id: f.agentCredential.id, status: "active", revokedAt: null })]);
    expect(f.lifecycleHistory()).toEqual([]);
  });

  it("ends the MCP sessions and disconnects the event streams once when the admin channel changes the policy", async () => {
    const f = await setup();
    // What a policy change does to them is proved with the real owners: http-boundary-conformance.test.ts for the MCP
    // sessions, transports/events-subscribe-route.test.ts for the mounted streams.
    const closeMcpSessions = vi.fn(async () => undefined), disconnectEvents = vi.fn();
    const admin = authenticationAdminHandler({
      authentication: f.authentication,
      closeMcpSessions,
      disconnectEvents,
    });
    expect(await admin({ command: "status" })).toMatchObject({ mode: "token" });
    expect(closeMcpSessions).not.toHaveBeenCalled();
    expect(disconnectEvents).not.toHaveBeenCalled();
    const rotated = await admin({ command: "token rotate" }) as { token: string };
    expect(closeMcpSessions).toHaveBeenCalledOnce();
    expect(disconnectEvents).toHaveBeenCalledOnce();
    expect(await describeSession(f.base, { Authorization: `Bearer ${rotated.token}` })).toEqual(INSTALLATION);
    await expect(admin({ command: "mode set", value: "legacy" })).rejects.toThrow("Dostępne tryby");
    await expect(admin({ command: "drop tables" })).rejects.toThrow("Available auth commands");
  });
});
