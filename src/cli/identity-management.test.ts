// test-tier: heavy (durable SQLite stores, network listeners)
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";


import { afterEach, describe, expect, it } from "vitest";

import { acquireControllerLock } from "../server/controller-lock";
import { resolveAppPaths } from "../server/paths";
import { SqliteStateStore } from "../server/sqlite-store";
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

const REMOVED_COMMANDS = [
  ["bootstrap-owner"], ["recover-owner"], ["renew-owner", "--label", "Rotated"], ["create-agent"], ["list-agents"],
  ["revoke-agent", "--principal-id", "agent-1"], ["list-agent-tokens", "--principal-id", "agent-1"],
  ...REMOVED_ROLE_COMMANDS,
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
    ["issue-runtime-credential", "--principal-id", "agent", "--principal-id", "again", "--label", "client", "--projects-json", "[]"],
    ["issue-runtime-credential", "--principal-id"],
    ["issue-runtime-credential", "--principal-id", "agent", "--label", "client", "--projects-json", "[]", "--token", "secret"],
    ["issue-runtime-credential", "--principal-id", "agent", "--label", "client", "--projects-json", "[]", "trailing"],
    ["issue-runtime-credential", "--principal-id", "agent", "--label", "client", "--projects-json", "@file"],
    ["issue-runtime-credential", "--principal-id", "agent", "--label", "client", "--projects-json", '[{"projectId":"p","actions":["tests:launch"]}]'],
    ["issue-runtime-credential", "--principal-id", "agent", "--label", "client", "--projects-json", '[{"projectId":"p","actions":["projects:read"],"sponsorId":"owner"}]'],
    ["issue-runtime-credential", "--principal-id", "agent", "--label", "client"],
    ["rotate-runtime-credential", "--credential-id", "id", "--label", "a", "--label", "b"],
    ["rotate-runtime-credential", "--credential-id", "id", "--sponsor-id", "owner"],
  ])("rejects malformed runtime flags before acquiring the lock: %j", async (...args) => {
    const appPaths = paths(), lock = acquireControllerLock(appPaths.controllerLockPath);
    try {
      const failure = await runIdentityCommand(args, appPaths, { environment: {}, write: () => { throw new Error("Unexpected output"); } }).catch((error: Error) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(String(failure)).not.toContain("already running");
    } finally { lock.release(); }
  });

  it("refuses runtime credential administration to installation and anonymous authority, which cannot sponsor agents, and preserves the offline lock", async () => {
    const appPaths = paths(), lines: string[] = [];
    const write = (line: string) => lines.push(line);
    await runAuthCommand(["token", "generate"], appPaths, { write });
    const installation = JSON.parse(lines.pop()!).token;
    const agent = seedAgent(appPaths.databasePath);
    const environment = { WORKTREE_CONTROL_TOKEN: installation };
    const store = new SqliteStateStore(appPaths.databasePath);
    const project = store.addProject({ name: "Runtime", repositoryPath: "/code/runtime", port: 3510, executable: "node", args: ["server.js"] });
    store.close();
    const issue = ["issue-runtime-credential", "--principal-id", agent, "--label", "configuration", "--projects-json", JSON.stringify([{ projectId: project.id, actions: ["profiles:select", "config:write"] }])];
    for (const command of [issue, ["rotate-runtime-credential", "--credential-id", "00000000-0000-4000-8000-000000000001"]]) {
      await expect(runIdentityCommand(command, appPaths, { environment, write })).rejects.toThrow("owner session");
    }
    expect(lines).toEqual([]);
    const lock = acquireControllerLock(appPaths.controllerLockPath);
    try {
      await expect(runIdentityCommand(issue, appPaths, { environment })).rejects.toThrow("already running");
    } finally { lock.release(); }
    await runAuthCommand(["mode", "set", "open"], appPaths, { write });
    await expect(runIdentityCommand(issue, appPaths, { environment: {} })).rejects.toThrow("owner session");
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
    const agent = seedAgent(appPaths.databasePath);
    const output: string[] = [];
    const anonymous = { environment: {}, write: (line: string) => output.push(line) };
    await runIdentityCommand(["create-knowledge-project", "--name", "Open"], appPaths, anonymous);
    expect((JSON.parse(output.pop()!) as { project: { name: string } }).project.name).toBe("Open");
    await runIdentityCommand(["issue-agent-token", "--principal-id", agent, "--label", "Open"], appPaths, anonymous);
    const issued = JSON.parse(output.pop()!) as { credential: { id: string }; token: string };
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
    // An agent token authenticates, but holds no installation authority.
    await expect(runIdentityCommand(createProject, appPaths, { environment: { WORKTREE_CONTROL_TOKEN: issued.token } })).rejects.toThrow("uprawnień instalacji");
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
    const commands = [["revoke-token", "--credential-id", "credential-1"], ["create-knowledge-project", "--name", "Account mode"]];
    // Offline, under the lock: refused by the persisted mode, whichever credential is presented.
    for (const environment of [{}, { WORKTREE_CONTROL_TOKEN: installation }, { WORKTREE_CONTROL_OWNER_TOKEN: `wts_00000000-0000-4000-8000-000000000009_${"c".repeat(64)}` }]) {
      for (const command of commands) {
        await expect(runIdentityCommand(command, appPaths, { environment, write: (line) => lines.push(line) })).rejects.toThrow(LEGACY_IDENTITY_UNAVAILABLE);
      }
    }
    expect(lines).toEqual([]);
    // Connected: refused before any request, not downgraded to the API listener or the private socket.
    const controller = await recordingController({ revoked: true });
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

  it("revokes access through a running token-mode controller without acquiring the offline lock", async () => {
    const appPaths = paths();
    const controller = await recordingController({ revoked: true });
    publishController(appPaths, controller.endpoint, "token");
    const lock = acquireControllerLock(appPaths.controllerLockPath);
    try {
      const output: string[] = [];
      await runIdentityCommand(["revoke-token", "--credential-id", "credential-1"], appPaths, {
        environment: { WORKTREE_CONTROL_TOKEN: "installation-token" },
        write: (line) => output.push(line),
      });
      expect(JSON.parse(output[0]!)).toEqual({ revoked: true });
      expect(controller.requests).toEqual([{
        url: "/api/identity/admin",
        authorization: "Bearer installation-token",
        body: { action: "revoke-token", credentialId: "credential-1" },
      }]);
    } finally {
      lock.release();
      await controller.close();
    }
  });
});
