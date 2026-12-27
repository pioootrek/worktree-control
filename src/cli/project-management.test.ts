// test-tier: heavy (network listeners)
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { acquireControllerLock } from "../server/controller-lock";
import { resolveAppPaths, type AppPaths } from "../server/paths";
import { SqliteStateStore } from "../server/sqlite-store";
import { findAvailablePort, runDoctorCommand } from "./project-management";
import { writeServiceAccess, type ServiceAccessRecord } from "./service-access";
import { addRegistration } from "../../tests/support/stored-state";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function fixture(): AppPaths {
  const root = mkdtempSync(join(tmpdir(), "worktree-control-cli-doctor-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  vi.stubEnv("WORKTREE_CONTROL_TOKEN", undefined);
  vi.stubEnv("WORKTREE_SWITCHER_TOKEN", undefined);
  return resolveAppPaths(join(root, "data"), join(root, "state"));
}

function recordAccess(paths: AppPaths, endpoint: string, record: Partial<ServiceAccessRecord> = {}): void {
  writeServiceAccess(paths.serviceAccessPath, {
    pid: process.pid, startedAt: new Date().toISOString(), version: "0.0.1", dashboardEndpoint: endpoint,
    mcpEndpoint: null, accessUrl: `${endpoint}/`, logDirectory: paths.logDirectory, ...record,
  });
}

type Answer = (operation: string, input: Record<string, unknown>) => unknown;
interface Request { operation: string; input: unknown; authorization: string | undefined }

/** A controller that answers the project reads; an answer with `error` is sent with its status. */
async function controller(answer: Answer, listen: (server: Server, ready: () => void) => void): Promise<{ requests: Request[]; server: Server }> {
  const requests: Request[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const operation = request.url!.replace("/api/operations/", ""), input = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      requests.push({ operation, input, authorization: request.headers.authorization });
      const body = answer(operation, input) as { error?: { status: number } };
      response.writeHead(body.error?.status ?? 200, { "Content-Type": "application/json" });
      response.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); listen(server, resolve); });
  cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  return { requests, server };
}
const overHttp = (answer: Answer) => controller(answer, (server, ready) => server.listen(0, "127.0.0.1", ready));
const overSocket = (paths: AppPaths, answer: Answer) => {
  mkdirSync(dirname(paths.adminSocketPath), { recursive: true, mode: 0o700 });
  return controller(answer, (server, ready) => server.listen(paths.adminSocketPath, ready));
};
const endpointOf = (server: Server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const registration = (registrationId: string) => ({ registrationId, name: `app ${registrationId}`, port: 4100, phase: "stopped", worktreePath: null, claim: "none", mappingVersion: 1 });
const parentless = (registrationId: string) => ({ projectId: null, name: `app ${registrationId}`, status: null, registrationsTruncated: false,
  registrations: [{ ...registration(registrationId), selectedWorktreePath: null, startedAt: null, managedServer: true, failure: null, repositoryPath: "/repo" }] });
const project = (projectId: string, registrations: unknown[], registrationsTruncated = false) => ({ projectId, name: projectId, status: "active", registrations, registrationsTruncated });
const discovered = (registrationId: unknown, discovery = "complete") => ({ projectId: null, registrationsTruncated: false,
  registrations: [{ registrationId, discovery, worktrees: [], worktreesTruncated: false }] });
const empty: Answer = () => ({ items: [], nextCursor: null });

async function doctor(paths: AppPaths, locale: "en" | "pl" = "en"): Promise<{ healthy: boolean; lines: string[] }> {
  const lines: string[] = [];
  const healthy = await runDoctorCommand(paths, locale, (line) => lines.push(line));
  return { healthy, lines };
}

describe("doctor", () => {
  it("reports a healthy fresh installation and releases the lock", async () => {
    const paths = fixture();
    const { healthy, lines } = await doctor(paths);
    expect(healthy).toBe(true);
    expect(lines).toContain("OK  Application state (offline); registered projects: 0");
    expect(lines.at(-1)).toBe("Worktree Control is ready.");
    acquireControllerLock(paths.controllerLockPath).release();
  });

  it("offline, reports a registered repository that Git cannot read", async () => {
    const paths = fixture();
    const store = new SqliteStateStore(paths.databasePath);
    addRegistration(store, { name: "gone", repositoryPath: join(paths.dataDirectory, "missing-repository"), port: 7411, executable: "node", args: ["server.js"] });
    store.close();
    const { healthy, lines } = await doctor(paths);
    expect(healthy).toBe(false);
    expect(lines).toContain("OK  Application state (offline); registered projects: 1");
    expect(lines).toContain("FAIL  gone: The worktrees of the repository could not be listed.");
    expect(lines.at(-1)).toBe("Worktree Control needs the reported problems fixed.");
  });

  it("reads every registration of a running controller over HTTP with its token, past both pages", async () => {
    const paths = fixture();
    const first = Array.from({ length: 16 }, (_, index) => registration(`r-${index + 10}`));
    const refusal = { error: { category: "unavailable", status: 503, reason: "query_timed_out", retry: "retry", effect: null } };
    const { requests, server } = await overHttp((operation, input) => {
      if (operation === "project.list") {
        return input.cursor === undefined ? { items: [project("project-a", first, true)], nextCursor: "next" } : { items: [parentless("s-1"), parentless("s-2")], nextCursor: null };
      }
      if (operation === "project.status") {
        return { projectId: "project-a", name: "project-a", status: "active", revision: 1, writable: true, compact: true, registrations: [registration("r-90")], registrationsTruncated: false };
      }
      return input.registrationId === "s-2" ? refusal : discovered(input.registrationId, input.registrationId === "r-90" ? "unavailable" : input.registrationId === "s-1" ? "partial" : "complete");
    });
    recordAccess(paths, `http://192.0.2.1:${(server.address() as AddressInfo).port}`, {
      localDashboardEndpoint: endpointOf(server), publicDashboardEndpoint: "https://switcher.example.test", authenticationMode: "token",
    });
    vi.stubEnv("WORKTREE_CONTROL_TOKEN", "wsi_fixture");
    const { healthy, lines } = await doctor(paths);
    expect(healthy).toBe(false);
    expect(lines).toContain("OK  Application state (controller); registered projects: 19");
    expect(lines.filter((line) => line.startsWith("FAIL"))).toEqual([
      "FAIL  app r-90: The worktrees of the repository could not be listed.",
      "FAIL  app s-1: The status of at least one worktree could not be confirmed. It is conservatively treated as having changes.",
      "FAIL  app s-2: unavailable: query_timed_out (retry)",
    ]);
    expect(requests.slice(0, 3)).toEqual([
      { operation: "project.list", input: {}, authorization: "Bearer wsi_fixture" },
      { operation: "project.status", input: { projectId: "project-a", compact: true, afterRegistrationId: "r-25" }, authorization: "Bearer wsi_fixture" },
      { operation: "project.list", input: { cursor: "next" }, authorization: "Bearer wsi_fixture" },
    ]);
    expect(requests.slice(3).map(({ operation, input }) => [operation, input])).toEqual(
      [...first.map((entry) => entry.registrationId), "r-90", "s-1", "s-2"].map((registrationId) => ["project.worktrees", { registrationId }]));
    expect(lines.join("\n")).not.toContain("wsi_fixture");
  });

  it("reports an unreachable controller, a refusal and an unreadable answer as unreadable state", async () => {
    const paths = fixture();
    const closed = await overHttp(empty), endpoint = endpointOf(closed.server);
    await new Promise<void>((resolve) => closed.server.close(() => resolve()));
    recordAccess(paths, endpoint, { authenticationMode: "open" });
    const unreachable = await doctor(paths);
    expect(unreachable.healthy).toBe(false);
    const line = unreachable.lines.find((entry) => entry.startsWith("FAIL"));
    expect(line).toContain(`Could not connect to the controller at ${endpoint}`);
    expect(line).toContain("ECONNREFUSED");

    const refusal = { error: { category: "unauthenticated", status: 401, reason: "credential_required", retry: "reauthenticate", effect: null } };
    for (const [answer, message] of [[refusal, "unauthenticated: credential_required (reauthenticate)"], [{ projects: [] }, "unavailable: admin_invalid_response"]] as const) {
      const { server } = await overHttp(() => answer);
      recordAccess(paths, endpointOf(server), { authenticationMode: "open" });
      const { healthy, lines } = await doctor(paths);
      expect(healthy).toBe(false);
      expect(lines.find((entry) => entry.startsWith("FAIL"))).toContain(message);
    }
  });

  it("sends an open-mode controller no credential, even when one is set", async () => {
    const paths = fixture();
    const { requests, server } = await overHttp(empty);
    recordAccess(paths, endpointOf(server), { authenticationMode: "open" });
    vi.stubEnv("WORKTREE_CONTROL_TOKEN", "wsi_fixture");
    expect((await doctor(paths)).healthy).toBe(true);
    expect(requests).toEqual([{ operation: "project.list", input: {}, authorization: undefined }]);
  });

  it("directs agents to MCP when the token-mode controller requires a credential", async () => {
    const paths = fixture();
    recordAccess(paths, "http://127.0.0.1:1", { authenticationMode: "token" });
    await expect(doctor(paths)).rejects.toThrow(/Set WORKTREE_CONTROL_TOKEN.*worktree-control MCP server.*Never ask the user/);
  });

  it("reads an account-mode controller through its owner-only socket, without any account", async () => {
    const paths = fixture();
    const { requests } = await overSocket(paths, (operation, input) =>
      operation === "project.list" ? { items: [parentless("s-1")], nextCursor: null } : discovered(input.registrationId));
    recordAccess(paths, "http://127.0.0.1:1", { authenticationMode: "better-auth" });
    // An account's token in the environment is not presented either.
    vi.stubEnv("WORKTREE_CONTROL_TOKEN", "wts_fixture");
    const { healthy, lines } = await doctor(paths);
    expect(healthy).toBe(true);
    expect(lines).toContain("OK  Application state (controller); registered projects: 1");
    expect(requests).toEqual([
      { operation: "project.list", input: {}, authorization: undefined },
      { operation: "project.worktrees", input: { registrationId: "s-1" }, authorization: undefined },
    ]);
  });

  it("explains a missing admin socket instead of an invalid access record", async () => {
    const paths = fixture();
    recordAccess(paths, "http://127.0.0.1:1", { authenticationMode: "better-auth" });
    const { healthy, lines } = await doctor(paths);
    expect(healthy).toBe(false);
    const line = lines.find((entry) => entry.startsWith("FAIL"));
    expect(line).toContain(`without an admin socket at ${paths.adminSocketPath}`);
    expect(line).not.toContain("access record");
  });

  it("refuses offline database access through a typed live-controller lock", async () => {
    const paths = fixture();
    const lock = acquireControllerLock(paths.controllerLockPath);
    try {
      await expect(doctor(paths, "pl")).rejects.toThrow("brakuje prawidłowego rekordu dostępu");
    } finally {
      lock.release();
    }
  });
});

describe("findAvailablePort", () => {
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
