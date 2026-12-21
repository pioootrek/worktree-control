import type { DatabaseAdmission } from "../server/database-admission";
import type { SystemGitWorktreeReader } from "../server/git-worktrees";
import type { ConfiguredProjectMutationOptions } from "../server/bootstrap/operations-runtime";
import type { GodotWebServiceOptions } from "../server/modules/godot-web";
import type { RemoteConnectionStore } from "../server/modules/remote-verification";
import type { StateStore } from "../server/state-store";
import { createGodotWebRuntime } from "./godot-web-runtime";
import { remoteExecutionSettled, type ReconciledReceipts } from "./remote-execution-settlement";

/**
 * What the offline composition reads from the store it is given: the one
 * store the offline command opened under the held controller lock. Every
 * call happens inside that store's admission.
 */
export type OfflineProjectMutationStore = Pick<StateStore, "countTestRuns" | "getTestRun" | "getProject" | "setProjectGodotWeb" | "recordProjectEvent">
  & { readonly remoteConnection: Pick<RemoteConnectionStore, "receipts">; readonly admission: Pick<DatabaseAdmission, "run"> };

export interface OfflineProjectMutationConfig {
  store: OfflineProjectMutationStore;
  /** The command's own Git reader; its owner closes it after `settle`. */
  git: Pick<SystemGitWorktreeReader, "canonicalRepositoryPath" | "list" | "observe">;
  /** The installation's state directory: Godot Web keeps its generations under `<stateDirectory>/godot-web`, as the controller does. */
  stateDirectory: string;
  /**
   * The audited reconciliations the trusted recovery policy verified before
   * the runner ran, under the held lock and outside admission
   * (`readReconciledReceipts`). Settlement recognizes only those receipts
   * with the policy's inputs unchanged; report and acknowledgement progress
   * is not one of them.
   */
  reconciled: ReconciledReceipts;
}

export interface OfflineProjectMutations {
  /** The project mutation options of the offline runtime (`buildOfflineOperationsRuntime`). */
  readonly options: ConfiguredProjectMutationOptions;
  /**
   * Ends the composition: refuses every later hold, then runs the deferred
   * cleanup of each committed detach once and waits for it, then closes the
   * Godot Web service. Call it after the runner returned and before the store
   * closes. Never rejects and starts no process.
   */
  settle(): Promise<void>;
}

/** A runtime seam that no offline project mutation reaches: there is no controller, runtime or queue. */
const noRuntime = (): never => { throw new Error("No controller runtime offline."); };

/**
 * The six project mutations for the offline operator (D3-3b), under the held
 * controller lock: no controller runs, so no managed server, export, queue or
 * worker exists in this process, and this command starts none.
 *
 * - Git, launch commands and the Godot Web validator are the controller's own
 *   kinds (`SystemGitWorktreeReader`, `createGodotWebRuntime` over the
 *   installation's state directory), so a registration prepared offline
 *   stores the command the controller would.
 * - The registration hold is exclusive per ID within this command and is
 *   refused once `settle` began. The singleton lock already excludes every
 *   other owner, so nothing else can hold or start the registration.
 * - Settlement, last before the commit point of a move or detach, refuses a
 *   durable queued or running test run of the registration, and, over the
 *   receipts read then, a remote execution whose cleanup is unconfirmed
 *   (`remoteExecutionSettled`) when its local run belongs to the registration
 *   or cannot be read. A reconciliation counts only as `config.reconciled`
 *   recognizes it, as the controller's settlement does. No runtime work
 *   outside the store can exist offline. Nothing is cancelled, interrupted,
 *   stopped or marked.
 * - A committed detach defers its cleanup: `settle` removes the
 *   registration's own Godot Web generations (`GodotWebService.forget`) once
 *   a fresh admitted read confirms no registration has the ID, as the
 *   controller's cleanup off its lifecycle chain does. No other directory is
 *   touched: no log prune or other sweep runs offline; the controller prunes
 *   test logs left without a run at its next start.
 * - Change notifications go nowhere: no listener or dashboard exists.
 */
export function createOfflineProjectMutations(config: OfflineProjectMutationConfig): OfflineProjectMutations {
  const { store, git, reconciled } = config;
  if (typeof reconciled?.has !== "function") throw new TypeError("Offline project mutations need the pre-assessed reconciled receipts.");
  const preview = createGodotWebRuntime(config.stateDirectory, {
    store, git,
    processes: { statusSummary: noRuntime },
    jobs: { enqueue: noRuntime, cancel: noRuntime },
    lifecycle: { serialized: noRuntime, requireProject: noRuntime, resolveWorktree: noRuntime, assertReservationAllows: noRuntime,
      requireAgentClaim: noRuntime, isProjectActive: noRuntime },
    logs: { controller() { /* No controller log offline. */ } },
    notify() { /* No dashboard offline. */ },
  } satisfies Omit<GodotWebServiceOptions, "storeRoot" | "commands">);
  const held = new Set<string>();
  const detached: string[] = [];
  let closed = false;

  const registrationSettled = (id: string): boolean => {
    if (typeof id !== "string" || id.length === 0) return false;
    if (store.countTestRuns(["queued", "running"], id) > 0) return false;
    if (!remoteExecutionSettled(id, store.remoteConnection.receipts(), runId => store.getTestRun(runId), reconciled)) return false;
    return preview.godotWeb.registrationSettled(id);
  };

  const options: ConfiguredProjectMutationOptions = {
    git, commands: preview.commands, godotWeb: preview.godotWeb,
    async acquireRegistration(id) {
      if (closed || typeof id !== "string" || id.length === 0 || held.has(id)) return null;
      held.add(id);
      let released = false;
      return Object.freeze({ release() { if (released) return; released = true; held.delete(id); } });
    },
    registrationSettled,
    // Deferred: the cleanup runs in `settle`, after the runner returned. The path names a dashboard cache entry, which only a controller has.
    registrationDetached(id) { if (!closed && typeof id === "string" && id.length > 0) detached.push(id); },
    changed() { /* No listener offline. */ },
  };

  let settled: Promise<void> | undefined;
  const cleanUp = async (): Promise<void> => {
    closed = true;
    for (const id of detached.splice(0)) {
      try {
        // Keep the generations when a registration has the ID again or its absence cannot be confirmed.
        if (await store.admission.run(() => store.getProject(id) !== null)) continue;
        await preview.godotWeb.forget(id);
      } catch { /* A failed cleanup never changes the committed detach. */ }
    }
    try { await preview.godotWeb.close(); } catch { /* No session exists offline. */ }
  };
  return Object.freeze({ options, settle: () => (settled ??= cleanUp()) });
}
