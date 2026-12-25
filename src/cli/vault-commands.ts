import { resolveAppPaths } from "../server/paths";
import { OPERATIONS_HTTP_LIMITS, operationsBodyLimit } from "../server/transports/operations-http";
import {
  isVaultOperationId, parseVaultInput, VAULT_INVALID_DOTENV, VAULT_INVALID_INPUT, vaultMutationIds, type VaultMutationId, type VaultRequest,
} from "../shared/contracts/vault-operations";
import { decodeVaultResult } from "../shared/contracts/vault-results";
import { operationStdin, type OperationStdin } from "./operation-stdin";
import { knowledgeInputRefusal, runLifecycleMutation, runOnlineRead, type ThreadsCreateOutput } from "./session-describe";

const KEY_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export function vaultWrite(operation: unknown): operation is VaultMutationId {
  return vaultMutationIds.some(id => id === operation);
}

/** A valid DTO for another registration or entry is still a failed delivery. */
function answers({ operation, input }: VaultRequest, raw: unknown): boolean {
  try {
    const result = decodeVaultResult(operation, raw);
    return (!("registrationId" in input) || ("registrationId" in result && result.registrationId === input.registrationId))
      && (!("entryId" in input) || ("entryId" in result && result.entryId === input.entryId));
  } catch { return false; }
}

export async function parseVaultCommand(args: readonly string[], stdin: OperationStdin = process.stdin) {
  const operation = args[0];
  const write = vaultWrite(operation);
  const invalid = (reason = VAULT_INVALID_INPUT) => knowledgeInputRefusal(write, "invalid_request", reason);
  if (!isVaultOperationId(operation)) throw invalid();
  // Keep the original JSON for the runner's fingerprint.
  const parsed = await operationStdin(args, stdin, write, operationsBodyLimit(OPERATIONS_HTTP_LIMITS, "unix", operation), () => invalid(),
    write ? KEY_PATTERN : undefined, raw => raw as Record<string, unknown>);
  try {
    const request = { operation, input: parseVaultInput(operation, parsed.input) } as VaultRequest;
    return { ...parsed, operation, success: (value: unknown) => answers(request, value) };
  } catch (error) { throw invalid(error instanceof Error && error.message === VAULT_INVALID_DOTENV ? VAULT_INVALID_DOTENV : VAULT_INVALID_INPUT); }
}

export async function runVaultCommand(args: readonly string[], output: ThreadsCreateOutput, stdin?: OperationStdin): Promise<void> {
  const { operation, input, success, key, dataDir, stateDir } = await parseVaultCommand(args, stdin);
  const paths = resolveAppPaths(dataDir, stateDir);
  if (vaultWrite(operation)) return runLifecycleMutation({ operation, input, success, key }, paths, output);
  return runOnlineRead({ path: `/api/operations/${operation}`, input, success }, paths, output.write);
}
