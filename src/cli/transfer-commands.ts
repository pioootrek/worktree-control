import { resolve } from "node:path";
import packageJson from "../../package.json";
import { resolveAppPaths } from "../server/paths";
import {
  decodeProjectTransferResult, parseProjectTransferInput, TRANSFER_INVALID_INPUT, type ProjectTransferId,
} from "../shared/contracts/project-transfer";
import { knowledgeInputRefusal, runProjectTransfer, type ThreadsCreateOutput } from "./session-describe";

const OPERATIONS: Readonly<Record<string, ProjectTransferId>> = Object.freeze({
  export: "knowledge.project_export", import: "knowledge.project_import", create: "project.create_from_import",
});
const FLAGS = ["--idempotency-key", "--data-dir", "--state-dir"];

/** `export|import PROJECT_ID DIRECTORY` or `create DIRECTORY`. A relative directory is resolved here; the controller has another working directory. */
export function parseTransferCommand(args: readonly string[]) {
  const invalid = () => knowledgeInputRefusal(true, "invalid_request", TRANSFER_INVALID_INPUT);
  const verb = args[0] ?? "", operation = Object.hasOwn(OPERATIONS, verb) ? OPERATIONS[verb] : undefined;
  if (!operation) throw invalid();
  const flags = new Map<string, string>(), values: string[] = [];
  for (let index = 1; index < args.length; index++) {
    const argument = args[index]!;
    if (!argument.startsWith("--")) { values.push(argument); continue; }
    const value = args[++index];
    if (!FLAGS.includes(argument) || flags.has(argument) || !value || value.startsWith("--")) throw invalid();
    flags.set(argument, value);
  }
  const key = flags.get("--idempotency-key"), directory = values.pop();
  if (!directory || values.length !== (operation === "project.create_from_import" ? 0 : 1) || (key !== undefined && !/^[A-Za-z0-9._:-]{1,128}$/.test(key))) throw invalid();
  try {
    const input = parseProjectTransferInput(operation, { ...(values.length ? { projectId: values[0] } : {}), directory: resolve(directory) });
    return { operation, input, key, dataDir: flags.get("--data-dir"), stateDir: flags.get("--state-dir") };
  } catch { throw invalid(); }
}

export async function runTransferCommand(args: readonly string[], output: ThreadsCreateOutput): Promise<void> {
  const { operation, input, key, dataDir, stateDir } = parseTransferCommand(args);
  await runProjectTransfer({
    operation, input, key, applicationVersion: packageJson.version,
    success(value) {
      try {
        const { projectId } = decodeProjectTransferResult(operation, value);
        return !("projectId" in input) || input.projectId === projectId;
      } catch { return false; }
    },
  }, resolveAppPaths(dataDir, stateDir), output);
}
