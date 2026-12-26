import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import packageJson from "../../package.json";
import { runOfflineBackup, type OfflineBackupRequest } from "../server/bootstrap/offline-backups";
import type { ControllerLock } from "../server/controller-lock";
import { resolveAppPaths } from "../server/paths";
import { OPERATIONS_HTTP_LIMITS } from "../server/transports/operations-http";
import { BACKUP_VERIFICATION_EXTENSION_MS } from "../server/transports/runtime-limits";
import {
  BACKUP_INVALID_INPUT, backupMutationIds, parseBackupInput, type BackupMutationId, type BackupOperationId, type BackupRequest,
} from "../shared/contracts/backup-operations";
import { decodeBackupResult } from "../shared/contracts/backup-results";
import { backupIdSchema } from "../shared/contracts/backups";
import { knowledgeInputRefusal, runBackupMutation, runOnlineRead, type ThreadsCreateOutput } from "./session-describe";

const KEY = /^[A-Za-z0-9._:-]{1,128}$/;
const PATHS = ["--data-dir", "--state-dir"];
interface Command { operation: BackupOperationId; values: number; flags: readonly string[]; input(values: string[], flags: ReadonlyMap<string, string>): Record<string, unknown> }
const number = (value: string | undefined) => value !== undefined && /^[0-9]{1,16}$/.test(value) ? Number(value) : value;

/** `backup VERB` and `backup remote VERB`. A relative path is resolved here: the controller has another working directory. */
const COMMANDS: Readonly<Record<string, Command>> = Object.freeze({
  overview: { operation: "backup.overview", values: 0, flags: [], input: () => ({}) },
  create: { operation: "backup.create", values: 1, flags: ["--idempotency-key"], input: ([directory]) => directory === undefined ? {} : { path: resolve(directory) } },
  preview: { operation: "backup.preview", values: 1, flags: [], input: ([backupId]) => ({ backupId }) },
  restore: { operation: "backup.restore", values: 1, flags: ["--idempotency-key", "--confirm"], input: ([source = ""], flags) => ({
    ...(backupIdSchema.safeParse(source).success ? { backupId: source } : source ? { path: resolve(source) } : {}), confirmation: flags.get("--confirm"),
  }) },
  status: { operation: "backup.status", values: 1, flags: ["--idempotency-key", "--request"], input: ([operationId], flags) => ({
    ...(operationId === undefined ? {} : { operationId }), ...(flags.has("--idempotency-key") ? { idempotencyKey: flags.get("--idempotency-key") } : {}), ...(flags.has("--request") ? { request: flags.get("--request") } : {}),
  }) },
  "remote status": { operation: "backup.remote_status", values: 0, flags: [], input: () => ({}) },
  "remote reupload": { operation: "backup.remote_reupload", values: 1, flags: ["--idempotency-key"], input: ([backupId]) => ({ backupId }) },
  "remote retry": { operation: "backup.remote_retry", values: 1, flags: ["--idempotency-key", "--generation"], input: ([backupId], flags) => ({ backupId, generation: number(flags.get("--generation")) }) },
  "remote rebind": { operation: "backup.remote_rebind", values: 0, flags: ["--from", "--target-config", "--generation"], input: (_values, flags) => ({
    from: flags.get("--from"), targetConfigPath: flags.has("--target-config") ? resolve(flags.get("--target-config")!) : undefined, generation: number(flags.get("--generation")),
  }) },
});

const commandOf = (args: readonly string[]) => {
  const words = args[0] === "remote" ? 2 : 1, name = args.slice(0, words).join(" ");
  return Object.hasOwn(COMMANDS, name) ? { command: COMMANDS[name]!, rest: args.slice(words) } : null;
};
const mutation = (operation: BackupOperationId): operation is BackupMutationId => backupMutationIds.some(id => id === operation);

/** Whether the command writes, and therefore reports an effect with each refusal. */
export function backupWrite(args: readonly string[]): boolean { const found = commandOf(args); return found !== null && mutation(found.command.operation); }

export function parseBackupCommand(args: readonly string[]) {
  const invalid = () => knowledgeInputRefusal(backupWrite(args), "invalid_request", BACKUP_INVALID_INPUT);
  const found = commandOf(args);
  if (!found) throw invalid();
  const { command, rest } = found, flags = new Map<string, string>(), values: string[] = [];
  for (let index = 0; index < rest.length; index++) {
    const argument = rest[index]!;
    if (!argument.startsWith("--")) { values.push(argument); continue; }
    const value = rest[++index];
    if (![...command.flags, ...PATHS].includes(argument) || flags.has(argument) || !value || value.startsWith("--")) throw invalid();
    flags.set(argument, value);
  }
  const key = flags.get("--idempotency-key");
  if (values.length > command.values || (key !== undefined && !KEY.test(key))) throw invalid();
  try {
    const input = parseBackupInput(command.operation, command.input(values, flags));
    return { request: { operation: command.operation, input } as BackupRequest, key, dataDir: flags.get("--data-dir"), stateDir: flags.get("--state-dir") };
  } catch { throw invalid(); }
}

/** A valid DTO about another copy or request is still a failed delivery. */
function answers({ operation, input }: BackupRequest, raw: unknown): boolean {
  try {
    const result = decodeBackupResult(operation, raw);
    if (operation === "backup.restore") return "backupId" in result && result.backupId === (input.backupId ?? null);
    if (operation === "backup.status") return input.operationId === undefined ? "kind" in result && result.kind === input.request : "operationId" in result && result.operationId === input.operationId;
    if (operation === "backup.preview") return "backup" in result && result.backup.id === input.backupId;
    if (operation === "backup.remote_reupload" || operation === "backup.remote_retry") return "backupId" in result && result.backupId === input.backupId;
    return true;
  } catch { return false; }
}

const offlineCapable = (request: BackupRequest): request is OfflineBackupRequest => request.operation === "backup.create" || request.operation === "backup.restore" || request.operation === "backup.remote_rebind";

export async function runBackupCommand(args: readonly string[], output: ThreadsCreateOutput, note: (line: string) => void = line => { process.stderr.write(`${line}\n`); }): Promise<void> {
  const { request, key: given, dataDir, stateDir } = parseBackupCommand(args), { operation, input } = request;
  const paths = resolveAppPaths(dataDir, stateDir);
  const success = (value: unknown) => answers(request, value);
  if (!mutation(operation)) {
    return runOnlineRead({ path: `/api/operations/${operation}`, input, success, maxResponseBytes: OPERATIONS_HTTP_LIMITS.operationResponseBytes[operation] }, paths, output.write,
      operation === "backup.preview" ? 15_000 + BACKUP_VERIFICATION_EXTENSION_MS : undefined);
  }
  // Both a copy and a restore outlive this command, so the caller learns the key that finds the request again.
  const key = given ?? (operation === "backup.create" || operation === "backup.restore" ? randomUUID() : undefined);
  if (key !== undefined && given === undefined) note(`Idempotency key: ${key}`);
  return runBackupMutation({ operation, input, key, success,
    ...(offlineCapable(request) ? { offline: (lock: ControllerLock) => runOfflineBackup(request, key ?? randomUUID(), { paths, lock, applicationVersion: packageJson.version }) } : {}),
  }, paths, output);
}
