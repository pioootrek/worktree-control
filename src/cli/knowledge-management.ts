import { readFileSync, statSync } from "node:fs";
import type { AppPaths } from "../server/paths";
import { knowledgeSchemas, knowledgeRequestLimit, type KnowledgeOperation, type KnowledgeFailure } from "../shared/contracts/knowledge";
import { localDashboardEndpoint, readServiceAccess } from "./service-access";
import { acquireControllerLock } from "../server/controller-lock";
import { SqliteStateStore } from "../server/sqlite-store";
import { authenticateOfflineActor } from "./offline-actor";
import { cliCredential, KNOWLEDGE_CREDENTIAL_REQUIRED, KNOWLEDGE_CREDENTIAL_VARIABLES, OWNER_CREDENTIAL_REQUIRED, OWNER_CREDENTIAL_VARIABLES } from "./credentials";
import { executeHubImport, planHubImport, loadAttachmentLimits, knowledgeFailure, KnowledgeError, type HubImportPlanOptions, type HubImportPlan } from "../server/modules/knowledge";
import { isKnowledgeProjectId } from "../server/modules/identity";
import { legacyKnowledgeRefusal } from "./knowledge-operations";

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

export function runHubImportExecuteCommand(args: string[], paths: AppPaths, dependencies: {
  write?: (line: string) => void;
  environment?: Readonly<Record<string, string | undefined>>;
  /** Test seam replacing re-planning against the pinned Hub validator. */
  verifyPlan?: (plan: HubImportPlan) => HubImportPlan;
} = {}): void {
  const allowed = new Set(["--plan-file", "--target-id", "--target-name", "--batch-id", "--chunk-size", "--expected-target-revision"]);
  for (let index=1;index<args.length;index+=2) if(!allowed.has(args[index]!)||!args[index+1]||args[index+1]!.startsWith("--")) throw new Error("Usage: knowledge execute-import --plan-file <path> --target-id <id> --target-name <name> [--batch-id <id>] [--chunk-size <1..500>] [--expected-target-revision <revision>]");
  // The raw argument, before the plan is read or the store is opened; executeHubImport checks it again.
  const targetProjectId=option(args,"--target-id");
  if(!isKnowledgeProjectId(targetProjectId)) throw new Error("invalid_request: Target project ID must be 1 to 160 characters: a letter or digit, then letters, digits, '.', '_', ':' or '-'.");
  const file=option(args,"--plan-file"); if(statSync(file).size>64*1024*1024) throw new Error("limit_exceeded: Import plan is too large.");
  let plan:HubImportPlan; try{plan=JSON.parse(readFileSync(file,"utf8")) as HubImportPlan;}catch{throw new Error("invalid_request: Invalid import plan JSON.");}
  const token=cliCredential(dependencies.environment??process.env,OWNER_CREDENTIAL_VARIABLES);
  const chunkRaw=args.includes("--chunk-size")?option(args,"--chunk-size"):undefined,chunkSize=chunkRaw===undefined?undefined:Number(chunkRaw);
  if(chunkSize!==undefined&&(!Number.isInteger(chunkSize)||chunkSize<1||chunkSize>500)) throw new Error("invalid_request: Chunk size must be between 1 and 500.");
  const revisionRaw=args.includes("--expected-target-revision")?option(args,"--expected-target-revision"):undefined,expectedTargetRevision=revisionRaw===undefined?undefined:Number(revisionRaw);
  if(expectedTargetRevision!==undefined&&(!Number.isInteger(expectedTargetRevision)||expectedTargetRevision<1)) throw new Error("invalid_request: Expected target revision must be positive.");
  const lock=acquireControllerLock(paths.controllerLockPath);
  try{const store=SqliteStateStore.open(paths.databasePath, lock);try{const {identity,actor}=authenticateOfflineActor(store,token,OWNER_CREDENTIAL_REQUIRED);
    const result=executeHubImport(store,identity,actor,{plan,targetProjectId,targetProjectName:option(args,"--target-name"),batchId:args.includes("--batch-id")?option(args,"--batch-id"):undefined,chunkSize,expectedTargetRevision,attachmentDirectory:paths.knowledgeAttachmentDirectory,limits:loadAttachmentLimits(paths.dataDirectory)},undefined,dependencies.verifyPlan);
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
 * The operations still served by the legacy `/api/knowledge` route until
 * their own steps: the attachment family (D3-2c) and project archive, restore
 * and runtime linking (D3-3). Every other Knowledge operation runs through
 * `knowledge <name>` on the operations surface (`knowledge-operations.ts`).
 */
export const LEGACY_HTTP_OPERATIONS: readonly string[] = Object.freeze([
  "archive_project", "restore_project", "link_runtime",
  "attachments", "attachment_policy", "check_attachment_batch", "attachment", "create_attachment",
]);

export async function runKnowledgeCommand(args: string[], paths: AppPaths, dependencies: {
  write?: (line: string) => void;
  environment?: Readonly<Record<string, string | undefined>>;
} = {}): Promise<void> {
  if (args[0] === "plan-import") { runHubImportPlanCommand(args, dependencies.write, options => planHubImport({ ...options, limits: loadAttachmentLimits(paths.dataDirectory) })); return; }
  if (args[0] === "execute-import") { runHubImportExecuteCommand(args, paths, dependencies); return; }
  const operation = args[0];
  // The content operations, the thread write and the removed project reads never reach /api/knowledge (D3-2b).
  const moved = operation === undefined ? undefined : legacyKnowledgeRefusal(operation);
  if (moved !== undefined) throw new Error(moved);
  if (!operation || !LEGACY_HTTP_OPERATIONS.includes(operation) || !Object.hasOwn(knowledgeSchemas, operation)) {
    throw new Error(`Usage: knowledge <${LEGACY_HTTP_OPERATIONS.join("|")}> [--json '<input> ' | --input-file <path>]`);
  }
  if (args.length !== 1 && !(args.length === 3 && ["--json", "--input-file"].includes(args[1]!))) throw new Error("Use --json or --input-file with one JSON object.");
  let source = "{}";
  if (args[1] === "--input-file") {
    if (statSync(args[2]!).size > 14_100_000) throw new Error("limit_exceeded: Knowledge input exceeds the maximum operation size.");
    source = readFileSync(args[2]!, "utf8");
  } else if (args[1] === "--json") source = args[2]!;
  let input: unknown;
  try { input = JSON.parse(source); } catch { throw new Error("invalid_request: Invalid JSON."); }
  const parsed = knowledgeSchemas[operation as KnowledgeOperation].safeParse(input);
  if (!parsed.success) throw new Error("invalid_request: Invalid knowledge input.");
  const body = JSON.stringify({ operation, input: parsed.data });
  if (Buffer.byteLength(body) > knowledgeRequestLimit(operation)) throw new Error("limit_exceeded: Knowledge request exceeds its operation limit.");
  // Without a credential the controller's active mode decides: open mode acts anonymously.
  const token = cliCredential(dependencies.environment ?? process.env, KNOWLEDGE_CREDENTIAL_VARIABLES);
  const access = readServiceAccess(paths.serviceAccessPath);
  if (!access) throw new Error("Controller unavailable. Knowledge CLI requires the running service.");
  const response = await fetch(`${localDashboardEndpoint(access).replace(/\/$/, "")}/api/knowledge`, {
    method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body, redirect: "error", signal: AbortSignal.timeout(30000),
  });
  const result = await response.json() as KnowledgeFailure;
  if (response.status === 401 && !token) throw new Error(KNOWLEDGE_CREDENTIAL_REQUIRED);
  if (!response.ok) throw new Error(JSON.stringify(result));
  (dependencies.write ?? console.log)(JSON.stringify(result, null, 2));
}
