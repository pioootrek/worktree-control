// test-tier: heavy (durable SQLite stores, network listeners)
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";


import { afterEach, describe, expect, it } from "vitest";

import { acquireControllerLock } from "../server/controller-lock";
import { resolveAppPaths } from "../server/paths";
import { SqliteStateStore } from "../server/sqlite-store";
import { AuthenticationService } from "../server/modules/authentication";
import { IdentityService } from "../server/modules/identity";
import { runAuthCommand } from "./auth-management";
import { LEGACY_IDENTITY_UNAVAILABLE, runIdentityCommand } from "./identity-management";
import { writeServiceAccess } from "./service-access";

const directories: string[] = [];

function paths() {
  const root = mkdtempSync(join(tmpdir(), "worktree-control-identity-cli-"));
  directories.push(root);
  return resolveAppPaths(join(root, "data"), join(root, "state"));
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/**
 * Test setup only: an agent account written through the store, because no
 * legacy command creates agents any more (accounts are created by the shared
 * `account.create` in better-auth).
 */
function seedAgent(databasePath: string, id = "agent-1"): string {
  const store = new SqliteStateStore(databasePath);
  try { store.savePrincipal({ id, kind: "agent", status: "active" }, "fixture"); } finally { store.close(); }
  return id;
}

/**
 * Test setup only: an active agent token written through the store's
 * credential writer, as an earlier release left it. No identity command or
 * service method issues agent tokens any more (D3-1c): `account.token_issue`
 * does, in better-auth.
 */
function seedAgentToken(databasePath: string, principalId: string): { id: string; token: string } {
  const store = new SqliteStateStore(databasePath);
  try { return writeAgentToken(store, principalId, token => createHash("sha256").update(token).digest("hex")); } finally { store.close(); }
}

/**
 * Test setup only: an active agent token written through the store's
 * credential writer with the verifier the offline token-mode identity service
 * expects for an agent token (`syntheticAgentTokenVerifier`, the synthetic
 * verifier of OPEN-19), so the token is one real token mode accepts. The
 * persisted mode must already be token mode; the test never picks the verifier.
 */
function seedTokenModeAgentToken(databasePath: string, principalId: string): { id: string; token: string } {
  const store = new SqliteStateStore(databasePath);
  try {
    const authentication = new AuthenticationService(store, undefined, undefined, undefined, undefined, "offline");
    if (authentication.mode() !== "token") throw new Error("The fixture database is not in token mode.");
    const identity = new IdentityService(store, undefined, undefined, undefined, authentication);
    return writeAgentToken(store, principalId, token => identity.syntheticAgentTokenVerifier(token));
  } finally { store.close(); }
}

function writeAgentToken(store: SqliteStateStore, principalId: string, verifier: (token: string) => string): { id: string; token: string } {
  const id = randomUUID(), token = `wts_${id}_${randomBytes(32).toString("hex")}`;
  store.saveCredential({ id, principalId, kind: "agent_token", label: "fixture", tokenPrefix: `wts_${id}`,
    verifierHash: verifier(token), status: "active", expiresAt: null,
    createdAt: new Date().toISOString(), revokedAt: null, lastUsedAt: null }, "fixture");
  return { id, token };
}

function seedMode(databasePath: string, mode: "better-auth"): void {
  const store = new SqliteStateStore(databasePath);
  try { store.saveAuthenticationPolicy({ ...store.getAuthenticationPolicy(), mode }, "fixture", "fixture"); } finally { store.close(); }
}

/** A stand-in controller that records every request it receives. */
async function recordingController(body: unknown) {
  const requests: Array<{ url?: string; authorization?: string; body: unknown }> = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      requests.push({ url: request.url, authorization: request.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") });
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return { requests, endpoint, close };
}

function publishController(appPaths: ReturnType<typeof paths>, endpoint: string, authenticationMode?: string): void {
  writeServiceAccess(appPaths.serviceAccessPath, {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    version: "0.0.1",
    dashboardEndpoint: endpoint,
    localDashboardEndpoint: endpoint,
    mcpEndpoint: null,
    accessUrl: `${endpoint}/#token=pairing-token`,
    logDirectory: appPaths.logDirectory,
    ...(authenticationMode === undefined ? {} : { authenticationMode }),
  });
}

/** The Knowledge grant and role and the runtime delegation commands removed by D3-1b (rows 11.12 to 11.20), with valid options. */
const REMOVED_ROLE_COMMANDS = [
  ["grant-knowledge", "--principal-id", "agent-1", "--project-id", "project-1", "--permissions", "knowledge:read"],
  ["list-knowledge-grants", "--principal-id", "agent-1"],
  ["revoke-knowledge-grant", "--principal-id", "agent-1", "--project-id", "project-1"],
  ["set-knowledge-role", "--principal-id", "agent-1", "--project-id", "project-1", "--role", "reader", "--expected-revision", "0"],
  ["list-knowledge-roles", "--principal-id", "agent-1"],
  ["revoke-knowledge-role", "--principal-id", "agent-1", "--project-id", "project-1", "--expected-revision", "1"],
  ["set-runtime-delegation", "--principal-id", "agent-1", "--project-id", "project-1", "--actions", "projects:read", "--expected-revision", "0"],
  ["revoke-runtime-delegation", "--principal-id", "agent-1", "--project-id", "project-1", "--expected-revision", "1"],
  ["list-runtime-access", "--principal-id", "agent-1"],
];

/** The agent token and runtime credential commands removed by D3-1c (rows 11.8, 11.10, 11.21 and 11.22), with valid options. */
const REMOVED_TOKEN_COMMANDS = [
  ["issue-agent-token", "--principal-id", "agent-1", "--label", "Codex"],
  ["revoke-token", "--credential-id", "credential-1"],
  ["issue-runtime-credential", "--principal-id", "agent-1", "--label", "runtime", "--projects-json", '[{"projectId":"project-1","actions":["projects:read"]}]'],
  ["rotate-runtime-credential", "--credential-id", "credential-1", "--label", "rotated"],
];

const REMOVED_COMMANDS = [
  ["bootstrap-owner"], ["recover-owner"], ["renew-owner", "--label", "Rotated"], ["create-agent"], ["list-agents"],
  ["revoke-agent", "--principal-id", "agent-1"], ["list-agent-tokens", "--principal-id", "agent-1"],
  ...REMOVED_ROLE_COMMANDS, ...REMOVED_TOKEN_COMMANDS,
];

describe("identity management CLI", () => {
  it.each(REMOVED_COMMANDS)("refuses the removed %s command before any endpoint, lock or database", async (...args) => {
    const appPaths = paths();
    const controller = await recordingController({ principalId: "owner-1", token: "new-owner-token" });
    publishController(appPaths, controller.endpoint);
    const lock = acquireControllerLock(appPaths.controllerLockPath);
    try {
      const failure = await runIdentityCommand(args, appPaths, {
        environment: { WORKTREE_CONTROL_TOKEN: "installation-token" }, write: () => { throw new Error("Unexpected output"); },
      }).catch((error: Error) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(String(failure)).toContain("Available identity commands");
      expect(String(failure)).not.toContain(args[0]);
      expect(controller.requests).toEqual([]);
      expect(existsSync(appPaths.databasePath)).toBe(false);
    } finally {
      lock.release();
      await controller.close();
    }
  });

  it.each([
    ["create-knowledge-project"],
    ["create-knowledge-project", "--name"],
    ["create-knowledge-project", "--name", "--data-dir"],
  ])("rejects malformed options of the surviving command before acquiring the lock: %j", async (...args) => {
    const appPaths = paths(), lock = acquireControllerLock(appPaths.controllerLockPath);
    try {
      const failure = await runIdentityCommand(args, appPaths, { environment: {}, write: () => { throw new Error("Unexpected output"); } }).catch((error: Error) => error);
      expect(String(failure)).toContain("Missing value for --name");
      expect(existsSync(appPaths.databasePath)).toBe(false);
    } finally { lock.release(); }
  });

  it("refuses the removed token and runtime credential commands offline in token and open mode, leaving an agent token untouched and issuing nothing", async () => {
    const appPaths = paths(), lines: string[] = [];
    const write = (line: string) => lines.push(line);
    await runAuthCommand(["token", "generate"], appPaths, { write });
    const installation = JSON.parse(lines.pop()!).token as string;
    const agent = seedAgentToken(appPaths.databasePath, seedAgent(appPaths.databasePath));
    const store = new SqliteStateStore(appPaths.databasePath);
    const project = store.addProject({ name: "Runtime", repositoryPath: "/code/runtime", port: 3510, executable: "node", args: ["server.js"] });
    store.close();
    const credentials = () => {
      const reader = new SqliteStateStore(appPaths.databasePath);
      try { return reader.listPrincipalCredentials("agent-1"); } finally { reader.close(); }
    };
    const before = credentials();
    expect(before).toEqual([expect.objectContaining({ id: agent.id, kind: "agent_token", status: "active", revokedAt: null })]);
    const commands = REMOVED_TOKEN_COMMANDS.map(removed => removed.map(value => value === "credential-1" ? agent.id : value === "project-1" ? project.id : value));
    for (const environment of [{ WORKTREE_CONTROL_TOKEN: installation }, {}]) {
      for (const command of commands) {
        const failure = await runIdentityCommand(command, appPaths, { environment, write }).catch((error: Error) => error);
        expect(String(failure), command[0]).toContain("Available identity commands: create-knowledge-project");
        expect(String(failure), command[0]).not.toContain(command[0]);
      }
      if (Object.keys(environment).length) await runAuthCommand(["mode", "set", "open"], appPaths, { write: () => {} });
    }
    expect(lines).toEqual([]);
    expect(credentials()).toEqual(before);
    // Positive control: the same database, in open mode, still administers the surviving command.
    await runIdentityCommand(["create-knowledge-project", "--name", "Kept"], appPaths, { environment: {}, write });
    expect((JSON.parse(lines.pop()!) as { project: { name: string } }).project.name).toBe("Kept");
  });

  it("refuses the removed grant, role and delegation commands offline with a valid installation token, writing nothing", async () => {
    const appPaths = paths(), lines: string[] = [];
    const write = (line: string) => lines.push(line);
    await runAuthCommand(["token", "generate"], appPaths, { write });
    const dependencies = { write, environment: { WORKTREE_CONTROL_TOKEN: JSON.parse(lines.pop()!).token as string } };
    const agent = seedAgent(appPaths.databasePath);
    // Positive control: the same token and database still administer a retained command.
    await runIdentityCommand(["create-knowledge-project", "--name", "Roles"], appPaths, dependencies);
    const projectId = JSON.parse(lines.pop()!).project.id as string;
    const store = new SqliteStateStore(appPaths.databasePath);
    const project = store.addProject({ name: "Runtime", repositoryPath: "/code/runtime", port: 3511, executable: "node", args: ["server.js"] });
    store.close();
    const stored = () => {
      const reader = new SqliteStateStore(appPaths.databasePath);
      try {
        return { grants: reader.listKnowledgeProjectGrants(agent), roles: reader.listKnowledgeRoleBindings(agent), delegation: reader.getRuntimeDelegation(agent, project.id) };
      } finally { reader.close(); }
    };
    const before = stored();
    expect(before).toEqual({ grants: [], roles: [], delegation: null });
    for (const removed of REMOVED_ROLE_COMMANDS) {
      const command = removed.map(value => value === "agent-1" ? agent : value === "project-1" ? (removed[0]!.includes("runtime") ? project.id : projectId) : value);
      const failure = await runIdentityCommand(command, appPaths, dependencies).catch((error: Error) => error);
      expect(String(failure), command[0]).toContain("Available identity commands");
    }
    expect(lines).toEqual([]);
    expect(stored()).toEqual(before);
  });

  it("lets the installation token administer identity offline in token mode", async () => {
    const appPaths = paths();
    const generated: string[] = [];
    await runAuthCommand(["token", "generate"], appPaths, { write: (line) => generated.push(line) });
    const { token } = JSON.parse(generated[0]!) as { token: string };
    const output: string[] = [];
    await runIdentityCommand(["create-knowledge-project", "--name", "Installation"], appPaths, {
      write: (line) => output.push(line),
      environment: { WORKTREE_CONTROL_TOKEN: token },
    });
    expect((JSON.parse(output[0]!) as { project: { name: string } }).project.name).toBe("Installation");
    const missing = await runIdentityCommand(["create-knowledge-project", "--name", "Anonymous"], appPaths, { environment: {} }).catch((error: Error) => error);
    expect(String(missing)).toContain("WORKTREE_CONTROL_TOKEN");
    expect(String(missing)).not.toContain("active owner session");
  });

  it("administers identity offline in open mode without token variables and rejects again in token mode", async () => {
    const appPaths = paths();
    const status: string[] = [];
    await runAuthCommand(["token", "generate"], appPaths, { write: (line) => status.push(line) });
    const { token } = JSON.parse(status[0]!) as { token: string };
    await runAuthCommand(["mode", "set", "open"], appPaths, { write: () => {} });
    const issued = seedAgentToken(appPaths.databasePath, seedAgent(appPaths.databasePath));
    const output: string[] = [];
    const anonymous = { environment: {}, write: (line: string) => output.push(line) };
    await runIdentityCommand(["create-knowledge-project", "--name", "Open"], appPaths, anonymous);
    expect((JSON.parse(output.pop()!) as { project: { name: string } }).project.name).toBe("Open");
    const createProject = ["create-knowledge-project", "--name", "Checked"];

    const lock = acquireControllerLock(appPaths.controllerLockPath);
    try {
      await expect(runIdentityCommand(createProject, appPaths, anonymous)).rejects.toThrow("already running");
    } finally {
      lock.release();
    }

    await runAuthCommand(["mode", "set", "token"], appPaths, { write: () => {} });
    await expect(runIdentityCommand(createProject, appPaths, { environment: {} })).rejects.toThrow("WORKTREE_CONTROL_TOKEN");
    await expect(runIdentityCommand(createProject, appPaths, { environment: { WORKTREE_CONTROL_TOKEN: `${token}0` } })).rejects.toThrow("Nieprawidłowe lub nieaktywne");
    const credential = (id: string) => {
      const reader = new SqliteStateStore(appPaths.databasePath);
      try { return reader.listPrincipalCredentials("agent-1").find(stored => stored.id === id); } finally { reader.close(); }
    };
    const knowledgeProjects = () => {
      const reader = new SqliteStateStore(appPaths.databasePath);
      try { return reader.listKnowledgeProjects(null, 100, 0).items.map(project => project.name).sort(); } finally { reader.close(); }
    };
    const projectsBefore = knowledgeProjects();
    expect(projectsBefore).not.toContain("Checked");
    // The plain (account-style) agent token stored under open mode is refused in token mode before any use is recorded.
    await expect(runIdentityCommand(createProject, appPaths, { environment: { WORKTREE_CONTROL_TOKEN: issued.token } })).rejects.toThrow("Nieprawidłowe lub nieaktywne");
    expect(credential(issued.id)).toMatchObject({ kind: "agent_token", status: "active", revokedAt: null, lastUsedAt: null });
    // A genuine token-mode agent token authenticates (its use is recorded), but holds no installation authority.
    const synthetic = seedTokenModeAgentToken(appPaths.databasePath, "agent-1");
    expect(credential(synthetic.id)).toMatchObject({ kind: "agent_token", status: "active", lastUsedAt: null });
    await expect(runIdentityCommand(createProject, appPaths, { environment: { WORKTREE_CONTROL_TOKEN: synthetic.token } })).rejects.toThrow("uprawnień instalacji");
    expect(credential(synthetic.id)?.lastUsedAt).not.toBeNull();
    expect(credential(issued.id)?.lastUsedAt).toBeNull();
    expect(knowledgeProjects()).toEqual(projectsBefore);
    expect(output).toEqual([]);
    await runIdentityCommand(createProject, appPaths, { environment: { WORKTREE_CONTROL_TOKEN: token }, write: (line) => output.push(line) });
    expect((JSON.parse(output.pop()!) as { project: { name: string } }).project.name).toBe("Checked");
    await runAuthCommand(["token", "rotate"], appPaths, { write: () => {} });
    await expect(runIdentityCommand(createProject, appPaths, { environment: { WORKTREE_CONTROL_TOKEN: token } })).rejects.toThrow("Nieprawidłowe lub nieaktywne");
  });

  it("presents a value left in the owner token variable and never falls back to the installation token", async () => {
    const appPaths = paths(), lines: string[] = [];
    await runAuthCommand(["token", "generate"], appPaths, { write: (line) => lines.push(line) });
    const installation = JSON.parse(lines.pop()!).token as string;
    const staleOwnerSession = `wts_00000000-0000-4000-8000-000000000009_${"c".repeat(64)}`;
    const failure = await runIdentityCommand(["create-knowledge-project", "--name", "Stale"], appPaths, {
      environment: { WORKTREE_CONTROL_OWNER_TOKEN: staleOwnerSession, WORKTREE_CONTROL_TOKEN: installation }, write: (line) => lines.push(line),
    }).catch((error: Error) => error);
    expect(String(failure)).toContain("Nieprawidłowe lub nieaktywne");
    expect(lines).toEqual([]);
    const store = new SqliteStateStore(appPaths.databasePath);
    try { expect(store.listPrincipals().filter(principal => principal.kind !== "installation")).toEqual([]); } finally { store.close(); }
  });

  it("refuses legacy identity commands in better-auth without a socket, HTTP request or offline actor", async () => {
    const appPaths = paths(), lines: string[] = [];
    await runAuthCommand(["token", "generate"], appPaths, { write: (line) => lines.push(line) });
    const installation = JSON.parse(lines.pop()!).token as string;
    seedMode(appPaths.databasePath, "better-auth");
    const commands = [["create-knowledge-project", "--name", "Account mode"]];
    // Offline, under the lock: refused by the persisted mode, whichever credential is presented.
    for (const environment of [{}, { WORKTREE_CONTROL_TOKEN: installation }, { WORKTREE_CONTROL_OWNER_TOKEN: `wts_00000000-0000-4000-8000-000000000009_${"c".repeat(64)}` }]) {
      for (const command of commands) {
        await expect(runIdentityCommand(command, appPaths, { environment, write: (line) => lines.push(line) })).rejects.toThrow(LEGACY_IDENTITY_UNAVAILABLE);
      }
    }
    expect(lines).toEqual([]);
    // Connected: refused before any request, not downgraded to the API listener or the private socket.
    const controller = await recordingController({ project: { name: "Account mode" } });
    publishController(appPaths, controller.endpoint, "better-auth");
    const lock = acquireControllerLock(appPaths.controllerLockPath);
    try {
      for (const command of commands) {
        await expect(runIdentityCommand(command, appPaths, { environment: { WORKTREE_CONTROL_TOKEN: installation }, write: (line) => lines.push(line) }))
          .rejects.toThrow(LEGACY_IDENTITY_UNAVAILABLE);
      }
      expect(controller.requests).toEqual([]);
      expect(lines).toEqual([]);
    } finally {
      lock.release();
      await controller.close();
    }
  });

  it("respects the singleton lock instead of opening an offline database beside the controller", async () => {
    const appPaths = paths();
    const lock = acquireControllerLock(appPaths.controllerLockPath);
    try {
      await expect(runIdentityCommand(["create-knowledge-project", "--name", "Locked"], appPaths)).rejects.toThrow("already running");
    } finally {
      lock.release();
    }
  });

  it("creates a Knowledge project through a running token-mode controller without acquiring the offline lock", async () => {
    const appPaths = paths();
    const controller = await recordingController({ project: { id: "knowledge-1", name: "Running" } });
    publishController(appPaths, controller.endpoint, "token");
    const lock = acquireControllerLock(appPaths.controllerLockPath);
    try {
      const output: string[] = [];
      await runIdentityCommand(["create-knowledge-project", "--name", "Running"], appPaths, {
        environment: { WORKTREE_CONTROL_TOKEN: "installation-token" },
        write: (line) => output.push(line),
      });
      expect(JSON.parse(output[0]!)).toEqual({ project: { id: "knowledge-1", name: "Running" } });
      expect(controller.requests).toEqual([{
        url: "/api/identity/admin",
        authorization: "Bearer installation-token",
        body: { action: "create-knowledge-project", name: "Running" },
      }]);
    } finally {
      lock.release();
      await controller.close();
    }
  });
});
