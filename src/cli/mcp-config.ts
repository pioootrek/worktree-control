import type { AppPaths } from "../server/paths";
import { requestAdminSocket } from "../server/admin-socket";
import { ControllerAlreadyRunningError } from "../server/controller-lock";
import { AuthenticationService } from "../server/modules/authentication";
import { SqliteStateStore } from "../server/sqlite-store";
import { systemLocale, translate, type Locale } from "../i18n/messages";
import { acquireCommandLock } from "./command-lock";
import { readServiceAccess } from "./service-access";
import { readProductEnvironment } from "../server/product-environment";

export const INSTALLATION_TOKEN_PLACEHOLDER = "<installation token: worktree-control auth token rotate>";
export const AGENT_TOKEN_PLACEHOLDER = "<the agent's own account token: worktree-control account token-issue AGENT_ACCOUNT_ID>";

export interface McpConfigDependencies {
  environment?: Readonly<Record<string, string | undefined>>;
  processExists?: (pid: number) => boolean;
  /** Authentication status of a running controller; defaults to its admin socket. */
  requestStatus?: () => Promise<unknown>;
  locale?: Locale;
}

/** The client configuration `config mcp` prints. */
export interface McpClientConfiguration {
  url: string;
  headers?: { Authorization: string };
}

/**
 * Mode of a running service from its access record, of a foreground controller from its admin
 * socket, or of a stopped controller from its database. Never guesses: a wrong guess would print a
 * credential the controller rejects.
 */
async function currentMode(paths: AppPaths, dependencies: McpConfigDependencies): Promise<string> {
  const processExists = dependencies.processExists ?? ((pid: number) => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  });
  const access = readServiceAccess(paths.serviceAccessPath);
  if (access && processExists(access.pid)) return access.authenticationMode ?? "legacy";
  let lock;
  try {
    lock = await acquireCommandLock(paths);
  } catch (error) {
    if (!(error instanceof ControllerAlreadyRunningError)) throw error;
    const requestStatus = dependencies.requestStatus ?? (() => requestAdminSocket(paths.adminSocketPath, { command: "status" }));
    const status = await requestStatus().catch(() => null) as { mode?: unknown } | null;
    if (typeof status?.mode === "string") return status.mode;
    throw new Error(`The controller is running (PID ${error.pid}) without an access record or admin socket, so its MCP credential is unknown. Restart it with this version, or stop it and run config mcp again.`);
  }
  try {
    const store = SqliteStateStore.open(paths.databasePath, lock);
    try { return new AuthenticationService(store, undefined, undefined, undefined, undefined, "offline").mode(); } finally { store.close(); }
  } finally {
    lock.release();
  }
}

/**
 * Bearer for `config mcp`, or null when open mode needs none. The raw installation token is never
 * stored, so token mode uses WORKTREE_CONTROL_TOKEN or prints a placeholder. With accounts, the
 * endpoint accepts only an agent's own token, so a supplied installation token is not printed there.
 * Legacy mode is refused: no credential opens an MCP endpoint in it.
 */
export async function mcpConfigToken(paths: AppPaths, dependencies: McpConfigDependencies = {}): Promise<string | null> {
  const mode = await currentMode(paths, dependencies);
  switch (mode) {
    case "open": return null;
    case "token": {
      const supplied = readProductEnvironment(dependencies.environment ?? process.env, "WORKTREE_CONTROL_TOKEN");
      return supplied?.startsWith("wsi_") ? supplied : INSTALLATION_TOKEN_PLACEHOLDER;
    }
    case "better-auth": return AGENT_TOKEN_PLACEHOLDER;
    case "legacy": throw new Error(translate(dependencies.locale ?? systemLocale(process.env), "cli.mcpLegacyMode"));
    default: throw new Error("The controller reports an authentication mode this version does not know, so its MCP credential is unknown. Run config mcp with the controller's own version.");
  }
}

export async function mcpClientConfiguration(paths: AppPaths, port: number, dependencies: McpConfigDependencies = {}): Promise<McpClientConfiguration> {
  const token = await mcpConfigToken(paths, dependencies);
  return {
    url: `http://127.0.0.1:${port}/mcp/operations`,
    ...(token === null ? {} : { headers: { Authorization: `Bearer ${token}` } }),
  };
}
