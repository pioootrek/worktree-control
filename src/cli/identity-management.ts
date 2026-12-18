import { issueRuntimeCredentialSchema, rotateRuntimeCredentialSchema } from "../shared/contracts/runtime-access";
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
 * The legacy identity commands that remain until their families move to the
 * shared operations. The owner commands (bootstrap, recovery, renewal) and the
 * agent create, list, revoke and token-list commands were removed (D3-1a):
 * accounts are administered with `account` commands in better-auth. The
 * Knowledge grant and role commands and the runtime delegation commands were
 * removed (D3-1b): roles are administered with `role` commands in better-auth.
 * A removed command is unknown here, refused before any endpoint, socket,
 * lock or database is touched.
 */
const AVAILABLE_COMMANDS = [
  "issue-agent-token", "revoke-token", "create-knowledge-project",
  "issue-runtime-credential", "rotate-runtime-credential",
].join(", ");

const RUNTIME_OPTIONS: Record<string, readonly string[]> = {
  "issue-runtime-credential": ["--principal-id", "--label", "--expires-at", "--projects-json"],
  "rotate-runtime-credential": ["--credential-id", "--label", "--expires-at", "--projects-json"],
};

/** Parse only named values. Never accept tokens, file paths to read, or caller-supplied sponsors. */
function runtimeInput(args: string[]): Record<string, unknown> {
  const action = args[0];
  const seen = new Set<string>();
  for (let index = 1; index < args.length; index += 2) {
    const name = args[index];
    if (!RUNTIME_OPTIONS[action].includes(name) || seen.has(name)) throw new Error("Unknown or repeated runtime option.");
    seen.add(name);
    requiredOption(args, name);
  }
  const json = option(args, "--projects-json");
  let projects: unknown;
  if (json !== undefined) {
    try { projects = JSON.parse(json); }
    catch { throw new Error("Invalid --projects-json: expected a JSON array of projectId/actions objects."); }
  }
  const optional = {
    ...(option(args, "--label") === undefined ? {} : { label: option(args, "--label") }),
    ...(option(args, "--expires-at") === undefined ? {} : { expiresAt: option(args, "--expires-at") }),
    ...(json === undefined ? {} : { projects }),
  };
  if (action === "rotate-runtime-credential") return rotateRuntimeCredentialSchema.parse({ credentialId: requiredOption(args, "--credential-id"), ...optional });
  requiredOption(args, "--projects-json");
  return issueRuntimeCredentialSchema.parse({ principalId: requiredOption(args, "--principal-id"), ...optional });
}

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
 * Better-auth has no installation authority and no owner session, so these
 * legacy commands have no actor there. They are refused before any endpoint,
 * socket, lock or database is touched: never downgraded to another listener
 * or to the local operator.
 */
export const LEGACY_IDENTITY_UNAVAILABLE = "Legacy identity commands are unavailable in better-auth mode. Use the account commands of the shared operations.";

function administrationPayload(args: string[]): Record<string, unknown> {
  const action = args[0]!;
  if (Object.hasOwn(RUNTIME_OPTIONS, action)) return { action, ...runtimeInput(args) };
  switch (action) {
    case "issue-agent-token":
      return {
        action,
        principalId: requiredOption(args, "--principal-id"),
        label: requiredOption(args, "--label"),
        expiresAt: option(args, "--expires-at"),
      };
    case "revoke-token":
      return { action, credentialId: requiredOption(args, "--credential-id") };
    case "create-knowledge-project":
      return { action, name: requiredOption(args, "--name") };
    default:
      throw new Error(`Available identity commands: ${AVAILABLE_COMMANDS}`);
  }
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
  payload: Record<string, unknown>,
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
  const action = args[0];
  if (!action || !AVAILABLE_COMMANDS.split(", ").includes(action)) {
    throw new Error(`Available identity commands: ${AVAILABLE_COMMANDS}`);
  }
  const write = dependencies.write ?? console.log;
  // Reject malformed options before touching a service endpoint, lock or database.
  const runtime = Object.hasOwn(RUNTIME_OPTIONS, action) ? runtimeInput(args) : undefined;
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
    let result: unknown;
    switch (action) {
      case "issue-runtime-credential":
        result = identity.issueRuntimeCredential(runtime, actor);
        break;
      case "rotate-runtime-credential":
        result = identity.rotateRuntimeCredential(runtime, actor);
        break;
      case "issue-agent-token":
        result = identity.issueAgentToken({
          principalId: requiredOption(args, "--principal-id"),
          label: requiredOption(args, "--label"),
          expiresAt: option(args, "--expires-at"),
        }, actor);
        break;
      case "revoke-token":
        identity.revokeCredential(requiredOption(args, "--credential-id"), actor);
        result = { revoked: true };
        break;
      case "create-knowledge-project":
        result = { project: identity.createKnowledgeProject({ name: requiredOption(args, "--name") }, actor) };
        break;
      default:
        throw new Error(`Available identity commands: ${AVAILABLE_COMMANDS}`);
    }
    write(JSON.stringify(result, null, 2));
  } finally {
    store?.close();
    lock.release();
  }
}
