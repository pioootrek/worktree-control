import { resolveAppPaths } from "../server/paths";
import { TEST_ARGUMENT_BODY_BYTES } from "../server/transports/runtime-limits";
import {
  isTestRunOperationId, parseTestRunInput, TEST_RUN_INVALID_INPUT, TEST_RUN_KEY_PATTERN, testRunMutationIds,
  type TestRunMutationId, type TestRunRequest,
} from "../shared/contracts/test-run-operations";
import { decodeTestRunResult, TEST_RUN_RESULT_MAX_BYTES } from "../shared/contracts/test-run-results";
import { operationStdin, type OperationStdin } from "./operation-stdin";
import { knowledgeInputRefusal, PROJECT_WAIT_SOCKET_TIMEOUT_MS, runLifecycleMutation, runOnlineRead, type ThreadsCreateOutput } from "./session-describe";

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
      case "test_queue.set": return decodeTestRunResult(operation, raw).limit === input.limit;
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
