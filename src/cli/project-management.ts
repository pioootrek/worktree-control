import { execFile } from "node:child_process";
import { createServer } from "node:net";
import { promisify } from "node:util";

import { localizeServerMessage } from "../i18n/server-errors";
import { type Locale, translate } from "../i18n/messages";
import { ControllerAlreadyRunningError, type ControllerLock } from "../server/controller-lock";
import type { AppPaths } from "../server/paths";
import { acquireCommandLock } from "./command-lock";
import { projectRead, releaseOffline, requestLockOwner, SessionDescribeError, withOfflineRuntime, type ProjectReadResults } from "./session-describe";

const execFileAsync = promisify(execFile);
const READ_TIMEOUT_MS = 15_000;

/** The project reads of the shared registry, over whichever path reaches them. */
interface ProjectReads {
  readonly mode: "controller" | "offline";
  read<O extends keyof ProjectReadResults>(operation: O, input: Record<string, unknown>): Promise<ProjectReadResults[O]>;
}

/**
 * Runs `work` over the project reads, lock-first like every operator command: a running
 * controller through its owner-only socket, in every mode and without a credential, and a
 * stopped one through the offline runner under the held lock. The lock alone selects the path.
 */
async function withProjectReads<T>(paths: AppPaths, locale: Locale, work: (reads: ProjectReads) => Promise<T>): Promise<T> {
  let lock: ControllerLock;
  try {
    lock = await acquireCommandLock(paths);
  } catch (error) {
    if (!(error instanceof ControllerAlreadyRunningError)) throw error;
    return work(socketReads(paths, error.pid, locale));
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

function socketReads(paths: AppPaths, pid: number, locale: Locale): ProjectReads {
  return {
    mode: "controller",
    async read<O extends keyof ProjectReadResults>(operation: O, input: Record<string, unknown>) {
      try {
        return await requestLockOwner(projectRead(operation, input), paths, READ_TIMEOUT_MS) as ProjectReadResults[O];
      } catch (error) {
        const reason = error instanceof SessionDescribeError ? error.error.reason : null;
        if (reason === "admin_socket_missing" || reason === "admin_socket_refused") {
          throw new Error(translate(locale, "cli.project.adminSocketUnavailable", { pid, path: paths.adminSocketPath }));
        }
        // A controller from before these operations answers with its own 404, which is no released refusal.
        if (reason !== null && ["admin_invalid_response", "operation_not_found", "operation_not_registered"].includes(reason)) {
          throw new Error(translate(locale, "cli.project.controllerUnsupported", { pid }));
        }
        throw error;
      }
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
      const unsupported = error instanceof SessionDescribeError && error.error.reason === "unknown_mode";
      write(translate(locale, "cli.doctor.stateFailed", { error: unsupported ? translate(locale, "cli.unsupportedMode") : messageFrom(error) }));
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

function isPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolveAvailable) => {
    const server = createServer();
    server.unref();
    server.once("error", () => resolveAvailable(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolveAvailable(true)));
  });
}

function messageFrom(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
