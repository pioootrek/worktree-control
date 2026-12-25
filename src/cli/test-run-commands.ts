import { requestAdminSocket } from "../server/admin-socket";
import { resolveAppPaths } from "../server/paths";
import { TEST_ARGUMENT_BODY_BYTES } from "../server/transports/runtime-limits";
import {
  isTestRunOperationId, parseTestRunInput, TEST_RUN_INVALID_INPUT, TEST_RUN_KEY_PATTERN, testRunMutationIds,
  type TestRunMutationId, type TestRunRequest,
} from "../shared/contracts/test-run-operations";
import { decodeTestRunResult, TEST_RUN_RESULT_MAX_BYTES, type TestRunResult } from "../shared/contracts/test-run-results";
import { operationStdin, type OperationStdin } from "./operation-stdin";
import {
  knowledgeInputRefusal, OPERATIONS_RESPONSE_BYTES, PROJECT_WAIT_SOCKET_TIMEOUT_MS, replyDecoder, runLifecycleMutation, runOnlineRead,
  SessionDescribeError, type ThreadsCreateOutput,
} from "./session-describe";

export function testRunWrite(operation: unknown): operation is TestRunMutationId {
  return testRunMutationIds.some(id => id === operation);
}

/** A valid DTO for another run, registration, view or retry is still a failed delivery. */
function answers(request: TestRunRequest, key: string | undefined, raw: unknown): boolean {
  try {
    const { operation, input } = request;
    switch (operation) {
      case "test_run.read": {
        const status = decodeTestRunResult(operation, raw);
        return status.runId === input.runId && status.view === (input.compact ? "compact" : "full");
      }
      case "test_run.cancel": return decodeTestRunResult(operation, raw).runId === input.runId;
      case "test_run.logs": return decodeTestRunResult(operation, raw).lines.length <= input.limit;
      case "test_run.wait": {
        const { status, changed } = decodeTestRunResult(operation, raw);
        return status.runId === input.runId && changed === (status.cursor !== input.cursor);
      }
      case "test_run.summary": return decodeTestRunResult(operation, raw).summary.runId === input.runId;
      case "test_run.compare": {
        const { left, right } = decodeTestRunResult(operation, raw);
        return left.summary.runId === input.leftRunId && right.summary.runId === input.rightRunId;
      }
      case "test_run.history_list":
      case "test_run.metrics": {
        const result = decodeTestRunResult(operation, raw);
        const { filter } = result.selection;
        if (filter.registrationId !== input.registrationId || filter.from !== input.from || filter.to !== input.to) return false;
        return !("items" in result) || ("limit" in input && result.items.length <= input.limit
          && result.items.every(item => item.summary.registrationId === input.registrationId));
      }
      case "test_run.enqueue":
      case "test_run.lookup_intent": {
        const result = decodeTestRunResult(operation, raw);
        if ("outcome" in result && result.outcome !== "found") return true;
        const status = "status" in result ? result.status : result;
        return status.registrationId === input.registrationId && status.worktreePath === input.worktreePath && status.presetId === input.presetId;
      }
      case "test_run.admin_inspect": {
        const result = decodeTestRunResult(operation, raw);
        return result.runId === input.runId && (!result.run || result.run.runId === input.runId);
      }
      case "test_run.admin_stop": {
        const result = decodeTestRunResult(operation, raw);
        return result.runId === input.runId && (key === undefined || result.requestId === key);
      }
      case "test_queue.set": {
        const queue = decodeTestRunResult(operation, raw);
        return queue.limit === input.limit && (input.shortRunSlot === undefined || queue.shortRunSlot === input.shortRunSlot);
      }
      case "test_queue.read": decodeTestRunResult(operation, raw); return true;
    }
  } catch { return false; }
}

export async function parseTestRunCommand(args: readonly string[], stdin: OperationStdin = process.stdin) {
  const operation = args[0];
  const write = testRunWrite(operation);
  const invalid = () => knowledgeInputRefusal(write, "invalid_request", TEST_RUN_INVALID_INPUT);
  if (!isTestRunOperationId(operation)) throw invalid();
  const limit = operation === "test_run.enqueue" || operation === "test_run.lookup_intent" ? TEST_ARGUMENT_BODY_BYTES : 16 * 1024;
  // The queue setting keeps no receipt. The controller names an administrative stop itself when it gets no key.
  const keyPattern = write && operation !== "test_queue.set" ? TEST_RUN_KEY_PATTERN : undefined;
  // Keep the original JSON for the runner's fingerprint, including omitted defaults.
  const parsed = await operationStdin(args, stdin, write, limit, invalid, keyPattern, raw => raw as Record<string, unknown>);
  try {
    const request = { operation, input: parseTestRunInput(operation, parsed.input) } as TestRunRequest;
    return { ...parsed, operation, success: (value: unknown) => answers(request, parsed.key, value) };
  } catch { throw invalid(); }
}

export async function runTestRunCommand(args: readonly string[], output: ThreadsCreateOutput, stdin?: OperationStdin): Promise<void> {
  const { operation, input, success, key, dataDir, stateDir } = await parseTestRunCommand(args, stdin);
  const paths = resolveAppPaths(dataDir, stateDir);
  if (testRunWrite(operation)) return runLifecycleMutation({ operation, input, success, key }, paths, output);
  const maxResponseBytes = operation === "test_run.history_list" ? TEST_RUN_RESULT_MAX_BYTES : undefined;
  return runOnlineRead({ path: `/api/operations/${operation}`, input, success, maxResponseBytes }, paths, output.write,
    operation === "test_run.wait" ? PROJECT_WAIT_SOCKET_TIMEOUT_MS : undefined);
}

export const TEST_RUN_WAIT_USAGE = "Usage: worktree-control test-run wait RUN_ID... [--timeout-seconds N] [--data-dir PATH] [--state-dir PATH]"
  + " (1 to 16 run IDs, N from 1 to 14400, default 3600)";
/** Exit codes of `test-run wait`; an unresolved run takes precedence over a pending one, and that over a failed one. */
export const TEST_RUN_WAIT_EXIT = { passed: 0, pending: 2, unresolved: 3, notPassed: 4 } as const;

const WAIT_MAX_RUNS = 16;
const WAIT_DEFAULT_SECONDS = 3_600;
const WAIT_MAX_SECONDS = 4 * 3_600;
const WAIT_POLL_MS = 3_000;
const WAIT_REQUEST_MS = 15_000;
/** A controller restart closes the socket briefly; a longer outage fails the wait. */
const WAIT_OUTAGE_GRACE_MS = 60_000;
/** Socket failures of a stopped or restarting controller. */
const OUTAGE_CODES = new Set(["ENOENT", "ECONNREFUSED", "ENOTSOCK", "ECONNRESET", "EPIPE", "admin_timeout"]);
/** Refusals of a controller that is shutting down or under maintenance and that carry no `retry` advice. */
const OUTAGE_REASONS = new Set(["release_not_eligible", "listener_closed", "database_unavailable"]);

export function parseTestRunWait(args: readonly string[]) {
  const usage = () => new Error(TEST_RUN_WAIT_USAGE);
  const runIds = new Set<string>(), options = new Map<string, string>();
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (!arg.startsWith("-")) {
      try { runIds.add(parseTestRunInput("test_run.admin_inspect", { runId: arg }).runId); } catch { throw usage(); }
      continue;
    }
    const value = args[++index];
    if (!["--timeout-seconds", "--data-dir", "--state-dir"].includes(arg) || options.has(arg) || !value || value.startsWith("--")) throw usage();
    options.set(arg, value);
  }
  const seconds = options.get("--timeout-seconds") ?? String(WAIT_DEFAULT_SECONDS), timeoutSeconds = Number(seconds);
  if (!runIds.size || runIds.size > WAIT_MAX_RUNS || !/^\d+$/.test(seconds) || timeoutSeconds < 1 || timeoutSeconds > WAIT_MAX_SECONDS) throw usage();
  return { runIds: [...runIds], timeoutSeconds, dataDir: options.get("--data-dir"), stateDir: options.get("--state-dir") };
}

type Inspection = TestRunResult<"test_run.admin_inspect">;

/**
 * One inspection, or `null` for an unknown run. It presents no saved session:
 * the operator needs none, and one that expires must not end a long wait.
 */
async function inspectRun(socketPath: string, runId: string, timeoutMs: number): Promise<Inspection | null> {
  const request: TestRunRequest = { operation: "test_run.admin_inspect", input: { runId } };
  try {
    return await requestAdminSocket(socketPath, request.input, timeoutMs, OPERATIONS_RESPONSE_BYTES, {
      path: "/api/operations/test_run.admin_inspect", decode: replyDecoder(value => answers(request, undefined, value)),
    }) as Inspection;
  } catch (error) {
    if (error instanceof SessionDescribeError && error.error.reason === "resource_not_found") return null;
    throw error;
  }
}

function isOutage(error: unknown): boolean {
  if (error instanceof SessionDescribeError) return error.error.retry === "retry" || OUTAGE_REASONS.has(error.error.reason);
  return OUTAGE_CODES.has((error as NodeJS.ErrnoException).code ?? "");
}

function waitFailure(error: unknown): SessionDescribeError {
  if (error instanceof SessionDescribeError) return error;
  const code = (error as NodeJS.ErrnoException).code ?? "";
  const reason = code === "EACCES" || code === "EPERM" ? "admin_socket_denied"
    : ["admin_timeout", "admin_response_limit", "admin_invalid_response"].includes(code) ? code
    : OUTAGE_CODES.has(code) ? "controller_unavailable" : "admin_socket_failed";
  return new SessionDescribeError({ category: "unavailable", status: 503, reason, retry: "none", effect: null });
}

/**
 * `test-run wait`: blocks until every run is finalized and prints one compact
 * JSON line per run as soon as it is. It only repeats `test_run.admin_inspect`,
 * a read, on the private socket, so giving up leaves the runs untouched.
 * Unlike the other online commands it never tries the controller lock, which a
 * restarting controller must be able to take.
 */
export async function runTestRunWait(args: readonly string[], write: (line: string) => void, timing: {
  now?: () => number; sleep?: (ms: number) => Promise<void>;
} = {}): Promise<number> {
  const { runIds, timeoutSeconds, dataDir, stateDir } = parseTestRunWait(args);
  const { adminSocketPath } = resolveAppPaths(dataDir, stateDir);
  const now = timing.now ?? (() => performance.now());
  const sleep = timing.sleep ?? (ms => new Promise<void>(resolve => { setTimeout(resolve, ms); }));
  const deadline = now() + timeoutSeconds * 1000;
  const pending = new Map<string, Inspection | null>(runIds.map(runId => [runId, null]));
  let outageSince: number | null = null, unresolved = false, notPassed = false;
  const report = (runId: string, inspection: Inspection | null, resolution: { state: string; reason: string | null }) => {
    const run = inspection?.run;
    write(JSON.stringify({
      runId, presetId: run?.presetId ?? null, worktreePath: run?.worktreePath ?? null, phase: run?.phase ?? null,
      exitCode: run?.exitCode ?? null, processOutcome: run?.source.processOutcome ?? null, attribution: run?.source.attribution ?? null,
      startedAt: run?.startedAt ?? null, finishedAt: run?.finishedAt ?? null, error: run?.error ?? null,
      resolution: resolution.state, reason: resolution.reason,
    }));
  };
  for (;;) {
    for (const runId of [...pending.keys()]) {
      // A slow answer must not carry the command past its timeout.
      const left = deadline - now();
      if (left <= 0) break;
      let inspection: Inspection | null;
      try {
        inspection = await inspectRun(adminSocketPath, runId, Math.ceil(Math.min(WAIT_REQUEST_MS, left)));
      } catch (error) {
        outageSince ??= now();
        if (!isOutage(error) || now() - outageSince >= WAIT_OUTAGE_GRACE_MS) throw waitFailure(error);
        break;
      }
      outageSince = null;
      const resolution = inspection?.resolution ?? { state: "unresolved" as const, reason: "run_not_found" as const };
      if (resolution.state === "pending") { pending.set(runId, inspection); continue; }
      pending.delete(runId);
      if (resolution.state === "unresolved") unresolved = true;
      else if (inspection?.run?.phase !== "passed") notPassed = true;
      report(runId, inspection, resolution);
    }
    const remaining = deadline - now();
    if (pending.size === 0 || remaining <= 0) break;
    await sleep(Math.min(WAIT_POLL_MS, remaining));
  }
  for (const [runId, inspection] of pending) report(runId, inspection, inspection?.resolution ?? { state: "pending", reason: null });
  if (unresolved) return TEST_RUN_WAIT_EXIT.unresolved;
  if (pending.size) return TEST_RUN_WAIT_EXIT.pending;
  return notPassed ? TEST_RUN_WAIT_EXIT.notPassed : TEST_RUN_WAIT_EXIT.passed;
}
