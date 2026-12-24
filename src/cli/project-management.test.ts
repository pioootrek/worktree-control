// test-tier: heavy (network listeners)
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { listenAdminSocket } from "../server/admin-socket";
import { acquireControllerLock } from "../server/controller-lock";
import { resolveAppPaths } from "../server/paths";
import { findAvailablePort, openProjectGateway, runDoctorCommand } from "./project-management";
import { writeServiceAccess } from "./service-access";

const directories: string[] = [];

function temporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("the doctor gateway", () => {
  it("reports a healthy fresh installation", async () => {
    const dataDirectory = temporaryDirectory("worktree-control-cli-doctor-data-");
    const stateDirectory = temporaryDirectory("worktree-control-cli-doctor-state-");
    const gateway = await openProjectGateway(resolveAppPaths(dataDirectory, stateDirectory), "en");
    const output: string[] = [];
    try {
      expect(await runDoctorCommand(gateway, "en", (line) => output.push(line))).toBe(true);
      expect(output).toContain("Worktree Control is ready.");
      expect(output.some((line) => line.includes("registered projects: 0"))).toBe(true);
    } finally {
      await gateway.close();
    }
  });

  it("reads the overview through a running controller access record", async () => {
    const dataDirectory = temporaryDirectory("worktree-control-cli-online-data-");
    const stateDirectory = temporaryDirectory("worktree-control-cli-online-state-");
    const paths = resolveAppPaths(dataDirectory, stateDirectory);
    const requests: Array<{ method: string | undefined; url: string | undefined; token: string | undefined }> = [];
    const server = createServer((request, response) => {
      requests.push({ method: request.method, url: request.url, token: request.headers["x-worktree-control-token"] as string | undefined });
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ projects: [] }));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const localEndpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const recordedEndpoint = `http://192.0.2.1:${(server.address() as AddressInfo).port}`;
    writeServiceAccess(paths.serviceAccessPath, {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      version: "0.0.1",
      dashboardEndpoint: recordedEndpoint,
      localDashboardEndpoint: localEndpoint,
      publicDashboardEndpoint: "https://switcher.example.test",
      mcpEndpoint: null,
      accessUrl: "https://switcher.example.test/#token=controller-token",
      logDirectory: paths.logDirectory,
    });

    const gateway = await openProjectGateway(paths, "en");
    try {
      expect(gateway.mode).toBe("controller");
      expect((await gateway.dashboard()).projects).toEqual([]);
      expect(requests).toEqual([
        { method: "GET", url: "/api/dashboard", token: "controller-token" },
      ]);
    } finally {
      await gateway.close();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("reports controller transport failures separately from invalid access records", async () => {
    const dataDirectory = temporaryDirectory("worktree-control-cli-transport-data-");
    const stateDirectory = temporaryDirectory("worktree-control-cli-transport-state-");
    const paths = resolveAppPaths(dataDirectory, stateDirectory);
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    writeServiceAccess(paths.serviceAccessPath, {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      version: "0.0.1",
      dashboardEndpoint: endpoint,
      mcpEndpoint: null,
      accessUrl: `${endpoint}/#token=controller-token`,
      logDirectory: paths.logDirectory,
    });

    const gateway = await openProjectGateway(paths, "en");
    try {
      const failure = await gateway.dashboard().then(() => null, (error: Error) => error);
      expect(failure?.message).toContain(`Could not connect to the controller at ${endpoint}`);
      expect(failure?.message).toContain("ECONNREFUSED");
      expect(failure?.message).not.toContain("access record");
    } finally {
      await gateway.close();
    }
  });

  it("reaches an open-mode controller without any credential", async () => {
    const dataDirectory = temporaryDirectory("worktree-control-cli-open-data-");
    const stateDirectory = temporaryDirectory("worktree-control-cli-open-state-");
    const paths = resolveAppPaths(dataDirectory, stateDirectory);
    const seen: Array<string | undefined> = [];
    const server = createServer((request, response) => {
      seen.push(request.headers["x-worktree-control-token"] as string | undefined);
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ projects: [] }));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    writeServiceAccess(paths.serviceAccessPath, {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      version: "0.0.1",
      dashboardEndpoint: endpoint,
      mcpEndpoint: null,
      accessUrl: `${endpoint}/`,
      logDirectory: paths.logDirectory,
      authenticationMode: "open",
    });
    const previous = process.env.WORKTREE_CONTROL_TOKEN;
    delete process.env.WORKTREE_CONTROL_TOKEN;
    const gateway = await openProjectGateway(paths, "en");
    try {
      expect((await gateway.dashboard()).projects).toEqual([]);
      expect(seen).toEqual([undefined]);
    } finally {
      await gateway.close();
      if (previous !== undefined) process.env.WORKTREE_CONTROL_TOKEN = previous;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("directs agents to MCP when the token-mode controller requires a credential", async () => {
    const dataDirectory = temporaryDirectory("worktree-control-cli-token-data-");
    const stateDirectory = temporaryDirectory("worktree-control-cli-token-state-");
    const paths = resolveAppPaths(dataDirectory, stateDirectory);
    writeServiceAccess(paths.serviceAccessPath, {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      version: "0.0.1",
      dashboardEndpoint: "http://127.0.0.1:1",
      mcpEndpoint: null,
      accessUrl: "http://127.0.0.1:1/",
      logDirectory: paths.logDirectory,
      authenticationMode: "token",
    });
    const previous = process.env.WORKTREE_CONTROL_TOKEN;
    delete process.env.WORKTREE_CONTROL_TOKEN;
    try {
      await expect(openProjectGateway(paths, "en")).rejects.toThrow(/Set WORKTREE_CONTROL_TOKEN.*worktree-control MCP server.*Never ask the user/);
    } finally {
      if (previous !== undefined) process.env.WORKTREE_CONTROL_TOKEN = previous;
    }
  });

  it("reads the overview of a better-auth controller through its admin socket", async () => {
    const dataDirectory = temporaryDirectory("worktree-control-cli-account-data-");
    const stateDirectory = temporaryDirectory("worktree-control-cli-account-state-");
    const paths = resolveAppPaths(dataDirectory, stateDirectory);
    const requests: unknown[] = [];
    const socket = await listenAdminSocket(paths.adminSocketPath, (body) => {
      requests.push(body);
      return { projects: [] };
    });
    writeServiceAccess(paths.serviceAccessPath, {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      version: "0.0.1",
      dashboardEndpoint: "http://127.0.0.1:1",
      mcpEndpoint: null,
      accessUrl: "http://127.0.0.1:1/",
      logDirectory: paths.logDirectory,
      authenticationMode: "better-auth",
    });
    const previous = process.env.WORKTREE_CONTROL_TOKEN;
    delete process.env.WORKTREE_CONTROL_TOKEN;
    const gateway = await openProjectGateway(paths, "en");
    try {
      expect(gateway.mode).toBe("controller");
      expect((await gateway.dashboard()).projects).toEqual([]);
      expect(requests).toEqual([
        { command: "project", action: "dashboard" },
      ]);
    } finally {
      await gateway.close();
      await socket.close();
      if (previous !== undefined) process.env.WORKTREE_CONTROL_TOKEN = previous;
    }
  });

  it("localizes socket overview errors like the HTTP dashboard", async () => {
    const dataDirectory = temporaryDirectory("worktree-control-cli-locale-data-");
    const stateDirectory = temporaryDirectory("worktree-control-cli-locale-state-");
    const paths = resolveAppPaths(dataDirectory, stateDirectory);
    const polish = "Nie udało się potwierdzić stanu co najmniej jednego worktree. Przyjęto bezpiecznie, że zawiera zmiany.";
    const socket = await listenAdminSocket(paths.adminSocketPath, () => ({
      projects: [{
        project: { id: "project-1", name: "Fixture", repositoryPath: "/srv/fixture", port: 3100, launchPreset: "node", selectedWorktreePath: null },
        runtime: { phase: "stopped", error: null },
        discoveryError: polish,
      }],
    }));
    writeServiceAccess(paths.serviceAccessPath, {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      version: "0.0.1",
      dashboardEndpoint: "http://127.0.0.1:1",
      mcpEndpoint: null,
      accessUrl: "http://127.0.0.1:1/",
      logDirectory: paths.logDirectory,
      authenticationMode: "better-auth",
    });
    const previous = process.env.WORKTREE_CONTROL_TOKEN;
    delete process.env.WORKTREE_CONTROL_TOKEN;
    const gateway = await openProjectGateway(paths, "en");
    try {
      // The overview that doctor reads is localized by the gateway itself.
      const [entry] = (await gateway.dashboard()).projects;
      expect(entry!.discoveryError)
        .toBe("The status of at least one worktree could not be confirmed. It is conservatively treated as having changes.");
      expect(entry!.runtime.error).toBeNull();
    } finally {
      await gateway.close();
      await socket.close();
      if (previous !== undefined) process.env.WORKTREE_CONTROL_TOKEN = previous;
    }
  });

  it("explains a missing admin socket instead of an invalid access record", async () => {
    const dataDirectory = temporaryDirectory("worktree-control-cli-nosocket-data-");
    const stateDirectory = temporaryDirectory("worktree-control-cli-nosocket-state-");
    const paths = resolveAppPaths(dataDirectory, stateDirectory);
    writeServiceAccess(paths.serviceAccessPath, {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      version: "0.0.1",
      dashboardEndpoint: "http://127.0.0.1:1",
      mcpEndpoint: null,
      accessUrl: "http://127.0.0.1:1/",
      logDirectory: paths.logDirectory,
      authenticationMode: "better-auth",
    });
    const previous = process.env.WORKTREE_CONTROL_TOKEN;
    delete process.env.WORKTREE_CONTROL_TOKEN;
    const gateway = await openProjectGateway(paths, "en");
    try {
      const failure = await gateway.dashboard().then(() => null, (error: Error) => error);
      expect(failure?.message).toContain(`without an admin socket at ${paths.adminSocketPath}`);
      expect(failure?.message).not.toContain("access record");
    } finally {
      await gateway.close();
      if (previous !== undefined) process.env.WORKTREE_CONTROL_TOKEN = previous;
    }
  });

  it("refuses offline database access through a typed live-controller lock", async () => {
    const dataDirectory = temporaryDirectory("worktree-control-cli-lock-data-");
    const stateDirectory = temporaryDirectory("worktree-control-cli-lock-state-");
    const paths = resolveAppPaths(dataDirectory, stateDirectory);
    const lock = acquireControllerLock(paths.controllerLockPath);
    try {
      await expect(openProjectGateway(paths, "pl")).rejects.toThrow("brakuje prawidłowego rekordu dostępu");
    } finally {
      lock.release();
    }
  });

  it("selects the first free unconfigured port", async () => {
    const checked: number[] = [];
    const port = await findAvailablePort(new Set([3000]), async (candidate) => {
      checked.push(candidate);
      return candidate === 3002;
    });
    expect(port).toBe(3002);
    expect(checked).toEqual([3001, 3002]);
  });
});
