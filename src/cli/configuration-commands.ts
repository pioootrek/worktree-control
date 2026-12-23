import { parseStrictProviderJson } from "../server/modules/authentication";
import { resolveAppPaths } from "../server/paths";
import { configurationMutationIds, isConfigurationOperationId, parseConfigurationInput,
  type ConfigurationMutationId } from "../shared/contracts/configuration-operations";
import { configurationLargeReads, configurationStructureWrites, configurationValueWrites, CONFIGURATION_VALUE_BYTES } from "../shared/contracts/configuration-limits";
import { decodeConfigurationResult } from "../shared/contracts/configuration-results";
import { knowledgeInputRefusal, readBoundedText, runLifecycleMutation, runOnlineRead, type ThreadsCreateOutput } from "./session-describe";

export function configurationWrite(operation: unknown): operation is ConfigurationMutationId {
  return configurationMutationIds.some(id => id === operation);
}

type Input = AsyncIterable<unknown> & { destroy?(): void; isTTY?: boolean };

/** No literal values in argv or paths. Finish parsing before touching the controller lock. */
export async function parseConfigurationCommand(args: readonly string[], stdin: Input = process.stdin) {
  const operation = args[0];
  const write = configurationWrite(operation);
  const invalid = () => knowledgeInputRefusal(write, "invalid_request", "invalid_configuration_input");
  if (!isConfigurationOperationId(operation) || stdin.isTTY) throw invalid();
  const options = new Map<string, string>();
  for (let i = 1; i < args.length; i++) {
    const flag = args[i]!;
    if (options.has(flag)) throw invalid();
    if (flag === "--input-stdin") { options.set(flag, ""); continue; }
    if (flag !== "--data-dir" && flag !== "--state-dir" && !(write && flag === "--idempotency-key")) throw invalid();
    const value = args[++i];
    if (!value || value.startsWith("--") || (flag === "--idempotency-key" && !/^[A-Za-z0-9._:-]{1,128}$/.test(value))) throw invalid();
    options.set(flag, value);
  }
  if (!options.has("--input-stdin")) throw invalid();
  const limit = configurationValueWrites.some(id => id === operation) ? CONFIGURATION_VALUE_BYTES
    : configurationStructureWrites.some(id => id === operation) ? 64 * 1024 : 16 * 1024;
  const tooLarge = () => knowledgeInputRefusal(write, "payload_too_large", "request_too_large");
  const text = await readBoundedText("-", limit, { tooLarge, unreadable: invalid, invalid }, stdin);
  const input = (() => {
    try { return parseConfigurationInput(operation, parseStrictProviderJson(text, { maxDepth: 8, maxFields: 128 })); }
    catch { throw invalid(); }
  })();
  if (Buffer.byteLength(JSON.stringify(input)) > limit) throw tooLarge();
  const success = (raw: unknown) => {
    try {
      const result = decodeConfigurationResult(operation, raw);
      return result.registrationId === input.registrationId
        && (!("name" in input && "name" in result) || input.name === result.name);
    } catch { return false; }
  };
  return { operation, input, success, key: options.get("--idempotency-key"), dataDir: options.get("--data-dir"), stateDir: options.get("--state-dir") };
}

export async function runConfigurationCommand(args: readonly string[], output: ThreadsCreateOutput, stdin?: Input): Promise<void> {
  const { operation, input, success, key, dataDir, stateDir } = await parseConfigurationCommand(args, stdin);
  const paths = resolveAppPaths(dataDir, stateDir);
  if (configurationWrite(operation)) return runLifecycleMutation({ operation, input, success, key }, paths, output);
  const maxResponseBytes = configurationLargeReads.some(id => id === operation) ? CONFIGURATION_VALUE_BYTES : undefined;
  return runOnlineRead({ path: `/api/operations/${operation}`, input, success, maxResponseBytes }, paths, output.write);
}
