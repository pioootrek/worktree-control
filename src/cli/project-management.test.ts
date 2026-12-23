// test-tier: heavy (git repositories, network listeners)
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { listenAdminSocket } from "../server/admin-socket";
import { acquireControllerLock } from "../server/controller-lock";
import { type AppPaths, resolveAppPaths } from "../server/paths";
import { SqliteStateStore } from "../server/sqlite-store";
import { findAvailablePort, openProjectGateway, PROJECT_USAGE, type ProjectGateway, REMOVED_PROJECT_ACTIONS, runDoctorCommand, runProjectCommand } from "./project-management";
import { writeServiceAccess } from "./service-access";

const directories: string[] = [];

function temporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

function createNodeRepository(withDevScript = true): string {
  const repository = temporaryDirectory("worktree-control-cli-repo-");
  execFileSync("git", ["init", "--quiet", repository]);
  writeFileSync(join(repository, "package.json"), JSON.stringify({
    name: "fixture-app",
    scripts: withDevScript ? { dev: "next dev" } : {},
    dependencies: { next: "16.3.3" },
  }));
  return repository;
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/**
 * Test setup only: a registration written through the store, because no `project` action
 * registers one any more (`projects create` and `projects attach` run the shared operations).
 */
function seedRegistration(paths: AppPaths, repository: string, port: number): string {
  const store = new SqliteStateStore(paths.databasePath);
  try {
    const project = store.addProject({ name: "Fixture", repositoryPath: repository, port, executable: "", args: [], launchPreset: "none" });
    store.setSelectedWorktree(project.id, repository);
    return project.id;
  } finally { store.close(); }
}

/** A gateway that fails the test on any call: the removed actions must be refused before it is used. */
function untouchedGateway(): ProjectGateway {
  const touched = () => { throw new Error("The gateway was used."); };
  return { mode: "offline", dashboard: touched, configureGodotWeb: touched, rebuildWebExport: touched, close: async () => undefined };
}

describe("project management CLI", () => {
  it("refuses the removed list, add and remove before the gateway is used, naming the replacement (D3-1e, D3-3b)", async () => {
    const output: string[] = [];
    const write = (line: string) => output.push(line);
    for (const args of [["list"], ["list", "--json"], [], ["unknown"]]) {
      await expect(runProjectCommand(args, untouchedGateway(), "en", { write }), args.join(" ")).rejects.toThrow(PROJECT_USAGE);
    }
    for (const args of [["add", "/srv/app"], ["add", "/srv/app", "--name", "App", "--port", "3001", "--preset", "node"], ["add"]]) {
      await expect(runProjectCommand(args, untouchedGateway(), "pl", { write }), args.join(" ")).rejects.toThrow(REMOVED_PROJECT_ACTIONS.add);
    }
    for (const args of [["remove", "project-1"], ["remove"]]) {
      await expect(runProjectCommand(args, untouchedGateway(), "en", { write }), args.join(" ")).rejects.toThrow(REMOVED_PROJECT_ACTIONS.remove);
    }
    expect(output).toEqual([]);
  });

  it("keeps an offline gateway without registration writes", async () => {
    const paths = resolveAppPaths(temporaryDirectory("worktree-control-cli-data-"), temporaryDirectory("worktree-control-cli-state-"));
    const gateway = await openProjectGateway(paths, "en");
    try {
      expect(gateway.mode).toBe("offline");
      expect((await gateway.dashboard()).projects).toEqual([]);
      expect("addProject" in gateway).toBe(false);
      expect("removeProject" in gateway).toBe(false);
    } finally {
      await gateway.close();
    }
  });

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

  it("routes project commands through a running controller access record", async () => {
    const dataDirectory = temporaryDirectory("worktree-control-cli-online-data-");
    const stateDirectory = temporaryDirectory("worktree-control-cli-online-state-");
    const paths = resolveAppPaths(dataDirectory, stateDirectory);
    const requests: Array<{ method: string | undefined; url: string | undefined; token: string | undefined }> = [];
    const server = createServer((request, response) => {
      requests.push({ method: request.method, url: request.url, token: request.headers["x-worktree-control-token"] as string | undefined });
      response.setHeader("Content-Type", "application/json");
      if (request.method === "GET") {
        response.end(JSON.stringify({ projects: [], capacity: { enabled: false, limit: 2, used: 0, available: null, holders: [] } }));
      } else if (request.url?.endsWith("/rebuild")) {
        response.end(JSON.stringify({ webExport: { state: "queued" } }));
      } else {
        response.end(JSON.stringify({ project: { id: "project-1", name: "Remote App", launchPreset: "none" } }));
      }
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
      // The removed actions send no request.
      for (const args of [["list"], ["add", join(dataDirectory, "remote-app"), "--port", "3105"], ["remove", "project-1"]]) {
        await expect(runProjectCommand(args, gateway, "en", { write: () => undefined }), args.join(" ")).rejects.toThrow();
      }
      expect(requests).toEqual([]);
      const output: string[] = [];
      await runProjectCommand(["godot-web", "project-1", "--disable"], gateway, "en", { write: (line) => output.push(line) });
      await runProjectCommand(["rebuild-web", "project-1"], gateway, "en", { write: (line) => output.push(line) });
      expect((await gateway.dashboard()).projects).toEqual([]);
      expect(requests).toEqual([
        { method: "POST", url: "/api/projects/project-1/godot-web", token: "controller-token" },
        { method: "POST", url: "/api/projects/project-1/godot-web/rebuild", token: "controller-token" },
        { method: "GET", url: "/api/dashboard", token: "controller-token" },
      ]);
      expect(output).toEqual(["Saved the Godot Web configuration of Remote App; preset: none.", "Web export requested; state: queued."]);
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

  it("manages projects of a better-auth controller through its admin socket", async () => {
    const dataDirectory = temporaryDirectory("worktree-control-cli-account-data-");
    const stateDirectory = temporaryDirectory("worktree-control-cli-account-state-");
    const paths = resolveAppPaths(dataDirectory, stateDirectory);
    const requests: unknown[] = [];
    const socket = await listenAdminSocket(paths.adminSocketPath, (body) => {
      requests.push(body);
      const action = (body as { action?: string }).action;
      if (action === "dashboard") return { projects: [] };
      if (action === "configure-godot-web") return { project: { id: "project-1", name: "Fixture", launchPreset: "none" } };
      if (action === "rebuild-web-export") return { webExport: { state: "queued" } };
      throw new Error("Unexpected request.");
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
      // The removed actions send nothing over the socket: no add or remove request exists.
      for (const args of [["list", "--json"], ["add", join(dataDirectory, "fixture-repo"), "--name", "Fixture", "--port", "3105"], ["remove", "project-1"]]) {
        await expect(runProjectCommand(args, gateway, "en", { write: () => undefined }), args.join(" ")).rejects.toThrow();
      }
      expect(requests).toEqual([]);
      await runProjectCommand(["godot-web", "project-1", "--disable"], gateway, "en", { write: () => undefined });
      await runProjectCommand(["rebuild-web", "project-1"], gateway, "en", { write: () => undefined });
      expect((await gateway.dashboard()).projects).toEqual([]);
      expect(requests).toEqual([
        { command: "project", action: "configure-godot-web", projectId: "project-1", config: null },
        { command: "project", action: "rebuild-web-export", projectId: "project-1" },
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

describe("Godot Web project CLI", () => {
  it("configures godot-web from a config file, disables and re-enables it offline", async () => {
    const repository = temporaryDirectory("wtc-cli-godot-web-");
    execFileSync("git", ["init", "--quiet", repository]);
    writeFileSync(join(repository, "project.godot"), "config_version=5\n");
    const config = join(temporaryDirectory("wtc-cli-godot-config-"), "godot-web.json");
    writeFileSync(config, JSON.stringify({ exporter: { kind: "command", command: ["bash", "scripts/project.sh", "export-web"], outputDirectory: "exports/web" }, liveReload: false }));
    const paths = resolveAppPaths(temporaryDirectory("wtc-cli-data-"), temporaryDirectory("wtc-cli-state-"));
    const projectId = seedRegistration(paths, repository, 3211);
    const gateway = await openProjectGateway(paths, "en"); const output: string[] = [];
    try {
      await runProjectCommand(["godot-web", projectId, "--config", config], gateway, "en", { write: line => output.push(line) });
      const [snapshot] = (await gateway.dashboard()).projects;
      expect(snapshot.project).toMatchObject({ launchPreset: "godot-web", godotWeb: { exporter: { kind: "command", outputDirectory: "exports/web" }, liveReload: false } });
      expect(snapshot.project.args).toEqual(expect.arrayContaining(["--root", "--worktree-key", "--live-reload", "0"]));
      expect(snapshot.project.args.join(" ")).toContain(join(paths.stateDirectory, "godot-web", projectId, "public"));
      // The offline gateway still returns the full service snapshot behind the narrower overview type.
      expect(snapshot).not.toHaveProperty("reservation");
      expect((snapshot as { webExport?: unknown }).webExport).toBeNull();
      await runProjectCommand(["godot-web", projectId, "--disable"], gateway, "en", { write: line => output.push(line) });
      expect((await gateway.dashboard()).projects[0].project).toMatchObject({ launchPreset: "none", godotWeb: null, executable: "", args: [] });
      await runProjectCommand(["godot-web", projectId, "--config", config], gateway, "en", { write: line => output.push(line) });
      expect((await gateway.dashboard()).projects[0].project.launchPreset).toBe("godot-web");
      await expect(runProjectCommand(["godot-web", projectId], gateway, "en", { write: () => undefined })).rejects.toThrow(/Usage: worktree-control project godot-web/);
      await expect(runProjectCommand(["rebuild-web", projectId], gateway, "en", { write: () => undefined })).rejects.toThrow(/Start the Godot Web server/);
      expect(output).toEqual([
        "Saved the Godot Web configuration of Fixture; preset: godot-web.",
        "Saved the Godot Web configuration of Fixture; preset: none.",
        "Saved the Godot Web configuration of Fixture; preset: godot-web.",
      ]);
    } finally { await gateway.close(); }
  });

  it("refuses godot-web when the worktree has no project.godot", async () => {
    const repository = createNodeRepository();
    const config = join(temporaryDirectory("wtc-cli-godot-config-"), "godot-web.json");
    writeFileSync(config, JSON.stringify({ exporter: { kind: "command", command: ["bash", "scripts/project.sh", "export-web"], outputDirectory: "exports/web" } }));
    const paths = resolveAppPaths(temporaryDirectory("wtc-cli-data-"), temporaryDirectory("wtc-cli-state-"));
    const projectId = seedRegistration(paths, repository, 3212);
    const gateway = await openProjectGateway(paths, "en");
    try {
      await expect(runProjectCommand(["godot-web", projectId, "--config", config], gateway, "en", { write: () => undefined }))
        .rejects.toThrow(/project.godot/);
      expect((await gateway.dashboard()).projects[0].project).toMatchObject({ launchPreset: "none", godotWeb: null });
    } finally { await gateway.close(); }
  });
});
