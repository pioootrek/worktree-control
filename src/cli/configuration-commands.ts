import { operationStdin, type OperationStdin } from "./operation-stdin";
import { resolveAppPaths } from "../server/paths";
import { configurationMutationIds, isConfigurationOperationId, parseConfigurationInput,
  type ConfigurationMutationId } from "../shared/contracts/configuration-operations";
import { configurationLargeReads, configurationStructureWrites, configurationValueWrites, CONFIGURATION_VALUE_BYTES } from "../shared/contracts/configuration-limits";
import { decodeConfigurationResult } from "../shared/contracts/configuration-results";
import { knowledgeInputRefusal, runLifecycleMutation, runOnlineRead, type ThreadsCreateOutput } from "./session-describe";

export function configurationWrite(operation: unknown): operation is ConfigurationMutationId {
  return configurationMutationIds.some(id => id === operation);
}

/** No literal values in argv or paths. Finish parsing before touching the controller lock. */
export async function parseConfigurationCommand(args: readonly string[], stdin: OperationStdin = process.stdin) {
  const operation = args[0];
  const write = configurationWrite(operation);
  const invalid = () => knowledgeInputRefusal(write, "invalid_request", "invalid_configuration_input");
  if (!isConfigurationOperationId(operation)) throw invalid();
  const limit = configurationValueWrites.some(id => id === operation) ? CONFIGURATION_VALUE_BYTES
    : configurationStructureWrites.some(id => id === operation) ? 64 * 1024 : 16 * 1024;
  const parsed = await operationStdin(args, stdin, write, limit, invalid, write ? /^[A-Za-z0-9._:-]{1,128}$/ : undefined,
    raw => parseConfigurationInput(operation, raw));
  const { input } = parsed;
  const success = (raw: unknown) => {
    try {
      const result = decodeConfigurationResult(operation, raw);
      return result.registrationId === input.registrationId
        && (!("name" in input && "name" in result) || input.name === result.name)
        && (!("worktreePath" in input && "worktrees" in result)
          || (result.worktrees.length === 1 && result.worktrees[0]!.worktreePath === input.worktreePath));
    } catch { return false; }
  };
  return { operation, success, ...parsed };
}

export async function runConfigurationCommand(args: readonly string[], output: ThreadsCreateOutput, stdin?: OperationStdin): Promise<void> {
  const { operation, input, success, key, dataDir, stateDir } = await parseConfigurationCommand(args, stdin);
  const paths = resolveAppPaths(dataDir, stateDir);
  if (configurationWrite(operation)) return runLifecycleMutation({ operation, input, success, key }, paths, output);
  const maxResponseBytes = configurationLargeReads.some(id => id === operation) ? CONFIGURATION_VALUE_BYTES : undefined;
  return runOnlineRead({ path: `/api/operations/${operation}`, input, success, maxResponseBytes }, paths, output.write);
}
