import { resolveAppPaths } from "../server/paths";
import { OPERATIONS_HTTP_LIMITS, operationsBodyLimit } from "../server/transports/operations-http";
import {
  isUserBackupOperationId, parseUserBackupInput, USER_BACKUP_INVALID_INPUT, userBackupMutationIds, type UserBackupMutationId, type UserBackupRequest,
} from "../shared/contracts/user-backup-operations";
import { decodeUserBackupResult } from "../shared/contracts/user-backup-results";
import { operationStdin, type OperationStdin } from "./operation-stdin";
import { knowledgeInputRefusal, runLifecycleMutation, runOnlineRead, type ThreadsCreateOutput } from "./session-describe";

const KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export function userBackupWrite(operation: unknown): operation is UserBackupMutationId {
  return userBackupMutationIds.some(id => id === operation);
}

/** A valid DTO about another export, schedule or project is still a failed delivery. */
function answers({ operation, input }: UserBackupRequest, raw: unknown): boolean {
  try {
    const result = decodeUserBackupResult(operation, raw);
    return (!("executionId" in input) || ("executionId" in result && result.executionId === input.executionId))
      && (operation !== "user_backup.save" || ("scheduleId" in result && result.projectId === input.projectId && (input.scheduleId === undefined || result.scheduleId === input.scheduleId)))
      && (operation !== "user_backup.status" || input.scheduleId === undefined || ("results" in result && result.results.every(value => value.scheduleId === input.scheduleId)));
  } catch { return false; }
}

export async function parseUserBackupCommand(args: readonly string[], stdin: OperationStdin = process.stdin) {
  const operation = args[0];
  const write = userBackupWrite(operation);
  const invalid = () => knowledgeInputRefusal(write, "invalid_request", USER_BACKUP_INVALID_INPUT);
  if (!isUserBackupOperationId(operation)) throw invalid();
  // Keep the original JSON for the runner's fingerprint.
  const parsed = await operationStdin(args, stdin, write, operationsBodyLimit(OPERATIONS_HTTP_LIMITS, "unix", operation), invalid,
    write ? KEY_PATTERN : undefined, raw => raw as Record<string, unknown>);
  try {
    const request = { operation, input: parseUserBackupInput(operation, parsed.input) } as UserBackupRequest;
    return { ...parsed, operation, success: (value: unknown) => answers(request, value) };
  } catch { throw invalid(); }
}

export async function runUserBackupCommand(args: readonly string[], output: ThreadsCreateOutput, stdin?: OperationStdin): Promise<void> {
  const { operation, input, success, key, dataDir, stateDir } = await parseUserBackupCommand(args, stdin);
  const paths = resolveAppPaths(dataDir, stateDir);
  if (userBackupWrite(operation)) return runLifecycleMutation({ operation, input, success, key }, paths, output);
  return runOnlineRead({ path: `/api/operations/${operation}`, input, success, maxResponseBytes: OPERATIONS_HTTP_LIMITS.operationResponseBytes[operation] }, paths, output.write);
}
