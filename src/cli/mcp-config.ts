import type { AppPaths } from "../server/paths";
import { requestAdminSocket } from "../server/admin-socket";
import { ControllerAlreadyRunningError } from "../server/controller-lock";
import { AuthenticationService } from "../server/modules/authentication";
import { SqliteStateStore } from "../server/sqlite-store";
import { systemLocale, translate, type Locale } from "../i18n/messages";
import { acquireCommandLock } from "./command-lock";

// Names no command: none fits every token state, and issuing a new token would invalidate the one already in use.
export const INSTALLATION_TOKEN_PLACEHOLDER = "<installation token>";
export const AGENT_TOKEN_PLACEHOLDER = "<the agent's own account token: worktree-control account token-issue AGENT_ACCOUNT_ID>";

export interface McpConfigDependencies {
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
 * Mode of a running controller from its admin socket or of a stopped one from its database; the
 * controller lock alone selects which. Never guesses: a wrong guess would name a credential the
 * controller rejects.
 */
async function currentMode(paths: AppPaths, dependencies: McpConfigDependencies, locale: Locale): Promise<string> {
  let lock;
  try {
    lock = await acquireCommandLock(paths);
  } catch (error) {
    if (!(error instanceof ControllerAlreadyRunningError)) throw error;
    const requestStatus = dependencies.requestStatus ?? (() => requestAdminSocket(paths.adminSocketPath, { command: "status" }));
    const status = await requestStatus().catch(() => null) as { mode?: unknown } | null;
    if (typeof status?.mode === "string") return status.mode;
    throw new Error(translate(locale, "cli.mcpStatusUnavailable", { pid: error.pid }));
  }
  try {
    const store = SqliteStateStore.open(paths.databasePath, lock);
    try { return new AuthenticationService(store, undefined, undefined, undefined, undefined, "offline").mode(); } finally { store.close(); }
  } finally {
    lock.release();
  }
}

/**
 * Placeholder of the bearer for `config mcp`, or null when open mode takes none. The command never
 * prints a credential: the installation token is not stored, and no environment variable is read.
 * Any other mode, the removed `legacy` included, is refused.
 */
export async function mcpConfigToken(paths: AppPaths, dependencies: McpConfigDependencies = {}): Promise<string | null> {
  const locale = dependencies.locale ?? systemLocale(process.env);
  switch (await currentMode(paths, dependencies, locale)) {
    case "open": return null;
    case "token": return INSTALLATION_TOKEN_PLACEHOLDER;
    case "better-auth": return AGENT_TOKEN_PLACEHOLDER;
    default: throw new Error(translate(locale, "cli.unsupportedMode"));
  }
}

export async function mcpClientConfiguration(paths: AppPaths, port: number, dependencies: McpConfigDependencies = {}): Promise<McpClientConfiguration> {
  const token = await mcpConfigToken(paths, dependencies);
  return {
    url: `http://127.0.0.1:${port}/mcp/operations`,
    ...(token === null ? {} : { headers: { Authorization: `Bearer ${token}` } }),
  };
}
