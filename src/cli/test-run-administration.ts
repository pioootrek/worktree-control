import { randomUUID } from "node:crypto";

import { ADMIN_UNAVAILABLE, AdminRequestError, requestAdminSocket } from "../server/admin-socket";
import { TEST_RUN_ADMIN_COMMAND, TEST_RUN_ADMIN_MAX_WAIT_MS } from "../server/bootstrap/test-run-administration";

export const TEST_RUN_USAGE = [
  "Usage: worktree-control test-run inspect <run-id> [--project PROJECT_ID]",
  "       worktree-control test-run wait <run-id>... [--timeout-seconds N]",
  "       worktree-control test-run stop <run-id> --reason TEXT [--project PROJECT_ID] [--wait-seconds N] [--request-id KEY]",
].join("\n");

const DEFAULT_WAIT_SECONDS = 30;
/** Inspection carries bounded fields and at most ten audit records. */
const RESPONSE_LIMIT_BYTES = 128 * 1024;
/** Socket transport margin on top of the server's bounded wait and the owner's decision floor. */
const TRANSPORT_MARGIN_MS = 20_000;

const MAX_WAIT_RUNS = 16;
const DEFAULT_RUN_TIMEOUT_SECONDS = 3_600;
const MAX_RUN_TIMEOUT_SECONDS = 4 * 3_600;
const WAIT_POLL_MS = 3_000;
/** A controller restart closes the socket briefly; a longer outage fails the wait. */
const WAIT_OUTAGE_GRACE_MS = 60_000;
const OUTAGE_CODES = new Set(["ENOENT", "ECONNREFUSED", "ENOTSOCK", "ECONNRESET", "admin_timeout", "maintenance", ADMIN_UNAVAILABLE]);

/**
 * Exit codes: 0 confirmed (found for inspect, every run passed for wait), 2 pending, 3 unresolved or not found,
 * 4 a waited run finished without passing.
 */
export const TEST_RUN_EXIT = { confirmed: 0, pending: 2, unresolved: 3, notPassed: 4 } as const;

export interface TestRunCommandDependencies {
  write(line: string): void;
  request?: typeof requestAdminSocket;
  requestId?: () => string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

type Parsed =
  | { action: "inspect"; runId: string; projectId?: string }
  | { action: "wait"; runIds: string[]; timeoutSeconds: number }
  | { action: "stop"; runId: string; projectId?: string; reason: string; waitSeconds: number; requestId?: string };

export function parseTestRunArgs(args: readonly string[]): Parsed {
  const usage = () => new Error(TEST_RUN_USAGE);
  if (args[0] === "wait") return parseWaitArgs(args.slice(1));
  const [action, runId, ...rest] = args;
  if ((action !== "inspect" && action !== "stop") || !runId || runId.startsWith("-")) throw usage();
  const options = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 2) {
    const name = rest[index];
    const value = rest[index + 1];
    const allowed = action === "inspect" ? ["--project"] : ["--project", "--reason", "--wait-seconds", "--request-id"];
    if (!allowed.includes(name) || value === undefined || value.startsWith("--") || options.has(name)) throw usage();
    options.set(name, value);
  }
  const projectId = options.get("--project");
  if (action === "inspect") return { action, runId, ...(projectId ? { projectId } : {}) };
  const reason = options.get("--reason");
  if (!reason?.trim()) throw new Error(`test-run stop requires --reason TEXT (3-200 characters, no secrets).\n${TEST_RUN_USAGE}`);
  const waitText = options.get("--wait-seconds") ?? String(DEFAULT_WAIT_SECONDS);
  const waitSeconds = Number(waitText);
  if (!/^\d+$/.test(waitText) || waitSeconds * 1000 > TEST_RUN_ADMIN_MAX_WAIT_MS) {
    throw new Error(`--wait-seconds must be an integer from 0 to ${TEST_RUN_ADMIN_MAX_WAIT_MS / 1000}.`);
  }
  const requestId = options.get("--request-id");
  return { action, runId, reason, waitSeconds, ...(projectId ? { projectId } : {}), ...(requestId ? { requestId } : {}) };
}

function parseWaitArgs(args: readonly string[]): Parsed {
  const optionAt = args.findIndex(arg => arg.startsWith("-"));
  const runIds = [...new Set(optionAt < 0 ? args : args.slice(0, optionAt))];
  const options = optionAt < 0 ? [] : args.slice(optionAt);
  if (!runIds.length || runIds.length > MAX_WAIT_RUNS || (options.length !== 0 && (options.length !== 2 || options[0] !== "--timeout-seconds"))) {
    throw new Error(TEST_RUN_USAGE);
  }
  const text = options[1] ?? String(DEFAULT_RUN_TIMEOUT_SECONDS);
  const timeoutSeconds = Number(text);
  if (!/^\d+$/.test(text) || timeoutSeconds < 1 || timeoutSeconds > MAX_RUN_TIMEOUT_SECONDS) {
    throw new Error(`--timeout-seconds must be an integer from 1 to ${MAX_RUN_TIMEOUT_SECONDS}.`);
  }
  return { action: "wait", runIds, timeoutSeconds };
}

/**
 * Local operator command for one exact test run. It only talks to the running
 * controller over the owner-only admin socket and fails closed when that socket
 * is unavailable: it never opens the database or a second store instance, and it
 * never signals a process itself.
 */
export async function runTestRunCommand(args: readonly string[], socketPath: string, dependencies: TestRunCommandDependencies): Promise<number> {
  const parsed = parseTestRunArgs(args);
  const request = dependencies.request ?? requestAdminSocket;
  if (parsed.action === "wait") return waitForRuns(parsed, socketPath, dependencies, request);
  const body = parsed.action === "inspect"
    ? { command: TEST_RUN_ADMIN_COMMAND, action: "inspect", runId: parsed.runId, ...(parsed.projectId ? { projectId: parsed.projectId } : {}) }
    : {
      command: TEST_RUN_ADMIN_COMMAND, action: "stop", runId: parsed.runId, reason: parsed.reason,
      waitMs: parsed.waitSeconds * 1000,
      requestId: parsed.requestId ?? (dependencies.requestId ?? (() => `cli-${randomUUID()}`))(),
      ...(parsed.projectId ? { projectId: parsed.projectId } : {}),
    };
  const timeoutMs = (parsed.action === "stop" ? parsed.waitSeconds * 1000 : 0) + TRANSPORT_MARGIN_MS;
  let result: unknown;
  try {
    result = await request(socketPath, body, timeoutMs, RESPONSE_LIMIT_BYTES);
  } catch (error) {
    throw describeRequestError(error, socketPath, parsed.runId, timeoutMs);
  }
  dependencies.write(JSON.stringify(result, null, 2));
  if (parsed.action === "inspect") {
    return (result as { found?: unknown } | null)?.found === true ? 0 : TEST_RUN_EXIT.unresolved;
  }
  const outcome = (result as { outcome?: unknown } | null)?.outcome;
  return outcome === "confirmed" ? TEST_RUN_EXIT.confirmed : outcome === "pending" ? TEST_RUN_EXIT.pending : TEST_RUN_EXIT.unresolved;
}

function describeRequestError(error: unknown, socketPath: string, runId: string, timeoutMs: number): unknown {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ENOENT" || code === "ECONNREFUSED" || code === "ENOTSOCK") {
    return Object.assign(new Error(`controller_unavailable: no running controller answered on the owner-only admin socket at ${socketPath}. Nothing was changed. This command never opens the database directly; start the controller or inspect the host manually.`), { code: "controller_unavailable" });
  }
  if (code === "EACCES" || code === "EPERM") {
    return Object.assign(new Error(`admin_socket_denied: the admin socket at ${socketPath} belongs to another OS account. Run this command as the controller's user.`), { code: "admin_socket_denied" });
  }
  if (code === "admin_timeout") {
    return Object.assign(new Error(`admin_timeout: the controller did not answer within ${Math.round(timeoutMs / 1000)} s. The request may still be applied; re-check with 'worktree-control test-run inspect ${runId}'.`), { code: "admin_timeout" });
  }
  if (error instanceof AdminRequestError) return Object.assign(new Error(`${error.code ?? "admin_request_failed"}: ${error.message}`), { code: error.code });
  return error;
}

interface InspectedRun {
  found?: boolean;
  run?: {
    presetId?: string; worktreePath?: string; phase?: string; startedAt?: string | null; finishedAt?: string | null;
    exitCode?: number | null; error?: string | null; source?: { attribution?: string; processOutcome?: string };
  } | null;
  resolution?: { state?: string; reason?: string };
}

/**
 * Blocks until every run is finalized, so a caller needs one background command
 * instead of repeated bounded status waits. It only repeats the read-only
 * inspection: it cannot start, stop or change a run, and giving up leaves the
 * runs untouched. Prints one compact JSON line per run, as soon as it settles.
 */
async function waitForRuns(input: { runIds: string[]; timeoutSeconds: number }, socketPath: string,
  dependencies: TestRunCommandDependencies, request: typeof requestAdminSocket): Promise<number> {
  const now = dependencies.now ?? (() => performance.now());
  const sleep = dependencies.sleep ?? (ms => new Promise<void>(resolve => { setTimeout(resolve, ms); }));
  const deadline = now() + input.timeoutSeconds * 1000;
  const pending = new Map<string, InspectedRun | null>(input.runIds.map(runId => [runId, null]));
  let outageSince: number | null = null;
  let unresolved = false;
  let notPassed = false;
  const report = (runId: string, inspected: InspectedRun | null) => {
    const run = inspected?.run;
    dependencies.write(JSON.stringify({
      runId, presetId: run?.presetId ?? null, worktreePath: run?.worktreePath ?? null, phase: run?.phase ?? null,
      exitCode: run?.exitCode ?? null, processOutcome: run?.source?.processOutcome ?? null, attribution: run?.source?.attribution ?? null,
      startedAt: run?.startedAt ?? null, finishedAt: run?.finishedAt ?? null, error: run?.error ?? null,
      resolution: inspected?.resolution?.state ?? "pending", reason: inspected?.resolution?.reason ?? null,
    }));
  };
  for (;;) {
    for (const runId of [...pending.keys()]) {
      let inspected: InspectedRun;
      try {
        inspected = await request(socketPath, { command: TEST_RUN_ADMIN_COMMAND, action: "inspect", runId }, TRANSPORT_MARGIN_MS, RESPONSE_LIMIT_BYTES) as InspectedRun;
      } catch (error) {
        outageSince ??= now();
        if (!OUTAGE_CODES.has((error as NodeJS.ErrnoException).code ?? "") || now() - outageSince >= WAIT_OUTAGE_GRACE_MS) {
          throw describeRequestError(error, socketPath, runId, TRANSPORT_MARGIN_MS);
        }
        break;
      }
      outageSince = null;
      if (inspected.resolution?.state === "pending") { pending.set(runId, inspected); continue; }
      pending.delete(runId);
      report(runId, inspected);
      if (inspected.found !== true || inspected.resolution?.state !== "confirmed") unresolved = true;
      else if (inspected.run?.phase !== "passed") notPassed = true;
    }
    const remaining = deadline - now();
    if (pending.size === 0 || remaining <= 0) break;
    await sleep(Math.min(WAIT_POLL_MS, remaining));
  }
  for (const [runId, inspected] of pending) report(runId, inspected);
  if (unresolved) return TEST_RUN_EXIT.unresolved;
  if (pending.size) return TEST_RUN_EXIT.pending;
  return notPassed ? TEST_RUN_EXIT.notPassed : TEST_RUN_EXIT.confirmed;
}
