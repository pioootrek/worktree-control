import { runOfflineWorkerRecovery } from "../server/bootstrap/offline-worker-recovery";
import { resolveAppPaths } from "../server/paths";
import { parseWorkerRecoveryInput, WORKER_RECOVERY_INVALID_INPUT, type WorkerRecoveryOperationId, type WorkerRecoveryRequest } from "../shared/contracts/worker-recovery-operations";
import { knowledgeInputRefusal, runLockOnlyOperation, type ThreadsCreateOutput } from "./session-describe";

const PATHS = ["--data-dir", "--state-dir"];
const COMMANDS: Readonly<Record<string, { operation: WorkerRecoveryOperationId; flags: Readonly<Record<string, string>> }>> = Object.freeze({
  inspect: { operation: "worker.recovery_inspect", flags: { "--attempt-id": "attemptId" } },
  reconcile: { operation: "worker.recovery_reconcile", flags: { "--attempt-id": "attemptId", "--operation-id": "operationId" } },
});

/** The verb may follow the path options, as for the rest of `remote-verification`. */
function verb(args: readonly string[]): number {
  let index = 0;
  while (PATHS.includes(args[index] ?? "")) index += 2;
  return index;
}
/** Whether `remote-verification ARGS` is `inspect` or `reconcile`. */
export function isWorkerRecoveryCommand(args: readonly string[]): boolean { return Object.hasOwn(COMMANDS, args[verb(args)] ?? ""); }
export function workerRecoveryWrite(args: readonly string[]): boolean { return args[verb(args)] === "reconcile"; }

export function parseWorkerRecoveryCommand(args: readonly string[]) {
  const invalid = () => knowledgeInputRefusal(workerRecoveryWrite(args), "invalid_request", WORKER_RECOVERY_INVALID_INPUT);
  if (!isWorkerRecoveryCommand(args)) throw invalid();
  const at = verb(args), { operation, flags } = COMMANDS[args[at]!]!;
  const given = new Map<string, string>(), rest = [...args.slice(0, at), ...args.slice(at + 1)];
  for (let index = 0; index < rest.length; index += 2) {
    const name = rest[index]!, value = rest[index + 1];
    if ((!Object.hasOwn(flags, name) && !PATHS.includes(name)) || given.has(name) || !value || value.startsWith("--")) throw invalid();
    given.set(name, value);
  }
  try {
    const input = parseWorkerRecoveryInput(operation, Object.fromEntries(Object.entries(flags).flatMap(([flag, field]) => given.has(flag) ? [[field, given.get(flag)]] : [])));
    return { request: { operation, input } as WorkerRecoveryRequest, dataDir: given.get("--data-dir"), stateDir: given.get("--state-dir") };
  } catch { throw invalid(); }
}

/** `remote-verification inspect` and `reconcile`. The authority is the lock of a stopped controller; no credential is read. */
export async function runWorkerRecoveryCommand(args: readonly string[], output: ThreadsCreateOutput): Promise<void> {
  const { request, dataDir, stateDir } = parseWorkerRecoveryCommand(args), paths = resolveAppPaths(dataDir, stateDir);
  await runLockOnlyOperation({ write: request.operation === "worker.recovery_reconcile", offlineRequired: "worker_recovery_offline_required",
    run: lock => runOfflineWorkerRecovery(request, { paths, lock }) }, paths, output);
}
