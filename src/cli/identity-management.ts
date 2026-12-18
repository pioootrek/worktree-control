import type { AppPaths } from "../server/paths";
import { acquireControllerLock } from "../server/controller-lock";
import { AuthenticationService } from "../server/modules/authentication";
import { SqliteStateStore } from "../server/sqlite-store";
import { cliCredential, OWNER_CREDENTIAL_REQUIRED, OWNER_CREDENTIAL_VARIABLES } from "./credentials";
import { authenticateOfflineActor } from "./offline-actor";
import { localDashboardEndpoint, readServiceAccess } from "./service-access";

export interface IdentityCommandDependencies {
  write?: (line: string) => void;
  environment?: Readonly<Record<string, string | undefined>>;
}

/**
 * The one legacy identity command that remains until Knowledge projects move
 * to the shared operations (`project.create`). The owner commands (bootstrap,
 * recovery, renewal) and the agent create, list, revoke and token-list
 * commands were removed (D3-1a): accounts are administered with `account`
 * commands in better-auth. The Knowledge grant and role commands and the
 * runtime delegation commands were removed (D3-1b): roles are administered
 * with `role` commands. The agent token issue and revoke and the runtime
 * credential issue and rotation were removed (D3-1c, rows 11.8, 11.10, 11.21
 * and 11.22): the one agent token is issued and revoked with `account`
 * commands, and worker tokens with `remote-verification`. A removed command
 * is unknown here, refused before its options are read and before any
 * endpoint, socket, lock or database is touched.
 */
const AVAILABLE_COMMANDS = "create-knowledge-project";

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`Missing value for ${name}.`);
  return value;
}

function requiredOption(args: string[], name: string): string {
  const value = option(args, name);
  if (!value) throw new Error(`Missing value for ${name}.`);
  return value;
}

/**
 * In token mode the installation token administers identity. Absence is resolved by the active
 * mode: open mode administers as the anonymous installation authority and ignores any credential.
 */
function administratorToken(dependencies: IdentityCommandDependencies): string | undefined {
  return cliCredential(dependencies.environment ?? process.env, OWNER_CREDENTIAL_VARIABLES);
}

/**
 * Better-auth has no installation authority and no owner session, so the
 * legacy command has no actor there. It is refused before any endpoint,
 * socket, lock or database is touched: never downgraded to another listener
 * or to the local operator.
 */
export const LEGACY_IDENTITY_UNAVAILABLE = "Legacy identity commands are unavailable in better-auth mode. Use the account commands of the shared operations.";

function administrationPayload(args: string[]): { action: "create-knowledge-project"; name: string } {
  return { action: "create-knowledge-project", name: requiredOption(args, "--name") };
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function runThroughController(
  payload: ReturnType<typeof administrationPayload>,
  endpoint: string,
  dependencies: IdentityCommandDependencies,
  write: (line: string) => void,
): Promise<void> {
  const token = administratorToken(dependencies);
  const response = await fetch(`${endpoint.replace(/\/$/, "")}/api/identity/admin`, {
    method: "POST",
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15_000),
  });
  const body = await response.json() as { error?: string } & Record<string, unknown>;
  if (response.status === 401 && !token) throw new Error(OWNER_CREDENTIAL_REQUIRED);
  if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
  write(JSON.stringify(body, null, 2));
}

export async function runIdentityCommand(
  args: string[],
  paths: AppPaths,
  dependencies: IdentityCommandDependencies = {},
): Promise<void> {
  if (args[0] !== AVAILABLE_COMMANDS) throw new Error(`Available identity commands: ${AVAILABLE_COMMANDS}`);
  const write = dependencies.write ?? console.log;
  // Reject malformed options before touching a service endpoint, lock or database.
  const payload = administrationPayload(args);
  const access = readServiceAccess(paths.serviceAccessPath);
  if (access && processExists(access.pid)) {
    if (access.authenticationMode === "better-auth") throw new Error(LEGACY_IDENTITY_UNAVAILABLE);
    await runThroughController(payload, localDashboardEndpoint(access), dependencies, write);
    return;
  }
  const lock = acquireControllerLock(paths.controllerLockPath);
  let store: SqliteStateStore | null = null;
  try {
    store = SqliteStateStore.open(paths.databasePath, lock);
    // The persisted mode decides offline too: holding the lock is no authority.
    if (new AuthenticationService(store, undefined, undefined, undefined, undefined, "offline").mode() === "better-auth") {
      throw new Error(LEGACY_IDENTITY_UNAVAILABLE);
    }
    const { identity, actor } = authenticateOfflineActor(store, administratorToken(dependencies), OWNER_CREDENTIAL_REQUIRED);
    write(JSON.stringify({ project: identity.createKnowledgeProject({ name: payload.name }, actor) }, null, 2));
  } finally {
    store?.close();
    lock.release();
  }
}
