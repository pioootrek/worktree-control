import { resolveAppPaths, type AppPaths } from "../server/paths";
import { OPERATIONS_HTTP_LIMITS, operationsBodyLimit } from "../server/transports/operations-http";
import {
  isSystemOperationId, parseSystemInput, SYSTEM_INVALID_INPUT, systemMutationIds, type SystemMutationId, type SystemRequest,
} from "../shared/contracts/system-operations";
import { decodeSystemResult, type SystemResult } from "../shared/contracts/system-results";
import { operationStdin, type OperationStdin } from "./operation-stdin";
import { knowledgeInputRefusal, runLifecycleMutation, requestLockOwner, runOnlineRead, type ThreadsCreateOutput } from "./session-describe";

const KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export function systemWrite(operation: unknown): operation is SystemMutationId {
  return systemMutationIds.some(id => id === operation);
}

/** A valid DTO for another registration, worktree or setting is still a failed delivery. */
function answers(request: SystemRequest, raw: unknown): boolean {
  try {
    const { operation, input } = request;
    switch (operation) {
      case "storage.read": {
        const { registrationId, snapshots } = decodeSystemResult(operation, raw);
        return registrationId === input.registrationId && (input.worktreePaths === undefined ? snapshots.length === 1
          : snapshots.every(({ worktreePath }) => input.worktreePaths!.includes(worktreePath)));
      }
      case "storage.refresh":
      case "storage.cache_delete": {
        const result = decodeSystemResult(operation, raw);
        return result.registrationId === input.registrationId && result.worktreePath === input.worktreePath;
      }
      case "capacity.set": {
        const result = decodeSystemResult(operation, raw);
        return result.enabled === input.enabled && result.limit === input.limit;
      }
      case "runtime_logs.read": {
        const result = decodeSystemResult(operation, raw);
        return result.registrationId === input.registrationId && result.lines.length <= input.limit;
      }
      case "directory.browse": {
        const { files } = decodeSystemResult(operation, raw);
        return input.files !== undefined || files.length === 0;
      }
      case "godot_web.configure": {
        const result = decodeSystemResult(operation, raw);
        return result.registrationId === input.registrationId && result.configured === (input.config !== null);
      }
      case "godot_web.status":
      case "godot_web.rebuild": return decodeSystemResult(operation, raw).registrationId === input.registrationId;
      case "capacity.read":
      case "capacity.detail_read":
      case "diagnostics.mcp": decodeSystemResult(operation, raw); return true;
    }
  } catch { return false; }
}

export async function parseSystemCommand(args: readonly string[], stdin: OperationStdin = process.stdin) {
  const operation = args[0];
  const write = systemWrite(operation);
  const invalid = () => knowledgeInputRefusal(write, "invalid_request", SYSTEM_INVALID_INPUT);
  if (!isSystemOperationId(operation)) throw invalid();
  // The capacity setting keeps no receipt.
  const keyPattern = write && operation !== "capacity.set" ? KEY_PATTERN : undefined;
  // Keep the original JSON for the runner's fingerprint, including omitted defaults.
  const parsed = await operationStdin(args, stdin, write, operationsBodyLimit(OPERATIONS_HTTP_LIMITS, "unix", operation), invalid, keyPattern,
    raw => raw as Record<string, unknown>);
  try {
    const request = { operation, input: parseSystemInput(operation, parsed.input) } as SystemRequest;
    return { ...parsed, operation, success: (value: unknown) => answers(request, value) };
  } catch { throw invalid(); }
}

export async function runSystemCommand(args: readonly string[], output: ThreadsCreateOutput, stdin?: OperationStdin): Promise<void> {
  const { operation, input, success, key, dataDir, stateDir } = await parseSystemCommand(args, stdin);
  const paths = resolveAppPaths(dataDir, stateDir);
  if (systemWrite(operation)) return runLifecycleMutation({ operation, input, success, key }, paths, output);
  return runOnlineRead({ path: `/api/operations/${operation}`, input, success }, paths, output.write);
}

/**
 * The server slots of a running controller for `service status`, through its
 * owner-only socket, so they need no token in any mode. The detail read
 * carries everything `capacity.read` does, for every registration.
 */
export async function readServerCapacity(paths: AppPaths): Promise<SystemResult<"capacity.detail_read">> {
  const request = { operation: "capacity.detail_read", input: {} } as const;
  const result = await requestLockOwner({ path: `/api/operations/${request.operation}`, input: {}, success: value => answers(request, value) }, paths, 1_000);
  return decodeSystemResult(request.operation, result);
}
