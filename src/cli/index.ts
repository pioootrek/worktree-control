#!/usr/bin/env node
import { configurationWrite, runConfigurationCommand } from "./configuration-commands";
import { createSessionDescribeOutput, createThreadsCreateOutput, isAccountMutation, isProjectsWaitCommand, isRoleMutation, runAccountCommand, runProjectsCommand, runProjectsWaitCommand, runRoleCommand, runSessionDescribe, runThreadsCreateCommand, SessionDescribeError } from "./session-describe";
import { isCoordinationCommand, runCoordinationCommand } from "./coordination-command";
import { runRuntimeCommand } from "./runtime-commands";
import { buildOperationsRuntime } from "../server/bootstrap/operations-runtime";
import { initializeOperationRetention, type OperationRetention } from "../server/bootstrap/operation-retention";
import { activateCoordinationSessions } from "../server/bootstrap/coordination-activation";
import { createControllerRestoreFailure, createControllerShutdown } from "../server/bootstrap/controller-shutdown";
import { projectAdminHandler } from "../server/bootstrap/project-administration";
import { TEST_RUN_ADMIN_COMMAND, testRunAdminHandler } from "../server/bootstrap/test-run-administration";
import { TestRunAdministration } from "../server/modules/verification";
import { runTestRunCommand } from "./test-run-administration";
import { createDevVault } from "../server/bootstrap/dev-vault";
import { runDevVaultCommand } from "./dev-vault";
import { loadRemoteVerificationConfig, runRemoteVerificationCommand } from "./remote-verification";
import { LinuxWorkerRecoveryHost } from "../server/infrastructure/git";
import { hasUnconfirmedRemoteExecution, WorkerRecoveryService } from "../server/modules/remote-verification";
import { createRemoteVerificationRuntime } from "./remote-verification-runtime";
import { assessReconciledReceipts, remoteExecutionSettled } from "./remote-execution-settlement";
import { controllerRestoreBoundary } from "../server/restore-requests";
import { parseUserBackupOptions } from "./user-backup-options";
import { UserSchedules, BackupOperations, RestoreOperations, recoverBackupHandoff, finishBackupHandoff, assertBackupHandoffCompleted } from "../server/modules/backups";
import { backupAdminHandler } from "../server/backup-admin";
import { parseBackupPolicyOptions, validateBackupPolicyDestination } from "./backup-policy-options";
import { parseRemoteBackupOptions } from "./remote-backup-options";
import { ResticBackupTransport } from "../server/infrastructure/backups";
import type { ControllerLock } from "../server/controller-lock";
import { assertLocalKnowledgeCommand, parseKnowledgeCommandArgs, runKnowledgeCommand } from "./knowledge-management";
import { isKnowledgeOperationsCommand, isKnowledgeOperationsMutation, runKnowledgeOperationCommand } from "./knowledge-operations";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir, networkInterfaces, tmpdir, userInfo } from "node:os";
import { extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import packageJson from "../../package.json";
import type { ControllerDashboardResponse } from "../shared/contracts";
import { systemLocale, translate } from "../i18n/messages";
import { localizeServerMessage } from "../i18n/server-errors";
import { openBrowser } from "./browser";
import {
  directControllerOrigin,
  interactiveControllerOrigin,
  parsePublicControllerOrigin,
  validatePublicControllerBackend,
} from "./controller-addresses";
import { writeCliLine } from "./output";
import { cliInformation, removedCommandRefusal } from "./help";
import { runAuthCommand } from "./auth-management";
import { isProviderCommandArgs, parseProviderArguments } from "./auth-provider-input";
import { retainAuthenticationOwnership } from "../server/bootstrap/authentication-administration";
import { ProviderAdminError, providerAdminErrorBody } from "../server/modules/authentication";
import { bootstrapInstallationToken, bootstrapServiceInstallationToken } from "./first-run-token";
import { parseSandboxArgs, runSandboxCommand } from "./sandbox";
import { runBackupCommand } from "./backup-management";
import { runBackupMonitor } from "./backup-monitor";
import { pairingUrl } from "./pairing-url";
import { assertProjectAction, openProjectGateway, runDoctorCommand, runProjectCommand } from "./project-management";
import { isProjectsMutation, runProjectsMutationCommand } from "./project-mutations";
import { controllerAccessToken, localDashboardEndpoint, publicDashboardEndpoint, readServiceAccess, removeServiceAccess, writeServiceAccess } from "./service-access";
import { mcpConfigToken } from "./mcp-config";
import { mcpDiagnosticsAdminHandler } from "../server/mcp-diagnostics-admin";
import { AdminRequestError, AdminSocketStartupError, requestAdminSocket, listenAdminSocket, type AdminSocketServer } from "../server/admin-socket";
import { buildServiceStartArguments } from "./service-install";
import { resolveServiceInstallArguments, serviceSettingChanges, validateServiceCommand } from "./service-options";
import { legacyServiceWarning, renderLaunchAgent, renderSystemdUnit, UserServiceManager, type ServiceInstallOptions } from "./service-manager";
import { ControlService } from "../server/control-service";
import { acquireControllerLock } from "../server/controller-lock";
import { DirectoryBrowser } from "../server/directory-browser";
import { EventStream } from "../server/events";
import { FileLogWriter } from "../server/log-writer";
import { ProjectLifecycle } from "../server/modules/lifecycle";
import { AuthenticationService } from "../server/modules/authentication";
import { authenticationAdminHandler } from "../server/authentication-admin";
import { CONTROLLER_AUTHENTICATION_POLICY, createControllerAuthentication } from "../server/bootstrap/authentication";
import { loadAttachmentLimits, KnowledgeError, knowledgeFailure } from "../server/modules/knowledge";
import { createMcpControllerServer } from "../server/mcp-http-server";
import { GitCommandAdmission, SystemGitWorktreeReader } from "../server/git-worktrees";
import { createControllerServer } from "../server/http-server";
import { resolveAppPaths } from "../server/paths";
import { ProcessManager } from "../server/process-manager";
import type { GodotWebService } from "../server/modules/godot-web";
import { createGodotWebRuntime } from "./godot-web-runtime";
import { loadOrCreateSecret } from "../server/secret-file";
import { MIGRATION_BACKUP_DEPRECATION, openControllerStore } from "../server/controller-storage";
import { UpgradeError } from "../server/infrastructure/sqlite";
import { runUpgradeCommand, upgradeErrorBody } from "./upgrade";
import { parseMigrationBackupOptions } from "./migration-backup-options";
import { mcpSessionLimits, parseMcpSessionOptions } from "./mcp-session-options";
import { WorktreeStorageManager } from "../server/worktree-storage";
import { TestJobManager } from "../server/test-job-manager";
import { openRunDirectoryRoot, unavailableRunDirectories } from "../server/infrastructure/run-directories";

/** The socket is 0600 in a 0700 directory, so its peer runs as the controller's own OS account. */
function administrativeOperator() {
  let user: string | null = null;
  try { user = userInfo().username; } catch { /* Unnamed accounts keep only the UID. */ }
  return { kind: "local-admin-socket" as const, uid: process.getuid?.() ?? null, user };
}

function option(name: string, args = process.argv): string | undefined {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

function optionalPositiveNumber(value: string | undefined, label: string): number | null {
  if (value === undefined) return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`${label} must be a positive number.`);
  return parsed;
}

let sessionOutput: { write(line: string): void; reportError(line: string): void } | undefined;

async function main(retainedLock?: ControllerLock): Promise<void> {
  const information = retainedLock ? null : cliInformation(process.argv.slice(2), packageJson.version);
  if (information !== null) {
    process.stdout.write(`${information}\n`);
    return;
  }
  const locale = systemLocale(process.env);
  const command = process.argv[2] && !process.argv[2].startsWith("-") ? process.argv[2] : "start";
  // A removed command (`identity`) is refused before any path, handoff check, lock, store, socket or network request.
  const removed = removedCommandRefusal(process.argv.slice(2));
  if (removed !== null) throw new Error(removed);
  if (command === "configuration") {
    sessionOutput = configurationWrite(process.argv[3]) ? createThreadsCreateOutput() : createSessionDescribeOutput();
    await runConfigurationCommand(process.argv.slice(3), sessionOutput);
    return;
  }
  if (command === "claim" || command === "runtime") {
    sessionOutput = command === "runtime" && process.argv[3] === "metrics" ? createSessionDescribeOutput() : createThreadsCreateOutput();
    await runRuntimeCommand(command, process.argv.slice(3), sessionOutput);
    return;
  }
  if (command === "session" && isCoordinationCommand(process.argv.slice(3))) {
    // The operator coordination session (D1c-2), routed before every other parser: online only, through
    // the running controller's private socket, with its own path options and no offline fallback. Its
    // output is that of the retained mutations: a failed standard output after the outcome is committed.
    sessionOutput = createThreadsCreateOutput();
    await runCoordinationCommand(process.argv.slice(3), sessionOutput);
    return;
  }
  if (command === "projects" && isProjectsMutation(process.argv.slice(3))) {
    // The six project and registration writes (D3-3b), lock-first with their own path options. Parsing, the
    // bounded Godot Web configuration read and the shared input parse precede any lock, socket or store; a
    // failed standard output after the outcome is reported with effect committed.
    sessionOutput = createThreadsCreateOutput();
    await runProjectsMutationCommand(process.argv.slice(3), sessionOutput);
    return;
  }
  if (command === "session" || command === "projects") sessionOutput = createSessionDescribeOutput();
  if (command === "projects" && isProjectsWaitCommand(process.argv.slice(3))) {
    // `projects wait` (D3-3c), online only, routed before the global option scans below: its own grammar takes
    // the cursor verbatim (a cursor such as `--data-dir` or `--remote-verification-config` is never read as an
    // option) and its path options at most once, before or after the verb.
    await runProjectsWaitCommand(process.argv.slice(3), sessionOutput!.write);
    return;
  }
  // The legacy `project list`, `add` and `remove` are removed (`projects list`, `create`, `attach` and `detach`
  // replace them), with no alias: an unknown project action is refused before any path, handoff check, lock,
  // store or controller request.
  if (command === "project") assertProjectAction(process.argv.slice(3));
  if (command === "knowledge" && process.argv[3] === "threads" && process.argv[4] === "create") {
    // The operations thread write (D2b-2), routed before the local import commands and their pre-lock
    // handoff check: lock-first, with this finite command's output handling. Option values are opaque.
    // A failed standard output after the write is reported with effect committed.
    sessionOutput = createThreadsCreateOutput();
    await runThreadsCreateCommand(process.argv.slice(5), sessionOutput);
    return;
  }
  if (command === "knowledge" && isKnowledgeOperationsCommand(process.argv.slice(3))) {
    // The Knowledge content operations and the thread write on the operations surface (D3-2b), routed
    // before the local import commands and their pre-lock handoff check, lock-first with their own path
    // options. A write reports a failed standard output after its outcome with effect committed. The
    // removed `knowledge project`, `projects`, `archive_project`, `restore_project` and `link_runtime`
    // are refused here with their replacements, before any path, file, lock, store or request.
    const args = process.argv.slice(3);
    const output = isKnowledgeOperationsMutation(args) ? createThreadsCreateOutput() : createSessionDescribeOutput();
    sessionOutput = output;
    await runKnowledgeOperationCommand(args, output);
    return;
  }
  // Only the local Hub import commands remain; any other `knowledge` name is a usage error before any path,
  // handoff check, lock, store or controller request. No legacy /api/knowledge request exists.
  if (command === "knowledge") assertLocalKnowledgeCommand(parseKnowledgeCommandArgs(process.argv.slice(3)).args);
  if (command === "account") {
    // Account administration (D3-1a) and agent token issue and revoke (D3-1c), lock-first like the thread
    // write and parsed here with its own path options. A mutation reports a failed standard output after
    // its outcome with effect committed; an issued token goes to standard output only, never to stderr.
    const args = process.argv.slice(3);
    const output = isAccountMutation(args) ? createThreadsCreateOutput() : createSessionDescribeOutput();
    sessionOutput = output;
    await runAccountCommand(args, output);
    return;
  }
  if (command === "role" || command === "admin-role") {
    // Project and installation role administration (D3-1b), lock-first like the account commands, with
    // the same output handling: a mutation reports a failed standard output after its outcome as committed.
    const args = process.argv.slice(3);
    const output = isRoleMutation(command, args) ? createThreadsCreateOutput() : createSessionDescribeOutput();
    sessionOutput = output;
    await runRoleCommand(command, args, output);
    return;
  }
  if (command === "upgrade") {
    // Offline maintenance before the generic start parsing, which would reject --backup-dir here.
    // It does not pass the ordinary admission check: it is how a database becomes current.
    const raw = process.argv.slice(2);
    await runUpgradeCommand(raw, resolveAppPaths(option("--data-dir", raw), option("--state-dir", raw)), writeCliLine, { applicationVersion: packageJson.version });
    return;
  }
  if (command === "auth" && process.argv[3] === "fence") {
    const raw=process.argv.slice(3);
    await runAuthCommand(raw, resolveAppPaths(option("--data-dir",raw), option("--state-dir",raw)), {write:writeCliLine, applicationVersion: packageJson.version});
    return;
  }
  if (command === "auth" && isProviderCommandArgs(process.argv.slice(3))) {
    const raw = process.argv.slice(3), parsed = parseProviderArguments(raw);
    const providerPaths = resolveAppPaths(parsed.dataDir, parsed.stateDir);
    assertBackupHandoffCompleted(providerPaths.databasePath);
    await runAuthCommand(raw, providerPaths, { write: writeCliLine });
    return;
  }
  if (command === "service") {
    const args = process.argv.slice(3);
    validateServiceCommand(args);
    await handleServiceCommand(args, resolveAppPaths(option("--data-dir", args), option("--state-dir", args)));
    return;
  }
  if (command === "sandbox") {
    // Chooses its own private directories, so no path option or product variable applies here.
    const options = parseSandboxArgs(process.argv.slice(3));
    const status = await runSandboxCommand(options, {
      entry: { command: process.execPath, args: [...process.execArgv, process.argv[1]!] },
      version: packageJson.version,
      temporaryDirectory: tmpdir(),
      environment: process.env,
    });
    // The controller and its files are gone and buffered output has drained. A watched standard
    // input and the signal handlers stay referenced until this exit.
    process.exit(status);
  }
  if (command === "backup" && process.argv[3] === "monitor") {
    const result = await runBackupMonitor(process.argv.slice(4));
    writeCliLine(JSON.stringify(result, null, 2)); process.exitCode = result.exitCode; return;
  }
  const remoteVerificationConfigPath = option("--remote-verification-config");
  if (process.argv.includes("--remote-verification-config") && (!remoteVerificationConfigPath || remoteVerificationConfigPath.startsWith("--"))) throw new Error("Missing --remote-verification-config file.");
  const remoteVerificationConfig = command === "start" ? loadRemoteVerificationConfig(remoteVerificationConfigPath) : null;
  const backupPolicy = parseBackupPolicyOptions(process.argv.slice(2), command === "start");
  const remoteBackup = parseRemoteBackupOptions(process.argv.slice(2), command === "start");
  if (command === "start" && remoteBackup.loaded && !backupPolicy.directory) throw new Error("Remote backup transfer requires --backup-dir.");
  const userBackupPolicy = parseUserBackupOptions(process.argv.slice(2), command === "start");
  const migrationBackup = parseMigrationBackupOptions(process.argv.slice(2), command === "start");
  const mcpSessionOptions = parseMcpSessionOptions(process.argv.slice(2), command === "start");
  validateBackupPolicyDestination(backupPolicy);
  const knowledgeArgs = command === "knowledge" ? parseKnowledgeCommandArgs(process.argv.slice(3)) : undefined;
  const paths = knowledgeArgs
    ? resolveAppPaths(knowledgeArgs.dataDir, knowledgeArgs.stateDir)
    : resolveAppPaths(option("--data-dir"), option("--state-dir"));
  if (["remote-verification", "knowledge", "auth", "backup", "project", "doctor"].includes(command) || (command === "config" && process.argv[3] === "mcp")) assertBackupHandoffCompleted(paths.databasePath);
  if (command === "mcp" && process.argv[3] === "diagnostics") {
    if (withoutPathOptions(process.argv.slice(4)).length) throw new Error("Usage: mcp diagnostics [--data-dir PATH] [--state-dir PATH]");
    const result = await requestAdminSocket(paths.adminSocketPath, { command: "mcp-diagnostics" }, 5000, 64 * 1024);
    writeCliLine(JSON.stringify(result, null, 2));
    return;
  }
  if (command === "test-run") {
    process.exitCode = await runTestRunCommand(withoutPathOptions(process.argv.slice(3)), paths.adminSocketPath, { write: writeCliLine });
    return;
  }
  if (command === "config" && process.argv[3] === "path") {
    writeCliLine(paths.databasePath);
    return;
  }
  if (command === "knowledge") {
    await runKnowledgeCommand(knowledgeArgs!.args, paths, { write: writeCliLine });
    return;
  }
  if (command === "session") {
    await runSessionDescribe(withoutPathOptions(process.argv.slice(3)), paths, sessionOutput!.write);
    return;
  }
  if (command === "projects") {
    await runProjectsCommand(withoutPathOptions(process.argv.slice(3)), paths, sessionOutput!.write);
    return;
  }
  if (command === "auth") {
    await runAuthCommand(withoutPathOptions(process.argv.slice(3)), paths, { write: writeCliLine });
    return;
  }
  if (command === "remote-verification") {
    await runRemoteVerificationCommand(withoutPathOptions(process.argv.slice(3)), paths, writeCliLine);
    return;
  }
  if (command === "vault") {
    await runDevVaultCommand(withoutPathOptions(process.argv.slice(3)), { write: writeCliLine });
    return;
  }
  if (command === "backup") {
    await runBackupCommand(withoutPathOptions(process.argv.slice(3)), paths, packageJson.version, writeCliLine);
    return;
  }
  if (command === "project" || command === "doctor") {
    const gateway = await openProjectGateway(paths, locale);
    try {
      if (command === "project") {
        await runProjectCommand(process.argv.slice(3), gateway, locale, { write: writeCliLine });
      } else if (!await runDoctorCommand(gateway, locale, writeCliLine)) {
        process.exitCode = 1;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(localizeServerMessage(message, locale));
    } finally {
      await gateway.close();
    }
    return;
  }
  const mcpPort = Number(option("--mcp-port") ?? 47832);
  if (!Number.isInteger(mcpPort) || mcpPort < 1024 || mcpPort > 65535) {
    throw new Error(translate(locale, "cli.invalidMcpPort"));
  }
  if (command === "config" && process.argv[3] === "mcp") {
    const token = await mcpConfigToken(paths);
    writeCliLine(JSON.stringify({
      url: `http://127.0.0.1:${mcpPort}/mcp`,
      ...(token === null ? {} : { headers: { Authorization: `Bearer ${token}` } }),
    }, null, 2));
    return;
  }
  if (command !== "start") {
    console.error(translate(locale, "cli.commands"));
    process.exitCode = 1;
    return;
  }

  const host = option("--host") ?? "0.0.0.0";
  const port = Number(option("--port") ?? 47831);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error(translate(locale, "cli.invalidPort"));
  const configuredPublicOrigin = option("--public-url");
  const publicOrigin = configuredPublicOrigin ? parsePublicControllerOrigin(configuredPublicOrigin) : undefined;
  validatePublicControllerBackend(host, publicOrigin);
  const defaultWebRoot = resolve(fileURLToPath(new URL("../../out", import.meta.url)));
  const webRoot = resolve(option("--web-root") ?? defaultWebRoot);
  if (!existsSync(webRoot)) throw new Error(translate(locale, "cli.missingPanel", { path: webRoot }));

  const memoryWarningMiB = optionalPositiveNumber(option("--memory-warning-mib"), "Memory warning threshold");
  const knowledgeLimits = loadAttachmentLimits(paths.dataDirectory);
  const controllerLock = retainedLock ?? acquireControllerLock(paths.controllerLockPath);
  let maintenance = false;

  // Accepted for installed service definitions; it takes no copy (see MIGRATION_BACKUP_DEPRECATION).
  if (migrationBackup.backupBeforeMigration && !retainedLock) console.error(MIGRATION_BACKUP_DEPRECATION);
  let store;
  try {
    const handoff = recoverBackupHandoff(paths.databasePath, paths.knowledgeAttachmentDirectory, backupPolicy);
    // Admission before anything is written to an existing database: a database that needs
    // the upgrade, fence establishment or recovery is refused here, before any listener.
    store = openControllerStore(paths.databasePath, controllerLock);
    if (handoff) finishBackupHandoff(paths.databasePath, handoff, store);
  } catch (error) { store?.close(); controllerLock.release(); throw error; }
  // Every producer below shares this store's single connection gate for database admission.
  const events = new EventStream(store.admission);
  let authentication: AuthenticationService;
  const serviceMode = process.argv.includes("--service-mode");
  let logs: FileLogWriter;
  try {
    authentication = new AuthenticationService(store);
    // Fresh startup or protected quarantine may issue new material; restored verifiers never return.
    if (!retainedLock) bootstrapInstallationToken(authentication, { terminal: process.stdout, locale, serviceMode });
    if (authentication.mode() !== "better-auth") authentication.assertStartupPolicy();
    // Every start and handoff reopen, once the active mode is known and any first-run token is issued, and
    // before services, schedules, jobs or listeners: sessions the activated mode cannot use are deleted
    // durably. A refusal fails startup here, with the store closed and the lock released.
    await activateCoordinationSessions(store, authentication.mode());
    logs = new FileLogWriter(paths.logDirectory);
  } catch (error) {
    store.close();
    controllerLock.release();
    throw error;
  }
  let userSchedules: UserSchedules | undefined;
  let backups: BackupOperations;
  try {
    backups = new BackupOperations(backupPolicy, {
      databasePath: paths.databasePath, attachmentDirectory: paths.knowledgeAttachmentDirectory, applicationVersion: packageJson.version,
      source: store, estimateBytes: () => store.backupEstimateBytes(),
      authorize: actor => authentication.isCurrentInstallationActor(actor), maintenance: () => maintenance,
      remoteTransport: remoteBackup.loaded ? new ResticBackupTransport(remoteBackup.loaded) : undefined,
      admission: store.admission,
    });
  } catch (error) { await logs.close(); store.close(); controllerLock.release(); throw error; }
  // Runtime changes reach the Godot Web service once it exists below.
  const preview: { service?: GodotWebService } = {};
  const processes = new ProcessManager((projectId) => {
    events.publish({ kinds: ["runtime"], projectIds: [projectId] });
    preview.service?.runtimeChanged(projectId);
  }, logs, {
    memoryWarningThresholdBytes: memoryWarningMiB === null ? null : Math.round(memoryWarningMiB * 1024 * 1024),
    admission: store.admission,
  });
  const lifecycle = new ProjectLifecycle(store, processes);
  const storage = new WorktreeStorageManager(store, lifecycle, undefined, (projectId) => events.publish({ kinds: ["storage"], projectIds: [projectId] }));
  // Sweeps roots recorded by an earlier instance with this state directory, as
  // far as their runs' process groups are proven gone and within a bounded
  // startup budget, then records a fresh one. Without a root, local test runs
  // fail before spawn.
  const runDirectories = await openRunDirectoryRoot({ stateDirectory: paths.stateDirectory, logs }).catch((error: unknown) => {
    logs.controller("run_directory.root_unavailable", { error: String(error) });
    return unavailableRunDirectories();
  });
  const tests = new TestJobManager(store, logs, (projectId) => events.publish({
    kinds: ["tests", "controller"],
    ...(projectId ? { projectIds: [projectId] } : {}),
  }));
  tests.configureRunDirectories(runDirectories);
  const providerAdministration = createControllerAuthentication({ store, authentication, dataDirectory: paths.dataDirectory,
    actor: "local-admin", maintenance: () => maintenance,
    configurationEvent: () => logs.controller("authentication.provider_configuration_written", {}) });
  const identity = providerAdministration.identity;
  const devVault = createDevVault(store.devVault, identity, paths, lifecycle);
  const recovery = new WorkerRecoveryService(store.remoteConnection, new LinuxWorkerRecoveryHost(paths.databasePath), identity);
  tests.configurePathAdmission(paths => recovery.assertPathsAvailable(paths));
  // Remains enforced even if the worker configuration is omitted on restart. The trusted recovery policy reads the host,
  // so it assesses the audited receipts once here, under the lock and outside admission; the test admission block and
  // every registration settlement in this boot recognize only those receipts with the policy's inputs (assignment, local
  // run ID, recovery journal) unchanged; reports and ACKs the worker collects later do not invalidate them.
  const startupReceipts = store.remoteConnection.receipts();
  const reconciledReceipts = assessReconciledReceipts(startupReceipts, receipt => recovery.isReconciled(receipt));
  if (hasUnconfirmedRemoteExecution(startupReceipts, id => store.getTestRun(id), receipt => reconciledReceipts.has(receipt))) {
    tests.blockAdmission("remote_execution_cleanup_unconfirmed");
  }
  try {
    const restoreBoundary = controllerRestoreBoundary(paths.databasePath);
    userSchedules = new UserSchedules(userBackupPolicy, backups, {
      restoreGeneration: () => restoreBoundary.generation,
      authorize: (actor, projectId) => {
        identity.describeIdentity(actor);
        if (actor.authenticationMethod === "provider_session") throw new Error("Schedule credential is unavailable.");
        if (restoreBoundary.createdAt && (store.getCredentialForAuthentication(actor.credentialId)?.createdAt ?? "") <= restoreBoundary.createdAt) throw new Error("Schedule credential requires post-restore renewal.");
        if (projectId) {
          identity.authorizeKnowledge(actor, projectId, "knowledge:read");
          identity.authorizeKnowledge(actor, projectId, "knowledge:export");
        }
      },
      projectName: projectId => store.getKnowledgeProject(projectId)?.name ?? null,
      exportDiscussions: (projectId, maxBytes) => store.exportUserDiscussions(projectId, maxBytes),
    });
  } catch (error) { userSchedules?.close(); await backups.close(); await providerAdministration.dispose(); await logs.close(); store.close(); controllerLock.release(); throw error; }
  // Knowledge content (D3-2b), attachments (D3-2c) and the project lifecycle (D3-3b) are served by the operations
  // runtime below; no legacy Knowledge application is composed.
  const gitAdmission = new GitCommandAdmission();
  const git = new SystemGitWorktreeReader(gitAdmission);
  let remoteVerification: ReturnType<typeof createRemoteVerificationRuntime>;
  try {
    remoteVerification = createRemoteVerificationRuntime(remoteVerificationConfig, { store, identity, jobs: tests, lifecycle, git, admission: gitAdmission, recovery });
  } catch (error) {
    userSchedules?.close(); await backups.close(); await tests.shutdown(); git.close(); await providerAdministration.dispose(); await logs.close(); store.close(); controllerLock.release(); throw error;
  }
  const godotWebRuntime = createGodotWebRuntime(paths.stateDirectory, {
    store, git, processes, jobs: tests, lifecycle, logs,
    notify: (projectId) => events.publish({ kinds: ["runtime"], projectIds: [projectId] }),
  });
  const commands = godotWebRuntime.commands;
  const godotWeb = godotWebRuntime.godotWeb;
  preview.service = godotWeb;
  const service = new ControlService(store, git, processes, logs, commands, storage, undefined, undefined, tests, lifecycle, undefined, remoteVerification?.controller, identity, godotWeb);
  let browserAuthentication;
  let retention: OperationRetention | null = null;
  try {
    if (authentication.mode() === "better-auth") {
      if (!publicOrigin) throw new Error("Account authentication requires a canonical HTTPS --public-url.");
      await authentication.prepareAccountMode();
      browserAuthentication = await providerAdministration.prepareBrowserAuthentication({ origin: publicOrigin,
        verification: service });
    }
    await store.admission.run(() => authentication.assertStartupPolicy());
    // Once per opened store (a handoff reopen is a new owner lifetime), before any listener:
    // the fingerprint key and the restart repair of the idempotency records.
    retention = await initializeOperationRetention({ store, now: Date.now, logs, excludedRoots: [paths.knowledgeAttachmentDirectory] });
  } catch (error) {
    maintenance = true; userSchedules?.close();
    try { await backups.close(); await remoteVerification?.close(); await providerAdministration.dispose(); await service.shutdown(); controllerLock.release(); }
    catch { retainAuthenticationOwnership({ store, providerAdministration, service, controllerLock }); throw new ProviderAdminError("disposal_unconfirmed", undefined, false); }
    throw error;
  }
  const restores = new RestoreOperations(backups, paths.databasePath, paths.knowledgeAttachmentDirectory, {
    authentication: () => store.getAuthenticationPolicy(),
    executionMode: () => authentication.mode(),
    enterMaintenance: () => { maintenance = true; lifecycle.closeAdmission(); },
    restart: async execute => {
      await shutdown(true);
      execute();
      await main(controllerLock);
    },
    failure: createControllerRestoreFailure({
      shutdown: handoff => shutdown(handoff), controllerLock,
      report: message => console.error(message), exit: code => process.exit(code),
      retainOwnership: () => retainAuthenticationOwnership({ store, controllerLock, shutdown }),
    }),
  });
  const accessToken = randomBytes(32).toString("base64url");
  const sessionId = randomBytes(8).toString("hex");
  const mcpSessions = new Set<string>();
  const mcpEndpoint = `http://127.0.0.1:${mcpPort}/mcp`;
  const mcp = process.argv.includes("--no-mcp") ? null : createMcpControllerServer({
    service,
    port: mcpPort,
    accessToken: loadOrCreateSecret(paths.mcpTokenPath),
    sessionLimits: mcpSessionLimits(mcpSessionOptions),
    identity,
    devVault,
    authentication: {
      mode: () => maintenance ? "better-auth" : authentication.mode(),
      authenticateInstallation: token => maintenance ? null : authentication.authenticateInstallation(token),
      anonymousInstallation: () => maintenance ? null : authentication.anonymousInstallation(),
    },
    onDiagnostic: (message, details) => {
      const mcpSessionId = typeof details?.sessionId === "string" ? details.sessionId : null;
      if (message === "mcp.session_started" && mcpSessionId) {
        mcpSessions.add(mcpSessionId);
        events.publish({ kinds: ["controller"] });
      } else if (message === "mcp.session_closed" && mcpSessionId) {
        mcpSessions.delete(mcpSessionId);
        events.publish({ kinds: ["controller"] });
      }
      logs.controller(message, details);
    },
  });
  const readMcpDiagnostics = async () => ({
    mcp: mcp ? await mcp.diagnosticsSnapshot() : null,
    status: mcp ? "enabled" as const : "disabled" as const,
    statusWaits: service.statusWaitDiagnostics(),
  });
  const operationListeners: { api?: import("node:http").Server; unix?: import("node:http").Server } = {};
  const operations = buildOperationsRuntime({ store, activeMode: authentication.mode(), now: Date.now, logs, retention,
    eligibility: providerAdministration, provider: providerAdministration.operationSessionAuthority(), requestBudget: providerAdministration.requestBudget,
    // Enrollment and recovery (D3-1d) on this controller's one provider lifetime; shutdown drains it.
    accountProvider: providerAdministration.accountProviderPort(),
    // project.wait (D3-3c) takes the service's one wait pool: its counts, epoch and shutdown are shared with run waits.
    projectReads: { placement: processes, git, waitPool: service.statusWaitPool() }, knowledge: { changed: events.publishKnowledge },
    // The attachment family (D3-2c) over this controller's object directory and installed policy.
    attachments: { objectDirectory: paths.knowledgeAttachmentDirectory, limits: knowledgeLimits },
    configuration: {
      vaultEntries: registrationId => devVault.configurationEntries(registrationId),
      changed(registrationId) {
        service.invalidateDashboardMetadata(registrationId);
        events.publish({ kinds: ["metadata"], projectIds: [registrationId] });
      },
    },
    runtimeLifecycle: { service, git, processes, changed: (registrationId: string) =>
      events.publish({ kinds: ["runtime", "reservation"], projectIds: [registrationId] }) },
    // The six project and registration mutations (D3-3b) over this controller's Git reader, launch commands and Godot
    // Web validator. A move or detach takes the lifecycle's registration hold without waiting and never stops a
    // server: a busy, running or unsettled registration is refused and the caller stops it separately.
    projectMutations: {
      git, commands, godotWeb,
      acquireRegistration: async id => service.tryAcquireRegistration(id),
      // Also refused while a remote execution of the registration, or of an unknown owner, has unconfirmed cleanup, over
      // the receipts as they are in the writer's admitted phase: a terminal local run does not settle it.
      registrationSettled: id => service.registrationSettled(id)
        && remoteExecutionSettled(id, store.remoteConnection.receipts(), runId => store.getTestRun(runId), reconciledReceipts),
      registrationDetached: (id, repositoryPath) => service.registrationDetached(id, repositoryPath),
      // Called once per affected parent (both on a move). The dashboard refreshes the registration (all of them for a
      // removal or a project's status), and the parent's scoped notification reaches only readers authorized for it.
      changed: (projectId, registrationId, operationId) => {
        events.publish(registrationId === null || operationId === "registration.detach"
          ? { kinds: ["topology", "metadata"] } : { kinds: ["topology", "metadata"], projectIds: [registrationId] });
        if (projectId !== null) events.publishKnowledge(projectId);
      },
    },
    listeners: { mcp: () => mcp?.server.listening === true, worker: () => remoteVerification?.listenerOpen() === true, api: () => operationListeners.api?.listening === true, unix: () => operationListeners.unix?.listening === true } });
  mcp?.mountOperations(operations);
  const controller = createControllerServer({
    service,
    directoryBrowser: new DirectoryBrowser(option("--browse-root") ?? homedir()),
    events,
    mcpDiagnostics: readMcpDiagnostics,
    mcpStatus: () => ({
      phase: !mcp ? "disabled" : mcp.server.listening ? "running" : "stopped",
      endpoint: mcp ? mcpEndpoint : null,
      transport: "streamable-http",
      network: "loopback",
      authentication: authentication.mode() === "open" ? "none" : "bearer",
      activeSessions: mcpSessions.size,
    }),
    webRoot,
    host,
    port,
    accessToken,
    identity,
    devVault,
    authentication,
    browserAuthentication,
    publicOrigin,
    backups, restores, userSchedules, maintenance: () => maintenance,
    admission: store.admission,
    operations,
    operationsCookieBoundary: publicOrigin ? { origin: publicOrigin, cookieBytes: CONTROLLER_AUTHENTICATION_POLICY.limits.cookieBytes } : undefined,
  });
  operationListeners.api = controller.server;
  try {
    await remoteVerification?.start(operations);
    await listen(controller.server, port, host);
    if (mcp) await listen(mcp.server, mcpPort, "127.0.0.1");
  } catch (error) {
    providerAdministration.stop();
    remoteVerification?.stopOperations();
    mcp?.stopOperations();
    userSchedules?.close(); await backups.close();
    await mcp?.close();
    await controller.close();
    await remoteVerification?.close();
    await providerAdministration.dispose();
    await service.shutdown();
    controllerLock.release();
    throw error;
  }
  const wildcardHost = host === "0.0.0.0" || host === "::";
  const browserHost = wildcardHost ? "127.0.0.1" : host;
  const lanHost = wildcardHost ? findLanAddress() ?? browserHost : host;
  const localOrigin = directControllerOrigin(browserHost, port);
  const advertisedOrigin = publicOrigin ?? directControllerOrigin(lanHost, port);
  // Outside legacy mode the pairing token grants nothing, so links open the sign-in screen instead.
  const authenticationMode = authentication.mode();
  const accessLink = (origin: string, mode = authentication.mode()) => mode === "legacy"
    ? pairingUrl(origin, accessToken, sessionId)
    : new URL("/", origin).toString();
  const advertisedAddress = accessLink(advertisedOrigin);
  const interactiveAddress = accessLink(interactiveControllerOrigin(localOrigin, publicOrigin));
  const startedAt = new Date().toISOString();
  const recordServiceAccess = () => writeServiceAccess(paths.serviceAccessPath, {
    pid: process.pid,
    startedAt,
    version: packageJson.version,
    dashboardEndpoint: advertisedOrigin,
    localDashboardEndpoint: localOrigin,
    publicDashboardEndpoint: advertisedOrigin,
    mcpEndpoint: mcp ? mcpEndpoint : null,
    accessUrl: accessLink(advertisedOrigin),
    logDirectory: paths.logDirectory,
    authenticationMode: authentication.mode(),
  });
  let adminSocket: AdminSocketServer;
  try {
    const authenticationHandler = authenticationAdminHandler({
      authentication,
      maintenance: () => maintenance,
      closeMcpSessions: () => store.admission.idle(async () => { await mcp?.closeSessions(); }),
      disconnectEvents: () => events.disconnectAll(),
      onPolicyChanged: (command) => {
        if (serviceMode) recordServiceAccess();
        logs.controller("authentication.policy_changed", { command, mode: authentication.mode() });
      },
    });
    const backupHandler = backupAdminHandler(backups, restores, userSchedules);
    const mcpDiagnosticsHandler = mcpDiagnosticsAdminHandler(readMcpDiagnostics);
    const projectHandler = projectAdminHandler({
      service,
      admission: store.admission,
      publish: (change) => events.publish(change),
      maintenance: () => maintenance,
    });
    const testRunHandler = testRunAdminHandler({
      administration: new TestRunAdministration({
        jobs: tests, audit: store, admission: store.admission, operator: administrativeOperator,
        log: (event, details) => logs.controller(event, details),
      }),
      maintenance: () => maintenance,
    });
    adminSocket = await listenAdminSocket(paths.adminSocketPath, body => {
      if (body && typeof body === "object" && "command" in body && body.command === "project") return projectHandler(body);
      if (body && typeof body === "object" && "command" in body && body.command === TEST_RUN_ADMIN_COMMAND) return testRunHandler(body);
      if (body && typeof body === "object" && "command" in body && body.command === "auth-provider") return providerAdministration.execute(body);
      if (body && typeof body === "object" && "command" in body && (body.command === "backup" || body.command === "backup-remote" || body.command === "backup-monitor" || body.command === "user-export-recovery")) return backupHandler(body);
      if (body && typeof body === "object" && "command" in body && body.command === "mcp-diagnostics") {
        return mcpDiagnosticsHandler(body);
      }
      if (maintenance) throw new Error("Controller is in maintenance.");
      return store.admission.run(() => authenticationHandler(body));
    }, operations);
    operationListeners.unix = adminSocket.server;
  } catch (error) {
    const cleanup = createControllerShutdown({
      service: { closeAdmission: () => { maintenance = true; service.closeAdmission(); }, shutdown: () => service.shutdown() },
      stopping: () => { providerAdministration.stop(); remoteVerification?.stopOperations(); mcp?.stopOperations(); }, userSchedules, backups, remoteVerification, mcp, controller, controllerLock,
      adminSocket: error instanceof AdminSocketStartupError ? error.owner : { close() {} },
      authenticationProvider: providerAdministration, removeServiceAccess() {},
    });
    try { await cleanup(); }
    catch {
      retainAuthenticationOwnership({ providerAdministration, store, controllerLock, cleanup });
      throw new ProviderAdminError("disposal_unconfirmed", undefined, false);
    }
    throw error;
  }
  writeCliLine(translate(locale, "cli.listening", { host, port }));
  if (serviceMode) {
    recordServiceAccess();
    writeCliLine("Service access URL: worktree-control service url");
  } else {
    writeCliLine(translate(locale, "cli.accessLink", { url: advertisedAddress }));
  }
  writeCliLine(translate(locale, "cli.logs", { path: paths.logDirectory }));
  if (authenticationMode === "open") writeCliLine(translate(locale, "cli.openMode", { address: `${host}:${port}` }));
  else if (authenticationMode === "token") writeCliLine(translate(locale, "cli.tokenMode"));
  else if (!serviceMode) writeCliLine(translate(locale, "cli.secret"));
  if (mcp) {
    writeCliLine(translate(locale, "cli.mcpListening", { url: mcpEndpoint }));
    writeCliLine(translate(locale, "cli.mcpConfig"));
  }

  if (!process.argv.includes("--no-open") && !serviceMode) openBrowser(interactiveAddress);
  backups.start();
  userSchedules.start();
  const shutdown = createControllerShutdown({
    service: { closeAdmission: () => { maintenance = true; service.closeAdmission(); }, shutdown: () => service.shutdown() },
    userSchedules, backups, remoteVerification, mcp, controller, adminSocket, controllerLock,
    authenticationProvider: providerAdministration,
    stopping: () => {
      providerAdministration.stop();
      remoteVerification?.stopOperations();
      mcp?.stopOperations();
      process.removeListener("SIGINT", handleSignal);
      process.removeListener("SIGTERM", handleSignal);
      writeCliLine(translate(locale, "cli.stopping"));
    },
    removeServiceAccess: () => { if (serviceMode) removeServiceAccess(paths.serviceAccessPath); },
  });
  const handleSignal = () => void shutdown().then(
    () => process.exit(0),
    (error) => {
      console.error(error instanceof Error ? error.message : String(error));
      retainAuthenticationOwnership({ providerAdministration, store, controllerLock });
    },
  );
  process.once("SIGINT", handleSignal);
  process.once("SIGTERM", handleSignal);
}

async function handleServiceCommand(args: string[], paths: ReturnType<typeof resolveAppPaths>): Promise<void> {
  const action = args[0] ?? "status";
  const manager = new UserServiceManager();
  if (action === "install") {
    const requested = args;
    const installed = manager.readInstallStartArguments();
    const legacyInstalled = existsSync(manager.legacyDefinitionPath);
    const resolved = resolveServiceInstallArguments(requested, installed);
    args = resolved.args;
    paths = resolveAppPaths(option("--data-dir", args), option("--state-dir", args));
    const migrationBackup = parseMigrationBackupOptions(args);
    const backupPolicy = parseBackupPolicyOptions(args);
    validateBackupPolicyDestination(backupPolicy);
    const userBackupPolicy = parseUserBackupOptions(args);
    const remoteBackup = parseRemoteBackupOptions(args);
    if (remoteBackup.loaded && !backupPolicy.directory) throw new Error("Remote backup transfer requires --backup-dir.");
    const entrypointPath = realpathSync(resolve(process.argv[1]));
    if (extname(entrypointPath) !== ".js") {
      throw new Error("Build Worktree Control first, then install the service with: node dist/cli/index.js service install");
    }
    const defaultWebRoot = resolve(fileURLToPath(new URL("../../out", import.meta.url)));
    const webRoot = resolve(option("--web-root", args) ?? defaultWebRoot);
    if (!existsSync(webRoot)) throw new Error(`Static dashboard not found at ${webRoot}. Run pnpm build first.`);
    const port = validatedPort(option("--port", args) ?? "47831", "dashboard");
    const mcpPort = validatedPort(option("--mcp-port", args) ?? "47832", "MCP");
    const host = option("--host", args) ?? "0.0.0.0";
    const browseRoot = resolve(option("--browse-root", args) ?? homedir());
    const memoryWarningMiB = optionalPositiveNumber(option("--memory-warning-mib", args), "Memory warning threshold");
    const configuredPublicOrigin = option("--public-url", args);
    const publicOrigin = configuredPublicOrigin ? parsePublicControllerOrigin(configuredPublicOrigin) : undefined;
    validatePublicControllerBackend(host, publicOrigin);
    const startArguments = buildServiceStartArguments({
      host,
      port,
      mcpPort,
      browseRoot,
      dataDirectory: paths.dataDirectory,
      stateDirectory: paths.stateDirectory,
      webRoot,
      noMcp: args.includes("--no-mcp"),
      memoryWarningMiB,
      publicOrigin,
      mcpSessionOptions: parseMcpSessionOptions(args),
      ...migrationBackup,
      backupPolicy, userBackupPolicy, remoteBackupOptions: remoteBackup,
    });
    const installOptions: ServiceInstallOptions = {
      nodePath: resolve(process.execPath),
      entrypointPath,
      workingDirectory: resolve(fileURLToPath(new URL("../../", import.meta.url))),
      startArguments,
      stateDirectory: paths.stateDirectory,
      refresh: requested.includes("--refresh"),
    };
    const changes = serviceSettingChanges(installed, args, startArguments);
    for (const change of changes) writeCliLine(`Service setting change: ${change}`);
    if (requested.includes("--print")) {
      writeCliLine(manager.kind === "systemd" ? renderSystemdUnit(installOptions) : renderLaunchAgent(installOptions));
      return;
    }
    if (legacyInstalled && changes.length && !requested.includes("--yes")) {
      throw new Error("Legacy service settings would change. Review service install --print, then repeat with --yes to accept the listed changes.");
    }
    manager.assertInstalledServiceConfiguration();
    // The unit's output goes to a service log, so a first-run token is shown here, before it starts.
    bootstrapServiceInstallationToken(paths, { terminal: process.stdout, locale: systemLocale(process.env) });
    if (legacyInstalled || (installed && installOptions.refresh)) {
      writeCliLine("Warning: installing this upgrade restarts the controller and stops its managed servers and active tests. Reacquire claims and start servers after the upgrade.");
    }
    mkdirSync(paths.logDirectory, { recursive: true, mode: 0o700 });
    const result = manager.install(installOptions);
    writeCliLine(`${result.changed ? "Installed" : "Service already up to date"}: ${result.definitionPath}`);
    if (result.legacy) {
      writeCliLine(`Migrated the legacy worktree-switcher service: ${result.legacy.wasActive ? "stopped, " : ""}disabled and removed ${result.legacy.definitionPath}`);
      for (const path of result.legacy.migratedDropIns) writeCliLine(`Copied legacy systemd drop-in to ${path}`);
      if (result.legacy.retainedDropInDirectory) {
        writeCliLine(`Warning: kept ${result.legacy.retainedDropInDirectory} because some entries could not be migrated verbatim. Review it against ${result.definitionPath}.d and remove it afterwards.`);
      }
    }
    writeCliLine("The user service is enabled and started. Run worktree-control service status for details.");
    if (manager.kind === "systemd") {
      writeCliLine("It starts with your user session. Pre-login startup requires administrator-approved loginctl enable-linger; this command never enables it.");
    }
    return;
  }
  if (action === "status") {
    await printServiceStatus(manager, paths);
    return;
  }
  if (action === "start") manager.start();
  else if (action === "stop") manager.stop();
  else if (action === "restart") manager.restart();
  else if (action === "uninstall") {
    const result = manager.uninstall();
    writeCliLine(`${result.removed ? "Removed" : "Service was not installed"}: ${result.definitionPath}`);
    if (result.legacyDefinitionPath) writeCliLine(`Removed the legacy worktree-switcher service: ${result.legacyDefinitionPath}`);
    writeCliLine("Application data, credentials, and logs were preserved.");
    return;
  } else if (action === "url" || action === "open") {
    const access = readServiceAccess(paths.serviceAccessPath);
    if (!access || !processExists(access.pid)) throw new Error("The service is not running or its access record is stale.");
    if (action === "open") openBrowser(access.accessUrl);
    else writeCliLine(access.accessUrl);
    return;
  } else {
    throw new Error("Available service commands: install, status, start, stop, restart, url, open, uninstall");
  }
  writeCliLine(`Service ${action} requested.`);
  await printServiceStatus(manager, paths);
}

async function printServiceStatus(manager: UserServiceManager, paths: ReturnType<typeof resolveAppPaths>): Promise<void> {
  const status = manager.status();
  const access = readServiceAccess(paths.serviceAccessPath);
  const currentAccess = access && status.pid === access.pid ? access : null;
  writeCliLine(`Service: ${status.installed ? status.state : "not installed"} (${status.platform})`);
  writeCliLine(`Definition: ${status.definitionPath}`);
  if (status.legacyDefinitionPath) {
    writeCliLine(legacyServiceWarning(status.legacyDefinitionPath));
  }
  if (status.pid) writeCliLine(`Controller PID: ${status.pid}`);
  if (status.uptimeSeconds !== null) writeCliLine(`Uptime: ${formatDuration(status.uptimeSeconds)}`);
  if (status.residentMemoryBytes !== null) writeCliLine(`Controller memory (RSS): ${formatBytes(status.residentMemoryBytes)}`);
  if (status.cpuPercent !== null) writeCliLine(`Controller CPU: ${status.cpuPercent.toFixed(1)}%`);
  if (status.restarts !== null) writeCliLine(`Restarts: ${status.restarts}`);
  if (status.lastExitStatus !== null) writeCliLine(`Last exit status: ${status.lastExitStatus}`);
  if (currentAccess) {
    writeCliLine(`Version: ${currentAccess.version}`);
    writeCliLine(`Dashboard: ${publicDashboardEndpoint(currentAccess)}`);
    if (currentAccess.mcpEndpoint) {
      writeCliLine(`MCP: ${currentAccess.mcpEndpoint}`);
      writeCliLine("If your session has no worktree-control MCP tools, report the missing connection to the host operator.");
    }
    writeCliLine(`Logs: ${currentAccess.logDirectory}`);
    writeCliLine("Access URL: worktree-control service url");
    try {
      const token = controllerAccessToken(currentAccess);
      if (token || currentAccess.authenticationMode === "open") {
        const response = await fetch(`${localDashboardEndpoint(currentAccess)}/api/dashboard`, {
          headers: token ? { "X-Worktree-Control-Token": token } : {},
          signal: AbortSignal.timeout(1_000),
        });
        if (response.ok) {
          const dashboard = await response.json() as ControllerDashboardResponse;
          const capacity = dashboard.capacity;
          if (capacity) {
            writeCliLine(`Server capacity: ${capacity.used}/${capacity.enabled ? capacity.limit : "unlimited"}`);
            if (capacity.holders.length) writeCliLine(`Capacity holders: ${capacity.holders.map(({ projectName }) => projectName).join(", ")}`);
          }
        }
      }
    } catch {
      writeCliLine("Server capacity: unavailable");
    }
  } else {
    writeCliLine(`Logs: ${paths.logDirectory}`);
  }
}

/** Drops the global --data-dir/--state-dir options that `paths` already consumed. */
function withoutPathOptions(args: string[]): string[] {
  const result: string[] = [];
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "--data-dir" || args[index] === "--state-dir") index++;
    else result.push(args[index]!);
  }
  return result;
}

function validatedPort(value: string, label: string): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error(`Invalid ${label} port.`);
  return port;
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function formatDuration(seconds: number): string {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  return [hours ? `${hours}h` : "", minutes || hours ? `${minutes}m` : "", `${remainder}s`].filter(Boolean).join(" ");
}

function formatBytes(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

async function listen(server: import("node:http").Server, port: number, host: string): Promise<void> {
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolveListen);
  });
}

function findLanAddress(): string | null {
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === "IPv4" && !address.internal) return address.address;
    }
  }
  return null;
}

main().catch((error) => {
  if (sessionOutput) {
    const line = error instanceof UpgradeError ? JSON.stringify(upgradeErrorBody(error))
      : error instanceof SessionDescribeError ? JSON.stringify({ error: error.error })
      : error instanceof ProviderAdminError ? JSON.stringify(providerAdminErrorBody(error))
      : error instanceof Error ? error.message : String(error);
    sessionOutput.reportError(line); return;
  }
  // Every family prints the upgrade refusals (upgrade_required at an ordinary opening, and
  // the upgrade command's own errors) as the same JSON body, unchanged by its own translation.
  if (error instanceof UpgradeError || process.argv[2] === "upgrade") {
    console.error(JSON.stringify(upgradeErrorBody(error))); process.exitCode = 1; return;
  }
  if (process.argv[2] === "auth" && process.argv[3] === "fence") {
    console.error(JSON.stringify(providerAdminErrorBody(error))); process.exitCode=1; return;
  }
  if (process.argv[2] === "auth" && isProviderCommandArgs(process.argv.slice(3))) {
    const body = error instanceof AdminRequestError
      ? { code: error.code ?? "admin_outcome_unknown", error: error.message,
        ...(error.committed ? { committed: true } : {}), ...(error.cleanupConfirmed === false ? { cleanupConfirmed: false } : {}) }
      : providerAdminErrorBody(error instanceof ProviderAdminError ? error : new ProviderAdminError("provider_failed"));
    console.error(JSON.stringify(body)); process.exitCode = 1; return;
  }
  console.error(error instanceof KnowledgeError ? JSON.stringify(knowledgeFailure(error).body) : error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
