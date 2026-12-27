import type { TestRunMutationId } from "../shared/contracts/test-run-operations";
import type { SystemMutationId } from "../shared/contracts/system-operations";
import type { BackupMutationId } from "../shared/contracts/backup-operations";
import type { UserBackupMutationId } from "../shared/contracts/user-backup-operations";
import type { remoteMutationIds } from "../shared/contracts/remote-operations";
import { projectWorkerSchema } from "../shared/contracts/remote-results";
import type { VaultMutationId } from "../shared/contracts/vault-operations";
import type { ProjectTransferId } from "../shared/contracts/project-transfer";
import type { ConfigurationMutationId } from "../shared/contracts/configuration-operations";
import { closeSync, openSync, readSync, writeSync } from "node:fs";
import type { Readable } from "node:stream";
import { z } from "zod";
import { assertPrivateAdminSocket, COORDINATION_OPERATOR_HEADER, COORDINATION_SESSION_HEADER, requestAdminSocket, type AdminReplyHeaders, type AdminSocketReply } from "../server/admin-socket";
import { ControllerAlreadyRunningError, type ControllerLock } from "../server/controller-lock";
import { resolveAppPaths, type AppPaths } from "../server/paths";
import { SecurityFenceError, UpgradeError } from "../server/infrastructure/sqlite";
import { SqliteStateStore } from "../server/sqlite-store";
import { BackupHandoffPendingError, assertBackupHandoffCompleted } from "../server/modules/backups";
import { buildOfflineOperationsRuntime } from "../server/bootstrap/offline-operations-runtime";
import { closeOfflineStore } from "../server/bootstrap/offline-store-ownership";
import { createAuthenticationAdministration, retainAuthenticationOwnership, type AuthenticationAdministrationOptions } from "../server/bootstrap/authentication-administration";
import { AuthenticationRequestBudget } from "../server/bootstrap/authentication-request-budget";
import { AuthenticationService, ProviderAdminError } from "../server/modules/authentication";
import { SystemGitWorktreeReader } from "../server/git-worktrees";
import {
  isAccountProviderInput, isAccountTokenLabel, isReleasedAccountProviderResult, isReleasedAccountResult, isReleasedKnowledgeAttachmentResult,
  isReleasedKnowledgeContentResult, isReleasedRoleResult, isReleasedTokenResult, MAX_PROJECT_REGISTRATIONS, OperationError, publicError, releaseError, sessionDescribe,
  type AccountOperationId, type AccountProviderOperationId, type AuthenticationContext, type ReadReleaseResult,
} from "../server/modules/operations";
import { accountId as releasedAccountIdOf, authenticationModes, effectStates, errorCategories, errorCategoryStatus, installationPermissions, isRoleRevision,
  projectPermissions, retryDispositions, ROLE_LIST_LIMIT, type ProjectListResult, type ProjectStatusResult, type ProjectWorktreesResult,
  type PublicOperationError, type RegistrationFailure, type SessionDescription } from "../shared/contracts/operations";
import { AUTH_CLI_ACTOR } from "./auth-management";
import { acquireCommandLock } from "./command-lock";
import { outOfSpace } from "./storage-space";
import { AccountProviderInputError, isAccountProviderVerb, parseAccountProviderArguments, readAccountProviderInput, type AccountProviderSource } from "./account-provider-input";
import { OperatorSessionFileError, readOperatorSession, type OperatorSessionFile } from "./coordination-file";
import type { KnowledgeContentName } from "../shared/contracts/knowledge-content";
import { isKnowledgeAttachmentName, knowledgeAttachmentResponseBytes, type KnowledgeAttachmentName } from "../shared/contracts/knowledge-attachment-operations";
import { loadAttachmentLimits } from "../server/modules/knowledge";
import { parseProjectMutation, type ProjectMutationId, type ProjectMutationInput, type ProjectMutationRequest } from "../shared/contracts/project-mutations";
import { runtimeExtensionMs } from "../server/transports/runtime-limits";
import type { RuntimeMutationId } from "../shared/contracts/runtime-operations";
import { isClaimId, isClaimInstant, isClaimWorktreePath, type ClaimOperationId } from "../shared/contracts/claims";
import { parseProjectMutationResult } from "../shared/contracts/project-mutation-results";
import { parseProjectWait, PROJECT_WAIT_INVALID_INPUT, type ProjectWaitInput } from "../shared/contracts/project-wait";
import { createOfflineProjectMutations, type OfflineProjectMutations } from "./project-mutation-offline";
import { readReconciledReceipts } from "./remote-execution-settlement";
import { LinuxWorkerRecoveryHost } from "../server/infrastructure/git";
import { WorkerRecoveryService } from "../server/modules/remote-verification";

/** Only the already released operator DTO is accepted. Unknown fields are errors, never echoed. */
const description = z.object({
  actor: z.object({ kind: z.literal("operator"), accountId: z.null() }).strict(),
  mode: z.enum(authenticationModes), listener: z.literal("unix"), fullAuthority: z.literal(true),
  installationPermissions: z.array(z.enum(installationPermissions)),
  projects: z.array(z.object({ projectId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/),
    permissions: z.array(z.enum(projectPermissions)) }).strict()).max(500),
  projectsTruncated: z.boolean(), freshLogin: z.object({ state: z.literal("exempt"), validUntil: z.null() }).strict(),
}).strict();
const failure = z.object({ error: z.object({ category: z.enum(errorCategories), status: z.number().int(),
  reason: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), retry: z.enum(retryDispositions), effect: z.null() }).strict() }).strict();

export class SessionDescribeError extends Error {
  constructor(readonly error: PublicOperationError) { super(`${error.category}: ${error.reason} (${error.retry})`); }
}
const localFailure = (reason: string) => new SessionDescribeError(publicError(new OperationError("unavailable", reason)));
/** A command without a controller that could not start. A full disk has the reason and the retry the controller gives for it. */
const unstarted = (error: unknown, reason: string, effect: "not_started" | null = null) => new SessionDescribeError(publicError(outOfSpace(error)
  ? new OperationError("unavailable", "database_unavailable", { effect, retry: "retry" }) : new OperationError("unavailable", reason, { effect })));

type OutputStream = {
  readonly destroyed: boolean;
  readonly writableEnded: boolean;
  readonly writable: boolean;
  write(chunk: string): boolean;
  on(event: "error", listener: () => void): unknown;
};

/** Install only for this finite command, before its first write. Keep listeners until
 * process termination: a delayed stream error can arrive even after main resolves.
 * They set exitCode, never exit, so offline drain/close/release always gets to finish.
 */
export function createSessionDescribeOutput(stdout: OutputStream = process.stdout, stderr: OutputStream = process.stderr,
  fail: () => void = () => { process.exitCode = 1; }) {
  let outputFailed = false, stderrFailed = false, reported = false;
  const reportError = (line: string) => {
    if (reported) return;
    reported = true;
    fail();
    if (stderrFailed || stderr.destroyed) return;
    // One small diagnostic, well below a pipe buffer. Never retry a full/closed stderr.
    try { writeSync(2, `${line}\n`); } catch { stderrFailed = true; }
  };
  stdout.on("error", () => {
    outputFailed = true;
    reportError(JSON.stringify({ error: localFailure("output_unavailable").error }));
  });
  stderr.on("error", () => { stderrFailed = true; fail(); });
  return {
    reportError,
    write(line: string) {
      try {
        if (outputFailed || stdout.destroyed || stdout.writableEnded || !stdout.writable) throw localFailure("output_unavailable");
        // A false return is backpressure: the complete payload is committed to Node.
        // A later error means failed delivery after that commit, handled by the listener.
        // Pending pipe writes keep the process alive without delaying offline cleanup:
        // https://nodejs.org/download/release/v24.19.0/docs/api/process.html#processexitcode
        stdout.write(`${line}\n`);
        if (outputFailed) throw localFailure("output_unavailable");
      } catch {
        outputFailed = true;
        throw localFailure("output_unavailable");
      }
    },
  };
}

/**
 * A write of `knowledge threads create` that failed after its success was
 * known: the thread exists, so the effect is `committed`, never `null`.
 */
const committedOutputFailure = () => new SessionDescribeError(publicError(new OperationError("unavailable", "output_unavailable"), "committed"));

/**
 * The finite output of `knowledge threads create`. Like the read commands'
 * handler, it keeps its listeners until process termination and sets exitCode
 * without exiting, and it writes at most one diagnostic to standard error. It
 * differs in what a failed standard output reports: the command writes only
 * after the outcome is known, so a failed write, synchronous or a late stream
 * error, reports `output_unavailable` with effect `committed`. A synchronous
 * failure is thrown, so the offline runner classifies it as its failed
 * delivery and the socket path reports it; a stream error before any write
 * only sets the exit code, and the command's own answer is the diagnostic.
 */
export function createThreadsCreateOutput(stdout: OutputStream = process.stdout, stderr: OutputStream = process.stderr,
  fail: () => void = () => { process.exitCode = 1; }) {
  let outputFailed = false, stderrFailed = false, reported = false, written = false, thrown = false;
  const reportError = (line: string) => {
    if (reported) return;
    reported = true;
    fail();
    if (stderrFailed || stderr.destroyed) return;
    try { writeSync(2, `${line}\n`); } catch { stderrFailed = true; }
  };
  stdout.on("error", () => {
    outputFailed = true;
    // A failure already thrown is reported by the command's own answer (the runner's failed delivery offline).
    if (written && !thrown) reportError(JSON.stringify({ error: committedOutputFailure().error }));
    else fail();
  });
  stderr.on("error", () => { stderrFailed = true; fail(); });
  return {
    reportError,
    write(line: string) {
      written = true;
      try {
        if (outputFailed || stdout.destroyed || stdout.writableEnded || !stdout.writable) throw committedOutputFailure();
        // A false return is backpressure: the complete payload is committed to Node.
        stdout.write(`${line}\n`);
        if (outputFailed) throw committedOutputFailure();
      } catch {
        outputFailed = true; thrown = true;
        throw committedOutputFailure();
      }
    },
  };
}

/** Whether a decoded reply is exactly a released DTO; never transforms it. */
export type Validator = (value: unknown) => boolean;
const zodValidator = (schema: z.ZodType): Validator => value => schema.safeParse(value).success;

/** Accepts only a released DTO, or a released refusal whose status matches; anything else is `admin_invalid_response`. */
export function replyDecoder(success: Validator) {
  return (status: number | undefined, value: unknown): unknown => {
    if (status === 200) {
      if (!success(value)) throw localFailure("admin_invalid_response");
      return value; // Validate without transforming or adding fields to the released projection.
    }
    const parsed = failure.safeParse(value);
    if (!parsed.success || status !== parsed.data.error.status || status !== errorCategoryStatus[parsed.data.error.category]
      || JSON.stringify(releaseError(parsed.data.error)) !== JSON.stringify(parsed.data.error)) {
      throw localFailure("admin_invalid_response");
    }
    throw new SessionDescribeError(parsed.data.error);
  };
}

const registrationId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/);
const projectIdText = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/);
/** A registration's observed mapping version: a positive safe integer, or null for a row not stamped yet. Required. */
const mappingVersion = z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable();
const registrationBase = z.object({ registrationId, name: z.string(), port: z.number().int(),
  phase: z.enum(["stopped", "starting", "running", "stopping", "failed"]), worktreePath: z.string().nullable(), claim: z.enum(["none", "own", "other"]),
  claimWorktreePath: z.string().refine(isClaimWorktreePath).optional(), mappingVersion }).strict();
const claimFields = {
  ownClaim: z.object({ claimId: z.string().refine(isClaimId), worktreePath: z.string().refine(isClaimWorktreePath),
    expiresAt: z.string().refine(value => isClaimInstant(Date.parse(value)) && new Date(value).toISOString() === value) }).strict().optional(),
  forceReleaseClaimId: z.string().refine(isClaimId).optional(),
};
const consistentClaim = (entry: z.infer<typeof registrationBase> & {
  ownClaim?: { worktreePath: string }; forceReleaseClaimId?: string; claimHolder?: unknown;
}) => (entry.claim !== "none" || (entry.claimWorktreePath === undefined && entry.claimHolder === undefined))
  && (!entry.ownClaim || (entry.claim === "own" && (entry.claimWorktreePath === undefined || entry.claimWorktreePath === entry.ownClaim.worktreePath)))
  && (!entry.forceReleaseClaimId || entry.claim === "other");
const registrationSummary = registrationBase.refine(consistentClaim);
const placementFields = {
  selectedWorktreePath: z.string().nullable(), startedAt: z.string().nullable(), managedServer: z.boolean(), repositoryPath: z.string().optional(),
  failure: z.object({ code: z.enum(["port_in_use", "missing_dev_script", "missing_dependency", "invalid_arguments", "missing_executable", "resource_limit",
    "startup_timeout", "process_exit", "unknown"] satisfies RegistrationFailure["code"][]), details: z.string().optional() }).strict().nullable(),
};
const consistentFailure = (entry: { phase: string; failure: unknown }) => (entry.phase === "failed") === (entry.failure !== null);
const parentlessRegistration = registrationBase.extend({ ...claimFields, ...placementFields }).strict().refine(consistentClaim).refine(consistentFailure);
const registrationStatus = registrationBase.extend({ ...claimFields, ...placementFields,
  launch: z.object({ executable: z.string(), args: z.array(z.string()) }).strict().optional(),
  claimHolder: z.object({ kind: z.enum(["human", "agent", "installation", "operator"]), accountId: projectIdText.nullable() }).strict().optional() }).strict()
  .refine(consistentClaim).refine(consistentFailure);
/** The released DTOs of the project reads, as the operator receives them. Unknown fields are errors. */
const projectList = z.object({ items: z.array(z.union([
  z.object({ projectId: projectIdText, name: z.string(), status: z.enum(["active", "archived"]), registrations: z.array(registrationSummary).max(16),
    registrationsTruncated: z.boolean() }).strict(),
  z.object({ projectId: z.null(), name: z.string(), status: z.null(), registrations: z.array(parentlessRegistration).length(1), registrationsTruncated: z.literal(false) }).strict(),
])).max(100), nextCursor: z.string().nullable() }).strict();
const projectStatus = z.object({ projectId: projectIdText, name: z.string(), status: z.enum(["active", "archived"]), revision: z.number().int().positive(),
  writable: z.boolean(), compact: z.boolean(), registrations: z.array(z.union([registrationStatus, registrationSummary])).max(16), registrationsTruncated: z.boolean(),
  workers: z.array(projectWorkerSchema).optional() }).strict();
const worktreeInsights = z.object({ lastCommitAt: z.string().nullable(), merged: z.boolean().nullable(), mergedInto: z.string().nullable(),
  isDefaultBranch: z.boolean().nullable(), lastLaunchedAt: z.string().nullable() }).strict();
const projectWorktrees = z.object({ projectId: projectIdText.nullable(), registrations: z.array(z.object({ registrationId, discovery: z.enum(["complete", "partial", "unavailable"]),
  worktrees: z.array(z.object({ path: z.string(), branch: z.string().nullable(), head: z.string(), shortHead: z.string(), detached: z.boolean(), locked: z.boolean(),
    prunable: z.boolean(), dirty: z.boolean().nullable(), insights: worktreeInsights.optional() }).strict()).max(64), worktreesTruncated: z.boolean() }).strict()).max(16), registrationsTruncated: z.boolean() }).strict();

/**
 * The fixed reason of an operator session file refusal (D1c-2). It names
 * neither the path nor any file content.
 */
export function operatorSessionReason(error: unknown): string {
  return error instanceof OperatorSessionFileError ? `operator_session_${error.code}` : "operator_session_unavailable";
}

/** Whether a reply carries either coordination header: no answer of the unix listener returns the secret. */
export function carriesCoordinationHeaders(headers: AdminReplyHeaders, operator: boolean): boolean {
  return headers(COORDINATION_SESSION_HEADER).length !== 0 || (operator && headers(COORDINATION_OPERATOR_HEADER).length !== 0);
}

/**
 * The saved operator session that an online bound read presents, or `null`
 * when no file is saved. A malformed or unsafe file refuses the read, never
 * becomes an unbound one; so does a socket that is not the controller's
 * private one. Reads only: the file is neither changed nor removed here.
 */
function boundPresentation(paths: AppPaths): OperatorSessionFile | null {
  let session: OperatorSessionFile | null;
  try { session = readOperatorSession(paths.stateDirectory); }
  catch (error) { throw localFailure(operatorSessionReason(error)); }
  if (session === null) return null;
  try { assertPrivateAdminSocket(paths.adminSocketPath); }
  catch (error) { throw localFailure((error as { code?: unknown }).code === "admin_socket_missing" ? "admin_socket_missing" : "admin_socket_unsafe"); }
  return session;
}

type OfflineOperationsRuntime = ReturnType<typeof buildOfflineOperationsRuntime>;
type OfflineRuntime = Extract<OfflineOperationsRuntime, { supported: true }>;
/** One read of the lock-first CLI (`runLockFirstRead`). */
interface LockFirstRead {
  /** The operation's exact path on the private socket. */
  path: AdminSocketReply["path"];
  input: Record<string, unknown>;
  success: Validator;
  /**
   * Online only: present the saved operator coordination session, when one is
   * saved, as `Coordination-Session` and `Coordination-Operator` (D1c-2). The
   * offline path never reads the file.
   */
  bound?: true;
  /** Online only: the operation's own result ceiling on the socket, in bytes; absent, the default {@link OPERATIONS_RESPONSE_BYTES}. */
  maxResponseBytes?: number;
  /** Offline only: compose the installation's Knowledge attachment storage ({@link offlineAttachments}). */
  attachments?: true;
  /** Release through the offline runner; `commit` emits inside admission. */
  release(runtime: OfflineRuntime, context: AuthenticationContext, options: { eligible(): boolean; connected(): boolean; deadline: number; commit(value: unknown): void }): Promise<ReadReleaseResult>;
}

/** The private socket's default result ceiling, which every operation has unless it declares its own. */
export const OPERATIONS_RESPONSE_BYTES = 256 * 1024;

/**
 * The installation's Knowledge attachment storage, as the controller composes
 * it: its object directory and the installed policy, read under the held
 * lock. Only an attachment command composes it, so every other offline
 * command keeps reading neither; a policy file that cannot be read refuses
 * the command (`offline_unavailable`) before the runtime is built.
 */
function offlineAttachments(paths: AppPaths) {
  return { objectDirectory: paths.knowledgeAttachmentDirectory, limits: loadAttachmentLimits(paths.dataDirectory) };
}

/** Lock alone selects the path. A failed owner request can never become an offline invocation. */
export async function runSessionDescribe(args: string[], paths: AppPaths, write: (line: string) => void = console.log): Promise<void> {
  if (args.length !== 1 || args[0] !== "describe") throw new Error("Usage: session describe [--data-dir PATH] [--state-dir PATH]");
  await runLockFirstRead({ path: "/api/operations/session.describe", input: {}, success: zodValidator(description),
    release: (runtime, context, options) => runtime.runner.readRelease<Record<string, never>, SessionDescription, SessionDescription>(sessionDescribe, context, {}, options) }, paths, write);
}

const PROJECTS_USAGE = "Usage: projects list [--limit N] [--cursor CURSOR] | projects status PROJECT_ID [--compact] [--after-registration-id ID]"
  + " | projects worktrees (PROJECT_ID | --registration-id ID [--after-worktree-path PATH]) [--insights] | projects wait PROJECT_ID --cursor CURSOR [--timeout-ms N] [--data-dir PATH] [--state-dir PATH]";

const WAIT_PATH_FLAGS: ReadonlySet<string> = new Set(["--data-dir", "--state-dir"]);
const WAIT_FLAGS: ReadonlySet<string> = new Set(["--cursor", "--timeout-ms", ...WAIT_PATH_FLAGS]);

/**
 * Whether `args` (after `projects`) name `projects wait`: the first token
 * left after leading `--data-dir`/`--state-dir` pairs, each value consumed
 * verbatim, is `wait`. It selects exactly the commands whose verb
 * `parseProjectsCommand` would see as `wait` after the path options are
 * removed, so the entry point never hands a wait to another project parser.
 */
export function isProjectsWaitCommand(args: readonly string[]): boolean {
  let index = 0;
  while (index < args.length && WAIT_PATH_FLAGS.has(args[index]!)) index += 2;
  return args[index] === "wait";
}

/** A parsed `projects wait`: the input before the shared contract, and the path options given. */
export interface ProjectsWaitArguments {
  input: { projectId: string; cursor: string; timeoutMs?: number };
  dataDir?: string; stateDir?: string;
}

/**
 * The one grammar of `projects wait` after `projects`. Pure: no path, lock or
 * socket is touched. Each of `--cursor`, `--timeout-ms`, `--data-dir` and
 * `--state-dir` takes the next argument as its value verbatim, whatever it
 * is: an issued cursor is base64url and can begin with `-`, so a cursor such
 * as `--data-dir` or `--remote-verification-config` is the cursor, never an
 * option. Each flag at most once. The path options may come before the verb,
 * before the project ID or after it; `--cursor` and `--timeout-ms` only after
 * the project ID. A path option's value is not empty. `--timeout-ms` is a
 * decimal of at most five digits; the shared contract decides the range and
 * the project ID and cursor grammar before any lock. Anything else, an
 * unknown flag, a missing value or an extra argument, is a usage error.
 */
export function parseProjectsWaitArguments(args: readonly string[]): ProjectsWaitArguments {
  const usage = () => new Error(PROJECTS_USAGE);
  const values = new Map<string, string>();
  let verb = false, projectId: string | undefined;
  for (let index = 0; index < args.length;) {
    const token = args[index]!;
    if (WAIT_FLAGS.has(token)) {
      const value = args[index + 1];
      if (value === undefined || values.has(token) || (!WAIT_PATH_FLAGS.has(token) && projectId === undefined)) throw usage();
      if (WAIT_PATH_FLAGS.has(token) && value === "") throw usage();
      if (token === "--timeout-ms" && !/^[0-9]{1,5}$/.test(value)) throw usage();
      values.set(token, value);
      index += 2;
      continue;
    }
    if (!verb && token === "wait") verb = true;
    else if (verb && projectId === undefined && !token.startsWith("--")) projectId = token;
    else throw usage();
    index++;
  }
  const cursor = values.get("--cursor"), timeout = values.get("--timeout-ms");
  if (projectId === undefined || cursor === undefined) throw usage();
  const dataDir = values.get("--data-dir"), stateDir = values.get("--state-dir");
  return {
    input: { projectId, cursor, ...(timeout === undefined ? {} : { timeoutMs: Number(timeout) }) },
    ...(dataDir === undefined ? {} : { dataDir }), ...(stateDir === undefined ? {} : { stateDir }),
  };
}

/**
 * The entry point's `projects wait`, routed before every global option scan
 * (`--remote-verification-config`, the backup and MCP session options, the
 * generic `--data-dir`/`--state-dir` lookup), which would otherwise read a
 * cursor value as an option. Paths come only from this command's grammar.
 */
export async function runProjectsWaitCommand(args: readonly string[], write: (line: string) => void): Promise<void> {
  const parsed = parseProjectsWaitArguments(args);
  await runProjectWait(parsed.input, resolveAppPaths(parsed.dataDir, parsed.stateDir), write);
}

/**
 * The project reads (D2a) through the same lock-first selection as session
 * describe, and `projects wait` (D3-3c), online only, with its path options
 * already resolved: the grammar of `parseProjectsWaitArguments` without
 * `--data-dir` or `--state-dir`. The shared contract (`parseProjectWait`)
 * then decides the wait's input before any lock.
 */
export function parseProjectsCommand(args: string[]): { operation: "project.list" | "project.status" | "project.worktrees" | "project.wait"; input: Record<string, unknown> } {
  const [verb, ...rest] = args;
  const usage = () => new Error(PROJECTS_USAGE);
  if (verb === "wait") {
    const parsed = parseProjectsWaitArguments(args);
    if (parsed.dataDir !== undefined || parsed.stateDir !== undefined) throw usage();
    return { operation: "project.wait", input: parsed.input };
  }
  if (verb === "list") {
    const input: Record<string, unknown> = {};
    for (let i = 0; i < rest.length; i += 2) {
      const [flag, value] = [rest[i], rest[i + 1]];
      if (value === undefined || value.startsWith("--")) throw usage();
      if (flag === "--limit" && input.limit === undefined && /^[0-9]{1,3}$/.test(value)) input.limit = Number(value);
      else if (flag === "--cursor" && input.cursor === undefined) input.cursor = value;
      else throw usage();
    }
    return { operation: "project.list", input };
  }
  // Each flag at most once, in any order; the operation validates the values on every path.
  const flagged = (flags: string[], input: Record<string, unknown>, bare: Record<string, string>, valued: Record<string, string>) => {
    for (let i = 0; i < flags.length; i++) {
      const flag = flags[i]!, field = flag.startsWith("--") ? bare[flag] ?? valued[flag] : undefined;
      if (field === undefined || input[field] !== undefined) throw usage();
      if (bare[flag] !== undefined) { input[field] = true; continue; }
      const value = flags[++i];
      if (value === undefined || value.startsWith("--")) throw usage();
      input[field] = value;
    }
    return input;
  };
  const byProject = rest[0] !== undefined && !rest[0].startsWith("--");
  if (verb === "status" && byProject) {
    return { operation: "project.status", input: flagged(rest.slice(1), { projectId: rest[0] }, { "--compact": "compact" }, { "--after-registration-id": "afterRegistrationId" }) };
  }
  if (verb === "worktrees" && byProject) return { operation: "project.worktrees", input: flagged(rest.slice(1), { projectId: rest[0] }, { "--insights": "insights" }, {}) };
  if (verb === "worktrees") {
    const input = flagged(rest, {}, { "--insights": "insights" }, { "--registration-id": "registrationId", "--after-worktree-path": "afterWorktreePath" });
    if (input.registrationId === undefined) throw usage();
    return { operation: "project.worktrees", input };
  }
  throw usage();
}

/**
 * Whether a `project.status` reply answers exactly this request: the strict
 * DTO of the requested project, in the requested form (summary entries when
 * `compact`, detail entries otherwise), its registrations strictly ascending
 * by ID and all after the requested boundary, and `registrationsTruncated`
 * only on a full page of 16. A reply about another project or page is never
 * printed as this one's.
 */
function answersStatusRequest(input: Record<string, unknown>, value: unknown): boolean {
  if (!projectStatus.safeParse(value).success) return false;
  const answer = value as { projectId: string; compact: boolean; registrations: Array<{ registrationId: string }>; registrationsTruncated: boolean; workers?: unknown };
  if (answer.compact && answer.workers !== undefined) return false;
  const compact = input.compact === true;
  if (answer.projectId !== input.projectId || answer.compact !== compact) return false;
  const entry = compact ? registrationSummary : registrationStatus;
  if (!answer.registrations.every(registration => entry.safeParse(registration).success)) return false;
  const after = input.afterRegistrationId;
  if (after !== undefined && (typeof after !== "string" || !registrationId.safeParse(after).success)) return false;
  let previous = typeof after === "string" ? after : null;
  for (const { registrationId: id } of answer.registrations) {
    if (previous !== null && id <= previous) return false;
    previous = id;
  }
  return !answer.registrationsTruncated || answer.registrations.length === MAX_PROJECT_REGISTRATIONS;
}

/**
 * Whether a `project.worktrees` reply answers exactly this request: the
 * requested project, or the one requested registration, and insights on every
 * tree exactly when they were asked for.
 */
function answersWorktreesRequest(input: Record<string, unknown>, value: unknown): boolean {
  const parsed = projectWorktrees.safeParse(value);
  if (!parsed.success) return false;
  const { projectId, registrations, registrationsTruncated } = parsed.data;
  const addressed = input.registrationId === undefined ? projectId === input.projectId
    : registrations.length === 1 && registrations[0]!.registrationId === input.registrationId && !registrationsTruncated;
  return addressed && registrations.every(({ worktrees }) => worktrees.every(tree => (tree.insights !== undefined) === (input.insights === true)));
}

/** The results of the project reads by operation. */
export interface ProjectReadResults {
  "project.list": ProjectListResult;
  "project.status": ProjectStatusResult;
  "project.worktrees": ProjectWorktreesResult;
}

/** One project read, for the private socket and the API alike (`path`, `success`) and for the offline runner (`release`). */
export function projectRead(operation: keyof ProjectReadResults, input: Record<string, unknown>): LockFirstRead {
  const success: Validator = operation === "project.list" ? zodValidator(projectList)
    : operation === "project.status" ? value => answersStatusRequest(input, value) : value => answersWorktreesRequest(input, value);
  return { path: `/api/operations/${operation}`, input, success, release(runtime, context, options) {
    const registered = runtime.registry.get(operation);
    if (!registered) return Promise.resolve({ status: "refused" as const, error: publicError(new OperationError("not_found", "operation_not_found")) });
    return registered.kind === "query" ? runtime.runner.queryRelease(registered, context, input, options) : runtime.runner.readRelease(registered, context, input, options);
  } };
}

export async function runProjectsCommand(args: string[], paths: AppPaths, write: (line: string) => void = console.log): Promise<void> {
  const { operation, input } = parseProjectsCommand(args);
  if (operation === "project.wait") { await runProjectWait(input, paths, write); return; }
  await runLockFirstRead({ ...projectRead(operation, input), bound: true }, paths, write);
}

// projects wait (D3-3c): one bounded wait, online only ------------------

/**
 * The private socket's inactivity and total deadline of one `projects wait`:
 * the listener's ordinary 10 s request budget plus the 20 s maximum wait it
 * adds for this operation (30 s), and a margin. Other project reads keep 15 s.
 */
export const PROJECT_WAIT_SOCKET_TIMEOUT_MS = 35_000;
/** Pacing advice the operation releases after a change and after an unchanged answer (f9610579). */
const PROJECT_WAIT_RETRY_CHANGED_MS = 1_000;
const PROJECT_WAIT_RETRY_UNCHANGED_MS = 2_000;
/** The controller run's epoch: a lowercase version-4 UUID (`randomUUID`). */
const WAIT_EPOCH = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** An issued cursor: a SHA-256 digest as unpadded base64url, 43 characters whose last one carries 4 bits. */
const WAIT_CURSOR = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
const waitFields = { projectId: projectIdText, epoch: z.string().regex(WAIT_EPOCH), cursor: z.string().regex(WAIT_CURSOR) };
const projectWaitChanged = z.object({ ...waitFields, retryAfterMs: z.literal(PROJECT_WAIT_RETRY_CHANGED_MS), changed: z.literal(true),
  status: z.unknown() }).strict();
const projectWaitUnchanged = z.object({ ...waitFields, retryAfterMs: z.literal(PROJECT_WAIT_RETRY_UNCHANGED_MS), changed: z.literal(false) }).strict();

/**
 * Whether a `project.wait` reply answers exactly this request, never
 * transforming it. Both forms name the requested project, a controller epoch
 * and an issued cursor. A change carries a cursor other than the one sent,
 * 1 s advice and `status`, the first compact `project.status` page of that
 * project (`answersStatusRequest` with `compact`). An unchanged answer carries
 * the cursor sent, 2 s advice and no `status` key at all.
 */
export function answersWaitRequest(input: ProjectWaitInput, value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const changed: unknown = (value as { changed?: unknown }).changed;
  const answer = value as { projectId?: unknown; cursor?: unknown; status?: unknown };
  if (changed === true) {
    if (!projectWaitChanged.safeParse(value).success || !Object.prototype.hasOwnProperty.call(value, "status")) return false;
    return answer.projectId === input.projectId && answer.cursor !== input.cursor
      && answersStatusRequest({ projectId: input.projectId, compact: true }, answer.status);
  }
  if (changed === false) {
    if (!projectWaitUnchanged.safeParse(value).success) return false;
    return answer.projectId === input.projectId && answer.cursor === input.cursor;
  }
  return false;
}

/**
 * `projects wait PROJECT_ID --cursor CURSOR [--timeout-ms N]`: one
 * `project.wait` through the running controller's private socket. The input
 * is the shared contract's fresh copy with the 10 s default applied; a
 * refusal is `invalid_request`/`invalid_project_wait` before any lock. The
 * lock selects the path as for the reads, but only the socket path exists:
 *
 * - Lock taken: one request with the saved operator session presented when
 *   one is saved (the wait's binding), {@link PROJECT_WAIT_SOCKET_TIMEOUT_MS},
 *   the default result ceiling and the strict decoder `answersWaitRequest`.
 *   No idempotency key; nothing is retried or resent.
 * - Lock acquired: no controller observes runtime changes, and the operation
 *   excludes offline contexts. The lock is released at once, before any
 *   handoff check, store or runtime, and the command is refused as
 *   `unavailable`/`controller_unavailable`. A release that cannot be
 *   confirmed retains the owner and reports `disposal_unconfirmed`.
 */
async function runProjectWait(raw: Record<string, unknown>, paths: AppPaths, write: (line: string) => void): Promise<void> {
  let input: ProjectWaitInput;
  try { input = parseProjectWait(raw); }
  catch { throw new SessionDescribeError(publicError(new OperationError("invalid_request", PROJECT_WAIT_INVALID_INPUT))); }
  await runOnlineRead({ path: "/api/operations/project.wait", input: { ...input }, success: value => answersWaitRequest(input, value) },
    paths, write, PROJECT_WAIT_SOCKET_TIMEOUT_MS);
}

async function refuseOffline(lock: ControllerLock, write: boolean): Promise<never> {
  try { await closeOfflineStore(null, lock); }
  catch {
    retainAuthenticationOwnership({ store: null, lock });
    throw new ProviderAdminError("disposal_unconfirmed", undefined, false);
  }
  throw write ? notSubmitted("unavailable", "controller_unavailable") : localFailure("controller_unavailable");
}

/** Online operations release an acquired lock immediately, without opening the store. */
export async function runOnlineRead(read: Pick<LockFirstRead, "path" | "input" | "success" | "maxResponseBytes">, paths: AppPaths,
  write: (line: string) => void, timeoutMs = 15_000): Promise<void> {
  let lock: ControllerLock;
  try { lock = await acquireCommandLock(paths); }
  catch (error) {
    if (!(error instanceof ControllerAlreadyRunningError)) throw unstarted(error, "offline_lock_unavailable");
    // An operator inspecting cleanup or backups must still be able to act with a stale session file.
    const bound = read.path === "/api/operations/test_run.admin_inspect" || read.path.startsWith("/api/operations/backup.") ? undefined : true;
    const result = await requestLockOwner({ ...read, bound }, paths, timeoutMs);
    try { write(JSON.stringify(result, null, 2)); }
    catch { throw localFailure("output_unavailable"); }
    return;
  }
  await refuseOffline(lock, false);
}

/**
 * One request to the controller that owns the lock, through its private
 * socket: the read's own result ceiling (256 KiB by default), the given
 * deadline, the saved operator session when `bound` and one is saved, and
 * the strict decoder. Every failure is a sanitized refusal; nothing falls
 * back to an offline invocation.
 */
export async function requestLockOwner(read: Pick<LockFirstRead, "path" | "input" | "success" | "bound" | "maxResponseBytes">, paths: AppPaths,
  timeoutMs: number): Promise<unknown> {
  const presented = read.bound ? boundPresentation(paths) : null;
  const decode = replyDecoder(read.success);
  try {
    return await requestAdminSocket(paths.adminSocketPath, read.input, timeoutMs, read.maxResponseBytes ?? OPERATIONS_RESPONSE_BYTES, presented === null
      ? { path: read.path, decode }
      : { path: read.path, coordination: { secret: presented.secret, operator: presented },
        decode(status, value, headers) {
          if (carriesCoordinationHeaders(headers, true)) throw localFailure("admin_invalid_response");
          return decode(status, value);
        } });
  } catch (cause) {
    if (cause instanceof SessionDescribeError) throw cause;
    const code = (cause as NodeJS.ErrnoException).code;
    throw localFailure(code === "ENOENT" ? "admin_socket_missing" : code === "ECONNREFUSED" ? "admin_socket_refused"
      : code === "admin_timeout" ? "admin_timeout" : code === "admin_response_limit" ? "admin_response_limit"
      : code === "admin_invalid_response" ? "admin_invalid_response" : code === "admin_invalid_request" ? "admin_invalid_request"
      : cause instanceof SyntaxError || cause instanceof TypeError || cause instanceof ProviderAdminError ? "admin_invalid_response" : "admin_socket_failed");
  }
}

/**
 * One read, lock-first: the private socket while a controller owns the lock
 * (response bounded by the read's own ceiling, 256 KiB by default, 15 s),
 * otherwise the offline store under the held lock. A failed owner request
 * never becomes an offline invocation.
 */
async function runLockFirstRead(read: LockFirstRead, paths: AppPaths, write: (line: string) => void): Promise<void> {
  let outputFailed = false;
  const emit = (value: unknown) => {
    try { write(JSON.stringify(value, null, 2)); }
    catch { outputFailed = true; throw localFailure("output_unavailable"); }
  };
  let lock;
  try { lock = await acquireCommandLock(paths); }
  catch (error) {
    if (!(error instanceof ControllerAlreadyRunningError)) throw unstarted(error, "offline_lock_unavailable");
    emit(await requestLockOwner(read, paths, 15_000)); return;
  }
  await withOfflineRuntime(lock, paths, async runtime => {
    try { await releaseOffline(runtime, read, emit); }
    catch (error) {
      if (outputFailed) throw localFailure("output_unavailable");
      throw error;
    }
  }, read.attachments);
}

/** One release of a read through the offline runner. `commit` receives the result inside admission; a refusal is thrown. */
export async function releaseOffline(runtime: OfflineOperationsRuntime, read: Pick<LockFirstRead, "release">, commit: (value: unknown) => void): Promise<void> {
  const minted = await runtime.mintOffline({});
  if (!minted.ok) throw new SessionDescribeError(minted.error);
  if (!runtime.supported) throw localFailure("unknown_mode");
  const released = await read.release(runtime, minted.context, { eligible: runtime.eligible, connected: () => true, deadline: Date.now() + 15_000, commit });
  if (released.status !== "committed") throw new SessionDescribeError(released.error);
}

/**
 * Opens the offline store under the held lock, runs `work` over its reads and
 * then closes both, whatever `work` does. No controller runs managed servers
 * then, so every placement is stopped; discovery uses this command's own Git
 * reader. Only refusals and storage errors made for the operator leave it
 * unchanged.
 */
export async function withOfflineRuntime<T>(lock: ControllerLock, paths: AppPaths, work: (runtime: OfflineOperationsRuntime) => Promise<T>,
  withAttachments?: true): Promise<T> {
  let store: SqliteStateStore | null = null;
  let git: SystemGitWorktreeReader | null = null;
  try {
    try { assertBackupHandoffCompleted(paths.databasePath); }
    catch (error) {
      if (error instanceof BackupHandoffPendingError) throw error;
      // Record parsing errors may contain the record's bytes. Never print them.
      throw localFailure("restore_handoff_unreadable");
    }
    store = SqliteStateStore.open(paths.databasePath, lock);
    const activeMode = await store.admission.run(() => store!.getAuthenticationPolicy().mode);
    const attachments = withAttachments ? offlineAttachments(paths) : undefined;
    git = new SystemGitWorktreeReader();
    return await work(buildOfflineOperationsRuntime({ store, controllerLock: lock, activeMode, now: Date.now,
      logs: { controller() {} }, requestBudget: new AuthenticationRequestBudget(16, 4),
      projectReads: { placement: { statusSummary: () => ({ phase: "stopped", worktreePath: null, startedAt: null }) }, git },
      eligibility: { controllerEligible: () => true, providerSessionEligible: () => false },
      ...(attachments !== undefined ? { attachments } : {}) }));
  } catch (error) {
    if (error instanceof SessionDescribeError || error instanceof BackupHandoffPendingError
      || error instanceof SecurityFenceError || error instanceof UpgradeError) throw error;
    throw unstarted(error, "offline_unavailable");
  } finally {
    git?.close?.();
    try { await closeOfflineStore(store, lock); }
    catch {
      retainAuthenticationOwnership({ store, lock });
      throw new ProviderAdminError("disposal_unconfirmed", undefined, false);
    }
  }
}

// knowledge threads create (D2b-2) -----------------------------------------

const THREADS_CREATE_USAGE = "Usage: knowledge threads create --project PROJECT_ID --title TEXT (--body TEXT | --body-file PATH|-) [--idempotency-key KEY] [--data-dir PATH] [--state-dir PATH]";
/** A body file or standard input is read up to this many bytes before the lock is taken (the transports' request ceiling). */
export const THREAD_BODY_FILE_BYTES = 256 * 1024;
const THREAD_FLAGS: readonly string[] = Object.freeze(["--project", "--title", "--body", "--body-file", "--idempotency-key", "--data-dir", "--state-dir"]);
/** Refused before anything is submitted: nothing began. */
const notSubmitted = (category: ConstructorParameters<typeof OperationError>[0], reason: string) =>
  new SessionDescribeError(publicError(new OperationError(category, reason, { effect: "not_started" })));

export interface ThreadsCreateCommand {
  projectId: string; title: string;
  body: { text: string } | { file: string };
  idempotencyKey?: string; dataDir?: string; stateDir?: string;
}

/**
 * The arguments after `knowledge threads create`. Every flag takes exactly the
 * next argument as its value, verbatim, even one that starts with dashes; a
 * flag given twice, an unknown flag or a missing value is a usage error.
 */
export function parseThreadsCreateCommand(args: string[]): ThreadsCreateCommand {
  const usage = () => new Error(THREADS_CREATE_USAGE);
  if (args.length % 2 !== 0) throw usage();
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index]!, value = args[index + 1]!;
    if (!THREAD_FLAGS.includes(flag) || values.has(flag)) throw usage();
    values.set(flag, value);
  }
  const projectId = values.get("--project"), title = values.get("--title"), text = values.get("--body"), file = values.get("--body-file");
  if (projectId === undefined || title === undefined || (text === undefined) === (file === undefined)) throw usage();
  return {
    projectId, title, body: text !== undefined ? { text } : { file: file! },
    ...(values.has("--idempotency-key") ? { idempotencyKey: values.get("--idempotency-key")! } : {}),
    ...(values.has("--data-dir") ? { dataDir: values.get("--data-dir")! } : {}),
    ...(values.has("--state-dir") ? { stateDir: values.get("--state-dir")! } : {}),
  };
}

/** The refusals of one bounded input read; each names a reason only, never a path or the bytes. */
export interface BoundedReadRefusals { tooLarge(): Error; unreadable(): Error; invalid(): Error }

/**
 * Bounded strict UTF-8 read of a file, or of standard input for `-`, of at
 * most `limit` bytes. Never echoes the bytes. Shared by the thread body and
 * the Knowledge operation input (`--input-file`).
 */
export async function readBoundedText(source: string, limit: number, refusals: BoundedReadRefusals,
  stdin: AsyncIterable<unknown> & { destroy?(): void } = process.stdin): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  if (source === "-") {
    for await (const chunk of stdin) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      bytes += buffer.length;
      if (bytes > limit) { stdin.destroy?.(); throw refusals.tooLarge(); }
      chunks.push(buffer);
    }
  } else {
    let descriptor: number;
    try { descriptor = openSync(source, "r"); } catch { throw refusals.unreadable(); }
    try {
      const buffer = Buffer.alloc(64 * 1024);
      for (;;) {
        let read: number;
        try { read = readSync(descriptor, buffer, 0, buffer.length, null); } catch { throw refusals.unreadable(); }
        if (read === 0) break;
        bytes += read;
        if (bytes > limit) throw refusals.tooLarge();
        chunks.push(Buffer.from(buffer.subarray(0, read)));
      }
    } finally { closeSync(descriptor); }
  }
  try { return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)); }
  catch { throw refusals.invalid(); }
}

/** Bounded strict UTF-8 read of a body file, or of standard input for `-`. Never echoes the bytes. */
export function readThreadBody(source: string, stdin: AsyncIterable<unknown> & { destroy?(): void } = process.stdin): Promise<string> {
  return readBoundedText(source, THREAD_BODY_FILE_BYTES, {
    tooLarge: () => notSubmitted("payload_too_large", "body_too_large"),
    unreadable: () => notSubmitted("invalid_request", "body_file_unreadable"),
    invalid: () => notSubmitted("invalid_request", "invalid_body"),
  }, stdin);
}

const threadId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/);
/** The released DTO of `knowledge.create_thread`: exactly eight named fields. */
const threadResult = z.object({ thread: z.object({ id: threadId, projectId: projectIdText, title: z.string(), body: z.string(), revision: z.literal(1),
  createdBy: threadId, createdAt: z.string(), updatedAt: z.string() }).strict() }).strict();
/** Whether a reply is exactly the released DTO of `knowledge.create_thread`, as `knowledge threads create` decodes it. */
export const isReleasedThreadResult: Validator = zodValidator(threadResult);
const mutationFailure = z.object({ error: z.object({ category: z.enum(errorCategories), status: z.number().int(),
  reason: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), retry: z.enum(retryDispositions), effect: z.enum(effectStates).nullable() }).strict() }).strict();

/**
 * The socket decoder of a mutation: the strict DTO on 200; otherwise a boundary
 * error (`effect: null`) or a mutation error with a valid effect state, whose
 * status matches its category and which satisfies the outcome invariants. The
 * read decoder, which requires `effect: null`, stays for the reads.
 */
export function mutationReplyDecoder(success: Validator) {
  return (status: number | undefined, value: unknown): unknown => {
    if (status === 200) {
      if (!success(value)) throw Object.assign(new Error("Invalid admin response."), { code: "admin_invalid_response" });
      return value;
    }
    const parsed = mutationFailure.safeParse(value);
    if (!parsed.success || status !== parsed.data.error.status || status !== errorCategoryStatus[parsed.data.error.category]
      || JSON.stringify(releaseError(parsed.data.error)) !== JSON.stringify(parsed.data.error)) {
      throw Object.assign(new Error("Invalid admin response."), { code: "admin_invalid_response" });
    }
    throw new SessionDescribeError(parsed.data.error);
  };
}

/**
 * What the finite command writes: the DTO to stdout, a refusal to stderr.
 * `write` is called only after the outcome is known; a write that throws is a
 * delivery failure of a committed thread.
 */
export interface ThreadsCreateOutput { write(line: string): void; reportError(line: string): void }

/**
 * `knowledge threads create`: lock-first like `projects`. While a controller
 * owns the lock the request goes to its private socket, with the key as the
 * `Idempotency-Key` header; once it was submitted, a broken socket or a timeout
 * is an unknown outcome, and nothing ever falls back to offline execution.
 * Otherwise one offline store runs it under the lock without retention: a
 * write without a key runs, a write with a key answers
 * `unavailable`/`idempotency_unavailable` before any effect. An unkeyed write
 * repeated after an uncertain answer can create a second thread.
 */
export async function runThreadsCreateCommand(args: string[], output: ThreadsCreateOutput, stdin?: AsyncIterable<unknown> & { destroy?(): void },
  socketTimeoutMs = 15_000): Promise<void> {
  const command = parseThreadsCreateCommand(args);
  const paths = resolveAppPaths(command.dataDir, command.stateDir);
  // Bounded before the lock is taken.
  const body = "text" in command.body ? command.body.text : await readThreadBody(command.body.file, stdin);
  await runLockFirstMutation({ operation: "knowledge.create_thread", input: { projectId: command.projectId, title: command.title, body },
    key: command.idempotencyKey, success: isReleasedThreadResult }, paths, output, socketTimeoutMs);
}

// knowledge <name> (D3-2b): the Knowledge content operations' answers and lock-first run -------

/**
 * A refusal of a Knowledge operation command before anything is submitted:
 * a write's says nothing began (`not_started`), a read's has no effect.
 */
export function knowledgeInputRefusal(write: boolean, category: "invalid_request" | "payload_too_large", reason: string): SessionDescribeError {
  return new SessionDescribeError(publicError(new OperationError(category, reason, { effect: write ? "not_started" : null })));
}

/** Every operation of `knowledge <name>`: the content family, the thread write and the attachment family. */
export type KnowledgeOperationCommandName = KnowledgeContentName | "create_thread" | KnowledgeAttachmentName;

/**
 * The private socket's result ceiling of `knowledge.<name>`, in bytes: an
 * attachment operation's own from the shared contract (2 MiB for the list,
 * 8 MiB for the manifest report, 14,100,000 for the download, 256 KiB for
 * the policy and the upload), the default 256 KiB for every other.
 */
export function knowledgeOperationResponseBytes(name: KnowledgeOperationCommandName): number {
  return isKnowledgeAttachmentName(name) ? knowledgeAttachmentResponseBytes(name) : OPERATIONS_RESPONSE_BYTES;
}

/**
 * Whether a socket reply is exactly what `knowledge.<name>` releases for this
 * input. An attachment operation is checked by
 * `isReleasedKnowledgeAttachmentResult` and a content operation by
 * `isReleasedKnowledgeContentResult`, the same way:
 * the operation's own parse, its resource slots resolved in the input's
 * project, its projection and its release allowlist must reproduce the reply
 * unchanged, as the runner releases a fresh answer and a replay; a reply
 * about another record or project fails the projection's resource checks. No
 * definition or port is constructed here. `create_thread` keeps the strict
 * DTO of `knowledge threads create`, in the requested project.
 */
export function answersKnowledgeRequest(name: KnowledgeOperationCommandName, input: Record<string, unknown>, value: unknown): boolean {
  if (name === "create_thread") {
    return isReleasedThreadResult(value) && (value as { thread: { projectId: unknown } }).thread.projectId === input.projectId;
  }
  if (isKnowledgeAttachmentName(name)) return isReleasedKnowledgeAttachmentResult(name, input, value);
  return isReleasedKnowledgeContentResult(name, input, value);
}

/** One parsed `knowledge <name>` request, its input already read and bounded. */
export interface KnowledgeOperationRequest {
  name: KnowledgeOperationCommandName;
  write: boolean;
  input: Record<string, unknown>;
  idempotencyKey?: string;
}

/**
 * `knowledge <name>` lock-first: a write through `runLockFirstMutation` (the
 * key header, an unknown outcome after submission, no offline fallback, the
 * keyed offline refusal, a committed output failure), a read through
 * `runLockFirstRead` (its read decoder and output handling). Their deadlines
 * apply: 15 s on the socket and for the offline phase. Only the exact answer
 * of this request (`answersKnowledgeRequest`) is ever printed, bounded on the
 * socket by the operation's own result ceiling
 * (`knowledgeOperationResponseBytes`). An attachment operation alone composes
 * the attachment storage offline; the request ceiling was enforced as the
 * input was read.
 */
export async function runKnowledgeOperation(request: KnowledgeOperationRequest, paths: AppPaths, output: ThreadsCreateOutput, socketTimeoutMs = 15_000): Promise<void> {
  const { name, input } = request;
  const operation = `knowledge.${name}` as const;
  const success: Validator = value => answersKnowledgeRequest(name, input, value);
  const maxResponseBytes = knowledgeOperationResponseBytes(name);
  const attachments = isKnowledgeAttachmentName(name) ? { attachments: true as const } : {};
  if (request.write) {
    await runLockFirstMutation({ operation, input, key: request.idempotencyKey, success, maxResponseBytes, ...attachments }, paths, output, socketTimeoutMs);
    return;
  }
  // A read retains nothing: the command refuses a key as a usage error before anything is submitted.
  await runLockFirstRead({ path: `/api/operations/${operation}`, input, success, maxResponseBytes, ...attachments, release(runtime, context, options) {
    const registered = runtime.registry.get(operation);
    if (!registered || registered.kind !== "read") return Promise.resolve({ status: "refused" as const, error: publicError(new OperationError("not_found", "operation_not_found")) });
    return runtime.runner.readRelease(registered, context, input, options);
  } }, paths, output.write);
}

export type RemoteMutationId = (typeof remoteMutationIds)[number];

/** Trusted composition seams of the offline provider administration, as `auth provider` has them; never parsed from user input. */
export type AccountProviderSeams = Pick<AuthenticationAdministrationOptions, "loadProvider" | "onInvalidation" | "drainTimeoutMs">;

/** One retained mutation of the lock-first CLI. */
interface LockFirstMutation {
  operation: `knowledge.${KnowledgeOperationCommandName}` | "account.create" | "account.disable" | TokenMutationId | RoleMutationId | AccountProviderOperationId
    | ProjectMutationId | ClaimOperationId | RuntimeMutationId | ConfigurationMutationId | TestRunMutationId | SystemMutationId | UserBackupMutationId | BackupMutationId | VaultMutationId | RemoteMutationId | ProjectTransferId;
  input: Record<string, unknown>;
  /** Sent as the `Idempotency-Key` header, or to the offline runner, which refuses it without retention. */
  key?: string;
  /** The strict decoder of a 200 reply on the private socket. */
  success: Validator;
  /** Online only: the operation's own result ceiling on the socket, in bytes; absent, the default {@link OPERATIONS_RESPONSE_BYTES}. */
  maxResponseBytes?: number;
  /** Offline only: compose the installation's Knowledge attachment storage ({@link offlineAttachments}). */
  attachments?: true;
  /** Project transfers only (D3-10b), offline: the version an export records. */
  applicationVersion?: string;
  /**
   * Account provider operations only (D3-1d). Offline, the same guarded
   * provider administration as `auth provider` is composed on this store under
   * the held lock and given to the runtime as its account provider; every
   * answer waits until that administration was disposed and the store closed.
   */
  provider?: AccountProviderSeams;
  /**
   * Project and registration mutations only (D3-3b). Offline, the command's
   * own Git reader and the offline project mutation options
   * (`createOfflineProjectMutations`) are composed on this store under the
   * held lock, with the audited reconciliations the trusted recovery policy
   * verified first, outside admission; a committed detach's deferred preview
   * cleanup is awaited, and the reader closed, before the store closes.
   */
  projects?: true;
  online?: "required" | "optional" | "unbound";
  /**
   * Installation backups only (D3-11). Runs under the held lock without the
   * store, which may be damaged, older or fenced.
   */
  offline?: (lock: ControllerLock) => Promise<{ ok: true; value: unknown } | { ok: false; error: PublicOperationError }>;
}

/** A backup operation (D3-11). The operator of the installation needs no coordination session, and a copy to check may be large. */
export function runBackupMutation(mutation: Pick<LockFirstMutation, "input" | "key" | "success" | "offline"> & { operation: BackupMutationId },
  paths: AppPaths, output: ThreadsCreateOutput): Promise<void> {
  return runLockFirstMutation({ ...mutation, online: "unbound" }, paths, output, 15_000 + runtimeExtensionMs(mutation.operation));
}

export function runLifecycleMutation(mutation: Pick<LockFirstMutation, "input" | "key" | "success"> & {
  operation: ClaimOperationId | RuntimeMutationId | ConfigurationMutationId | TestRunMutationId | SystemMutationId | UserBackupMutationId | VaultMutationId | RemoteMutationId;
}, paths: AppPaths, output: ThreadsCreateOutput): Promise<void> {
  const { operation } = mutation;
  const online = operation === "runtime.force_stop" || operation === "claim.force_release" || operation === "test_run.admin_stop" ? "unbound"
    : operation.startsWith("claim.") || operation === "test_run.enqueue" || operation === "test_run.cancel" ? "required" : "optional";
  return runLockFirstMutation({ ...mutation, online }, paths, output, 15_000 + runtimeExtensionMs(operation, mutation.input));
}

/**
 * A project transfer (D3-10b), lock-first. Its files may take minutes, so the
 * socket and the offline run wait as long as the controller itself allows.
 */
export function runProjectTransfer(mutation: Pick<LockFirstMutation, "input" | "key" | "success" | "applicationVersion"> & { operation: ProjectTransferId },
  paths: AppPaths, output: ThreadsCreateOutput): Promise<void> {
  return runLockFirstMutation({ ...mutation, attachments: true }, paths, output, 15_000 + runtimeExtensionMs(mutation.operation));
}

/**
 * A retained mutation, lock-first like the reads. While a controller owns the
 * lock the request goes to its private socket, with the key as the
 * `Idempotency-Key` header; once it was submitted, a broken socket or a timeout
 * is an unknown outcome, and nothing ever falls back to offline execution.
 * Otherwise one offline store runs it under the lock without retention: a
 * write without a key runs, a write with a key answers
 * `unavailable`/`idempotency_unavailable` before any effect. No credential is
 * read or sent for these offline-capable mutations. Online-only lifecycle
 * commands use the saved coordination session as specified by their verb.
 */
async function runLockFirstMutation(mutation: LockFirstMutation, paths: AppPaths, output: ThreadsCreateOutput, socketTimeoutMs: number): Promise<void> {
  const { operation, input, key } = mutation;
  // Header framing only: the runner validates the key itself.
  if (key !== undefined && !/^[\x21-\x7e]*$/.test(key)) throw notSubmitted("invalid_request", "invalid_idempotency_key");
  const emit = (value: unknown) => { output.write(JSON.stringify(value, null, 2)); };
  let lock;
  try { lock = await acquireCommandLock(paths); }
  catch (error) {
    if (!(error instanceof ControllerAlreadyRunningError)) throw unstarted(error, "offline_lock_unavailable", "not_started");
    // The one operation that needs the lock itself: no controller serves it.
    if (operation === "backup.remote_rebind") throw notSubmitted("conflict", "backup_offline_required");
    let presented: OperatorSessionFile | null = null;
    if (mutation.online && mutation.online !== "unbound") {
      try { presented = boundPresentation(paths); }
      catch (error) { throw notSubmitted("unavailable", error instanceof SessionDescribeError ? error.error.reason : "operator_session_unavailable"); }
      if (!presented && mutation.online === "required") throw notSubmitted("not_found", "operator_session_missing");
    }
    const decode = mutationReplyDecoder(mutation.success);
    let result: unknown;
    try {
      result = await requestAdminSocket(paths.adminSocketPath, input, socketTimeoutMs, mutation.maxResponseBytes ?? OPERATIONS_RESPONSE_BYTES,
        { path: `/api/operations/${operation}`, ...(key !== undefined ? { idempotencyKey: key } : {}),
          ...(presented ? { coordination: { secret: presented.secret, operator: presented } } : {}),
          decode(status, value, headers) {
            if (mutation.online && carriesCoordinationHeaders(headers, true)) throw new Error("Invalid admin response.");
            return decode(status, value);
          } });
    } catch (cause) {
      if (cause instanceof SessionDescribeError) throw cause;
      const code = (cause as NodeJS.ErrnoException).code;
      // The connection never opened: nothing was submitted.
      if (code === "ENOENT") throw notSubmitted("unavailable", "admin_socket_missing");
      if (code === "ECONNREFUSED") throw notSubmitted("unavailable", "admin_socket_refused");
      // Submitted: the controller may have written. Inspect before repeating; never run it offline.
      throw new SessionDescribeError(publicError(new OperationError("outcome_unknown", "admin_outcome_unknown", { effect: "unknown" })));
    }
    // The decoded success is the controller's committed outcome: a failed write cannot hide that.
    try { emit(result); } catch { throw committedOutputFailure(); }
    return;
  }
  if (mutation.offline) return runStorelessMutation(mutation.offline, paths, lock, output);
  if (mutation.online) return refuseOffline(lock, true);
  if (mutation.provider !== undefined) return runOfflineProviderMutation(mutation, mutation.provider, paths, lock, output);
  let store: SqliteStateStore | null = null;
  // Project mutations only: the command's own Git reader and offline composition, ended before the store closes.
  let git: SystemGitWorktreeReader | null = null;
  let projects: OfflineProjectMutations | null = null;
  try {
    try { assertBackupHandoffCompleted(paths.databasePath); }
    catch (error) {
      if (error instanceof BackupHandoffPendingError) throw error;
      throw localFailure("restore_handoff_unreadable");
    }
    store = SqliteStateStore.open(paths.databasePath, lock);
    const activeMode = await store.admission.run(() => store!.getAuthenticationPolicy().mode);
    const attachments = mutation.attachments ? offlineAttachments(paths) : undefined;
    if (mutation.projects) {
      git = new SystemGitWorktreeReader();
      // Recovery's assessment reads the host, so it runs before the runner, outside admission, on the receipts of one admitted read.
      const recovery = new WorkerRecoveryService(store.remoteConnection, new LinuxWorkerRecoveryHost(paths.databasePath));
      const reconciled = await readReconciledReceipts(store, receipt => recovery.isReconciled(receipt));
      projects = createOfflineProjectMutations({ store, git, stateDirectory: paths.stateDirectory, reconciled });
    }
    // No retention offline: the composition gets no idempotency store and no fingerprint key.
    const runtime = buildOfflineOperationsRuntime({ store, controllerLock: lock, activeMode, now: Date.now,
      logs: { controller() {} }, requestBudget: new AuthenticationRequestBudget(16, 4),
      projectReads: { placement: { statusSummary: () => ({ phase: "stopped", worktreePath: null, startedAt: null }) }, git: { listTrees: async () => [], worktreeDirty: async () => false } },
      eligibility: { controllerEligible: () => true, providerSessionEligible: () => false },
      ...(attachments !== undefined ? { attachments } : {}),
      ...(mutation.applicationVersion !== undefined ? { projectTransfer: { applicationVersion: mutation.applicationVersion, stateDirectory: paths.stateDirectory } } : {}), ...(projects !== null ? { projectMutations: projects.options } : {}) });
    const minted = await runtime.mintOffline({});
    if (!minted.ok) throw new SessionDescribeError(minted.error);
    if (!runtime.supported) throw localFailure("unknown_mode");
    const registered = runtime.registry.get(operation);
    if (!registered) throw new SessionDescribeError(publicError(new OperationError("not_found", "operation_not_found")));
    const released = await runtime.runner.mutationRelease(registered, minted.context, input, {
      eligible: runtime.eligible, connected: () => true, deadline: Date.now() + 15_000 + runtimeExtensionMs(operation, input),
      ...(key !== undefined ? { idempotencyKey: key } : {}),
      // Both writes happen inside the admitted phase that established them. A failed write of the
      // DTO is the runner's failed delivery, reported below with the runner's error and effect.
      commit(value) { emit(value); },
      refuse(error) { output.reportError(JSON.stringify({ error })); },
    });
    // A returned refusal was not written; a failed delivery is reported with its effect, and stdout gets nothing more.
    if (released.status !== "committed") throw new SessionDescribeError(released.error);
  } catch (error) {
    if (error instanceof SessionDescribeError || error instanceof BackupHandoffPendingError
      || error instanceof SecurityFenceError || error instanceof UpgradeError) throw error;
    // Only a store that did not open proves that nothing began.
    throw store === null ? unstarted(error, "offline_unavailable", "not_started") : localFailure("offline_unavailable");
  } finally {
    // The runner released every hold. A committed detach's targeted preview cleanup is awaited here; it never rejects.
    await projects?.settle();
    try { git?.close(); } catch { /* The reader's admission holds no process; closing it only refuses later reads. */ }
    try { await closeOfflineStore(store, lock); }
    catch {
      retainAuthenticationOwnership({ store, lock });
      throw new ProviderAdminError("disposal_unconfirmed", undefined, false);
    }
  }
}

/** An operation whose whole authority is the controller lock (`worker.recovery_*`): a running controller refuses it, and no socket is tried. */
export async function runLockOnlyOperation(operation: { write: boolean; offlineRequired: string; run: NonNullable<LockFirstMutation["offline"]> },
  paths: AppPaths, output: ThreadsCreateOutput): Promise<void> {
  let lock: ControllerLock;
  try { lock = await acquireCommandLock(paths); }
  catch (error) {
    const effect = operation.write ? "not_started" : null;
    if (!(error instanceof ControllerAlreadyRunningError)) throw unstarted(error, "offline_lock_unavailable", effect);
    throw new SessionDescribeError(publicError(new OperationError("conflict", operation.offlineRequired, { effect })));
  }
  return runStorelessMutation(operation.run, paths, lock, output);
}

/** The offline path of a backup operation (D3-11): the answer is written once the lock is released. */
async function runStorelessMutation(run: NonNullable<LockFirstMutation["offline"]>, paths: AppPaths, lock: ControllerLock, output: ThreadsCreateOutput): Promise<void> {
  let outcome;
  try {
    // A replaced database is not trusted, copied or replaced again before the controller finished that restore.
    try { assertBackupHandoffCompleted(paths.databasePath); }
    catch (error) {
      if (error instanceof BackupHandoffPendingError) throw error;
      throw localFailure("restore_handoff_unreadable");
    }
    outcome = await run(lock);
  } finally {
    try { await closeOfflineStore(null, lock); }
    catch {
      retainAuthenticationOwnership({ store: null, lock });
      throw new ProviderAdminError("disposal_unconfirmed", undefined, false);
    }
  }
  if (!outcome.ok) throw new SessionDescribeError(outcome.error);
  output.write(JSON.stringify(outcome.value, null, 2));
}

/**
 * The offline path of an account provider operation (D3-1d), under the held
 * controller lock. It differs from the other mutations in two ways:
 *
 * - The provider administration is the one `auth provider` composes (the
 *   offline `AuthenticationService` and the CLI audit actor on this store),
 *   built only for these operations, and its account provider port is the
 *   runtime's. The runner keeps its decision, the key refusal without
 *   retention, its timeout and its refusals. The work is the runner's provider
 *   effect, not an admitted one: it runs outside core admission, and the
 *   provider writes on its exclusive connection borrow, where its `commit()`
 *   and `recheck()` decide through the runtime's provider decision seam (the
 *   borrow excludes core admission). Only the runner's delivery, after the
 *   effect, runs in an admitted phase.
 * - Nothing is written while the administration and the store are still open.
 *   The runner's one delivery (`commit` or `refuse`) records the answer; the
 *   administration is disposed, then the store closed and both owner locks
 *   released, and only then is the answer written: the DTO to standard
 *   output, a refusal to standard error. A cleanup that cannot be confirmed
 *   retains the store, the administration and the lock, writes nothing to
 *   standard output and reports `disposal_unconfirmed` with
 *   `cleanupConfirmed: false`, and `committed: true` when the operation had
 *   committed. When the operation's own effect is uncertain (the runner's
 *   effect `unknown` or `cleanup_unconfirmed`, or a runner that threw once
 *   entered), that effect is added as `effect`, so an uncertain changed
 *   password is never reported as a cleanup failure alone; a definite
 *   outcome adds nothing. A standard output that fails after a confirmed
 *   cleanup reports `output_unavailable` with effect `committed`.
 */
async function runOfflineProviderMutation(mutation: LockFirstMutation, seams: AccountProviderSeams, paths: AppPaths,
  lock: ControllerLock, output: ThreadsCreateOutput): Promise<void> {
  const { operation, input, key } = mutation;
  let store: SqliteStateStore | null = null;
  let administration: ReturnType<typeof createAuthenticationAdministration> | undefined;
  let answer: { value: unknown } | undefined, refusal: PublicOperationError | undefined, failure: { error: unknown } | undefined;
  // Entered and not settled: the runner threw after it may have begun the provider effect.
  let runner: "not_entered" | "entered" | "settled" = "not_entered";
  try {
    try { assertBackupHandoffCompleted(paths.databasePath); }
    catch (error) {
      if (error instanceof BackupHandoffPendingError) throw error;
      throw localFailure("restore_handoff_unreadable");
    }
    store = SqliteStateStore.open(paths.databasePath, lock);
    // The offline service reads the policy as it is built: it is built inside the admitted read, before any borrow.
    const [activeMode, authentication] = await store.admission.run(() => [store!.getAuthenticationPolicy().mode,
      new AuthenticationService(store!, undefined, undefined, undefined, undefined, "offline")] as const);
    administration = createAuthenticationAdministration({ store, dataDirectory: paths.dataDirectory,
      authentication, actor: AUTH_CLI_ACTOR, ...seams });
    // No retention offline: the composition gets no idempotency store and no fingerprint key.
    const runtime = buildOfflineOperationsRuntime({ store, controllerLock: lock, activeMode, now: Date.now,
      logs: { controller() {} }, requestBudget: new AuthenticationRequestBudget(16, 4),
      projectReads: { placement: { statusSummary: () => ({ phase: "stopped", worktreePath: null, startedAt: null }) }, git: { listTrees: async () => [], worktreeDirty: async () => false } },
      eligibility: { controllerEligible: () => true, providerSessionEligible: () => false },
      accountProvider: administration.accountProviderPort() });
    const minted = await runtime.mintOffline({});
    if (!minted.ok) throw new SessionDescribeError(minted.error);
    if (!runtime.supported) throw localFailure("unknown_mode");
    const registered = runtime.registry.get(operation);
    if (!registered) throw new SessionDescribeError(publicError(new OperationError("not_found", "operation_not_found")));
    runner = "entered";
    const released = await runtime.runner.mutationRelease(registered, minted.context, input, {
      eligible: runtime.eligible, connected: () => true, deadline: Date.now() + 15_000,
      ...(key !== undefined ? { idempotencyKey: key } : {}),
      // The one delivery records the answer inside its admitted phase; it is written after cleanup.
      commit(value) { answer = { value }; },
      refuse(error) { refusal = error; },
    });
    runner = "settled";
    if (released.status !== "committed") throw new SessionDescribeError(released.error);
  } catch (error) {
    failure = { error: error instanceof SessionDescribeError || error instanceof BackupHandoffPendingError
      || error instanceof SecurityFenceError || error instanceof UpgradeError ? error
      : store === null ? unstarted(error, "offline_unavailable", "not_started") : localFailure("offline_unavailable") };
  }
  try {
    // The provider lifetime ends before the store it borrows from is closed.
    await administration?.dispose();
    await closeOfflineStore(store, lock);
  } catch {
    retainAuthenticationOwnership({ store, administration, lock });
    // The cleanup failure never hides the operation's own outcome: a commit, or an effect (a changed password) that may have happened.
    const effect = answer !== undefined ? "committed" : refusal !== undefined ? refusal.effect
      : runner === "entered" ? "unknown" : failure?.error instanceof SessionDescribeError ? failure.error.error.effect : null;
    throw new ProviderAdminError("disposal_unconfirmed", effect === "committed" ? true : undefined, false,
      effect === "unknown" || effect === "cleanup_unconfirmed" ? effect : undefined);
  }
  if (failure !== undefined) throw failure.error;
  if (refusal !== undefined) { output.reportError(JSON.stringify({ error: refusal })); return; }
  if (answer === undefined) throw localFailure("offline_unavailable");
  try { output.write(JSON.stringify(answer.value, null, 2)); } catch { throw committedOutputFailure(); }
}

// account list, get, create and disable (D3-1a); token issue and revoke (D3-1c); enroll and recover (D3-1d)

const ACCOUNT_USAGE = "Usage: account list [--limit N] [--cursor ID] | account get ID | account create human|agent [--idempotency-key KEY]"
  + " | account disable ID [--idempotency-key KEY]"
  + " | account token-issue ACCOUNT_ID [--label TEXT] [--expires-at ISO] [--idempotency-key KEY]"
  + " | account token-revoke ACCOUNT_ID TOKEN_ID [--idempotency-key KEY]"
  + " | account enroll|recover ACCOUNT_ID (--input-stdin | --input-file PATH) [--idempotency-key KEY] [--data-dir PATH] [--state-dir PATH]";
type TokenMutationId = "account.token_issue" | "account.token_revoke";
export type AccountCommandOperation = AccountOperationId | TokenMutationId | AccountProviderOperationId;
/** Per verb: the operation, its positional names in order and the flags beyond the two path options. */
const ACCOUNT_VERBS: Readonly<Record<string, { operation: AccountCommandOperation; positional: readonly string[]; flags: readonly string[] }>> = Object.freeze({
  list: Object.freeze({ operation: "account.list" as const, positional: Object.freeze([]), flags: Object.freeze(["--limit", "--cursor"]) }),
  get: Object.freeze({ operation: "account.get" as const, positional: Object.freeze(["accountId"]), flags: Object.freeze([]) }),
  create: Object.freeze({ operation: "account.create" as const, positional: Object.freeze(["kind"]), flags: Object.freeze(["--idempotency-key"]) }),
  disable: Object.freeze({ operation: "account.disable" as const, positional: Object.freeze(["accountId"]), flags: Object.freeze(["--idempotency-key"]) }),
  "token-issue": Object.freeze({ operation: "account.token_issue" as const, positional: Object.freeze(["accountId"]),
    flags: Object.freeze(["--label", "--expires-at", "--idempotency-key"]) }),
  "token-revoke": Object.freeze({ operation: "account.token_revoke" as const, positional: Object.freeze(["accountId", "tokenId"]), flags: Object.freeze(["--idempotency-key"]) }),
});

export interface AccountCommand {
  operation: AccountCommandOperation;
  input: Record<string, unknown>;
  /** `enroll` and `recover` only: where the rest of the input is read from, after the arguments and before the lock. */
  source?: AccountProviderSource;
  idempotencyKey?: string; dataDir?: string; stateDir?: string;
}

/**
 * The arguments after `account`. The verb's positional values come first
 * (none for `list`; an account ID, or the kind; for `token-revoke` the account
 * ID, then the token ID), none starting with `--`; every flag then takes
 * exactly the next argument as its value, verbatim. A flag given twice, an
 * unknown flag, a flag of another verb or a missing value is a usage error.
 * `--limit` is 1 to 3 digits; every other value, the kind, the IDs, the label
 * and the expiry included, is validated by the operation itself on every path.
 * No secret is ever an argument: `token-issue` takes none and prints the new
 * token once, on standard output; `enroll` and `recover` take their password
 * and the other fields from protected input (`parseAccountProviderArguments`):
 * here only the account ID and the source are parsed, nothing is read.
 */
export function parseAccountCommand(args: string[]): AccountCommand {
  const usage = () => new Error(ACCOUNT_USAGE);
  const [verb, ...rest] = args;
  if (isAccountProviderVerb(verb)) {
    const { operation, accountId, source, ...options } = parseAccountProviderArguments(verb, rest, usage);
    return { operation, input: { accountId }, source, ...options };
  }
  if (verb === undefined || !Object.prototype.hasOwnProperty.call(ACCOUNT_VERBS, verb)) throw usage();
  const shape = ACCOUNT_VERBS[verb]!;
  const input: Record<string, unknown> = {};
  for (const name of shape.positional) {
    const value = rest.shift();
    if (value === undefined || value.startsWith("--")) throw usage();
    input[name] = value;
  }
  if (rest.length % 2 !== 0) throw usage();
  const allowed = [...shape.flags, "--data-dir", "--state-dir"];
  const values = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index]!, value = rest[index + 1]!;
    if (!allowed.includes(flag) || values.has(flag)) throw usage();
    values.set(flag, value);
  }
  if (shape.operation === "account.list") {
    const limit = values.get("--limit"), cursor = values.get("--cursor");
    if (limit !== undefined) {
      if (!/^[0-9]{1,3}$/.test(limit)) throw usage();
      input.limit = Number(limit);
    }
    if (cursor !== undefined) input.cursor = cursor;
  }
  if (values.has("--label")) input.label = values.get("--label")!;
  if (values.has("--expires-at")) input.expiresAt = values.get("--expires-at")!;
  return {
    operation: shape.operation, input,
    ...(values.has("--idempotency-key") ? { idempotencyKey: values.get("--idempotency-key")! } : {}),
    ...(values.has("--data-dir") ? { dataDir: values.get("--data-dir")! } : {}),
    ...(values.has("--state-dir") ? { stateDir: values.get("--state-dir")! } : {}),
  };
}

/** Whether `args` (after `account`) name a mutation, so its output reports a failed write as committed. */
export function isAccountMutation(args: readonly string[]): boolean {
  return args[0] === "create" || args[0] === "disable" || args[0] === "token-issue" || args[0] === "token-revoke" || isAccountProviderVerb(args[0]);
}

/** A token ID as the operations release it: a lowercase UUID. */
const TOKEN_ID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** An idempotency key the operation runner accepts (its `IDEMPOTENCY_KEY`); any other key is refused before any effect. */
const IDEMPOTENCY_KEY_TEXT = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Whether a socket reply answers exactly this token request: a DTO the
 * operation releases (`isReleasedTokenResult`, which admits no other key) that
 * also matches what was asked. A released shape alone could be another
 * request's answer, and printing that one's token as this one's would hand
 * out a secret nobody asked for.
 *
 * - Both: the requested account and a token ID in the released grammar; a
 *   key, when one was sent, in the runner's grammar.
 * - `account.token_revoke`: the requested token ID, as sent.
 * - `account.token_issue`: a label the operation accepts (absent, or one its
 *   parse admits: `isAccountTokenLabel`; no answer echoes it); the requested
 *   expiry, as sent (`null` when none was given), never compared with the
 *   clock: a retained receipt may name an instant that has passed since. With
 *   a token, the token is exactly `wts_<tokenId>_<64 lowercase hex>` of the
 *   answered token ID. Without one, the answer is a receipt, which only a
 *   keyed replay releases: unkeyed, it is never accepted, since the issued
 *   token is then lost.
 *
 * The request values are compared as sent, and the ones no answer echoes (the
 * label, the key) are checked with the operation's and the runner's own
 * rules: on any request they would refuse, no 200 reply can match. A refusal
 * is decoded separately and before this, so the mode and invalid-input
 * refusals keep their precedence and nothing is refused early.
 */
function answersTokenRequest(operation: TokenMutationId, input: Record<string, unknown>, key: string | undefined, value: unknown): boolean {
  if (!isReleasedTokenResult(operation, value)) return false;
  if (key !== undefined && !IDEMPOTENCY_KEY_TEXT.test(key)) return false;
  const answer = value as Record<string, unknown>;
  const tokenId = answer.tokenId;
  if (answer.accountId !== input.accountId || typeof tokenId !== "string" || !TOKEN_ID_TEXT.test(tokenId)) return false;
  if (operation === "account.token_revoke") return tokenId === input.tokenId && typeof answer.changed === "boolean";
  if (!isAccountTokenLabel(input.label)) return false;
  if (answer.expiresAt !== (input.expiresAt === undefined ? null : input.expiresAt)) return false;
  const token = Object.getOwnPropertyDescriptor(answer, "token");
  if (!token) return key !== undefined;
  // The token ID matched the UUID grammar above, so it holds no pattern syntax.
  return typeof token.value === "string" && new RegExp(`^wts_${tokenId}_[0-9a-f]{64}$`).test(token.value);
}

/** The administration revision of an account provider answer: 32 lowercase hex digits. */
const PROVIDER_REVISION_TEXT = /^[0-9a-f]{32}$/;

/**
 * Whether a socket reply answers exactly this `enroll` or `recover` request:
 * a DTO the operation releases (`isReleasedAccountProviderResult`) that is
 * exactly `{ accountId, revision }`, with the requested account and a revision
 * of 32 lowercase hex digits, for an input the operation accepts
 * (`isAccountProviderInput`) and, when one was sent, a key in the runner's
 * grammar. Nothing of the input (email, name, password, factors) is ever in
 * an answer. Any other 200 reply is an unknown outcome: never printed, never
 * retried, never run offline.
 */
function answersProviderRequest(operation: AccountProviderOperationId, input: Record<string, unknown>, key: string | undefined, value: unknown): boolean {
  if (!isReleasedAccountProviderResult(operation, value) || !isAccountProviderInput(operation, input)) return false;
  if (key !== undefined && !IDEMPOTENCY_KEY_TEXT.test(key)) return false;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const fields = Reflect.ownKeys(value);
  if (fields.length !== 2 || !fields.includes("accountId") || !fields.includes("revision")) return false;
  const answer = value as Record<string, unknown>;
  return answer.accountId === input.accountId && typeof answer.revision === "string" && PROVIDER_REVISION_TEXT.test(answer.revision);
}

/** Trusted seams of `runAccountCommand`; never parsed from user input. */
export interface AccountCommandDependencies {
  /** Standard input of `--input-stdin` (default: the process's). */
  input?: Readable & { isTTY?: boolean };
  /** The offline provider administration's composition seams, as `auth provider` has them. */
  provider?: AccountProviderSeams;
}

/**
 * The full input of `enroll` or `recover`, read before the lock. The flags
 * were validated by the parser; the account ID and the key's header framing
 * are checked here before anything is read; the protected input is then read
 * once (`readAccountProviderInput`) and must be an input the operation
 * accepts. Every refusal is `not_started` and names a reason only: no value,
 * path or lower error is ever echoed.
 */
async function accountProviderInput(command: AccountCommand & { operation: AccountProviderOperationId }, stdin?: Readable & { isTTY?: boolean }): Promise<Record<string, unknown>> {
  const accountId = command.input.accountId;
  if (!isAccountIdText(accountId)) throw notSubmitted("invalid_request", "invalid_account_id");
  if (command.idempotencyKey !== undefined && !/^[\x21-\x7e]*$/.test(command.idempotencyKey)) throw notSubmitted("invalid_request", "invalid_idempotency_key");
  let input: Record<string, unknown>;
  try { input = await readAccountProviderInput(accountId, command.source!, stdin); }
  catch (error) { throw notSubmitted("invalid_request", error instanceof AccountProviderInputError ? error.reason : "input_unreadable"); }
  if (!isAccountProviderInput(command.operation, input)) throw notSubmitted("invalid_request", "invalid_input");
  return input;
}

/**
 * `account list|get|create|disable|token-issue|token-revoke|enroll|recover`, lock-first like
 * `projects` and `knowledge threads create`: the private socket while a
 * controller owns the lock, otherwise the offline store under the held lock.
 * No credential is read, accepted or sent. A socket reply is accepted only as
 * exactly a DTO the operation releases (the account projections' own
 * validation; for the token commands also `answersTokenRequest`) or an exact
 * public error, and is never echoed otherwise: a wrong write answer is
 * `admin_outcome_unknown` and is not retried. Outside better-auth mode a
 * valid request answers `unavailable`/`accounts_not_enabled` on every path.
 * Input and key refusals come first in every mode: offline, where nothing is
 * retained, a key is refused as `idempotency_unavailable` before any effect.
 *
 * `token-issue` writes the new token once, to standard output inside the
 * answer, never to standard error, and never retries. A failed write after a
 * committed issue is reported as committed without the token: issue again,
 * which replaces it. A keyed replay prints the receipt without the token.
 *
 * `enroll` and `recover` (D3-1d) read their JSON object once, from standard
 * input that is not a terminal or from a private file, after the arguments
 * and before the lock; no secret is ever an argument, an output or part of an
 * error. The socket answer must be exactly `answersProviderRequest`'s.
 * Offline, the provider administration of `auth provider` serves the runner
 * under the held lock (`runOfflineProviderMutation`), and the answer is
 * written only after it was disposed and the store closed.
 */
export async function runAccountCommand(args: string[], output: ThreadsCreateOutput, socketTimeoutMs = 15_000,
  dependencies: AccountCommandDependencies = {}): Promise<void> {
  const command = parseAccountCommand(args);
  const paths = resolveAppPaths(command.dataDir, command.stateDir);
  const { operation } = command;
  if (operation === "account.enroll" || operation === "account.recover") {
    const key = command.idempotencyKey;
    const input = await accountProviderInput({ ...command, operation }, dependencies.input);
    const success: Validator = value => answersProviderRequest(operation, input, key, value);
    await runLockFirstMutation({ operation, input, key, success, provider: dependencies.provider ?? {} }, paths, output, socketTimeoutMs);
    return;
  }
  const { input } = command;
  if (operation === "account.token_issue" || operation === "account.token_revoke") {
    const key = command.idempotencyKey;
    const success: Validator = value => answersTokenRequest(operation, input, key, value);
    await runLockFirstMutation({ operation, input, key, success }, paths, output, socketTimeoutMs);
    return;
  }
  const success: Validator = value => isReleasedAccountResult(operation, value);
  if (operation === "account.create" || operation === "account.disable") {
    await runLockFirstMutation({ operation, input, key: command.idempotencyKey, success }, paths, output, socketTimeoutMs);
    return;
  }
  await runLockFirstRead({ path: `/api/operations/${operation}`, input, success, release(runtime, context, options) {
    const registered = runtime.registry.get(operation);
    if (!registered || registered.kind !== "read") return Promise.resolve({ status: "refused" as const, error: publicError(new OperationError("not_found", "operation_not_found")) });
    return runtime.runner.readRelease(registered, context, input, options);
  } }, paths, output.write);
}

// role list, grant and revoke; admin-role grant and revoke (D3-1b) ----------

const ROLE_USAGE = "Usage: role list PROJECT_ID [--limit N] [--cursor ACCOUNT_ID]"
  + " | role grant|revoke PROJECT_ID ACCOUNT_ID ROLE --expected-revision REV [--idempotency-key KEY]"
  + " | admin-role grant|revoke ACCOUNT_ID --expected-revision REV [--idempotency-key KEY] [--data-dir PATH] [--state-dir PATH]";
type RoleMutationId = "role.grant" | "role.revoke" | "admin_role.grant" | "admin_role.revoke";
export type RoleCommandOperation = "role.list" | RoleMutationId;
/** Per command and verb: the positional names, in order, and the flags beyond the two path options. */
const ROLE_VERBS: Readonly<Record<"role" | "admin-role", Readonly<Record<string, { operation: RoleCommandOperation; positional: readonly string[]; flags: readonly string[] }>>>> = Object.freeze({
  role: Object.freeze({
    list: Object.freeze({ operation: "role.list" as const, positional: Object.freeze(["projectId"]), flags: Object.freeze(["--limit", "--cursor"]) }),
    grant: Object.freeze({ operation: "role.grant" as const, positional: Object.freeze(["projectId", "accountId", "role"]), flags: Object.freeze(["--expected-revision", "--idempotency-key"]) }),
    revoke: Object.freeze({ operation: "role.revoke" as const, positional: Object.freeze(["projectId", "accountId", "role"]), flags: Object.freeze(["--expected-revision", "--idempotency-key"]) }),
  }),
  "admin-role": Object.freeze({
    grant: Object.freeze({ operation: "admin_role.grant" as const, positional: Object.freeze(["accountId"]), flags: Object.freeze(["--expected-revision", "--idempotency-key"]) }),
    revoke: Object.freeze({ operation: "admin_role.revoke" as const, positional: Object.freeze(["accountId"]), flags: Object.freeze(["--expected-revision", "--idempotency-key"]) }),
  }),
});

export interface RoleCommand {
  operation: RoleCommandOperation;
  input: Record<string, unknown>;
  idempotencyKey?: string; dataDir?: string; stateDir?: string;
}

/**
 * The arguments after `role` or `admin-role`. The verb's positional values
 * come first, none starting with `--`; every flag then takes exactly the next
 * argument as its value, verbatim. A flag given twice, an unknown flag, a flag
 * of another verb, a missing value or a mutation without
 * `--expected-revision` is a usage error. `--limit` is 1 to 3 digits; every
 * other value (IDs, the role, the revision, the key) is validated by the
 * operation itself on every path.
 */
export function parseRoleCommand(command: "role" | "admin-role", args: string[]): RoleCommand {
  const usage = () => new Error(ROLE_USAGE);
  const verbs = ROLE_VERBS[command];
  const [verb, ...rest] = args;
  if (!verbs || verb === undefined || !Object.prototype.hasOwnProperty.call(verbs, verb)) throw usage();
  const shape = verbs[verb]!;
  const input: Record<string, unknown> = {};
  for (const name of shape.positional) {
    const value = rest.shift();
    if (value === undefined || value.startsWith("--")) throw usage();
    input[name] = value;
  }
  if (rest.length % 2 !== 0) throw usage();
  const allowed = [...shape.flags, "--data-dir", "--state-dir"];
  const values = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index]!, value = rest[index + 1]!;
    if (!allowed.includes(flag) || values.has(flag)) throw usage();
    values.set(flag, value);
  }
  if (shape.operation === "role.list") {
    const limit = values.get("--limit"), cursor = values.get("--cursor");
    if (limit !== undefined) {
      if (!/^[0-9]{1,3}$/.test(limit)) throw usage();
      input.limit = Number(limit);
    }
    if (cursor !== undefined) input.cursor = cursor;
  } else {
    const revision = values.get("--expected-revision");
    if (revision === undefined) throw usage();
    input.expectedRevision = revision;
  }
  return {
    operation: shape.operation, input,
    ...(values.has("--idempotency-key") ? { idempotencyKey: values.get("--idempotency-key")! } : {}),
    ...(values.has("--data-dir") ? { dataDir: values.get("--data-dir")! } : {}),
    ...(values.has("--state-dir") ? { stateDir: values.get("--state-dir")! } : {}),
  };
}

/**
 * Whether a socket reply answers exactly this request: a DTO the operation
 * releases (shape and field validity, `isReleasedRoleResult`) that also
 * matches what was asked. A released shape alone could be another request's
 * answer, which must never be printed as this one's.
 *
 * - `role.list`: the requested project; at most the requested page size (the
 *   operation's default when none was given); every ID after the requested
 *   cursor; a non-null `nextCursor` only on a full page, naming its last ID.
 * - A mutation: the requested account, the requested project and project role
 *   (`role.*`) or no project and `admin` (`admin_role.*`), the requested
 *   direction; `changed` with a nonzero revision other than the expected one,
 *   unchanged with exactly the expected revision.
 *
 * The request values are compared as sent: on any value the operation would
 * refuse, no 200 reply can match. The values a reply does not echo are
 * checked here with the operation's own rules (a `limit` from 1 to
 * `ROLE_LIST_LIMIT`, a `cursor` in the account ID grammar, an
 * `expectedRevision` that is a role revision); the echoed IDs and role match
 * only when the released DTO's validation already accepted the same value.
 * A refusal is decoded separately and before this, so the mode and
 * invalid-input refusals keep their precedence and nothing is refused early.
 */
function answersRoleRequest(operation: RoleCommandOperation, input: Record<string, unknown>, value: unknown): boolean {
  if (!isReleasedRoleResult(operation, value)) return false;
  const answer = value as Record<string, unknown>;
  if (operation === "role.list") {
    const items = answer.items as ReadonlyArray<{ accountId: string }>;
    const limit = input.limit === undefined ? ROLE_LIST_LIMIT : input.limit;
    const cursor = input.cursor === undefined ? null : input.cursor;
    if (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > ROLE_LIST_LIMIT) return false;
    if (answer.projectId !== input.projectId || items.length > (limit as number)) return false;
    if (cursor !== null && !isAccountIdText(cursor)) return false;
    // The released IDs are strictly ascending, so the first one decides.
    if (cursor !== null && items.length > 0 && items[0]!.accountId <= (cursor as string)) return false;
    return answer.nextCursor === null || (items.length === limit && answer.nextCursor === items[items.length - 1]!.accountId);
  }
  const installationRole = operation === "admin_role.grant" || operation === "admin_role.revoke";
  const grant = operation === "role.grant" || operation === "admin_role.grant";
  if (answer.accountId !== input.accountId || answer.granted !== grant) return false;
  if (installationRole ? answer.projectId !== null || answer.role !== "admin" : answer.projectId !== input.projectId || answer.role !== input.role) return false;
  const expected = input.expectedRevision;
  if (!isRoleRevision(expected)) return false;
  return answer.changed === true ? answer.revision !== expected && answer.revision !== "0" : answer.revision === expected;
}

/** Whether `value` is in the account ID grammar, which a `role.list` cursor shares. */
function isAccountIdText(value: unknown): value is string {
  try { releasedAccountIdOf(value); return true; } catch { return false; }
}

/** Whether `args` (after `role` or `admin-role`) name a mutation, so its output reports a failed write as committed. */
export function isRoleMutation(command: "role" | "admin-role", args: readonly string[]): boolean {
  return (command === "role" || command === "admin-role") && (args[0] === "grant" || args[0] === "revoke");
}

/**
 * `role list|grant|revoke` and `admin-role grant|revoke`, lock-first like
 * `account`: the private socket while a controller owns the lock, otherwise
 * the offline store under the held lock. No credential is read, accepted or
 * sent. A socket reply is accepted only as exactly a DTO the operation
 * releases (the role projections' own validation) that answers this request
 * (`answersRoleRequest`), or as an exact public error, and is never echoed
 * otherwise: a wrong read answer is `admin_invalid_response`, a wrong write
 * answer `admin_outcome_unknown`, and neither is retried. Once a mutation was
 * submitted to the socket, a broken connection or a timeout is an unknown
 * outcome and nothing falls back to offline execution. Outside better-auth
 * mode a valid request answers `unavailable`/`accounts_not_enabled` on every
 * path. Input and key refusals
 * come first in every mode: offline, where nothing is retained, a key is
 * refused as `idempotency_unavailable` before any effect.
 */
export async function runRoleCommand(command: "role" | "admin-role", args: string[], output: ThreadsCreateOutput, socketTimeoutMs = 15_000): Promise<void> {
  const parsed = parseRoleCommand(command, args);
  const paths = resolveAppPaths(parsed.dataDir, parsed.stateDir);
  const { operation, input } = parsed;
  const success: Validator = value => answersRoleRequest(operation, input, value);
  if (operation !== "role.list") {
    await runLockFirstMutation({ operation, input, key: parsed.idempotencyKey, success }, paths, output, socketTimeoutMs);
    return;
  }
  // A read retains nothing: a key is a usage error before anything is submitted.
  await runLockFirstRead({ path: "/api/operations/role.list", input, success, release(runtime, context, options) {
    const registered = runtime.registry.get(operation);
    if (!registered || registered.kind !== "read") return Promise.resolve({ status: "refused" as const, error: publicError(new OperationError("not_found", "operation_not_found")) });
    return runtime.runner.readRelease(registered, context, input, options);
  } }, paths, output.write);
}

// projects create|archive|restore|attach|detach|move (D3-3b): the project and registration mutations -----

/** The request ceiling of `project.create` and `registration.attach` on the private socket, in bytes of the JSON input. */
export const PROJECT_MUTATION_REQUEST_BYTES = 256 * 1024;

/** Whether a reply is exactly what the operation releases for this input (`parseProjectMutationResult`); never transforms it. */
function answersProjectMutation<N extends ProjectMutationId>(operation: N, input: ProjectMutationInput<N>): Validator {
  return value => {
    try { parseProjectMutationResult(operation, input, value); return true; } catch { return false; }
  };
}

/**
 * One project or registration mutation, lock-first through
 * `runLockFirstMutation`, after the command's strict parsing. The input is
 * validated again here by the shared contract (`parseProjectMutation`) and
 * sent as its fresh copy: a refusal is `invalid_request`/`invalid_input`, and
 * a `project.create` or `registration.attach` input above
 * {@link PROJECT_MUTATION_REQUEST_BYTES} is `payload_too_large`/
 * `request_too_large`, both `not_started` and before the lock is taken.
 *
 * - Online, while a controller owns the lock: one request to its private
 *   socket, with the key as the `Idempotency-Key` header and no credential.
 *   A reply is printed only when it is exactly the operation's answer to this
 *   input (`parseProjectMutationResult`); any other 200 reply, a broken
 *   connection or a timeout after submission is `admin_outcome_unknown`. It
 *   is never resent and never runs offline.
 * - Offline, under the held lock: the offline store without retention, so a
 *   key is refused as `idempotency_unavailable` before any effect. Git
 *   discovery, launch commands and the Godot Web validator are the
 *   controller's kinds; the registration hold, the settlement and the
 *   deferred detach cleanup are `createOfflineProjectMutations`'s, and the
 *   settlement recognizes a reconciliation only as the recovery policy
 *   verified it before the runner ran (`readReconciledReceipts`). No server,
 *   export, queue or worker starts, and no process is stopped.
 *
 * Output is `createThreadsCreateOutput`'s: the DTO on standard output, a
 * refusal on standard error, a failed write after a commit reported as
 * committed.
 */
export async function runProjectMutationCommand(command: ProjectMutationRequest & { idempotencyKey?: string }, paths: AppPaths,
  output: ThreadsCreateOutput, socketTimeoutMs = 15_000): Promise<void> {
  const { operation, idempotencyKey } = command;
  let input: ProjectMutationInput<typeof operation>;
  try { input = parseProjectMutation(operation, command.input); }
  catch { throw notSubmitted("invalid_request", "invalid_input"); }
  if ((operation === "project.create" || operation === "registration.attach")
    && Buffer.byteLength(JSON.stringify(input), "utf8") > PROJECT_MUTATION_REQUEST_BYTES) {
    throw notSubmitted("payload_too_large", "request_too_large");
  }
  await runLockFirstMutation({ operation, input: input as Record<string, unknown>, key: idempotencyKey, success: answersProjectMutation(operation, input),
    projects: true }, paths, output, socketTimeoutMs);
}
