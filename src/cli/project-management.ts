import { execFile } from "node:child_process";
import { createServer } from "node:net";
import { promisify } from "node:util";

import { localizeServerMessage } from "../i18n/server-errors";
import { type Locale, translate } from "../i18n/messages";
import { ControllerAlreadyRunningError, type ControllerLock } from "../server/controller-lock";
import type { AppPaths } from "../server/paths";
import { acquireCommandLock } from "./command-lock";
import { projectRead, releaseOffline, replyDecoder, requestLockOwner, SessionDescribeError, withOfflineRuntime, type ProjectReadResults } from "./session-describe";
import { controllerAccessToken, localDashboardEndpoint, readServiceAccess, type ServiceAccessRecord } from "./service-access";

const execFileAsync = promisify(execFile);
const READ_TIMEOUT_MS = 15_000;

/** The project reads of the shared registry, over whichever path reaches them. */
interface ProjectReads {
  readonly mode: "controller" | "offline";
  read<O extends keyof ProjectReadResults>(operation: O, input: Record<string, unknown>): Promise<ProjectReadResults[O]>;
}

/**
 * Runs `work` over the project reads: a token or open mode controller through its API, an
 * account mode controller through its owner-only socket, which needs no user account, and
 * a stopped one through the offline runner under the held lock.
 */
async function withProjectReads<T>(paths: AppPaths, locale: Locale, work: (reads: ProjectReads) => Promise<T>): Promise<T> {
  const access = readServiceAccess(paths.serviceAccessPath);
  if (access && processExists(access.pid)) {
    const token = controllerAccessToken(access);
    if (!token && access.authenticationMode === "token") throw new Error(translate(locale, "cli.project.installationTokenRequired"));
    // An open-mode controller authenticates nobody and refuses a credential.
    if (access.authenticationMode === "open") return work(controllerReads(localDashboardEndpoint(access), null, locale));
    if (!token || access.authenticationMode === "better-auth") return work(socketReads(paths, access, locale));
    return work(controllerReads(localDashboardEndpoint(access), token, locale));
  }

  let lock: ControllerLock;
  try {
    lock = await acquireCommandLock(paths);
  } catch (error) {
    if (error instanceof ControllerAlreadyRunningError) {
      throw new Error(translate(locale, "cli.project.controllerUnavailable"));
    }
    throw error;
  }
  return withOfflineRuntime(lock, paths, (runtime) => work({
    mode: "offline",
    async read<O extends keyof ProjectReadResults>(operation: O, input: Record<string, unknown>) {
      let result: unknown;
      await releaseOffline(runtime, projectRead(operation, input), (value) => { result = value; });
      return result as ProjectReadResults[O];
    },
  }));
}

function socketReads(paths: AppPaths, access: ServiceAccessRecord, locale: Locale): ProjectReads {
  return {
    mode: "controller",
    async read<O extends keyof ProjectReadResults>(operation: O, input: Record<string, unknown>) {
      try {
        return await requestLockOwner(projectRead(operation, input), paths, READ_TIMEOUT_MS) as ProjectReadResults[O];
      } catch (error) {
        if (error instanceof SessionDescribeError && ["admin_socket_missing", "admin_socket_refused"].includes(error.error.reason)) {
          throw new Error(translate(locale, "cli.project.adminSocketUnavailable", { pid: access.pid, path: paths.adminSocketPath }));
        }
        throw error;
      }
    },
  };
}

function controllerReads(recordedEndpoint: string, token: string | null, locale: Locale): ProjectReads {
  const endpoints = controllerEndpoints(recordedEndpoint);
  return {
    mode: "controller",
    async read<O extends keyof ProjectReadResults>(operation: O, input: Record<string, unknown>) {
      const { path, success } = projectRead(operation, input);
      const failures: string[] = [];
      for (const endpoint of endpoints) {
        let response: Response;
        try {
          response = await fetch(`${endpoint}${path}`, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
            body: JSON.stringify(input),
            signal: AbortSignal.timeout(READ_TIMEOUT_MS),
          });
        } catch (error) {
          failures.push(`${endpoint}: ${messageWithCause(error)}`);
          continue;
        }
        let body: unknown;
        try {
          body = await response.json();
        } catch {
          throw new Error(translate(locale, "cli.project.controllerInvalidResponse", { endpoint, status: response.status }));
        }
        return replyDecoder(success)(response.status, body) as ProjectReadResults[O];
      }
      throw new Error(translate(locale, "cli.project.controllerRequestFailed", { endpoint: endpoints.join(", "), error: failures.join("; ") }));
    },
  };
}

/** Every registration, past the pages of the project list and of a project's registrations. */
async function listRegistrations({ read }: ProjectReads): Promise<Array<{ registrationId: string; name: string }>> {
  const registrations: Array<{ registrationId: string; name: string }> = [];
  let cursor: string | null = null;
  do {
    const page: ProjectReadResults["project.list"] = await read("project.list", cursor === null ? {} : { cursor });
    for (const item of page.items) {
      registrations.push(...item.registrations);
      let more = item.registrationsTruncated;
      while (more) {
        const next = await read("project.status", { projectId: item.projectId, compact: true, afterRegistrationId: registrations.at(-1)!.registrationId });
        registrations.push(...next.registrations);
        more = next.registrationsTruncated;
      }
    }
    cursor = page.nextCursor;
  } while (cursor !== null);
  return registrations;
}

/** Why the worktrees of one registration cannot be relied on, or null when Git answered for all of them. */
async function discoveryProblem({ read }: ProjectReads, registrationId: string, locale: Locale): Promise<string | null> {
  try {
    const { registrations: [registration] } = await read("project.worktrees", { registrationId });
    if (registration!.discovery === "complete") return null;
    return localizeServerMessage(registration!.discovery === "partial"
      ? "Nie udało się potwierdzić stanu co najmniej jednego worktree. Przyjęto bezpiecznie, że zawiera zmiany."
      : "Nie udało się odczytać listy worktree repozytorium.", locale);
  } catch (error) {
    return messageFrom(error);
  }
}

export async function runDoctorCommand(
  paths: AppPaths,
  locale: Locale,
  write: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
): Promise<boolean> {
  return withProjectReads(paths, locale, async (reads) => {
    let healthy = true;
    const nodeMajor = Number(process.versions.node.split(".")[0]);
    if (nodeMajor >= 22) write(translate(locale, "cli.doctor.nodeOk", { version: process.versions.node }));
    else {
      healthy = false;
      write(translate(locale, "cli.doctor.nodeFailed", { version: process.versions.node }));
    }

    try {
      const { stdout } = await execFileAsync("git", ["--version"], { encoding: "utf8", timeout: 5_000 });
      write(translate(locale, "cli.doctor.gitOk", { version: stdout.trim() }));
    } catch {
      healthy = false;
      write(translate(locale, "cli.doctor.gitFailed"));
    }

    try {
      const registrations = await listRegistrations(reads);
      write(translate(locale, "cli.doctor.stateOk", { mode: reads.mode, count: registrations.length }));
      for (const { registrationId, name } of registrations) {
        const error = await discoveryProblem(reads, registrationId, locale);
        if (error === null) continue;
        healthy = false;
        write(translate(locale, "cli.doctor.projectFailed", { name, error }));
      }
    } catch (error) {
      healthy = false;
      write(translate(locale, "cli.doctor.stateFailed", { error: messageFrom(error) }));
    }

    write(translate(locale, healthy ? "cli.doctor.healthy" : "cli.doctor.unhealthy"));
    return healthy;
  });
}

/**
 * The legacy CLI port selection. No command calls it since `project add` was removed: the
 * operation selects the port. It remains the reference of the equivalence test in
 * `prepare-project-registration.test.ts`.
 */
export async function findAvailablePort(
  configured: ReadonlySet<number>,
  available: (port: number) => Promise<boolean> = isPortAvailable,
): Promise<number> {
  for (let port = 3000; port <= 3999; port += 1) {
    if (!configured.has(port) && await available(port)) return port;
  }
  throw new Error("No free project port was found between 3000 and 3999.");
}

function controllerEndpoints(endpoint: string): string[] {
  const recorded = new URL(endpoint);
  recorded.pathname = recorded.pathname.replace(/\/$/, "");
  const loopback = new URL(recorded);
  loopback.hostname = "127.0.0.1";
  return [...new Set([loopback.toString().replace(/\/$/, ""), recorded.toString().replace(/\/$/, "")])];
}

function isPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolveAvailable) => {
    const server = createServer();
    server.unref();
    server.once("error", () => resolveAvailable(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolveAvailable(true)));
  });
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function messageFrom(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function messageWithCause(error: unknown): string {
  const message = messageFrom(error);
  if (!(error instanceof Error) || !("cause" in error) || !error.cause) return message;
  const cause = error.cause as NodeJS.ErrnoException;
  return `${message}${cause.code ? ` (${cause.code})` : ""}${cause.message ? `: ${cause.message}` : ""}`;
}
