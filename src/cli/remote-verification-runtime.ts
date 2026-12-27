import { readFileSync } from "node:fs";
import type { GitCommandAdmission, GitWorktreeReader } from "@/server/git-worktrees";
import type { AuthenticationMode } from "@/server/modules/authentication";
import type { LogWriter } from "@/server/log-writer";
import type { ProjectLifecycle } from "@/server/modules/lifecycle";
import { RemoteVerificationWorker, type RemoteWorkerExchangeEvent, type WorkerRecoveryService } from "@/server/modules/remote-verification";
import { SystemRemoteVerificationWorkspacePreparer, SystemRemoteWorkerExecution } from "@/server/infrastructure/git";
import type { SqliteStateStore } from "@/server/sqlite-store";
import { ProjectTestCommandResolver } from "@/server/test-command";
import type { TestJobManager } from "@/server/test-job-manager";
import { createRemoteVerificationServer } from "@/server/transports/remote-verification-http";
import { HttpRemoteWorkerTransport } from "@/server/transports/remote-worker-http";
import type { OperationsHttpRuntime } from "@/server/transports/operations-http";
import { readRemoteWorkerToken, type RemoteVerificationConfig } from "./remote-verification";
import { assertWorkerListenerExposure } from "./worker-listener-exposure";

const EXCHANGE_LOG_EVENTS = {
  refused: "remote_verification.worker_exchange_refused",
  unreachable: "remote_verification.worker_exchange_unreachable",
  credential_unusable: "remote_verification.worker_credential_unusable",
  restored: "remote_verification.worker_exchange_restored",
  report_refused: "remote_verification.worker_report_refused",
  assignment_not_accepted: "remote_verification.worker_assignment_not_accepted",
} as const satisfies Record<RemoteWorkerExchangeEvent["state"], string>;
function logExchange(logs: Pick<LogWriter, "controller">, { state, ...details }: RemoteWorkerExchangeEvent): void {
  logs.controller(EXCHANGE_LOG_EVENTS[state], details);
}

export function createRemoteVerificationRuntime(config: RemoteVerificationConfig | null, dependencies: {
  store: SqliteStateStore; mode: AuthenticationMode; logs: Pick<LogWriter, "controller">; jobs: TestJobManager; lifecycle: ProjectLifecycle; git: GitWorktreeReader; admission: GitCommandAdmission; recovery: WorkerRecoveryService;
}) {
  const { store, mode, logs, jobs, lifecycle, git, admission, recovery } = dependencies;
  if (config?.listener && assertWorkerListenerExposure(config.listener, mode) === "acknowledged") logs.controller("remote_verification.open_mode_exposure_acknowledged");
  // Executions a stopped controller left open stay uncertain until their worker reports again; an assignment
  // without a report is only delivered again. Both are readable without a configuration, so this needs none.
  store.markRemoteVerificationAttemptsUncertain(new Date().toISOString());
  if (!config) return null;
  jobs.configurePathAdmission(paths => recovery.assertPathsAvailable(paths));
  const listener = config.listener ? createRemoteVerificationServer({
    allowLoopbackHttpFixture: config.listener.allowLoopbackHttpFixture,
    ...(config.listener.keyFile && config.listener.certFile ? { tls: { key: readFileSync(config.listener.keyFile), cert: readFileSync(config.listener.certFile) } } : {}),
  }) : null;
  const workerConfig = config.worker;
  // Read again for every request, so a replaced file takes effect without a restart.
  const credential = () => workerConfig?.tokenFile === undefined ? null : readRemoteWorkerToken(workerConfig.tokenFile);
  credential();
  const worker = workerConfig ? new RemoteVerificationWorker(workerConfig.workerId, store.remoteConnection, jobs, id => store.getTestRun(id),
    new SystemRemoteWorkerExecution(workerConfig.workerId, workerConfig.mappings, store, lifecycle, git, new ProjectTestCommandResolver(),
      new SystemRemoteVerificationWorkspacePreparer(workerConfig.workspaceRoot, admission,
        failure => logs.controller("remote_verification.worker_git_failed", { ...failure })), workerConfig.workspaceRoot, recovery),
    new HttpRemoteWorkerTransport(workerConfig.origin, workerConfig.workerId, credential, workerConfig.allowLoopbackHttpFixture), receipt => recovery.isReconciled(receipt), store.admission,
    undefined, event => logExchange(logs, event)) : null;
  return {
    listenerOpen: () => listener?.server.listening === true,
    stopOperations: () => listener?.stopOperations(),
    async start(operations?: OperationsHttpRuntime) {
      if (operations) listener?.mountOperations(operations);
      if (listener && config.listener) await new Promise<void>((resolve, reject) => {
        listener.server.once("error", reject);
        listener.server.listen(config.listener!.port, config.listener!.host, () => { listener.server.off("error", reject); resolve(); });
      });
      worker?.start();
    },
    async close() { listener?.stopOperations(); await worker?.close(); await listener?.close(); },
  };
}
