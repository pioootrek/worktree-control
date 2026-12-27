import { readFileSync } from "node:fs";
import type { GitCommandAdmission, GitWorktreeReader } from "@/server/git-worktrees";
import type { AuthenticationMode } from "@/server/modules/authentication";
import type { LogWriter } from "@/server/log-writer";
import type { ProjectLifecycle } from "@/server/modules/lifecycle";
import { owesReports, RemoteVerificationWorker, type RemoteWorkerExchangeEvent, type WorkerRecoveryService } from "@/server/modules/remote-verification";
import { nothingRuns, tokenFileProblem, SystemRemoteVerificationWorkspacePreparer, SystemRemoteWorkerExecution, workerSetupProblems, type WorkerSetupFailure, type WorkerSetupProblem } from "@/server/infrastructure/git";
import type { SqliteStateStore } from "@/server/sqlite-store";
import { ProjectTestCommandResolver } from "@/server/test-command";
import type { TestJobManager } from "@/server/test-job-manager";
import { createRemoteVerificationServer } from "@/server/transports/remote-verification-http";
import { HttpRemoteWorkerTransport } from "@/server/transports/remote-worker-http";
import type { OperationsHttpRuntime } from "@/server/transports/operations-http";
import { readRemoteWorkerToken, type RemoteVerificationConfig } from "./remote-verification";
import { workerExchangeReport, workerSetupReport } from "./worker-setup-report";
import { assertWorkerListenerExposure } from "./worker-listener-exposure";

const EXCHANGE_LOG_EVENTS = {
  refused: "remote_verification.worker_exchange_refused",
  unreachable: "remote_verification.worker_exchange_unreachable",
  credential_unusable: "remote_verification.worker_credential_unusable",
  restored: "remote_verification.worker_exchange_restored",
  report_refused: "remote_verification.worker_report_refused",
  assignment_not_accepted: "remote_verification.worker_assignment_not_accepted",
  setup_failed: "remote_verification.worker_setup_failed",
} as const satisfies Record<RemoteWorkerExchangeEvent["state"], string>;
function logExchange(logs: Pick<LogWriter, "controller">, { state, ...details }: RemoteWorkerExchangeEvent): void {
  logs.controller(EXCHANGE_LOG_EVENTS[state], details);
}
/** The one place that writes paths of the worker's configuration to a log: its own, on the machine they belong to. */
function logProblem(logs: Pick<LogWriter, "controller">, details: Record<string, unknown> & { code: string }): void {
  logs.controller("remote_verification.worker_setup_problem", details);
}
function logFailure(logs: Pick<LogWriter, "controller">, { attemptId, code, cause, exitCode, problems }: WorkerSetupFailure): void {
  for (const problem of problems) logProblem(logs, { attemptId, ...problem });
  if (!problems.length && (cause !== null || exitCode !== null)) logProblem(logs, { attemptId, code, cause, exitCode });
}

export function createRemoteVerificationRuntime(config: RemoteVerificationConfig | null, dependencies: {
  store: SqliteStateStore; mode: AuthenticationMode; logs: Pick<LogWriter, "controller">; jobs: TestJobManager; lifecycle: ProjectLifecycle; git: GitWorktreeReader; admission: GitCommandAdmission; recovery: WorkerRecoveryService;
  databasePath: string;
  /** Where the person who starts this process reads. */
  report: (text: string) => void;
  /** Replaced only by tests whose worker has no real directories. */
  inspect?: (worker: NonNullable<RemoteVerificationConfig["worker"]>) => WorkerSetupProblem[];
}) {
  const { store, mode, logs, jobs, lifecycle, git, admission, recovery, databasePath, report } = dependencies;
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
  try { credential(); }
  catch {
    const problem = tokenFileProblem(workerConfig!.tokenFile!);
    logProblem(logs, { ...problem });
    throw new Error(workerSetupReport(workerConfig!.workerId, [problem], "refused"));
  }
  let deliversOnly = false;
  if (workerConfig) {
    const problems = (dependencies.inspect ?? (({ workspaceRoot, mappings }) => workerSetupProblems({ workspaceRoot, mappings, projects: store.listProjects(), databasePath })))(workerConfig);
    for (const problem of problems) logProblem(logs, { ...problem });
    // A broker in the same process serves others, so only a machine that is nothing but a worker stays down. One with
    // saved results still sends them: that needs neither a clone nor a tool.
    const useless = !config.listener && nothingRuns(problems, workerConfig.mappings);
    deliversOnly = useless && owesReports(store.remoteConnection.receipts(), workerConfig.workerId);
    if (useless && !deliversOnly) throw new Error(workerSetupReport(workerConfig.workerId, problems, "refused"));
    if (problems.length) report(workerSetupReport(workerConfig.workerId, problems, deliversOnly ? "delivers" : "partial"));
  }
  const worker = workerConfig ? new RemoteVerificationWorker(workerConfig.workerId, store.remoteConnection, jobs, id => store.getTestRun(id),
    new SystemRemoteWorkerExecution(workerConfig.workerId, workerConfig.mappings, store, lifecycle, git, new ProjectTestCommandResolver(),
      new SystemRemoteVerificationWorkspacePreparer(workerConfig.workspaceRoot, admission,
        failure => logs.controller("remote_verification.worker_git_failed", { ...failure })), workerConfig.workspaceRoot, recovery,
      databasePath, failure => logFailure(logs, failure)),
    new HttpRemoteWorkerTransport(workerConfig.origin, workerConfig.workerId, credential, workerConfig.allowLoopbackHttpFixture), receipt => recovery.isReconciled(receipt), store.admission,
    undefined, event => {
      logExchange(logs, event);
      const text = workerExchangeReport(workerConfig, event);
      if (text) report(text);
    }, deliversOnly) : null;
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
