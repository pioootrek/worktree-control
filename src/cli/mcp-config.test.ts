import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { acquireControllerLock } from "../server/controller-lock";
import { resolveAppPaths } from "../server/paths";
import { runAuthCommand } from "./auth-management";
import { AGENT_TOKEN_PLACEHOLDER, INSTALLATION_TOKEN_PLACEHOLDER, mcpClientConfiguration, mcpConfigToken } from "./mcp-config";
import { controllerAccessToken, writeServiceAccess, type ServiceAccessRecord } from "./service-access";

const directories: string[] = [];
function paths() {
  const root = mkdtempSync(join(tmpdir(), "worktree-control-mcp-config-"));
  directories.push(root);
  return resolveAppPaths(join(root, "data"), join(root, "state"));
}
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

const record = (overrides: Partial<ServiceAccessRecord> = {}): ServiceAccessRecord => ({
  pid: 4242, startedAt: "2026-09-26T12:00:00.000Z", version: "test", dashboardEndpoint: "http://127.0.0.1:47831",
  mcpEndpoint: "http://127.0.0.1:47832/mcp/operations", accessUrl: "http://127.0.0.1:47831/?session=s#token=pairing", logDirectory: "/logs",
  ...overrides,
});

const url = "http://127.0.0.1:47999/mcp/operations";
const bearer = (token: string) => ({ url, headers: { Authorization: `Bearer ${token}` } });

describe("MCP configuration and controller access tokens", () => {
  it("prints the operations endpoint with the installation token of a stopped token-mode installation, and no header in open mode", async () => {
    const appPaths = paths();
    expect(await mcpClientConfiguration(appPaths, 47999, { environment: {} })).toEqual(bearer(INSTALLATION_TOKEN_PLACEHOLDER));

    const output: string[] = [];
    await runAuthCommand(["token", "generate"], appPaths, { write: (line) => output.push(line) });
    const { token } = JSON.parse(output[0]!) as { token: string };
    expect(await mcpClientConfiguration(appPaths, 47999, { environment: {} })).toEqual(bearer(INSTALLATION_TOKEN_PLACEHOLDER));
    expect(await mcpClientConfiguration(appPaths, 47999, { environment: { WORKTREE_CONTROL_TOKEN: token } })).toEqual(bearer(token));
    expect(await mcpClientConfiguration(appPaths, 47999, { environment: { WORKTREE_SWITCHER_TOKEN: token } })).toEqual(bearer(token));
    // Only an installation token opens the endpoint in token mode.
    expect(await mcpConfigToken(appPaths, { environment: { WORKTREE_CONTROL_TOKEN: "wts_agent" } })).toBe(INSTALLATION_TOKEN_PLACEHOLDER);

    await runAuthCommand(["mode", "set", "open"], appPaths, { write: () => undefined });
    for (const environment of [{}, { WORKTREE_CONTROL_TOKEN: token }]) expect(await mcpClientConfiguration(appPaths, 47999, { environment })).toEqual({ url });
    expect(existsSync(appPaths.mcpTokenPath)).toBe(false);
  });

  it("names the command that issues an agent's own token with accounts and never prints a supplied installation token", async () => {
    const appPaths = paths();
    writeServiceAccess(appPaths.serviceAccessPath, record({ authenticationMode: "better-auth" }));
    for (const environment of [{}, { WORKTREE_CONTROL_TOKEN: "wsi_supplied" }]) {
      expect(await mcpClientConfiguration(appPaths, 47999, { environment, processExists: () => true })).toEqual(bearer(AGENT_TOKEN_PLACEHOLDER));
    }
    expect(AGENT_TOKEN_PLACEHOLDER).toContain("worktree-control account token-issue");
  });

  it("refuses legacy mode with the command that changes it, whatever is supplied", async () => {
    const appPaths = paths();
    // A record without a mode was written before modes existed, by a legacy controller.
    for (const overrides of [{}, { authenticationMode: "legacy" }]) {
      writeServiceAccess(appPaths.serviceAccessPath, record(overrides));
      const refused = (locale: "en" | "pl") => mcpClientConfiguration(appPaths, 47999, { environment: { WORKTREE_CONTROL_TOKEN: "wsi_supplied" }, processExists: () => true, locale })
        .then(() => "", (error: Error) => error.message);
      expect(await refused("en")).toContain("No MCP endpoint serves legacy mode");
      for (const locale of ["en", "pl"] as const) {
        expect(await refused(locale)).toContain("worktree-control auth mode set <open|token|better-auth>");
        expect(await refused(locale)).not.toContain("wsi_");
      }
    }
    expect(existsSync(appPaths.mcpTokenPath)).toBe(false);
  });

  it("reads the mode of a running service from its access record without opening the database", async () => {
    const appPaths = paths();
    const lock = acquireControllerLock(appPaths.controllerLockPath);
    try {
      writeServiceAccess(appPaths.serviceAccessPath, record({ authenticationMode: "token" }));
      expect(await mcpConfigToken(appPaths, { environment: {}, processExists: () => true })).toBe(INSTALLATION_TOKEN_PLACEHOLDER);
      writeServiceAccess(appPaths.serviceAccessPath, record({ authenticationMode: "open" }));
      expect(await mcpConfigToken(appPaths, { environment: {}, processExists: () => true })).toBeNull();
    } finally {
      lock.release();
    }
  });

  it("asks a foreground controller's admin socket instead of guessing", async () => {
    const appPaths = paths();
    const lock = acquireControllerLock(appPaths.controllerLockPath);
    try {
      const status = (mode: string) => ({ environment: {}, requestStatus: async () => ({ mode, token: null, generation: 1 }) });
      expect(await mcpConfigToken(appPaths, status("token"))).toBe(INSTALLATION_TOKEN_PLACEHOLDER);
      expect(await mcpConfigToken(appPaths, status("open"))).toBeNull();
      expect(await mcpConfigToken(appPaths, status("better-auth"))).toBe(AGENT_TOKEN_PLACEHOLDER);
      await expect(mcpConfigToken(appPaths, { ...status("legacy"), locale: "en" })).rejects.toThrow("No MCP endpoint serves legacy mode");
      await expect(mcpConfigToken(appPaths, status("future"))).rejects.toThrow("MCP credential is unknown");
      await expect(mcpConfigToken(appPaths, { environment: {}, requestStatus: async () => { throw new Error("ENOENT"); } }))
        .rejects.toThrow("MCP credential is unknown");
    } finally {
      lock.release();
    }
  });

  it("prefers WORKTREE_CONTROL_TOKEN over the pairing token of the access URL", () => {
    expect(controllerAccessToken(record(), {})).toBe("pairing");
    expect(controllerAccessToken(record(), { WORKTREE_CONTROL_TOKEN: "wsi_x" })).toBe("wsi_x");
    expect(controllerAccessToken(record(), { WORKTREE_SWITCHER_TOKEN: "wsi_legacy" })).toBe("wsi_legacy");
    expect(controllerAccessToken(record(), { WORKTREE_CONTROL_TOKEN: "wsi_x", WORKTREE_SWITCHER_TOKEN: "wsi_legacy" })).toBe("wsi_x");
    expect(controllerAccessToken(record({ accessUrl: "http://127.0.0.1:47831/" }), {})).toBeNull();
  });
});
