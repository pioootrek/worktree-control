import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { acquireControllerLock } from "../server/controller-lock";
import { resolveAppPaths } from "../server/paths";
import { runAuthCommand } from "./auth-management";
import { AGENT_TOKEN_PLACEHOLDER, INSTALLATION_TOKEN_PLACEHOLDER, mcpClientConfiguration, mcpConfigToken } from "./mcp-config";
import { writeServiceAccess } from "./service-access";

const directories: string[] = [];
function paths() {
  const root = mkdtempSync(join(tmpdir(), "worktree-control-mcp-config-"));
  directories.push(root);
  return resolveAppPaths(join(root, "data"), join(root, "state"));
}
afterEach(() => {
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const url = "http://127.0.0.1:47999/mcp/operations";
const bearer = (token: string) => ({ url, headers: { Authorization: `Bearer ${token}` } });

describe("MCP client configuration", () => {
  it("prints the operations endpoint with a placeholder in token mode, whatever token is in the environment, and no header in open mode", async () => {
    const appPaths = paths();
    expect(await mcpClientConfiguration(appPaths, 47999)).toEqual(bearer(INSTALLATION_TOKEN_PLACEHOLDER));
    expect(INSTALLATION_TOKEN_PLACEHOLDER).toBe("<installation token>");

    const output: string[] = [];
    await runAuthCommand(["token", "generate"], appPaths, { write: (line) => output.push(line) });
    const { token } = JSON.parse(output[0]!) as { token: string };
    const credentialFile = join(appPaths.dataDirectory, "mcp-token");
    writeFileSync(credentialFile, "old-credential\n", { mode: 0o600 });
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      for (const name of [null, "WORKTREE_CONTROL_TOKEN", "WORKTREE_SWITCHER_TOKEN"]) {
        if (name) vi.stubEnv(name, token);
        expect(await mcpClientConfiguration(appPaths, 47999)).toEqual(bearer(INSTALLATION_TOKEN_PLACEHOLDER));
      }
      await runAuthCommand(["mode", "set", "open"], appPaths, { write: () => undefined });
      expect(await mcpClientConfiguration(appPaths, 47999)).toEqual({ url });
      expect(stderr).not.toHaveBeenCalled();
    } finally { stderr.mockRestore(); }
    // The credential file of an earlier version is the operator's to remove.
    expect(readFileSync(credentialFile, "utf8")).toBe("old-credential\n");
  });

  it("asks the running controller's admin socket and never its access record", async () => {
    const appPaths = paths();
    writeServiceAccess(appPaths.serviceAccessPath, {
      pid: process.pid, startedAt: "2026-09-26T12:00:00.000Z", version: "test", dashboardEndpoint: "http://127.0.0.1:47831", mcpEndpoint: null,
      accessUrl: "http://127.0.0.1:47831/?session=s#token=pairing-secret", logDirectory: "/logs", authenticationMode: "open",
    });
    // Without the lock no controller runs, whatever process the recorded PID names now.
    expect(await mcpConfigToken(appPaths)).toBe(INSTALLATION_TOKEN_PLACEHOLDER);
    rmSync(appPaths.dataDirectory, { recursive: true, force: true });
    const lock = acquireControllerLock(appPaths.controllerLockPath);
    try {
      const status = (mode: unknown, locale: "en" | "pl" = "en") => ({ locale, requestStatus: async () => ({ mode, token: null, generation: 1 }) });
      expect(await mcpConfigToken(appPaths, status("token"))).toBe(INSTALLATION_TOKEN_PLACEHOLDER);
      expect(await mcpConfigToken(appPaths, status("open"))).toBeNull();
      expect(await mcpConfigToken(appPaths, status("better-auth"))).toBe(AGENT_TOKEN_PLACEHOLDER);
      expect(AGENT_TOKEN_PLACEHOLDER).toContain("worktree-control account token-issue");
      for (const mode of ["legacy", "future"]) {
        await expect(mcpConfigToken(appPaths, status(mode))).rejects.toThrow(/does not support.*worktree-control upgrade inspect/);
        await expect(mcpConfigToken(appPaths, status(mode, "pl"))).rejects.toThrow(/nie obsługuje.*worktree-control upgrade inspect/);
      }
      for (const unknown of [status(undefined), { locale: "en" as const, requestStatus: async () => { throw new Error("ENOENT pairing-secret"); } }, { locale: "en" as const }]) {
        await expect(mcpConfigToken(appPaths, unknown)).rejects.toThrow(`The controller is running (PID ${process.pid}) but does not report its authentication mode`);
      }
      expect(existsSync(appPaths.databasePath)).toBe(false);
    } finally {
      lock.release();
    }
  });

  it("matches the endpoint the MCP Registry descriptor names", async () => {
    const descriptor = JSON.parse(readFileSync(resolve("server.json"), "utf8")) as { packages: Array<{ transport: { url: string } }> };
    const { url: printed } = await mcpClientConfiguration(paths(), 47832);
    expect(descriptor.packages.map(({ transport }) => transport.url.replace("{--mcp-port}", "47832"))).toEqual([printed]);
  });
});
