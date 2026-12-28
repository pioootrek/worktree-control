import { resolveAppPaths } from "../server/paths";
import {
  parseRemoteInput, REMOTE_INVALID_INPUT, remoteMutationIds, WORKER_CONTACT_MS, type RemoteInput, type RemoteOperationId,
} from "../shared/contracts/remote-operations";
import { decodeRemoteResult, REMOTE_LOGS_BYTES, type RemoteRequestItem, type RemoteResult } from "../shared/contracts/remote-results";
import { knowledgeInputRefusal, runLifecycleMutation, runOnlineRead, type RemoteMutationId, type ThreadsCreateOutput } from "./session-describe";
import { verbFirst } from "./verb-first";
import { visible } from "./visible-text";
import { isRemoteFailureCode } from "../shared/contracts/remote-setup-failures";
import { systemLocale, translate } from "../i18n/messages";

export const REMOTE_VERIFICATION_USAGE = "Usage: remote-verification submit PROJECT_ID --worker ID --commit SHA --preset ID [--idempotency-key KEY]"
  + " | list PROJECT_ID [--mine] [--worker ID] [--succeeded] [--cursor ID] | status REQUEST_ID | logs REQUEST_ID | cancel REQUEST_ID [--idempotency-key KEY]"
  + " | inspect [--attempt-id ID] | reconcile --attempt-id ID --operation-id ID (submit, list, status, logs and cancel take [--text])";
export const WORKER_USAGE = "Usage: worker register PROJECT_ID --worker ID --name NAME (--preset ID... | --no-presets) [--account ACCOUNT_ID]"
  + " [--replace-executor] [--idempotency-key KEY] [--text]";

const KEY = /^[A-Za-z0-9._:-]{1,128}$/;
type CommandOperation = Exclude<RemoteOperationId, "worker.poll" | "worker.report">;
interface Command {
  operation: CommandOperation;
  /** What the one positional argument names. */
  subject: "projectId" | "requestId";
  /** Flags with a value, by the input field they set. `presetIds` may repeat. */
  values: Readonly<Record<string, string>>;
  /** Fields of `values` the command also works without. */
  optional?: readonly string[];
  switches?: readonly string[];
}
const COMMANDS: Readonly<Record<string, Command>> = Object.freeze({
  "remote-verification submit": { operation: "remote_verification.submit", subject: "projectId", values: { "--worker": "workerId", "--commit": "commitSha", "--preset": "presetId" } },
  "remote-verification list": {
    operation: "remote_verification.list", subject: "projectId", switches: ["--mine", "--succeeded"],
    values: { "--worker": "workerId", "--cursor": "cursor" }, optional: ["workerId", "cursor"],
  },
  "remote-verification status": { operation: "remote_verification.get", subject: "requestId", values: {} },
  "remote-verification logs": { operation: "remote_verification.get_logs", subject: "requestId", values: {} },
  "remote-verification cancel": { operation: "remote_verification.cancel", subject: "requestId", values: {} },
  "worker register": {
    operation: "worker.register", subject: "projectId", switches: ["--no-presets", "--replace-executor"],
    values: { "--worker": "workerId", "--name": "name", "--preset": "presetIds", "--account": "accountId" }, optional: ["presetIds", "accountId"],
  },
});

/** Path options may stand before the verb of `remote-verification`. */
const ordered = (args: readonly string[]): readonly string[] => args[0] === "remote-verification" ? [args[0], ...verbFirst(args.slice(1))] : args;
/** Recovery (`inspect`, `reconcile`) needs a stopped controller and has its own entry. */
export function isRemoteOperationCommand(args: readonly string[]): boolean {
  const [command, verb] = ordered(args);
  return command === "worker" || (command === "remote-verification" && verb !== "inspect" && verb !== "reconcile");
}
const commandOf = (args: readonly string[]): Command | null => {
  const name = `${args[0]} ${args[1]}`;
  return Object.hasOwn(COMMANDS, name) ? COMMANDS[name]! : null;
};
const isWrite = (operation: RemoteOperationId): operation is RemoteMutationId => remoteMutationIds.some(id => id === operation);

/** Whether the command writes, and therefore reports an effect with each refusal. */
export function remoteOperationWrite(args: readonly string[]): boolean {
  const command = commandOf(ordered(args));
  return command !== null && isWrite(command.operation);
}

/** `given` starts with the command itself. Its grammar is a usage error; a value outside the shared contract is `invalid_remote_input`. */
export function parseRemoteOperationCommand(given: readonly string[]) {
  const args = ordered(given);
  const usage = () => new Error(args[0] === "worker" ? WORKER_USAGE : REMOTE_VERIFICATION_USAGE);
  const command = commandOf(args);
  if (!command) throw usage();
  const { operation, subject } = command, write = isWrite(operation);
  const raw: Record<string, unknown> = {}, presets: string[] = [], options = new Map<string, string>(), switches = new Set<string>();
  for (let index = 2; index < args.length; index++) {
    const argument = args[index]!;
    if (!argument.startsWith("--")) {
      if (!argument || raw[subject] !== undefined) throw usage();
      raw[subject] = argument;
      continue;
    }
    if (argument === "--text" || command.switches?.includes(argument)) {
      if (switches.has(argument)) throw usage();
      switches.add(argument);
      continue;
    }
    const value = args[++index];
    if (!value || value.startsWith("--")) throw usage();
    const field = Object.hasOwn(command.values, argument) ? command.values[argument]! : undefined;
    if (field === "presetIds") presets.push(value);
    else if (field !== undefined) {
      if (raw[field] !== undefined) throw usage();
      raw[field] = value;
    } else if (argument === "--data-dir" || argument === "--state-dir" || (write && argument === "--idempotency-key")) {
      if (options.has(argument)) throw usage();
      options.set(argument, value);
    } else throw usage();
  }
  const required = Object.values(command.values).filter(field => !command.optional?.includes(field));
  if (raw[subject] === undefined || required.some(field => raw[field] === undefined)) throw usage();
  if (operation === "worker.register") {
    // Withdrawing the project is never the result of a forgotten flag.
    if (presets.length > 0 === switches.has("--no-presets")) throw usage();
    raw.presetIds = presets;
    if (switches.has("--replace-executor")) raw.replaceExecutor = true;
  }
  if (operation === "remote_verification.list") {
    for (const filter of ["mine", "succeeded"]) if (switches.has(`--${filter}`)) raw[filter] = true;
  }
  const key = options.get("--idempotency-key");
  if (key !== undefined && !KEY.test(key)) throw knowledgeInputRefusal(write, "invalid_request", "invalid_idempotency_key");
  let input: RemoteInput<CommandOperation>;
  try { input = parseRemoteInput(operation, raw); }
  catch { throw knowledgeInputRefusal(write, "invalid_request", REMOTE_INVALID_INPUT); }
  return { operation, input, key, text: switches.has("--text"), dataDir: options.get("--data-dir"), stateDir: options.get("--state-dir"),
    success: (value: unknown) => answers(operation, input, value) };
}

/** A valid DTO about another request, worker or project is still a failed delivery. */
function answers(operation: CommandOperation, input: RemoteInput<CommandOperation>, raw: unknown): boolean {
  try {
    if (operation === "remote_verification.list") return lists(input as RemoteInput<"remote_verification.list">, raw);
    const result: Record<string, unknown> = decodeRemoteResult(operation, raw);
    return Object.entries({ ...(operation === "worker.register" ? { accountId: null } : {}), ...input }).every(([field, value]) =>
      field === "replaceExecutor" || (Array.isArray(value) ? sameMembers(value, result[field]) : result[field] === value));
  } catch { return false; }
}
/** Every listed request is of the project and within the filters that were asked for. */
function lists({ projectId, workerId, mine, succeeded }: RemoteInput<"remote_verification.list">, raw: unknown): boolean {
  return decodeRemoteResult("remote_verification.list", raw).items.every(item => item.projectId === projectId && (workerId === undefined || item.workerId === workerId)
    && (!mine || item.own) && (!succeeded || (item.phase === "completed" && item.attempt?.phase === "succeeded")));
}
function sameMembers(expected: readonly unknown[], actual: unknown): boolean {
  return Array.isArray(actual) && actual.length === expected.length && expected.every(member => actual.includes(member));
}

/** What a test runner paints its output with. Any other control sequence is still shown as its code. */
const COLOURS = /\u001b\[[0-9;]*m/g;

const table = (rows: readonly (readonly [string, string | number | null | undefined])[]) => rows
  .filter((row): row is readonly [string, string | number] => row[1] !== null && row[1] !== undefined)
  .map(([label, value]) => `${`${label}:`.padEnd(14)}${visible(String(value))}`).join("\n");

/** The `--text` form of one result. JSON stays the default and the only complete form. */
export function remoteResultText<N extends CommandOperation>(operation: N, raw: unknown): string {
  switch (operation) {
    case "remote_verification.submit": {
      const result = decodeRemoteResult("remote_verification.submit", raw);
      return table([["Request", result.requestId], ["State", result.phase], ["Project", result.projectId], ["Worker", result.workerId],
        ["Commit", result.commitSha], ["Preset", result.presetId]]);
    }
    case "remote_verification.list": return listText(decodeRemoteResult("remote_verification.list", raw));
    case "remote_verification.get": return statusText(decodeRemoteResult("remote_verification.get", raw));
    case "remote_verification.get_logs": {
      const { logs } = decodeRemoteResult("remote_verification.get_logs", raw);
      return logs.length ? logs.map(line => visible(line.replace(COLOURS, ""))).join("\n") : "No output was reported.";
    }
    case "remote_verification.cancel": {
      const result = decodeRemoteResult("remote_verification.cancel", raw);
      return table([["Request", result.requestId], ["State", result.phase], ["Cancellation", !result.cancellationRequested ? "not requested"
        // The worker still has to hear of it, so the request is not the end.
        : result.phase === "assigned" ? "requested, the end is not confirmed yet" : "requested"]]);
    }
    default: {
      const result = decodeRemoteResult("worker.register", raw);
      return table([["Worker", result.workerId], ["Name", result.name], ["Project", result.projectId],
        ["Presets", result.presetIds.join(", ") || "none, the project was withdrawn"], ["Acts as", result.accountId ?? "the installation"]]);
    }
  }
}

/** One block for each request, in the order of the answer. */
function listText({ items, nextCursor }: RemoteResult<"remote_verification.list">): string {
  // A submission whose answer was lost may still be on its way: an empty list does not say that it failed.
  if (items.length === 0) return "No matching request. A submission that is still running may appear later.";
  const locale = systemLocale(process.env);
  const blocks = items.map(item => table([
    ["Request", item.requestId], ["State", item.phase], ["Yours", item.own ? "yes" : "no"], ["Worker", item.workerId], ["Commit", item.commitSha],
    ["Preset", item.presetId], ["Submitted", item.createdAt], ["Attempt", item.attempt?.phase], ...failureRows(item.attempt, locale), ["Finished", item.attempt?.finishedAt],
    ["Cancellation", item.cancellationRequested ? "requested" : null], ["Warning", item.executionUncertain ? translate(locale, "cli.remoteUncertain") : null],
  ]));
  return [...blocks, ...(nextCursor === null ? [] : [table([["Next page", `--cursor ${nextCursor}`]])])].join("\n\n");
}

/** A code from another version of the worker has no sentence here and stands alone. */
function failureRows(attempt: RemoteRequestItem["attempt"], locale: ReturnType<typeof systemLocale>): (readonly [string, string | null])[] {
  if (!attempt?.errorCode) return [];
  return [["Error", `${attempt.failureKind}: ${attempt.errorCode}`],
    ["Reason", isRemoteFailureCode(attempt.errorCode) ? translate(locale, `workers.failure.${attempt.errorCode}`) : null]];
}

function statusText(result: RemoteResult<"remote_verification.get">): string {
  const { attempt, report } = result, locale = systemLocale(process.env);
  const connected = result.workerLastContactAt !== null && Date.now() - Date.parse(result.workerLastContactAt) <= WORKER_CONTACT_MS;
  return table([
    ["Request", result.requestId], ["State", result.phase], ["Project", result.projectId], ["Worker", result.workerId], ["Commit", result.commitSha],
    ["Preset", result.presetId], ["Submitted", result.createdAt], ["Worker seen", result.workerLastContactAt ?? "never"],
    ["Attempt", attempt && `${attempt.phase} (${attempt.attemptId})`], ["Exit code", report?.exitCode], ["Signal", report?.signal],
    ...failureRows(attempt, locale), ["Finished", attempt?.finishedAt],
    ["Cancellation", result.cancellationRequested ? "requested" : null],
    ["Waiting", result.phase === "pending" && !connected ? translate(locale, "cli.remoteWaits") : null],
    ["Warning", result.executionUncertain ? translate(locale, "cli.remoteUncertain") : null],
  ]);
}

export async function runRemoteOperationCommand(args: readonly string[], output: ThreadsCreateOutput): Promise<void> {
  const { operation, input, key, success, text, dataDir, stateDir } = parseRemoteOperationCommand(args);
  const paths = resolveAppPaths(dataDir, stateDir);
  // The shared runners write one JSON document, already checked by `success`.
  const shown: ThreadsCreateOutput = text
    ? { ...output, write: line => { output.write(remoteResultText(operation, JSON.parse(line))); } } : output;
  if (isWrite(operation)) return runLifecycleMutation({ operation, input: { ...input }, key, success }, paths, shown);
  return runOnlineRead({ path: `/api/operations/${operation}`, input: { ...input }, success,
    ...(operation === "remote_verification.get_logs" ? { maxResponseBytes: REMOTE_LOGS_BYTES } : {}) }, paths, shown.write);
}
