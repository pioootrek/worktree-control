import { readFileSync, statSync } from "node:fs";
import type { AppPaths } from "../server/paths";
import { acquireControllerLock } from "../server/controller-lock";
import { SqliteStateStore } from "../server/sqlite-store";
import { executeLocalHubImport, planHubImport, loadAttachmentLimits, knowledgeFailure, KnowledgeError, type HubImportPlanOptions, type HubImportPlan } from "../server/modules/knowledge";
import { isKnowledgeProjectId } from "../server/modules/identity";
import { legacyKnowledgeRefusal } from "./knowledge-operations";

/**
 * The local Knowledge commands this module serves: the Hub import plan and its
 * offline execution. Every Knowledge operation, the thread write and the
 * removed names are routed to `knowledge-operations.ts` first; nothing here
 * reads a credential or sends a request to the controller.
 */
const LOCAL_COMMANDS: ReadonlySet<string> = new Set(["plan-import", "execute-import"]);

export const KNOWLEDGE_USAGE = "Usage: knowledge plan-import --repository <path> --commit <sha> --source-id <id> --validator-repository <path>"
  + " | knowledge execute-import --plan-file <path> --target-id <id> --target-name <name> [--batch-id <id>] [--chunk-size <1..500>]"
  + " [--expected-target-revision <revision>]"
  + " | knowledge threads create --project ID --title TEXT (--body TEXT | --body-file PATH|-)"
  + " | knowledge OPERATION [--json JSON | --input-file PATH|-] [--idempotency-key KEY]";

/**
 * Refuses, before any path, handoff check, file, lock, store or request, a
 * `knowledge` command that names neither a local import command nor a name the
 * operations command owns or removed: the latter are routed before this. `args`
 * are the arguments after `knowledge`, with the path options extracted.
 */
export function assertLocalKnowledgeCommand(args: readonly string[]): void {
  const [name] = args;
  const moved = name === undefined ? undefined : legacyKnowledgeRefusal(name);
  if (moved !== undefined) throw new Error(moved);
  if (name === undefined || !LOCAL_COMMANDS.has(name)) throw new Error(KNOWLEDGE_USAGE);
}

function option(args: string[], name: string): string {
  const index = args.indexOf(name), value = index < 0 ? undefined : args[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} is required.`);
  return value;
}

export function runHubImportPlanCommand(args: string[], write: (line: string) => void = console.log,
  planner: (options: HubImportPlanOptions) => HubImportPlan = planHubImport): void {
  const allowed = new Set(["--repository", "--commit", "--source-id", "--validator-repository"]);
  for (let index = 1; index < args.length; index += 2) if (!allowed.has(args[index]!) || !args[index + 1] || args[index + 1]!.startsWith("--")) throw new Error("Usage: knowledge plan-import --repository <path> --commit <sha> --source-id <id> --validator-repository <path>");
  try {
    write(JSON.stringify(planner({ repository: option(args, "--repository"), commit: option(args, "--commit"), sourceId: option(args, "--source-id"), validatorRepository: option(args, "--validator-repository") }), null, 2));
  } catch (error) {
    if (error instanceof KnowledgeError) throw new Error(error.details ? JSON.stringify(knowledgeFailure(error).body) : `${error.code}: ${error.message}`);
    throw error;
  }
}

/**
 * `knowledge execute-import` (row 7.41): a local maintenance command that runs
 * as the reserved operator (`operator`, `local_lock`) under the offline
 * controller lock, through `executeLocalHubImport`. It reads no credential,
 * environment variable or owner session and has no remote fallback: while a
 * controller owns the lock the command is refused before the store is opened.
 * Arguments, the target ID grammar, the plan size and JSON, the chunk size and
 * the expected revision are checked before the lock; the coordinator keeps
 * the plan, attachment and resumption checks and the lock checks between its
 * durable steps. The new project receives no grant for the operator.
 */
export function runHubImportExecuteCommand(args: string[], paths: AppPaths, dependencies: {
  write?: (line: string) => void;
  /** Test seam replacing re-planning against the pinned Hub validator. */
  verifyPlan?: (plan: HubImportPlan) => HubImportPlan;
} = {}): void {
  const allowed = new Set(["--plan-file", "--target-id", "--target-name", "--batch-id", "--chunk-size", "--expected-target-revision"]);
  for (let index=1;index<args.length;index+=2) if(!allowed.has(args[index]!)||!args[index+1]||args[index+1]!.startsWith("--")) throw new Error("Usage: knowledge execute-import --plan-file <path> --target-id <id> --target-name <name> [--batch-id <id>] [--chunk-size <1..500>] [--expected-target-revision <revision>]");
  // The raw argument, before the plan is read or the store is opened; executeLocalHubImport checks it again.
  const targetProjectId=option(args,"--target-id");
  if(!isKnowledgeProjectId(targetProjectId)) throw new Error("invalid_request: Target project ID must be 1 to 160 characters: a letter or digit, then letters, digits, '.', '_', ':' or '-'.");
  const file=option(args,"--plan-file"); if(statSync(file).size>64*1024*1024) throw new Error("limit_exceeded: Import plan is too large.");
  let plan:HubImportPlan; try{plan=JSON.parse(readFileSync(file,"utf8")) as HubImportPlan;}catch{throw new Error("invalid_request: Invalid import plan JSON.");}
  const chunkRaw=args.includes("--chunk-size")?option(args,"--chunk-size"):undefined,chunkSize=chunkRaw===undefined?undefined:Number(chunkRaw);
  if(chunkSize!==undefined&&(!Number.isInteger(chunkSize)||chunkSize<1||chunkSize>500)) throw new Error("invalid_request: Chunk size must be between 1 and 500.");
  const revisionRaw=args.includes("--expected-target-revision")?option(args,"--expected-target-revision"):undefined,expectedTargetRevision=revisionRaw===undefined?undefined:Number(revisionRaw);
  if(expectedTargetRevision!==undefined&&(!Number.isInteger(expectedTargetRevision)||expectedTargetRevision<1)) throw new Error("invalid_request: Expected target revision must be positive.");
  const lock=acquireControllerLock(paths.controllerLockPath);
  try{const store=SqliteStateStore.open(paths.databasePath, lock);try{
    const result=executeLocalHubImport(store,lock,{plan,targetProjectId,targetProjectName:option(args,"--target-name"),batchId:args.includes("--batch-id")?option(args,"--batch-id"):undefined,chunkSize,expectedTargetRevision,attachmentDirectory:paths.knowledgeAttachmentDirectory,limits:loadAttachmentLimits(paths.dataDirectory)},undefined,dependencies.verifyPlan);
    (dependencies.write??console.log)(JSON.stringify(result,null,2));
  }finally{store.close();}}finally{lock.release();}
}

/** Extract global path options before the operation's strict argument validation. */
export function parseKnowledgeCommandArgs(raw: string[]): { args: string[]; dataDir?: string; stateDir?: string } {
  const result: { args: string[]; dataDir?: string; stateDir?: string } = { args: [] };
  for (let index = 0; index < raw.length; index++) {
    const arg = raw[index];
    if (arg === "--data-dir" || arg === "--state-dir") {
      const value = raw[++index];
      if (!value || value.startsWith("--")) throw new Error(`${arg} requires a directory path.`);
      result[arg === "--data-dir" ? "dataDir" : "stateDir"] = value;
    } else {
      result.args.push(arg);
      // Input values are opaque; a file name must never become a global flag.
      if ((arg === "--json" || arg === "--input-file") && index + 1 < raw.length) result.args.push(raw[++index]);
    }
  }
  return result;
}

/**
 * `knowledge plan-import` and `knowledge execute-import`. The legacy
 * `/api/knowledge` route is gone (D3-3b): a name of the operations command,
 * removed or not, gets its terminal refusal, and every other name the usage,
 * before any file, credential, lock or request.
 */
export async function runKnowledgeCommand(args: string[], paths: AppPaths, dependencies: {
  write?: (line: string) => void;
} = {}): Promise<void> {
  assertLocalKnowledgeCommand(args);
  if (args[0] === "plan-import") { runHubImportPlanCommand(args, dependencies.write, options => planHubImport({ ...options, limits: loadAttachmentLimits(paths.dataDirectory) })); return; }
  // The import reads no credential: only the output seam reaches it.
  runHubImportExecuteCommand(args, paths, { write: dependencies.write });
}
